# PRD-80 설치본 상세의 기능 보고 변경 (#59 #60 #62 #101)
운영자가 최근 보고에서 터미널·클립보드·호스트 상태가 언제 어떻게 바뀌었는지, 최신 보고에서 사라진 근거가 무엇인지 구분한다. 개인 모드·기기 보고 입력·원격 실행·정책 변경·서비스 API에는 영향 없음.
- W1 integration/management/{registry.mjs,registry/reports.mjs,README.md}만. report_history에 nullable TEXT feature_modules 컬럼을 기존 DB에도 멱등 추가. 정상 보고 입력의 검증된 features.modules만 기존 insert와 같은 행에 JSON 저장, 없으면 SQL NULL. 소급 채우기 금지. 결속·세대·이동·삭제 및 20건 제거·원자성 그대로. 기존 recentReports의 키는 변경 금지. 동일 행 조회에서 추출, 관리자 기기 상세 device에만 featureHistory: Array<{sequence:number,modules:Partial<Record<FeatureId,ReportedFeatureStatus>>}> 옵션. modules 근거 있는 행만 최신 순, 하나도 없으면 속성 자체 생략. 현재 허용 3개 기능과 보고 가능한 상태만, not-applicable은 core.host만. 일반 멤버·목록·서비스에는 미노출.
- W2 integration/management/{reports.test.mjs,feature-history.test.mjs,report-atomicity.test.mjs,server.test.mjs}만. 실 SQLite 저장·20건 경계·재시작·이전 DB 마이그레이션·재전송/오류 롤백·미보고·교체·권한 격리와 recentReports 호환 검사. 기존 기대값 약화 금지.
- W3 client/src/components/management/contracts.ts 및 client/management/{inventory.ts,featureHistory.ts,featureHistory.test.ts}만. export interface FeatureHistoryEntry {readonly sequence:number; readonly modules:Readonly<Partial<Record<FeatureId,ReportedFeatureStatus>>>}; DeviceRecord.featureHistory?:readonly FeatureHistoryEntry[]. getDevice에서 존재 시 정확한 키·허용 상태 및 기능·비어 있지 않은 1~20개·안전한 양의 순번 내림차순·recentReports(최대 20건 내림차순)의 부분집합 검증. 잘못된 값은 unavailable, 이전 응답 유지. 테스트 포함.
- W4 client/src/components/management/{DeviceDetail.tsx,FeatureHistory.tsx,detail.css} 및 client/tests/management/featureHistory.test.ts만. 상세의 기존 최근 보고 목록과 분리한 KLIC 섹션 data-testid=feature-history. featureHistory 있을 때만. 기능별 최신 수락 보고의 값 또는 미확인 및 가장 최근에 관측된 변경(이전 → 이후 상태, 새 순번·수신시각) 표시. 인접한 수락 보고끼리만 비교, 양쪽에 해당 기능 근거와 정상 시간 순서 필요, 순번은 비연속 가능. 누락 건너뛰지 말 것. 비교 가능한 쌍이 없거나 일부만 있으면 명시. 변경 없음은 비교 범위 내로 한정. 실제 권한 변경·시점·원인 단정 금지. SSR 검사. 기존 최근 목록·OS 버전 비교 보존.
- 메인이 기존 OIDC·합성 mTLS 390px Chrome·관리 단위·타입·독립 검토 2명으로 검증.

## 검토 반영
- W4 바로 직전 보고에 해당 기능 값이 있고 최신에만 없으면 ‘미확인 · 최신 보고에서 누락’으로 구분하고 직전 상태·순번 표시. 직전 근거도 없으면 미확인. 부분·전체 누락과 계속 미보고 SSR 검증.
- W1 기존 관리자 상세에만 추가하며 일반 멤버의 기존 현재 기능 정보는 보존. 입력과 저장된 모듈 키에 없는 필드·원문 노출 금지.
