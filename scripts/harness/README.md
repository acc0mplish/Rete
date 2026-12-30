# Rete 병렬 작업

메인이 이슈를 배정하고 검토 근거를 확인한 뒤 통합한다. 작업자 한 명에 이슈 하나와 독립된 Git worktree 하나를 배정한다. 아래 명령은 저장소 루트에서 실행한다.

## 1. 이슈 확인

```sh
node scripts/harness/sync-github.mjs
git diff -- scripts/harness/issues.json
node scripts/harness/issues.mjs status
node scripts/harness/issues.mjs show CMP-01
node scripts/harness/issues.mjs show GH-99
```

- 동기화 명령은 GitHub CLI로 `acc0mplish/Rete`를 조회한다. 원격 이슈를 변경하지 않는다. 네트워크 없이도 마지막으로 저장한 `githubStates`로 계획을 세울 수 있다.
- GitHub 번호가 연결된 이슈는 저장된 OPEN/CLOSED 상태를 우선한다. 카탈로그 전용 CMP·GH 이슈와 작업 조각은 GitHub에서 종료되면 재배정 대상에서 빠진다. 필수(`hard`) 또는 부분(`partial`) 선행이 남으면 종료 대기(`closedPending=true`, `done=false`)로 표시되고, 모든 해당 선행이 충족될 때까지 후속 이슈가 이 항목을 완료로 계산할 수 없다. `soft` 선행은 종료 대기를 일으키지 않는다.
- 종료 대기 항목의 `pendingDependencies`에는 미충족 여부와 관계없이 직접 적용되는 필수·부분 선행 ID가 들어간다. 부모는 작업 조각을 포함한 기존 `hard`를 유지한다. 조각은 부모의 외부 `hard`·`partial`과 자신의 `hard`를 따른다.
- `status`는 종료 대기를 열린 이슈 수와 배정 목록에서 빼고 따로 표시한다. `show <이슈 ID>`에서 종료 대기 항목의 미충족 선행을 확인한다. GitHub 종료와 별도로 제품 수용 기준은 실제 결과로 확인한다.
- 새 비교 항목은 `issues.json`의 `issues`에 CMP 번호와 실제 `github` 번호, 제목, 크기, 선행 조건, 쓰기 범위를 등록한다. 문서 절이 없는 일반 이슈는 `GH-번호`를 쓴다. Epic은 `outside`에 넣어 중복 배정을 막는다. GitHub 제목과 작업 범위는 자동으로 추정하지 않는다.
- `issues.mjs`는 현재 파일을 읽는다. `parallel.mjs`는 `lanes/integration`이 있으면 그 커밋, 없으면 HEAD를 읽는다. 동기화한 목록을 검토하고 계획 기준 커밋에 반영한 뒤 배정한다. 기존 작업 도중에는 상태를 새로 받았다는 이유로 작업 폴더를 삭제하지 않는다.

### 열린 이슈 누락 확인

`acc0mplish/Rete`의 열린 이슈 스냅샷이 필요하면 운영자가 따로 저장한다.

```sh
gh issue list --repo acc0mplish/Rete --state open --limit 1000 --json number,title,url,updatedAt,labels > snapshot.json
node scripts/harness/catalog-audit.mjs snapshot.json
```

감사 명령은 현재 작업 디렉터리의 카탈로그와 저장된 JSON을 읽는다. 네트워크 연결 없이 실행할 수 있으며 파일을 변경하지 않는다. 결과는 이슈 번호를 오름차순으로 담은 JSON이다.

- `missing`은 스냅샷에서 열려 있고 로컬 매핑이 없는 번호다.
- `stale`은 로컬 `githubStates`에서 OPEN이지만 스냅샷에 없는 번호다.
- `untracked`는 스냅샷에서 열려 있고 로컬 매핑이 있지만 로컬 상태가 OPEN이 아닌 번호다.

