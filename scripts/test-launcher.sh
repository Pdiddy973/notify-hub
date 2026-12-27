#!/usr/bin/env bash
# test-launcher.sh: checks launcher.sh against a fake release layout in a temporary
# folder. A good release records that it ran; a broken one exits 1. Needs node.
set -euo pipefail

script_dir="$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
failures=0
backup_name="hub-pre-update-1.0.0-20261222T033000123Z.db"

fail() {
  printf 'FAIL: %s\n' "$*" >&2
  failures=$((failures + 1))
}
expect_eq() { [[ "$1" == "$2" ]] || fail "$3: expected '$2', got '$1'"; }
expect_file() { [[ -e "$1" ]] || fail "$2: $1 is missing"; }
expect_no_file() { [[ ! -e "$1" ]] || fail "$2: $1 should not exist"; }
json_field() { node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))[process.argv[2]] ?? ""))' "$1" "$2"; }

# Builds app/ and data/ with releases v1.0.0 (good) and v1.1.0 (broken), current at $1.
setup() {
  rm -rf "$work/app" "$work/data" "$work/ran"
  local app="$work/app" version
  mkdir -p "$app/releases" "$work/data/backups"
  cp "$script_dir/launcher.sh" "$app/launcher.sh"
  chmod +x "$app/launcher.sh"
  for version in v1.0.0 v1.1.0; do
    mkdir -p "$app/releases/$version/server/dist"
  done
  cat >"$app/releases/v1.0.0/server/dist/index.js" <<'EOF'
require('fs').appendFileSync(process.env.TEST_RAN, `v1.0.0 launcher=${process.env.NOTIFY_HUB_LAUNCHER}\n`);
EOF
  cat >"$app/releases/v1.1.0/server/dist/index.js" <<'EOF'
require('fs').appendFileSync(process.env.TEST_RAN, 'v1.1.0\n');
process.exit(1);
EOF
  ln -s "releases/$1" "$app/current"
  printf 'live' >"$work/data/hub.db"
  printf 'live-wal' >"$work/data/hub.db-wal"
  printf 'live-shm' >"$work/data/hub.db-shm"
  printf 'backup' >"$work/data/backups/$backup_name"
}

# Runs the launcher once; prints its exit code.
start() {
  local code=0
  DATA_DIR="$work/data" TEST_RAN="$work/ran" "$work/app/launcher.sh" 2>>"$work/launcher.log" || code=$?
  printf '%s' "$code"
}

# Arguments: extra JSON fields, then the versions from and to.
pending_update() {
  printf '{"from":"%s","to":"%s",%s"attempts":0,"startedAt":"2026-12-22T03:30:00Z","trigger":"manual"}' \
    "${2:-1.0.0}" "${3:-1.1.0}" "$1" >"$work/data/update-pending.json"
}

test_rollback_with_backup() {
  setup v1.1.0
  pending_update "\"backup\":\"$backup_name\","
  expect_eq "$(start)" 1 "first start of the broken release"
  expect_eq "$(json_field "$work/data/update-pending.json" attempts)" 1 "attempts after one start"
  expect_eq "$(start)" 1 "second start of the broken release"
  expect_eq "$(start)" 0 "third start rolls back and runs the old release"
  expect_eq "$(readlink "$work/app/current")" releases/v1.0.0 "current after rollback"
  expect_eq "$(cat "$work/data/hub.db")" backup "database after rollback"
  expect_eq "$(cat "$work/data/hub.db.failed")" live "set-aside database"
  expect_eq "$(cat "$work/data/hub.db.failed-wal")" live-wal "set-aside WAL"
  expect_file "$work/data/hub.db.failed-shm" "set-aside shared memory file"
  expect_no_file "$work/data/hub.db-wal" "old WAL beside the restored database"
  expect_no_file "$work/data/update-pending.json" "marker after rollback"
  expect_eq "$(json_field "$work/data/update-result.json" status)" rolled-back "result status"
  expect_eq "$(json_field "$work/data/update-result.json" restoredBackup)" "$backup_name" "restored backup"
  expect_eq "$(tail -n 1 "$work/ran")" "v1.0.0 launcher=4" "old release ran with the launcher version"
}

