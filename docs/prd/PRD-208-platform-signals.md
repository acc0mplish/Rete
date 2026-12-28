# PRD-208 · Windows 설치 범위와 Linux 포털 점검 구분

#67 #69 #66 · 조직 콘솔의 기기 상세·일괄 점검에서 사용자별 설치를 서비스 장애와 구분하고, Wayland의 화면·입력 포털 승인 대기를 중계 연결 문제와 분리한다. 최신 유효 보고만 분류하고 실제 원격 동작·권한·승인·자동 복구나 개인 모드 변경은 없다.

- W1 client/src/components/management/platformSignals.ts 단독. export const platformSignals = ["userInstall","service","tray","signedOut","portalCapture","portalInput","blocked","headless"] as const 및 export type PlatformSignal. export function platformSignalsFor(item:BulkPreflightItem):PlatformSignal[]. 유효한 최신 점검(상태 enough/insufficient/unknown 및 preflight.space와 일치)만, OS와 구조 일치 필요. Windows user+not-applicable만 userInstall, system+stopped 또는 missing만 service, tray stopped와 session signed-out은 각각 독립. Linux wayland에서 capture/input approval-required를 따로, 둘 중 하나 blocked면 blocked 한 번, headless면 headless. 순서 고정·누락/과거/기타는 빈 배열. 기존 상위 집계 유지.
- W2 같은 폴더 PlatformSignalFilter.tsx 단독. export function PlatformSignalFilter({items,value,onChange}) items readonly BulkPreflightItem[], value PlatformSignal|"all", onChange:(value:PlatformSignal|"all")=>void. 기존 KLIC label과 select data-testid bulk-preflight-signal. W1 전체 상태별 수와 전체 옵션 한글 표시. 중복 포함·전체 조회 기준, 사용자별 설치는 서비스 장애가 아니며 포털 승인과 중계 문제는 별도임을 명시. 새 요청 없음.
- W3 BulkPreflight.tsx 단독. W2 필터를 기존 사유 다음 연결, W1 결과와 기존 상태·사유·검색·버전 조건 교집합, all 기본 및 초기화, 전체 대수·순서 유지. 기존 windows 사유의 뜻은 서비스·트레이·세션을 묶은 범주임을 유지.
- W4 PlatformChecks.tsx 단독. Windows에서 data-testid windows-report-next 안내. user 설치는 서비스 장애로 분류하지 않으며 로그인·트레이 확인, system 서비스 중지/없음은 관리자 확인, 설치 범위 미확인 별도. 자동 권한 상승·복구 없음. Linux data-testid linux-report-next 안내. 화면 캡처와 입력의 Wayland 포털 승인 대기를 각각 명시하고 중계 장애와 별개임을 설명, 차단·headless·X11 등 실제 보고에 맞는 조치. 이전 보고는 과거로 안내, 무인 지원 가능 단정 금지. 버튼·네트워크 없음. 기존 필드와 macOS 유지.
- W5 client/tests/management/platformSignals.test.ts 단독. W1 사용자별·서비스·로그오프·트레이·동시 승인·차단·X11·누락·상태 변경 및 부정 경계 검증.
- W6 client/tests/management/platformSignalView.test.ts와 integration/management/README.md. Vite SSR BulkPreflightResults 및 PlatformChecks에서 상태별 수·안내·이전 보고·수동 점검 한계·복구 동작 없음 검증. 실제 플랫폼 동작과 보고 대조 구분 문서화.
- 메인 합성 mTLS·OIDC 320px 두 설치본 상태 변경과 교집합, 재조회 및 무추가 요청 확인. 실제 Windows·Linux 세션 시험은 별도다.
