# Rete

airhand 포크를 모듈형 제품으로 바꾸는 저장소다. 작업 전 [병렬 하네스 운영 절차](scripts/harness/README.md)를 확인한다. 로컬 이슈 상태는 `node scripts/harness/issues.mjs status`로 본다.
무엇을 만들지는 `docs/prd/`가 정하고, 이 파일은 어디를 보고 어떻게 검증하는지만 적는다. 규칙을 여기로 옮겨 적지 않는다.

## 정본

| 알고 싶은 것 | 원본 |
|---|---|
| 이슈별 작업·수용 기준·의존, 단계 게이트 | `docs/prd/M*-issues.md` |
| 단계별 이슈의 GitHub 번호, 문서 상태와 사용자 결정 대기 목록 | `docs/prd/M*-issue-map.md` |
| 이슈별 쓰기 범위와 의존(출처 표시) | `scripts/harness/issues.json` |
| 원칙 P1–P8, 비목표 N1–N7, 모듈 61종, 판정, 매니페스트, 의존 표 | `docs/prd/PRD-1-module-foundation.md` |
| capability, envelope, variant 번호, 사유 코드 숫자 | `docs/prd/PRD-2-protocol.md` |
| 신원, 정책, 감사, 파일럿, 단계표(16장) | `docs/prd/PRD-3-policy-entitlement.md` |
| 개명 표(부록 E), 위협(18장), 아직 안 정한 것(20장) | `docs/prd/PRD-rest-categories.md` |
| CI 검사와 기준선 | `docs/ci/CI_GATES.md` |
| 빌드, 테스트 명령, PR 제목 규칙 | `docs/building.md`, `docs/development.md` |

- 문서끼리 다르면 PRD-1·2·3이 우선한다. `DECISIONS-gate.md`의 과금 부분은 PRD-1 0장 10항이 대체했다.
- `docs/development.md`와 `docs/architecture.md`는 포크 시점의 설명이다. wire 호환과 새 문자열 언어는 PRD를 따른다.
- PRD-rest 20장의 열린 결정과 이슈의 "사용자 결정 대기"는 값을 정하지 말고 사용자에게 묻는다.

## 작업 순서

- 여러 이슈를 동시에: `/parallel`. 이 세션이 통합을 맡고 `lane-worker` 에이전트가 이슈를 하나씩 맡는다.
- 이슈 하나만: `/issue <ID>`. 터미널을 여러 개 열어 각자 하나씩 맡아도 된다.
- 맡은 이슈마다 `.lanes/<ID>` 폴더와 `lane/<ID>` 브랜치를 쓴다. 배정, 범위, 통합은 `node scripts/harness/parallel.mjs`가 관리하므로 이 폴더와 브랜치를 손으로 만들거나 합치지 않는다.
- 이슈 목록은 `scripts/harness/issues.json`이다. CMP 항목은 `CMP-01`처럼, 별도 GitHub 작업은 `GH-99`처럼 지정한다. 매번 GitHub에서 읽지 않으므로 계획 전에 동기화 시점을 확인한다. "문서"로 표시한 의존과 범위는 이슈 문서에 있는 것이고, "추정"은 코드 구조를 보고 짐작한 것이다. 추정이 틀리면 `widen`으로 넓히고, 계속 쓸 값이면 자기 항목도 고친다. 이슈 문서의 의존 행을 고치면 목록도 함께 고친다.
- 큰 이슈는 목록에서 조각(`M2-05a`)으로 나눠 함께 진행한다. 이슈 자체는 조각이 모두 합쳐진 뒤 수용 기준을 맞춰 보고 닫는다.
- 매핑 표(`M*-issue-map.md`)의 상태 열은 통합 담당이 고친다. 작업자는 이슈 문서의 자기 절만 고친다.
- `ready` 커밋에 대한 독립 검토 두 건을 통합 담당이 기록한다. 검증된 결과만 `lanes/integration`에 모이고, `parallel.mjs land`가 원래 브랜치로 옮긴다. `merge`는 바뀐 파일에 걸리는 테스트만, `land`는 그 커밋에서 전부를 돌린 기록까지 요구한다.
- 끝내기 전에 `node scripts/harness/verify.mjs --test`를 돌린다. "미실행"(종료 코드 3)과 "환경 문제"(4)는 통과가 아니므로 보고에 그대로 적는다.
- 규칙 검사는 CI와 같은 검사(`scripts/ci/run_gates.py`)를 그대로 부르고, CI에 없는 것만 더 본다. 같은 검사를 하네스에 다시 만들지 않는다. Stop 훅도 이 검사(테스트 제외)를 돌려 위반이 있으면 한 번 되돌려 보낸다.
- 검사 통과는 완료 근거가 아니다. 수용 기준마다 테스트나 실측 결과를 댄다.

## 자주 틀리는 것

- 새 크레이트는 `rete-*`를 사용한다. 이미 배포한 wire 문자열과 호환 식별자는 개명과 구분해 유지한다.
- 새 문자열은 영어 원본과 한국어로만 쓴다(M0-26). 모듈 UI 문구는 `client/src/locales/en.ts`의 `moduleStrings`와 `ko.ts`에 넣는다. 한자가 든 줄은 한 글자만 고쳐도 새 문자열로 세므로 그 줄을 영어나 한국어로 바꾼다. 가드의 기준선(`scripts/string_guard_baseline.tsv`)은 고치지 않는다.
- 기존 테스트가 중국어 사전(`zh.ts`, `values-zh`)에도 키를 요구하는 곳에는 영어 문구를 넣는다. PRD에 없는 임시 규칙이므로 보고에 적는다.
- `docs/prd/INVENTORY.md`, 매니페스트 시드, 레지스트리 바인딩은 생성물이다. 손으로 고치지 않고 `issues.json`의 `generated`에 적힌 생성기로 다시 만든다. `profile_matrix.json`은 결과를 대조하는 기준이라 자동으로 다시 만들지 않고, 바꿀 때는 이유를 적는다. 소스 파일을 추가·삭제·이동했을 때도 `python3 docs/prd/gen_inventory.py`(Python 3.10 이상)를 돌린다.
- 모듈이 거부되거나 꺼져도 화면·입력 세션은 끊기면 안 된다. 단독 모듈 세션만 예외다(P1). 보안 기능은 상품이나 설정으로 잠그지 않는다(P6).
- GitHub 이슈 생성과 릴리스 태그 푸시는 사용자가 시킬 때만 한다.
- SESSION 2 wire는 `session2` feature 뒤에 있고 기본으로 꺼져 있다(M0-14). 기본값을 바꾸는 것은 사용자 결정이다.
- 커밋 제목은 영어로 쓰고 이슈 ID를 넣는다. PR 제목은 `.github/workflows/pr-title.yml` 형식을 따른다.
