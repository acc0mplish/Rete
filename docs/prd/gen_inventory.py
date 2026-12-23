#!/usr/bin/env python3
"""INVENTORY.md 생성기: 코드에서 식별자를 추출하고 아래 소유 선언과 대조한다.

사용법 (저장소 어디서나):
  gen_inventory.py          INVENTORY.md를 다시 쓴다
  gen_inventory.py --check  쓰지 않고, 파일이 최신인지까지 검사한다

추출 집합은 코드에서만 나온다. 이 파일에는 소유 모듈만 적는다. 미매핑, 코드에 없는 선언,
대상 없는 경로 규칙이 하나라도 있으면 종료 코드 1이며 파일을 쓰지 않는다.
"""
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
OUT = Path(__file__).resolve().parent / "INVENTORY.md"
PROTO = "crates/airhand-proto/src/"
TAURI = "client/src-tauri/src/"
errors = []


def read(path):
    return (ROOT / path).read_text(encoding="utf-8")


def block(path, head):
    """`head`로 시작하는 항목의 중괄호 안쪽. 주석은 지운다."""
    text = re.sub(r"//[^\n]*", "", read(path))
    m = re.search(r"\b" + re.escape(head) + r"\s*\{", text)
    if not m:
        raise SystemExit(f"추출 실패: {path}에 `{head}`가 없음")
    depth, i = 1, m.end()
    while depth:
        depth += {"{": 1, "}": -1}.get(text[i], 0)
        i += 1
    return text[m.end():i - 1]


def items(path, head):
    """enum variant 또는 struct 필드를 [(이름, 번호 또는 None)]으로 돌려준다."""
    out, depth, num, start = [], 0, None, True
    toks = re.finditer(r"#\[|\w+|[{}()\[\],<>=]", src := block(path, head))
    skip = 0
    for t in toks:
        s = t.group()
        if t.start() < skip:
            continue
        if s == "#[":
            d, j = 1, t.end()
            while d:
                d += {"[": 1, "]": -1}.get(src[j], 0)
                j += 1
            m = re.search(r"\bn\((\d+)\)", src[t.start():j])
            if depth == 0 and m:
                num = int(m.group(1))
            skip = j
        elif s in "{([<":
            depth += 1
        elif s in "})]>":
            # open_enum의 `=>`는 괄호가 아니다
            if not (s == ">" and src[t.start() - 1] == "="):
                depth -= 1
        elif s == "," and depth == 0:
            start = True
        elif s == "=" and depth == 0 and out and out[-1][1] is None:
            m = re.match(r"=\s*(\d+)", src[t.start():])
            if m:
                out[-1] = (out[-1][0], int(m.group(1)))
        elif start and depth == 0 and s not in ("pub", "crate"):
            out.append((s, num))
            num, start = None, False
    return out


def commands():
    body = re.search(r"generate_handler!\[(.*?)\]", read(TAURI + "lib.rs"), re.S).group(1)
    return [(c.split("::")[-1].strip(), None) for c in body.split(",") if c.strip()]


def config_keys():
    keys = set()
    for f in ("config.rs", "config/wayland.rs", "config/relays.rs"):
        text = re.sub(r"//[^\n]*", "", read(TAURI + f)).split("#[cfg(test)]\nmod tests")[0]
        keys |= set(re.findall(r'\b(?:doc|old)\s*\.(?:get|get_mut|contains_key|entry)\(\s*"(\w+)"', text))
        keys |= set(re.findall(r'\bput_setting\(\s*&?(?:mut )?\w+,\s*"(\w+)"', text))
        for group in re.findall(r"for key in \[([^\]]*)\]", text):
            keys |= set(re.findall(r'"(\w+)"', group))
    return keys


SECTIONS = {"code", "server_trust", "host", "controller", "paired", "relay", "device"}

