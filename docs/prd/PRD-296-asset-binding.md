# PRD-296 조직 자산 대조 시 등록 근거와 수집 장애 재확인 (#58 #56 #72)
관리자가 단건·일괄 자산 조회를 실행할 때 기동 이후의 조직 변경이나 설치본 인증서 사용 이력 누락을 정상 결과로 내보내지 않는다. 사업장 수집 장애가 활성화되면 개별 미보고와 구분한다. 관리 API와 기존 콘솔 표시를 사용한다. 사용자 설정·개인 모드·실제 인증서·배포 변경 금지.
- W1 integration/management/registry/binding-integrity.mjs만. export function createOrganizationGuard(db,organizationId) 추가. 반환 함수는 호출마다 현재 singleton 행을 기존 createActiveBindingGuard와 같은 조건으로 검증한다. 누락·다른 조직·SQL 실패는 503 unavailable. 기존 createActiveBindingGuard는 이 검증을 재사용하고 인증서 사용 이력 확인 유지. 기존 기동 검사 의미 보존.
- W2 integration/management/registry/asset-lookup.mjs만. W1과 기존 createActiveBindingGuard를 import해 초기화. 두 조회 모두 기존 권한·파라미터 검사 후, 기록 읽기 전 같은 트랜잭션에서 조직 재검증. planned·null 포함. 기존 범위·결속·이벤트 검증을 통과해 반환할 active와 retired는 사용 이력 필수. retired는 installation.fingerprint 조회해 검사하되 응답에 추가 금지. 예상 불일치로 null이던 항목은 그대로 유지. active의 collectionOutage는 outages.has 또는 현재 site_review_outage.active=1. 해당 사업장 행 누락·잘못된 active는 503. 일괄 중 하나라도 오류이면 부분 응답·조회 감사 추가 없이 503. 기존 감사·첫 보고·응답 스키마 보존.
- W3 integration/management/asset-lookup.test.mjs만. 기존 fixture로 실행 중 조직 변경·삭제, 예정·없는 ID, 활성·퇴역 사용 이력 누락 503 및 복구·감사 불변. 권한·잘못된 쿼리 우선. 정상 결과 지문 미노출.
- W4 integration/management/asset-batch.test.mjs만. 실행 중 조직 변경·사용 이력 누락 혼합 조회 503, 첫 보고 요청 양쪽, 부분 감사 금지, 복구 뒤 정상 순서·기존 이름과 ID 구분. 기존 시험 유지.
- W5 integration/management/asset-outage.test.mjs 신규만. 같은 프로세스에서 사업장 DB 수집 장애 전환·정상 해제·설정 장애 우선·다른 사업장 격리와 행 누락 거부, 감사 불변을 단건·일괄에서 시험.
- W6 integration/management/README.md만. 관련 절에 조직 재확인·사용 이력·수집 장애·오류 시 전 건 재조회, 실제 키 폐기·백업 복원 탐지 보장 없음 기록.
W3·4·5 fixture만 선행. 메인 해시 보존과 assertion RED 후 제품 작업. 실데이터 접근 없이 격리된 OIDC·임시 SQLite에서 장애 변경 및 503·복구 검증. 별도 실기기 세대 교체·세션 회수·통지 미검증.
