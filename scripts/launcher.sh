#!/usr/bin/env bash
# launcher.sh: starts the current release of Notify Hub. systemd runs it as the
# notifyhub user with the variables from /etc/notify-hub.env.
#
# Before Node starts it acts on the marker files the hub leaves in the data folder:
#   update-pending.json   counts starts of a new release; on the third start (two
#                         failed) it points current back at the previous release
#                         and restores the pre-update backup, if there is one.
#   restore-pending.json  replaces hub.db with the named backup.
# The database is only replaced here, while the hub is stopped.
set -euo pipefail

LAUNCHER_VERSION=4
export NOTIFY_HUB_LAUNCHER="$LAUNCHER_VERSION"

app_dir="$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")"
data_dir="${DATA_DIR:-/var/lib/notify-hub}"
update_marker="$data_dir/update-pending.json"
update_result="$data_dir/update-result.json"
restore_marker="$data_dir/restore-pending.json"
restore_result="$data_dir/restore-result.json"
backup_pattern='^hub-[a-z-]+-[0-9A-Za-z.-]+-[0-9]{8}T[0-9]{9}Z\.db$'
version_pattern='^v?[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$'
# Starts of a new release before it is rolled back: the third start rolls back.
max_attempts=3

log() { printf 'launcher: %s\n' "$*" >&2; }

# Prints one field of a JSON file, or nothing when it is missing.
json_get() {
  node -e '
    const fs = require("fs");
    try {
      const value = JSON.parse(fs.readFileSync(process.argv[1], "utf8"))[process.argv[2]];
      if (value !== undefined && value !== null) process.stdout.write(String(value));
    } catch {}
  ' "$1" "$2"
}

# Writes a JSON file from a base file (or nothing) plus name=value pairs, through a
# temporary file. Values that are whole numbers are written as numbers.
json_write() {
  local target="$1" base="$2"
  shift 2
  node -e '
    const fs = require("fs");
    const [target, base, ...pairs] = process.argv.slice(1);
    let out = {};
    try { if (base) out = JSON.parse(fs.readFileSync(base, "utf8")); } catch {}
    for (const pair of pairs) {
      const at = pair.indexOf("=");
      const key = pair.slice(0, at), value = pair.slice(at + 1);
      if (value === "") delete out[key];
      else out[key] = /^[0-9]+$/.test(value) ? Number(value) : value;
    }
    try {
      fs.writeFileSync(target + ".tmp", JSON.stringify(out, null, 2) + "\n", { mode: 0o600 });
      fs.renameSync(target + ".tmp", target);
    } catch (error) {
      fs.rmSync(target + ".tmp", { force: true });
      console.error("launcher: " + error.message);
      process.exit(1);
    }
  ' "$target" "$base" "$@"
}

# Writes a result for the hub to show; a full disk must not keep the hub from starting.
write_result() { json_write "$@" || log "the result could not be saved"; }

# The marks left for starts that could not be counted in the marker, such as on a full disk.
# An empty file needs no free space.
start_mark() { printf '%s/.update-start.%s' "$data_dir" "$1"; }
clear_update() { rm -f "$update_marker" "$data_dir"/.update-start.*; }

# Prints how many starts of the new release were counted. Marks older than the marker belong to an
# earlier update.
counted_starts() {
  local count
  count="$(json_get "$update_marker" attempts)"
  [[ "$count" =~ ^[0-9]+$ ]] || count=0
  while [[ "$(start_mark $((count + 1)))" -nt "$update_marker" ]]; do count=$((count + 1)); done
  printf '%s' "$count"
}

# True when current points at the release of a version.
is_current() {
  local running
  running="$(basename "$(readlink "$app_dir/current")")"
  [[ "${running#v}" == "${1#v}" ]]
}

now() { date -u +%Y-%m-%dT%H:%M:%SZ; }

# Moves hub.db and its -wal and -shm files aside together as hub.db.<suffix>[-wal|-shm].
set_database_aside() {
  local suffix="$1" ext
  # An older set goes first, or its WAL would be read as part of the newer database. Without a
  # hub.db the set belongs to this run, which was interrupted.
  if [[ -e "$data_dir/hub.db" ]]; then rm -f "$data_dir/hub.db.$suffix" "$data_dir/hub.db.$suffix"-{wal,shm}; fi
  for ext in "" -wal -shm; do
    if [[ -e "$data_dir/hub.db$ext" ]]; then
      mv -f "$data_dir/hub.db$ext" "$data_dir/hub.db.$suffix$ext"
    fi
  done
}

# Copies a backup next to hub.db; fails without touching hub.db, such as on a full disk.
copy_backup() {
  local backup="$1"
  if cp "$backup" "$data_dir/hub.db.incoming" && chmod 600 "$data_dir/hub.db.incoming"; then return 0; fi
  rm -f "$data_dir/hub.db.incoming"
  return 1
}

