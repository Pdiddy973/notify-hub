#!/usr/bin/env bash
# install.sh: installs or repairs Notify Hub in a Debian or Ubuntu LXC. Run as root.
# Running it again reinstalls the release and service; the data folder and
# /etc/notify-hub.env are never overwritten. A release that replaces another one gets a copy of the
# database first, as hub.db.before-install.
#
# Optional variables:
#   REPO          GitHub repository (default Pdiddy973/notify-hub)
#   VERSION       release tag to install, such as v0.1.0 (default: the newest stable release)
#   GITHUB_TOKEN  read-only fine-grained token, required for a private repository
set -euo pipefail

REPO="${REPO:-Pdiddy973/notify-hub}"
VERSION="${VERSION:-}"
GITHUB_TOKEN="${GITHUB_TOKEN:-}"

NODE_MAJOR=22
SERVICE_USER=notifyhub
APP_DIR=/opt/notify-hub
DATA_DIR=/var/lib/notify-hub
ENV_FILE=/etc/notify-hub.env
UNIT_FILE=/etc/systemd/system/notify-hub.service
KEEP_RELEASES=3

TAG=""
SERVICE_STARTED=""
PREVIOUS=""
WORK_DIR="$(mktemp -d)"
trap 'rm -rf "$WORK_DIR"' EXIT

log() { printf '\033[1;34m==>\033[0m %s\n' "$*"; }
die() { printf '\033[1;31mError:\033[0m %s\n' "$*" >&2; exit 1; }

# Calls the GitHub API, with the token when one is set; extra arguments go to curl.
github() {
  local url="$1"
  shift
  local args=(-fsSL -H "X-GitHub-Api-Version: 2022-11-28" "$@" "$url")
  if [[ -z "$GITHUB_TOKEN" ]]; then
    curl "${args[@]}"
  else
    # From a config, since other users can see the arguments.
    curl -K <(printf 'header = "Authorization: Bearer %s"\n' "$GITHUB_TOKEN") "${args[@]}"
  fi
}

check_system() {
  [[ $EUID -eq 0 ]] || die "run this as root"
  [[ -r /etc/os-release ]] || die "cannot read /etc/os-release"
  # Read in a subshell: os-release also sets VERSION, which would replace the release tag.
  local os_id
  # shellcheck source=/dev/null
  os_id="$(. /etc/os-release && printf '%s' "${ID:-}")"
  [[ "$os_id" == debian || "$os_id" == ubuntu ]] || die "needs Debian or Ubuntu, found ${os_id:-unknown}"
  command -v systemctl >/dev/null || die "needs systemd"
  local arch
  arch="$(dpkg --print-architecture)"
  [[ "$arch" == amd64 ]] || die "releases are built for amd64 only, found $arch"
}

# Takes the data folder from an existing env file, so the service may write to it.
read_data_dir() {
  [[ -f "$ENV_FILE" ]] || return 0
  local saved
  saved="$(sed -n 's/^DATA_DIR=//p' "$ENV_FILE" | tail -n 1 | tr -d "\"'\r")"
  [[ -n "$saved" ]] || return 0
  [[ "$saved" =~ ^(/[A-Za-z0-9._-]+)+/?$ ]] || die "DATA_DIR in $ENV_FILE must be a full path without spaces"
  DATA_DIR="${saved%/}"
  # The installer changes the owner of the folder, so it must not be one that others use.
  if [[ -d "$DATA_DIR" && -n "$(ls -A "$DATA_DIR")" && "$(stat -c %U "$DATA_DIR")" != "$SERVICE_USER" ]]; then
    die "DATA_DIR $DATA_DIR is in use by $(stat -c %U "$DATA_DIR"); give the hub a folder of its own"
  fi
}

install_packages() {
  log "Installing system packages"
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y -qq curl jq ca-certificates openssl gnupg unattended-upgrades >/dev/null
  cat >/etc/apt/apt.conf.d/20auto-upgrades <<'EOF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
EOF
}