# 소유 선언: "모듈: 식별자 식별자 ..."
HOST_MSG = """
core.host: Hello Notice Bye Cursor CursorImage
core.capture-encode: Displays Encoder
clipboard.text-image: Clipboard
clipboard.files: Files
session.direct: Direct MediaPath
session.diagnostics: PathReport
media.mic: Mic
media.camera: Camera
display.privacy: Privacy
input.gamepad: Gamepad Rumble
terminal: Terminal
display.extension: Extension
app.remote: Applications
session.device-action: DeviceAction
session.host-mute: HostMute
display.virtual: VirtualDisplay VirtualLayout
session.view-only: ViewOnly
session.annotation: Annotation
"""
CONTROLLER_MSG = """
core.input: Input
core.controller: Settings RequestKeyframe SelectDisplay View
clipboard.text-image: Clipboard
clipboard.files: Files
media.audio: Audio
session.direct: Direct
media.mic: Mic
media.camera: Camera
display.privacy: Privacy
terminal: Terminal
display.extension: Extend OrientExtension PositionExtension
app.remote: Application
session.host-mute: HostMute
display.virtual: VirtualDisplay VirtualLayout
session.view-only: ViewOnly
session.annotation: Annotate
"""
COMMANDS = """
core.ui-shell: console_url set_language set_theme host_state app_action set_fullscreen window_fullscreen warp_pointer server_config set_server_config set_relays
system.wallpaper: wallpaper_load wallpaper_save
media.audio: set_play_remote_sound
terminal: read_terminal
display.virtual: virtual_display_gpus
clipboard.text-image: clipboard_text
system.popout: popout_set_fullscreen popout_fullscreen popout_focus popout_close popout_app
devices.address-book: devices_load devices_save
system.update: update_status update_check update_install update_open_page update_set_channel update_set_proxy update_set_auto_check
"""
CONFIG = """
core.link: server server_fp server_trust relay
core.identity: code host controller paired
core.ui-shell: language theme
core.controller: software_cursor
media.audio: play_remote_sound
usb.dock: usb_keyboard_mouse
display.privacy: privacy_mode privacy_on_start privacy_saver privacy_saver_usb
display.virtual: virtual_display_gpu
core.host: lock_on_end
terminal: remote_terminal terminal_shell
session.view-only: host_view_only
system.power: prevent_sleep
system.awdl: pause_awdl
system.autostart: autostart
system.update: update_channel update_proxy check_updates
platform.capture-backends: wayland_mode
core.capture-encode: hw_encoder vaapi_device
devices.address-book: device
"""
ACTIONS = """
core.host: KickAll SetLockOnEnd
core.identity: NewCode NewPairing ForgetPaired
session.view-only: SetViewOnly
terminal: SetRemoteTerminal EndTerminal
platform.capture-backends: SetWaylandMode
usb.dock: SetUsbKeyboardMouse
display.virtual: SetVirtualDisplayGpu
display.privacy: SetPrivacySettings
system.power: SetPreventSleep
system.autostart: SetAutostart RefreshAutostart
host.winsvc: StartService
system.awdl: SetPauseAwdl RepairAwdl
core.ui-shell: OpenPermission Quit
system.maintenance: Uninstall
"""
NOTICES = """
core.capture-encode: NoDisplays CaptureFailed CaptureRecovered
platform.capture-backends: Wayland
media.audio: AudioFailed AudioRecovered
core.host: MissingPermissions
system.awdl: Awdl
host.winsvc: WindowsToGo
"""
DEVICE = """
devices.address-book: server code alias name os resume host_key last_used
core.controller: quality mouse swap_ctrl_command view_style
display.privacy: auto_privacy
session.host-mute: auto_host_mute
display.virtual: virtual_display virtual_layout
"""
FILE_MSG = "clipboard.files: Offer Ready List Listing Fetch Credit Cancel Failed"
CTRL_DG = "core.link: Ping Ack Echo Lost Report"
HOST_DG = "core.link: Pong Probe"
MODES = """
core.proto: Desktop
terminal: Terminal
app.remote: Application
session.view-only: ViewOnly
display.extension: Extension
session.device-action: DeviceAction
"""
DEVICE_ACTION = "session.device-action: LockScreen Restart Shutdown PowerMenu"
REFUSAL = """
core.proto: Incompatible
core.identity: PairingRequired
terminal: TerminalUnavailable
app.remote: ApplicationUnavailable
display.extension: ExtensionUnavailable
"""

