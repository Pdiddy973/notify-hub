#!/usr/bin/env bash
# notify-check.sh: run checks and report each result to the hub
# Needs bash, curl, and jq. Run it from cron: */5 * * * * /opt/notify-check.sh
HUB_URL="${HUB_URL:-http://hub.local:8080/hook/health-vms/YOUR_TOKEN}"
HOST="$(hostname -s)"

# send one result: check name, status (ok|warn|fail), message, optional value and unit
report() {
  local check="$1" status="$2" message="$3" value="${4:-null}" unit="${5:-}"
  jq -n --arg host "$HOST" --arg check "$check" --arg status "$status" \
        --arg message "$message" --argjson value "$value" --arg unit "$unit" \
        '{host:$host, check:$check, status:$status, message:$message, value:$value, unit:$unit}' |
    curl -fsS -m 10 -X POST "$HUB_URL" -H 'Content-Type: application/json' -d @- >/dev/null ||
    echo "hub unreachable for check: $check" >&2
}

# disk usage on a mount point: warn at 80%, fail at 90%
check_disk() {
  local mount="$1" pct
  pct=$(df --output=pcent "$mount" 2>/dev/null | tail -1 | tr -dc '0-9')
  if [ -z "$pct" ]; then report "disk $mount" fail "$mount could not be read"
  elif [ "$pct" -ge 90 ]; then report "disk $mount" fail "$mount is at ${pct}%" "$pct" "%"
  elif [ "$pct" -ge 80 ]; then report "disk $mount" warn "$mount is at ${pct}%" "$pct" "%"
  else report "disk $mount" ok "$mount is at ${pct}%" "$pct" "%"
  fi
}

# HTTP endpoint answers with a success code
check_http() {
  local name="$1" url="$2"
  if curl -fsS -m 10 -o /dev/null "$url"; then report "$name" ok "$url responded"
  else report "$name" fail "$url did not respond"
  fi
}

# systemd unit is active
check_service() {
  local unit="$1"
  if systemctl is-active --quiet "$unit"; then report "service $unit" ok "$unit is running"
  else report "service $unit" fail "$unit is not running"
  fi
}

# edit below: list the checks for this machine
check_disk /
# check_http "plex" "http://localhost:32400/identity"
# check_service docker
