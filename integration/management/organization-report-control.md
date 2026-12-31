# 조직 콘솔에서 기기 보고 중지와 재개 · PRD-874~879

담당 기기의 상태 보고를 일시정지하거나 재개하는 로컬 시험이다. 기기 전원, 네트워크 연결, 원격 서비스와 접속 권한은 유지한다. 합성 명부와 등록부를 사용한다. 실제 조직 로그인, 관리 권한 발급과 운영 배포는 별도 검증이 필요하다.

## 직접 확인

[조직 콘솔 실행 조건](organization/workspace/organization-workspace.md)을 갖춘 뒤 저장소 루트에서 다음 명령을 실행한다.

```sh
python3 -B client/tests/browser/check_organization_workspace.py --open
```

1. 로컬 시험 조직에 로그인한다. 담당 기기에서 서울 업무 PC의 **상세 보기**를 연다.
2. **보고 상태 확인**으로 현재 상태와 등록 세대를 읽는다. **보고 일시정지**를 선택하고 기기 이름과 ID를 대조한다. 취소하면 쓰기 요청은 발생하지 않는다.
3. **보고 일시정지 확인**을 누른 뒤 최신 상세가 표시될 때까지 기다린다. 중지한 기기의 보고에서 OS, 버전과 마지막 수신 시각이 사라진다. 같은 등록의 보고만 중지되며 다른 기기는 계속 보고할 수 있다.
4. 상태를 다시 확인하고 **보고 재개**와 **보고 재개 확인**을 차례로 누른다. 재개는 새 보고를 수신할 수 있게 한다. 화면의 마지막 수신 시각은 실제 등록부에 있는 보고를 기준으로 한다.

다른 관리자가 먼저 변경했다면 이전 확인은 거부된다. 목록과 상세를 다시 읽은 뒤 직접 **보고 상태 확인**을 눌러야 한다. 변경 결과를 확인할 수 없을 때는 **다시 불러오기**로 등록부를 확인한다. 두 경우 모두 이전 쓰기를 자동으로 재시도하지 않는다. 로그아웃하거나 현재 접근이 종료되면 기기와 팀 화면의 자료를 지운다.

## 서버에서 확인하는 조건

- 조직 콘솔은 합성 실행기가 `enableReportControl`을 명시적으로 켤 때만 이 기능을 연결한다. 서명된 OIDC 관리자 로그인, MFA, 현재 명부와 `device.read` 및 `report.manage` 권한이 모두 필요하다. 팀 배정이나 역할 관리 권한만으로는 변경할 수 없다.
- 같은 출처의 HTTPS에서 `POST /synthetic/organization/report-control`과 `X-Rete-Report-Action`을 사용한다. `inspect`는 조직 ID·기기 ID·로그인 범위 버전을 받는다. `suspend`와 `resume`은 여기에 현재 조회에서 받은 `revision`을 더한다. 응답에는 식별자, 두 버전, 등록 세대와 중지 여부만 포함한다.
- 서버는 변경 직전에도 현재 로그인과 조직·사업장·그룹, 등록 세대와 할당을 확인한다. SQLite 쓰기 트랜잭션 안에서 조회 시점의 할당 버전과 보고 변경 버전을 대조한다. 커밋 후 현재 권한으로 같은 대상을 다시 조회해야 성공을 응답한다.
- 다른 사업장·그룹과 미등록 기기는 모두 404로 처리한다. 잘못된 형식은 400, 로그인과 권한 실패는 401·403, 버전 충돌은 409다. 저장 후 검증이 실패하면 성공을 단정하지 않는다.
- 같은 SQLite를 다시 열면 중지 상태는 유지되고 이전 조회 버전은 무효다. 재등록된 기기에는 이전 세대의 중지나 승인 내역을 승계하지 않는다. 새 시연을 시작하면 임시 조직과 데이터베이스를 새로 만든다.

## 회귀 검사

```sh
node --test integration/management/organization-report-*.test.mjs integration/management/organization/report-control/*.test.mjs
node --test client/tests/management/organization-report-*.test.ts
npm --prefix client run typecheck
python3 -B client/tests/browser/check_organization_report_control.py
```
