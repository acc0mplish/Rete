# PRD-51B 기기별 다음 점검과 상세 바로가기 (#61 #62 #72 #65)

조직 관리자가 현재 목록에서 기기별 다음 확인 사항을 읽고 상세의 관련 근거로 이동한다. 기존 조회 결과만 사용한다. 자동 처리·추가 요청·새 권한·기기 설정 변경 없음. 개인 사용 흐름 불변.

- W3 단독 client/src/components/management/device-guidance.ts, client/tests/management/device-guidance.test.ts. export function deviceGuidance(row:DeviceRow, outage:CollectionOutage|null): {area:"report"|"version"|"features"|"policy"; label:string; detail:string}. 우선순위는 정지, 수집 장애·pending, 최초 미보고, 장기 미보고, 지연, 목표 미달, 선택 기능 제한·미확인, 선택한 정책 보고값, 정상 보고. 한국어로 짧은 다음 점검명과 이유. 정책 deny를 위반으로 단정하지 않고 unknown은 미확인으로 표시, 선택된 정책의 모듈명·보고값을 설명한다. export function detailGuidance(device:DeviceRecord): 동일 반환 타입. 상세 자체의 reportControl, collectionOutage, 보고 상태, 목표 버전, 현재 capabilities.reportedStatus, policyEvidence에만 의존. 정상 보고만으로 설치·연결 성공을 단정하지 않는다. 다른 사이트 장애 섞임과 상태 우선순위·빈 근거·과거값 테스트. import 확장자 명시.
- W4 단독 client/src/components/management/{ManagementHome.tsx,DeviceDetail.tsx,DeviceGuidance.tsx,list.css,detail.css}, client/tests/management/device-guidance-view.test.ts. W3 사용. 기존 기기 목록 열 안에 짧은 점검명(data-testid=device-next-step)을 표시한다. 기존 상세 열기·선택·정렬·페이지·포커스 동작은 보존한다. 선택한 정책 모듈과 보고값은 목록에서 확인할 수 있어야 한다. 상세 상단에 자체 데이터 기반 점검명과 이유(data-testid=detail-next-step) 및 해당 섹션 제목으로 이동하는 버튼을 제공한다. ref와 tabIndex=-1로 포커스 이동, URL/hash 변경 및 기기 명령 금지. 해당 섹션 미제공 시 잘못된 버튼 금지. 갱신 중 이전 판단·권한 상실 정보 노출 금지. 미수집 오류를 정상으로 표시하지 않는다. 목록 필터와 상세 근거가 다르면 상세 자체의 최신 정보를 우선. KLIC 계층, 390px, 키보드와 SSR 회귀 검증.
- 메인이 관리 UI 단위 테스트와 실제 로컬 OIDC·mTLS 합성 기기 Chrome으로 검증한다. 운영 장애 통지와 원격 작업은 별도다.

## 검토 반영 (우선)
- W3 상세 기능은 policy-blocked, permission-required, not-included, not-applicable 순으로 구분한다. not-applicable은 장애·결함 취급 금지. 필드 부재는 상태 미보고이며 관측 제한은 미확인으로 명시한다. 동률은 terminal, clipboard.text-image, core.host 순. 상세 정책 필드 누락 시 정책 판단 생략, 모듈 null은 미확인, 현재 effective만 사용. deny, approval_required, 미확인, allow 순으로 안내하고 동률이면 terminal 우선. 정상 보고가 기능·정책 성공을 의미하지 않는다.
- W4 추가 단독 소유 client/src/components/management/PolicyEvidencePanel.tsx. 필요시 제목 ref와 tabIndex=-1 전달. 갱신·권한 회수 시 근거와 이동 버튼 동시 제거, 목록 선택 정책 문구는 다른 우선 점검 항목이 있어도 별도 표시한다.
