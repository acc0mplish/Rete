# #114 · 원격 터미널 렌더러 교체 검증

2026-12-30 KST · PRD-416 · macOS arm64 · 합성 입력

## 결정

**현재 제품의 렌더러 교체를 기각한다.** libghostty-vt에서 화면 상태를 갱신하는 시간이 짧았다. 그러나 이 라이브러리가 제공하는 파서와 그리드에 별도 화면 그리기, 입력기, 선택·접근성, 웹·데스크톱 연결 계층이 필요하다. 기존 xterm 경로의 한글 조합과 접근성을 유지하면서 사용자가 보는 지연이 개선된다는 증거가 없다. 기존 `terminal` 모듈과 제품 빌드를 유지한다. 새 패키지, FFI, 런타임 권한, 송수신 프로토콜은 추가하지 않았다.

## 재현 근거

[공식 배포와 빌드 방법](https://lib.ghostty.org/vt/installing.html)을 기준으로 [vt-1.1.0 소스](https://github.com/ghostty-org/ghostty/commit/58deb5fb92503433c9da25047f9e7932b0ef1a2c)를 고정했다. 공식 서명으로 SHA256SUMS를 확인하고 소스·오프라인 의존 묶음·XCFramework·WASM의 파일 해시를 검증했다. Zig 0.17.1 macOS arm64 도구와 임시 캐시를 프로젝트 밖에 두고 오프라인 빌드를 실행했다. GitHub 원격 CI 실행은 이번 측정에 포함되지 않는다.

| 자료 | SHA-256 |
|---|---|
| libghostty-vt-1.1.0.tar.gz | `e6bc7f1299b57c74c61fbf8d8a05cc102974d0a848731dae568bb7a362eee570` |
| libghostty-vt-1.1.0-deps.tar.gz | `a4165a3ad16193a0740eb77d1b1379d43cfd90f42d42a89bf74ce21794eb5ac8` |
| zig-aarch64-macos-0.17.1.tar.xz | `75f1bc7a1e9852f17ec9a0c1895f767c4ec56d46bc8a834920eece1d0359dd8d` |
| 합성 입력 | `2c539078cfdb1f2170c7a46ef1957df6f5fb569057f6ccd7fa70450747641038` |

검증한 두 tar 묶음을 같은 위치에 푼 뒤 소스 디렉터리에서 실행한다. `LAB`은 결과를 보관할 별도 절대 경로다. 해당 경로의 include와 lib를 [실험 실행 절차](../../client/scripts/vt-spike/README.md)에 사용한다.

```sh
zig build -j4 --prefix "$LAB" --system ../libghostty-vt-1.1.0-deps -Doptimize=ReleaseFast -Dcpu=baseline
```

현재 워크스페이스의 @xterm/xterm 6.0.0과 C 라이브러리 양쪽에 정확히 10,816바이트를 공급했다. 80×24 새 터미널에서 1회 준비 후 7회 측정했다. 한글 로그 512행, ANSI 색, 대체 화면 진입·복귀, 스크롤백 489행, 100×24 변경 후 본문 유지를 양쪽에서 검증했다. xterm은 고정 버전의 내부 동기 쓰기 함수를 사용했다. 두 번의 쓰기 시간만 합산해 중앙값을 구했다.

| 시험 대상 | 상태 갱신 중앙값 | 측정 파일 | 원본 바이트 | gzip 바이트 |
|---|---:|---|---:|---:|
| libghostty-vt 1.1.0 | 0.069 ms | macOS dylib | 2,283,064 | 838,415 |
| @xterm/xterm 6.0.0 | 0.698 ms | Node용 xterm.js | 488,663 | 120,468 |
| libghostty-vt 웹 배포본 | 시간 미측정 | WASM | 1,275,254 | 384,143 |
| xterm 웹 모듈 | 시간 미측정 | xterm.mjs | 344,970 | 87,999 |

바이너리별 기능과 런타임이 다르므로 이 차이를 설치본 증가량으로 간주하지 않는다. 준비·셀 검증·화면 그리기·IME·PTY·네트워크·창 크기 변경 처리시간은 제외했다. C 하네스는 소유한 터미널을 정상 경로에서 한 번 해제하고 셀 참조를 다음 쓰기나 크기 변경 이후에 사용하지 않는다. Rust 바인딩은 제품에 도입하지 않는다. 재검토 시에는 소유 핸들만 보관하며 셀 참조를 호출 안에서 소비하고, 크기·수명·해제 검증을 한 FFI 경계에 둔다.

## 기존 모듈 동작

- 전체 프로필의 터미널 JS 375,335바이트, CSS 4,904바이트. 동일 조건의 `test-no-terminal` 빌드에서는 두 청크와 xterm DOM 식별자가 없고 제외 모듈·제외 경로에 terminal이 기록됐다. 두 빌드 모두 스파이크 코드를 포함하지 않는다.
- `rete-module`의 pilot·optional_registration·decision_table·capability_contract·entitlement·snapshot_execution·profile_matrix 7개 시험군 58건 통과. 컴파일 제외·런타임 토글·shell 정책·무료 기능 판정·상대 기능 광고를 기존 모듈 기준으로 확인했다. 실험용 Node 테스트 3건 통과.
- 새 CI 필수 도구로 Zig를 채택하지 않는다. 라이브러리를 채택할 때만 필요한 배포 핀 갱신 절차는 이번 기각 판정에 해당하지 않는다.
