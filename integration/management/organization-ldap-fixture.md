# 격리 OpenLDAP 동기화 검증 · PRD-880~885

조직 디렉터리가 LDAP 계정의 권한 축소, 비활성화, 삭제와 복구를 어떻게 처리하는지 확인한다. 실제 OpenLDAP 서버를 사용하며 명부와 계정은 전부 합성 자료다. 외부 주소·비밀번호·운영 명부를 입력받지 않는다.

## 실행

저장소 루트에서 로컬 Docker와 Git, Perl, Node 26을 사용한다. Docker가 사용할 수 있는 본인 소유의 로컬 Unix 소켓이 필요하다. 전용 이미지 준비 때만 패키지 저장소에 접근한다. 작업 환경의 기본 이미지를 확인하고 다음 단계를 진행한다.

```sh
fixture=integration/management/organization/ldap-fixture
docker image inspect node:26-bookworm-slim --format '{{.Id}} {{.Architecture}}'
docker build --pull=false -t rete-ldap-guest:local-880 - < "$fixture/Dockerfile"
docker image inspect rete-ldap-guest:local-880 --format '{{.Id}} {{.Architecture}}'
```

준비한 이미지의 ID를 기록한다. 실행기는 로컬 태그를 이미지 ID로 고정하고 외부 네트워크를 끈다. 일반 호스트에서 실행하는 단위 검사는 게스트 전용 시험을 건너뛴다.

```sh
node --test integration/management/organization-ldap-fixture.test.mjs "$fixture/parser.test.mjs" "$fixture/scenario.test.mjs"
sh "$fixture/run.sh"
```

기본 임시 폴더를 Docker에서 볼 수 없거나 상위 폴더의 쓰기 권한 때문에 검사가 중단되면, Docker와 공유되는 본인 전용 디렉터리를 사용한다. macOS의 사용자 홈에서 다음과 같이 실행할 수 있다.

```sh
private_tmp=$(mktemp -d "$HOME/rete-ldap.XXXXXXXX") &&
  TMPDIR="$private_tmp" sh "$fixture/run.sh" &&
  rmdir "$private_tmp"
```

정상 실행의 마지막 출력은 `LDAP fixture tests passed.`다. 내부 검사에서 명시적으로 실행한 디렉터리 시험의 성공과 종료 코드를 모두 확인한다. 호스트에서 일반 계정으로 직접 서버를 시작하거나 운영 인증정보를 넣지 않는다.

## 판정 방법

- 격리한 Linux 게스트에서 별도 발급한 인증서와 임시 SQLite 파일을 쓴다. OpenLDAP은 `127.0.0.1:1636`의 LDAPS에서 고정 명부에 대한 익명 읽기만 허용한다. 등록된 명부 전체를 교체할 때 이전 서버 종료부터 확인한다.
- 검색 결과의 발급자와 합성 사번을 기준으로 기존 등록을 찾는다. 계정의 사전 허용 권한과 LDAP 역할의 교집합만 적용한다. 조회 권한과 내보내기 권한을 구분하고, 다른 조직·사업장·그룹이나 미등록 주체는 허용하지 않는다.
- 60초 주기, 마지막 성공에서 5분이 되는 시점과 1ms 뒤를 합성 시계로 대조한다. 범위 밖 시각, 다른 인증서와 시간 제한을 넘긴 응답은 성공 이력과 세대를 바꾸지 않는다. 정상 조회에 성공한 빈 명부는 기존 권한을 제거한다.
- 역할 축소와 비활성화 후 기존 세션을 다시 검사한다. 재활성화만으로 이전 세션이 복구되지 않는다. SQLite를 다시 열 때 최소 세대도 대조한다.
- 권한 축소 후 `employeeType`이 없는 `inetOrgPerson`을 조회한다. 검색 성공 후 변환기가 `invalid-directory-payload`로 거부하고 갱신 결과가 `unavailable`인지 확인한다. 세대와 `syncedAt`, `revision`은 그대로여야 한다. 기존 토큰으로 조회는 허용하고 내보내기는 거부해야 한다.
- 잘못된 속성, 중복 식별자, 인코딩된 값, 다른 검색 기준, 잘린 응답과 크기 초과는 허용하지 않는다. 이 변환기는 시험 명부에 한정된 LDIF 형식만 읽는다.

## 검증 범위

Linux ARM64 로컬 게스트에서 Node 26과 OpenLDAP 2.5.13으로 명부 7종과 SQLite 재시작을 검사한다. 변환에 실패한 명부는 반영하지 않고, 복구한 명부는 만료 후 다시 반영해 총 7세대까지 확인한다. LDAP 사용자의 실제 로그인, 운영 조직 가입, 실사용자 권한 부여, 외부 IdP 장애 복구와 배포는 검증 범위 밖이다.
