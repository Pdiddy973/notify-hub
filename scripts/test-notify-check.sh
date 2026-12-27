#!/usr/bin/env bash
# test-notify-check.sh: runs notify-check.sh with a fake curl, df, mountpoint, and hostname,
# and checks what it would send. Needs jq.
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
failures=0
url='http://hub.example.com:8080/hook/vms/secret-token'

expect() {
  if [[ "$2" == *"$3"* ]]; then
    printf 'ok   %s\n' "$1"
  else
    printf "FAIL %s: expected '%s' in '%s'\n" "$1" "$3" "$2" >&2
    failures=$((failures + 1))
  fi
}

mkdir "$work/bin"
fake() {
  printf '#!%s\n%s\n' "$BASH" "$2" >"$work/bin/$1"
  chmod +x "$work/bin/$1"
}
fake hostname 'echo nas'
# shellcheck disable=SC2016
fake mountpoint '[[ "$2" != /mnt/missing ]]'
fake df 'printf "Use%%\n 84%%\n"'
# Records the arguments, the config file, and the body.
# shellcheck disable=SC2016
fake curl 'printf "%s\n" "$*" >>"$OUT/args"
while (($#)); do [[ "$1" == -K ]] && cat "$2" >>"$OUT/config"; shift; done
cat >>"$OUT/body"'

# Runs the script with its list of checks replaced by $1; prints its error output.
run() {
  rm -f "$work/args" "$work/config" "$work/body"
  sed '/^# edit below/,$d' "$script_dir/notify-check.sh" >"$work/check.sh"
  printf '%s\n' "$1" >>"$work/check.sh"
  OUT="$work" HUB_URL="$url" PATH="$work/bin:$PATH" "$BASH" "$work/check.sh" 2>&1 || true
}
body() { if [[ -s "$work/body" ]]; then jq -c . <"$work/body" | tr -d '\r'; fi; }
sent() { [[ -e "$work/args" ]] && echo yes || echo no; }

run 'check_disk /' >/dev/null
expect 'reports disk usage' "$(body)" \
  '{"host":"nas","check":"disk /","status":"warn","message":"/ is at 84%","value":84,"unit":"%"}'
expect 'gives curl the URL in a config' "$(cat "$work/config")" "url = \"$url\""
if grep -q secret-token "$work/args"; then leaked=yes; else leaked=no; fi
expect 'keeps the token out of the arguments' "$leaked" no

run 'check_disk /mnt/missing' >/dev/null
expect 'reports a disk that is not mounted' "$(body)" '"status":"fail","message":"/mnt/missing is not mounted"'

expect 'explains a value that is not a number' "$(run 'report latency ok fast 12ms')" 'value must be a number'
expect 'sends nothing for a value that is not a number' "$(sent)" no

run 'check_http web http://web.example.com' >/dev/null </dev/null
expect 'follows redirects' "$(head -n 1 "$work/args")" '-fsSL'

fake hostname 'exit 127'
HOSTNAME=nas.example.com run 'report web ok fine' >/dev/null
expect 'uses the name bash knows without the hostname command' "$(body)" '"host":"nas"'
fake hostname 'echo nas'

fake jq 'exit 127'
run 'report web ok fine' >/dev/null
expect 'sends nothing when jq fails' "$(sent)" no

if ((failures > 0)); then
  printf '%d check(s) failed\n' "$failures" >&2
  exit 1
fi
printf 'All health-check script tests passed\n'
