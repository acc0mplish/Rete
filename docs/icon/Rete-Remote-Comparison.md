# Rete 포크를 위한 원격제어 제품 비교

2026년 12월 26일 기준 원격제어 제품 6종과 Windows 로컬 RDP 설치 도구 1종을 비교했습니다. 공개 배포 자료와 기본 브랜치 문서가 포함되며, RustDesk 1.5.5는 GitHub 클라이언트 기준입니다. 사내 포크와 각 제품을 직접 실행하지 않았습니다. UI 해석과 적용 제안은 공개 자료에 근거한 평가입니다.

## 결론

자사 앱의 기반은 Rete를 유지하고 기업용 원격지원 설계는 RustDesk Pro를 우선 참고할 것을 권합니다. Rete는 작업 모드 선택이 강점입니다. 조직용으로 확장할 때 먼저 풀 문제는 사용자별 신원, 작업별 권한, 감사 기록입니다. [A1][A1] [A3][A3] [A5][A5] [A7][A7] [S5][S5] [S8][S8] [S9][S9]

## 7개 프로젝트의 강점과 약점

| 제품 | 적합한 상황 | 강점 | 약점·제약 | 적용 제안 | 출처 |
|---|---|---|---|---|---|
| Rete | 자사 원격 작업 앱 | 데스크톱·Windows 앱 창·터미널·화면 확장을 한 화면에서 고른다. 원본에는 MIT 라이선스가 적용된다. | 웹 콘솔의 탭들이 한 제어자 신원을 공유한다. 여러 상담원이 함께 쓰면 개인별 승인과 추적을 별도로 설계해야 한다. | 사용자별 웹 신원을 분리하고 저장 기기에도 선택한 작업을 표시한다. | [A1][A1] [A3][A3] [A5][A5] [A7][A7] |
| RustDesk | 사내 IT 지원·고객 지원 | ID로 제어나 파일 전송을 바로 시작한다. Pro는 접속 대상, 세션 작업 권한, 감사 기록을 분리한다. | 공유 주소록·중앙 정책·감사는 유료 Pro다. iOS는 제어만 가능하며 Android 수신 장치에 Pro 제어 역할이 적용되지 않는다. | 상담원별 접속 대상과 파일·입력 등 허용 작업을 따로 정하고 최종 권한을 양쪽에 보여 준다. | [S4][S4] [S5][S5] [S8][S8] [S9][S9] [S11][S11] [S21][S21] |
| KuKu Remote | 여러 지점과 서버 관제 | Full은 최대 4×4 화면에 PC와 헤드리스 서버 터미널을 함께 놓고, 로컬·원격 파일 목록을 나란히 보여 준다. | Lite에는 다중 장치 화면과 GUI 파일·터미널 작업대가 없다. 관리형 KuKu Cloud의 중앙 관리부는 비공개다. | 기존 모아보기에 그룹 저장, 갱신 주기와 터미널 타일을 추가한다. | [K1][K1] [K4][K4] |
| FluxDesk | 부서별 상담·지원 배정 | 공유 전에 입력·소리·파일을 개별 승인한다. Teams의 부서별 지원 대기열과 이력으로 담당자를 관리한다. | 조직 운영에는 Teams 서버가 필요하다. 공식 배포 가이드에 따르면 Android와 iOS 앱의 실기·에뮬레이터 실행 검증이 남아 있다. | 승인 직전에 허용 범위를 한 문장으로 보여 주고 세션 중에도 권한을 회수하게 한다. | [F3][F3] [F4][F4] [F5][F5] [F7][F7] |
| DeskPort | 내 PC에 반복 접속 | 뷰어를 숨기면 원격 입력을 놓고 연결은 유지한다. 작업으로 빠르게 돌아갈 수 있다. | 자체 중계가 없어 LAN이나 별도 VPN이 필요하다. 웹 파일 전송과 Windows 로그인 전 네트워크 접속은 지원하지 않는다. | 개인용에는 숨김과 복귀를 제공하고 고객 지원에는 종료 여부를 분명히 알린다. | [D1][D1] [D3][D3] [D4][D4] |
| TailRemote | 사설망의 모바일·웹 접속 | 링크나 QR로 전용 뷰어 없이 접속한다. 화면을 브라우저 크기에 맞추고 원래 배치로 복원한다. | LAN·VPN·Tailscale 등 통신 경로가 먼저 필요하다. 망을 공유하지 않는 외부 고객에게 링크만 보내서는 연결할 수 없다. | 경로와 체감 품질을 분리해 글자로 표시하고 화면 맞춤을 한 번에 되돌리게 한다. | [T1][T1] [T3][T3] [T5][T5] |
| RDPWrapKit | Windows 로컬 RDP 설정 | 설치와 문제 해결, 사용자 선택, 바로가기 구성을 마법사에서 처리한다. | Windows 로컬 RDP 구성에 한정된다. 계정과 로그온 권한에 영향을 줄 수 있어 배포 전 변경 범위를 확인해야 한다. | 설치 전 검사, 변경 내역 확인, 복구와 로그 열기 흐름을 참고한다. | [R1][R1] [R2][R2] [R3][R3] [R4][R4] |

## Rete와 RustDesk 직접 비교

| 항목 | Rete | RustDesk | 포크 적용 제안 | 근거 |
|---|---|---|---|---|
| 배포와 재사용 | 원본에는 MIT 라이선스가 적용된다. 저작권·허가문 유지와 번들 의존성 검토가 필요하다. | 클라이언트와 OSS 서버는 AGPL-3.0이다. 유료 Pro 서버는 별도 상용 제품이다. | 기존 Rete 포크를 유지한다. RustDesk에서는 동작과 화면 구성 원칙을 참고해 독립적으로 구현한다. | [A7][A7] [A3][A3] [S1][S1] [S3][S3] [S11][S11] |
| 홈과 작업 선택 | 데스크톱·앱·터미널·확장을 고른다. 저장 기기 이름은 항상 데스크톱을 연다. | 연결과 파일 전송이 나뉜다. Pro 공유 암호는 해당 주소록을 통해 접속할 때만 쓰인다. | 작업 종류가 달라도 저장 기기와 직접 입력에서 실행될 동작과 적용될 계정을 미리 보여 준다. | [A3][A3] [S10][S10] [S21][S21] |
| 전송과 이력 | 파일을 붙여넣을 때 전체 전송 진행률이 표시되지 않는다. 중계 전용이면 기본 한도는 붙여넣기당 50 MiB다. | 독립 전송과 PC 파일 붙여넣기를 제공한다. Pro는 두 경로의 파일 작업을 기록한다. | 전송 내역을 하나로 모은다. 경로·용량 한도·진행률과 실패 이유를 전송별로 표시한다. | [A3][A3] [A4][A4] [S1][S1] [S9][S9] [S21][S21] |
| 상담원별 권한 | 호스트의 보기 전용 강제와 터미널 중지가 있다. 웹 콘솔의 탭은 제어자 신원을 공유한다. | Pro에서 접속 대상을 정하는 접근 제어와 연결 후 수행할 작업을 정하는 13개 권한을 구분한다. 역할 설정은 로컬 설정에 우선할 수 있다. | 포크에서는 조직 허용 범위와 현장 동의가 겹치는 작업만 허용하는 방안을 권한다. 회수 즉시 양쪽 표시와 실제 동작을 갱신한다. | [A3][A3] [A5][A5] [S8][S8] |
| 웹과 감사 | 웹 콘솔 서비스에서 복호화한다. 사용자별 중앙 감사 기능은 검토한 자료에서 확인하지 못했다. | 공개 웹 뷰어와 Pro 관리 콘솔은 별개다. Pro는 접속·파일·관리 작업을 구분해 기록한다. | 공용 단말에서도 상담원별 신원을 구별한다. 세션 ID로 승인·작업·회수·종료를 추적한다. | [A4][A4] [A5][A5] [S5][S5] [S9][S9] [S17][S17] |
| 제한된 네트워크 | 중계 서버까지 UDP가 필요하다. 세션에서 직결·중계별 지연과 경로 선택 이유를 볼 수 있다. | TCP 443만 노출하는 WSS 중계 구성을 지원한다. 이 구성에서는 직접 연결을 사용할 수 없다. | 고객망 조건을 사전에 확인한다. 직결 실패와 중계 접속 실패를 구분하고 TCP 전용 환경이 필요하면 별도 검증한다. | [A3][A3] [A4][A4] [A5][A5] [S4][S4] |
| 여러 화면과 장치 | 여러 세션을 한눈에 보고, Windows와 Mac에서 다른 기기를 보조 화면으로 쓸 수 있다. | 모니터별 창, 여러 로컬 모니터 활용, 탭·창 선택이 가능하다. 같은 보조 화면 전용 흐름은 미확인이다. | 한 PC의 여러 모니터와 여러 PC를 보는 메뉴를 구분한다. 화면 배치 저장과 복귀 시 복원을 시험한다. | [A1][A1] [A3][A3] [S7][S7] |
| 모바일과 한글 | iOS 화면을 다른 장치에서 볼 수 있다. 입력 제어는 지원하지 않는다. 기본 UI 언어는 영어·중국어다. | iOS는 제어 전용이다. Android는 양방향이며 입력 모드별 안내가 있다. 클라이언트에 한국어가 등록돼 있다. | 제어·화면 공유·입력 허용을 나눠 표시한다. 한국어 번역과 한글 조합·한영 전환을 별도로 시험한다. | [A1][A1] [A3][A3] [A6][A6] [S11][S11] [S12][S12] [S20][S20] [S24][S24] |

## RustDesk의 무료 기능과 유료 기능

웹 관리 콘솔은 장치와 정책을 관리하며, 웹 클라이언트는 원격 기기를 조작합니다.