test_rollback_without_backup() {
  setup v1.1.0
  pending_update ""
  start >/dev/null
  start >/dev/null
  expect_eq "$(start)" 0 "rollback without a backup"
  expect_eq "$(readlink "$work/app/current")" releases/v1.0.0 "current after code-only rollback"
  expect_eq "$(cat "$work/data/hub.db")" live "database untouched without a backup"
  expect_no_file "$work/data/hub.db.failed" "no set-aside database without a backup"
  expect_eq "$(json_field "$work/data/update-result.json" restoredBackup)" "" "no restored backup"
}

test_rollback_without_previous_release() {
  setup v1.1.0
  rm -rf "$work/app/releases/v1.0.0"
  pending_update "\"backup\":\"$backup_name\","
  start >/dev/null
  start >/dev/null
  expect_eq "$(start)" 1 "stays on the broken release when the old one is gone"
  expect_eq "$(json_field "$work/data/update-result.json" status)" rollback-failed "result without a previous release"
  expect_eq "$(cat "$work/data/hub.db")" live "database untouched when rollback fails"
  expect_no_file "$work/data/update-pending.json" "marker removed after a failed rollback"
}

test_rollback_requested_from_the_ui() {
  setup v1.1.0
  printf '{"from":"1.0.0","to":"1.1.0","backup":"%s","attempts":2,"startedAt":"","trigger":"rollback"}' \
    "$backup_name" >"$work/data/update-pending.json"
  expect_eq "$(start)" 0 "first start after a requested rollback runs the old release"
  expect_eq "$(readlink "$work/app/current")" releases/v1.0.0 "current after a requested rollback"
  expect_eq "$(cat "$work/data/hub.db")" backup "database after a requested rollback"
  expect_eq "$(json_field "$work/data/update-result.json" trigger)" rollback "result keeps the trigger"
  expect_eq "$(json_field "$work/data/update-result.json" attempts)" "" "result drops the attempts"
}

test_good_update_is_not_rolled_back() {
  setup v1.0.0
  pending_update "\"backup\":\"$backup_name\"," 1.1.0 1.0.0
  expect_eq "$(start)" 0 "good release starts"
  expect_eq "$(json_field "$work/data/update-pending.json" attempts)" 1 "marker left for the hub to confirm"
  expect_eq "$(cat "$work/data/hub.db")" live "database untouched on a good start"
}

test_restore() {
  setup v1.0.0
  printf '{"backup":"%s","startedAt":"2026-12-22T03:30:00Z","preRestoreBackup":"x"}' "$backup_name" \
    >"$work/data/restore-pending.json"
  expect_eq "$(start)" 0 "start after restore"
  expect_eq "$(cat "$work/data/hub.db")" backup "restored database"
  expect_eq "$(cat "$work/data/hub.db.before-restore")" live "database set aside before restore"
  expect_eq "$(cat "$work/data/hub.db.before-restore-wal")" live-wal "WAL set aside before restore"
  expect_no_file "$work/data/hub.db-wal" "old WAL beside the restored database"
  expect_no_file "$work/data/restore-pending.json" "restore marker"
  expect_eq "$(json_field "$work/data/restore-result.json" status)" restored "restore result"
  expect_eq "$(json_field "$work/data/restore-result.json" backup)" "$backup_name" "restore result backup"
  expect_eq "$(json_field "$work/data/restore-result.json" preRestoreBackup)" x "marker fields kept"
}

# Runs the launcher once with a cp that fails halfway, as on a full disk; prints its exit code.
start_with_full_disk() {
  mkdir -p "$work/bin"
  # shellcheck disable=SC2016
  printf '%s\n' '#!/usr/bin/env bash' 'printf half >"${@: -1}"' 'exit 1' >"$work/bin/cp"
  chmod +x "$work/bin/cp"
  PATH="$work/bin:$PATH" start
}

