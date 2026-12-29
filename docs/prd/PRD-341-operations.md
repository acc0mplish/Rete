# PRD-341 · 관리 설치본의 Linux 화면·입력 점검 근거

#59 #60 #69 · 조직 관리에 명시적으로 참여한 full 설치본만 대상이다. 현장 사용자가 별도로 점검한 그래픽 세션의 결과를 다음 보고 주기부터 반영한다. 개인용 설치, 기본 보고, macOS 스트림, 중계 관측 경로는 보존한다. 보고기는 화면을 읽거나 입력을 보내지 않고 포털을 열지 않는다.

## 현장 계약

- Linux에서만 설정에 linuxDesktopSnapshot을 추가한다. 값은 정규화된 절대 파일 경로이며 이름은 linux-desktop.json이다. preflightProbe가 필수다. features, featureSnapshot, desktopManifest, frontendManifest, hostStream과 함께 설정하거나 잘못된 설정을 주면 순번 저장 전에 거부한다. relaySnapshot과 공존한다. 기본값은 사용 안 함이다.
- 파일은 기존 중계 관측과 같은 비공개 파일 검사로 읽는다. 최대 1024바이트, 최종 디렉터리 0700, 일반 파일 0600, 실행자 전용, 단일 링크, 중간 경로와 읽기 전후 교체 검사, 엄격한 UTF-8, 중복 필드·미등록 필드 거부를 적용한다. 표본을 다시 저장하지 않는다.
- 정확한 평면 키 12개는 schemaVersion(1), id, generation, fingerprint(하이픈·콜론 없는 소문자 SHA-256), version, profile(full), sampledAt(Unix ms), session, capturePath, capture, input, sessionId다. id·세대·지문·버전은 현재 설치본과 같아야 한다. session과 sessionId는 프로세스 XDG_SESSION_TYPE 및 XDG_SESSION_ID와 각각 일치해야 한다. sessionId는 영숫자·밑줄·하이픈 1~64자다. 없는 값과 이전 로그인 자료는 제외한다.
- session=x11은 capturePath=x11만, session=wayland는 capturePath=wlr 또는 portal만 허용한다. capture와 input은 available, blocked, unknown이며 portal만 approval-required도 허용한다. blocked는 실제 권한 거부를 확인했을 때만 쓴다. 미지원과 일반 실패는 unknown이다. wlr은 현장에서 해당 경로를 명시적으로 선택한 경우에만 쓴다.
- 표본의 시간 차가 읽을 때와 전송 직전 모두 0 이상 30초 미만이어야 한다. 만료, 미래, 불일치, 오류 시 기존 기본 점검 보고를 보낸다. 해당 기능과 경로는 생략하고 capture와 input을 unknown으로 둔다. 이전 표본을 보관하지 않는다. 유효한 표본은 preflight에 session·capturePath·capture·input만 반영한다. 둘 다 available이면 features의 profile=full, modules의 core.host=available, 어느 하나가 blocked 또는 approval-required면 permission-required다. 그 외에는 features를 생략한다. 파일 경로, 자격 정보, 세션 ID와 원문은 외부로 전송하거나 로그로 남기지 않는다.
- 서버는 기존 Linux preflight도 그대로 받는다. 선택 필드 capturePath가 있으면 위 조합을 엄격하게 검증하고 그 밖의 OS는 거부한다. 목록의 Linux 상태 변경 필터는 경로 변경과 제거도 센다. 변경 이력과 현재 보고가 일치해야 한다. 수집기를 통한 관측은 사용 가능 보고이며 무인 접속 허용이 아니다.

## 범위와 검증

