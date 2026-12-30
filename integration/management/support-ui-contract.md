# UI-23 지원 UI 계약 — 소스 오브 트루스

근거: `integration/management/support-{assignment,channel,host-bridge,quality,termination}.md`, `server/support-preview.mjs`, `client/management/supportApi.ts`, `client/src/lib/portalHandoff.ts`. 아래에 명시되지 않은 API·라우트·상태는 미제공으로 간주하며, 통과 여부는 주장하지 않는다.

| 단계 | 소유 경계 | 실제 연산(구분) | 누락된 프로덕션 의존성 | fail-closed UI | 필수 테스트 |
| --- | --- | --- | --- | --- | --- |
| 접수 | 고객 포털 진입·핸드오프 | 클라이언트 유틸 `portalLink`·`readPortalHandoff`·`consumePortalHandoff`: support/customer 이동과 `topic`·`lang`만 전달. 접수 생성 연산 없음. | 접수·티켓 생성/조회 API, 인증, 멱등성 키. | 핸드오프 파싱 실패(`null`)를 정상 접수로 해석하지 않음. 서버 확인 전 접수 완료 표시 금지. | 잘못된/중복 핸드오프, 고객 2명 동시 접수 격리. |
| 고객 조회 | 관리 콘솔 고객 조회(계약 미제공) | 없음. 제공 소스에 고객 조회 연산이 없다. | 고객 조회 API, 조직·사이트 범위 권한, 감사. | 권한/조회 오류를 빈 결과로 표시하지 않음. 고객 확정 전 배정 비활성. | 고객 2명·상담원 2명의 조직/사이트 교차 조회 차단. |
| 배정 | `createSupportAssignment`(#93 큐 + #82 증명) | 합성 전용: `mutate`(open·claim·양측 ack), `listReviewed`, `mutateReviewed`; 신뢰 `verifyContext`·`resolveTarget`. | 운영 라우트, 신뢰 신원·범위 해석기, 운영 저장소. | 신원·현재 revision·바인딩 확인 전 claim/ack 금지. 미확정·충돌 시 기존 상태 유지. | 고객 2명·상담원 2명 격리, 중복 claim/ack, stale revision, 쓰기 경합, 사이트 이동. |
| 코드 교환 | 지원 세션 코드 교환 경계(제공 소스에 계약 없음) | 없음. `approvalId`는 채널 승인 소비용이며 코드 교환 연산이 아니다. | 코드 발급·검증·1회 소비·만료·세션 바인딩 계약. | 검증 전 세션·동의·제어 표시 금지. 로컬 대체 성공 금지. | 동일 코드 중복 사용, 만료, 취소·회수 후 거부, 고객/상담원 교차 사용 거부. |
| 동의 | 배정 어셈블리 동의(#82 proof) | 합성 전용: 현재 운영자 요청·독립 사용자 결정·proof 1회 소비·`readSessionQuality`(양측 ack 후, 4필드). | 사용자 신원/동의 채널, 운영 동의 API, 소비 감사. | 설치·큐 receipt·구성원·신원·파라미터 재검증 실패 시 미소비. proof를 실제 기기 실행 권한으로 표시 금지. 품질 소스 이상/시간창 밖은 `503 quality-unavailable`/`409 quality-outside-window`로 표시. | 호스트/사용자 분리, 중복 요청·소비, 만료·철회 후 거부, 재시작 후 1회성, 응답 중 철회 폐기. |
| 취소 | 접수/배정 취소 경계(연산 미제공). 철회·오프보딩과 동일시하지 않음. | 없음. `mutate`의 revoke/offboard는 별도 수명주기 연산이다. | 취소 API, 상태 전이, 멱등성, 통지. | 확정 응답 전 "취소됨" 표시 금지. 미확정 취소 중 새 배정·동의 차단. | 중복 취소 1회 전이, 고객 2명·상담원 2명 격리, 취소 후 후속 배정·동의 거부. |
| 중지 | #82 종료(합성) + 프리뷰 중지(HTTP) | 합성: `createSyntheticSupport`, `requestStop`, `receiveStop`, `markUnreached`, 채널 `openChannel`·`queueFrame`·`receiveFrame`. 프리뷰 HTTP: `POST /api/management/support-list`·`support-stop`. | 운영 세션 저장소·전송·중지 API, 호스트 에이전트. 로컬 채널 운영 라우트 없음. | fence 선커밋. 미확인은 `pending`/`unreached`, `terminated`는 정확한 receipt 검증 후. 프리뷰는 scope/session revision 일치 필수. | 고객 2명·상담원 2명 격리, 중복 stop/receiveStop, 오프라인·타임아웃, 재시작·세대 변경 후 receipt 무효, 철회 후 동의 차단. |
| 호스트 확인 | 배정 `receiveStop`·`confirmStop`, 독립 호스트 정산, 운영자 receipt 검증 | 합성 전용: 원 호스트가 claim ID로 `receiveStop` 후 exact reply와 현재 revoked queue revision으로 `confirmStop`; 독립 호스트 `settleHostStop`; 운영자는 정확한 발급 receipt로 종료 확인. exact reply 재시도 가능. | 운영 호스트 에이전트/IPC, 영속 정리 증거, 신원·라우팅. | stop ID/receipt/세대/바인딩 불일치·timeout·disconnect는 미확인. PID·경과시간 추정 금지. 확인 전 claim 해제·종료 표시 금지. | 잘못된 stop ID/receipt, exact receipt 재시도, ACK 누락·crash·쓰기 실패 시 fence 유지, 원 호스트만 확인. |

## 공통 불변식

- 프로덕션 UI는 합성 저장소로 폴백하지 않는다. 합성 전용 단계는 합성임을 표시하고, 미제공 단계는 비활성·미확정으로 둔다.
- 성공 표시는 권위 응답의 범위·revision·session 일치 시에만 한다. 취소/중지/정리는 미확정 상태를 성공으로 승격하지 않는다.
- 로컬 채널은 고정 바이트와 고정 샘플만 다룬다. 사용자 입력·실제 기기 동작·실행 권한을 UI에서 암시하지 않는다.
- 레거시 #93 claim과 레거시 #82 stop receipt는 새 신뢰 근거 없이 승인·종료 표시에 사용하지 않는다.

## 필수 테스트 매트릭스(통과 주장 아님)

- **두 고객·두 상담원**: 조직·사이트·claim·동의·채널·종료 격리, 타 고객 조회와 교차 소비·확인 거부, 오프보딩 후 접근 제거.
- **중복**: 접수·배정·동의 요청/소비·stop·receiveStop·확인·receipt 재시도에서 부작용 1회와 원 증거 보존. 쓰기 없는 거부 replay는 timeline 이벤트 미추가.
- **만료**: 채널 프레임 1000ms, 품질 15초, stale revision, 세대 변경·사이트 이동·등록 교체, 만료된 동의·코드·grant.
- **철회**: revoke/offboard 즉시 동의 경로 차단, 진행 중 품질 응답 폐기, stop fence 후 proof 무효, 정리 미완료 상태 유지.
- **신원·복구**: 호스트/사용자 주체 분리, 재시작 후 stop·fence·receipt 유지, 기존 합성 스위트(`support-*.test.mjs`, `client/tests/management/support-termination.test.ts`)의 관련 시나리오. 접수·조회·코드 교환·취소는 전용 프로덕션 스위트가 제공 소스에 없으므로 계약 확정 후 추가한다.
