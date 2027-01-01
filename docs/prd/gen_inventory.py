#!/usr/bin/env python3
"""INVENTORY.md 생성기: 코드에서 식별자를 추출하고 소유 선언·매니페스트·경로 실재를 대조한다.

사용법 (저장소 어디서나):
  gen_inventory.py          INVENTORY.md를 다시 쓴다
  gen_inventory.py --check  쓰지 않고, 파일이 최신인지까지 검사한다

추출 집합은 코드에서만 나온다. 이 파일에는 소유 모듈만 적는다. 미매핑, 코드에 없는 선언,
매니페스트 중복 선언, 대상 없는 경로 규칙, 실재하지 않는 경로가 하나라도 있으면 종료 코드 1이며
파일을 쓰지 않는다.

completeness 주장 범위: 데스크톱+프로토콜 범위 (Android/iOS 네이티브와 crates/rete-mobile 제외).

경로 피복·잔여 파일·경로 실재 대조는 작업 트리에 실재하는 파일(git 추적 파일과 무시되지 않은
untracked 파일)만 대상으로 한다. 작업 트리에서 삭제된 추적 파일(uncommitted delete)은 인덱스에
남아 있어도 제외하고, `.gitignore` 생성 산출물(예: `client/src/lib/riv_web.wasm`)은 untracked여도
제외하므로 깨끗한 체크아웃과 CI에서 동일하게 동작한다.
"""
import importlib.util
import json
from fnmatch import fnmatchcase
import re
import subprocess
import sys
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
OUT = Path(__file__).resolve().parent / "INVENTORY.md"
PRD1_PATH = "docs/prd/PRD-1-module-foundation.md"
PRD2_PATH = "docs/prd/PRD-2-protocol.md"
MANIFESTS_PATH = ROOT / "crates/rete-module/seeds/manifests.json"
PROTO = "crates/rete-proto/src/"
TAURI = "client/src-tauri/src/"
errors = []

# M0-05: 동결 분모. 목록이 아니라 수치만 동결한다. 식별자 집합은 코드에서 추출한다.
DENOMINATORS = {
    "session_variants": 60,
    "file_msg": 8,
    "datagram": 7,
    "session_mode": 7,
    "device_action": 4,
    "refusal": 6,
    "commands": 47,
    "config_scalar_keys": 25,
    "config_sections": 7,
    "actions": 24,
    "notice_kinds": 9,
    "device_fields": 16,
    "provisional_declarations": 4,
}

# 선언 필드 대조에 참여하는 신규 모듈 (M0-05: ModuleStandalone 공동 선언).
EXTRA_MODULES = {"files.manager", "net.port-forward"}
CONFIG_SECTIONS = {"code", "server_trust", "host", "controller", "paired", "relay", "device"}
PROTOCOL_GROUPS = [
    ("HostMsg", PROTO + "session.rs", "enum HostMsg"),
    ("ControllerMsg", PROTO + "session.rs", "enum ControllerMsg"),
    ("FileMsg", PROTO + "files.rs", "enum FileMsg"),
    ("ControllerDatagram", PROTO + "session.rs", "enum ControllerDatagram"),
    ("HostDatagram", PROTO + "session.rs", "enum HostDatagram"),
    ("SessionMode", PROTO + "handshake.rs", "enum SessionMode"),
    ("DeviceAction", PROTO + "handshake.rs", "enum DeviceAction"),
    ("Refusal", PROTO + "handshake.rs", "enum Refusal"),
]
MANIFEST_FIELDS = {
    "protocol_variants": None,
    "commands": "Tauri 커맨드",
    "config_keys": "config 키와 섹션",
    "actions": "Action",
    "notice_kinds": "Notice",
    "shared_fields": "주소록 필드",
}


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
    text = read(TAURI + "lib.rs")
    match = re.search(r"generate_handler!\s*\[", text)
    if not match:
        return []
    start = match.end()
    depth = 1
    index = start
    while index < len(text) and depth:
        if text[index] == "[":
            depth += 1
        elif text[index] == "]":
            depth -= 1
        index += 1
    body = text[start:index - 1]
    body = re.sub(r"//[^\n]*", "", body)
    body = re.sub(r"#\[[^\]]*\]", "", body)
    names = []
    for item in body.split(","):
        item = item.strip()
        if not item:
            continue
        name = item.split("::")[-1].strip()
        if name:
            names.append((name, None))
    return names


def config_keys():
    keys = set()
    for f in ("config.rs", "config/wayland.rs", "config/relays.rs"):
        text = re.sub(r"//[^\n]*", "", read(TAURI + f)).split("#[cfg(test)]\nmod tests")[0]
        keys |= set(re.findall(r'\b(?:doc|old)\s*\.(?:get|get_mut|contains_key|entry)\(\s*"(\w+)"', text))
        keys |= set(re.findall(r'\bput_setting\(\s*&?(?:mut )?\w+,\s*"(\w+)"', text))
        for group in re.findall(r"for key in \[([^\]]*)\]", text):
            keys |= set(re.findall(r'"(\w+)"', group))
    return keys