- A1은 integration/management의 linux-desktop-snapshot.mjs, private-snapshot.mjs, relay-snapshot.mjs만 소유한다. 기존 보안 검사를 공통화하고 linuxDesktopSource(config, hostStream), readLinuxDesktopSnapshot(path, binding), currentLinuxDesktop(sample) API를 제공한다. 첫 함수는 설정 없으면 undefined, 있으면 검증한 경로를 반환한다. 두 번째 binding은 id·generation·fingerprint·version이다. 세 번째는 유효할 때만 {preflight: {session, capturePath, capture, input}, features?}를 반환한다.
- A2는 report.mjs와 report-preparation.mjs만 소유한다. 설정 검증과 매 보고 표본 조회, 전송 직전의 갱신 및 중계 표본 공존을 맡는다. 기존 대형 파일 증가를 최소화한다.
- A3은 linux-desktop.test.mjs와 필요 시 tests/linux-desktop-fixture.mjs만 소유한다. runReporter 공개 경로로 Linux와 타 OS 설정 거부, 누락·만료·세대·지문·세션·파일 검사와 활성·권한 변경·미확인 전환, 중계 동시 보고를 시험한다. 기존 tests/relay-reporter-fixture.mjs를 참고한다.
- D1은 registry/preflight.mjs, registry/preflight-changes.mjs만 소유한다. D3은 README.md만 소유한다. D4는 linux-path.test.mjs 한 파일로 서버 수신 검증, 과거 형식, 경로 변경 필터·상세 보존을 시험한다.
- 구현 전에 기존 해시 보존 및 실패 단언을 확인한다. Linux 격리 환경의 X11과 Wayland wlr에서 지정 색상 화면과 시험 창의 키 수신을 확인하고, 시험 세션 접근을 거부했다가 복원해 같은 설치본의 보고와 브라우저를 대조한다. 사용자 세션과 호스트 소켓을 연결하지 않는다. 포털·로그인 화면·잠금 화면·무인 제어의 실증은 별도로 기록한다.

## 독립 검토 반영 · 위 내용과 다를 때 이 절이 우선

- 현장 점검 직후 같은 세션에서 --once 또는 최초 --once --init으로 보고한다. linuxDesktopSnapshot을 설정한 채 주기 실행이나 --watch-once를 사용하면 순번 저장 전에 거부한다. 일반 주기 보고는 다음 수신 때 이 근거를 이어 쓰지 않는다. 보고기가 자동으로 점검하거나 로그인 세션의 무인 제어를 인증하지 않는다.
- desktopManifest를 금지하던 항목을 정정한다. 이 경로에는 기존 desktopManifest가 필수이며 readDesktopBuild 결과의 os=linux, profile=full과 version을 검증한다. 다른 프로필, 없거나 유효하지 않은 자료는 순번 저장 전에 거부한다. 표본은 이 버전과 일치해야 한다. 유효한 features를 보낼 때만 body에서 desktopBuild를 제외한다. 두 항목이 동시에 전송돼서는 안 된다. 기본 보고는 기존 desktopBuild를 유지한다.
- 평면 키는 13개다. 추가하는 displayKey는 로컬 디스플레이 소켓의 BigInt stat에 따른 십진 문자열 dev:ino:ctimeNs다. X11은 DISPLAY=:숫자 또는 :숫자.숫자로 /tmp/.X11-unix/X번호를 정한다. Wayland는 정규 절대 XDG_RUNTIME_DIR와 WAYLAND_DISPLAY=wayland-숫자로 정한다. 심볼릭 링크·일반 파일·다른 세션·사라졌거나 교체된 소켓을 거부한다. X11 소켓의 소유자는 root 또는 실행자이며 Wayland는 실행자다. Wayland 런타임 디렉터리는 실행자의 0700이어야 한다. 읽을 때와 전송 직전 모두 현재 세션·소켓 일치 및 표본 시간 조건을 확인한다. displayKey와 환경값을 전송하지 않는다. 사용자 활성·잠금 여부를 추정하지 않는다.
- A1은 위의 세 함수 중 currentLinuxDesktop(sample)을 동기식으로 구현한다. 호출부는 Linux 설정의 존재 및 경로·출처 충돌 검사를 linuxDesktopSource에 맡긴다. A2는 한번 실행 조건과 실제 매니페스트의 프로필 검사를 맡는다. A1은 필요 시 같은 디렉터리의 linux-display.mjs도 소유한다. D1은 registry/reports.mjs도 맡아 최신 preflight와 저장 이력의 선택 필드 일치를 양방향으로 검증한다. D4는 해당 불일치 시험도 담당한다.
- 실제로 수행한 검사 경로만 표본에 적는다. wlr 지정 후 포털로 전환한 경우 실제 포털 결과만 기록한다. 실제 사용 경로가 불분명하면 경로 표본을 생략한다. 화면은 시험 색상·픽셀 확인이 필요하다. 입력은 시험 창의 키 수신과 포인터 이동·클릭이 모두 검증돼야 available이며 부분 지원은 unknown이다. EACCES로 확인한 거부만 blocked로 표기한다. 격리 시험은 X11 XTEST·wlr 시험 도구의 결과를 측정한다. Rust 호스트의 자동 수집이나 포털 전환 확인과 구분한다.