test_restore_with_a_full_disk() {
  setup v1.0.0
  printf '{"backup":"%s","startedAt":"2026-12-22T03:30:00Z"}' "$backup_name" >"$work/data/restore-pending.json"
  expect_eq "$(start_with_full_disk)" 0 "the hub starts when the backup cannot be copied"
  expect_eq "$(cat "$work/data/hub.db")" live "database kept when the copy fails"
  expect_eq "$(cat "$work/data/hub.db-wal")" live-wal "WAL kept when the copy fails"
  expect_no_file "$work/data/hub.db.incoming" "half a copy"
  expect_no_file "$work/data/restore-pending.json" "restore marker after a failed copy"
  expect_eq "$(json_field "$work/data/restore-result.json" status)" failed "restore result after a failed copy"
}

test_rollback_with_a_full_disk() {
  setup v1.1.0
  pending_update "\"backup\":\"$backup_name\","
  start >/dev/null
  start >/dev/null
  for _ in 1 2; do
    expect_eq "$(start_with_full_disk)" 1 "the rollback waits while the backup cannot be copied"
    expect_eq "$(readlink "$work/app/current")" releases/v1.1.0 "current while the rollback waits"
    expect_eq "$(cat "$work/data/hub.db")" live "database kept when the rollback copy fails"
    expect_file "$work/data/update-pending.json" "marker while the rollback waits"
    expect_no_file "$work/data/update-result.json" "result while the rollback waits"
  done
  expect_eq "$(start)" 0 "the rollback finishes once there is space"
  expect_eq "$(readlink "$work/app/current")" releases/v1.0.0 "current after the rollback finished"
  expect_eq "$(cat "$work/data/hub.db")" backup "database after the rollback finished"
}

test_requested_rollback_with_a_full_disk() {
  setup v1.1.0
  printf '{"from":"1.0.0","to":"1.1.0","backup":"%s","attempts":2,"startedAt":"","trigger":"rollback"}' \
    "$backup_name" >"$work/data/update-pending.json"
  expect_eq "$(start_with_full_disk)" 1 "stays on the running release"
  expect_eq "$(readlink "$work/app/current")" releases/v1.1.0 "current after a requested rollback that failed"
  expect_eq "$(cat "$work/data/hub.db")" live "database kept when a requested rollback fails"
  expect_eq "$(json_field "$work/data/update-result.json" status)" rollback-failed "result of the failed rollback"
  expect_no_file "$work/data/update-pending.json" "marker after a failed requested rollback"
}

# Runs the launcher once when no JSON file can be written, as on a disk without any free space.
start_without_space() {
  mkdir -p "$work/nospace"
  cat >"$work/nospace/fail.cjs" <<'EOF'
const fs = require('fs');
const write = fs.writeFileSync;
fs.writeFileSync = (file, ...rest) => {
  if (String(file).endsWith('.json.tmp')) throw new Error('ENOSPC: no space left on device');
  return write(file, ...rest);
};
EOF
  NODE_OPTIONS="--require=$(node_path "$work/nospace/fail.cjs")" start
}
node_path() { if command -v cygpath >/dev/null; then cygpath -m "$1"; else printf '%s' "$1"; fi; }

test_starts_are_counted_without_space() {
  setup v1.1.0
  # A mark from an earlier update does not count.
  : >"$work/data/.update-start.1"
  touch -d '2020-01-01' "$work/data/.update-start.1"
  pending_update "\"backup\":\"$backup_name\","
  touch -d '1 minute ago' "$work/data/update-pending.json"
  expect_eq "$(start_without_space)" 1 "first start without space"
  expect_eq "$(cat "$work/ran")" v1.1.0 "the new release was started"
  expect_eq "$(start_without_space)" 1 "second start without space"
  expect_eq "$(readlink "$work/app/current")" releases/v1.1.0 "current after two starts"
  expect_eq "$(start_without_space)" 0 "third start rolls back without space for a result"
  expect_eq "$(readlink "$work/app/current")" releases/v1.0.0 "current after a rollback without space"
  expect_eq "$(cat "$work/data/hub.db")" backup "database after a rollback without space"
  expect_no_file "$work/data/update-pending.json" "marker after a rollback without space"
  expect_no_file "$work/data/.update-start.1" "start marks after a rollback"
}

