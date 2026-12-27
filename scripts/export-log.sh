#!/usr/bin/env bash
# Exports the message log as JSON lines: one message per line with its headers, raw payload,
# result, and deliveries. Run as root on the hub's LXC; it only reads the database.
#   export-log.sh [source-id]
set -euo pipefail

APP_DIR="${APP_DIR:-/opt/notify-hub}"
ENV_FILE="${ENV_FILE:-/etc/notify-hub.env}"
if [[ -z "${DATA_DIR:-}" && -r "$ENV_FILE" ]]; then
  DATA_DIR="$(sed -n 's/^DATA_DIR=//p' "$ENV_FILE" | tail -n 1 | tr -d "\"'\r")"
fi
DATA_DIR="${DATA_DIR:-/var/lib/notify-hub}"
OUT="${OUT:-/root/notify-hub-log-$(date +%Y%m%d-%H%M%S).jsonl}"

[[ $EUID -eq 0 || -n "${ALLOW_NON_ROOT:-}" ]] || { echo "Run this as root." >&2; exit 1; }

# The file holds names and addresses from payloads, so it is created new, for its owner only.
OUT="$(realpath -m -- "$OUT")"
umask 077
set -o noclobber
: >"$OUT" || { echo "Choose a file that does not exist yet." >&2; exit 1; }
set +o noclobber
cd /
# Runs as the service user, so SQLite never leaves files the hub cannot write.
runuser -u notifyhub -- node - "$APP_DIR" "$DATA_DIR" "${1:-}" >"$OUT" <<'NODE' || { rm -f -- "$OUT"; exit 1; }
const { writeSync } = require('node:fs');
const [app, data, source] = process.argv.slice(2);
const Database = require(`${app}/current/node_modules/better-sqlite3`);
const db = new Database(`${data}/hub.db`, { readonly: true, fileMustExist: true });
const deliveries = db.prepare(
  'SELECT channel_id, status, attempt, error, sent_at FROM deliveries WHERE message_id = ? ORDER BY id',
);
const messages = db.prepare("SELECT * FROM messages WHERE ? IN ('', source_id) ORDER BY id");
let count = 0;
for (const row of messages.iterate(source)) {
  const line = Buffer.from(
    `${JSON.stringify({
      ...row,
      headers: JSON.parse(row.headers),
      normalized: JSON.parse(row.normalized ?? 'null'),
      deliveries: deliveries.all(row.id),
    })}\n`,
  );
  for (let sent = 0; sent < line.length; ) sent += writeSync(1, line, sent);
  count += 1;
}
console.error(`${count} messages exported`);
NODE
echo "Saved to $OUT"
