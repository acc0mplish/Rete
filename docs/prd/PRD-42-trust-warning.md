# PRD-42 조직 관리자 키 폐기 경고 (#56 #73)

웹 서버가 이미 반환하는 rete-admin-revocation-reason 헤더를 조직 신뢰 영역에서만 설명한다. 중계 핀과 별개다. 개인 데스크톱, 등록 허용, 인증, 서버 저장, 실제 키 변경 없음.

- W3 단독 client/src/lib/management-trust.ts 및 client/tests/management-trust.test.ts. 기존 parseManagementTrust JSON 스키마 엄격성 및 fetchManagementTrust 반환 계약 유지. export type RevocationReason = "admin_key_revoked" | "admin_revocation_list_stale" | "admin_revocation_list_invalid". export async function fetchManagementTrustReport(signal, request = fetch) returns Promise<{trust: ManagementTrust; reason: RevocationReason | null} | null>. 기존 fetchManagementTrust는 공통 구현으로 단일 요청. 200 유효 JSON이며 certificate.status가 invalid일 때만 세 헤더 값 중 하나를 표시. 누락·미지·복수·모순은 null로 일반 안내. 401/403/404 및 기존 오류·중단 정책 보존. 헤더 원문 기록·출력 금지. 모든 분기 테스트.
- W4 단독 client/src/components/SettingsView.tsx 및 client/src/locales/en.ts, ko.ts. ManagementTrustStatus에서 W3 report로 단일 조회, 기존 갱신·취소·에러 및 권한 상실 시 이전 경고 제거. 조직 인증서 행에서만 reason 있을 때 moduleText로 한영 경고 role=alert. 관리자 키 폐기와 폐기 목록의 갱신 필요·검증 실패 구분, 조직 관리자에게 독립 경로로 확인 요청. 중계 핀 변경 또는 등록 허용 유도 금지. 원문 미노출. 기존 설정 토큰·좁은 화면 준수.
- 메인 검수는 타입·단위·독립 검토 2건. 실제 키 교체와 복구는 별도다.

## 검토 반영
W4 경고를 별도 영속 상태에 보관하지 않는다. 메인이 실제 ManagementTrustStatus 함수로 합성 응답 Chrome 검증을 수행한다. 갱신 중, 정상, 401/403/404, 실패에서 이전 경고를 제거하고 취소된 응답은 무시한다.
