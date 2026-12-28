# PRD-123 연결 전 보유 탭 수 확인 (#135 #73)
사용자가 연결 폼에서 이미 보유한 탭 수와 숨김 수를 확인하고 상한에서 필요한 동작을 알 수 있게 한다. 선택 빌드 ui.tabs가 켜진 경우만 사용한다. 접속·입력·복원·세션 폐기 로직은 유지한다.
- W1 client/src/lib/tab-limit.ts 단독. 기존 상한 상수 export. export function tabCapacityText(count:number,hidden:number,lang:"ko"|"en"):string. 한영, 숫자 count/8 표시, 숨김 개수(0 포함) 명시, 8개 이상일 때 새 연결하려면 필요 없는 탭을 종료해야 하며 숨기면 자리가 나지 않음 안내. 기존 중복 대상 전환·교체 가능성을 부정하지 않는다.
- W2 client/src/components/{ConnectCard.tsx,TabCapacity.tsx,tabCapacity.css} 단독. 연결 폼 제목 아래 독립 컴포넌트, data-testid=tab-capacity. VITE_RETE_TABS 정적 분기 및 tabsEnabled() 둘 다 필요. useStore로 sessions.length, parkedTabs.length 구독, 0개면 숨김. W1 문자열 사용, 언어 변경 반영, role=status. KLIC 기존 스타일 320px, CSS inline으로 OFF 번들 제외. 새 버튼·포커스 변경 금지.
- W3 client/tests/tab-capacity.test.ts 단독. 기존 Vite 테스트 방식으로 0/1/8, 숨김 포함, 한영, 활성·비활성 검사. 외부 네트워크 금지.
- 메인 탭 합성 Chrome 320px·ON/OFF 빌드·독립 검토 두 건.

## 검토 반영
- W1 export function isTabLimitProblem(error:unknown):boolean 추가. tabLimitProblem()에서 생성한 객체만 WeakSet 등으로 식별. 일반 failed 오류와 문구 비교 금지.
- W2 연결 폼에서 8→7처럼 상한 미만이 되면 기존 상한 오류만 표시에서 제외하고 일반 오류는 유지한다. store와 연결 동작 변경 금지. W3 오류 식별과 8→7 회귀 확인. 메인 Chrome으로 연결 거부 후 실제 탭 제거·일반 오류 유지 검증.