| 구성 | 강점과 제공 범위 | 약점·제약 및 적용 조건 | 근거 |
|---|---|---|---|
| 공개 클라이언트 | 원격 제어·파일 전송·다중 화면·터미널·녹화. PC와 모바일의 화면 및 입력 방식은 기기에 따라 다르다. | AGPL-3.0. iOS는 제어 전용이다. Linux Wayland의 로그인 화면은 별도 조건이 있다. | [S1][S1] [S7][S7] [S11][S11] [S13][S13] [S21][S21] |
| Server OSS · 무료 | 직접 운영하는 ID·연결 주선 서버(hbbs)와 중계 서버(hbbr)로 기본 연결 인프라를 구성한다. | AGPL-3.0. 관리 콘솔·공유 주소록·중앙 정책·감사 로그는 공식 Pro 구성에 포함된다. | [S3][S3] [S4][S4] [S5][S5] |
| Server Pro · 유료 | Individual부터 웹 관리 콘솔·주소록·감사·접근 제어·중앙 설정을 제공한다. Basic 이상은 OIDC·LDAP·맞춤형 클라이언트 생성을 지원한다. | 별도 상용 서버다. 제어 역할은 사용자당 한 개이며 Android 수신 장치에는 적용되지 않는다. 공식 통합 웹 클라이언트도 별도 요건이 있다. | [S5][S5] [S8][S8] [S11][S11] |
| 브라우저 접속 | 공개 웹 클라이언트는 자체 서버와 연동할 수 있다. WebRTC를 지원·활성화한 환경에서는 웹에서도 직접 연결할 수 있다. | 공개 웹과 자체 서버를 연결하려면 WSS·CORS 설정이 필요하다. Pro에 내장된 웹 원격제어는 로그인 사용자 수 × 10 + 관리 기기 수 ≥ 400일 때 제공한다. 기본 Basic은 10 × 10 + 100 = 200으로 기준에 미달한다. | [S5][S5] [S17][S17] [S18][S18] |

## 고객 지원에서 나눠야 할 네 가지 결정

| 단계 | 참고 제품의 동작 | 포크 적용 제안 | 근거 |
|---|---|---|---|
| 상담 배정 | FluxDesk Teams에서는 요청을 맡아도 데스크톱 접근 권한이 자동으로 생기지 않는다. | 담당자가 배정되면 요청 내용과 대상 기기를 표시한다. 고객에게 연결 요청을 보내는 동작을 분리한다. | [F4][F4] |
| 장치 접속 | RustDesk Pro의 접근 제어는 어떤 사용자가 어느 기기에 연결할 수 있는지 결정한다. | 상담원 신원·담당 부서·대상 기기·승인 유효성을 확인한다. 승인 전에는 화면을 전송하지 않는다. | [S8][S8] [A5][A5] |
| 작업 승인 | RustDesk Pro의 제어 역할은 연결 후 가능한 동작을 정한다. 중앙 허용이 현장 설정을 덮을 수 있다. FluxDesk는 공유 전에 작업을 나눠 선택한다. | 고객 지원은 보기 전용으로 시작한다. 조직에서 허용하고 고객이 동의한 동작만 활성화한다. 양쪽에 같은 권한 요약과 회수 버튼을 제공한다. | [S8][S8] [F3][F3] [F7][F7] |
| 종료와 추적 | RustDesk Pro는 접속과 파일 이력을 구분하며 세션 중 파일 붙여넣기도 기록한다. | 종료와 함께 임시 권한을 만료한다. 상담 번호로 담당자·기기·승인·변경·전송·종료 시각을 연결하고 기록 열람 권한도 구분한다. | [S9][S9] [F4][F4] |

RustDesk Pro 공식 문서의 제어 권한 13개를 기능별로 묶었습니다. 입력·현장 보호 3개(키보드와 마우스, 현장 입력 차단, 프라이버시 모드), 데이터 이동 3개(클립보드, 파일 전송, 원격 프린터), 미디어 3개(소리, 카메라, 녹화), 시스템 관리 4개(터미널, TCP 터널, 원격 재시작, 원격 설정 변경)로 합계는 3 + 3 + 3 + 4 = 13개입니다. 이 묶음은 비교를 위해 재분류한 것입니다. [S8][S8]

## 7종 상세 비교표 · 44개 항목

미확인은 공식 자료에서 확인하지 못한 기능이며, 범위 밖은 제품의 목적이 다른 경우입니다. 양방향은 호스트와 제어기 두 역할을 모두 지원한다는 뜻입니다. 최대 fps는 제품별 공개 사양이며 성능 실측치는 확인할 수 없습니다.

Rete v0.5.8 (12.23) [A2][A2] | RustDesk 1.5.5 (12.08) [S2][S2] | KuKu Remote v0.1.9.040 (12.24) [K2][K2] | FluxDesk v1.0.1 (12.25) [F2][F2] | DeskPort PC v2.9.5 (12.13) [D2][D2] | TailRemote v2.4.0 (12.21) [T2][T2] | RDPWrapKit v0.6.7 (12.14) [R2][R2]

### 강점과 약점

| 항목 | Rete | RustDesk | KuKu Remote | FluxDesk | DeskPort | TailRemote | RDPWrapKit |
|---|---|---|---|---|---|---|---|
| 강점 | 데스크톱·Windows 앱 창·터미널·화면 확장을 한 화면에서 고른다. 원본에는 MIT 라이선스가 적용된다. [A1][A1] [A3][A3] [A5][A5] [A7][A7] | ID로 제어나 파일 전송을 바로 시작한다. Pro는 접속 대상, 세션 작업 권한, 감사 기록을 분리한다. [S4][S4] [S5][S5] [S8][S8] [S9][S9] [S11][S11] [S21][S21] | Full은 최대 4×4 화면에 PC와 헤드리스 서버 터미널을 함께 놓고, 로컬·원격 파일 목록을 나란히 보여 준다. [K1][K1] [K4][K4] | 공유 전에 입력·소리·파일을 개별 승인한다. Teams의 부서별 지원 대기열과 이력으로 담당자를 관리한다. [F3][F3] [F4][F4] [F5][F5] [F7][F7] | 뷰어를 숨기면 원격 입력을 놓고 연결은 유지한다. 작업으로 빠르게 돌아갈 수 있다. [D1][D1] [D3][D3] [D4][D4] | 링크나 QR로 전용 뷰어 없이 접속한다. 화면을 브라우저 크기에 맞추고 원래 배치로 복원한다. [T1][T1] [T3][T3] [T5][T5] | 설치와 문제 해결, 사용자 선택, 바로가기 구성을 마법사에서 처리한다. [R1][R1] [R2][R2] [R3][R3] [R4][R4] |
| 약점 | 웹 콘솔의 탭들이 한 제어자 신원을 공유한다. 여러 상담원이 함께 쓰면 개인별 승인과 추적을 별도로 설계해야 한다. [A1][A1] [A3][A3] [A5][A5] [A7][A7] | 공유 주소록·중앙 정책·감사는 유료 Pro다. iOS는 제어만 가능하며 Android 수신 장치에 Pro 제어 역할이 적용되지 않는다. [S4][S4] [S5][S5] [S8][S8] [S9][S9] [S11][S11] [S21][S21] | Lite에는 다중 장치 화면과 GUI 파일·터미널 작업대가 없다. 관리형 KuKu Cloud의 중앙 관리부는 비공개다. [K1][K1] [K4][K4] | 조직 운영에는 Teams 서버가 필요하다. 공식 배포 가이드에 따르면 Android와 iOS 앱의 실기·에뮬레이터 실행 검증이 남아 있다. [F3][F3] [F4][F4] [F5][F5] [F7][F7] | 자체 중계가 없어 LAN이나 별도 VPN이 필요하다. 웹 파일 전송과 Windows 로그인 전 네트워크 접속은 지원하지 않는다. [D1][D1] [D3][D3] [D4][D4] | LAN·VPN·Tailscale 등 통신 경로가 먼저 필요하다. 망을 공유하지 않는 외부 고객에게 링크만 보내서는 연결할 수 없다. [T1][T1] [T3][T3] [T5][T5] | Windows 로컬 RDP 구성에 한정된다. 계정과 로그온 권한에 영향을 줄 수 있어 배포 전 변경 범위를 확인해야 한다. [R1][R1] [R2][R2] [R3][R3] [R4][R4] |
| UI 강점 | 홈에서 네 가지 작업을 선택하고 접속 중 실제 전송 경로와 지연을 볼 수 있다. [A3][A3] | 접속과 파일 전송을 구분한다. 모바일은 입력 모드마다 제스처를 그림으로 안내한다. [S10][S10] [S21][S21] [S23][S23] [S24][S24] | 목록에서 그룹·메모로 장치를 찾고 타일에서 개별 세션을 연다. [K1][K1] [K3][K3] | 공유 전에 마우스·소리·파일을 고르고 승인 범위를 확인한다. [F3][F3] [F7][F7] | 뷰어를 잠시 숨겼다가 바로 이전 작업으로 복귀한다. [D1][D1] [D3][D3] | 뷰어 상단의 작은 손잡이에 연결 경로와 지연·손실 상태를 함께 표시한다. [T3][T3] | 신규 설치·문제 해결·제거를 시작 단계에서 구분한다. [R1][R1] [R2][R2] [R3][R3] [R4][R4] |
| UI 약점·주의 | 저장 기기 이름은 홈에서 선택한 모드와 무관하게 데스크톱을 연다. 터미널은 별도 아이콘을 눌러야 한다. [A3][A3] | Pro 공유 주소록 카드와 ID 직접 입력에서 인증 동작이 다르다. 세션 아이콘은 처음 쓰는 사람에게 의미가 불명확할 수 있다. [S10][S10] [S21][S21] [S23][S23] [S24][S24] | Full의 여러 작업대는 단일 PC 사용자에게 선택 부담이 될 수 있다. Lite로 바꾸면 일부 작업 화면이 사라진다. [K1][K1] [K3][K3] | 첫 공유에서 조작·소리·파일을 포함한 모드가 기본 선택된다. 화면만 보여 주려는 사용자는 범위를 줄여야 한다. [F3][F3] [F7][F7] | 숨김 중에도 연결이 유지된다. 사용자가 종료로 오해하면 세션이 남을 수 있다. [D1][D1] [D3][D3] | 손잡이 모양과 색의 뜻을 알아야 한다. 색 구분이 어렵거나 처음 쓰는 사람에게 설명이 필요할 수 있다. [T3][T3] | 계정·로그온 권한 변경의 영향을 이해해야 한다. 실행 전에 변경 전후를 보여 주는 안내가 중요하다. [R1][R1] [R2][R2] [R3][R3] [R4][R4] |
| 포크 적용 제안 | 사용자별 웹 신원을 분리하고 저장 기기에도 선택한 작업을 표시한다. [A1][A1] [A3][A3] [A5][A5] [A7][A7] | 상담원별 접속 대상과 파일·입력 등 허용 작업을 따로 정하고 최종 권한을 양쪽에 보여 준다. [S4][S4] [S5][S5] [S8][S8] [S9][S9] [S11][S11] [S21][S21] | 기존 모아보기에 그룹 저장, 갱신 주기와 터미널 타일을 추가한다. [K1][K1] [K4][K4] | 승인 직전에 허용 범위를 한 문장으로 보여 주고 세션 중에도 권한을 회수하게 한다. [F3][F3] [F4][F4] [F5][F5] [F7][F7] | 개인용에는 숨김과 복귀를 제공하고 고객 지원에는 종료 여부를 분명히 알린다. [D1][D1] [D3][D3] [D4][D4] | 경로와 체감 품질을 분리해 글자로 표시하고 화면 맞춤을 한 번에 되돌리게 한다. [T1][T1] [T3][T3] [T5][T5] | 설치 전 검사, 변경 내역 확인, 복구와 로그 열기 흐름을 참고한다. [R1][R1] [R2][R2] [R3][R3] [R4][R4] |