# 소스 경로 소유. 가장 긴 접두가 이긴다. 공유 경로는 모듈을 여러 개 적는다.
PATHS = """
crates/airhand-proto/src/ core.proto
crates/airhand-proto/src/files.rs core.proto clipboard.files
crates/airhand-proto/src/terminal.rs core.proto terminal
crates/airhand-link/src/ core.link
crates/airhand-link/src/audio.rs media.audio
crates/airhand-link/src/camera.rs media.camera
crates/airhand-link/src/console.rs codec.riv console.web
crates/airhand-link/src/controller/ core.controller
crates/airhand-link/src/direct/ session.direct
crates/airhand-link/src/files/ clipboard.files
crates/airhand-link/src/host/ core.host
crates/airhand-link/src/host/pairing.rs core.identity
crates/airhand-link/src/host/terminal.rs terminal
client/src-tauri/src/ core.ui-shell
client/src-tauri/src/awdl/ system.awdl
client/src-tauri/src/clipboard.rs clipboard.backend
client/src-tauri/src/clipboard/ clipboard.text-image
client/src-tauri/src/clipfiles/ clipboard.files
client/src-tauri/src/config.rs core.identity
client/src-tauri/src/config/ core.identity
client/src-tauri/src/config/wayland.rs platform.capture-backends
client/src-tauri/src/console.rs core.ui-shell console.web
client/src-tauri/src/devices.rs devices.address-book
client/src-tauri/src/ephemeral.rs system.maintenance
client/src-tauri/src/sysinfo.rs system.maintenance
client/src-tauri/src/uninstall.rs system.maintenance
client/src-tauri/src/login_item.rs system.autostart
client/src-tauri/src/metal/ media.metal-decode
client/src-tauri/src/popout.rs system.popout
client/src-tauri/src/tray.rs system.tray
client/src-tauri/src/update/ system.update
client/src-tauri/src/wallpaper.rs system.wallpaper
client/src-tauri/src/winsvc/ host.winsvc
client/src-tauri/src/host/ core.host
client/src-tauri/src/host/annotation/ session.annotation
client/src-tauri/src/host/application.rs app.remote
client/src-tauri/src/host/audio/ media.audio
client/src-tauri/src/host/audio/mute.rs session.host-mute
client/src-tauri/src/host/camera.rs media.camera
client/src-tauri/src/host/capture/ core.capture-encode app.remote
client/src-tauri/src/host/capture/sck.rs platform.capture-backends
client/src-tauri/src/host/capture/wayland.rs platform.capture-backends
client/src-tauri/src/host/capture/wlr.rs platform.capture-backends
client/src-tauri/src/host/capture/x11.rs platform.capture-backends
client/src-tauri/src/host/device_action.rs session.device-action
client/src-tauri/src/host/dock.rs usb.dock
client/src-tauri/src/host/encoder/ core.capture-encode
client/src-tauri/src/host/encoder/riv.rs codec.riv
client/src-tauri/src/host/encoder/riv/ codec.riv
client/src-tauri/src/host/gamepad.rs input.gamepad
client/src-tauri/src/host/gate.rs core.host core.identity
client/src-tauri/src/host/input/ core.input
client/src-tauri/src/host/mic/ media.mic
client/src-tauri/src/host/pace.rs core.capture-encode
client/src-tauri/src/host/pipeline.rs core.capture-encode
client/src-tauri/src/host/power.rs system.power
client/src-tauri/src/host/macos.rs platform.capture-backends
client/src-tauri/src/host/sck.rs platform.capture-backends
client/src-tauri/src/host/wayland.rs platform.capture-backends
client/src-tauri/src/host/wayland/ platform.capture-backends
client/src-tauri/src/host/x11.rs platform.capture-backends
client/src-tauri/src/host/terminal/ terminal
client/src-tauri/src/host/virtual_display/ display.topology display.virtual display.privacy
client/src/ core.ui-shell
client/src/components/Annotation.tsx session.annotation
client/src/components/ApplicationPanel.tsx app.remote
client/src/components/DeviceList.tsx devices.address-book
client/src/components/ExtensionPositionPicker.tsx display.extension
client/src/components/LocalTerminals.tsx terminal
client/src/components/PopoutView.tsx system.popout
client/src/components/TerminalView.tsx terminal
client/src/components/VirtualDisplayPanel.tsx display.virtual
client/src/components/Wallpaper.tsx system.wallpaper
client/src/components/WebUnsupported.tsx console.web
client/src/lib/ core.controller
client/src/lib/annotation.ts session.annotation
client/src/lib/application-window.ts app.remote
client/src/lib/audio-decoder.ts media.audio
client/src/lib/audio-worklet.ts media.audio
client/src/lib/audio.ts media.audio
client/src/lib/backend/web.ts console.web
client/src/lib/camera.ts media.camera
client/src/lib/usb-video.ts media.camera
client/src/lib/devices.ts devices.address-book
client/src/lib/files.ts clipboard.files
client/src/lib/gamepad.ts input.gamepad
client/src/lib/mic-encoder.ts media.mic
client/src/lib/mic-worklet.ts media.mic
client/src/lib/mic.ts media.mic
client/src/lib/opus.ts media.opus
client/src/lib/popout.ts system.popout
client/src/lib/riv-module.ts codec.riv
client/src/lib/riv.ts codec.riv
client/src/lib/term-text.ts terminal
client/src/lib/terminal.ts terminal
client/src/lib/wallpaper.ts system.wallpaper
server/src/ server.relay
server/src/broker/ server.relay server.limits
server/src/broker/limits.rs server.limits
server/src/broker/tokens.rs server.codes
server/src/codes.rs server.codes
web/src/ server.web-console
"""
KINDS = {
    "Core": "core.proto core.link core.host core.controller core.identity core.input core.capture-encode core.ui-shell",
    "Shared": "usb.dock codec.riv media.opus display.topology clipboard.backend session.diagnostics media.metal-decode",
    "Optional": "media.audio media.mic media.camera input.gamepad display.virtual display.privacy display.extension "
    "app.remote session.annotation clipboard.text-image clipboard.files terminal session.view-only "
    "session.device-action session.host-mute session.direct console.web console.tv devices.address-book system.update",
    "Platform": "system.tray system.autostart system.wallpaper system.popout system.awdl system.power host.winsvc "
    "system.maintenance platform.capture-backends",
    "Server": "server.relay server.codes server.limits server.web-console",
}
MODULES = {m: k for k, v in KINDS.items() for m in v.split()}
OUTSIDE = {"console.tv": "android/app/src/main/java/app/airhand/android/ui/tv/"}


