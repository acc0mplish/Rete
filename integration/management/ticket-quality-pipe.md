# 티켓 품질 파이프 어댑터 (#166)

신뢰된 로컬 모니터가 티켓 품질 스냅샷을 DB CLI에 전달하는 파이프 어댑터입니다.
웹 쓰기 경로는 없으며, 스냅샷 경로는 `RETE_SUPPORT_QUALITY_FILE` 환경변수만 사용합니다.
텔레메트리 원본 값은 로그로 남기지 않습니다.

## 명령

```sh
# 기존 일회성 모드 (변경 없음): stdin으로 JSON 배열 하나(<= 1 MiB)
# 성공 시에만 stdout에 `published`를 출력합니다.
RETE_SUPPORT_QUALITY_FILE=/abs/dir/quality.json \
  node publish-ticket-quality.mjs /abs/dir/tickets.db site-1 actor-1

# 스트림 모드: 액터 1명 + 고정 세션 1개 + 프로세스 1개
# 성공 시 stdout 출력은 없습니다(무음). 실패 시 stderr `failed: <code>`, 종료 코드 1.
RETE_SUPPORT_QUALITY_FILE=/abs/dir/quality.json \
  node publish-ticket-quality.mjs --stream /abs/dir/tickets.db \
  site-1 actor-1 ticket-1 4 session-1
```

스트림 모드 인자 순서: `--stream DB SITE OWNER TICKET VERSION SESSION`.
DB 경로와 스냅샷 경로는 기존 `validatePaths()` 검증(절대경로, 소유자, 권한)을 그대로 거칩니다.

### 스트림 프로토콜

- stdin은 LF로 구분된 UTF-8 JSON 라인입니다. 각 라인은 `[entry]`(관측 1건) 또는 `[]`(철회).
- 라인당 최대 16384바이트(LF 제외). 빈 줄, 잘못된 UTF-8/JSON, 원소 2개 이상, 스코프 불일치,
  `createTicketQualityPublisher().publish()`의 거부는 스트림 실패로 처리됩니다.
- CLI는 라인을 읽기 전에, 그리고 EOF·오류·시그널 정리 시 `publish([])`로 스냅샷을 비웁니다.
- 매 발행마다 기존 `createTicketQualityPublisher()`가 액터(`ownerId`/`site`)와
  현재 티켓 배정(활성, 소유자, 버전, 세션, `allowViewScreen`)을 다시 검증합니다.
- 스트림 모드의 성공은 무음입니다. `published`는 일회성 배치 모드만 출력합니다.
  실패는 stderr에 `failed: <code>`만 쓰고 종료 코드 1로 끝납니다
  (예: `usage`, `invalid-paths`, `store-unavailable`, `publish-failed`, `invalid-input`).

## 어댑터 사용

### 1. `consumeQualityStream` (`server/ticket-quality-stream.mjs`)

```js
import { consumeQualityStream } from './server/ticket-quality-stream.mjs';
import { createTicketQualityPublisher } from './server/ticket-quality.mjs';

const publisher = createTicketQualityPublisher(store, { id, site });
const ok = await consumeQualityStream({ input, publisher, scope });
```

- `input`: `Buffer`를 내보내는 async iterable (예: `process.stdin`, 테스트 스트림).
- `publisher`: 동기 `publish(entries): boolean` (예: `createTicketQualityPublisher(store, { id, site })`).
- `scope`: `{ ticketId, version, ownerId, site, sessionId }`. 모든 항목이 스코프와 정확히 같아야 합니다.
- 반환값: 시작 정리부터 EOF 정리까지 모두 성공하면 `true`, 아니면 `false`.

### 2. `attachQualityChild` (`ticket-quality-child.mjs`)

```js
import { attachQualityChild } from './ticket-quality-child.mjs';

const handle = attachQualityChild({ session, authority, scope, dbPath });
// 세션/권한 이벤트가 발생하면 모니터가 [entry] 또는 []를 자식 stdin으로 보냅니다.
handle.dispose();           // 모니터 해제(필요 시 동기 철회) → 남은 줄 배출 → 자식 stdin EOF
const ok = await handle.done; // 조율된 정상 종료(자식 code 0, signal 없음)이고 쓰기 실패가 없으면 true
```

- `createTicketQualityMonitor`를 `../../../client/src/lib/ticket-quality-monitor.ts`에서 가져와
  자식 프로세스의 stdin 파이프에 연결합니다. 모니터의 `publish(entry)`는 `[entry]` 라인,
  `withdraw()`는 `[]` 라인입니다.