### 제품과 배포

| 항목 | Rete | RustDesk | KuKu Remote | FluxDesk | DeskPort | TailRemote | RDPWrapKit |
|---|---|---|---|---|---|---|---|
| 주요 쓰임 | 화면·앱·터미널을 한 제품에서 제어 [A1][A1] | PC·모바일 원격지원. Pro에서 사용자·기기 중앙 관리 [S1][S1] [S4][S4] [S5][S5] | 여러 장치의 관제·파일·터미널 [K1][K1] | 개인 지원 및 조직별 지원 관리 [F1][F1] | 연결을 유지하는 개인 작업공간 [D1][D1] | 사설망에서 브라우저로 제어 [T1][T1] | Windows 로컬 RDP 설치·유지관리 [R1][R1] |
| 기본 기술 | Rust 코어, Tauri·React, 모바일 네이티브 UI [A1][A1] | Rust 코어, PC·모바일 Flutter UI [S1][S1] | Rust, Tauri 2·React, 웹 WASM [K1][K1] | Qt·C++와 Rust, Full에서 FFmpeg 사용 [F5][F5] | Moonlight Qt 파생, 수정한 Sunshine 호스트 [D1][D1] | OS 네이티브 호스트와 C11 TailRTC [T1][T1] | Inno Setup과 TermWrap [R1][R1] |
| 저장소 라이선스 | MIT. 저작권·허가문 유지 [A7][A7] | 클라이언트와 Server OSS는 AGPL-3.0 [S1][S1] [S3][S3] | AGPL-3.0-only. 비공개 OEM 별도 문의 [K4][K4] | AGPL-3.0-only 및 추가 조건 [F6][F6] | PC·웹·TUI는 GPL-3.0-or-later [D5][D5] | 호스트·웹 AGPL-3.0. 별도 상용 문의 [T1][T1] [T5][T5] | 설치 도구 Apache-2.0 [R1][R1] |
| 별도 검토 범위 | 가상 디스플레이·USB/IP 드라이버 고지 [A3][A3] | Server Pro는 별도 상용 제품. 중앙 관리와 브랜드 설정은 요금제별 차이 [S5][S5] [S11][S11] | kuku-relay는 MIT. 관리형 클라우드 일부 비공개 [K1][K1] [K5][K5] | 내부 사용 특례와 고객용 서비스 구별. 표시·상표 조건 [F6][F6] | 모바일은 별도 앱. 데스크톱 의존성별 고지 [D1][D1] [D5][D5] | 예고된 별도 앱의 판매 조건 [T4][T4] | TermWrap·Windows 사용 조건은 별도 확인 [R1][R1] |
| 배포·업데이트 | 자체 빌드는 기본 업데이트 꺼짐. 공식판 업데이트 설치 시 세션 종료 [A3][A3] | Windows MSI 배포. 자동 업데이트는 Windows 수신·양방향 모드 등 조건부 [S7][S7] [S15][S15] | 일괄 업그레이드, 활성 세션 중 자동 업데이트 보류 [K2][K2] | Full·Lite. 공개 패키지 서명 상태 확인 필요 [F2][F2] [F5][F5] | PC 설치판과 뷰어 전용 패키지를 구분 [D1][D1] [D4][D4] | 호스트별 설치 패키지 및 인앱 업데이트 안내 [T1][T1] [T2][T2] | 설정 오류 점검과 자동 업데이트 [R1][R1] |

### 플랫폼

| 항목 | Rete | RustDesk | KuKu Remote | FluxDesk | DeskPort | TailRemote | RDPWrapKit |
|---|---|---|---|---|---|---|---|
| Windows | 10·11 제어 및 공유. 설치 형태별 기능 차이 [A1][A1] [A3][A3] | 양방향. 설치형과 포터블은 권한 상승 방식이 다름 [S6][S6] [S15][S15] [S16][S16] | 10·11 양방향. Lite는 7 SP1 이상 [K1][K1] | Windows 10 버전 2004 이상·11. ARM64 실기 확인 필요 [F2][F2] [F5][F5] | x64·ARM64. 전체 설치판은 양방향 [D1][D1] [D2][D2] | 10·11 x64 호스트, 브라우저로 접속 [T1][T1] | Windows에서 로컬 RDP 구성 [R1][R1] |
| macOS | 13 이상 양방향. 배포본 미공증 [A1][A1] [A2][A2] | Intel·Apple Silicon 양방향. 수신 시 화면 기록 등 권한 필요 [S2][S2] [S11][S11] [S14][S14] | 12.3 이상 양방향. Lite는 11 이상 [K1][K1] | 호스트 미리보기. Apple Silicon·Intel 검증 차이 [F1][F1] [F5][F5] | Apple Silicon, macOS 26 이상 양방향 [D1][D1] | Apple Silicon, 13 이상 호스트 [T1][T1] | 범위 밖 [R1][R1] |
| Linux | X11·Wayland 양방향. Wayland 승인 방식별 제한 [A1][A1] [A3][A3] | X11·Wayland. Wayland 실험 단계, 무인 접속은 서비스·DRM 등 조건부 [S11][S11] [S13][S13] | x64·ARM64, X11·Wayland 및 별도 에이전트 [K1][K1] | X11 공유 미리보기. Wayland는 공개 배포 안내상 시청만 [F1][F1] [F2][F2] [F5][F5] | 일반 패키지 양방향, Flatpak 뷰어 전용. ARM64 검증 표기 상이 [D1][D1] [D2][D2] [D4][D4] | Wayland 호스트. 데스크톱 환경별 제약 [T1][T1] [T2][T2] | 범위 밖 [R1][R1] |
| Android | 7 이상 양방향. 입력에 접근성 권한 필요. TV는 시청만 [A1][A1] | 양방향. 화면 캡처 동의와 입력용 접근성 권한 필요 [S11][S11] [S12][S12] | 10 이상 ARM64. 양방향·제어·에이전트 판 구분 [K1][K1] | 뷰어 미리보기. 배포 문서상 실기·에뮬레이터 미검증 [F1][F1] [F5][F5] | 8 이상 제어 전용. Play 비공개 테스트 [D1][D1] [D5][D5] | 웹 뷰어. 전용 앱은 출시 예고 [T4][T4] [T5][T5] | 범위 밖 [R1][R1] |
| iPhone·iPad | 17 이상 제어 가능. iOS를 공유하면 시청만. 무서명 IPA [A1][A1] [A2][A2] | 제어기로만 사용. iOS 화면 공유·피제어 미지원 [S11][S11] | 14 이상 제어 가능. iOS 공유는 시청만. 무서명 IPA [K1][K1] | 뷰어 빌드 문서만 확인. 출시 보류 [F5][F5] | 15 이상 제어 전용. App Store 별도 판매 [D1][D1] [D5][D5] | 웹 뷰어. 전용 앱은 출시 예고 [T4][T4] [T5][T5] | 범위 밖 [R1][R1] |
| 브라우저에서 제어 | 별도 웹 콘솔. 탭 새로고침 시 연결·최근 목록 초기화 [A3][A3] [A4][A4] [A5][A5] | 공개 웹에서 제어·파일 전송. 자체 서버 연동은 WSS·CORS, Pro 내장판은 별도 규모 조건 [S5][S5] [S17][S17] | 웹 컨트롤러. 브라우저는 제어 측 [K1][K1] | Teams 초대 링크. 기본 보기, 제어·소리·파일은 추가 승인 [F4][F4] | 호스트 내장 HTTPS·WebRTC. 파일 전송은 제외 [D4][D4] [D8][D8] | 브라우저·PWA가 주 접속 수단 [T1][T1] [T2][T2] | 범위 밖 [R1][R1] |
| 한국어 지원 | 기본 UI·트레이는 영어와 중국어 간체 [A3][A3] [A6][A6] | 클라이언트에 한국어 등록. 번역 완성도·한글 IME는 미확인 [S20][S20] | 한국어 README 확인. 앱 전체 번역은 미확인 [K1][K1] | 한국어 README와 다국어 앱 안내. 전체 번역 범위 미확인 [F1][F1] | 장치 카드·설정·공유 등 한국어. 일부 영어 대체 [D3][D3] | 한국어 문서와 Windows 한/영 키 매핑. 앱 번역 범위 미확인 [T1][T1] [T6][T6] | 공식 이미지 영어. 한국어 UI 미확인 [R3][R3] [R4][R4] |

### 접속과 운영