def owners(name, spec):
    out = {}
    for line in spec.strip().splitlines():
        module, ids = line.split(":")
        if module not in MODULES:
            errors.append(f"{name}: 모르는 모듈 {module}")
        for i in ids.split():
            if i in out:
                errors.append(f"{name}: {i} 중복 선언 ({out[i]}, {module})")
            out[i] = module
    return out


def table(name, source, found, spec):
    own = owners(name, spec)
    names = [n for n, _ in found]
    for n in names:
        if n not in own:
            errors.append(f"{name}: 미매핑 {n}")
    for n in own:
        if n not in names:
            errors.append(f"{name}: 코드에 없는 선언 {n}")
    rows = [f"### {name} — {len(found)}종", "", f"추출 원본: `{source}`", "", "| 번호 | 식별자 | 소유 모듈 |", "|---|---|---|"]
    rows += [f"| {'—' if num is None else num} | `{n}` | `{own.get(n, '?')}` |" for n, num in found]
    return rows + [""]


def source_files():
    listed = subprocess.run(["git", "ls-files"], cwd=ROOT, capture_output=True, text=True, check=True).stdout.split("\n")
    roots = (PROTO, "crates/airhand-link/src/", TAURI, "client/src/", "server/src/", "web/src/")
    code = re.compile(r"\.(rs|ts|tsx|c|h|m)$")
    test = re.compile(r"(/tests?(/|\.rs$)|_tests?\.rs$|\.test\.tsx?$|\.d\.ts$|/e2e\.rs$)")
    return [f for f in listed if f.startswith(roots) and code.search(f) and not test.search(f)]


