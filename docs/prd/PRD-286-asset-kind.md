# PRD-286 설치 예정 기기 등록 예외 갱신 대조 (#57 #58)
설치 예정 자산의 등록 예외를 수동 갱신하면 직전 조회와 달라진 내용을 보여준다. 서버 계약과 기존 개인 모드 유지. 비교는 기록 전체나 실제 재시도 결과가 아니다.
- W1 client/src/components/management/assetException.ts만. export function exceptionDelta(previous:EnrollmentException|undefined,current:EnrollmentException) 반환 null 또는 {kind:"set"|"cleared"|"changed"|"same",ownerChanged:boolean,reasonChanged:boolean,retryChanged:boolean,timeChanged:boolean}. 두 응답 validEnrollmentException(...,id,null) 검증, 동일 id/siteId/scopeRevision 필수. 비어있는 이전 값 및 불일치 null. ownerId null 전환은 set·cleared. 나머지는 표시 필드 4개로만 변경 판단. revision만 바뀌면 same. 값 원문 반환 금지.
- W2 같은 폴더 AssetException.tsx만. AssetExceptionDetails에 optional previous?: EnrollmentException 추가. 동일 패널에서 직전 성공 직후 성공 시만 비교. 갱신 대기·실패·닫기·키 변경 때 숨기고 연속성 끊기면 다음 성공에도 비교 없음. 조직·주체·scope·사이트·id 격리. 직전 결과를 중첩 보존하지 않는다. W1 사용. data-testid=asset-exception-delta className=rm-asset-exception-delta role=status. '직전 조회 대비'와 '등록 예외 설정됨'·'등록 예외 해제됨'·'표시 항목 변경 없음' 또는 changed는 변경된 항목만 표시. 담당자는 이전 ID 없이 '담당자 변경', 사유·재시도는 기존 한글 레이블 '이전 → 현재', 시각은 '변경 시각 갱신'. revision 비노출. 실제 재시도 여부나 중간 변경은 확인할 수 없음 명시. 자동 요청 없음.
- W3 client/tests/management/assetExceptionView.test.ts만. 실제 상세 SSR에서 처음 조회 비교 없음, 설정·해제·동일·변경 전후 라벨·이전 담당자 및 revision 비노출, 다른 범위 비교 없음 검증. 원본 assertion 필요.
- W4 client/src/components/management/enrollmentException.css만. .rm-asset-exception-delta 아래 KLIC 토큰, 320px 줄바꿈 및 간격.
- W5 client/tests/management/assetExceptionDelta.test.ts 신규만. W1 기본·전환·필드 단독·범위·잘못된 값·입력 불변성 검증.
- W6 integration/management/README.md만. 수동 갱신 비교와 초기화, 실제 등록·재시도·전체 감사와 차이 기록.
단계 A W3 단독. 메인 원본 해시 및 실패 확인 후 나머지 병렬 배정. 메인 320px 합성 OIDC 수동 갱신·필터 변경·오류 복구 검증. 독립 검토 후 통합.
검토 반영. W1은 기존 DEVICE_ID 형식과 문자열 타입을 별도로 검사한다. W5는 양쪽 ID가 동일하게 잘못된 경우도 추가한다.