| 항목 | Rete | RustDesk | KuKu Remote | FluxDesk | DeskPort | TailRemote | RDPWrapKit |
|---|---|---|---|---|---|---|---|
| 첫 연결 | 제어 코드 6자리와 최초 페어링 코드 6자리 [A3][A3] | 상대 ID로 연결 또는 파일 전송. 일회용 암호·수동 승인 등 [S6][S6] [S7][S7] [S21][S21] | 기기 ID 9자리·IP·호스트명과 보안 코드 등 [K1][K1] | 12자리 코드나 링크, 양쪽 6자리 대조 후 승인 [F3][F3] | 전용 호스트와 장치 바인딩·승인 [D1][D1] | 링크·QR. Tailscale 또는 LAN·VPN 접근 필요 [T1][T1] | 사용자 선택·생성 후 .rdp 바로가기 [R1][R1] |
| 접속 경로 | 자체 중계 서버로 등록. QUIC 직결 가능, 중계 복귀 [A1][A1] [A5][A5] | ID 서버가 연결을 주선. 직결 실패 시 중계. 웹도 조건부 WebRTC 직결 [S4][S4] [S18][S18] | LAN·KRP-UDP P2P·자체 또는 공식 중계 [K1][K1] | 직결 우선, 중계 및 자체 서버 선택 [F1][F1] | LAN·자가 VPN. DeskPort 중계 서버 없음 [D1][D1] [D5][D5] | WebRTC. Tailscale 하부 경로는 DERP 중계 가능 [T1][T1] [T3][T3] | 로컬 Windows RDP 사용 [R1][R1] |
| 제한된 망 | 중계까지 UDP 필요. 직접 연결 실패와 중계 불통 구분 [A4][A4] [A5][A5] | TCP 443만 노출하는 구성은 WSS 중계 전용. P2P 불가 [S4][S4] | 강제 중계와 TCP/WSS 전용 모드 [K1][K1] | 같은 네트워크 전용 연결 선택 가능 [F3][F3] | 웹은 사설망 직접 WebRTC. 자체 TURN 없음 [D8][D8] | 웹 UI 접근 외에 미디어용 UDP 필요 [T1][T1] | 범위 밖 [R1][R1] |
| 로그인 전·잠금 | Windows 전체 사용자 설치 시 로그인·UAC. RDP 세션 제어 불가 [A1][A1] [A4][A4] | Windows 서비스로 설치하고 무인 접속을 설정하면 로그인 화면부터 접속 가능 [S16][S16] | Windows 전체판 서비스로 로그인 전·UAC [K1][K1] | Windows 사전 허용 장치와 별도 설정 [F3][F3] | 현행 Windows 브로커는 로그인 전 네트워크 호스트 미제공 [D4][D4] | Mac·Windows 잠금 화면은 선택 도우미 사용 [T1][T1] [T5][T5] | RDP 사용자·로그온 설정. 원격 콘솔과 범위 다름 [R1][R1] [R2][R2] |
| 호스트 승인·회수 | 호스트가 보기 전용 강제·터미널 중지·연결 해제 가능 [A3][A3] | 클릭·암호 승인과 작업별 권한. Pro 역할은 로컬 설정에 우선할 수 있음 [S7][S7] [S8][S8] | 수동 승인, 신뢰 장치, 긴급 중지와 보안 배너 [K1][K1] | 입력·소리·파일 등을 나눠 승인. 장치 권한 취소 [F3][F3] [F7][F7] | 장치 승인·저장 접근 관리. 활성 세션 인계 확인 [D1][D1] [D3][D3] | 사설망 접근과 LAN/VPN 페어링. 기능별 회수 미확인 [T5][T5] | Windows 계정과 접속 권한 구성 [R1][R1] [R2][R2] |
| 암호화와 종단 | 세션 E2EE. 웹은 콘솔 서비스에서 복호화 [A4][A4] [A5][A5] | 서버 공개키를 설정한 ID 연결은 직결·중계 모두 E2EE. 직접 IP 모드는 암호화 안 됨 [S19][S19] | 경로별 E2EE, 호스트 신원 변경 시 재신뢰 [K1][K1] | TLS 1.3 E2EE. 승인 장치 기반 [F1][F1] | 웹 HTTPS와 WebRTC. 네이티브 전체 경로 보호 범위 미확인 [D8][D8] | WebRTC DTLS/SRTP. Tailscale 모드는 WireGuard 경로 [T1][T1] | Windows RDP 설정에 의존. 도구 자체 세션은 범위 밖 [R1][R1] |
| 조직 권한·SSO | 조직별 역할·SSO 미확인 [A1][A1] [A3][A3] | Pro 접근 제어와 세션 작업 역할 분리. OIDC·LDAP는 Basic 이상 [S5][S5] [S8][S8] | 장치 그룹과 계정. 조직 SSO 범위 미확인 [K1][K1] | Teams 역할·부서 정책 및 OIDC·LDAP·SAML. 실제 AD 검증 필요 [F4][F4] | 개별 장치 승인. 조직 역할 미확인 [D1][D1] [D3][D3] | 망 접근 정책 활용. 앱 내 조직 역할 미확인 [T1][T1] [T3][T3] | Windows 사용자 설정. 팀 관리 범위 밖 [R1][R1] |
| 기록과 추적 | 현재 제어자와 안전 코드. 중앙 감사 이력 미확인 [A3][A3] | Pro 접속·파일·관리 기록. 전용 전송과 세션 중 파일 복사도 포함 [S9][S9] | 로컬 보안 감사 및 MCP 동작 기록 [K1][K1] | 로컬 이력과 팀 감사 로그 분리. 보존 정책 검토 [F3][F3] [F4][F4] | 진단 로그 내보내기. 중앙 감사 미확인 [D1][D1] | 세션·피어·경로 상태 진단. 중앙 감사 미확인 [T3][T3] | 설치 로그·오류 신고 안내 [R2][R2] |

### 영상과 디스플레이

| 항목 | Rete | RustDesk | KuKu Remote | FluxDesk | DeskPort | TailRemote | RDPWrapKit |
|---|---|---|---|---|---|---|---|
| 영상 처리 | AV1·HEVC·H.264 및 선택형 RIV [A1][A1] [A3][A3] | VP8·VP9·AV1·H.264·H.265 선택지. 가용 코덱은 단말 조건에 따름 [S7][S7] | 하드웨어 H.264. VP9·AV1 관련 변경도 있음 [K1][K1] [K2][K2] | Weave·무손실, Full은 H.264·H.265 모드 등 [F3][F3] | Mac 가상 화면 H.264·HEVC, 웹 H.264 SDR [D4][D4] | HEVC·H.264, Linux 소프트웨어 대체 경로 [T1][T1] [T2][T2] | RDP 품질 옵션만 구성 [R4][R4] |
| 공개 프레임 사양 | 최대 120 fps 설정. 코덱·장치에 따라 달라짐 [A1][A1] [A3][A3] | 사용자 지정 5~120 fps 설정 범위. 실측 성능 미확인 [S7][S7] | Full 최대 144 fps 표방, Lite 30·60 fps 선택 [K1][K1] | 기본 공유 설정에서 최대 120 fps 선택 [F3][F3] | 브라우저 약 4K 60 fps 범위. PC 공통 상한 미확인 [D8][D8] | 최대 120 fps 표방. 브라우저·하드웨어 조건 [T1][T1] | 범위 밖 [R1][R1] |
| 글자와 저대역폭 | Win·Linux의 4:4:4 및 실험적 RIV. 대역폭에 따라 손실 전환 [A3][A3] [A9][A9] | 4:4:4 옵션. 지연과 혼잡에 따른 프레임 조절 [S7][S7] [S18][S18] | 장치별 품질 프리셋·절약 모드, 1:1 배율 [K1][K1] | 텍스트 우선 전송과 정지 후 사진 정밀도 복원 [F3][F3] [F9][F9] | 절약 모드와 일일 데이터 예산에 따른 자동 전환 [D3][D3] | 절약 모드. README 기준 4:2:0 [T1][T1] | 배경·글꼴 다듬기·애니메이션 설정 [R4][R4] |
| 디스플레이 운용 | 한 장치에서 최대 4화면 동시 보기·각각 창 분리 [A3][A3] [A4][A4] | 모니터별 독립 창 또는 로컬 모니터 전체 사용 [S7][S7] | 전체 보기·모니터별 창·가상 확장 화면 [K1][K1] | 모니터 일부 선택·창 이동·분산 배치 [F3][F3] | 전용·복제·확장 정책, 세션 종료 시 배치 복구 [D1][D1] [D4][D4] | 가상 화면 생성, 화면 맞춤과 원래 모드 복원 [T3][T3] | 바로가기에서 전체 모니터 선택 [R4][R4] |
| 보조 화면·크기 | Win·Mac 화면을 태블릿 등으로 확장, 위치·회전 지정 [A3][A3] | 원본·자동 맞춤. Rete식 태블릿 보조 화면 전용 흐름 미확인 [S7][S7] | 무선 보조 화면, 배율·미니맵 [K1][K1] | 가상 화면과 다중 모니터. 태블릿 보조 화면 전용 흐름 미확인 [F1][F1] [F3][F3] | 클라이언트 크기·HiDPI에 맞춤. 크기 변경 시 영상 재연결 [D1][D1] | 브라우저 논리 크기 1×·2×로 맞춤 [T3][T3] | 창 크기·전체 화면 설정 [R4][R4] |
| 현장 화면 보호 | Win·Mac 프라이버시 모드와 연결 종료 잠금 [A3][A3] | 프라이버시 모드와 종료 시 잠금 옵션. Pro 역할로도 관리 가능 [S7][S7] [S8][S8] | 물리 화면 가리기와 종료 시 자동 잠금 [K1][K1] | 보기 전용의 공유 화면 지정. 물리 화면 차단 범위 미확인 [F3][F3] | 호환 호스트의 다른 디스플레이 끄기 정책 [D1][D1] | 가상 화면 제공. 물리 화면 차단 범위 미확인 [T3][T3] | 범위 밖 [R1][R1] |

### 원격 작업과 협업

