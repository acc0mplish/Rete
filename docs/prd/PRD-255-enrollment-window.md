# PRD-255 조직 설치 예정 자산의 시험용 등록 요청 제한과 표시 기한 (#57 #58)

개발용 일회 코드 확인 요청의 한도를 기록하지 못했을 때 코드를 소비하지 않는다. 브라우저에서 이미 보인 코드의 표시 시간이 컴퓨터 시계 보정으로 늘어나지 않도록 한다. 기존 서버 10분·1회 사용 계약과 60초 5건 공용 한도 유지. 실제 기기 등록, 인증서 발급, 운영 자격 변경, 원격 권한 부여 및 개인 모드 변경 없음.

- W1 integration/management/server/enrollment-code.mjs 단독. createEnrollmentCodeLimiter의 take에서 현재 시각과 기존 관측 시각은 0 이상 안전 정수. 기존 시도 배열은 1~5개, 오름차순(동일 허용) 0 이상 안전 정수, 저장 관측 시각 이하·직전 60초 안. 저장 형식은 기존 JSON.stringify 배열과 일치. 손상·잘못된 시각·DB 오류는 외부 503 unavailable, 복구 없이 새 한도로 초기화 금지. BEGIN IMMEDIATE·시계 역행 보호·만료 경계 유지. 저장 changes 1 및 최종 재조회에서 두 값 일치 확인 뒤 COMMIT. 세대 변경 404 유지. 실패 시 본문 읽기·실제 소비 없음.
- W2 integration/management/server-enrollment-code.test.mjs 단독. 기존 임시 SQLite 및 라우트로 INSERT/UPDATE 무시, 저장 후 삭제·변경, 잘못된 이전 값, 비정상 시계, 503 및 본문 미열람·소비 0건·이전 상태 보존·정상 재시도 확인. 기존 재기동·역행·60초 및 404 보존.
- W3 client/src/components/management/{EnrollmentCodePanel.tsx,enrollmentDisplayWindow.ts} 단독. 신규 순수 함수 export function displayRemaining(expiresAt:number, initialWall:number, initialMono:number, wall:number, mono:number):number. 초기 남은 시간과 경과 시간을 이용해 실제 만료까지와 단조 시계 기준 남은 시간 중 작은 값을 반환. 초기 잔여 0 이하 또는 600000 초과, 시간 역행(초기 이전), 비정상 값은 0. 단조 시각은 소수 가능. 표시 진입에서 1회 Date.now, performance.now 기준 고정, 이후 폴링마다 기준 재설정 금지. 기존 발급 전 상태·숨김·취소 유지. 경계 도달 시 즉시 hide. 네트워크·저장·로그 추가 금지.
- W4 client/tests/management/enrollmentDisplayWindow.test.ts 단독. W3 공개 함수 정상·비정상·앞뒤 보정·단조 시계·경계·잔여시간 테스트.
- W5 integration/management/README.md 단독. 시험용 한도 기록 불가 시 소비 없이 실패, 429 구분, 표시 마감 시계 보정과 서버 기준 분리. 실제 등록이나 운영 지원으로 표현하지 않는다.
- 메인. 격리된 합성 HTTPS·OIDC 및 임시 DB로 한도 저장 실패, 1회 사용·일치하지 않는 대상·재사용 거부·6번째 제한을 확인한다. 320px에서 표시 종료를 확인한다. 실키·코드 원문 출력 금지.

## 검토 반영
W3 표시 중 타이머는 React의 now 상태 변경과 독립적으로 재예약한다. 벽시계가 같은 값으로 동결되어도 단조 시각 기준으로 반드시 숨긴다. 메인이 실제 합성 콘솔 컴포넌트에서 벽시계 동결 상태로 2회 이상 타이머를 통과한 후 단조 기한 도달을 검증한다. W4 순수 함수에도 동결 사례를 포함한다.