install_node() {
  if command -v node >/dev/null && [[ "$(node -p 'process.versions.node.split(".")[0]')" == "$NODE_MAJOR" ]]; then
    log "Node.js $(node -v) is already installed"
    return
  fi
  log "Installing Node.js $NODE_MAJOR from NodeSource"
  install -d -m 0755 /etc/apt/keyrings
  curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key |
    gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg
  echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_$NODE_MAJOR.x nodistro main" \
    >/etc/apt/sources.list.d/nodesource.list
  apt-get update -qq
  # A newer version that is already there is replaced as well.
  apt-get install -y -qq --allow-downgrades "nodejs=$NODE_MAJOR.*" >/dev/null
  hash -r
  [[ "$(node -p 'process.versions.node.split(".")[0]')" == "$NODE_MAJOR" ]] ||
    die "needs Node.js $NODE_MAJOR, found $(node -v)"
  log "Installed Node.js $(node -v)"
}

create_user_and_folders() {
  if ! id "$SERVICE_USER" &>/dev/null; then
    log "Creating the $SERVICE_USER user"
    useradd --system --home-dir "$DATA_DIR" --no-create-home --shell /usr/sbin/nologin "$SERVICE_USER"
  fi
  install -d -o "$SERVICE_USER" -g "$SERVICE_USER" -m 0755 "$APP_DIR" "$APP_DIR/releases"
  install -d -o "$SERVICE_USER" -g "$SERVICE_USER" -m 0750 "$DATA_DIR" "$DATA_DIR/backups" "$DATA_DIR/adapters"
}

# Picks the newest stable release from GitHub's list. One without a manifest is still being built, or
# its build failed.
newest_release() {
  jq -e '
    [.[] | select((.draft or .prerelease) | not)
      | select(.tag_name | test("^v[0-9]+[.][0-9]+[.][0-9]+$"))
      | . as $release
      | select(any(.assets[]; .name == "notify-hub-\($release.tag_name).manifest.json"))]
    | max_by(.tag_name | ltrimstr("v") | split(".") | map(tonumber)) // empty'
}

# Copies the database with its WAL while the service is stopped, since a new release changes it.
set_database_copy_aside() {
  local previous="$1" ext copy="$DATA_DIR/hub.db.before-install"
  [[ -f "$DATA_DIR/hub.db" ]] || return 0
  log "Copying the database before changing from $previous to $TAG"
  systemctl stop notify-hub 2>/dev/null || true
  rm -f "$copy" "$copy-wal" "$copy-shm"
  for ext in "" -wal -shm; do
    [[ -e "$DATA_DIR/hub.db$ext" ]] || continue
    if ! cp -p "$DATA_DIR/hub.db$ext" "$copy$ext"; then
      rm -f "$copy" "$copy-wal" "$copy-shm"
      systemctl start notify-hub || true
      die "the database could not be copied; check the free disk space. $previous is still installed"
    fi
  done
  PREVIOUS="$previous"
}

# Downloads the release tarball and checksum, verifies them, and extracts to releases/<tag>.
install_release() {
  local api="https://api.github.com/repos/$REPO/releases" release
  if [[ -n "$VERSION" ]]; then
    release="$(github "$api/tags/$VERSION")" || die "release $VERSION not found in $REPO"
  else
    release="$(github "$api?per_page=50" | newest_release)" ||
      die "no finished release found in $REPO (for a private repository, set GITHUB_TOKEN)"
  fi
  TAG="$(jq -r '.tag_name' <<<"$release")"
  log "Downloading release $TAG"

  local name="notify-hub-$TAG.tar.gz" file url
  for file in "$name" "$name.sha256"; do
    url="$(jq -r --arg name "$file" '.assets[] | select(.name == $name) | .url' <<<"$release")"
    [[ -n "$url" ]] || die "release $TAG has no file named $file"
    github "$url" -H "Accept: application/octet-stream" -o "$WORK_DIR/$file"
  done
  (cd "$WORK_DIR" && sha256sum --check --quiet "$name.sha256") || die "checksum mismatch for $name"

  local target="$APP_DIR/releases/$TAG" previous=""
  if [[ -L "$APP_DIR/current" ]]; then previous="$(basename "$(readlink "$APP_DIR/current")")"; fi
  rm -rf "$target.partial"
  mkdir -p "$target.partial"
  tar -xzf "$WORK_DIR/$name" -C "$target.partial"
  if [[ -n "$previous" && "$previous" != "$TAG" ]]; then set_database_copy_aside "$previous"; fi
  rm -rf "$target"
  mv "$target.partial" "$target"
  chown -R "$SERVICE_USER:$SERVICE_USER" "$target"
  ln -sfn "releases/$TAG" "$APP_DIR/current"
  chown -h "$SERVICE_USER:$SERVICE_USER" "$APP_DIR/current"
}