| 항목 | Rete | RustDesk | KuKu Remote | FluxDesk | DeskPort | TailRemote | RDPWrapKit |
|---|---|---|---|---|---|---|---|
| 단일 앱 창 | 로그인·잠금 해제된 Windows의 열린 창만 전송. 권한 격리 아님 [A3][A3] | 모니터별 보기 지원. Windows 단일 앱 창 전송은 미확인 [S7][S7] | Android 앱 실행·바로가기. Windows 단일 창은 미확인 [K1][K1] | 디스플레이 선택. Windows 단일 창은 미확인 [F3][F3] | Seamless는 정식 지원 보류 [D4][D4] | 단일 창 원격 제어 미확인 [T1][T1] | 범위 밖 [R1][R1] |
| 터미널·CLI | 영상 없는 원격 셸. 끊김 후 재개, 호스트 재시작 때 종료 [A3][A3] | 터미널과 연결 해제 시 세션 유지 옵션. 기본값은 유지 안 함 [S7][S7] | 지속형 PTY·분할 창, 헤드리스 에이전트·CLI [K1][K1] | SSH 터미널·파일·터널 [F1][F1] | 터미널에 데스크톱을 표시하는 TUI. 원격 셸과 구별 [D5][D5] | 호스트 관리 CLI. 내장 원격 셸 미확인 [T3][T3] | 범위 밖 [R1][R1] |
| 기기 간 파일 전송 | 복사 후 붙여넣기. 웹 드롭·다운로드. 중계만 가능할 때 기본 50 MiB/회 [A3][A3] [A4][A4] | 홈에서 파일 전송만 시작. Android는 로컬·원격 경로 전환과 다중 선택 [S12][S12] [S21][S21] | 로컬·원격 두 패널 사이 드래그와 분할 전송 [K1][K1] | 드래그·세션 간 전송. 부분 파일 보관 후 선택적 재개 [F3][F3] | 호환 PC 간 요청 시 전송. 웹은 제외 [D1][D1] [D4][D4] | 브라우저에서 다운로드 또는 드롭 위치 선택 [T5][T5] | 바로가기의 복사·붙여넣기 옵션 [R4][R4] |
| 클립보드 | 텍스트·PC 간 이미지·파일. Android 호스트 방향 제한 [A3][A3] [A4][A4] | PC 파일 복사·붙여넣기. 웹은 텍스트·이미지와 별도 파일 전송 [S1][S1] [S17][S17] | 텍스트·이미지·파일 양방향 [K1][K1] | 텍스트와 파일. 공유 권한과 대상에 따라 달라짐 [F1][F1] [F3][F3] | PC 텍스트·이미지·파일. 웹 자동 동기화는 문서 간 차이 [D1][D1] [D4][D4] | 텍스트 붙여넣기와 파일 다운로드 [T5][T5] | 복사·붙여넣기 허용 여부 설정 [R4][R4] |
| 음성·주변 장치 | 시스템 소리·마이크·카메라·게임패드. 호스트·드라이버 조건 [A1][A1] [A3][A3] | 오디오·카메라 보기·Windows 원격 인쇄. 플랫폼별 차이 [S7][S7] [S8][S8] | 원격 오디오, Android 내부 오디오 및 다중 터치 [K1][K1] | 소리·대화·프린터·USB·펜·게임패드. OS별 차이 [F1][F1] [F3][F3] | 장치별 오디오, PC 터치·펜 전달 [D1][D1] [D2][D2] | Opus 오디오. 현행 웹 게임패드 미지원 [T1][T1] | 소리 허용 옵션 [R4][R4] |
| 지원·협업 도구 | PC·웹 화면 주석. 보기 전용·앱 모드 등에선 제한 [A3][A3] | 세션 도구막대의 채팅·녹화·화면 선택. Pro에서 녹화 권한 관리 [S8][S8] [S23][S23] | 녹화·스크린샷·호스트 중단 배너 [K1][K1] | 채팅·그리기·녹화·추가 뷰어·제어 회수 [F1][F1] [F3][F3] | 기기 간 세션 인계. 채팅·녹화 미확인 [D1][D1] | 시청자 협업·녹화 미확인 [T1][T1] | 범위 밖 [R1][R1] |
| 자동화 연동 | 원격 터미널에서 CLI 사용. 내장 MCP 미확인 [A1][A1] [A3][A3] | CLI 설치·설정 지원. 내장 MCP는 미확인 [S6][S6] [S15][S15] | MCP 게이트웨이·권한 범위·중지·감사 및 CLI [K1][K1] | 선택형 MCP와 Teams 작업 관리 [F3][F3] [F4][F4] | 터미널 데스크톱과 상태·사전 점검 CLI [D1][D1] [D5][D5] | 호스트 시작·상태·디스플레이 등 관리 CLI [T3][T3] | 범위 밖 [R1][R1] |

### UI와 사용 흐름

| 항목 | Rete | RustDesk | KuKu Remote | FluxDesk | DeskPort | TailRemote | RDPWrapKit |
|---|---|---|---|---|---|---|---|
| 홈의 정보 구조 | 내 기기 정보와 상대 연결을 나란히 표시. 4가지 작업 선택 [A3][A3] | 왼쪽 내 ID·일회용 암호, 오른쪽 상대 ID와 파일 전송·연결 버튼 [S6][S6] [S21][S21] | 작업대형·압축형 홈. 장치 상태와 빠른 도구 [K1][K1] | 홈·컴퓨터·공유 중심 사이드바, 통합 검색 [F3][F3] | 장치·공유·설정 분리. 카드마다 대표 행동 하나 [D3][D3] | 주소·QR과 내 장치 목록 중심 [T5][T5] | 설치·진단·제거를 첫 단계에서 구분 [R3][R3] |
| 장치 탐색 | 이름 변경·검색·온라인 상태와 오프라인 복귀 대기 [A3][A3] | 기기 카드·즐겨찾기. Pro 공유 주소록에서 태그·별명·메모 관리 [S10][S10] [S21][S21] [S22][S22] | 그룹·메모·즐겨찾기·최근 상태·자원 표시 [K1][K1] | 저장 장치·이력·녹화와 설정까지 통합 검색 [F3][F3] | 카드·목록·핀과 장치별 설정 [D1][D1] | 다른 호스트를 자동 표시. 경로와 지연 표시 [T3][T3] [T5][T5] | 사용자별 바로가기로 재실행 [R1][R1] |
| 여러 PC 동시 운영 | 두 세션부터 모아보기 탭. 여러 중계 서버 동시 사용 [A3][A3] | 새 연결을 탭 또는 독립 창으로 열기. 격자 관제는 미확인 [S7][S7] | 저주기 다중 장치 화면, 터미널 타일, 개별 세션 전환 [K1][K1] | 세션 타일 배열과 모니터 분산. 선택적 동시 입력 [F3][F3] | 활성 뷰어 복귀·전환 중심. 동시 관제는 미확인 [D1][D1] | 피어 목록·세션 상태. 통합 다중 장치 화면은 미확인 [T3][T3] | 범위 밖 [R1][R1] |
| 세션 이탈·복귀 | PC 메인 창 종료 시 해당 제어 세션 해제. 호스트는 트레이 유지 [A3][A3] | 다중 탭 종료 확인과 터미널 유지 옵션. 뷰어 숨김 후 연결 유지 미확인 [S7][S7] | 세션 탭을 창으로 분리·병합. 터미널 재개 [K1][K1] | 장치 카드로 열린 창 복귀. 마지막 표시 창을 닫으면 해당 세션 종료 [F3][F3] | 숨길 때 입력 해제·연결 유지. 단축키나 트레이로 복귀 [D1][D1] | LAN·VPN 페어링 유지. 데스크톱 세션 숨김 동작 미확인 [T2][T2] [T5][T5] | 범위 밖 [R1][R1] |
| 세션 도구와 진단 | 경로별 RTT·선택 이유, fps·비트율·인코더와 조작 도구 [A3][A3] | 상단 중앙 도구막대, 품질 정보 표시 옵션과 종료 버튼 [S7][S7] [S23][S23] | 경로 칩, 고정·자동 등 도구막대 모드, 미니맵 [K1][K1] | 작은 메뉴에 경로·성능·도구·종료를 구획화 [F8][F8] | 웹 상단 상태와 종료, 하단 입력·품질 도구 [D7][D7] | 손잡이 형태로 경로, 색으로 지연·손실 구분 [T3][T3] | 설치 오류에서 로그와 신고로 이동 [R2][R2] |
| 모바일 조작 | 터치·트랙패드·게임 키, 터미널 키 바. Android는 한 번에 한 기기 [A1][A1] [A3][A3] [A4][A4] | Android에서 마우스·터치 전환과 제스처 안내. iOS도 제어기로 사용 [S11][S11] [S12][S12] [S24][S24] | 가상 마우스·단축키 두 줄·화면 속 화면 [K1][K1] | Android 뷰어 시험 단계. 실제 조작성 미확인 [F5][F5] | 한 손 방사형 메뉴와 모바일 키보드 위 조합키 [D5][D5] | 관성 이동, 한 손 확대, 가상 포인터 가속 [T2][T2] | 범위 밖 [R1][R1] |

DeskPort의 Linux ARM64는 2.9.5 배포 목록과 README의 검증 여부를 구분해야 합니다. 웹 클립보드는 README와 PC 지원 표에 차이가 있어 실제 버전으로 확인해야 합니다. [D1][D1] [D2][D2] [D4][D4] [D8][D8]

## UI 비교와 적용 제안

### Rete · 저장 장치에서 다음 행동을 명확하게

**UI 강점** 홈에서 네 가지 작업을 선택하고 접속 중 실제 전송 경로와 지연을 볼 수 있다. [A3][A3]

**UI 약점·주의** 저장 기기 이름은 홈에서 선택한 모드와 무관하게 데스크톱을 연다. 터미널은 별도 아이콘을 눌러야 한다.

상대 기기 연결에서 작업을 고르는 경로와 저장 기기를 누르는 경로가 다르다. 저장 기기 이름은 항상 데스크톱을 열고, 터미널과 그 외 동작은 별도 버튼이나 더보기 메뉴로 들어간다. [A3][A3] [A10][A10] [A11][A11]

