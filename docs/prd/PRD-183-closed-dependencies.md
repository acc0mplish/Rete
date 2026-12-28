# PRD-183 · 원격 종료와 선행 조건 충족을 분리

#52 #54 · GitHub에서 수용 검증을 마친 #61 #62 #97을 종료했지만 하네스는 미완 선행 이슈 때문에 스냅샷을 거부했다. 원격 종료를 작업 재배정 금지로 처리한다. 모든 필수 및 부분 선행이 충족될 때까지 후속 작업의 완료 조건은 해제하지 않는다. 기존 코드와 새 코드가 모두 통과한 뒤 스냅샷만 별도 동기화한다.

- W1 scripts/harness/issues.mjs 단독. collect가 반환하는 카탈로그 전용 CMP·GH 부모와 그 조각에서 githubState CLOSED이지만 hard 또는 partial 미충족 시 closedPending=true, done=false. 연쇄 의존·선언 순서·분할 부모 및 조각 처리. 부모의 외부 hard·partial이 풀리기 전 조각도 후속 조건을 충족하지 않는다. 순환·누락 검사는 유지한다. 선행이 다 끝나면 기존 CLOSED 동작 복구. OPEN 재개·기존 M 문서·soft·기존 문제 검사 유지. 문제 검사를 삭제하지 않는다. status는 종료 대기 항목을 열린 수와 배정 목록에서 빼고 별도 안내, show와 lacks는 미충족을 표시한다.
- W2 scripts/harness/parallel.mjs 단독. pick·start·plan·forecast에서 closedPending 재배정 금지. 실제 후속은 done=false 기준. forecast는 모든 hard·partial이 예측상 완료된 시점에서만 종료 대기 이슈를 추가 작업 없이 전파한다. 분할 조각에서는 부모의 외부 선행도 고려한다. 조각과 부모 간 자기 순환 금지. 선행 누락·순환을 무시하지 않는다. 기존 검증·승인 경로 유지. plan에는 종료 대기 상태를 배정 제안과 구분한다.
- W3 scripts/harness/sync-github.test.mjs 단독. 기존 closed catalog parents 테스트에서 선행 미충족 시 이제 done=false 및 closedPending=true와 재배정 금지·후속 차단, problems 정상임을 검사한다. 고의로 done=true로 변조한 경우 기존 problems 오류도 검증. 역순 연쇄·hard·partial·soft·조각·재개·선행 충족과 잘못된 의존 검사 추가.
- W4 scripts/harness/parallel.test.mjs 단독. 실제 fresh fixture에 열린 선행 → 닫힌 중간과 조각 → 열린 후속 체인을 추가한다. start 재배정 거부·후속 거부, plan 일반과 --all 배정 제외 및 선행 완료 후 후속 해제를 검사한다. 기존 테스트 유지.
- W5 scripts/harness/README.md 단독. 동기화·종료 대기·후속 보호·상태 확인을 한국어로 기록한다. 실제 사용자 승인을 대체하지 않는다.
- 계약 · closedPending은 true일 때만 읽는다. W1은 대기 중인 항목에 pendingDependencies 문자열 배열로 직접 hard·partial ID 전체를 제공한다. 조각은 부모의 외부 hard·partial과 조각 자신의 hard를 합친다. 부모는 조각이 포함된 기존 hard를 그대로 사용한다. W2는 이를 예측에 사용한다. start 거부 시 'GitHub 종료'를 포함한다.