# 소유 선언: "모듈: 식별자 식별자 ..."  (공동 선언은 "모듈+모듈: 식별자")
# M0-05: the 12 new HostMsg/ControllerMsg protocol variants and Refusal::ModuleStandaloneUnavailable
# are generic protocol core (core.proto); SessionMode::ModuleStandalone is the frozen joint
# declaration of files.manager and net.port-forward.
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
core.proto: ModuleControl ModuleBulk CapabilityUpdate ApprovalNotice ModuleRefusal ApprovalCancel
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
core.proto: ModuleControl ModuleBulk CapabilityUpdate ApprovalNotice ApprovalCancel ModuleRefusal
"""
COMMANDS = """
core.ui-shell: console_url set_language set_theme host_state app_action set_fullscreen window_fullscreen warp_pointer server_config set_server_config set_relays tailscale_peers tailscale_accounts tailscale_login tailscale_add_account tailscale_switch_account verify_app_owner session_ocr_config session_ocr_run session_print_pdf
core.host: host_m1_receive_policy_bundle host_m1_apply_approval_outcome host_m1_consume_grant host_m1_release_grant host_m1_expire_grants session_chat
core.identity: vault_settings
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
core.ui-shell: OpenPermission Quit PrepareOtpAccess DropOtpAccess OpenOtpPanel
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
files.manager+net.port-forward: ModuleStandalone
"""
DEVICE_ACTION = "session.device-action: LockScreen Restart Shutdown PowerMenu"
REFUSAL = """
core.proto: Incompatible ModuleStandaloneUnavailable
core.identity: PairingRequired
terminal: TerminalUnavailable
app.remote: ApplicationUnavailable
display.extension: ExtensionUnavailable
"""
SPECS = {
    "HostMsg": HOST_MSG,
    "ControllerMsg": CONTROLLER_MSG,
    "FileMsg": FILE_MSG,
    "ControllerDatagram": CTRL_DG,
    "HostDatagram": HOST_DG,
    "Tauri 커맨드": COMMANDS,
    "Action": ACTIONS,
    "config 키와 섹션": CONFIG,
    "주소록 필드": DEVICE,
    "SessionMode": MODES,
    "DeviceAction": DEVICE_ACTION,
    "Refusal": REFUSAL,
    "Notice": NOTICES,
}
# 소스 경로 소유. 가장 긴 접두가 이긴다. 공유 경로는 모듈을 여러 개 적는다.
PATHS = """
crates/rete-proto/src/*.rs core.proto
crates/rete-proto/src/files.rs core.proto clipboard.files
crates/rete-proto/src/terminal.rs core.proto terminal
crates/rete-link/src/ core.link
crates/rete-link/src/audio.rs media.audio
crates/rete-link/src/camera.rs media.camera
crates/rete-link/src/console.rs codec.riv console.web
crates/rete-link/src/controller/ core.controller
crates/rete-link/src/direct/ session.direct
crates/rete-link/src/files/ clipboard.files
crates/rete-link/src/host/ core.host
crates/rete-link/src/host/pairing.rs core.identity
crates/rete-link/src/host/terminal.rs terminal
client/src-tauri/src/ core.ui-shell
client/src-tauri/src/lib.rs core.ui-shell core.host
client/src-tauri/src/main.rs core.ui-shell core.host
client/src-tauri/src/status.rs core.ui-shell core.host
client/src-tauri/src/desktop_build.rs core.ui-shell core.host
client/src-tauri/src/feature_status.rs core.ui-shell core.host
client/src-tauri/src/feature_status/stream.rs core.ui-shell core.host
client/src-tauri/src/windows_readiness.rs core.ui-shell core.host
client/src-tauri/src/status/lock_on_end.rs core.ui-shell core.host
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
client/src-tauri/src/host/virtual_display/topology.rs display.topology
client/src-tauri/src/host/virtual_display/topology/dpi.rs display.topology
client/src-tauri/src/host/virtual_display/block.rs display.privacy
client/src-tauri/src/host/virtual_display/curtain.m display.privacy
client/src-tauri/src/host/virtual_display/curtain.rs display.privacy
client/src-tauri/src/host/virtual_display/saver.rs display.privacy
client/src-tauri/src/host/virtual_display/saver/cover.rs display.privacy
client/src-tauri/src/host/virtual_display/settings.rs display.privacy
client/src-tauri/src/host/virtual_display/controls.rs display.virtual
client/src-tauri/src/host/virtual_display/device.rs display.virtual
client/src-tauri/src/host/virtual_display/gpu.rs display.virtual
client/src-tauri/src/host/virtual_display/layout.rs display.virtual
client/src-tauri/src/host/virtual_display/mac.m display.virtual
client/src-tauri/src/host/virtual_display/mac.rs display.virtual
client/src-tauri/src/host/virtual_display/mac/lid.rs display.virtual
client/src-tauri/src/host/virtual_display/manager.rs display.virtual
client/src-tauri/src/host/virtual_display/mod.rs display.virtual
client/src-tauri/src/host/virtual_display/plan.rs display.virtual
client/src/ core.ui-shell
client/src/modules/agent-entry.ts core.host
client/src/modules/entries/terminal-agent.tsx core.host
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
OUTSIDE = {"console.tv": "android/app/src/main/java/app/rete/android/ui/tv/"}


def fmt_mods(mods):
    return "+".join(mods)


def owners(name, spec, known_modules=None):
    known = set(MODULES) | EXTRA_MODULES if known_modules is None else known_modules
    out = {}
    for line in spec.strip().splitlines():
        module_part, ids = line.split(":")
        mods = [m.strip() for m in module_part.split("+") if m.strip()]
        if not mods:
            errors.append(f"{name}: 빈 소유 모듈")
            continue
        for m in mods:
            if m not in known:
                errors.append(f"{name}: 모르는 모듈 {m}")
        for i in ids.split():
            if i in out:
                errors.append(f"{name}: {i} 중복 선언 ({fmt_mods(out[i])}, {module_part})")
            else:
                out[i] = mods
    return out


def build_owner_maps():
    outs = {name: owners(name, spec) for name, spec in SPECS.items()}
    for name, spec in SPECS.items():
        _ = spec
    return outs

def parse_provisional():
    text = read(PRD1_PATH)
    marker = "경계 애매 4건의 식별자·임시 소유 모듈 표 (provisional_declarations, 동결):"
    if marker not in text:
        errors.append("PRD-1: provisional 4건 표 없음")
        return {}, None, None
    section = text.split(marker)[1]
    table = {}
    for line in section.splitlines()[1:]:
        if not line.startswith("|"):
            if table:
                break
            continue
        if line.startswith("|---"):
            continue
        cells = [c.strip() for c in line.strip("|").split("|")]
        if len(cells) != 4 or cells[0] == "식별자":
            continue
        ident = cells[0].strip("`")
        module = cells[1].strip("`")
        table[ident] = [module]
    pattern = re.compile(
        r"`([^`]+)`이 `shared_fields\[\]`로 선언하되 소유 모듈은 "
        r"`([^`]+)`이며, `([^`]+)`가 매니페스트 "
        r"`provisional_declarations\[\]`에"
    )
    m = pattern.search(text)
    declarer, owner = (m.group(1), m.group(2)) if m else (None, None)
    if len(table) != DENOMINATORS["provisional_declarations"]:
        errors.append(
            f"PRD-1: provisional 표 {len(table)}행 (기대 {DENOMINATORS['provisional_declarations']})"
        )
    if m is None:
        errors.append("PRD-1: provisional shared_fields 선언 규칙 없음")
    elif owner != m.group(3):
        errors.append(f"PRD-1: provisional 소유자 불일치 ({owner} != {m.group(3)})")
    return table, declarer, owner


def extract():
    ex = {name: items(path, head) for name, path, head in PROTOCOL_GROUPS}
    ex["Notice"] = items(PROTO + "session.rs", "pub enum Notice")
    ex["Action"] = items(TAURI + "lib.rs", "enum Action")
    ex["주소록 필드"] = items(TAURI + "devices.rs", "struct Device")
    ex["Tauri 커맨드"] = commands()
    ex["config 키와 섹션"] = [(k, None) for k in sorted(config_keys())]
    return ex


def validate_owners_and_code(ex, own):
    # Existing INVENTORY tables: bidirectional diff between code extraction and owner declarations.
    for name in SPECS:
        found_names = [n for n, _ in ex[name]]
        for n in found_names:
            if n not in own[name]:
                errors.append(f"{name}: 미매핑 {n}")
        for n in own[name]:
            if n not in found_names:
                errors.append(f"{name}: 코드에 없는 선언 {n}")


def check_denominators(ex):
    counts = {
        "session_variants": len(ex["HostMsg"]) + len(ex["ControllerMsg"]),
        "file_msg": len(ex["FileMsg"]),
        "datagram": len(ex["ControllerDatagram"]) + len(ex["HostDatagram"]),
        "session_mode": len(ex["SessionMode"]),
        "device_action": len(ex["DeviceAction"]),
        "refusal": len(ex["Refusal"]),
        "commands": len(ex["Tauri 커맨드"]),
        "config_scalar_keys": len({k for k, _ in ex["config 키와 섹션"]} - CONFIG_SECTIONS),
        "config_sections": len(CONFIG_SECTIONS),
        "actions": len(ex["Action"]),
        "notice_kinds": len(ex["Notice"]),
        "device_fields": len(ex["주소록 필드"]),
    }
    cfg = {k for k, _ in ex["config 키와 섹션"]}
    for s in sorted(CONFIG_SECTIONS - cfg):
        errors.append(f"config: 코드에 없는 섹션 {s}")
    for label, expected in DENOMINATORS.items():
        if label == "provisional_declarations":
            continue
        if counts[label] != expected:
            errors.append(f"분모 {label}={counts[label]} (동결 {expected})")
    return counts


def load_manifests():
    if not MANIFESTS_PATH.exists():
        errors.append(f"매니페스트 없음: {MANIFESTS_PATH.relative_to(ROOT)}")
        return []
    try:
        data = json.loads(MANIFESTS_PATH.read_text(encoding="utf-8"))
    except Exception as exc:
        errors.append(f"매니페스트 JSON 오류: {exc}")
        return []
    modules = data.get("modules")
    if not isinstance(modules, list):
        errors.append("매니페스트 modules 배열 없음")
        return []
    ids = [m.get("id") for m in modules if isinstance(m, dict)]
    if len(ids) != 61:
        errors.append(f"매니페스트 모듈 수 {len(ids)} (기대 61)")
    if len(set(ids)) != len(ids):
        errors.append("매니페스트 모듈 ID 중복")
    return modules


def expected_manifest_owners(own, provisional_table, provisional_declarer):
    shared = {n: list(mods) for n, mods in own["주소록 필드"].items()}
    for ident in provisional_table:
        if ident in shared:
            shared[ident] = [provisional_declarer] if provisional_declarer else shared[ident]
    provisional = {n: list(mods) for n, mods in provisional_table.items()}
    protocol = {}
    for group, _, _ in PROTOCOL_GROUPS:
        for name, mods in own[group].items():
            qualified = f"{group}::{name}"
            if qualified in protocol:
                errors.append(f"protocol_variants: {qualified} 소유 선언 중복")
            protocol[qualified] = mods
    out = {
        "protocol_variants": protocol,
        "commands": own["Tauri 커맨드"],
        "config_keys": own["config 키와 섹션"],
        "actions": own["Action"],
        "notice_kinds": own["Notice"],
        "shared_fields": shared,
        "provisional_declarations": provisional,
    }
    return out


def manifest_extracted_ids(ex):
    protocol = set()
    for group, _, _ in PROTOCOL_GROUPS:
        for name, _num in ex[group]:
            protocol.add(f"{group}::{name}")
    return {
        "protocol_variants": protocol,
        "commands": {n for n, _ in ex["Tauri 커맨드"]},
        "config_keys": {k for k, _ in ex["config 키와 섹션"]},
        "actions": {n for n, _ in ex["Action"]},
        "notice_kinds": {n for n, _ in ex["Notice"]},
        "shared_fields": {n for n, _ in ex["주소록 필드"]},
    }


def collect_declarations(modules, field):
    pairs = []
    for m in modules:
        if not isinstance(m, dict):
            continue
        mid = m.get("id")
        raw = m.get(field, [])
        if field == "shared_fields":
            if not isinstance(raw, list):
                errors.append(f"매니페스트 {mid}.shared_fields 배열 아님")
                continue
            for entry in raw:
                if not isinstance(entry, dict) or "field" not in entry:
                    errors.append(f"매니페스트 {mid}.shared_fields 항목 형식 오류")
                    continue
                if entry.get("record") != "device":
                    errors.append(f"매니페스트 {mid}.shared_fields record != device: {entry.get('record')}")
                pairs.append((mid, entry["field"]))
        else:
            if not isinstance(raw, list):
                errors.append(f"매니페스트 {mid}.{field} 배열 아님")
                continue
            for ident in raw:
                if not isinstance(ident, str):
                    errors.append(f"매니페스트 {mid}.{field} 문자열 아님")
                    continue
                pairs.append((mid, ident))
    return pairs


def check_declarations(field, extracted_ids, expected_owners, declared_pairs):
    by_id = defaultdict(list)
    for mid, ident in declared_pairs:
        by_id[ident].append(mid)
    for ident in sorted(extracted_ids - set(by_id)):
        errors.append(f"매니페스트 {field}: 미매핑 {ident}")
    for ident in sorted(set(by_id) - extracted_ids):
        errors.append(f"매니페스트 {field}: 코드에 없는 선언 {ident}")
    for ident, mods in sorted(by_id.items()):
        expected = expected_owners.get(ident)
        if expected is None:
            continue
        actual = set(mods)
        exp = set(expected)
        if len(mods) != len(actual):
            errors.append(f"매니페스트 {field}: {ident} 중복 선언 {mods}")
            continue
        if len(exp) > 1:
            if actual != exp:
                errors.append(
                    f"매니페스트 {field}: {ident} 공동 선언 불일치 "
                    f"(선언 {sorted(actual)}, 기대 {sorted(exp)})"
                )
        else:
            if len(actual) > 1:
                errors.append(f"매니페스트 {field}: {ident} 중복 선언 {sorted(actual)}")
            elif actual != exp:
                errors.append(
                    f"매니페스트 {field}: {ident} 소유자 불일치 "
                    f"(선언 {sorted(actual)}, 기대 {sorted(exp)})"
                )
    return {
        "unique": len(by_id),
        "entries": len(declared_pairs),
        "duplicate": sum(1 for mods in by_id.values() if len(mods) != len(set(mods))) + sum(
            1
            for ident, mods in by_id.items()
            if ident in expected_owners
            and len(expected_owners[ident]) == 1
            and len(set(mods)) > 1
        ),
    }


def check_manifests(modules, ex, expected_owners, provisional_table, provisional_declarer):
    extracted = manifest_extracted_ids(ex)
    stats = {}
    for field in ["protocol_variants", "commands", "config_keys", "actions", "notice_kinds"]:
        pairs = collect_declarations(modules, field)
        stats[field] = check_declarations(field, extracted[field], expected_owners[field], pairs)
    # shared_fields: expected declarer differs from provisional owner (PRD-1 section 4).
    shared_pairs = collect_declarations(modules, "shared_fields")
    stats["shared_fields"] = check_declarations(
        "shared_fields", extracted["shared_fields"], expected_owners["shared_fields"], shared_pairs
    )
    # provisional_declarations: exact 4-row table ownership.
    prov_pairs = collect_declarations(modules, "provisional_declarations")
    prov_extracted = set(provisional_table)
    stats["provisional_declarations"] = check_declarations(
        "provisional_declarations",
        prov_extracted,
        expected_owners["provisional_declarations"],
        prov_pairs,
    )
    for ident in sorted(prov_extracted - extracted["shared_fields"]):
        errors.append(f"provisional: Device 필드에 없는 식별자 {ident}")
    shared_by_id = defaultdict(list)
    for mid, ident in shared_pairs:
        shared_by_id[ident].append(mid)
    for ident in sorted(prov_extracted):
        if provisional_declarer and provisional_declarer not in shared_by_id.get(ident, []):
            errors.append(
                f"provisional: {ident}을 {provisional_declarer}.shared_fields가 선언하지 않음"
            )
    if stats["provisional_declarations"]["unique"] != DENOMINATORS["provisional_declarations"]:
        errors.append(
            f"provisional_declarations 수 {stats['provisional_declarations']['unique']} "
            f"(동결 {DENOMINATORS['provisional_declarations']})"
        )
    return stats


def parse_appendix_d():
    text = read(PRD2_PATH)
    if "## 부록 D." not in text:
        errors.append("PRD-2: 부록 D 없음")
        return []
    section = text.split("## 부록 D.")[1].split("## 부록 F.")[0]
    rows = []
    for line in section.splitlines():
        if not line.startswith("|") or line.startswith("|---"):
            continue
        cells = [c.strip() for c in line.strip("|").split("|")]
        if len(cells) != 4 or cells[0] == "방향":
            continue
        direction = cells[0]
        if direction not in ("HostMsg", "ControllerMsg"):
            continue
        m = re.match(r"^(?:n\()?(\d+)(?:\))?$", cells[1])
        if not m:
            continue
        m2 = re.fullmatch(r"`([^`]+)`", cells[2])
        if not m2:
            continue
        rows.append((direction, int(m.group(1)), m2.group(1)))
    if len(rows) != 12:
        errors.append(f"PRD-2 부록 D 신규 variant 행 {len(rows)} (기대 12)")
    return rows


def appendix_d_overlap_errors(new_rows, existing_rows):
    """부록 D 신규 번호와 기존 INVENTORY 3절 번호의 교집합을 검사한다."""
    out = []
    existing = defaultdict(set)
    for direction, number, _name in existing_rows:
        existing[direction].add(number)
    for direction, number, name in new_rows:
        if number in existing[direction]:
            out.append(
                f"부록 D 번호 충돌: {direction} {number} {name} "
                f"vs INVENTORY 3절 기존 번호 {number}"
            )
    return out


def parse_inventory_section3(text):
    rows = []
    section = text.split("## 3. 세션 메시지")[1].split("## 4.")[0]
    direction = None
    for line in section.splitlines():
        if line.startswith("### "):
            direction = line[4:].split()[0]
            continue
        if direction not in ("HostMsg", "ControllerMsg"):
            continue
        if not line.startswith("|") or line.startswith("|---") or line.startswith("| 번호"):
            continue
        cells = [c.strip() for c in line.strip("|").split("|")]
        if len(cells) != 3:
            continue
        num = cells[0]
        m = re.fullmatch(r"`([^`]+)`", cells[1])
        if not num.isdigit() or not m:
            continue
        rows.append((direction, int(num), m.group(1)))
    return rows


def check_appendix_d(inventory_text, ex, appendix_rows):
    new_names = {(d, n) for d, _num, n in appendix_rows}
    inv_rows = parse_inventory_section3(inventory_text)
    existing_rows = [r for r in inv_rows if (r[0], r[2]) not in new_names]
    errors.extend(appendix_d_overlap_errors(appendix_rows, existing_rows))
    # code extraction must carry exactly the Appendix D variant names and numbers.
    extracted_rows = []
    for direction in ("HostMsg", "ControllerMsg"):
        for name, num in ex[direction]:
            extracted_rows.append((direction, num, name))
    by_name = {(d, n): num for d, num, n in extracted_rows}
    for direction, number, name in appendix_rows:
        if (direction, name) not in by_name:
            errors.append(f"부록 D variant 코드 누락: {direction}::{name}")
        elif by_name[(direction, name)] != number:
            errors.append(
                f"부록 D 번호 불일치: {direction}::{name} code={by_name[(direction, name)]} "
                f"appendix={number}"
            )
    # duplicate numbers in the same direction are collisions too.
    seen = defaultdict(list)
    for direction, num, name in extracted_rows:
        if num is not None:
            seen[(direction, num)].append(name)
    for (direction, num), names in sorted(seen.items()):
        if len(names) > 1:
            errors.append(f"variant 번호 중복: {direction} {num} {names}")
    return {
        "appendix_rows": len(appendix_rows),
        "existing_rows": len(existing_rows),
        "intersection": 0,
    }


def tracked_files():
    """작업 트리에 실재하는 저장소 상대 경로 목록.

    git 추적 파일과 무시되지 않은 untracked 파일을 포함하되, 인덱스에 남아 있어도
    작업 트리에서 삭제된 파일(uncommitted delete)과 `.gitignore` 생성 산출물은 제외한다.
    """
    out = subprocess.run(
        ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
        cwd=ROOT,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=True,
    ).stdout
    return [f for f in out.split("\0") if f and (ROOT / f).exists()]


def source_files():
    listed = tracked_files()
    roots = (PROTO, "crates/rete-link/src/", TAURI, "client/src/", "server/src/", "web/src/")
    code = re.compile(r"\.(rs|ts|tsx|c|h|m)$")
    test = re.compile(r"(/tests?(/|\.rs$)|_tests?\.rs$|\.test\.tsx?$|\.d\.ts$|/e2e\.rs$)")
    return [f for f in listed if f.startswith(roots) and code.search(f) and not test.search(f)]


def path_rule_matches(rule, path):
    if path == rule or (rule.endswith("/") and path.startswith(rule)):
        return True
    if is_pattern(rule):
        return fnmatchcase(path, rule.replace("...", "**"))
    return False


def paths():
    rules = {}
    for line in PATHS.strip().splitlines():
        path, *mods = line.split()
        for m in mods:
            if m not in MODULES:
                errors.append(f"경로: 모르는 모듈 {m}")
        rules[path] = mods
    tracked = tracked_files()
    used, by_module, files = set(), {m: set() for m in MODULES}, source_files()
    for f in files:
        hits = [p for p in rules if path_rule_matches(p, f)]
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
        if not is_tracked_dir(p, tracked):
            errors.append(f"경로: 없는 디렉터리 {p}")
        by_module[m].add(p)
    return by_module, len(files), rules


def parse_inventory_locations(text):
    section = text.split("## 2. 모듈과 현재 위치")[1].split("## 3. 세션 메시지")[0]
    out = {}
    for line in section.splitlines():
        m = re.match(r"^\|\s*`([^`]+)`\s*\|\s*[^|]+\|\s*([^|]*)\|$", line)
        if not m:
            continue
        out[m.group(1)] = re.findall(r"`([^`]+)`", m.group(2))
    return out


def is_pattern(path):
    return any(ch in path for ch in "*?[") or "..." in path


def _match_glob_parts(pat_parts, path_parts):
    if not pat_parts:
        return not path_parts
    head = pat_parts[0]
    if head == "**":
        return _match_glob_parts(pat_parts[1:], path_parts) or (
            bool(path_parts) and _match_glob_parts(pat_parts, path_parts[1:])
        )
    if not path_parts:
        return False
    seg = path_parts[0]
    if seg.startswith(".") and not head.startswith("."):
        return False
    return fnmatchcase(seg, head) and _match_glob_parts(pat_parts[1:], path_parts[1:])


def path_matches_glob(path, pattern):
    """glob(`*`는 한 경로 세그먼트, `...`/`**`는 0개 이상 세그먼트)을 repo 상대 경로에 적용한다."""
    pat_parts = pattern.replace("...", "**").split("/")
    return _match_glob_parts(pat_parts, path.split("/"))

def glob_paths(pattern, files=None):
    tracked = tracked_files() if files is None else files
    return [f for f in tracked if path_matches_glob(f, pattern)]

def pattern_match_count(pattern, files=None):
    return len(glob_paths(pattern, files))

def parse_shared_allowlist():
    text = read(PRD1_PATH)
    marker = "공유 허용 목록 15건만 허용한다:"
    if marker not in text:
        errors.append("PRD-1: 공유 허용 목록 문장 없음")
        return {}
    start = text.index(marker)
    end = text.find("목록에 있으나", start)
    if end < 0:
        end = text.find("접두 겹침", start)
    segment = text[start:end]
    out = {}
    for m in re.finditer(r"`([^`]+)`\(([^)]+)\)", segment):
        path = m.group(1)
        mods = {x.strip().strip("`") for x in re.split(r"[·,]", m.group(2)) if x.strip().strip("`")}
        out[path] = mods
    if len(out) != 15:
        errors.append(f"PRD-1 공유 허용 목록 {len(out)}건 (기대 15)")
    return out


def is_tracked_dir(path, files):
    prefix = path.rstrip("/") + "/"
    return any(f.startswith(prefix) for f in files)


def walk_files_under(path, files=None):
    """추적 파일 중 path 자체(파일) 또는 path 아래의 파일을 돌려준다."""
    tracked = tracked_files() if files is None else files
    base = path.rstrip("/")
    prefix = base + "/"
    return {f for f in tracked if f == base or f.startswith(prefix)}


def shared_allowlist_errors(allowlist, actual_shared):
    out = []
    for p in sorted(set(allowlist) - set(actual_shared)):
        out.append(f"공유 허용 목록 썩은 예외: {p}")
    for p in sorted(set(actual_shared) - set(allowlist)):
        out.append(f"공유 허용 목록 밖 공유 경로: {p} ({sorted(actual_shared[p])})")
    for p in sorted(set(allowlist) & set(actual_shared)):
        if allowlist[p] != actual_shared[p]:
            out.append(
                f"공유 허용 목록 모듈 불일치: {p} "
                f"(실제 {sorted(actual_shared[p])}, 허용 {sorted(allowlist[p])})"
            )
    return out


def check_role_paths(modules, inventory_text):
    role_paths = defaultdict(set)
    declared = set()
    for m in modules:
        if not isinstance(m, dict):
            continue
        mid = m.get("id")
        rcp = m.get("role_code_paths", {})
        if not isinstance(rcp, dict):
            errors.append(f"매니페스트 {mid}.role_code_paths 객체 아님")
            continue
        for role, paths in rcp.items():
            if not isinstance(paths, list):
                errors.append(f"매니페스트 {mid}.role_code_paths.{role} 배열 아님")
                continue
            for p in paths:
                if not isinstance(p, str):
                    errors.append(f"매니페스트 {mid}.role_code_paths.{role} 문자열 아님")
                    continue
                declared.add(p)
                role_paths[p].add(mid)
    locations = parse_inventory_locations(inventory_text)
    inventory_paths = {p for toks in locations.values() for p in toks}
    if set(MODULES) - set(locations):
        errors.append(f"INVENTORY 2절 누락 모듈: {sorted(set(MODULES) - set(locations))}")
    for p in sorted(inventory_paths - declared):
        errors.append(f"role_code_paths 차집합: INVENTORY에만 {p}")
    for p in sorted(declared - inventory_paths):
        errors.append(f"role_code_paths 차집합: 매니페스트에만 {p}")
    # Existence: tracked source files only, so gitignored generated artifacts never count.
    tracked = tracked_files()
    tracked_set = set(tracked)
    exact = []
    glob_patterns = []
    for p in sorted(declared | inventory_paths):
        if p.startswith("/") or ".." in Path(p).parts:
            errors.append(f"role_code_paths: 비정규 경로 {p}")
            continue
        if is_pattern(p):
            n = pattern_match_count(p, tracked)
            glob_patterns.append((p, n))
            if n < 1:
                errors.append(f"role_code_paths: glob 매칭 0 {p}")
            continue
        exact.append(p)
        if p.endswith("/"):
            if not is_tracked_dir(p, tracked):
                errors.append(f"role_code_paths: exact 디렉터리 없음 {p}")
        elif p in tracked_set:
            continue
        elif is_tracked_dir(p, tracked):
            errors.append(f"role_code_paths: 디렉터리는 말미 / 필요 {p}")
        else:
            errors.append(f"role_code_paths: exact 경로 없음 {p}")
    if not glob_patterns:
        errors.append(
            "role_code_paths: glob·... 패턴 0 (M0-06는 패턴 매칭 1건 이상 요구)"
        )
    # Shared allowlist: exactly the 8 frozen entries, no stale exceptions.
    allowlist = parse_shared_allowlist()
    actual_shared = {p: mods for p, mods in role_paths.items() if len(mods) > 1}
    shared_errors = shared_allowlist_errors(allowlist, actual_shared)
    errors.extend(shared_errors)
    stale = [e for e in shared_errors if e.startswith("공유 허용 목록 썩은 예외")]
    # Prefix overlap residual file ownership measured over tracked source files.
    exact_owner = {p: tuple(sorted(role_paths.get(p, ()))) for p in exact}
    file_cover = defaultdict(list)
    for p in exact:
        for f in walk_files_under(p, tracked):
            file_cover[f].append((p, exact_owner[p]))
    pattern_owner = {
        p: tuple(sorted(role_paths.get(p, ()))) for p, _count in glob_patterns
    }
    for p, _count in glob_patterns:
        for f in glob_paths(p, tracked):
            file_cover[f].append((p, pattern_owner[p]))
    residual = defaultdict(list)
    residual_files = 0
    prefix_pairs = 0
    containers = set()
    for f, cands in file_cover.items():
        # exact same path already grouped; longest path wins.
        best = max(len(p) for p, _ in cands)
        winners = {p for p, _ in cands if len(p) == best}
        if len(winners) > 1:
            errors.append(f"role_code_paths: 접두 소유 충돌 {f} {sorted(winners)}")
        winner = sorted(winners)[0]
        if winner.endswith("/") or is_tracked_dir(winner, tracked):
            residual[winner].append(f)
            residual_files += 1
    exact_set = set(exact)
    for a in exact:
        if not (a.endswith("/") or is_tracked_dir(a, tracked)):
            continue
        for b in exact:
            if a != b and b.startswith(a):
                prefix_pairs += 1
                containers.add(a)
    residual_rows = []
    for p in sorted(residual):
        files = sorted(residual[p])
        residual_rows.append(
            {
                "path": p,
                "modules": exact_owner.get(p, ()),
                "count": len(files),
                "sample": files[0] if files else "",
            }
        )
    return {
        "declared_paths": len(declared),
        "inventory_paths": len(inventory_paths),
        "diff": 0 if declared == inventory_paths else len(declared ^ inventory_paths),
        "exact_paths": len(exact),
        "glob_patterns": glob_patterns,
        "shared_paths": len(actual_shared),
        "stale_allowlist": len(stale),
        "prefix_pairs": prefix_pairs,
        "containers": len(containers),
        "covered_files": len(file_cover),
        "residual_files": residual_files,
        "residual_rows": residual_rows,
    }


def table(name, source, found, own_map):
    own = own_map[name]
    names = [n for n, _ in found]
    rows = [f"### {name} — {len(found)}종", "", f"추출 원본: `{source}`", "", "| 번호 | 식별자 | 소유 모듈 |", "|---|---|---|"]
    for n, num in found:
        mods = own.get(n, ["?"])
        owner_cell = ", ".join(f"`{m}`" for m in mods)
        rows.append(f"| {'—' if num is None else num} | `{n}` | {owner_cell} |")
    return rows + [""]


def render(ex, own, by_module, n_files, rules, manifest_stats, path_info):
    host, ctrl = ex["HostMsg"], ex["ControllerMsg"]
    cdg, hdg = ex["ControllerDatagram"], ex["HostDatagram"]
    files, modes = ex["FileMsg"], ex["SessionMode"]
    dev_actions, refusal = ex["DeviceAction"], ex["Refusal"]
    notices, actions = ex["Notice"], ex["Action"]
    device, cmds = ex["주소록 필드"], ex["Tauri 커맨드"]
    intro = items(PROTO + "handshake.rs", "struct ControllerIntro")
    verdict = items(PROTO + "handshake.rs", "struct HostVerdict")
    cfg = {k for k, _ in ex["config 키와 섹션"]}
    versions = dict(re.findall(r"const (S\w+_VERSION): u16 = (\d+)", read(PROTO + "lib.rs")))

    o = [
        "# INVENTORY: 모듈 인벤토리 전수 대조",
        "",
        "`gen_inventory.py`가 만든 파일이다. 직접 고치지 말고 생성기의 소유 선언을 고친 뒤 다시 생성한다.",
        "원본 `INVENTORY.md`(기준 코드 rete@b853424)는 유실됐다. 이 문서는 2026-12-23에 현 저장소 코드에서 새로 만든 것이며 원본의 복원본이 아니다.",
        "식별자 집합은 코드에서 추출했고, 소유 모듈 배정은 PRD-1을 기준으로 새로 판단한 값이라 검토가 필요하다.",
        "completeness 주장은 데스크톱+프로토콜 범위로 한정한다. Android·iOS 네이티브 코드와 `crates/rete-mobile`은 대조하지 않는다.",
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
        nums = [n for _, n in found if n is not None]
        if nums:
            top = max(nums)
            o.append(f"| {label} | {len(found)} | {top} | {top + 1} |")
        else:
            o.append(f"| {label} | {len(found)} | — | — |")
    keys = sorted(cfg - CONFIG_SECTIONS)
    for label, n in (
        ("SessionMode", len(modes)), ("Tauri 커맨드", len(cmds)), ("config 키", len(keys)),
        ("config 섹션", len(CONFIG_SECTIONS)), ("Action", len(actions)), ("주소록 필드", len(device)),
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
    o += ["## 3. 세션 메시지", ""] + table("HostMsg", s, host, own) + table("ControllerMsg", s, ctrl, own)
    o += ["## 4. 파일 메시지와 데이터그램", ""] + table("FileMsg", PROTO + "files.rs", files, own)
    o += table("ControllerDatagram", s, cdg, own) + table("HostDatagram", s, hdg, own)
    o += ["## 5. Tauri 커맨드와 Action", ""] + table("Tauri 커맨드", TAURI + "lib.rs", cmds, own)
    o += table("Action", TAURI + "lib.rs", actions, own)
    o += ["## 6. 설정과 주소록", ""]
    o += table("config 키와 섹션", TAURI + "config.rs", [(k, None) for k in keys + sorted(CONFIG_SECTIONS)], own)
    o += ["섹션: " + ", ".join(f"`{x}`" for x in sorted(CONFIG_SECTIONS)) + ".", ""]
    o += table("주소록 필드", TAURI + "devices.rs", device, own)
    h = PROTO + "handshake.rs"
    o += ["## 7. 핸드셰이크와 알림", ""] + table("SessionMode", h, modes, own)
    o += table("DeviceAction", h, dev_actions, own) + table("Refusal", h, refusal, own)
    o += table("Notice", s, notices, own)

    o += ["## 8. 매니페스트 대조와 추출 원본 (M0-05)", ""]
    if manifest_stats:
        o += [
            "코드에서 추출한 식별자 집합과 `crates/rete-module/seeds/manifests.json` 선언을 양방향 대조한다.",
            "",
            "| 선언 필드 | 고유 식별자 | 선언 항목 | 중복 선언 |",
            "|---|---|---|---|",
        ]
        for field in ("protocol_variants", "commands", "config_keys", "actions", "notice_kinds", "shared_fields", "provisional_declarations"):
            st = manifest_stats.get(field, {})
            o.append(f"| `{field}` | {st.get('unique', 0)} | {st.get('entries', 0)} | {st.get('duplicate', 0)} |")
        o += ["", "protocol_variants 공동 선언(ModuleStandalone)은 항목 수에 포함되고 고유 식별자 수에는 한 번만 센다.", ""]
    o += [
        "추출 원본 (동결):",
        "",
        "- `protocol_variants`: " + ", ".join(f"`{path}`의 `{head}`" for _, path, head in PROTOCOL_GROUPS),
        "- `commands`: `client/src-tauri/src/lib.rs`의 `tauri::generate_handler![...]`",
        "- `config_keys`: `client/src-tauri/src/config.rs`, `client/src-tauri/src/config/wayland.rs`, `client/src-tauri/src/config/relays.rs`",
        "- `actions`: `client/src-tauri/src/lib.rs`의 `enum Action`",
        "- `notice_kinds`: `crates/rete-proto/src/session.rs`의 `pub enum Notice`",
        "- `shared_fields`: `client/src-tauri/src/devices.rs`의 `pub struct Device` 필드",
        "- `ApprovalNotice`/`ApprovalCancel`/`ModuleRefusal` payload 타입: `crates/rete-proto/src/capability.rs` (M0-23 소유, `session.rs`가 재수출)",
        "- deferred codec 소유: `ModuleControl`/`ModuleBulk` envelope header는 M0-15, `CapabilityUpdate`는 M0-13 소유다. M0-05는 opaque placeholder와 variant 번호·레인만 선언한다",
        "- completeness 주장 범위: 데스크톱+프로토콜 범위 (Android/iOS 네이티브와 `crates/rete-mobile` 제외)",
        "",
    ]

    if path_info is not None:
        o += ["## 9. role_code_paths 실재 대조 (M0-06)", ""]
        o += [
            f"매니페스트 `role_code_paths` 합집합 {path_info['declared_paths']}개와 INVENTORY 2절 정규화 경로 {path_info['inventory_paths']}개의 양방향 차집합은 {path_info['diff']}건이다.",
            f"exact 경로 {path_info['exact_paths']}개는 git 추적 파일 기준으로 실재한다. glob·`...` 패턴 {len(path_info['glob_patterns'])}개는 각각 1건 이상 매칭한다.",
            f"공유 허용 목록 항목은 {path_info['shared_paths']}건이며 썩은 예외는 {path_info['stale_allowlist']}건이다.",
            f"접두 겹침은 컨테이너 선언 {path_info['containers']}개에서 {path_info['prefix_pairs']}쌍이고, 구체 선언을 뺀 잔여 파일 소유 실측은 {path_info['residual_files']}개 파일이다(전체 피복 파일 {path_info['covered_files']}개, 모두 git 추적 파일 기준).",
            "",
            "| 잔여 소유 컨테이너 경로 | 소유 모듈 | 잔여 파일 수 | 예시 파일 |",
            "|---|---|---|---|",
        ]
        for row in path_info["residual_rows"]:
            mods = ", ".join(row["modules"])
            o.append(f"| {row['path']} | {mods} | {row['count']} | {row['sample']} |")
        o += ["", "seed freeze: passing this check enables the seed freeze declaration (role_code_paths tracked source file existence).", ""]
    return "\n".join(o).rstrip() + "\n"


def optional_registration_errors():
    checker = ROOT / "crates" / "rete-module" / "scripts" / "check_optional_registration.py"
    if not checker.is_file():
        return ["optional registration checker missing: crates/rete-module/scripts/check_optional_registration.py"]
    spec = importlib.util.spec_from_file_location("check_optional_registration", checker)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.check_root(ROOT)


def main():
    ex = extract()
    own = build_owner_maps()
    validate_owners_and_code(ex, own)
    counts = check_denominators(ex)
    provisional_table, provisional_declarer, _provisional_owner = parse_provisional()
    modules = load_manifests()
    expected_owners = expected_manifest_owners(own, provisional_table, provisional_declarer)
    manifest_stats = check_manifests(
        modules, ex, expected_owners, provisional_table, provisional_declarer
    )
    errors.extend(optional_registration_errors())
    by_module, n_files, rules = paths()

    base_text = render(ex, own, by_module, n_files, rules, manifest_stats, None)
    appendix_rows = parse_appendix_d()
    appendix_info = check_appendix_d(base_text, ex, appendix_rows)
    path_info = check_role_paths(modules, base_text)
    text = render(ex, own, by_module, n_files, rules, manifest_stats, path_info)

    if "--check" in sys.argv[1:] and not errors:
        if not OUT.exists() or OUT.read_text(encoding="utf-8") != text:
            errors.append("INVENTORY.md가 코드와 다름. gen_inventory.py를 다시 실행할 것")
    for e in errors:
        print("FAIL", e)
    if errors:
        return 1
    if "--check" not in sys.argv[1:]:
        OUT.write_text(text, encoding="utf-8", newline="\n")
    print("OK 미매핑 0건, 중복 0건, 매니페스트 차집합 0건")
    print("completeness 범위: 데스크톱+프로토콜 범위 (Android/iOS 네이티브와 crates/rete-mobile 제외)")
    print(
        "분모: 세션 variant {session_variants}, FileMsg {file_msg}, 데이터그램 {datagram}, "
        "SessionMode {session_mode}, DeviceAction {device_action}, Refusal {refusal}".format(**DENOMINATORS)
    )
    print(
        "분모: Tauri 커맨드 {commands}, config 키 {config_scalar_keys}+섹션 {config_sections}, "
        "Action {actions}, Notice {notice_kinds}, 주소록 필드 {device_fields}".format(**DENOMINATORS)
    )
    print(
        "부록 D 신규 variant {appendix_rows}행와 INVENTORY 3절 기존 번호 교집합 {intersection}건".format(
            **appendix_info
        )
    )
    print(
        "M0-06 role_code_paths: exact 실재 {exact_paths}, glob·... {n_glob}개 매칭 1건 이상, "
        "공유 허용 {shared_paths}건 썩은 예외 {stale_allowlist}, 차집합 {diff}, 잔여 파일 {residual_files}".format(
            n_glob=len(path_info["glob_patterns"]), **path_info
        )
    )
    print("시드 동결 선언 가능: role_code_paths 파일시스템 실재 대조 PASS")
    print("optional registration: 20 existing Optional modules x 11 facets, missing 0, duplicate 0")
    return 0


if __name__ == "__main__":
    sys.exit(main())