- **적용 제안** 기기 행의 대표 버튼을 ‘데스크톱 열기’처럼 동사까지 쓴다. 전역 작업을 먼저 고르는 설계라면 같은 행의 버튼명과 실행 대상도 바꾼다.
- **설계 시 주의** 상단 메뉴 높이와 글자 비율, 모바일 일관성에 대한 일부 의견이 있다. 포크에서는 창 모드 도구막대를 접을 수 있게 하고, 기기명·접속 상태·종료는 남긴다.

### RustDesk · 원격 제어와 파일 전송을 첫 화면에서 분리

**UI 강점** 접속과 파일 전송을 구분한다. 모바일은 입력 모드마다 제스처를 그림으로 안내한다. [S10][S10] [S21][S21] [S23][S23] [S24][S24]

**UI 약점·주의** Pro 공유 주소록 카드와 ID 직접 입력에서 인증 동작이 다르다. 세션 아이콘은 처음 쓰는 사람에게 의미가 불명확할 수 있다.

내 ID와 상대 ID를 좌우로 구분하고 파일 전송과 연결을 따로 시작한다. Android는 마우스·터치 모드와 제스처를 함께 안내한다. Pro 콘솔은 기기, 그룹, 주소록, 감사 기록을 좌측에서 탐색한다. [S6][S6] [S10][S10] [S12][S12] [S21][S21] [S22][S22] [S23][S23] [S24][S24]

- **적용 제안** 장치 행에 화면·파일·터미널 진입점을 둔다. 세션 상단에는 접속 상대, 허용 작업, 종료를 남긴다. 처음 쓰는 기능에는 아이콘 옆에 동작명을 표시한다.
- **설계 시 주의** Pro에서 공유 암호는 해당 주소록에서 연결할 때만 쓰인다. 동일한 기기라도 ID를 직접 입력하면 인증 과정이 달라진다. 이 차이를 연결 전 안내할 필요가 있다.

### KuKu Remote · 목록에서 관제와 개별 작업으로

**UI 강점** 목록에서 그룹·메모로 장치를 찾고 타일에서 개별 세션을 연다. [K1][K1] [K3][K3]

**UI 약점·주의** Full의 여러 작업대는 단일 PC 사용자에게 선택 부담이 될 수 있다. Lite로 바꾸면 일부 작업 화면이 사라진다.

왼쪽 장치 목록과 선택 장치의 상태, 원격 제어·파일·터미널 같은 빠른 작업을 연결한다. 다중 장치 화면은 낮은 주기로 갱신하다가 타일을 더블클릭하면 개별 세션으로 들어간다. [K1][K1] [K3][K3] [K6][K6] [A3][A3]

- **적용 제안** 이미 있는 Rete 모아보기에 그룹 저장과 갱신 주기 선택을 더한다. 여러 중계 서버를 쓰면 장치 이름 옆에 서버 이름도 보인다.
- **설계 시 주의** 단말 한 대의 여러 모니터와 여러 단말을 보는 다중 장치 화면을 별도 메뉴로 구분한다. 장치가 적을 때는 관제 지표를 접는다.

### FluxDesk · 제어 권한을 연결 전에 읽히게

**UI 강점** 공유 전에 마우스·소리·파일을 고르고 승인 범위를 확인한다. [F3][F3] [F7][F7]

**UI 약점·주의** 첫 공유에서 조작·소리·파일을 포함한 모드가 기본 선택된다. 화면만 보여 주려는 사용자는 범위를 줄여야 한다.

공유 화면 왼쪽에는 입력·소리·파일 권한이, 오른쪽에는 화면과 화질·경로가 있다. 코드 발급 직전 무엇이 허용되는지 한 문장으로 보여 준다. 세션 메뉴에서는 종료가 도구와 분리된다. [F3][F3] [F4][F4] [F7][F7] [F8][F8]

- **적용 제안** 지원받는 사람에게는 먼저 “상대방은 화면만 볼 수 있습니다”라고 안내한다. 필요한 권한을 추가할 때 요약을 즉시 갱신하고 진행 중에도 회수할 수 있게 한다.
- **설계 시 주의** 기업용이라면 역할과 단말 정책으로 허용 범위를 먼저 제한한다. 화면에서 항목을 감추는 조치만으로는 권한을 강제할 수 없다.

### DeskPort · 닫기와 종료를 구분하는 작업공간

**UI 강점** 뷰어를 잠시 숨겼다가 바로 이전 작업으로 복귀한다. [D1][D1] [D3][D3]

**UI 약점·주의** 숨김 중에도 연결이 유지된다. 사용자가 종료로 오해하면 세션이 남을 수 있다.

기기 카드에는 상태등·OS·이름·연결이 보인다. 웹 화면은 상단에 연결 상태와 종료, 아래에는 입력과 품질·소리를 양쪽으로 나눠 둔다. [D1][D1] [D3][D3] [D6][D6] [D7][D7] [A3][A3]

- **적용 제안** 내 PC를 반복 사용한다면 ‘잠시 숨기기’를 제공한다. 이때 원격 키 입력을 해제하고, 세션이 살아 있다는 표시와 종료 버튼을 트레이에 남긴다.
- **설계 시 주의** 고객 지원에서는 창을 닫은 뒤 연결을 남길지 명시적으로 확인한다. 실제 종료 또는 숨김 상태를 현장 사용자도 알 수 있어야 한다.

### TailRemote · 경로와 품질을 한눈에 구별

**UI 강점** 뷰어 상단의 작은 손잡이에 연결 경로와 지연·손실 상태를 함께 표시한다. [T3][T3]

**UI 약점·주의** 손잡이 모양과 색의 뜻을 알아야 한다. 색 구분이 어렵거나 처음 쓰는 사람에게 설명이 필요할 수 있다.

데스크톱의 내 장치 목록에서 경로와 지연을 먼저 확인한다. 웹 뷰어 상단의 손잡이 모양은 직접 연결과 DERP를, 색은 지연·손실 상태를 표현한다. [T3][T3] [T5][T5] [A3][A3]

- **적용 제안** Rete의 경로별 진단을 그대로 활용한다. 접힌 상태에서도 ‘직결 / 중계’와 ‘원활 / 지연’을 분리해 텍스트로 남기고, 누르면 선택 근거를 보여 준다.
- **설계 시 주의** 중계 중이라는 이유만으로 경고를 띄우지 않는다. Rete는 중계가 더 빠른 상황에서 해당 경로를 선택할 수 있다.

### RDPWrapKit · 처음 설치할 때와 고칠 때를 분리

**UI 강점** 신규 설치·문제 해결·제거를 시작 단계에서 구분한다. [R1][R1] [R2][R2] [R3][R3] [R4][R4]

**UI 약점·주의** 계정·로그온 권한 변경의 영향을 이해해야 한다. 실행 전에 변경 전후를 보여 주는 안내가 중요하다.

설치 마법사 첫 화면에 신규 설치·문제 해결·제거가 구분돼 있다. 바로가기 설정에는 화면·복사·소리 같은 기본 옵션을 먼저, 고급 조건은 다음 단계로 둔다. [R1][R1] [R2][R2] [R3][R3] [R4][R4]

- **적용 제안** 첫 실행에서 공유 허용, 화면 캡처, 입력 권한, 서비스, 가상 화면을 점검한다. 각 항목에는 다음 조치와 재검사 버튼을 둔다.
- **설계 시 주의** 사용자 계정과 Windows 로그온 권한에 영향을 주는 설치 동작은 제품 범위에서 분리한다. 마법사의 정보 배치만 참고한다.

## 포크 개발 우선순위

자체 배포와 외부 원격지원을 가정했습니다. P0는 해당 기능 출시 전, P1은 핵심 사용성 개선, P2는 후속 확장입니다.

### P0 · 웹 콘솔의 사용자 구분

웹 서비스가 복호화 종단이고, 문서상 탭들이 하나의 제어자 신원을 공유한다. 기본 웹 접근 암호는 비어 있다. [A5][A5] [F4][F4]

- [ ] 웹을 제공한다면 사용자별 인증·장치 권한·제어자 신원을 구분한다. 사용자 A가 승인한 장치를 B가 재승인 없이 제어할 수 없도록 한다.

### P0 · 보기 전용과 지원 권한

호스트의 강제 보기 전용은 이미 있다. 단일 앱 모드는 열린 창을 보여 주며 장치 권한 격리를 제공하지 않는다. [A3][A3] [F3][F3] [F7][F7]

- [ ] 보기·입력·소리·클립보드·파일·터미널을 별도로 승인한다. 호스트가 권한을 회수하면 기존 세션과 재접속 양쪽에서 적용되는지 확인한다.

### P0 · 접속 대상과 세션 작업 권한 분리

RustDesk Pro는 접근 가능 여부와 접속 후의 작업 권한을 나눈다. 중앙 역할의 허용이 로컬 차단보다 우선할 수 있다. [S8][S8] [S9][S9] [F3][F3]

- [ ] 조직용 포크는 역할별 대상과 작업을 별도 설정한다. 권한의 출처와 최종 결과를 두 화면에 표시한다. 고객 지원 중 현장 사용자가 거부한 작업은 중단하고 회수 시각을 남긴다.

### P0 · 독립 배포와 업데이트

v10 개발 중에는 같은 버전 표기라도 호환되지 않을 수 있다. 자체 빌드는 기본 업데이트가 꺼져 있다. [A3][A3] [A5][A5] [A6][A6] [K2][K2]

- [ ] 중계·웹·PC·모바일을 호환 목록으로 묶는다. 업데이트 서명·배포 경로를 분리하고, 접속 중 설치 보류와 이전 세트 복구를 시험한다.

### P0 · 배포 대상별 서명과 고지

v0.5.8 macOS는 미공증, iOS는 무서명이다. Windows에서 가상 화면과 USB/IP 드라이버가 함께 제공된다. [A2][A2] [A3][A3] [A7][A7]

- [ ] 출시하는 OS별 실제 설치·업데이트·제거를 확인한다. MIT 원문과 포함한 드라이버·서드파티의 고지, 코덱 조건을 배포 목록에 대조한다.

