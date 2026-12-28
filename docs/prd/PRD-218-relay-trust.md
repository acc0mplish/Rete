# PRD-218 · 사설 중계 주소와 지문 변경 검토

#56 선행 작업. 데스크톱 기존 중계의 고정 또는 기억된 인증서가 있을 때 주소·포트 또는 고정 지문이 바뀌면 저장 전 명시 대조를 요구한다. Tailscale 이름·IPv4·IPv6도 같은 방식으로 처리한다. #79 기기 목록 조회·선택 및 사내 등록은 선행 완료 전 비활성 유지. #80 관리 HTTPS나 VPN 연결을 중계 신뢰로 보지 않는다. 새 서버·개인 모드의 기존 수동 입력과 취소 보존. 조직 등록·네트워크·저장 형식·지문 검증 로직 변경 없음.

- W1 client/src/lib/relay-trust-review.ts 단독. export type RelayReview="address"|"replace"|"unpin"; export function relayReview(original:string,previous:{fingerprint:string;remembered?:string|null}|undefined,server:string,fp:string|null):RelayReview|null. server와 fp는 기존 trim 및 normalizeFingerprint 결과. 신규·기존 신뢰 없음·잘못된 fp(null)·변경 없음은 null. 기존 고정 지문 제거는 unpin, 기존 고정 또는 기억한 값과 다른 새 고정은 replace, 그 외 주소 변경(대소문자·포트 포함)은 address. 같은 주소에서 기억한 값과 동일한 핀 지정은 null. 원문 출력 금지.
- W2 client/src/components/RelayTrustReview.tsx 단독. named RelayTrustReview props {kind:RelayReview;lang:ModuleLang;checked:boolean;disabled:boolean;onChange:(value:boolean)=>void}. 기존 field,field-hint와 label 내 checkbox data-testid relay-trust-confirm, 안내 data-testid relay-trust-reason. moduleText("relayReview."+kind,lang), relayReview.boundary, relayReview.confirm 사용. 추가 요청·저장·폼 제출 없음. 기존 스타일 재사용 및 긴 문구 줄바꿈.
- W3 client/src/components/SettingsView.tsx 단독. ServerForm W1/W2 연결. 유효 주소에서 검토 필요 시에만 지문 아래 W2. canSave 및 save() 전 경로(Enter 포함) 미확인 차단. 주소·지문 입력 변경, 기억 지문·기본값 버튼, 서버 설정 재로딩·삭제 전환 시 확인 초기화. 변경 후 원래 입력으로 돌아와도 과거 확인을 재사용하지 않는다. 삭제 확인 기능 자체, 이름만 변경·신규·잘못된 값·기존 지문 자동 변경 금지. 원문·확인 정보 별도 저장 금지.
- W4 client/src/locales/ko.ts와 en.ts 단독. relayReview.address, replace, unpin, boundary, confirm 5개 키 양 언어. 주소 변경 시 이전 지문 자동 신뢰 금지, 교체·고정 해제 위험 구분, Tailscale과 관리 HTTPS가 중계 인증서 및 조직 등록 신뢰를 보장하지 않음, 별도 경로로 주소·지문과 변경 내용 확인. 실제 검증 완료 단정 금지.
- W5 client/tests/relay-trust-review.test.ts 단독 W1 경계와 우선순위 검증.
- W6 client/tests/relay-trust-review-view.test.ts 단독 Vite SSR W2 양 언어 3종 및 체크·비활성·비제출·원문 노출 없음 검증.
- 메인 실제 SettingsView와 모의 서버 설정 API의 Chrome에서 수동 주소·포트·지문 변경, 재입력, Enter 차단, 확인 후 저장, 취소 검증. 실제 Tailscale 및 조직 인증서 폐기·회전은 미검증.

적대 검토 반영 · W1/W5 고정값이 있으면 항상 고정값이 우선한다. 기억값과 비교하는 경우는 고정값이 없을 때뿐이다. 기존 고정 A·기억 B에서 고정 B로 바꾸면 replace. W4는 moduleStrings와 koModuleStrings에 추가한다.