먼저 감사 결과를 검토해 빠진 매핑을 등록한다. 이어서 `sync-github.mjs`로 상태를 갱신하고, 변경 내역을 검토한 뒤 최신 스냅샷으로 다시 감사한다. 차이가 있어도 이슈를 자동 삭제하거나 종료하지 않는다.

종료 코드 `0`은 일치, `1`은 차이, `2`는 인자·스냅샷·카탈로그 오류다. 빈 배열과 1000건 이상인 배열은 거부한다. 번호는 중복 없는 양의 안전 정수여야 하며 제목은 비어 있지 않은 문자열이어야 한다.

## 2. 구현 작업 배정

```sh
node scripts/harness/parallel.mjs plan --max 8
node scripts/harness/parallel.mjs start GH-99
node scripts/harness/parallel.mjs scope GH-99
```

`--max`는 동시 배정 후보의 상한이다. 의존성과 쓰기 범위가 겹치면 후보가 줄어든다. 위 예시는 포트 변경을 승인받은 경우에만 착수한다.

추정 경로가 겹치지만 실제로 수정할 파일이 다르면 `start GH-99 --explicit-scope`로 이슈 고유 범위부터 확보한다. 시작 안내에서 쓰기 범위를 확인하고, 추가 파일마다 편집 전에 `widen GH-99 <파일 경로>`를 실행한다. 기존 공유 파일 규칙과 충돌·동결 검사는 그대로 적용된다.

`plan`은 종료 대기를 배정 후보와 구분한다. `plan --all`은 모든 필수·부분 선행이 예측상 충족되는 시점에 종료 대기 항목을 추가 작업 없이 완료로 계산한다. 실제 배정은 현재 선행 상태를 기준으로 하며, 종료 대기 항목에 `start`를 요청하면 `GitHub 종료`가 포함된 거부 메시지가 나온다. 상태 동기화와 예상 일정은 실제 사용자 승인을 대체하지 않는다.

Sol과 Astra에는 `start`가 출력한 절대 경로를 작업 디렉터리로 전달한다. deep은 해당 디렉터리와 작업 지시문을 받아 파일을 편집한다. 셸을 쓰지 못하는 작업자는 메인이 대신 범위와 테스트를 확인한다. 작업자별 결과와 검토 보고서는 작업 트리 밖에 보관한다.

Claude 편집 훅은 보조 수단이다. 모든 작업자에 대해 메인이 `scope`로 커밋, 인덱스, 미추적 파일을 포함한 작업 폴더를 확인한다. 범위를 바꿔야 할 때는 다른 작업자와 충돌 여부를 확인한 뒤 `widen`을 쓴다. 이 검사는 Git에 나타난 변경을 판단하며 OS 수준에서 파일 접근을 막지는 않는다.

`node scripts/harness/parallel.mjs widen GH-99 'scripts/harness/issues.json#M2-11b'`
can reserve one absent part section. The lane must already explicitly own
`scripts/harness/issues.json#M2-11`, and the current integration catalog must list
the exact parent as OPEN, incomplete, and unblocked. Aggregate parents in
`outside` qualify. The existing overlap check applies to the new section, and
`scope` checks catalog edits against the resulting lane scope. The reservation
grants section ownership only. Starting and merging still use their existing checks.

### PRD-365 로컬 병렬 작업

[PRD-365](../../docs/prd/PRD-365-operations.md)는 아래 6건에 한해 M2-11 선행을 `hard`에서 `partial`로 조정하는 운영 기준이다. 선행 미충족 시 기본 비활성 또는 기존 정책 경계 안에서 독립 로컬 개발과 격리 검증만 허용한다.

- #131 로컬 커서 표시 실험, #134 수신 프레임의 로컬 뷰포트 표시·이동, #137 로컬 전원 상태 표시.
- #139 로컬 이력 검색·삭제, #145 로컬 레이아웃 보존·복원 미리보기, #146 비밀값을 제외한 로컬 편집.