### P1 · 작업 모드와 한국어

저장 장치 이름은 홈의 모드 선택과 무관하게 데스크톱을 연다. 원본 기본 언어는 영어와 중국어다. [A3][A3] [A6][A6] [T6][T6]

- [ ] 실행할 모드를 버튼에 명시한다. 한/영 전환, 조합 중 글자·후보 창, 트레이·오류·모바일 번역, OS 배율에 따른 줄임과 잘림을 검증한다.

### P1 · 대량 장치와 전송 이력

서버별로 같은 코드가 존재한다. 파일 복사에는 전체 전송 진행률이 없고 중계만 쓰면 서버 한도를 따른다. [A3][A3] [A4][A4] [K1][K1] [F3][F3]

- [ ] 서버·장치 신원을 구분해 그룹과 메모를 저장한다. 양쪽 파일 목록, 합산 진행률, 중계 한도 안내, 취소와 재시도 결과를 보여 준다.

### P1 · 세션 작업공간

PC 메인 창 종료 시 제어 세션은 해제된다. 일부 사용자는 창 모드 상단 메뉴가 높다고 지적했다. [A3][A3] [A10][A10] [D1][D1] [T3][T3]

- [ ] 숨김과 종료를 분리한다. 숨긴 후 키와 포인터가 해제되며, 복귀하면 올바른 세션·모니터·배율이 복원되는지 확인한다.

### P1 · 조직별 지원과 감사

FluxDesk Teams는 부서별 대기열을, RustDesk Pro는 접속·파일·관리 작업별 로그를 제공한다. [F4][F4] [S9][S9] [A3][A3]

- [ ] 조직용이면 출시 전에 완료한다. 승인·담당자·대상·권한 변경·전송·종료 사유를 세션별로 추적한다. 다른 부서의 비공개 장치와 이력이 보이지 않아야 한다.

### P2 · 모바일과 관제 확장

한 손 메뉴와 저주기 다중 장치 화면은 목적이 다르다. Rete에는 모바일 제스처와 다중 세션 개요가 이미 있다. [K1][K1] [T2][T2] [D5][D5] [A3][A3]

- [ ] 반복 사용이 많은 작업부터 단축 메뉴나 그룹 다중 장치 화면에 추가한다. 승인된 장치에만 미리보기를 표시하고 필요할 때 개별 제어로 들어간다.

## 검증 계획

동일 장비·버전·코덱·해상도·망 조건을 기록하고 조건이 다른 결과는 분리합니다. 아래는 제안한 시험이며 실측 결과는 없습니다.

### 문서·코드와 동영상

동일 해상도·OS 배율에서 한글 편집기와 동영상을 나란히 연다. Rete 기본·4:4:4·RIV, RustDesk 기본·4:4:4, FluxDesk Weave를 구분한다. [A3][A3] [A9][A9] [S7][S7] [F3][F3] [F9][F9]

- [ ] 한글 획·색 번짐, 입력부터 표시까지의 지연, 정지 후 선명해지는 시간, 실제 전송량과 CPU·GPU 부하

### 직결·중계·망 전환

같은 단말에서 직결과 중계 경로를 각각 기록한다. 같은 망 조건으로 바꿔 다시 측정하고, 직접 경로 상실과 중계 연결 불가를 구별한다. [A3][A3] [A4][A4] [T3][T3] [K1][K1]

- [ ] 첫 화면 시간, 전환 정지 시간, 복구 여부, 경로별 왕복 지연. VPN 경유 여부도 기록

### 혼합 모니터와 접속 복원

가로·세로, 다른 해상도와 배율의 모니터를 섞는다. 창 분리, 모니터 경계 입력, 연결 끊김, 재접속, 정상 종료 순으로 반복한다. [A8][A8] [D4][D4]

- [ ] 좌표 오차, 누른 키 잔류, 화면 누락, 종료 후 물리 배치 복원. Rete PR 당시 새 드라이버 실기 검증이 남았던 항목

### 파일·권한과 중단

중계 기본값 50 MiB 미만·동일·초과인 파일을 각각 붙여넣는다. 중간에 취소·재접속하고, 호스트가 보기 전용으로 변경한다. [A3][A3] [A4][A4] [F3][F3]

- [ ] 허용·거절 안내, 바이트 일치, 임시 파일 처리, 권한 변경 후 전송과 입력 중지 여부

### 지원 종료와 장치 재방문

같은 장치에 신뢰된 담당자, 임시 담당자가 순서대로 접속한다. 세션 종료·웹 새로고침·사용자 교체 시 상태를 확인한다. [A3][A3] [A4][A4] [A5][A5] [F4][F4]

- [ ] 임시 승인 만료, 저장 기기 노출, 세션 종료 알림, 승인·회수·종료 기록과 실제 동작의 일치

### 권한 충돌과 로그 일치

시험용 계정으로 포크의 조직 허용·현장 거부와 조직 거부·현장 허용을 각각 재현한다. 같은 파일을 전용 전송과 클립보드로 각각 전송해 본다. [S8][S8] [S9][S9] [F3][F3] [A5][A5]

- [ ] 제안한 포크 정책에서 양쪽이 허용한 작업만 성공하는지 확인한다. 전송 경로, 최종 권한, 담당자와 중단 사유를 감사 이력에서 대조한다.

입력 지연은 입력부터 화면 반영까지 측정하고 망 왕복 시간과 분리합니다. p95는 오름차순 표본에서 표본 수 × 0.95를 올림한 순번의 값입니다. 성공률은 성공 횟수 ÷ 전체 시도 횟수 × 100입니다.

## 근거 자료

이슈는 개별 의견입니다. 배포판에 타 프로젝트의 코드·자산을 넣을 때는 해당 버전의 고지·의존성 조건을 재검토하세요.

### Rete

