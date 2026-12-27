# PRD-50A 탭 닫기와 연결 종료 분리 (#135 #73)

개인용 웹·데스크톱에서 실수로 접속을 끊거나 이웃 기기로 입력을 보내는 일을 줄인다. VITE_RETE_TABS=1 선택 빌드만. UI 소유 모듈 웹 console.web, 데스크톱 core.ui-shell의 등록·defaultEnabled, 기존 제외 목록 및 full/controller 프로필 확인. OFF에서는 기존 동작과 빌드 경계 유지. 통신·인증·동시 세션 수·비활성 영상 처리·원격 입력 정책 변경 없음.

- W1 단독 client/src/lib/tab-close.ts 및 client/tests/tab-close.test.ts. export function requestTabClose(id:string):void, export function useTabClose():Session|null, export function resolveTabClose(target:Session,choice:"cancel"|"keep"|"disconnect"):void. store와 기존 actions.closeTab 사용. export function tabsEnabled():boolean로 플래그·프로필·모듈 가시성 판정. 현재 sessions에서 지정한 객체만 대상으로, closed 또는 settings/home/grid는 기존 닫기. 나머지 연결·재연결·대기·터미널은 확인 요청. confirm이나 다른 모달 및 중복 요청 중 무시. 확인 대상은 객체 동일성으로 검증, 사라졌거나 교체된 경우 철회. cancel은 현상 유지, keep은 연결·탭을 유지하고 대상이 활성일 때만 홈 이동, disconnect는 활성 탭이면 홈으로 먼저 전환해 이웃으로 입력이 넘어가지 않게 한 뒤 해당 연결만 기존 경로로 종료. 비활성은 활성 화면 유지. 터미널 프로세스 종료 명령 전송 금지. pending은 일시 메모리만, useSyncExternalStore/구독 정리. 테스트는 순수 분리 또는 mock으로 구현. 비활성 빌드 전용 코드·문구 제거.
- W2 단독 client/src/components/{TitleBar.tsx,TabCloseDialog.tsx,tabClose.css}, client/src/App.tsx 및 client/tests/tab-close-view.test.ts. W1 API 사용. 선택 빌드에서 탭 X·가운데 클릭·기존 데스크톱 Ctrl+W(기존 shortcut 가드 통과 시만)를 requestTabClose로 연결. 닫기 버튼 누를 때 비활성 탭으로 전환 금지. 기존 명시적 연결 해제·창 종료·세션 보안 경계 불변. App의 기존 ConfirmDialog와 병렬로 독립 native dialog 렌더, 기본 취소·Esc, 이름·중계·코드·연결 상태와 탭 유지/종료 결과 명시. 터미널 프로세스 종료로 오인하지 않게 한다. 다른 confirm 출현·대상 교체·언마운트 시 안전 취소. 대화상자 중 배경 단축키 차단·데스크톱 WebView 새로고침 방지. 활성 탭에 기기명 외에 해당 기기의 코드와 상태를 구분 가능하게 표시. 기존 input release·접근성·드래그 유지. 한영·기존 토큰·좁은 화면과 회귀 테스트. W1과 연결은 import.meta.env.VITE_RETE_TABS === "1" 정적 분기로 OFF 빌드 제거.
- 메인이 합성 세션, 명시적 종료·유지·취소·동일 ID 교체 검증. 탭의 별도 보관함, 동시 연결 한도 및 프레임 조절은 후속이다.

## 검토 반영 (우선)
- W1·W2 requestTabClose(target:Session)로 변경한다. 클릭한 객체를 전달하고, Ctrl+W는 현재 활성 객체가 있을 때만 위 함수를 사용한다. 종료·이동 전후 매번 객체 동일성을 재검증한다. grid에서 마지막 데스크톱을 제거할 때도 홈으로 먼저 이동하여 이웃 터미널에 입력이 넘어가지 않게 한다. W1 설정·홈 등 세션이 아닌 경로는 W2가 기존 처리한다.
- W2 모달 안에서 Enter·Esc 반복과 해제 이벤트가 종료 직후 원격 화면으로 흐르지 않게 보호한다. IME 조합 중 선택 금지, 포커스 복원·취소 회귀 확인. 배경 Ctrl+W·탭 이동 차단. 기존 명시적 세션 종료 경로에 새 확인을 강제하지 않는다.
