# PRD-48A 기기별 연결 품질 출처 (#127 #73)

저장 기기 버튼과 직접 코드 입력이 같은 기기를 열어도 품질이 달랐다. 선택 빌드에서 데스크톱 연결 시에만 기존 저장값을 안전하게 재사용한다. VITE_RETE_PROFILES=1 전용이며 일반 빌드는 기존 동작 유지. 새 저장소·수집·권한·접속 경로 없음. 선택 중계와 코드가 모두 일치해야 한다. 입력·모니터는 기존 session.ts의 저장 및 적합성 검사 유지. 조직 관리 서버의 보고값은 정책이 아니다. 실제 강제 정책 공급원은 미연결이다.

- W1 단독 client/src/lib/connection-profile.ts 및 client/tests/connection-profile.test.ts. export function resolveQuality(input: {fallback:QualitySettings; decoders:readonly Codec[]; saved?:QualitySettings|null; policy?:QualitySettings|null; useSaved:boolean}) returns {source:"policy"|"device"|"global"; quality:QualitySettings; stale:boolean} | null. 유효한 정책이 있으면 우선, 잘못된 정책은 null로 중단. 저장 설정을 사용하고 유효하면 저장값, 아니면 전역. 사용하려던 저장값이 유효하지 않을 때만 stale true. 정상 UI fps 15/24/30/60/90/120, bitrateKbps 정수 500~100000, maxShort 0/720/1080/1440/2160, adaptive boolean, codec은 현재 decoders에 있는 지원 코덱. 반환 시 다섯 필드만 새 객체로 구성. 잘못된 전역값도 사용 금지. 순수 함수, 직접 Node 테스트로 우선순위·재연결·오염·무효값 검증.
- W2 단독 client/src/components/{ConnectCard.tsx,DeviceList.tsx,ConnectionProfile.tsx}와 client/tests/connection-profile-view.test.ts. W1을 두 연결 경로에 사용. 기존 M0-25 플랫폼별 UI 등록(web console.web / desktop core.ui-shell)과 VITE_RETE_PROFILES === "1"에서만. 일반 빌드에서 전용 UI와 resolver 제거. 직접 코드 입력은 동일 중계·코드의 유효한 저장 품질을 기본 선택. 현재 품질 출처, 실제 fps/해상도/비트레이트/코덱 표시 및 전역 프리셋 사용·저장값 복귀 전환. 저장 품질 적용 중에 전역 프리셋을 활성값처럼 표시 금지. 저장 설정 무효 시 전역 폴백 이유 표시. 기기 전환·모드 변경 시 선택 누출 방지. 기존 DeviceList는 일반 desktop에만 유효성·폴백 적용, 터미널·보기 전용·다른 모드·기존 팔레트·페어링·개인 흐름 유지. 기존 토큰·한영·390px. 명시적 접속 시만 사용. 기존 세션 저장 동작 보존. SSR 등 회귀 테스트.
- 메인이 직접 코드 및 목록의 합성 호출 인자, 플래그 빌드와 단위 테스트를 검증한다. 새 모니터 감지, 조직 정책 배포와 정식 등록은 별도다.

## 검토 반영
W1·W2 resolveQuality가 null이면 두 경로 모두 새 연결 차단 및 사유 표시. 원본 저장값·전역값 강제 재사용 금지. 현재 디코더 목록만으로 원격의 수동 av1High 지원을 보장할 수 없으므로 초기 선택에서 제외. W2 전역 프리셋으로 연결 성공 시 기존 동작상 저장 품질이 바뀔 수 있고 저장값 복귀는 연결 전까지임을 안내. 다음 연결에서 최신 저장값을 쓰는 테스트 추가. OFF 빌드에서는 연결 경로와 저장 방식 모두 보존.
