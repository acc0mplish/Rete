# PRD-49A 세션 도구 모음 표시 설정 (#140 #73)

전체 화면 가장자리 위치 기능을 유지하면서 자동 숨김과 통계·인코더 표시를 선택한다. VITE_RETE_TOOLBAR=1 빌드에서만 사용. UI 소유 모듈은 웹 console.web, 데스크톱 core.ui-shell이다. 기존 프로필과 등록·비활성 조건을 확인한다. 꺼진 빌드는 전용 UI·문구·저장소 접근이 없어야 한다. 기능·보안 상태·중계 경로·상대 식별·종료·긴급 해제·경고 표시 및 권한은 바꾸지 않는다.

- W1 단독 client/src/lib/toolbar-preferences.ts 및 client/tests/toolbar-preferences.test.ts. export type ToolbarPreferences = Readonly<{autoHide:boolean;stats:boolean;encoder:boolean}>. export function createToolbarPreferences(storage:Pick<Storage,"getItem"|"setItem"> | null) returns {get:()=>ToolbarPreferences, subscribe:(listener:()=>void)=>()=>void, set:(next:ToolbarPreferences)=>boolean}. 로컬 키 rete.toolbarPreferences.v1. 정확한 세 boolean 키 JSON만 허용, 전부 true 기본, 객체 복사·불변 스냅샷. 손상·읽기 실패 시 기본, 쓰기 실패 시 기존 상태 유지와 false 반환. 동일값 불필요한 저장 금지. 실제 브라우저 상태용 export function toolbarPreferences() lazy singleton, localStorage 접근 예외 처리. 모듈 평가 시 저장소 접근 금지. 합성 재시작·잘못된 값·실패·알림 해제 테스트.
- W2 단독 client/src/components/{SessionToolbar.tsx,SessionView.tsx,SettingsView.tsx,ToolbarPreferences.tsx} 및 client/tests/toolbar-preferences-view.test.ts. W1 사용. 설정 일반 탭 기존 위치 아래에 자동 숨김·실시간 통계·인코더 표시 3개 키보드 접근 가능 토글과 한영 설명, 저장 실패 안내. 기존 위치 힌트와 동작 일치. 전체 화면에서만 자동 숨김 해제 시 기존 revealed 유지하고 edge watcher를 해제한다. 애플리케이션 창 자체 동작은 보존. SessionView의 live 상태일 때만 fps/kbps/rtt/해상도 통계와 인코더 배지 조건부 숨김, 연결 상태 문구·기존 기능 가드 등 나머지 보존. 설정과 세션에 같은 저장소 사용, 실시간 반영. 기존 KLIC 계층 및 설정 토큰·한영. SSR 또는 실제 렌더 회귀 테스트. OFF 빌드에서 전용 저장·구독과 문구 제거. 새 아이템을 강제로 드러내지 않는다.
- 메인이 브라우저 설정 저장·재시작 및 전체 화면 전환, 플래그 빌드와 테스트 검증. 새 운영 모듈 등록과 실기기 검증은 별도다.

## 검토 반영
W2 숨겨진 상태에서 자동 숨김 해제 시 즉시 revealed=true 강제하고 watcher 해제, 재활성화 시 watcher 재설치. 플래그·플랫폼 UI 모듈 등록·defaultEnabled·기존 제외·프로필 조건을 통과해야 저장소 접근과 구독을 허용한다. full/controller 및 해당 기본 프로필 기반 테스트 빌드에만 노출. 임의의 새 모듈 활성화 금지.