`plan --max 10`은 배정 후보 상한이다. 실제 착수는 현재 `hard` 충족 여부와 `partial`로 허용된 범위, 쓰기 경로 충돌을 확인한 뒤 결정한다. 이 절은 운영 기준을 설명하며 카탈로그나 상태를 자동 변경하지 않는다. #52와 다른 선행 및 `closedPending`의 완료 판정 기준을 유지한다. 제품 출시는 이 범위에서 제외하며 #52의 실제 패키징·서명·기기 검증과 출시 판정은 계속 필수다.

서버와 화면에 걸친 한 기능은 한 레인에 둔다. 작성자가 여럿이면 각자 겹치지 않는 경로를 단독 소유하며 공통 경로는 통합 담당이 필요할 때 순서대로 `widen`한다. 계층을 함께 검증하고 단일 결합 커밋의 전체 SHA에 대해 독립 검토 두 건과 경로별 통합 검사를 거친다.

## 3. 검토와 통합

작업 폴더에서 변경을 검증하고 커밋한 뒤 `ready`를 실행한다. 통합 담당은 출력된 전체 SHA와 변경 범위를 독립 검토자 두 명에게 전달한다. 검토 중에는 읽기 전용으로 진행한다. 지적을 반영했다면 새 커밋에 대해 처음부터 다시 검토한다.

```sh
node scripts/harness/parallel.mjs ready GH-99 --title "fix: update default port"
```

실제 승인 후 원래 작업 폴더에서 검토자별 JSON 보고서를 등록한다. 두 보고서 모두 아래 필드를 포함해야 한다.

- `sha`는 검토한 ready 커밋의 전체 SHA, `verdict`는 `PASS`다.
- `reviewer`는 각각 `adversarial-review-fix-1`, `adversarial-review-fix-2`다.
- `sessionId`에는 해당 작업의 실행 기록에서 확인한 독립 세션 ID를, `summary`에는 검토 결과를 기록한다.
- `report1`, `report2`는 서로 다른 로컬 보고서 경로다. 통합할 때까지 파일을 보존한다. 경로와 세션 ID, 보고서 해시가 통합 커밋에 남으므로 민감한 정보를 넣지 않는다.

```sh
node scripts/harness/parallel.mjs review GH-99 --sha "$sha" --reviewer adversarial-review-fix-1 --verdict PASS --evidence "$report1"
node scripts/harness/parallel.mjs review GH-99 --sha "$sha" --reviewer adversarial-review-fix-2 --verdict PASS --evidence "$report2"
node scripts/harness/parallel.mjs merge GH-99
node scripts/harness/parallel.mjs full
```

검토 기록은 통합 담당의 확인에 의존한다. 검토자의 실명이나 보고서 내용은 자동 인증하지 않는다. 통합 커밋의 `Lane-Review`에서 근거를 추적한다. `--no-test`로 검토를 생략할 수 없다. 전체 검증 결과와 미실행 항목을 확인하고 반영 승인을 받은 뒤에만 `land`를 사용한다.

## 4. 조직 관리 회귀 검사

`.github/workflows/ci.yml`의 `management-tests` job은 Node 26과 OpenSSL로 하네스의 `management-server`, `management-console` 두 묶음을 실행한다. 각 묶음은 아래와 같은 작업 디렉터리와 glob을 사용한다. CI는 실행 전에 `managementSourcesPresent`로 두 묶음의 각 glob에 매칭되는 일반 파일이 있는지 확인한다.

로컬에서 재현하려면 검증할 체크아웃에서 `node --version`과 `openssl version`으로 실행 환경을 확인한다. `management-server`는 PATH에 `openssl` CLI가 필요하다. 저장소 루트에서 두 묶음의 의존성을 설치한다.

```sh
npm ci --prefix integration/management --no-audit --no-fund
npm ci --prefix client --no-audit --no-fund
```

CI의 타입 검사 단계는 `client/`에서 `npm run typecheck`를 실행한다. `client/tsconfig.json`에 포함된 운영 콘솔 진입점 `management/main.tsx`와 그 의존 모듈을 검사한다. 로컬에서는 저장소 루트에서 같은 검사를 재현할 수 있다.

