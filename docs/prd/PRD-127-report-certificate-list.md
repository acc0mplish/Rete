# PRD-127 조직 기기 목록의 보고 인증서 만료 상태 검색 (#61 #72 #56 #71 #101)
관리자가 현재 등록 결속의 마지막 수락 보고 인증서가 만료됐거나 30일 이내 만료 예정인 기기를 찾고 미수집·시간 이상을 구분한다. 보고 정지·장애도 포함한다. 현재 신뢰·폐기 여부 판단 및 자동 변경은 하지 않는다. 개인·조회자·서비스·기본 응답 유지.
- 관리자 GET /api/management/clients?certificateState=expired|soon|later|unknown|missing. 미보고·근거 없음은 missing. 근거가 있고 asOf < receivedAt은 unknown, expiresAt <= asOf는 expired, 이후 30*86400000ms 이하 soon, 초과 later. UTC 밀리초, 최초 페이지 asOf 고정. 손상된 근거·결속 순번 또는 수신 시각 불일치는 503. 빈 값·중복·기타 값 400 invalid-query, 조회자 403. 지정 시만 page와 각 item에 동일 certificateState, planned=0. 수신 인증서·구체 만료일·순번·식별 정보 추가 노출 금지. 다른 필터와 교집합, 전체 결과 선택 지원.
- W1 integration/management/registry/report-certificate.mjs 단독. createReportCertificates 반환 객체에 matching(candidates,condition,asOf) 추가. candidates는 findPreviewTargets 허용 행, 반환 Map(id,[binding,sequence,expiresAt|null]). 일괄 SQL 한 번, 기존 단건 검증 재사용. 상세·쓰기 호환 유지.
- W2 integration/management/{registry.mjs,registry/page.mjs,server/http.mjs} 단독. W1 연결 및 HTTP·DB 권한·허용 목록·집계·DTO. desktopChange 적용 뒤 출처 집계 전 적용. 커서는 필터 및 정렬된 W1 결과와 결속해 동일 시각 재보고에도 무효화, 시간 경과만으로는 최초 asOf 유지. 기존 기기 표시·다른 필터·미지정 계약 유지.
- W3 integration/management/certificate-state.test.mjs 단독. 실제 SQLite 다섯 조건·30일 및 1ms 경계·기존 DB·이동·권한·손상·필터 교집합·같은 시각 재보고 커서 및 최초 시각 고정·HTTP 검증. desktop-changes.test.mjs 참고.
- W4 client/src/components/management/{contracts.ts,querySelection.ts,ManagementShell.tsx} 및 client/management/inventory.ts 단독. export const CERTIFICATE_STATES=["expired","soon","later","unknown","missing"] as const 및 CertificateState 타입. optional certificateState 필터·page·row, null 필터 생략, URL, 응답 일치·planned 검증·수집 선택 전 페이지 검증 및 권한 상실·오류 시 초기화. policyAvailable로 관리자 범위 통일. desktopChange 처리 참고.
- W5 client/src/components/management/{ManagementHome.tsx,CertificateStateFilter.tsx,certificateStateFilter.css} 단독. 관리자 policyAvailable 에서만 KLIC 320px select data-testid=certificate-state-filter, 기본 빈 값, aria-label="보고 인증서 만료 상태" 및 aria-describedby, 초기화·교집합 및 일치 행 data-testid=device-certificate-state. 최초 목록 시각과 마지막 보고 기준 및 신뢰 상태 아님 안내. export function CertificateStateFilter({value,onChange}) value?:CertificateState|null, onChange:(value:CertificateState|null)=>void. D1 라벨 사용. 좁은 폭에서 선택 문구 잘림 방지.
- W6 client/management/certificateStateFilter.test.ts 단독. 실제 listClients·collectSelection 전송·응답 위조·다중 페이지·교집합·오류·권한 회귀.
- D1 client/src/components/management/filterLabels.ts 단독. CERTIFICATE_STATE_LABELS:Readonly<Record<CertificateState,string>> 다섯 한국어 라벨.
- D2 client/src/components/management/activeFilters.ts 단독. policyAvailable일 때 certificateState 칩과 해제. D1 라벨 사용.
- D3 integration/management/README.md 운영 안내. D4 client/tests/management/certificateStateFilter.test.ts 단독 Vite SSR 검사.
- 메인 합성 OIDC·mTLS Chrome 320px 관리자·조회자·미리보기, 목록과 상세, 전체 선택, 기존 필터·타입·독립 검토 2건.

## 검토 반영
- W2 certificateState 명시 시에만 page.selectionCursor 필수. 기존 서명 커서 형식으로 같은 쿼리의 limit만 100으로 바꾼 binding, 동일 asOf, offset=0 및 동일 snapshot을 사용한다. 정렬 키 순서 보존. 원래 커서 만료·권한 검증 유지. W3 표시 50→수집 100 및 시간 경계·대상 변경 시 검증.
- W4 useFleetSelection.ts 추가 소유. certificateState가 있으면 현재 유효 화면의 selectionCursor에서만 전체 선택 수집 시작. collectSelection의 선택적 네 번째 인자로 원본 page 전달, 최초 수집부터 asOf·total·selectionCursor가 원본과 일치해야 한다. 이후 모든 페이지 동일, 누락·반복·오류 시 중단 및 선택 해제. 필터된 전체 선택은 신규 결과로 교체, 이전 대상과 합치지 않는다. 페이지가 다른 스냅샷으로 바뀌면 이전 선택 해제. 기본 모드는 기존 방식. 다른 응답에 selectionCursor 금지.
- W5 조회 기준은 표시 페이지 시각이며 전체 선택도 해당 시각 기준임을 안내. W6 기준 시각·대상 수·커서 변경과 인증서 필터 미적용 시 호환 검사.
