# PRD-146 D4 서비스 수동 인수 점검표

합성 환경에서만 수행한다. 운영 데이터와 자격증명은 사용하지 않는다. 증적을 확보한 항목만 체크한다.

## 준비

- [ ] 합성 서버 설정과 감사 로그의 초기 상태를 기록한다.
- [ ] 단일 그룹용 `serviceReaders[]` 항목에 `"permission": "policy-evidence:read"`와 `"policyChangeFilter": true`를 함께 지정한다. 같은 권한에 옵션만 생략한 별도 서비스도 준비한다.
- [ ] 허용 그룹에 한 필터와 일치하는 기기 21대와 불일치 기기를 준비한다. 다른 그룹에도 같은 필터와 일치하는 기기를 둔다.

## CLI와 응답

- [ ] `policy-cli.mjs`에서 `--module terminal`과 `--module clipboard.text-image` 각각에 아래 세 조건을 적용한다. 현재 결속에서 수락한 최근 두 보고를 기준으로 확인한다.
  - [ ] `--change lower`는 순번이 연속인 두 보고에서 버전이 하락한 기기만 반환한다.
  - [ ] `--change changed`는 순번이 연속이고 버전이 같으며 유효값이 바뀐 기기만 반환한다.
  - [ ] `--change incomparable`은 보고 부족·순번 공백 등으로 비교할 수 없는 기기만 반환한다. 현재 관측값이 있어도 해당할 수 있다.
- [ ] 변경 필터를 쓴 경우에만 각 행의 `change` 문자열이 요청한 `<module>:<change>`와 일치한다. 예를 들어 `--module terminal --change lower`이면 `"change": "terminal:lower"`다. 과거 관측값은 노출되지 않는다.
- [ ] 기본 조회와 `--module terminal --comparison different|same|unknown`의 각 조회에는 `change` 필드가 없다.
- [ ] `--module` 없이 `--change` 또는 `--comparison`을 쓰면 거부된다. 두 필터 동시 지정, 모듈 단독 지정, 허용 목록 밖의 값도 거부된다.

## API 권한과 범위

- [ ] `GET /api/service/v1/policy-evidence?module=terminal&change=lower`는 옵션을 켠 서비스에 허용 그룹의 일치 행만 반환한다. `device`를 추가해도 다른 그룹의 기기는 조회되지 않는다.
- [ ] 정책 조회 권한은 유효하지만 해당 서비스에 옵션이 없으면 `change` 요청은 HTTP 403 `forbidden`이다. 기본 조회와 유효한 `comparison` 조회는 허용된다.
- [ ] 정책 조회 경로가 있으면 무효·만료 토큰이나 다른 권한용 토큰은 HTTP 401 `unauthenticated`다. 정책 조회용 서비스가 없어 경로가 비활성화되면 HTTP 404 `not-found`다.
- [ ] 옵션을 켠 서비스가 `module`을 누락한 채 `change`를 요청하거나 `change`와 `comparison`을 함께 보내면 HTTP 400 `invalid-query`다.

## 페이지 경계와 감사

- [ ] 21대가 일치하는 조건에서 첫 응답은 `total: 21`, 20행과 `nextCursor`를 반환한다.
- [ ] 같은 조건으로 `nextCursor`를 `--cursor`에 전달하면 두 번째 응답은 `total: 21`, 1행과 `nextCursor: null`을 반환한다. 두 응답의 기기 ID가 예상한 21대와 중복·누락 없이 일치한다.
- [ ] 같은 커서로 변경 유형을 바꾸면 HTTP 400 `cursor-expired`다.
- [ ] `service_policy_audit`에서 시각, 식별된 서비스와 조직·사업장·그룹, 작업, 결과, 반환 건수를 확인한다. 두 페이지의 `ok`는 각각 20건과 1건, `denied`·`invalid-query`·`cursor-expired`는 0건이다.
- [ ] 합성 설정과 데이터를 원복한다. 실패 시 토큰을 제외한 재현 조건, 기대값, 실제 결과와 증적 위치를 기록한다.