```sh
npm run typecheck --prefix client
```

`verify.mjs --all`과 `parallel.mjs full`은 두 묶음을 모두 선택한다. `verify.mjs --test`는 변경 경로에 따라 선택한다.

- `integration/management/` 또는 `client/package.json` 변경은 두 묶음을 모두 선택한다.
- `client/management/`, `client/src/components/management/`, `client/tests/management/` 또는 `client/package-lock.json` 변경은 `management-console`을 선택한다.
- 하네스나 무관한 문서 변경만으로는 두 관리 묶음을 선택하지 않는다.

개별 묶음을 재현하려면 `management-server`는 저장소 루트, `management-console`은 `client/`에서 각각 다음 명령을 실행한다. 따옴표를 유지해 셸 대신 Node 26이 glob을 해석하게 한다.

```sh
node --test "integration/management/*.test.mjs" "integration/management/registry/*.test.mjs"
```

```sh
node --test "tests/management/*.test.ts" "management/*.test.ts"
```

선택된 묶음에서 해당 `node_modules`가 없으면 하네스는 해당 디렉터리의 `npm ci`를 안내하고 `unrun`을 기록한다. 서버 묶음은 `openssl`이 없어도 `unrun`이다. 의존성이 준비된 경우 두 glob 각각에 매칭되는 일반 파일이 하나 이상 있어야 한다. 한쪽이라도 비면 실행 전에 `fail`을 기록하며, 자동 테스트 탐색으로 넘어가지 않는다.

최종 `full` 검증은 증거 JSON에서 커밋 SHA가 검증 대상과 일치하고 `dirty`가 `false`인지 확인한다. 두 묶음 각각 `state`가 `pass`이고 `count`가 양수이며 위 개별 명령의 실행 건수와 일치해야 한다.

로컬 실행 결과는 검증한 체크아웃의 증거다. 원격 CI 결과는 대상 커밋 SHA의 GitHub Actions 실행에서 `management-tests` job이 성공했는지 별도로 확인한다.

네트워크를 사용하는 Chrome 인수 시험은 별도로 실행한다. [조직 관리 인수 시험 절차](../../integration/management/README.md)에 따라 합성 환경의 로컬 서버를 기동한 뒤, 저장소 루트에서 해당 `--chrome` 인수 시험을 실행한다.

## 독립 작업을 묶어서 통합하기

각 작업에 ready와 서로 다른 두 검토자의 PASS를 먼저 기록한다. 저장소 루트에서 현재 통합본을 사용한다. 다음 예시는 준비된 두 작업에만 적용한다.

```sh
source .local/rete-forge/activate &&
  node .lanes/_integration/scripts/harness/parallel.mjs merge-batch CMP-20 GH-148
```

서로 다른 정식 ID를 두 개 이상 지정한다. 기본 브랜치의 변경이 통합본에 이미 포함되어 있어야 한다. 하네스·CI 수정은 개별 merge로 처리한다. 자동 생성하는 인벤토리를 제외하고 서로 같은 경로를 수정하거나 기준 이후 그 경로가 변경된 경우, 최신 기준에 맞춰 작업을 조정하고 재검토한다.

각 작업의 커밋과 검토 기록은 따로 남는다. 변경 전체에 필요한 검사를 한 번 실행한 뒤 통합 브랜치를 한 번만 옮긴다. 검사 생략 옵션은 허용하지 않는다. 실패하거나 관련 검사를 실행하지 못하면 기존 통합 지점을 유지한다. 결과는 .git/rete-lanes/merge-batch.log와 최종 커밋의 검사 증거에서 확인한다.

통합 직후 정리 중 중단된 경우 먼저 통합 로그의 Lane 항목과 남은 작업의 ready SHA가 일치하는지 확인한다. 일치한 작업만 각각 기존 merge 명령으로 정리를 마친다. 이후 전체 검사와 출시 조건은 동일하다.