def paths():
    rules = {}
    for line in PATHS.strip().splitlines():
        path, *mods = line.split()
        for m in mods:
            if m not in MODULES:
                errors.append(f"경로: 모르는 모듈 {m}")
        rules[path] = mods
    used, by_module, files = set(), {m: set() for m in MODULES}, source_files()
    for f in files:
        hits = [p for p in rules if f == p or (p.endswith("/") and f.startswith(p))]
        if not hits:
            errors.append(f"경로: 미매핑 {f}")
            continue
        best = max(hits, key=len)
        used.add(best)
        for m in rules[best]:
            by_module[m].add(best)
    for p in rules.keys() - used:
        errors.append(f"경로: 대상 파일이 없는 규칙 {p}")
    for m, p in OUTSIDE.items():
        if not (ROOT / p).is_dir():
            errors.append(f"경로: 없는 디렉터리 {p}")
        by_module[m].add(p)
    return by_module, len(files), rules


def build():
    host, ctrl = items(PROTO + "session.rs", "enum HostMsg"), items(PROTO + "session.rs", "enum ControllerMsg")
    cdg, hdg = items(PROTO + "session.rs", "enum ControllerDatagram"), items(PROTO + "session.rs", "enum HostDatagram")
    files = items(PROTO + "files.rs", "enum FileMsg")
    modes = items(PROTO + "handshake.rs", "enum SessionMode")
    dev_actions = items(PROTO + "handshake.rs", "enum DeviceAction")
    refusal = items(PROTO + "handshake.rs", "enum Refusal")
    notices = items(PROTO + "session.rs", "enum Notice")
    actions = items(TAURI + "lib.rs", "enum Action")
    device = items(TAURI + "devices.rs", "struct Device")
    intro = items(PROTO + "handshake.rs", "struct ControllerIntro")
    verdict = items(PROTO + "handshake.rs", "struct HostVerdict")
    cmds, cfg = commands(), config_keys()
    for s in SECTIONS - cfg:
        errors.append(f"config: 코드에 없는 섹션 {s}")
    by_module, n_files, rules = paths()
    versions = dict(re.findall(r"const (S\w+_VERSION): u16 = (\d+)", read(PROTO + "lib.rs")))

    o = [
        "# INVENTORY: 모듈 인벤토리 전수 대조",
        "",
        "`gen_inventory.py`가 만든 파일이다. 직접 고치지 말고 생성기의 소유 선언을 고친 뒤 다시 생성한다.",
        "원본 `INVENTORY.md`(기준 코드 airhand@b853424)는 유실됐다. 이 문서는 2026-12-23에 현 저장소 코드에서 새로 만든 것이며 원본의 복원본이 아니다.",
        "식별자 집합은 코드에서 추출했고, 소유 모듈 배정은 PRD-1을 기준으로 새로 판단한 값이라 검토가 필요하다.",
        "범위는 데스크톱·프로토콜·서버·웹 서버다. Android·iOS 네이티브 코드와 `crates/airhand-mobile`은 대조하지 않는다.",
        "",
        "## 1. 분모 요약",
        "",
        "| 원본군 | 수 | 최대 번호 | 다음 빈 번호 |",
        "|---|---|---|---|",
    ]
    for label, found in (
        ("HostMsg", host), ("ControllerMsg", ctrl), ("FileMsg", files), ("ControllerDatagram", cdg),
        ("HostDatagram", hdg), ("DeviceAction", dev_actions), ("Refusal", refusal), ("Notice", notices),
        ("ControllerIntro 필드", intro), ("HostVerdict 필드", verdict),
    ):
        top = max(n for _, n in found)
        o.append(f"| {label} | {len(found)} | {top} | {top + 1} |")
    keys = sorted(cfg - SECTIONS)
    for label, n in (
        ("SessionMode", len(modes)), ("Tauri 커맨드", len(cmds)), ("config 키", len(keys)),
        ("config 섹션", len(SECTIONS)), ("Action", len(actions)), ("주소록 필드", len(device)),
        ("소스 파일 (테스트 제외)", n_files),
    ):
        o.append(f"| {label} | {n} | — | — |")
    o += ["", f"세션 variant 합계는 {len(host) + len(ctrl)}종, 데이터그램 합계는 {len(cdg) + len(hdg)}종이다. "
          f"`SIGNAL_VERSION`={versions['SIGNAL_VERSION']}, `SESSION_VERSION`={versions['SESSION_VERSION']}.", ""]

    o += ["## 2. 모듈과 현재 위치", "", f"기존 모듈 {len(MODULES)}종이다. 디렉터리 규칙은 더 긴 경로 규칙이 가져간 파일을 뺀 나머지를 뜻한다.",
          "", "| 모듈 | kind | 현재 위치 |", "|---|---|---|"]
    for m, k in MODULES.items():
        where = ", ".join(f"`{p}`" for p in sorted(by_module[m])) or "전용 파일 없음 (식별자만 소유)"
        o.append(f"| `{m}` | {k} | {where} |")
    shared = [(p, ms) for p, ms in rules.items() if len(ms) > 1]
    o += ["", f"여러 모듈이 함께 쓰는 경로는 {len(shared)}건이다: " + ", ".join(f"`{p}`" for p, _ in shared) + ".", ""]

    s = PROTO + "session.rs"
    o += ["## 3. 세션 메시지", ""] + table("HostMsg", s, host, HOST_MSG) + table("ControllerMsg", s, ctrl, CONTROLLER_MSG)
    o += ["## 4. 파일 메시지와 데이터그램", ""] + table("FileMsg", PROTO + "files.rs", files, FILE_MSG)
    o += table("ControllerDatagram", s, cdg, CTRL_DG) + table("HostDatagram", s, hdg, HOST_DG)
    o += ["## 5. Tauri 커맨드와 Action", ""] + table("Tauri 커맨드", TAURI + "lib.rs", cmds, COMMANDS)
    o += table("Action", TAURI + "lib.rs", actions, ACTIONS)
    o += ["## 6. 설정과 주소록", ""]
    o += table("config 키와 섹션", TAURI + "config.rs", [(k, None) for k in keys + sorted(SECTIONS)], CONFIG)
    o += ["섹션: " + ", ".join(f"`{x}`" for x in sorted(SECTIONS)) + ".", ""]
    o += table("주소록 필드", TAURI + "devices.rs", device, DEVICE)
    h = PROTO + "handshake.rs"
    o += ["## 7. 핸드셰이크와 알림", ""] + table("SessionMode", h, modes, MODES)
    o += table("DeviceAction", h, dev_actions, DEVICE_ACTION) + table("Refusal", h, refusal, REFUSAL)
    o += table("Notice", s, notices, NOTICES)
    return "\n".join(o).rstrip() + "\n"


def main():
    text = build()
    if "--check" in sys.argv[1:] and not errors:
        if not OUT.exists() or OUT.read_text(encoding="utf-8") != text:
            errors.append("INVENTORY.md가 코드와 다름. gen_inventory.py를 다시 실행할 것")
    for e in errors:
        print("FAIL", e)
    if errors:
        return 1
    if "--check" not in sys.argv[1:]:
        OUT.write_text(text, encoding="utf-8", newline="\n")
    print("OK 미매핑 0건, 중복 0건")
    return 0


if __name__ == "__main__":
    sys.exit(main())
