# 로컬 WAN 합성 하네스 런북 (#178)

한 호스트의 루프백(127.0.0.1)에서만 실행하는 비공개 합성 실험이다. 실제 기기·외부 네트워크·실제 자격 증명·배포·전역 설정 변경은 없다. 재실행 결과는 공식 증거가 아니며 실제 네트워크 패킷 손실을 뜻하지 않는다.

## 사전 조건
- 아래 명령은 저장소 루트의 **같은 셸**에서 이어서 실행한다.
- Rete DEV-Cache 호스트에서는 1단계 Cargo 실행 전에 같은 셸에서 프로젝트의 Forge 환경 활성화를 source하고 종료 코드 0을 확인한다. 실패하면 중단한다.
- 이미 설치된 Rust/Cargo, Python 3.11+ + Python Playwright, Google Chrome만 사용한다. 드라이버는 Python Playwright로 Google Chrome 채널 `chrome`을 headless 실행한다. 패키지 설치·설정 파일 수정은 하지 않는다.
- 의존성은 lockfile과 일치하는 로컬 캐시에 이미 있어야 한다. 이 연습은 의존성을 네트워크에서 내려받지 않아야 하므로 Cargo는 lockfile 기준 `--frozen`으로 실행한다.
- `benchmark/wan-scene.js`는 UTF-8 일반 파일이며 현재 사용자 소유, 심볼릭 링크 아님, 그룹/기타 쓰기 비트 없음이어야 한다. 드라이버는 자기 위치를 기준으로 이 파일을 읽는다.

## 1. 릴리스 테스트 프로그램 빌드·선택
아래 블록은 `set -eu`와 `umask 077`로 시작한다. `mktemp -d`로 만든 디렉터리의 실제 경로를 `cd -P`와 `pwd -P`로 구해 `PRIV`에 두고, `CARGO_TARGET_DIR`을 그 아래 절대 경로로 지정한다. Cargo JSON에서 `reason=compiler-artifact`, `profile.test=true`, `target.name`이 `rete-server` 또는 `rete_server`, 파일명 `rete_server-<소문자 16진수 16자>`인 실행 파일을 정확히 하나 고른다. 선택한 프로그램만 `chmod 700`한 뒤 현재 사용자 소유의 일반 파일이고 정확히 `0700`인지 확인한다. `TEST=broker::tests::local_wan_probe::local_wan_probe`로 지정한 대상에 대해 `--list --ignored --exact "$TEST"`는 성공해야 하며 정확히 `$TEST: test` 한 줄을 포함해야 한다. libtest 요약 출력은 허용한다.

```sh
set -eu
python3 -I -B -c 'import sys; sys.exit(0 if sys.version_info >= (3,11) else 1)'
umask 077
RAW=$(mktemp -d)
PRIV=$(cd -P "$RAW" && pwd -P)
chmod 700 "$PRIV"
CARGO_TARGET_DIR="$PRIV/target"
export CARGO_TARGET_DIR
mkdir -p "$CARGO_TARGET_DIR"

cargo test --release --frozen -p rete-server --no-run --message-format=json > "$PRIV/artifacts.jsonl"

BIN=$(python3 - "$PRIV/artifacts.jsonl" <<'PY'
import json, os, re, sys
found = []
with open(sys.argv[1], encoding="utf-8") as stream:
    for line in stream:
        if not line.strip():
            continue
        msg = json.loads(line)
        target = msg.get("target") or {}
        profile = msg.get("profile") or {}
        exe = msg.get("executable")
        if (
            msg.get("reason") == "compiler-artifact"
            and profile.get("test") is True
            and target.get("name") in ("rete-server", "rete_server")
            and isinstance(exe, str)
            and os.path.isabs(exe)
            and re.fullmatch(r"rete_server-[0-9a-f]{16}", os.path.basename(exe))
        ):
            found.append(exe)
if len(found) != 1:
    raise SystemExit(f"expected one rete-server test artifact, got {len(found)}")
print(found[0])
PY
)
chmod 700 "$BIN"
python3 - "$BIN" <<'PY'
import os, stat, sys
st = os.lstat(sys.argv[1])
if not (
    stat.S_ISREG(st.st_mode)
    and st.st_uid == os.geteuid()
    and stat.S_IMODE(st.st_mode) == 0o700
):
    raise SystemExit("selected binary must be a regular file owned by the current user with mode 0700")
PY
TEST=broker::tests::local_wan_probe::local_wan_probe
LIST=$("$BIN" --list --ignored --exact "$TEST")
[ "$(printf '%s\n' "$LIST" | grep -Fxc "$TEST: test")" = 1 ]
```

## 2. 합성 드라이버 1회 실행
`HOME`·`TMPDIR`과 출력 파일의 부모 디렉터리는 모두 실제 경로로 해석된 `$PRIV`여야 한다. 출력 파일은 `$PRIV/run.json`처럼 아직 없는 경로로 지정한다.

```sh
SHA=$(shasum -a 256 "$BIN")
SHA=${SHA%% *}
HOME="$PRIV" TMPDIR="$PRIV" python3 benchmark/wan_driver.py \
  --binary "$BIN" --binary-sha256 "$SHA" --output "$PRIV/run.json" \
  --scene edit --route direct --profile 0 --seed 1
```

성공은 종료 코드 0과 `$PRIV/run.json` 생성이다. 실패 시 stderr의 `WAN_DRIVER_ERROR stage=<단계> code=<사유>`를 확인한다. 케이스 제한 시간은 75초이며 드라이버는 한 번만 실행한다.

## 3. Python 드라이버 단위 테스트 전체
모든 Python 드라이버 테스트는 Cargo가 아니라 `benchmark/wan_driver.py`를 검증한다. Playwright를 모킹하므로 Chrome을 실행하지 않는다.

```sh
python3 -I -B benchmark/test_wan_driver.py
```

Python 드라이버 테스트가 모두 통과해야 한다.

## 하네스 요약
- 드라이버는 Python Playwright로 Google Chrome(`channel="chrome"`, headless)을 실행하고 가상 페이지 `http://127.0.0.1:31999/`만 응답하며 나머지 요청은 중단한다. 브라우저 리소스는 샘플링하지 않고 GPU는 `null`이다. Rust 자식 프로세스만 `ps`로 최대 4Hz 샘플링한다.
- 장면은 960x540 H.264 Annex-B, 20fps, 1,800,000bps, `latencyMode=quality`, 총 120프레임(웜업 20 + 측정 100)이며 키프레임 요청 인덱스는 0·40·80이다. `--scene`은 `static`·`edit`·`scroll`·`motion`·`switch` 중 하나다.
- `--route`는 `direct`·`relay`, `--profile`은 0..4, `--seed`는 1..2147483647만 허용한다. 성공 실행은 120프레임의 순서 보존 전달, 모든 레그의 `overflow=0`, `relay`에서 직접 레그 트래픽 0을 요구한다.