# Keeps the newest releases and always the current one.
prune_releases() {
  local current dir
  current="$(readlink "$APP_DIR/current")"
  find "$APP_DIR/releases" -mindepth 1 -maxdepth 1 -type d -printf '%T@ %p\n' |
    sort -rn | tail -n +$((KEEP_RELEASES + 1)) | cut -d' ' -f2- |
    while read -r dir; do
      if [[ "releases/$(basename "$dir")" != "$current" ]]; then rm -rf "$dir"; fi
    done
}

write_env_file() {
  if [[ -f "$ENV_FILE" ]]; then
    log "Keeping the existing $ENV_FILE"
    return
  fi
  log "Writing $ENV_FILE with a new APP_SECRET"
  install -m 0640 -o root -g "$SERVICE_USER" /dev/null "$ENV_FILE"
  cat >"$ENV_FILE" <<EOF
APP_SECRET=$(od -An -tx1 -N32 /dev/urandom | tr -d ' \n')
PORT=8080
HTTPS_PORT=8443
DATA_DIR=$DATA_DIR
LOG_LEVEL=info
EOF
}

install_service() {
  log "Installing the launcher and systemd service"
  install -m 0755 -o "$SERVICE_USER" -g "$SERVICE_USER" "$APP_DIR/current/scripts/launcher.sh" "$APP_DIR/launcher.sh"
  cat >"$UNIT_FILE" <<EOF
[Unit]
Description=Notify Hub
After=network-online.target
Wants=network-online.target

[Service]
User=$SERVICE_USER
EnvironmentFile=$ENV_FILE
ExecStart=$APP_DIR/launcher.sh
Restart=always
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=$APP_DIR $DATA_DIR
UMask=0027

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  systemctl enable --quiet notify-hub
  SERVICE_STARTED="$(date '+%Y-%m-%d %H:%M:%S')"
  systemctl restart notify-hub
}

wait_for_health() {
  local port https_port ip
  port="$(sed -n 's/^PORT=//p' "$ENV_FILE")"
  port="${port:-8080}"
  https_port="$(sed -n 's/^HTTPS_PORT=//p' "$ENV_FILE")"
  https_port="${https_port:-8443}"
  for _ in $(seq 1 30); do
    if curl -fsS "http://127.0.0.1:$port/health" >/dev/null 2>&1; then
      ip="$(hostname -I | awk '{ for (i = 1; i <= NF; i++) if (!ip && $i !~ /:/) ip = $i } END { print ip }')"
      ip="${ip:-$(hostname)}"
      # The certificate is self-signed, so -k: this checks only that HTTPS answers.
      if [[ "$https_port" != "0" ]] && curl -kfsS "https://127.0.0.1:$https_port/health" >/dev/null 2>&1; then
        log "Notify Hub $TAG is running at https://$ip:$https_port"
        log "The browser warns once about the self-signed certificate; accept it to continue."
        log "Webhooks use http://$ip:$port"
      else
        log "Notify Hub $TAG is running at http://$ip:$port"
      fi
      show_setup_code
      return
    fi
    sleep 1
  done
  if [[ -n "$PREVIOUS" ]]; then
    log "To go back to $PREVIOUS: stop notify-hub, delete hub.db, hub.db-wal, and hub.db-shm in $DATA_DIR,"
    log "rename the hub.db.before-install files there to hub.db, and run this script with VERSION=$PREVIOUS"
  fi
  die "the service did not answer on /health; see: journalctl -u notify-hub -n 50"
}

# Prints the one-time code the hub logs while no admin account exists.
show_setup_code() {
  local code=""
  for _ in $(seq 1 5); do
    code="$(journalctl -u notify-hub --since "$SERVICE_STARTED" --no-pager -o cat 2>/dev/null |
      grep -oE 'First-run setup code: [0-9A-Z-]+' | tail -n 1 | sed 's/.*: //')" || true
    if [[ -n "$code" ]]; then break; fi
    sleep 1
  done
  if [[ -n "$code" ]]; then
    log "First-run setup code: $code (the setup page asks for it)"
  fi
}

check_system
install_packages
install_node
read_data_dir
create_user_and_folders
install_release
prune_releases
write_env_file
install_service
wait_for_health
