# M0-26 가드 노트: 신규 문자열 en/ko 가드

- 범위: 이 작업은 중국어 문자열 재유입 차단만 맡는다. 중국어 제거 자체는 병행 별도 트랙 이슈 #39가 맡으며 이 작업은 제거를 수행하지 않는다. #39 소유자는 Main이고 완료 게이트는 제거 완료, 제거 후 로케일 모듈 분리, 가드 통과·기준선 diff 0, v5 FAIL 0/WARN 0이다. #39는 M0 완료를 막지 않는다.
- 가드 정의(동결): 검출 범위는 한자 통합 한자 영역 U+4E00–U+9FFF와 확장 A U+3400–U+4DBF다. 문자열 단위는 추적 파일의 UTF-8 텍스트에서 줄바꿈을 뺀 한 줄 전체이며, 그 줄에 검출 범위 문자가 하나 이상 있으면 문자열 1회로 센다. 같은 줄은 출현 횟수를 더한다(다중집합). 파일 경로는 기준선에 넣지 않는다.
- 기준선: `scripts/string_guard_baseline.tsv`에 `sha256(UTF-8 줄) <TAB> 출현 횟수`로 고정한다. 기준선 파일 자체도 스캔 대상이므로 원문 대신 해시로 저장해 자기 참조를 피한다.
- 현재 측정: 기준선 범위는 `docs/`를 포함한 추적 UTF-8 텍스트 파일 전체이며 19,706줄, 577파일, 고유 문자열 19,471개다. 이슈 #8의 18,422줄, 558파일은 `docs/`를 제외한 참고 실측이며 기준선 제외 규칙이 아니다. 두 수치는 서로 모순되지 않는다.
- 기준선 불변: PR은 기준선을 재생성하면 안 된다. Main/R1과 M0-19 CI는 `python3 scripts/string_guard.py --check-baseline-unchanged <REF>`로 `git show <REF>:scripts/string_guard_baseline.tsv` 바이트와 현재 기준선 바이트를 비교해 diff가 0인지 확인한다(다르면 실패). 기준선 도입 초기 PR 증거는 기준선이 들어 있는 커밋(예: `d350559`)을 REF로 쓴다. 기준선 도입 후 PR과 M0-19 CI는 PR 베이스 커밋을 REF로 쓴다. 기준선 갱신은 별도 승인 PR로만 한다. `--write-baseline`은 일반 PR에서 쓰지 않는다.
- 제외: `scripts/string_guard_excludes.txt`의 golden·픽스처 경로 목록만 허용한다. 항목은 path 세그먼트가 정확히 `golden`, `fixture`, `fixtures` 중 하나여야 하고 루트 상대 경로·글로브만 쓸 수 있다. `docs/` 경로는 세그먼트에 `docs`가 있으면 거부하며 `docs/fixture.md`도 예외가 아니다. 주석·문서는 제외하지 않으며 현재 목록은 비어 있다(추적 golden·픽스처 파일 없음).
- 판정: 현재 다중집합이 기준선보다 큰 문자열, 즉 기준선에 없는 한자 문자열이나 출현 횟수가 늘어난 한자 문자열만 실패한다. 파일 이동과 기준선 문자열 삭제(출현 횟수 감소)는 통과한다. 신규·변경 문자열은 en 원본과 ko만 허용한다.
- 구현 판단: 이슈 실측이 한자 포함 줄 수(18,422줄)와 일치하므로 줄 전체를 문자열 단위로 삼았다. 기준선을 해시로 저장한 이유는 기준선 파일 자신의 한자 줄이 스캔에 더해지는 것을 막기 위해서다.
- 파일: `scripts/string_guard.py`, `scripts/string_guard_baseline.tsv`, `scripts/string_guard_excludes.txt`, `scripts/test_string_guard.py`.
- 실행:
  - `python3 scripts/string_guard.py` → `OK: ... (19706 occurrences in 577 files; baseline 19706)`, 종료 코드 0.
  - `python3 scripts/string_guard.py --check-baseline-unchanged d350559` → `OK: baseline scripts/string_guard_baseline.tsv unchanged from d350559:scripts/string_guard_baseline.tsv`(종료 코드 0). 기준선 도입 초기 PR 증거는 기준선이 있는 커밋(예: `d350559`)을 REF로 쓰고, 기준선 도입 후 PR과 M0-19 CI는 PR 베이스 커밋을 REF로 쓴다.
  - `python3 scripts/test_string_guard.py` → 17개 테스트 통과. 신규 한자 문자열 추가 실패, 기준선 유지 통과, 한자 문자열 변경 실패, 기존 비-한자 문자열에 한자 추가 실패, 기준선 항목 삭제 실패, 기준선 항목 변경 실패, 파일 이동 통과, 중국어 삭제 통과, 기존 문자열 출현 횟수 증가 실패, 확장 A·상한 경계 검출, en/ko 신규 통과, golden·픽스처 목록 제외, 비-golden·픽스처 제외 거부, golden/fixture 세그먼트 허용, `docs/fixture.md` 제외 거부, 정확한 세그먼트 요구, 기준선 불변 검사(유지 통과·변경 실패)를 확인한다. 기준선 항목 삭제·변경은 통과 조건이 아니라 실패로 검증한다.
  - `python3 scripts/string_guard.py --write-baseline`은 동결 기준선을 만들 때만 쓰고 CI에서는 실행하지 않는다. 새 중국어 문자열을 허용하려고 기준선을 재생성하지 않는다.
- 수용 기준 대응: fixture에 중국어 문자열을 추가하면 실패하고, 기존 잔존 문자열은 기준선으로 통과하며, 기준선 항목을 지우지 않고 문자열을 바꾸면 실패한다.
- M0-19 인계: 매니페스트 시드 문자열 en/ko 검사는 시드 생성(M0-04) 뒤 M0-19 CI에서 실행한다. M0-04 이전에는 시드 문자열이 없으므로 이 가드에 포함하지 않는다. 이 노트는 인계 기록이며, 메인 세션이 M0-19 큐에 `python3 scripts/string_guard.py`(신규 문자열 가드, 매니페스트 시드 문자열 en/ko 검사는 M0-04 이후 실행)와 `python3 scripts/string_guard.py --check-baseline-unchanged <PR 베이스 커밋>`(기준선 diff 0)을 둘 다 등록한다. 워크플로 파일은 수정하지 않는다.

## 중국어 제거 병행 트랙
- 별도 이슈: [#39](https://github.com/acc0mplish/Rete/issues/39) — 소유자 Main, 완료 게이트: 제거 완료·로케일 모듈 분리(제거 완료 후)·가드 통과·기준선 불변 diff 0·v5 FAIL 0/WARN 0. M0 완료를 막지 않는다.
