#!/usr/bin/env bash
set -euo pipefail
umask 077

fail() { printf 'WLR reconnect: %s\n' "$1" >&2; exit 1; }

[[ $(uname -s) == Linux && $(uname -m) == aarch64 && -f /.dockerenv && $UID == 1000 ]] ||
  fail 'requires the isolated Linux ARM64 container and UID 1000'
[[ ${RETE_ISOLATED_WLR_TEST:-} == 346 && -z ${DISPLAY+x} ]] ||
  fail 'missing isolation opt-in or DISPLAY is set'
interfaces=(/sys/class/net/*)
[[ ${#interfaces[@]} == 1 && ${interfaces[0]} == /sys/class/net/lo && -e ${interfaces[0]} ]] ||
  fail 'loopback must be the only network interface'

run=/tmp/rete-wlr-346
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)
cache=/Volumes/DEV-Cache/Rete
server=$cache/targets/lanes/CMP-29/workspace/debug/rete-server
activate=/Users/yong/DEV/Rete/.local/rete-forge/activate
[[ $(realpath -e /tmp) == /tmp && $(stat -f -c %T /tmp) == tmpfs &&
   $(stat -c %u /tmp) == 0 && -k /tmp ]] ||
  fail '/tmp must be container tmpfs'
[[ -x $server && -f $server && -r $activate ]] || fail 'fixture server or Forge activation missing'
case $(realpath -e -- "${HOME:-/nonexistent}") in
  /Volumes/DEV-Cache/*) [[ -d $HOME && -O $HOME ]] || fail 'fixture HOME must be owned' ;;
  *) fail 'requires a dedicated DEV-Cache fixture HOME' ;;
esac
mkdir -m 700 -- "$run" || fail 'cannot reserve fresh fixture directory'
mkdir -m 700 -- "$run"/{runtime,data,config,cache,state,home,tmp}
exec 3>&2
exec >"$run/runner.log" 2>&1
trap 'printf "WLR reconnect: unexpected error at line %s\n" "$LINENO" >&3' ERR
fail() { printf 'WLR reconnect: %s\n' "$1" >&3; exit 1; }

unset WAYLAND_SOCKET SWAYSOCK DISPLAY WAYLAND_DISPLAY XDG_RUNTIME_DIR I3SOCK
unset DBUS_SESSION_BUS_ADDRESS DBUS_STARTER_ADDRESS DBUS_STARTER_BUS_TYPE
unset SESSION_MANAGER XAUTHORITY RETE_TEST_SWAY_IPC RETE_TEST_WEV_PID RETE_TEST_WEV_ID
export XDG_RUNTIME_DIR=$run/runtime XDG_DATA_HOME=$run/data XDG_CONFIG_HOME=$run/config
export XDG_CACHE_HOME=$run/cache XDG_STATE_HOME=$run/state TMPDIR=$run/tmp
export XDG_SESSION_TYPE=wayland WLR_HEADLESS_OUTPUTS=2 WLR_BACKENDS=headless WLR_RENDERER=pixman
export CARGO_NET_OFFLINE=true RETE_SERVER=127.0.0.1:7383

verifier=verify-wlr-reconnect.py
if [[ -v RETE_TEST_IME_COMMITS ]]; then
  python3 -B - <<'PY' || fail 'invalid IME commit samples'
import json
import os

try:
    commits = json.loads(os.environ["RETE_TEST_IME_COMMITS"])
except (KeyError, ValueError, RecursionError):
    raise SystemExit(1) from None
if commits != ["각", "닭", "한", "\u97d3", "A", "글", "한", "한"]:
    raise SystemExit(1)
PY
  verifier=verify-wlr-korean.py
fi

python3 -B - <<'PY' || fail 'invalid browser fixture coordinates'
import os
import re
from decimal import Decimal

for axis, expected in (("X", "0.25"), ("Y", "0.75")):
    value = os.environ.get(f"RETE_TEST_CLICK_{axis}", "")
    if not re.fullmatch(r"[0-9]+\.[0-9]+", value) or abs(Decimal(value) - Decimal(expected)) > Decimal("0.01"):
        raise SystemExit(1)
PY

cd "$root/client/src-tauri"
source "$activate" || fail 'Forge activation failed'
case $(realpath -m -- "${CARGO_TARGET_DIR:-/nonexistent}") in
  "$cache"/targets/*) ;;
  *) fail 'Forge target must be under DEV-Cache' ;;
esac
cd "$run"

# Each owned background job gets its own process group, including Sway's private bus.
set -m
groups=()
cleanup() {
  local group
  for group in "${groups[@]}"; do kill -TERM -- "-$group" 2>/dev/null || true; done
  sleep 0.2
  for group in "${groups[@]}"; do
    kill -KILL -- "-$group" 2>/dev/null || true
    wait "$group" 2>/dev/null || true
  done
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

await_ready() {
  local pid=$1 description=$2
  shift 2
  for ((attempt = 0; attempt < 100; attempt++)); do
    kill -0 "$pid" 2>/dev/null || fail "$description process exited"
    if "$@"; then return; fi
    sleep 0.1
  done
  fail "$description readiness timed out"
}

owned_socket() { [[ -S $1 && ! -L $1 && -O $1 ]]; }

cat >sway.conf <<'EOF'
xwayland disable
output HEADLESS-1 mode --custom 1280x720 position 0 0 scale 1 transform normal
output HEADLESS-2 mode --custom 1080x1920 position 1280 0 scale 2 transform normal
workspace 2 output HEADLESS-2
EOF
env -u WAYLAND_DISPLAY -u DBUS_SESSION_BUS_ADDRESS HOME="$run/home" \
  dbus-run-session -- sway -c "$run/sway.conf" >sway.log 2>&1 &
sway_pid=$!
groups+=("$sway_pid")

find_display() {
  local sockets=("$XDG_RUNTIME_DIR"/sway-ipc."$UID".*.sock)
  [[ ${#sockets[@]} == 1 ]] && owned_socket "${sockets[0]}" &&
    owned_socket "$XDG_RUNTIME_DIR/wayland-1" || return 1
  export RETE_TEST_SWAY_IPC=${sockets[0]} WAYLAND_DISPLAY=wayland-1
}
await_ready "$sway_pid" 'Sway display' find_display
[[ ! -L $XDG_RUNTIME_DIR && -O $XDG_RUNTIME_DIR && $(stat -c %a "$XDG_RUNTIME_DIR") == 700 ]] ||
  fail 'invalid runtime directory'
export DBUS_SESSION_BUS_ADDRESS=unix:path=$run/no-portal

ipc() { timeout 2s swaymsg -s "$RETE_TEST_SWAY_IPC" -r "$@"; }
ipc -t get_outputs | jq -e '
  def output($name; $scale; $rect; $width; $height):
    .active and .name == $name and .scale == $scale and .transform == "normal"
    and .rect == $rect and .current_mode.width == $width and .current_mode.height == $height;
  length == 2 and
  any(.[]; output("HEADLESS-1"; 1; {x:0,y:0,width:1280,height:720}; 1280; 720)) and
  any(.[]; output("HEADLESS-2"; 2; {x:1280,y:0,width:540,height:960}; 1080; 1920))
' >/dev/null || fail 'unexpected headless output geometry'
ipc 'focus output HEADLESS-2; workspace number 2' >/dev/null ||
  fail 'cannot select the portrait workspace'
HOME="$run/home" stdbuf -oL wev >wev.log 2>wev.stderr &
wev_pid=$!
groups+=("$wev_pid")
window_ready() {
  local id
  id=$(ipc -t get_tree | jq -er --argjson pid "$wev_pid" '
    [.. | objects | select(.app_id != null or .pid != null or .window != null or .shell != null)] |
    select(length == 1 and .[0].app_id == "wev" and .[0].shell == "xdg_shell"
      and .[0].pid == $pid and .[0].focused) |
    .[0].id | select(type == "number")
  ') || return 1
  wev_id=$id
}
await_ready "$wev_pid" 'wev window' window_ready
ipc "[con_id=$wev_id] fullscreen enable" >/dev/null || fail 'cannot fullscreen wev'
ipc -t get_tree | jq -e --argjson pid "$wev_pid" '
  [.. | objects | select(.app_id != null or .pid != null or .window != null or .shell != null)] |
  length == 1 and .[0].app_id == "wev" and .[0].shell == "xdg_shell"
  and .[0].pid == $pid and .[0].focused
  and .[0].fullscreen_mode == 1 and .[0].rect == {x:1280,y:0,width:540,height:960}
' >/dev/null || fail 'wev does not fill the portrait output'
if [[ -v RETE_TEST_IME_COMMITS ]]; then
  export RETE_TEST_WEV_PID="$wev_pid" RETE_TEST_WEV_ID="$wev_id"
fi

printf 'wayland_mode = "wlr"\n' >config.toml
env -i PATH=/usr/bin:/bin HOME="$run/home" TMPDIR="$run/tmp" \
  RETE_LISTEN="$RETE_SERVER" RETE_CERT="$run/cert.pem" RETE_KEY="$run/key.pem" \
  RETE_DB="$run/rete.db" RETE_CERT_NAMES=localhost RUST_LOG=info "$server" >server.log 2>&1 &
server_pid=$!
groups+=("$server_pid")
await_ready "$server_pid" 'relay' grep -Fq "Rete server started on udp://$RETE_SERVER," server.log

(
  cd "$root/client/src-tauri" || exit 1
  timeout -k 5s 600s cargo test --locked --lib -- --ignored --exact e2e::monitor_resume::isolated_wlr_resume --test-threads=1
) >rust.log 2>&1 || fail 'isolated Rust fixture failed'
# libc output can separate the test prefix from its status.
awk '
  /^test result:/ {
    if (tests != 1 || ++summaries != 1 ||
        $0 !~ /^test result: ok\. 1 passed; 0 failed; 0 ignored; 0 measured; [0-9]+ filtered out;( finished in [0-9]+\.[0-9]+s)?$/)
      invalid = 1
    next
  }
  /^test .* \.\.\./ {
    if (++tests != 1 || $0 !~ /^test e2e::monitor_resume::isolated_wlr_resume \.\.\.([[:space:]]|$)/)
      invalid = 1
  }
  /^(test .* \.\.\. )?(FAILED|ignored)([[:space:],]|$)/ { invalid = 1 }
  END { exit (invalid || tests != 1 || summaries != 1) }
' rust.log || fail 'expected one passing isolated_wlr_resume test'

kill -0 "$wev_pid" 2>/dev/null || fail 'wev exited before the final check'
timeout 5s python3 -B "$root/client/scripts/$verifier" <wev.log >&3 ||
  fail 'final Wayland event comparison failed'
printf 'WLR reconnect: fixture passed\n' >&3
