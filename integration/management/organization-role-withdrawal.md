# 조직 역할 권한 회수 · PRD-842

## 적용 범위

로컬 합성 조직에서 명시적으로 켜는 권한 회수 계약이다. 운영 계정과 운영 데이터 연결은 적용 범위 밖이다. 활성 OIDC 관리자에게 MFA가 확인된 현재 로그인, `member.read`, `role.manage`, 회수할 권한이 모두 있어야 한다. 대상은 같은 조직의 활성 뷰어이며 대상의 사이트와 그룹은 각각 비어 있지 않고 관리자 범위에 모두 포함되어야 한다. 두 디렉터리 레코드는 확인 시각 기준 300,000ms 이내여야 한다.

회수 대상은 양쪽에 현재 부여된 `device.read`, `session.run`, `export`, `member.assign`, `member.edit`, `policy.release`, `request.approve`로 제한한다. 관리자 대상, 자기 자신, 다른 조직은 거부한다. 기능은 회수만 지원하며 권한 부여나 회수 취소 API는 제공하지 않는다.

## 공개 API 계약

- `openWithdrawalStore(db, { organizationId, initialize = false, minimumGeneration = 0 })`에 조직 전용 Node `DatabaseSync` 연결을 전달한다. 명시 초기화 옵션은 합성 저장소 준비 시 사용한다. `read()`는 동결된 `{ generation, events }`를 반환한다. 세대는 0에서 시작한다.
- `append(expectedGeneration, { actorId, memberId, targetKey, permission, checkedAt })`는 세대를 비교해 동기 저장하고 커밋된 동결 행을 반환한다. 행의 `sequence`는 이전 세대에 1을 더한 값이다. 중복 회수, 역행 시각, 끊긴 순번, 오래된 쓰기와 최소 세대 미달은 거부한다. 저장 실패 시 부분 기록이 남지 않아야 한다.
- `guardWithdrawal({ organizationId, actor, target, login, now, permission })`는 현재 디렉터리와 기존 인증기가 검증한 로그인 결과를 대조한다. 미리보기에서는 `permission`을 생략한다. 성공하면 `true`를 반환한다.
- `createWithdrawalScope({ organizationId, directory, clock, store })`는 `{ directory, bind }`를 제공한다. `directory.list()`와 `directory.resolve(identity)`는 매번 저장소를 확인해 현재 대상 키에 일치하는 회수만 적용한다. 회수된 대상의 디렉터리 리비전과 이를 사용하는 인가 판정용 값도 바뀐다.
- `bind(authenticate)`가 반환하는 `inspect(req, { organizationId, memberId })`는 동기 호출이다. 결과 `{ organizationId, memberId, revision, permissions }`에서 회수 가능 권한을 고른다. `revision`은 인증 세션, 두 주체의 현재 식별자·리비전·범위·권한과 저장소 세대에 묶인 불투명 값이다.
- `withdraw(req, { organizationId, memberId, revision, permission })`는 현재 인증·디렉터리·시각·리비전·세대를 다시 확인한 뒤 동기 커밋하고 `{ generation, memberId, permission }`을 반환한다. 거부 코드는 `organization-role-denied`다. 거부 시 성공 회수 행을 남기지 않는다.
- `createAuthenticatedOrganizationConsole({ ..., withdrawalStore })`는 옵션이 있을 때 인증에 앞서 디렉터리에 회수를 적용하고 `roles`를 제공한다. 옵션 생략 시 기존 경로를 사용한다.

`targetKey`는 `JSON.stringify([organizationId, memberId, issuer, subject])`의 SHA-256 소문자 16진수다. 저장 행에는 원본 발급자, 주체, 쿠키, 토큰을 넣지 않는다. 해시는 대상 매칭용이며 SQLite 파일과 이벤트는 신뢰하는 로컬 입력이다. 파일 변조 방지나 외부 증명을 제공하지 않는다. 최소 세대 검사는 호출자가 전달한 기준에 의존한다.

## 조직 콘솔에서 확인

프로젝트의 Node 런타임과 잠긴 의존성, OpenSSL, Python Playwright와 Chromium을 준비한 뒤 저장소 루트에서 실행한다. [로컬 조직 콘솔 안내](organization/workspace/organization-workspace.md)에 실행 조건과 정리 절차가 있다.

```sh
python3 -B client/tests/browser/check_organization_workspace.py --open
```

1. **테스트 계정으로 로그인**을 선택한다. 팀 구성원에서 현장 지원 담당자의 **권한 확인**을 누른다.
2. **회수 · 내보내기**를 선택하고 대상과 권한을 대조한다. **취소**하면 회수 요청이 전송되지 않는다.
3. 다시 확인해 회수하면 완료 메시지와 남은 권한이 표시된다. 새로고침과 재로그인 뒤에도 기기 읽기는 유지되고 내보내기는 사라진다.

콘솔은 `/synthetic/organization/roles`의 동일 출처 HTTPS POST로 기기 읽기와 내보내기만 처리한다. 관리자가 시작한 조회와 회수를 분리하고 세션의 범위 버전 및 조회한 권한의 버전을 다시 확인한다. 변경이 감지되면 기존 결과를 재사용할 수 없다. 로그아웃 또는 접근 종료 시 두 패널에서 자료를 지운다.

## 회귀 검사

```sh
node --test integration/management/organization-role-*.test.mjs integration/management/organization/role-withdrawal/*.test.mjs
node --test client/tests/management/organization-role-*.test.ts
python3 -B client/tests/browser/check_role_withdrawal.py
```

로컬 서버 검사 96건에서 합성 서명 OIDC 로그인, MFA 확인, 세션 교체, 권한 축소 및 재동기화, 두 SQLite 연결의 쓰기 경합, 디스크 재시작과 최소 세대 검사를 확인했다. 브라우저 검사에서는 320px와 1280px에서 취소·회수·재조회, 새로고침, 로그아웃과 관리자 접근 종료를 대조한다.

콘솔 실행기는 종료 시 임시 디렉터리와 SQLite 파일을 지운다. 같은 DB를 다시 여는 서버 검사와 별도 실행에서 새로 만드는 시연 환경을 구분해야 한다. 외부 IdP와 운영 계정 변경, 실제 기기 접속, 운영 감사 연동 및 배포는 검증하지 않았다.
