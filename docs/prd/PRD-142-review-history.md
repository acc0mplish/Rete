# PRD-142 사업장 진단 단계 이력과 확인·인수 시각 대조 (#72 #64 #61 #101)
관리자 전체 진단에서 현재 진단 근거에 해당하는 마지막 공유 관측 회차만 읽어 단계별 기록과 확인·인수 시각을 함께 본다. 관측 중단 뒤에도 이력임을 명시한다. 실제 장애 시작, 전송 성공, SLA 판정 아님. 개인 경로·기존 확인/인수 동작·revision·알림 설정 불변.
- GET/POST /site-reviews/:id 단일 X-Rete-Review-History: 1 요청 시에만 응답에 history 추가. 구 서버 필드 부재 허용. 기록 없으면 null, 있으면 {observedAt:string,reviewAt:string|null,priorityAt:string|null}. UTC 밀리초 24자. 마지막은 현 site+basis의 observing 삽입 순서 기준(시계 역행 허용). 확인 뒤 관측 행 제거되어도 감사 이력 보존. 다른 근거·사용자 해시·회차키 노출 금지. 시계 역행으로 확인 시각이 앞서도 임의 시간차 계산 금지.
- W1 integration/management/registry/reviews.mjs, registry/queue-escalation.mjs 단독. reviews.read(scope,siteId,includeHistory), write(scope,siteId,body,includeHistory) true 시만 기존 진단 권한 및 escalation.authorize(scope) 재확인, 동일 트랜잭션에서 최신 회차 전체 감사 검증·투영. 조회로 관측 생성·갱신 금지. 누락·중복·형식·단계 순서·15~18분 미만 및 60~63분 미만 위반 등 손상 발견 시 503, POST 롤백. 범위 인덱스 추가. 미요청 기존 경로 그대로.
- W2 integration/management/registry.mjs 및 server.mjs, server.test.mjs 단독. registry.siteReview(member,siteId,includeHistory), reviewSite(member,siteId,body,includeHistory) 전달. 헤더 중복·오류 400 invalid-query, 미지정 인자 수와 응답 보존. HTTPS GET/POST 권한·호환 회귀.
- W3 client/src/components/management/contracts.ts 및 client/management/inventory.ts, 새 client/management/reviewHistory.ts 단독. SiteReview.history? 위 구조. 기존 requestSiteReview GET/POST 헤더 추가. history 누락·null 허용, 존재하면 정확한 키와 시간·순서·경계 검증. 취소·접근 오류 보존.
- W4 client/src/components/management/SiteReviewPanel.tsx 단독. history 누락시 기존 UI. null은 공유 관측 기록 없음. 객체는 className rm-review-history data-testid review-history 영역에 최근 공유 관측 이력임을 명시하고 D1 reviewStageLabel 사용, 기존 ReviewTime 재사용. 실제 기록만 순서대로, 확인·인수는 기존 표시 유지. D3 CSS import.
- W5 integration/management/review-history.test.mjs SQLite 실제 회차·역행·근거·권한 변경·감사 손상·쓰기 롤백·무기록 회귀. W6 client/management/reviewHistory.test.ts 실제 어댑터 GET/POST·거부·경계·구 서버 회귀.
- D1 client/src/components/management/reviewStageLabel.ts export function reviewStageLabel(key:"observedAt"|"reviewAt"|"priorityAt"):string 각각 "관측 시작", "점검 권장", "우선 점검". D2 integration/management/README.md 운영 안내. D3 client/src/components/management/reviewHistory.css KLIC. D4 client/tests/management/reviewStageLabel.test.ts.
- 메인 320px 합성 OIDC 2인 단계·확인·인수·근거 변경·기존 흐름 검증.

## 검토 반영
- W1·W5 감사 삽입 rowid가 가장 큰 site+basis 행의 회차를 선택해 observing부터 검증한다. 같은 site+basis 현재 관측 행이 있으면 회차와 단계·기록 대조 필수. 503 보장은 검출 가능한 손상으로 한정한다. 현재 관측 제거 후 마지막 단계 또는 회차 전체 삭제는 감사만으로 식별 불가. 과거 감사 무결성을 보증하지 않는다.
- W6 client/management/inventory.test.ts 기존 GET/POST 정확한 헤더 검사에도 새 헤더 반영.