- [A1 · Rete · README](https://github.com/sqlpxc/rete)
- [A2 · 배포 자료 v0.5.8 · 2026.12.23](https://github.com/sqlpxc/rete/releases/tag/v0.5.8)
- [A3 · 사용 가이드 · 홈, 장치, 세션, 전송, 권한](https://github.com/sqlpxc/rete/blob/main/docs/usage.md)
- [A4 · 알려진 한계 · OS, 중계, 웹, 모바일](https://github.com/sqlpxc/rete/blob/main/docs/limitations.md)
- [A5 · 배포 · 중계 서버와 웹 콘솔](https://github.com/sqlpxc/rete/blob/main/docs/deploy.md)
- [A6 · 개발 · 프로토콜 버전, UI 메시지와 테스트](https://github.com/sqlpxc/rete/blob/main/docs/development.md)
- [A7 · MIT 라이선스 원문](https://github.com/sqlpxc/rete/blob/main/LICENSE)
- [A8 · 다중 가상 화면 변경 및 시험 범위 · PR 385](https://github.com/sqlpxc/rete/pull/385)
- [A9 · RIV · 실험적 영상 프로토콜](https://github.com/sqlpxc/riv)
- [A10 · 글자 비율과 상단 메뉴에 대한 사용자 의견 · 이슈 302](https://github.com/sqlpxc/rete/issues/302)
- [A11 · 모바일 일관성에 대한 의견과 답변 · 이슈 327](https://github.com/sqlpxc/rete/issues/327)

### RustDesk

- [S1 · 클라이언트 · 구성과 AGPL-3.0](https://github.com/rustdesk/rustdesk)
- [S2 · GitHub 클라이언트 1.5.5 · 2026.12.08](https://github.com/rustdesk/rustdesk/releases/tag/1.5.5)
- [S3 · Server OSS · AGPL-3.0 및 연결·중계 구성](https://github.com/rustdesk/rustdesk-server)
- [S4 · 자체 호스팅 · OSS와 Pro, 직결과 WSS 중계](https://rustdesk.com/docs/en/self-host/)
- [S5 · 요금제별 기능과 통합 웹 클라이언트 조건](https://rustdesk.com/pricing/)
- [S6 · 클라이언트 · 첫 연결, 설정 및 CLI](https://rustdesk.com/docs/en/client/)
- [S7 · 고급 설정 · 권한, 탭, 영상, 터미널, 업데이트](https://rustdesk.com/docs/en/self-host/client-configuration/advanced-settings/)
- [S8 · Pro · 연결 권한과 제어 역할의 차이 및 한계](https://rustdesk.com/docs/en/self-host/rustdesk-server-pro/control-role/)
- [S9 · Pro · 접속·파일·관리 작업의 감사 범위](https://rustdesk.com/docs/en/self-host/rustdesk-server-pro/audit-logs/)
- [S10 · Pro · 개인·공유 주소록, 태그와 인증 동작](https://rustdesk.com/docs/en/self-host/rustdesk-server-pro/address-book/)
- [S11 · 모바일 · Android와 iOS 수신 차이, 라이선스 구분](https://rustdesk.com/blog/rustdesk-remote-control-android-ios/)
- [S12 · Android · 입력 모드와 파일 전송](https://rustdesk.com/docs/en/client/android/)
- [S13 · Linux · Wayland와 로그인 화면](https://rustdesk.com/docs/en/client/linux/)
- [S14 · macOS · 화면 기록과 손쉬운 사용 권한](https://rustdesk.com/docs/en/client/mac/)
- [S15 · Windows · 설치 방식과 MSI](https://rustdesk.com/docs/en/client/windows/)
- [S16 · 무인 접속 · 서비스와 로그인 전 접속](https://rustdesk.com/blog/rustdesk-unattended-access-setup/?lang=en)
- [S17 · 웹 클라이언트 · 공개판과 자체 구축형의 차이](https://rustdesk.com/blog/rustdesk-web-client-v2-preview/)
- [S18 · 1.5.0 · WebRTC 경로와 동적 품질 조절](https://rustdesk.com/blog/rustdesk-1-5-0-webrtc-qos/)
- [S19 · ID 기반 연결과 직접 IP 연결의 암호화 차이](https://rustdesk.com/blog/rustdesk-vs-vnc/)
- [S20 · 언어 등록 코드 · ko 한국어](https://github.com/rustdesk/rustdesk/blob/master/src/lang.rs)
- [S21 · 접속 홈과 태그 · 공식 화면](https://rustdesk.com/main.png)
- [S22 · Pro 주소록 관리 · 공식 화면](https://rustdesk.com/console.png)
- [S23 · 세션 도구막대 · 공식 화면](https://rustdesk.com/remote.jpg)
- [S24 · Android 입력 모드 · 공식 화면](https://rustdesk.com/docs/en/client/android/images/touch_mode_en.jpg?width=300px)

### KuKu Remote

- [K1 · KuKu Remote · README](https://github.com/kukuvm/kuku-remote)
- [K2 · 배포 자료 v0.1.9.040 · 2026.12.24](https://github.com/kukuvm/kuku-remote/releases/tag/v0.1.9.040)
- [K3 · 공식 홈 · 장치 작업과 제어 중 알림 예시](https://remote.kukuvm.com/)
- [K4 · 클라이언트·서버 범위와 OEM 고지](https://github.com/kukuvm/kuku-remote/blob/main/NOTICE)
- [K5 · 별도 중계 서버 · kuku-relay](https://github.com/kukuvm/kuku-relay)
- [K6 · 시연용 화면의 제작 방식과 목록](https://github.com/kukuvm/kuku-remote/blob/main/scripts/readme-demo/README.md)

### FluxDesk

- [F1 · FluxDesk · README](https://github.com/Fluxdeskk/FluxDesk)
- [F2 · 배포 자료 v1.0.1 · 2026.12.25](https://fluxdeskk.github.io/download/)
- [F3 · 데스크톱 가이드 · 접속, 권한, 녹화, 전송](https://github.com/Fluxdeskk/FluxDesk/blob/main/guides/desktop.md)
- [F4 · Teams · 부서, 역할, 지원 대기열, 감사](https://github.com/Fluxdeskk/FluxDesk/blob/main/guides/teams.md)
- [F5 · 배포판 · 플랫폼별 구현과 검증 범위](https://github.com/Fluxdeskk/FluxDesk/blob/main/guides/distribution.md)
- [F6 · AGPL 추가 허가·표시 및 상표 조건](https://github.com/Fluxdeskk/FluxDesk/blob/main/NOTICE)
- [F7 · 공유 권한 선택 · 공식 화면](https://fluxdeskk.github.io/assets/img/fluxdesk-share-light-1120.webp)
- [F8 · 세션 메뉴 · 공식 화면](https://fluxdeskk.github.io/assets/img/remote-session-menu-light-1200.webp)
- [F9 · 자체 성능 측정 조건과 제외 항목](https://fluxdeskk.github.io/performance/)

### DeskPort

- [D1 · DeskPort · README](https://github.com/keithxc/deskport)
- [D2 · 배포 자료 PC v2.9.5 · 2026.12.13](https://github.com/keithxc/deskport/releases/tag/v2.9.5)
- [D3 · 데스크톱 UI · 카드, 권한, 데이터 예산](https://github.com/keithxc/deskport/blob/main/docs/DESKTOP_UX.md)
- [D4 · PC 지원·검증 표 · 2026.12.23 검토본](https://github.com/keithxc/deskport/blob/main/docs/PC_SUPPORT_MATRIX.md)
- [D5 · 공식 시연 · 모바일, 웹, TUI와 배포 구분](https://keithxc.github.io/deskport/)
- [D6 · 장치 카드 · 공식 화면](https://keithxc.github.io/deskport/assets/media/wmn-linux-client.webp)
- [D7 · 웹 뷰어 · 공식 화면](https://keithxc.github.io/deskport/assets/media/web-pk4-smooth.webp)
- [D8 · 브라우저 기능 범위](https://github.com/keithxc/deskport/blob/main/docs/BROWSER_ACCESS.md)

### TailRemote

- [T1 · TailRemote · README](https://github.com/LewisOrton/tailremote)
- [T2 · 배포 자료 v2.4.0 · 2026.12.21](https://github.com/LewisOrton/tailremote/releases)
- [T3 · 공식 문서 · 화면 맞춤, 경로와 진단 표시](https://tailremote.com/docs)
- [T4 · 네이티브 뷰어 제공 상태](https://tailremote.com/apps)
- [T5 · 공식 시연 · 파일 전송과 모바일 제스처](https://tailremote.com/)
- [T6 · 변경 기록 · Windows 한/영 키](https://github.com/LewisOrton/tailremote/blob/main/CHANGELOG.md)

### RDPWrapKit

- [R1 · RDPWrapKit · README](https://github.com/cpdx4/RDPWrapKit)
- [R2 · 배포 자료 v0.6.7 · 2026.12.14](https://github.com/cpdx4/RDPWrapKit/releases)
- [R3 · 설치·진단·제거 · 공식 화면](https://rdpwrapkit.cpdx4.space/installer-images/Step1.png)
- [R4 · 바로가기 세부 설정 · 공식 화면](https://rdpwrapkit.cpdx4.space/installer-images/Step3.png)

[A1]: https://github.com/sqlpxc/rete
[A2]: https://github.com/sqlpxc/rete/releases/tag/v0.5.8
[K1]: https://github.com/kukuvm/kuku-remote
[K2]: https://github.com/kukuvm/kuku-remote/releases/tag/v0.1.9.040
[F1]: https://github.com/Fluxdeskk/FluxDesk
[F2]: https://fluxdeskk.github.io/download/
[D1]: https://github.com/keithxc/deskport
[D2]: https://github.com/keithxc/deskport/releases/tag/v2.9.5
[T1]: https://github.com/LewisOrton/tailremote
[T2]: https://github.com/LewisOrton/tailremote/releases
[R1]: https://github.com/cpdx4/RDPWrapKit
[R2]: https://github.com/cpdx4/RDPWrapKit/releases
[A3]: https://github.com/sqlpxc/rete/blob/main/docs/usage.md
[A4]: https://github.com/sqlpxc/rete/blob/main/docs/limitations.md
[A5]: https://github.com/sqlpxc/rete/blob/main/docs/deploy.md
[A6]: https://github.com/sqlpxc/rete/blob/main/docs/development.md
[A7]: https://github.com/sqlpxc/rete/blob/main/LICENSE
[A8]: https://github.com/sqlpxc/rete/pull/385
[A9]: https://github.com/sqlpxc/riv
[A10]: https://github.com/sqlpxc/rete/issues/302
[A11]: https://github.com/sqlpxc/rete/issues/327
[K3]: https://remote.kukuvm.com/
[K4]: https://github.com/kukuvm/kuku-remote/blob/main/NOTICE
[K5]: https://github.com/kukuvm/kuku-relay
[K6]: https://github.com/kukuvm/kuku-remote/blob/main/scripts/readme-demo/README.md
[F3]: https://github.com/Fluxdeskk/FluxDesk/blob/main/guides/desktop.md
[F4]: https://github.com/Fluxdeskk/FluxDesk/blob/main/guides/teams.md
[F5]: https://github.com/Fluxdeskk/FluxDesk/blob/main/guides/distribution.md
[F6]: https://github.com/Fluxdeskk/FluxDesk/blob/main/NOTICE
[F7]: https://fluxdeskk.github.io/assets/img/fluxdesk-share-light-1120.webp
[F8]: https://fluxdeskk.github.io/assets/img/remote-session-menu-light-1200.webp
[F9]: https://fluxdeskk.github.io/performance/
[D3]: https://github.com/keithxc/deskport/blob/main/docs/DESKTOP_UX.md
[D4]: https://github.com/keithxc/deskport/blob/main/docs/PC_SUPPORT_MATRIX.md
[D5]: https://keithxc.github.io/deskport/
[D6]: https://keithxc.github.io/deskport/assets/media/wmn-linux-client.webp
[D7]: https://keithxc.github.io/deskport/assets/media/web-pk4-smooth.webp
[D8]: https://github.com/keithxc/deskport/blob/main/docs/BROWSER_ACCESS.md
[T3]: https://tailremote.com/docs
[T4]: https://tailremote.com/apps
[T5]: https://tailremote.com/
[T6]: https://github.com/LewisOrton/tailremote/blob/main/CHANGELOG.md
[R3]: https://rdpwrapkit.cpdx4.space/installer-images/Step1.png
[R4]: https://rdpwrapkit.cpdx4.space/installer-images/Step3.png
[S1]: https://github.com/rustdesk/rustdesk
[S2]: https://github.com/rustdesk/rustdesk/releases/tag/1.5.5
[S3]: https://github.com/rustdesk/rustdesk-server
[S4]: https://rustdesk.com/docs/en/self-host/
[S5]: https://rustdesk.com/pricing/
[S6]: https://rustdesk.com/docs/en/client/
[S7]: https://rustdesk.com/docs/en/self-host/client-configuration/advanced-settings/
[S8]: https://rustdesk.com/docs/en/self-host/rustdesk-server-pro/control-role/
[S9]: https://rustdesk.com/docs/en/self-host/rustdesk-server-pro/audit-logs/
[S10]: https://rustdesk.com/docs/en/self-host/rustdesk-server-pro/address-book/
[S11]: https://rustdesk.com/blog/rustdesk-remote-control-android-ios/
[S12]: https://rustdesk.com/docs/en/client/android/
[S13]: https://rustdesk.com/docs/en/client/linux/
[S14]: https://rustdesk.com/docs/en/client/mac/
[S15]: https://rustdesk.com/docs/en/client/windows/
[S16]: https://rustdesk.com/blog/rustdesk-unattended-access-setup/?lang=en
[S17]: https://rustdesk.com/blog/rustdesk-web-client-v2-preview/
[S18]: https://rustdesk.com/blog/rustdesk-1-5-0-webrtc-qos/
[S19]: https://rustdesk.com/blog/rustdesk-vs-vnc/
[S20]: https://github.com/rustdesk/rustdesk/blob/master/src/lang.rs
[S21]: https://rustdesk.com/main.png
[S22]: https://rustdesk.com/console.png
[S23]: https://rustdesk.com/remote.jpg
[S24]: https://rustdesk.com/docs/en/client/android/images/touch_mode_en.jpg?width=300px