# Sets hub.db aside under the suffix and puts the copied backup in its place.
use_copied_backup() {
  set_database_aside "$1"
  mv -f "$data_dir/hub.db.incoming" "$data_dir/hub.db"
}

# The folder of a release version, such as releases/v1.2.0.
release_dir_for() {
  local version="$1"
  if [[ -d "$app_dir/releases/v${version#v}" ]]; then
    printf 'releases/v%s' "${version#v}"
  elif [[ -d "$app_dir/releases/$version" ]]; then
    printf 'releases/%s' "$version"
  fi
}

handle_update() {
  [[ -f "$update_marker" ]] || return 0
  local attempts from to backup target restored=""
  from="$(json_get "$update_marker" from)"
  to="$(json_get "$update_marker" to)"
  # Another release was installed by hand; the hub removes the marker when it starts.
  if ! is_current "$to" && ! is_current "$from"; then
    log "the update to $to is not the installed release; leaving it alone"
    return 0
  fi

  attempts=$(($(counted_starts) + 1))
  if ((attempts < max_attempts)); then
    if ! json_write "$update_marker" "$update_marker" "attempts=$attempts"; then
      : >"$(start_mark "$attempts")" || log "this start could not be counted"
    fi
    log "update pending: start $attempts of the new release"
    return 0
  fi

  backup="$(json_get "$update_marker" backup)"
  log "the release $to did not start twice; rolling back to $from"

  target=""
  if [[ "$from" =~ $version_pattern ]]; then target="$(release_dir_for "$from")"; fi
  if [[ -z "$target" ]]; then
    log "the previous release $from is missing; staying on $to"
    write_result "$update_result" "$update_marker" status=rollback-failed attempts= \
      "reason=the previous release folder is missing" "finishedAt=$(now)"
    clear_update
    return 0
  fi

  local copied=""
  if [[ -n "$backup" && "$backup" =~ $backup_pattern && -f "$data_dir/backups/$backup" ]]; then
    if copy_backup "$data_dir/backups/$backup"; then
      copied=1
    elif [[ "$(json_get "$update_marker" trigger)" == rollback ]]; then
      # The running release works, so a requested rollback stops rather than keep a newer database.
      log "the backup $backup could not be copied; staying on $to"
      write_result "$update_result" "$update_marker" status=rollback-failed attempts= \
        "reason=the backup could not be copied; check the free disk space" "finishedAt=$(now)"
      clear_update
      return 0
    else
      # The old release may not read a database the new one changed, so the marker stays and
      # systemd starts the launcher again until the copy works.
      log "the backup $backup could not be copied; check the free disk space. Trying again"
      exit 1
    fi
  fi

  ln -sfn "$target" "$app_dir/current.new"
  mv -fT "$app_dir/current.new" "$app_dir/current"

  if [[ -n "$copied" ]]; then
    use_copied_backup failed
    restored="$backup"
    log "restored the database from $backup"
  fi
  write_result "$update_result" "$update_marker" status=rolled-back attempts= \
    "restoredBackup=$restored" "finishedAt=$(now)"
  clear_update
}

handle_restore() {
  [[ -f "$restore_marker" ]] || return 0
  if [[ -f "$update_marker" ]]; then
    log "an update is pending; the restore is cancelled"
    write_result "$restore_result" "$restore_marker" status=cancelled "reason=update pending" "finishedAt=$(now)"
    rm -f "$restore_marker"
    return 0
  fi
  local backup
  backup="$(json_get "$restore_marker" backup)"
  if [[ ! "$backup" =~ $backup_pattern || ! -f "$data_dir/backups/$backup" ]]; then
    log "the backup to restore was not found"
    write_result "$restore_result" "$restore_marker" status=failed "reason=backup file not found" "finishedAt=$(now)"
    rm -f "$restore_marker"
    return 0
  fi
  if ! copy_backup "$data_dir/backups/$backup"; then
    log "the backup $backup could not be copied; keeping the current database"
    write_result "$restore_result" "$restore_marker" status=failed \
      "reason=the backup could not be copied; check the free disk space" "finishedAt=$(now)"
    rm -f "$restore_marker"
    return 0
  fi
  use_copied_backup before-restore
  write_result "$restore_result" "$restore_marker" status=restored "finishedAt=$(now)"
  rm -f "$restore_marker"
  log "restored the database from $backup"
}

# Both markers at once: the update wins and the database is left alone.
handle_restore_conflict() {
  if [[ -f "$restore_marker" && -f "$update_marker" ]]; then handle_restore; fi
}

handle_restore_conflict
handle_update
handle_restore

cd "$app_dir/current"
exec node server/dist/index.js