test_an_older_set_aside_wal_is_removed() {
  setup v1.1.0
  rm "$work/data/hub.db-wal" "$work/data/hub.db-shm"
  printf 'old' >"$work/data/hub.db.failed"
  printf 'old-wal' >"$work/data/hub.db.failed-wal"
  pending_update "\"backup\":\"$backup_name\","
  for _ in 1 2 3; do start >/dev/null; done
  expect_eq "$(cat "$work/data/hub.db.failed")" live "newest database set aside"
  expect_no_file "$work/data/hub.db.failed-wal" "WAL of an older database"
}

test_an_interrupted_rollback_keeps_the_database_set_aside() {
  setup v1.1.0
  mv "$work/data/hub.db" "$work/data/hub.db.failed"
  printf '{"from":"1.0.0","to":"1.1.0","backup":"%s","attempts":2}' "$backup_name" >"$work/data/update-pending.json"
  ln -sfn releases/v1.0.0 "$work/app/current"
  expect_eq "$(start)" 0 "start after an interrupted rollback"
  expect_eq "$(cat "$work/data/hub.db")" backup "database after an interrupted rollback"
  expect_eq "$(cat "$work/data/hub.db.failed")" live "database set aside before the interruption"
  expect_eq "$(cat "$work/data/hub.db.failed-wal")" live-wal "its WAL"
}

test_a_release_installed_by_hand_is_kept() {
  setup v1.1.0
  cp -R "$work/app/releases/v1.0.0" "$work/app/releases/v1.1.1"
  ln -sfn releases/v1.1.1 "$work/app/current"
  printf '{"from":"1.0.0","to":"1.1.0","backup":"%s","attempts":2}' "$backup_name" >"$work/data/update-pending.json"
  expect_eq "$(start)" 0 "start of a release installed by hand"
  expect_eq "$(readlink "$work/app/current")" releases/v1.1.1 "current after an install by hand"
  expect_eq "$(cat "$work/data/hub.db")" live "database after an install by hand"
  expect_file "$work/data/update-pending.json" "marker left for the hub"
}

test_restore_refuses_other_paths() {
  setup v1.0.0
  printf '{"backup":"../hub.db","startedAt":"2026-12-22T03:30:00Z"}' >"$work/data/restore-pending.json"
  start >/dev/null
  expect_eq "$(cat "$work/data/hub.db")" live "database untouched for a bad name"
  expect_eq "$(json_field "$work/data/restore-result.json" status)" failed "result for a bad name"
  expect_no_file "$work/data/restore-pending.json" "restore marker after a bad name"
}

test_both_markers_leave_the_database_alone() {
  setup v1.0.0
  pending_update "\"backup\":\"$backup_name\"," 1.1.0 1.0.0
  printf '{"backup":"%s","startedAt":"2026-12-22T03:30:00Z"}' "$backup_name" >"$work/data/restore-pending.json"
  start >/dev/null
  expect_eq "$(cat "$work/data/hub.db")" live "database untouched with both markers"
  expect_eq "$(cat "$work/data/hub.db-wal")" live-wal "WAL untouched with both markers"
  expect_no_file "$work/data/restore-pending.json" "restore marker with both markers"
  expect_eq "$(json_field "$work/data/restore-result.json" status)" cancelled "restore result with both markers"
  expect_eq "$(json_field "$work/data/update-pending.json" attempts)" 1 "update still counted"
}

for test in test_rollback_with_backup test_rollback_without_backup test_rollback_without_previous_release \
  test_rollback_requested_from_the_ui test_good_update_is_not_rolled_back test_restore test_restore_refuses_other_paths \
  test_both_markers_leave_the_database_alone test_restore_with_a_full_disk test_rollback_with_a_full_disk \
  test_requested_rollback_with_a_full_disk test_starts_are_counted_without_space \
  test_an_older_set_aside_wal_is_removed test_an_interrupted_rollback_keeps_the_database_set_aside \
  test_a_release_installed_by_hand_is_kept; do
  before=$failures
  "$test"
  if ((failures == before)); then printf 'ok   %s\n' "$test"; else printf 'FAIL %s\n' "$test"; fi
done

if ((failures > 0)); then
  printf '%d check(s) failed; launcher output:\n' "$failures" >&2
  cat "$work/launcher.log" >&2 || true
  exit 1
fi
printf 'All launcher tests passed\n'