- 자식은 `spawn(process.execPath, [CLI, '--stream', DB, SITE, OWNER, TICKET, VERSION, SESSION], { shell: false, stdio: ['pipe', 'ignore', 'ignore'] })`로
  실행됩니다. CLI 경로는 `ticket-quality-child.mjs` 옆의 `publish-ticket-quality.mjs`이며,
  부모의 `process.env`(따라서 `RETE_SUPPORT_QUALITY_FILE`)를 상속합니다. 자식의 stdout/stderr는 무시합니다.
- `scope`는 호출 시점 값으로 고정되어 이후 호출자 변이에 영향을 받지 않습니다.
  `ticketId`/`ownerId`/`site`/`sessionId`는 비어 있지 않은 문자열, `version`은 0 이상의 안전한 정수,
  `dbPath`는 비어 있지 않은 문자열이어야 합니다(절대경로 등 경로 검증은 CLI의 `validatePaths()`가 수행).
  스코프나 `dbPath`가 유효하지 않거나 `spawn`이 실패하면 `done`은 `false`로 끝납니다.
- **큐와 과부하**: 활성 쓰기 1건 외에 대기 큐는 최대 4라인이며, 대기 바이트 합은
  65536바이트(16384 × 4)를 넘을 수 없습니다. 큐 한도 초과, 라인 직렬화 실패 또는 16384바이트 초과,
  쓰기 오류, 이미 닫힌 stdin에 쓰기 시 fail-closed됩니다. 즉 새 입력을 거부하고 대기 줄을 버린 뒤
  모니터를 해제하고 stdin을 EOF로 닫으며, 이후 `publish`/`withdraw`는 `false`를 반환합니다.
  OS 쓰기 버퍼 압박 자체는 즉시 실패가 아니지만, 그로 인해 큐가 4라인을 넘으면 과부하로 닫힙니다.
- **종료**: `dispose()`는 모니터를 해제하고(동기 `withdraw()`가 있으면 큐가 열린 상태에서 접수),
  새 입력을 닫은 뒤 남은 줄을 순서대로 배출하고 `stdin.end()`로 EOF를 보냅니다.
  5초 타이머나 `SIGTERM` 강제 종료는 없습니다.
- **`done`**: `dispose()`로 조율된 종료가 시작되고 쓰기·큐 실패가 없으며 자식이 `code 0`,
  `signal null`로 닫힐 때만 `true`입니다. 종료 조율 전에 자식이 먼저 닫히면 예기치 않은 스트림
  손실로 `false`이며, 큐 과부하·쓰기 오류·`spawn` 오류·모니터 생성 예외도 `false`로 귀결됩니다.

## 필요한 신뢰 권한

- **단일 작성자**: `RETE_SUPPORT_QUALITY_FILE` 경로에는 한 액터(사이트/액터 쌍)의 프로세스 하나만 써야 합니다.
  배치 `createTicketQualityPublisher`와 증분 `createQualityPublisher`를 같은 경로에 섞어 쓰지 마세요.
- **DB/경로 권한**: CLI는 DB 파일·사이드카·출력 디렉터리·기존 출력 파일의 소유자와 권한,
  심링크 여부, DB/사이드카와의 동일 inode 여부를 검사합니다.
  자식 프로세스는 부모와 같은 OS 사용자 권한으로 실행됩니다.
- **신뢰된 authority**: `attachQualityChild`에 넘기는 `authority`가 게시 권한의 단일 게이트입니다.
  모니터는 `authority.getSnapshot() === true`, 세션 고정(`id`/`state`/`mode`/`sid`/`transportEpoch`/`qualityConnection`),
  데스크톱 활성 비디오 모드일 때만 샘플을 게시하며, 전환·소실·`dispose` 시 철회합니다.
- 스코프 값(`SITE`, `OWNER`, `TICKET`, `VERSION`, `SESSION`)과 `dbPath`는 신뢰된 서버 코드가 공급해야 합니다.

## 한계

- 프로세스 1개가 액터 1명과 고정 세션 1개만 담당합니다. 세션 교체는 새 프로세스로 다시 연결해야 합니다.
- 어댑터는 활성 쓰기 1건 + 대기 4라인까지의 압박만 흡수하며, 초과 시 fail-closed로 스트림을 닫습니다.
- `done`은 조율된 종료와 자식 종료 코드·쓰기 실패 여부만 반영하며, 스냅샷 파일의 최종 내용을 직접 확인하지 않습니다.
- 이 스냅샷 파일은 로컬 파일 기반 전달 수단이며, 실패 시 이전 값이 남지 않도록 `[]`로 정리하는 데 초점을 둡니다.
- 위 사용법은 이 디렉터리의 실제 명령과 어댑터 계약 설명일 뿐이며, 라이브 배포나 프로덕션 배선은 포함하지 않습니다.
