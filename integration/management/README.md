# 조직 관리 통합 환경 안내

기기별 정책 초안 미리보기(PRD-205)에서 관리자는 선택한 기기의 터미널·클립보드 정책 초안을 비교한다. 초안 예상값은 거부, 승인 필요, 허용 순으로 결정하며, 예상값과 같은 조직·그룹·기기 규칙을 모두 결정 출처에 표시한다. 기존 규칙 충돌 표시와 결정 출처는 별도 기준이다.

현재 기기 보고의 로컬 선택과 유효값은 초안 예상값과 구분해 표시한다. 로컬 거부가 보고됐고 초안이 허용 또는 승인 필요이면 차이를 표시한다. 보고가 없으면 로컬 거부 차이에 포함하지 않는다. 출처별·복수 출처·로컬 거부 차이 필터는 기존 초안 대비 결과 필터와 함께 적용한다. 기기 선택 순서와 전체 결과 기준 집계를 유지하며, 새 미리보기 결과를 받으면 두 필터가 전체로 돌아간다. 결과가 현재 선택과 맞지 않으면 다시 조회한다.

검증된 기존 응답을 사용하며 필터를 바꿔도 추가 요청을 보내지 않는다. 미리보기 계산은 읽기 전용이며 서버는 성공한 조회의 감사 메타데이터만 저장한다. 초안과 보고의 차이만으로 실제 집행, 실행 가능 여부 또는 차이 원인을 판단할 수 없다.

정책 미리보기 조회 감사(PRD-215)는 관측을 요청하지 않은 구형 요청도 포함한다. 권한과 입력 검증을 통과하고 결과 계산이 끝나면, 같은 트랜잭션에서 로컬 관리 DB의 `policy_preview_audit`에 요청당 한 행을 기록한다. 조직 ID(`organization_id`), 관리자 해시(`actor_hash`), 서버 ISO 시각(`recorded_at`), 정책 모듈(`module`), 대상 수(`target_count`, 1~100), 관측 요청 여부(`observation_requested`, 0/1), 실제 관측 건수(`observed_count`)만 저장한다. 초안·규칙·결과값·대상 ID·계정 및 기기 정보 원문은 저장하지 않는다.

감사 한 행의 저장과 대조를 마치고 커밋한 뒤 기존 형식으로 결과를 반환한다. SQL 오류, 행 누락·변조 또는 추가 쓰기가 발생하면 트랜잭션을 롤백하고 결과 없이 `503 unavailable`을 반환한다. 입력·권한·대상 검증 실패는 기존 오류 응답을 반환하며 조회 감사 행을 남기지 않는다. 이 기록의 범위는 로컬 조회 이력이다. 중앙 감사 수집과 저장 후 변조 방지는 별도 과제이며, 정책 발행·승인·실행 이력은 별도 사건을 다룬다.

로컬 반영 예상값(PRD-214)은 보고된 로컬 설정을 유지한다고 가정한다. 로컬 거부는 예상값을 거부로 만들고, 로컬 허용은 초안 예상값을 유지한다. 예상값과 같은 조직·그룹·기기 규칙과 로컬 설정을 모두 출처로 표시한다. 로컬과 조직 규칙이 모두 거부라면 두 출처를 함께 표시한다. 관측이 없거나 로컬 선택 또는 유효값을 확인할 수 없으면 예상값은 미확인이고 출처는 표시하지 않는다. 보고된 유효값은 별도로 표시하며 합성에 사용하지 않는다. 전체 미리보기 결과에서 거부·승인 필요·허용·미확인 대수를 집계한다. 예상값으로 실제 정책 집행이나 실행 권한을 판단할 수 없다.

기기 보고 유효값 대비(PRD-254)는 기존 초안 대비 비교와 별도로, 로컬 반영 예상값을 기기가 마지막으로 보고한 유효값과 비교한다. 거부, 승인 필요, 허용 순으로 제한이 강하다. 예상값이 더 강하면 ‘제한 강화’, 더 약하면 ‘제한 완화’, 같으면 ‘동일’이다. 예를 들어 로컬 거부를 반영한 예상값과 마지막 보고 유효값이 모두 거부면 ‘동일’이다. 보고가 없거나 비교에 필요한 값을 확인할 수 없으면 ‘미확인’이다. 네 판정의 대수는 전체 미리보기 결과를 기준으로 집계하며, 판정 필터와 출처 필터에 모두 맞는 행을 표시한다. 판정은 보고된 로컬 설정이 유지된다는 가정에 따른 읽기 전용 비교다.

기기 상세의 기능·정책 보고 대조(PRD-214)는 같은 순번의 같은 모듈에 대해 기능 보고 상태와 유효 정책 설정을 나란히 표시한다. 기능 보고 상태는 전체, 사용 가능, 권한 필요, 정책 차단, 미포함, 미보고로 좁힐 수 있다. 미보고는 해당 행에 기능 상태 값이 없는 경우다. 상태 필터는 모듈·판정 조건과 함께 적용하며, 초기화하면 세 조건 모두 전체로 돌아간다. 요약은 전체 행 기준이다. 권한 필요는 기기가 보고한 상태이며 실제 OS 권한 변경이나 정책 거부 여부를 판단하는 데 쓸 수 없다. 필터 변경은 기존 응답 안에서 처리한다.

조직 관리자 기기 상세의 **직전 순번 대비**(PRD-241)는 각 보고를 같은 모듈의 바로 이전 순번 보고와 대조한다. 기능 상태와 유효 설정을 따로 비교해 둘 다 변경, 기능 상태만 변경, 유효 설정만 변경, 변화 없음, 비교 불가로 표시하며, 변화 필터는 기존 필터와 함께 적용된다. 두 보고 중 하나라도 기능 상태나 유효 설정이 없거나 직전 순번이 빠졌거나 직전 보고의 수신 시각이 더 늦으면 비교 불가다. 두 값이 같고 정책 버전만 달라졌으면 변화 없음으로 표시한다. 이 결과는 보고된 값의 차이만 보여주므로 실제 OS 권한 변경, 정책 배포 또는 집행 여부는 별도로 확인해야 한다.

설치본 등록 예외 확인(PRD-204)은 조직 조회 권한이 있는 관리자가 지원 환경의 단건·일괄 대조 결과에서 현재 사업장 범위의 설치 예정 행을 펼쳐 사용한다. 패널을 열거나 수동으로 갱신할 때만 기존 `GET /api/management/enrollment-exceptions/:id`로 담당자 ID, 장애 사유, 재시도 준비 상태, 변경 시각(UTC)을 읽는다. 미설정은 별도로 표시한다. 대조와 예외 조회는 시점이 달라 예외가 변경될 수 있으며, 대상이 사라지면 설치본을 다시 대조한다. 일괄 대조나 필터 변경만으로 예외 요청을 보내지 않으며, 대상이나 필터가 바뀌면 열린 결과를 폐기한다. 조회 전용이며 등록·작업 실행·재시도·담당 변경은 수행하지 않는다.

일괄 설치본 시도 조회(PRD-153)는 관리자 화면에서 등록 세대와 마지막 시도 근거로 필터링한다. 원작업 수신과 결과 미확인을 구분하며, 재시작만으로 실행을 추정하지 않고 현장 저널과 대조한다. 화면 필터를 바꿀 때 추가 요청은 보내지 않는다.

자산 일괄 조회(PRD-152)는 관리자 전용 `GET /api/management/asset-batch?device=id&device=id`로 1~20개의 고유한 기기 ID를 한 번에 조회한다. ID는 대소문자를 정확히 구분한다. 브라우저에서는 한 줄에 기기 ID와 선택적인 기대 세대를 공백으로 구분해 입력한다. 기대 세대는 API 응답·저장소·감사 기록에 남기지 않는다. 기기 ID가 URL 쿼리에 포함되므로 프록시 접근 로그 노출에 주의한다. 존재하지 않는 기기와 조회 권한 밖 기기는 동일한 `null`로 반환된다.

등록 코드 요약(PRD-151)은 개발용 관리자 전용 `GET /api/management/enrollment-code-summary?device=id&device=id`로 현재 페이지 승인 후보 1~20개의 본인 서명 증명에 연결된 코드 상태만 조회한다. `unavailable`은 본인 확인 근거 없음, `none`은 미발급을 구분한다. 코드 발급·사용·등록이나 원문 재표시는 하지 않는다.

개발 등록 코드(PRD-221)는 승인된 대상에 대해 관리자가 발급하고 개발용 검증 API에서 한 번 소비한다. 원문은 발급 성공 응답에서만 한 번 표시하며, 저장하거나 로그에 남기지 않는다. 운영 등록과 운영 자격 증명 발급은 별도 절차다.

발급·소비 성공(`issued`, `consumed`)과 등록부에서 판정한 실패(`failed`)는 로컬 SQLite의 `enrollment_code_audit`에 기록한다. 발급·소비 변경과 감사 기록은 같은 트랜잭션에서 저장하고 대조한다. 저장 또는 대조 오류 시 해당 트랜잭션을 롤백하고 `503 unavailable`을 반환한다. 오류가 해소되면 관리자 상태 조회(`GET /api/management/enrollment-code-status/:id`)로 현재 승인 근거와 코드 상태를 확인한 뒤, 여전히 유효한 요청만 수동으로 다시 시도한다. 소비된 코드는 재사용할 수 없다.

개발용 `POST /api/development/v1/enrollment-code-check`는 등록부 전체에서 최근 60초 동안 최대 5회 시도할 수 있다. 한도 기록을 저장하고 대조할 수 없으면 본문을 읽거나 코드를 소비하기 전에 `503 unavailable`을 반환한다. 한도에 기록된 시도는 본문 검증에 실패하거나 코드 소비가 롤백되어도 집계에 남는다. 한도에 도달하면 `429 rate-limited`를 반환한다. 한도에 여유가 생길 때까지 기다린 뒤 코드가 여전히 유효한지 확인한다.

PRD-256의 개발용 확인 경로는 `127.0.0.1` 전용이며, 같은 DB를 쓰는 확인 경로가 전달 헤더와 관계없이 60초당 5회의 공용 한도를 공유한다. PRD-3 운영 등록 엔드포인트는 출발지 IP별 분당 5회로 제한한다. 공통 출구 IP를 쓰는 기기는 합쳐서 분당 최대 5회만 시도하고, 기기별 1회용 승인 코드는 등록 직전에 발급한다. 실제 운영에서 100대 중 95대가 30분 안에 등록하고 첫 보고를 보내는지는 별도로 실측한다.

브라우저는 표시를 시작할 때 남은 시간과 단조 시계 기준점을 고정한다. 벽시계가 앞으로 보정되면 코드가 더 일찍 숨겨질 수 있고, 뒤로 보정되거나 멈춰도 처음 정한 표시 기한은 늘어나지 않는다. 화면에서 코드를 숨기는 시점과 별개로 서버는 발급 후 10분 만료와 1회 사용을 적용한다.

정책 대조(PRD-150)는 관리자 전용 `GET /api/management/clients?policyReport=terminal:different`처럼 `terminal`·`clipboard.text-image` 모듈에 `:same`(일치), `:different`(차이), `:unverified`(미확인)를 지정해 그룹 대조의 로컬·유효 정책 일치·차이·미확인을 조회한다. 기존 `:unknown`은 유효값 미확인, `:unverified`는 최신 이력까지 검증할 수 없는 경우다. 결과는 목록 조회 시점에 다시 확인한 값이며 설치 성공을 보증하지 않는다.

정책 일치 집계(PRD-149)는 관리자 전용 `GET /api/management/group-health?site=ID&policy=1`로 단일 `group` 지정 또는 `breakdown=1` 조합에서 터미널·클립보드의 로컬 선택과 유효값이 일치·차이·미확인인 건수를 집계한다. 정상 외 상태이거나 비교 근거가 없으면 미확인으로 보며, 차이는 정책 위반이나 설치 성공 판정을 뜻하지 않는다.

그룹 보고 상태(PRD-148)는 관리자 전용 `GET /api/management/group-health?site=ID&breakdown=1`로 단일 사업장의 그룹 보고 상태와 정상 보고 버전 목표 집계를 조회한다. `group` 필터와 함께 쓸 수 없으며 미분류는 별도로 집계한다. 정상 보고는 접속이나 설치 성공을 보장하지 않는다.

관리자 구성원 범위 조회(PRD-147)는 관리자 전용 `GET /api/management/member-scopes`에서 선택적 `name` 검색을 지원한다. `name`은 양끝에 공백이 없고 UTF-16 기준 1~80 단위인 문자열이어야 하며, NFD 형식도 허용한다. 잘못된 인코딩이나 대체 문자(U+FFFD), 제어 문자가 포함된 입력은 거부한다. 응답에는 입력한 `name` 원문을 그대로 반환하고 커서도 이 원문에 바인딩한다. 표시 이름의 부분 일치 여부를 비교할 때만 검색어와 표시 이름을 모두 NFC로 정규화한 뒤 소문자로 변환한다. 내부 ID 완전 일치와 팀·역할·사업장 필터는 서로 교집합으로 적용하고 기존 커서 조건을 유지한다. 검색어는 감사 기록에 저장하지 않으며, 프록시 URL 로깅으로 검색어가 노출될 수 있음에 주의한다.

기기 상세의 관리자 전용 활성 팀 공유(PRD-143)는 조회 시점 기준 15분 내 만료되는 공유를 확인하고 팀 이름·ID로 검색한다. 공유·회수 이력은 같은 기기 ID의 다른 세대 기록도 포함하며, 공유는 자동으로 갱신되지 않는다. 만료는 명시적 회수가 아니다.

현장 회수 상세(PRD-144)는 관리자 전용 기기 상세 조회에 `X-Rete-Field-Return: 1` 헤더를 붙여 사용하며, 현장 회수 기록이 있는 현재 결속·재개 회차의 첫 수락과 대기 상태를 구분한다. 이는 실물 인계나 정상 상태를 보증하지 않는다. 혼합 쓰기는 금지하며, 다운그레이드 전에는 쓰기를 중단하고 DB를 백업한다. 미추적 회차를 임의로 복원하지 않고 재배포 전에 검증한다.

이 문서는 별도 실행하는 조직 관리 통합 환경의 설치·운영 기준이다. 개인용 데스크톱·웹 루트의 기본 진입점, 빌드, 배포는 바꾸지 않는다. 기준 계약은 `docs/prd/PRD-5-live.md` §3·§5이며, 이 환경은 Node.js 26.x ESM, 단일 프로세스, HTTPS 루프백, SQLite로 동작한다.

데스크톱 변경 조회(PRD-124)는 관리자 전용 `GET /api/management/clients?desktopChange=version|profile|terminal|microphone|incomparable`으로 사용한다. 같은 바인딩과 같은 OS의 최근 승인 보고 두 건을 비교하며 중지·지연 보고도 포함한다. `version`(메타데이터 포함 버전 문자열), `profile`, `terminalExcluded`, `microphoneExcluded`의 차이를 구분하고, 보고가 부족하거나 OS가 다르면 `incomparable`로 본다. 다른 필터는 함께 교집합으로 적용되며, 이 결과는 설치 성공이나 현재 권한 상태를 뜻하지 않는다.

배치 빌드 조회(PRD-125)는 관리자이자 생성자인 경우에만 `GET /api/management/report-watch-batches/:operationId`에 `X-Rete-Watch-Builds: 1` 헤더를 붙여 사용한다. 요청 시 모든 대상이 다시 검증되며, `X-Rete-Watch-Attempts` 또는 `X-Rete-Watch-Follow-Up` 헤더와 함께 쓸 수 없다. 응답에는 `followUp`과 `builds`(`id`, nullable `build`)가 포함되고, 현재 빌드는 원래 값이 아니라 최신 보고 기준이며 시퀀스가 같을 때만 원래 보고와 같다. 이 조회는 업데이트 성공 여부를 뜻하지 않으며, 기존 정산과 감사 외에는 쓰기를 하지 않는다.

보고 인증서 조회(PRD-126)는 관리자 전용 `GET /api/management/clients/:id`에 `X-Rete-Report-Certificate: 1` 헤더를 붙여 사용한다. 응답의 `reportCertificate`는 마지막으로 승인된 기기 mTLS 보고의 인증서 정보가 없으면 `null`, 있으면 `receivedAt`, `expiresAt`, `asOf`를 포함한다. 만료 30일 전부터 경고하며, 이 인증서는 관리자나 릴레이 인증서가 아니고 자동 갱신되지 않으며 현재 신뢰 상태를 뜻하지 않는다.

조직 관리자 기기 상세에서 보고 인증서를 조회하면 **등록 세대 · 보고 순번**(PRD-253)을 대조한다. 현재 등록 세대와 최신 수락 보고의 순번이 모두 양의 안전 정수이고, 인증서 관측·최신 수락 보고·기기 상세의 마지막 보고 수신 시각이 모두 유효하고 일치할 때 `N세대 · 순번 M`을 표시한다. 인증서 기록이 있어도 대조 조건이 충족되지 않으면 **대조 불가**, 기록이 없으면 **미수집**으로 표시한다. 이 결과는 마지막 수락 보고의 근거이며 현재 인증서 신뢰·폐기 상태나 교체 성공 여부는 별도로 확인해야 한다.

서버는 보고를 수락하기 직전 저장된 설치본의 결속·순번·수신 시각과 인증서 관측값(정확한 만료 시각 포함)을 다시 확인한다. 인증서 관측 없이 처리되는 내부 보고는 관측 기록이 없어야 한다. 재검사에서 기대값과 다르면 보고 전체를 롤백하고 `503 unavailable`을 반환한다.

후속 재확인(PRD-129)은 원래 관리자이면서 전체 현재 범위를 가진 경우에만 `POST /api/management/report-watch-batches/:parentOperationId/retries`로 요청한다. 관리자의 감사 기록에 남은 후속 조회 시각(`asOf`)으로부터 120초 이내에 대상 부분집합이 바뀌지 않은 경우에만 요청할 수 있다. 부모 관찰이 끝난 뒤 기기 보고가 없어야 하며, 한 번도 보고하지 않은 기기도 선택할 수 있다. 서버에 15분짜리 새 관찰을 원자적으로 만들고 명령은 보내지 않는다. 복구 시에는 같은 `operationId`와 동일한 본문을 다시 보내며, 관리 콘솔(PRD-130)은 바뀌지 않은 재확인에 대해 준비와 확인을 명시적으로 거친 뒤 요청하고 응답을 잃으면 자식 작업 ID로 GET 조회하며 자동으로 재전송하지 않는다.

새 일괄 재확인(PRD-234)은 원래 보고 대기가 취소·만료·중단됐더라도 설치본의 점유·감사 기록으로 시작 전 종료를 확인할 수 없으면 차단된다. 관리자는 **설치본 시도 조회**에서 해당 작업의 시도와 예정 보고 순번을 확인하고, 설치본의 마지막 온전한 현장 저널 및 서버의 최근 수락 보고 순번과 수동으로 대조한다. 결과가 불확실하면 다시 실행하지 않는다. 서버에 점유와 감사 기록이 모두 없으면 기존 조건으로 재확인을 허용한다. 백업 복구 등으로 두 기록이 모두 유실된 경우 서버는 실제로 점유가 없었던 경우와 구분할 수 없다.

기능 상태 스냅샷([PRD-138 인수 기준](../../docs/prd/PRD-138-feature-acceptance.md))은 `config.featureSnapshot`에 지정한 절대 경로의 `feature-status.json`을 읽는 선택 기능이다. 파일은 UTF-8 기준 최대 4096바이트이며 `tests/feature-status.example.json`의 형식과 일치해야 한다. 스냅샷의 `id`·`generation`·`os`는 기기 값과 같고 `version`은 `client/package.json`의 현재 버전과 같아야 한다. `0.5.7`은 합성 예시 값이다. `featureSnapshot`은 `features`, `desktopManifest`, `frontendManifest` 중 어느 것과도 함께 설정할 수 없다. 스냅샷은 신뢰하는 디렉터리에서 원자적 교체로 기록한다. 초기 스냅샷 로드에 실패하면 시작을 멈추고, 이후 주기의 유효하지 않은 스냅샷은 시퀀스(sequence)를 소비하지 않고 해당 주기만 건너뛴다. 이 기능은 라이브 OS 권한 측정을 하지 않으며 현재 OS 권한 상태를 뜻하지 않는다.

관리자 변경 알림(PRD-141)을 켠 동안 `/me`의 `queueEscalationSupported`가 `true`이면 `GET /api/management/site-review-queue`에 `X-Rete-Queue-Escalation: 1`과 `X-Rete-Queue-Changes: 1`을 각각 한 번 보낸다. 공유 관측을 요청하지 않은 조회는 관측이나 단계 감사를 기록하지 않는다. 외부 발송과 시스템 알림은 없다.

관리자 사업장 검토 이력(PRD-142)을 조회하려면 `/api/management/site-reviews/:id`의 `GET`·`POST` 요청에 `X-Rete-Review-History: 1` 헤더를 붙인다. 응답에는 현재 근거에 해당하는 최근 공유 관측 회차의 단계별 이력과 진단 확인·담당 인수 시각이 함께 표시된다. 이력을 요청했지만 해당 기록이 없으면 `history`는 `null`이고, 헤더를 보내지 않으면 응답에서 `history` 필드가 생략된다. 새 관측을 시작하지 않으며 외부 발송이나 SLA 보장은 없다. 활성 관측이 제거되면 최종 감사 누락이나 전체 회차 삭제 여부는 탐지할 수 없다.

배치 재확인(PRD-128)은 관리자가 만료·중단·취소된 기기 중 보고가 지연·장기 미보고·미보고 상태이고 이후 보고가 없는 대상을 수동으로 선택해 확인하는 기능이다. 원래 감사된 후속 조회 GET을 다시 실행해 변경된 증거를 비교하며, 재시도나 명령 실행은 하지 않는다.

보고 버전 대조(PRD-145)는 작업을 시작한 관리자 본인만 `GET /api/management/report-watch-batches/:operationId`에 `X-Rete-Watch-Versions: 1` 헤더를 단독으로 보내 사용한다. 시작 기준 순번과 최신 수락 보고의 버전을 비교하며, 최근 20건을 초과하거나 재결속으로 시작 기준이 없으면 버전을 추정하지 않는다. 이 결과는 설치 성공 여부의 판정이 아니다.

사전 점검 변화 조회(PRD-140)는 관리자 전용 `GET /api/management/clients?preflightChange=space|windows|macos|linux|restart|incomparable`으로 사용한다. 현재 결속에서 같은 OS의 연속된 최근 승인 보고 두 건을 수신 시각이 역행하지 않는 경우에만 비교하며, `space` 비교에는 `requiredMiB`를 포함한다. `restart`는 최신 macOS 보고의 화면·입력 재시작 필요 여부를 다른 항목과 독립적으로 판단한다. 중지·지연 보고도 이력에 포함되며, 이 결과는 현재 권한 상태를 뜻하지 않는다.

사전 점검 이력(PRD-139)은 관리자 전용 `GET /api/management/clients/:id`에 `X-Rete-Preflight-History: 1` 헤더를 붙여 사용한다. 응답의 `preflightHistory`에는 현재 바인딩에서 서버가 수락한 최근 보고가 최대 20건까지 담긴다. 첫 보고 전이나 기기 이동 후 새 보고가 수락되기 전에는 빈 배열(`[]`)이다. 점검 증거가 없는 보고도 이력에 포함되며 해당 항목의 `preflight`만 `null`이다. 같은 OS의 연속된 점검끼리만 변화를 비교하며, 이력 조회는 OS 권한을 요청하거나 변경하지 않는다.

계획 자산 등록 예외(PRD-132)는 관리 콘솔의 등록 예외 버튼에서 사유를 입력해 저장하면 현재 관리자에게 소유권이 귀속되고 재시도 상태를 확인하며 예외를 해제할 수 있는 기능이다. 관리자 전용 `GET`·`POST /api/management/enrollment-exceptions/:id`를 사용하고 충돌 시 최신 상태를 새로 고쳐 다시 시도한다. 등록, 일정 예약, 자격 증명 발급, 기기 변경은 수행하지 않는다.

등록 예외 감사·담당자 대조(PRD-239)는 예외 저장·인수·해제와 담당자 무효화 시 변경 결과와 새 감사 행을 같은 트랜잭션에서 확인한다. 저장이나 대조에 실패하면 롤백하며, 이력이나 담당별 목록의 조회 감사에 실패하면 조회 결과 대신 `503 unavailable`을 반환한다. 오류가 해소되면 예외 상세와 필요한 이력 또는 목록을 다시 조회하고, 현재 담당자·상태·리비전을 수동으로 확인한 뒤 여전히 필요한 변경만 최신 리비전으로 다시 요청한다. 로컬 대조 범위는 해당 처리의 변경 결과와 새 감사 행이다. 과거 감사의 진위와 완전성을 독립적으로 검증하려면 별도로 보관한 증거가 필요하며, 실제 현장 설치·등록 결과는 설치본에서 별도로 확인한다.

기능 비교(PRD-137)는 관리자 상세 화면에서 최신 기능 보고를 바로 이전 데스크톱 빌드 보고와 비교하지만 동시에 수집된 증거를 뜻하지 않는다. 같은 OS·버전·프로필과 연속된 보고 순서인 경우에만 비교하며 컨트롤러 호스트 누락은 예상된 결과다. 설치 신원이나 권한을 증명하지 않는다.

현장 복구 대기열(PRD-136)은 현재 관리자만 `GET /api/management/field-recovery-queue`로 조회하며, 중단된 설치만 대상으로 한다. `q`, `site`, `state`(`all`·`none`·`pending`·`confirmed`) 필터를 지원하고 페이지당 20건씩 조회하며, 상태별 집계는 상태 필터 적용 전 기준이다. 접근 차단을 보장하지 않으며 명령은 보내지 않는다.

현장 복구(PRD-135)는 현재 중지된 설치를 관리자 전용 `GET`·`POST /api/management/field-recoveries/:id`로 다루며, 명시적인 수동 복구 요청 뒤 실제 물리 복구 확인을 기록한다. 기기에 명령을 보내지 않고 접근 차단을 보장하지 않으며 자동으로 재개하지 않는다. 복구 후 새 중지나 재개는 별도로 처리한다.

계획 자산 등록 예외 이력(PRD-134)은 관리자 전용 `GET /api/management/enrollment-exception-history/:id`로 현재 계획 자산의 최근 저장·인수·해제·무효화 이벤트 20건을 삽입 역순으로 조회한다. 탈퇴한 관리자의 행위자 신원은 숨기고, 상세가 변경되면 새로 고쳐 조회하며 자격 증명은 포함하지 않는다.

등록 예외 검토(PRD-133)는 관리자 전용 `GET /api/management/onboarding`에서 `stage=planned`와 명시적인 `collection`을 지정하고 선택적으로 `exception=all|none|blocked|ready|scheduled|mine` 필터를 함께 사용한다. 다른 검토 조건과 예외 필터가 함께 오면 교집합만 반환하며, 상태별 개수는 예외 필터를 적용하기 전에 조건에 맞는 계획 자산 전체를 기준으로 집계하고 `mine`은 그 부분집합이다. 기기 작업은 수행하지 않는다.

사유별 조회(PRD-194)를 지원하는 관리자 세션에는 `/api/management/me`가 `onboardingExceptionSupported: true`와 함께 `onboardingReasonSupported: true`를 반환한다. 예를 들어 `GET /api/management/onboarding?stage=planned&collection=all&exception=mine&reason=network`로 내 담당 네트워크 예외를 조회한다. `reason`은 `identity|approval|network|installation|other` 중 하나이며, `stage=planned`, 명시적인 `collection`, `exception=all|blocked|ready|scheduled|mine`과 함께 지정한다. 빈 값, 중복 키, 잘못된 값이나 조합은 `400 invalid-query`다. 다음 페이지에는 같은 조건과 커서를 보내며, 사유를 추가·변경·삭제하면 첫 페이지부터 다시 조회한다.

담당별 조회(PRD-238)는 같은 관리자 세션에 `onboardingOwnershipSupported: true`를 반환한다. `stage=planned`, 명시적인 `collection`, `exception=all|blocked|ready|scheduled`와 함께 `ownership=mine|others`를 지정한다. 예를 들어 `GET /api/management/onboarding?stage=planned&collection=all&exception=ready&reason=network&ownership=others`로 다른 담당자의 재시도 준비 상태인 네트워크 예외를 조회한다. 기존 `exception=mine`은 `ownership` 없이 계속 사용할 수 있다. `exception=mine|none`과 `ownership`을 함께 쓰거나 빈 값, 중복 키, 잘못된 값을 보내면 `400 invalid-query`다.

담당별 조회는 예외가 설정된 자산에 사유와 담당 조건을 적용한 뒤, `exception` 상태 필터 적용 전에 `exceptionCounts`를 집계한다. `none`은 0이고, `mine`은 `ownership=mine`일 때 `active`와 같으며 `ownership=others`일 때 0이다. 기존 `counts`는 유지한다. 응답 최상위 `ownership`은 요청에 지정했을 때만 반환한다. 다음 페이지에는 같은 조건과 커서를 보내고 담당 조건을 바꾸면 첫 페이지부터 다시 조회한다. 기존 조회 감사는 유지되며, 등록·담당 변경·재실행은 수행하지 않는다.

사유를 지정하면 응답 최상위에 요청한 `reason`을 반환하고 해당 사유가 설정된 행만 포함한다. 기존 `counts`는 유지된다. `exceptionCounts`는 검색·사업장·수집·승인·사유 조건을 적용한 뒤 예외 상태나 담당 필터를 적용하기 전에 집계하므로 `none`은 0이다. `total`은 모든 조건의 교집합 건수다. 성공한 예외 조회는 기존 감사에 조회자, 예외 필터, 최종 일치 건수와 해당 페이지 반환 건수를 기록한다. 사유를 생략하면 기존 응답 형식을 사용한다.

재확인 연결(PRD-131)은 관리자가 `재확인 이력` 버튼으로 직계 부모와 자식 작업 사이를 이동하는 기능이다. `X-Rete-Watch-Links: 1` 헤더를 붙여 `GET /api/management/report-watch-batches/:operationId`를 호출하며, 원래 작성자의 기존 범위와 연결된 모든 대상에 대한 접근 범위를 모두 충족해야 한다. 각 조회는 감사 기록에 남고, 새 관찰이나 재확인 작업은 만들지 않는다.

일괄 확인 조회와 신규 재확인 연결(PRD-235)은 커밋 직전에 같은 트랜잭션에서 새로 기록한 감사 행과 재확인 연결 행이 저장하려던 값과 일치하는지 다시 확인한다. 행이 사라지거나 값이 달라지면 전체 트랜잭션을 롤백하고 요청은 실패한다. 실패 시 기존 작업 ID로 조회한 뒤 작업 상태와 재확인 이력을 수동으로 대조한다. 외부 감사 체크포인트는 지원하지 않는다.

보고 인증서 상태 조회(PRD-127)는 관리자 전용 `GET /api/management/clients?certificateState=expired|soon|later|unknown|missing`으로 사용한다. 마지막으로 승인된 mTLS 보고의 인증서를 기준으로 첫 `asOf` 이전 또는 같은 시각 만료는 `expired`, 이후 30일 이내(포함)는 `soon`, 그 이후는 `later`, 시계가 거꾸로면 `unknown`, 증거가 없으면 `missing`이며 중지·지연 보고도 포함한다. 전체 결과 선택은 `selectionCursor`로 원래 `asOf`에 고정되고, 이는 현재 신뢰 상태를 뜻하지 않는다.

## 1. 구성 요소와 경로

| 구성 | 위치 | 실행/산출 (별도 표시 없으면 저장소 루트) |
|---|---|---|
| 인증 (W1) | `integration/management/auth.mjs` | `server.mjs`가 불러 쓴다 |
| 등록부 (W2) | `integration/management/registry.mjs` | `server.mjs`가 불러 쓴다 |
| 서버 (W3) | `integration/management/server.mjs` | `node integration/management/server.mjs CONFIG` |
| 관리 화면 (W4) | `client/management/build.mjs` | `node management/build.mjs OUT` (client에서 실행) |
| 보고 도구 (W5) | `integration/management/report.mjs` | `node integration/management/report.mjs CONFIG --init --once` (최초), `node integration/management/report.mjs CONFIG` (주기), `node integration/management/report.mjs CONFIG --once` (후속 단발) |
| 시험 파일 생성 | `integration/management/tests/setup.py` | `python3 integration/management/tests/setup.py NEW_ABSOLUTE_DIRECTORY` |
| 시험용 OIDC 공급자 (W6) | `integration/management/tests/provider/provider.mjs` | `node integration/management/tests/provider/provider.mjs CONFIG` (저장소 루트에서 실행) |
| 인수 시험 (W7) | `integration/management/tests/acceptance/check.py` | `python3 integration/management/tests/acceptance/check.py --config FILE --output DIR --chrome` (저장소 루트, 이미 기동한 서버 사용) |

인증서, 키, 비밀, DB, 빌드 산출물은 저장소 밖 별도 경로에 둔다. 설정 파일의 모든 파일 경로는 절대 경로다. OIDC 클라이언트 자격 증명은 저장소 밖 소유자 전용 설정 파일(0600)에 둔다. 비밀을 명령줄이나 로그에 남기지 않는다.

## 2. 호스트·포트 결정

- 로컬 시험은 콘솔 `console.localhost`, 시험 IdP `localhost`, 보고 `127.0.0.1`을 사용한다. 실제 연동 시 관리자가 구성한 신뢰된 HTTPS issuer를 사용한다. 콘솔과 issuer는 반드시 서로 다른 호스트를 사용해야 한다.
- 브라우저 포트(예: 9443)와 보고 포트(예: 9444)는 서로 다른 TLS 포트다. 브라우저 포트는 클라이언트 인증서를 요구하지 않고, 보고 포트는 지정한 `deviceCa`로 mTLS를 강제한다.
- 일반 상태 보고 `POST /api/management/reports`에도 점유·준비 요청과 같은 헤더 제한을 적용한다(PRD-249). `Cookie`, `Authorization`, `Origin` 헤더는 모두 생략한다. 빈 값을 포함해 하나라도 있으면 서버가 본문을 읽기 전에 `403 forbidden`을 반환한다.
- 로컬 시험 리스너는 `127.0.0.1`에만 바인딩한다. 포트만 다른 같은 호스트에 개인 서비스와 콘솔을 두지 않는다.
- 루프백 이름 해석과 시험 인증서 신뢰는 시험 프로필에만 한정한다. 시스템 전체 인증서 저장소를 바꾸지 않는다.
- TLS 검증을 전체 해제하지 않는다. 서버(브라우저·보고)와 보고 도구 모두 지정 CA로 검증한다. W1은 `oidc.ca`를 사용하며, W3 기동 전 환경변수 `NODE_EXTRA_CA_CERTS`를 그 IdP CA 파일로 지정하는 구성을 허용한다.

## 3. 설정 파일 스키마

### 3.1 서버 설정 (`CONFIG`)

아래는 필드 의미를 보여 주는 합성 예시이며 실제 비밀·운영 인증서가 아니다.

```json
{
  "origin": "https://console.localhost:9443",
  "reportPort": 9444,
  "tls": {
    "cert": "/private/server.pem",
    "key": "/private/server.key",
    "deviceCa": "/private/devices.pem"
  },
  "db": "/private/fleet.sqlite",
  "ui": "/private/console",
  "organization": { "id": "a", "label": "가온" },
  "oidc": {
    "issuer": "https://localhost:9445",
    "ca": "/private/idp-ca.pem",
    "clientId": "test-console",
    "clientSecret": "example-only"
  },
  "sites": [{ "id": "s1", "label": "서울" }],
  "members": [
    {
      "issuer": "https://localhost:9445",
      "subject": "u1",
      "id": "m1",
      "label": "관리자",
      "role": "admin",
      "sites": ["s1"]
    }
  ],
  "devices": [
    {
      "id": "pc1",
      "name": "업무 PC",
      "site": "s1",
      "fingerprint": "<인증서 DER의 SHA256 64자 소문자 16진수>",
      "generation": 1
    }
  ],
  "plannedAssets": [
    { "id": "asset-1", "site": "s1", "name": "업무 PC" }
  ]
}
```

| 필드 | 규칙 |
|---|---|
| `origin` | 콘솔의 HTTPS 전체 출처. OIDC `redirectUri`는 `origin + /auth/callback`이다. |
| `reportPort` | 보고 전용 TLS 포트. 브라우저 포트와 달라야 한다. |
| `tls.cert`, `tls.key` | 공용 서버 인증서와 개인 키의 절대 경로. 시험 인증서 SAN은 DNS `console.localhost`와 IP `127.0.0.1`을 모두 포함한다. |
| `tls.deviceCa` | 보고 포트 mTLS가 신뢰하는 기기 인증서 CA. |
| `db`, `ui` | SQLite 파일과 정적 콘솔 빌드 디렉터리 절대 경로. |
| `organization` | 조직 ID와 표시 이름. 설치당 조직은 한 곳이다. |
| `oidc.issuer`, `oidc.ca`, `oidc.clientId`, `oidc.clientSecret` | issuer·subject 쌍을 비교한다. `client_secret_basic`, `scope=openid`을 사용한다. |
| `sites` | 사업장 ID·표시 이름. |
| `members` | `issuer`·`subject`·`id`·`label`·`role`·`sites`. `id`는 ASCII 영숫자·밑줄·하이픈 1~64자, `role`은 `admin` 또는 `viewer`다. 회원 중복, issuer 불일치, 잘못된 참조·역할은 기동 시 거부한다. |
| `devices` | `id`(같은 문자 규칙), `name`, `site`, `fingerprint`(인증서 DER의 SHA256 64자 소문자 16진수), `generation`(양의 정수). 승인 설치본은 최초 보고 전에도 표시된다. |
| `plannedAssets` | 선택 배열. 각 항목은 정확히 `id`, `site`, `name`을 가진다. `id`는 위와 같은 문자 규칙을 따르며 대소문자를 구분한다. `site`는 설정된 사업장 ID와 정확히 일치해야 하며 `name`은 공백만으로 구성할 수 없다. 중복 ID 및 설정이나 DB에 남아 있는 등록 ID(퇴역 포함)와의 충돌은 기동 시 거부한다. |

- 관리자(`admin`)는 모든 사업장을 읽고, 조회자(`viewer`)는 명시한 사업장만 읽는다.
- 조회 권한은 원격 제어·입력·파일 전송 권한을 부여하지 않는다.
- 미보고 OS·버전은 `unknown`·미보고로 표시한다. 그룹은 조회 가능한 사업장에서 현재 쓰는 분류를 반환한다.
- 관리자 `GET /api/management/group-health`의 `featureCounts`는 사업장·그룹에 속한 현재 활성 기기의 최신 보고를 기능별로 집계한다. `terminal`, `clipboard.text-image`, `core.host` 각각에 `available`, `not-included`, `policy-blocked`, `permission-required`, `not-applicable`, `unknown` 건수를 반환한다. 미보고 또는 최신 보고에 값이 없는 기능은 `unknown`이며, `not-applicable`은 호스트 기능에만 적용한다. 집계 중 현재 결속을 확인할 수 없는 기기가 있으면 503을 반환한다. 이 값은 실제 사용 가능성이나 접속 권한을 보증하지 않는다.
- 관리자가 `GET /api/management/clients/:id`에 `X-Rete-Policy-Observation: 1`과 `X-Rete-Policy-History: 1`을 각각 한 번 보내면 조건을 충족하는 현재 결속의 `device.policyHistory`를 받는다. 이력 헤더 단독 사용, 중복 또는 잘못된 값은 `400 invalid-query`, 조회자의 이력 요청은 `403 forbidden`이다. 관측 헤더만 보내면 기존 `policyEvidence` 상세가 적용된다.
- 이력은 `recentReports`와 같은 순번·길이·순서로 최근 수락 보고 최대 20건을 반환한다. 각 원소는 `sequence`와 `observation`만 담는다. 관측은 `terminal`과 `clipboard.text-image` 중 보고된 모듈별 `version`, `local`, `effective`를 담는다. 미보고, 기존 DB 이행 또는 재구성으로 관측 원본이 없는 행은 `null`이다. 최신 행이 `null`이어도 현재 근거로 소급 채우지 않는다.
- 보고 정지·수집 장애·비정상 보고 상태·미보고이거나 현재 수신 시각이 유효하지 않거나 응답 기준 시각보다 미래이면 이력 필드를 생략한다. 선택된 관측이 손상되었거나 최신 행의 순번·수신 시각이 현재 설치본과 다르거나 최신 비어 있지 않은 관측이 현재 정책 근거의 모듈·값과 다르면 `503 unavailable`이다. 과거 값은 당시 수신 기록이며 정책 발행·집행이나 사용 허용을 증명하지 않는다.
- 관리자는 `GET /api/management/clients?policyReport=terminal:lower`처럼 `policyReport=<모듈>:<조건>`을 한 번 지정해 보고 변화를 찾을 수 있다. 모듈은 `terminal`, `clipboard.text-image` 중 하나다. `lower`는 유효값과 관계없이 최신 보고의 정책 버전이 직전보다 낮을 때, `changed`는 버전이 같고 유효값이 달라졌을 때 일치한다. 버전이 상승했거나 버전과 유효값이 모두 같으면 두 조건에 해당하지 않는다.
- 비교에는 현재 결속의 최신 두 수락 보고를 사용한다. 두 보고에 해당 모듈이 있어야 하며 순번은 연속이고 수신 시각은 역행하지 않아야 한다. 미보고, 한 건만 수신, 관측 누락, 순번 건너뜀, 시각 역행, 지연, 보고 정지, 수집 장애, 미래 수신 등으로 비교할 수 없으면 `incomparable`이다. 기존 `unknown`은 현재 정책값을 확인할 수 없는 경우다. 이행 과정에서 이력 관측이 SQL NULL이면 과거 보고나 현재 근거로 채우지 않는다. 비교 적격 기기의 최신 두 이력이나 현재 관측이 손상되었거나 최신 이력의 순번·수신 시각이 현재 설치본과 다르면 `503 unavailable`이다.
- 변화 필터는 기존 목록 조건과 교집합을 취한다. 응답과 각 결과 행의 `policyReport`에는 요청한 필터값이 들어가며 `planned`는 0이다. 관측 원문·정책 버전·순번은 위 상세 이력으로 확인한다. 다음 페이지에는 동일한 필터와 커서를 보낸다. 최신 근거 순번이나 현재 비교 적격성이 바뀌어 스냅샷이 달라지면 `400 cursor-expired`이므로 첫 페이지부터 다시 조회한다. 빈 값, 중복 또는 잘못된 조건은 `400 invalid-query`, 조회자 요청은 `403 forbidden`이다. 변화 필터는 관리자 목록에서 제공한다.
- 관리자 기기 상세의 `device.featureHistory`는 현재 결속의 최근 수락 보고 최대 20건 중 기능을 보고한 건의 `sequence`와 `modules`를 최신 순으로 반환한다. 과거 데이터는 소급 채우지 않으며 근거가 없으면 필드를 생략한다. 일반 멤버는 기존 최신 기능 정보를 계속 조회할 수 있다.
- 관리자 기능 이력(PRD-249)은 새로고침 중 숨긴다. 모듈별로 비교 가능한 보고 두 건의 순번 차이가 2 이상이면 **순번 공백**에 해당 비교 쌍 수를 표시한다. 최근 관측 변경의 이전·이후 순번은 양 끝에서 보고된 값의 차이를 보여준다. 공백 중 상태나 변경 시점은 알 수 없으며, 실제 OS 권한과 기능 동작은 현장에서 별도로 확인한다.
- `reportStates`는 보고 정지·수집 장애 기기도 포함해 기기 목록의 `reportState` 그대로 `normal`, `delayed`, `long-unreported`, `never-reported`, `pending`을 집계한다. 각 기능의 상태 분포와 `reportStates`의 합계는 각각 `total`이다.
- 목록의 `planned`는 조회 권한이 있는 사업장에서 정확한 `site` 필터와 `q` 검색을 만족하는 설치 예정 자산 수다. 검색은 양끝 공백을 제거하고 NFC 정규화 및 소문자 변환 후 ID 또는 이름의 부분 일치를 확인한다. 이름이 같아도 ID별로 세며 이름이나 제어 코드로 병합하지 않는다.
- 예정 자산에는 그룹과 OS가 없으므로 `group` 또는 `os` 필터가 있으면 `planned`는 0이다. `status`, 정렬, 페이지 크기, 커서는 예정 건수에 영향을 주지 않는다. 설정을 생략하거나 빈 배열을 지정하면 0이다.
- 예정 자산은 등록 목록의 `total`, `items`, 보고 상태별 집계에 포함되지 않는다. 예정 ID의 상세 조회는 404이며 보고는 등록 승인 요건을 그대로 적용해 거부한다. 예정 자산 설정 자체는 설치본 등록이나 DB 저장을 수행하지 않는다.
- 관리자 `GET /api/management/clients`의 `assignmentGap`은 `group`(그룹이 `null`), `owner`(담당자가 `null`), `tags`(태그가 빈 배열), `any`(세 조건 중 하나 이상)를 지원한다. 중복·빈 값·그 외 값은 400, 일반 멤버의 유효한 필터 요청은 403이다.
- 배정 누락 필터는 사업장·그룹·검색·OS와 교집합을 취하고 보고 모드·기능·버전·상태 집계 전에 적용한다. 특정 그룹과 `assignmentGap=group`을 함께 지정하면 기기 결과는 0건이다. 필터를 지정한 응답만 최상위 `assignmentGap`을 반환하며 `planned`는 0이다. 다음 페이지는 동일한 필터와 조회 스냅샷을 요구한다.
- 관리자·조회자 `GET /api/management/clients`는 목표 버전 설정과 무관하게 `versionSource=desktop|other|unreported`를 지원한다. 각각 현재 보고의 검증된 데스크톱 파일 근거, 해당 근거 없는 보고, 미보고를 뜻한다. 빈 값·중복·기타 값은 400이고 현재 데스크톱 근거가 모순되면 503이다. 파일 근거만으로 실제 설치나 실행 상태를 증명할 수 없다.
- 각 행은 `versionSource`를 반환한다. `versionSourceCounts`는 기존 검색·범위·OS·배정·정책 조건을 적용한 뒤 출처를 고르기 전 집계다. `reportModeCounts`는 출처 적용 후 집계한다. 출처를 지정하면 응답 최상위에도 `versionSource`가 포함되고 `planned`는 0이다. 다음 페이지는 출처 조건과 집계 대상이 동일해야 한다.
- 관리자 `POST /api/management/preflight-preview`에 `X-Rete-Version-Evidence: 1`을 한 번 보내면 각 행에 `versionEvidence`가 추가된다. 요청 본문은 그대로이며 빈 값, 중복, 기타 값은 400 `invalid-preflight-preview`다.
- `versionEvidence`는 `source`, `version`, `target`, `state`, `receivedAt`을 담는다. 마지막 수락 보고의 출처는 `desktop` 또는 `other`다. 상태는 목표와 비교한 `below` 또는 `met`이며 목표가 없으면 `unconfigured`다. 미보고는 `unreported`와 `unknown`을 반환하고 나머지 세 필드는 `null`이다. 정지·장애·지연·미래 시각에도 마지막 수락 보고 값은 유지된다. 손상된 데스크톱 근거는 503이다. 버전 근거는 설치 실행이나 접속을 허가하지 않는다.

#### 최대 120대 설치 전 점검과 후속 조회 (PRD-216)

관리자 `POST /api/management/preflight-preview`만 요청당 고유 기기 1~120대를 허용한다. 121대는 `400 invalid-preflight-preview`로 거부한다. 32 KiB 본문 제한과 권한·세대·선택 검증은 기존대로 적용한다. 정책 미리보기, 편집, 작업 발행 등 다른 API의 상한과 개인 모드는 그대로다.

관리 콘솔은 선택한 대상 전체를 선택 순서대로 단일 요청에 보낸다. 후속 조회도 최초 대상과 순서를 유지하며 최초 제외 대상과 단계 배정을 고정한다. 예를 들어 120대 중 8대를 제외하고 나머지 112대의 OS·아키텍처·목표 버전이 같으면 5대, 20대, 40대, 47대 순으로 검토한다.

구 서버의 설치 전 점검은 요청당 최대 100대다. 101~120대를 한 번에 조회하려면 PRD-216을 지원하는 서버가 필요하다. 점검과 후속 조회는 보고 근거를 검토하는 기능이다. 실제 배포·설치를 실행하거나 호환성·서명을 검증하거나 다음 단계로 자동 확대하지 않는다.

#### 시험군 목표 재보고와 후속 후보 (PRD-217)

최초 후속 조회 후보를 OS·아키텍처·목표 버전별로 대조한다. 각 그룹의 0단계 시험군에서 목표 충족(`met`)으로 확인되지 않은 기기를 세고, 한 대라도 있으면 해당 그룹을 부족 그룹으로 집계한다. 해당 그룹의 1~3단계 후보는 각자의 목표 충족 여부와 관계없이 모두 영향받는 후속 후보에 포함한다. 전체 후보를 기준으로 집계하며, 시험군 미충족과 영향받는 후속 후보 필터는 기존 단계·상태 필터와 교집합으로 적용한다. 빈 결과나 잘못된 후보 구성은 대조 불가로 표시한다.

120대 중 최초 점검에서 8대를 제외하고 나머지 112대가 한 그룹이면 시험군은 5대다. 4대가 목표를 충족하고 1대가 재보고 대기 중이면 부족 그룹 1개, 시험군 미충족 1대, 후속 후보 107대로 표시한다. 다음 조회에서 마지막 시험군 기기도 목표 충족으로 확인되면 세 집계가 모두 0이 된다.

대조는 기존 후속 조회 응답을 사용하며 추가 요청이나 저장 없이 콘솔에서 계산한다. 이 결과로 설치 실패, 실제 배포 중단 또는 확대 승인 여부를 판단할 수 없다. 설치·중단·재시도·승인은 실행하지 않으며 개인 모드에는 적용하지 않는다. 실제 15분 게이트, 설치 결과, 자동 중단 검증은 별도다.

단계별 확인(PRD-240)은 최초 후보 전체를 OS·보고 도구 아키텍처·목표 버전별로 나눈 뒤, 각 그룹에서 목표 충족 대수가 기준에 못 미치거나 미확인 기기가 남은 첫 단계를 찾는다. 그 단계의 목표 미충족·미확인 기기를 우선 확인하고, 같은 그룹의 이후 단계 기기는 모두 영향받는 후보로 본다. 앞 단계에 확인할 기기가 없다면, 112대 그룹에서 20대 단계의 19/20은 수치 부족으로 이후 후보 87대에 영향을 준다. 40대 단계의 39/40은 나머지 한 대가 목표 미달이면 수치 부족이 없지만, 재보고 대기 중이면 추가 확인이 필요하다. 이 대조로 실제 설치 성공·실패율, 서명, 15분 기준 충족 또는 확대 승인 여부를 판단할 수 없다.

#### OIDC 조직 관리자 다중 인증(MFA)

서버 설정 `server.json`의 `oidc.requireAdminMfa`를 `true`로 설정하고 서버를 재시작하면 등록된 관리자에게 MFA를 요구한다. 생략하거나 `false`로 설정하면 기존 로그인 방식을 유지한다. `null`, 문자열 `"true"` 등 JSON 불리언 이외의 값은 서버 기동 시 거부한다.

MFA는 IdP가 수행한다. 콘솔은 서명과 신원을 검증한 ID 토큰의 `amr` 배열에 소문자 `mfa`가 정확히 포함돼야 관리자 로그인을 허용한다. 모든 원소는 공백·제어 문자·서식 문자가 없는 비어 있지 않은 문자열이어야 한다. 근거가 없거나 형식이 잘못되면 로그인을 거부한다. `["pwd", "otp"]`만으로는 통과할 수 없다. [OpenID Connect Core의 ID 토큰 클레임](https://openid.net/specs/openid-connect-core-1_0.html#IDToken)과 [RFC 8176의 인증 방식 값](https://www.rfc-editor.org/rfc/rfc8176.html#section-2)을 참고한다.

운영 적용 전 IdP가 MFA 정책을 충족한 경우에만 `mfa`를 발급하는지 확인한다. 별도로 등록한 관리자 계정으로 로그인을 시험하고 IdP 계정과 MFA 복구 절차를 확인한다. 기존 HTTPS, nonce, PKCE, 세션 쿠키 및 로그아웃 요건은 유지한다. 개인 모드, 일반 구성원 로그인, 서비스 자격 증명, 기기 mTLS에는 이 정책을 적용하지 않는다.

**로컬 인수 시험**은 4절의 절대 경로 `TEST_DIR`과 MFA 정책을 켠 서버를 사용한다. 먼저 같은 디렉터리의 `provider.json`에서 최상위 `testAdminMfa`를 생략하거나 `false`로 설정하고 시험 IdP를 기동한 뒤 저장소 루트에서 실행한다.

```sh
python3 integration/management/tests/acceptance/admin_mfa.py --config "$TEST_DIR/server.json" --expect-admin deny --chrome
```

이어서 `provider.json`에 `"testAdminMfa": true`를 설정하고 시험 IdP를 재시작한다. 이 설정은 `u1`의 서명된 ID 토큰에만 합성 근거 `"amr": ["pwd", "mfa"]`를 추가한다. 실제 MFA 절차는 수행하지 않는다.

```sh
python3 integration/management/tests/acceptance/admin_mfa.py --config "$TEST_DIR/server.json" --expect-admin allow --chrome
```

두 시험 모두 조회자 `u2`의 로그인 허용과 미가입 계정 `outsider`의 차단을 확인한다.

### 3.2 보고 도구 설정

```json
{
  "endpoint": "https://127.0.0.1:9444/api/management/reports",
  "ca": "/private/server-ca.pem",
  "cert": "/private/pc1.pem",
  "key": "/private/pc1.key",
  "id": "pc1",
  "generation": 1,
  "state": "/private/pc1-state.json"
}
```

- `endpoint`는 보고 포트의 HTTPS 전체 URL이다. `id`·`generation`은 서버 설정의 승인 기기와 일치해야 한다.
- `ca`로 서버 TLS를 검증하고, `cert`·`key`는 기기 mTLS 인증서다. `state`에는 순번이 원자적으로 기록된다.
- 기본 보고 본문은 `{id,generation,sequence,os,version}`이다. 실행 호스트의 OS와 소스 트리 `client/package.json` 버전을 읽는다. 별도 시험 도구이며 설치된 데스크톱 바이너리에 통합되거나 설치본 버전을 측정하지 않는다. 인증서 키, 사용자명, 호스트명, IP, 주소록, 제어 코드, 화면·파일은 보내지 않는다.
- 모듈별 제한 정보 전송에 별도로 동의한 경우에만 시험용 `report.json`에 `features`를 추가한다. 합성 설정 예시는 `{"profile":"controller","modules":{"terminal":"policy-blocked","core.host":"not-applicable"}}`이다. 값은 설정 작성자가 입력하며 설치된 앱의 실제 빌드, 정책, 현장 권한을 자동 확인하지 않는다. 보고 값은 원격 제어를 승인하거나 실행하지 않는다.
- `features`에는 `profile`과 `modules`만 허용한다. 프로필은 `full`, `controller`, `agent` 중 하나다. `modules`에는 `terminal`, `clipboard.text-image`, `core.host` 중 하나 이상을 지정한다. 상태는 `available`, `not-included`, `policy-blocked`, `permission-required` 중 하나다. `controller`의 `core.host`는 생략하거나 `not-applicable`만 지정할 수 있다. 잘못된 값은 순번 저장 전에 거부한다. 한 번 시작한 보고 도구는 시작 시 검증한 복사본을 사용하므로 설정을 바꾸려면 재시작한다.
- Vite 웹 빌드의 모듈 엔트리 포함 여부를 보내려면 `report.json`에 `"frontendManifest": "/절대경로/module-chunks.json"`을 추가한다. `features`와 동시에 설정할 수 없다. 보고 도구는 순번을 저장하기 전에 최대 1 MiB의 일반 파일을 UTF-8 JSON으로 한 번 읽고 스키마 버전 1과 모듈 선언을 검증한다. 파일을 바꾼 경우 재시작한다.
- 보고는 `frontendBuild`에 `profile`과 불리언 `terminal`, `clipboard`만 담는다. 두 값은 터미널과 텍스트·이미지 클립보드 엔트리의 포함 여부다. `agent`의 터미널은 헤드리스 진입점이다. 이 값으로 네이티브 앱 설치 상태, 서명, 화면 제공 여부나 원격 실행 권한을 확인할 수 없다.
- 데스크톱 빌드 근거를 보내려면 `report.json`에 `"desktopManifest": "/absolute/path/desktop-build.json"`을 추가한다. 보고 도구는 시작할 때 최대 4096바이트의 UTF-8 JSON 일반 파일을 검증한다. 실행 OS가 일치해야 하며 심링크는 거부한다. `desktopManifest`는 `features`, `frontendManifest`와 함께 설정할 수 없다.
- 주기 보고에서 재시작 없이 파일 교체를 반영하려면 `"refreshDesktopManifest": true`도 추가한다. 이 옵션은 JSON 불리언만 허용하며 `true`에는 `desktopManifest`가 필요하다. 생략하거나 `false`로 두면 시작 시 읽은 근거를 고정하므로 파일 교체 후 보고 도구를 재시작한다. 경로와 옵션 변경에도 재시작이 필요하다. 첫 보고와 `--once`, `--init --once`, `--watch-once`는 최초 검증 결과를 사용한다. `--check`는 근거 설정을 읽거나 보내지 않고 인증서 결속과 순번만 점검한다.
- 대상 바이너리의 `--print-desktop-build` 출력을 대상과 같은 디렉터리에 만든 임시 파일에 기록한다. 명령 성공과 파일 권한을 확인한 뒤 임시 파일을 `desktop-build.json`으로 원자적으로 이름 변경해 교체한다. 보고 계정에는 읽기 권한을 주고, 파일과 디렉터리의 쓰기 권한은 신뢰하는 갱신 계정으로 제한한다. 기존 파일에 직접 덮어쓰지 않는다.
- 최초 검증이 실패하면 잠금이나 순번을 만들기 전에 실행을 중단한다. 갱신을 켠 주기 보고는 두 번째 회차부터 같은 경로를 다시 검증한다. 읽기나 검증에 실패한 회차는 오류를 한 번 알리고 순번 저장과 전송을 건너뛴 뒤 평소 주기로 다시 시도한다. 복구되면 마지막으로 저장한 순번의 다음 값을 사용하며 `version`과 `desktopBuild`는 같은 파일 읽기 결과에서 가져온다. 전송 실패는 이미 저장한 순번을 소비하며, 상태 저장 실패는 보고 도구를 중단한다.
- 근거를 다시 읽는 중 취소하면 갱신 오류 안내, 대기, 순번 저장, 전송을 건너뛰고 잠금을 해제한다. 순번 저장을 시작한 뒤 취소하면 기존 순번 처리 규칙을 따른다.
- 데스크톱 빌드 근거의 두 불리언은 Cargo의 `test-no-terminal`, `test-no-mic` 제외 플래그 설정 여부다. `false`만으로 기능 포함을 확인할 수 없다. 이 파일로 실제 설치·실행, 설치본 동일성, 서명, 업데이트 성공 또는 권한을 확인할 수 없다.
- 설치 전 점검을 보내려면 `report.json`에 `"preflightProbe": {"directory": "/private", "requiredMiB": 2048}`를 추가한다. `directory`는 공간을 확인할 볼륨에 있는 기존 디렉터리의 절대 경로다. Windows에서는 예를 들어 JSON 문자열 `"C:\\ProgramData"`를 쓴다. `requiredMiB`는 1~1048576 사이의 정수다. 순번을 저장하기 전에 설정을 검증한다. `preflightProbe`는 `features`, `frontendManifest`, `desktopManifest` 중 하나와 함께 쓸 수 있다. 선택 설정을 모두 생략하면 기본 5필드만 전송한다.
- 보고 도구는 전송마다 지정 디렉터리의 가용 공간을 측정해 `preflight.space`를 `enough`, `insufficient`, `unknown` 중 하나로 보낸다. 요구 공간과 보고 도구의 아키텍처도 보낸다. Linux 세션은 `XDG_SESSION_TYPE`이 정확히 `x11` 또는 `wayland`일 때만 보고한다. 앱 권한, 서비스, 설치 범위 등 현장 확인이 필요한 항목은 `unknown`이다. 디렉터리 경로, 가용 바이트, 원본 환경변수는 전송하지 않는다.

기존 순번 상태를 쓰는 설치 전 점검 단발 실행 예시

```sh
node integration/management/report.mjs "$TEST_DIR/report.json" --once
```

### 한글 조합 키와 현장 권한 안내 (PRD-226)

- 관리자 콘솔의 기기 분류 편집(별칭·그룹·담당자·태그)과 구성원 표시 이름 검색에서 한글을 조합한다. 조합을 확정하는 Enter는 글자를 확정하며 **변경 확인**이나 **적용**을 실행하지 않는다. 조합 중 Escape는 입력기의 취소 동작을 유지하며 상위 대화상자를 닫지 않는다.
- 조합이 끝나고 키를 뗀 뒤 일반 Enter로 변경 확인 또는 검색이 동작하는지 확인한다. 기기 분류는 **변경 확인**에서 내용을 검토한 뒤 **변경 저장**으로 반영하고, 구성원 검색은 **적용** 버튼으로도 실행한다. 조합 밖의 일반 키보드 조작과 취소도 확인한다.
- 기기 상세에서 `permission-required`를 보고한 터미널(`terminal`), 텍스트·이미지 클립보드(`clipboard.text-image`), 화면(`core.host`)의 안내를 각각 확인한다. 현장 기기에서 해당 기능의 접근 권한을 확인하고, 같은 기기와 등록 세대의 새 보고가 수락되면 상세를 다시 조회한다. 최신 보고 순번이나 수신 시각을 확인하고 상태와 안내를 대조한다. 새 보고가 `available`이면 해당 권한 안내가 사라지는지 확인한다.

합성 OIDC·Chrome 320px 환경의 조합 이벤트와 합성 보고로 콘솔의 제출 차단·복귀 및 안내 갱신을 확인할 수 있다. 실제 한글 입력기의 확정·취소와 OS 권한 변경 후의 동작은 현장 환경에서 별도로 확인한다. 콘솔 안내는 보고를 바탕으로 한 조회용이며, 실제 권한 상태와 기능 실행 여부는 현장 점검이 필요하다.

### 데스크톱 빌드 기준과 직전 기능 보고 대조

1. 같은 승인 기기와 등록 세대에서 `features`를 설정한 일반 보고를 먼저 보낸다.
2. 같은 상태 파일을 유지하고, 다음 순번에는 `features`를 제거한 뒤 같은 OS와 버전의 `desktopManifest`를 설정해 보고 도구를 재시작한다. 두 종류의 근거는 각각 별도 보고로 보낸다.
3. 조직 관리자 기기 상세에서 최신 데스크톱 파일의 M2 기준 셀과 역할을 바로 직전 보고의 기능 상태와 대조한다. 행은 터미널, 텍스트·이미지 클립보드, 호스트 순이다. 역할은 호스트·제어기·에이전트로 표시한다.

현재 인증서 결속의 최신 보고와 바로 직전 보고만 쓴다. 직전 보고 또는 그 순번의 기능 이력이 없거나, 순번이 연속하지 않거나, 서버 수신 시각이 역행하거나 잘못되었거나, 두 보고의 OS 또는 버전이 정확히 일치하지 않으면 대조할 수 없다. 더 오래된 보고로 대체하지 않는다. 직전 보고에서 빠진 개별 기능은 미확인이다. M2 표에 없는 제외 조합은 기준 미확인이다.

기준에 역할이 없는데 `available`로 보고되거나, 역할이 있는데 `not-included`로 보고된 경우 차이 확인 안내를 표시한다. 기준 셀과 보고 값은 관측 근거다. 직전 프로필과 기능 값의 출처, 실제 설치본 동일성, 실행 가능 여부, 권한은 이 대조로 확인할 수 없다. 화면에서 기능을 자동 실행하지 않는다.


### 데스크톱 빌드 보고 이력

조직 관리자는 기기 상세에서 **데스크톱 빌드 보고 이력**을 펼쳐 현재 등록 결속의 최근 수락 보고를 최신순으로 최대 20건 확인한다. 각 행에 순번과 서버 수신 시각(KST)을 표시한다. 빌드 근거가 있으면 OS, 빌드 버전·프로필, 터미널·마이크 제외 플래그를 함께 표시한다. 미수집·미제공 행은 미확인으로 표시하며, 기존 보고에 빌드 근거를 소급해 채우지 않는다.

바로 직전 수락 보고와 OS가 같고 두 보고 모두 빌드 근거가 있을 때 버전·프로필·제외 설정의 변경을 표시한다. 근거가 없는 행을 건너뛰어 비교하지 않는다. 보고가 지연되거나 정지되어도 이미 수락한 이력은 조회할 수 있다. 사업장을 이동하면 같은 세대의 전송 순번은 이어지지만 새 결속의 이력은 첫 수락 보고까지 비어 있다. 등록 결속 또는 세대가 바뀌면 이전 이력은 표시하지 않는다.

이력은 서버가 수락한 보고의 빌드 근거다. 설치 성공, 실행 권한, 실제 기능 포함 또는 사용 가능 여부는 이력으로 확인할 수 없다.

관리자 API는 `GET /api/management/clients/:id` 요청에 `X-Rete-Desktop-History: 1`을 한 번 보내 이력을 요청한다. 정책 조회 헤더와 함께 사용할 수 있다. 중복 또는 다른 헤더 값은 `400 invalid-query`, 조회자의 이력 요청은 `403`이다. 응답의 `device.desktopHistory`는 `recentReports`와 같은 길이·순서·순번을 가진 `{sequence, build}` 배열이다. `build`는 `receivedAt`을 뺀 스키마 버전 1의 데스크톱 빌드 근거 또는 `null`이다. 헤더를 생략하거나 서버가 이력을 지원하지 않으면 이력 필드가 생략된다.

#### 현재 등록 결속의 첫 수신 (PRD-195)

관리자가 `GET /api/management/clients/:id`에 `X-Rete-First-Receipt: 1`을 한 번 보내면 `device.firstReceipt`를 받는다. 기존 상세 옵션과 함께 보낼 수 있다. 빈 값, 다른 값, 중복 헤더는 `400 invalid-query`이며 조회자의 요청은 `403 forbidden`이다. 헤더를 생략하거나 구버전 서버가 응답하면 필드를 생략한다.

`{generation, sequence, receivedAt}`은 현재 등록 세대·사업장 결속에서 처음 수락한 보고의 근거다. 최근 20건이 교체돼도 유지되며, 현장 복귀 후 첫 보고는 별도 필드에서 조회한다. 현재 결속의 첫 수락 근거가 없으면 `null`이다. 이전 DB에 이미 보고 이력이 있는 경우 과거 첫 수신을 추정하지 않는다.

합성 시험은 사전 설정된 100대 중 95대의 보고 수락과 나머지 5대의 대기를 대조한다. 실제 100대 배포, 서명 부트스트랩, 30분 내 등록 성능, 원격 실행 권한은 검증 범위 밖이다.

#### 변경 후 보고 대조 (PRD-267)

조직 관리자는 기기 상세의 보고 인증서 아래에서 **변경 후 보고 대조**를 확인한다. 등록 이력·첫 수신·보고 인증서 필드가 모두 제공되고 갱신이 끝난 상세 응답에 표시한다. 최신 등록 변경 한 건을 현재 세대·사업장과 맞춰 본다. 사업장 이동으로 세대가 유지돼도 이동 후 사업장의 첫 수신과 최신 보고만 대조한다.

- **첫 보고 대기** — 최신 변경이 현재 등록과 일치하고 마지막 보고 시각, 최근 보고, 첫 수신, 보고 인증서가 모두 없다.
- **수신 근거 부족** — 최신 변경이 현재 등록과 일치하고 마지막 보고 시각은 있지만 첫 수신이나 보고 인증서가 없다. 이전 DB의 첫 수신은 소급해 추정하지 않는다.
- **대조 불가** — 최신 변경이 없거나 `baseline`(기존 등록 상태 기록) 또는 퇴역이거나, 세대·사업장·순번·시각 대조가 성립하지 않는다. 최신 보고가 빠졌거나 변경·수신·조회 시각이 역전된 경우도 포함한다.
- **수신 기록 일치** — 현재 등록과 첫 수신의 세대가 같고 세대·순번은 양의 안전 정수다. 첫 순번은 최신 순번 이하이며, 순번이 같으면 수신 시각도 같다. 유효한 UTC 시각 기준으로 등록 변경, 첫 수신, 마지막 수신, 인증서 조회 기준 시각(`asOf`)이 이 순서대로이거나 같아야 한다. 최신 보고와 인증서의 수신 시각은 상세의 마지막 보고 시각과 일치해야 한다. 화면에서 최신 변경 종류·시각과 세대·첫 순번·최신 순번을 확인할 수 있다.

인증서 만료는 별도로 표시한다. 현재 조직 신뢰, 중계 지문, 인증서 폐기, 설치본 교체 완료 및 조직 핀 회전 완료는 별도로 확인해야 한다.

서버는 등록 변경 `INSERT`마다 같은 DB 연결에서 변경된 행이 정확히 한 행인지 확인하고, 삽입한 `rowid`로 기기 ID·변경 종류·세대·사업장·기록 시각을 다시 대조한다. 삽입 행 삭제·덮어쓰기, 다른 행 변경·추가 등으로 검사에 실패하면 `enrollment event insertion failed`로 시작 트랜잭션을 롤백한다. 이 검사는 해당 쓰기 시점에 적용되며, 삭제된 과거 DB의 복원이나 커밋 이후 변경을 탐지하는 용도로는 사용할 수 없다.

#### 설치본 일괄 조회의 첫 수신 (PRD-196)

콘솔은 관리자 `GET /api/management/me` 응답에 `assetBatchFirstReceiptSupported: true`가 있을 때만 `GET /api/management/asset-batch`에 `X-Rete-First-Receipt: 1`을 한 번 보낸다. 빈 값, 다른 값, 중복 헤더는 `400 invalid-query`다. 기존 관리자 권한, 범위 개정 확인, 조회 감사가 적용된다.

요청 시 `items[].record`의 활성 등록에만 `firstReceipt`가 포함된다. 값은 현재 결속의 `{generation, sequence, receivedAt}` 또는 근거가 없을 때 `null`이다. 첫 수신 시각이 최근 수신 시각보다 늦어도 결과는 요청한 기기 ID 순서로 반환된다. 헤더를 생략하면 기존 응답 형식을 사용한다.

#### 최대 100대 등록 세대와 첫 수신 대조 (PRD-203)

관리 콘솔에는 고유 기기 ID를 최대 100개 입력할 수 있다. API는 요청당 1~20개 제한을 유지한다. 콘솔은 최대 20개씩 최대 5회 순차 조회하고, 모든 응답을 검증한 뒤에만 결과를 표시한다. 중간 묶음이 실패하면 부분 결과를 표시하지 않고 후속 요청을 중단한다. 앞서 성공한 요청의 조회 감사 기록은 유지된다.

20대를 초과하면 행별 조회 시각을 UTC로 표시한다. 묶음마다 조회 시각이 다를 수 있어 결과를 단일 시점의 스냅샷으로 해석할 수 없다. 첫 수신 요약의 분모는 필터와 관계없이 전체 입력 대수다. 합성 100대 시험은 주어진 조회 결과의 분류와 표시를 확인한다. 운영 환경의 실제 100대 등록, 현재 접속 상태, 30분 내 등록 성공률은 별도 검증이 필요하다.

#### 공통 30분 내 최초 등록과 첫 수신 대조 (PRD-256)

조직 관리자는 **조직 정보 > 설치본 ID 일괄 대조**에서 기기 ID와 기대 세대를 입력해 조회한다. 첫 수신을 지원하는 환경에서는 결과에 공통 작업 시작 시각을 UTC 밀리초 형식으로 입력한다. 예를 들어 `2026-12-29T00:00:00.000Z`를 입력하면 종료 시각은 `2026-12-29T00:30:00.000Z`다.

요약의 분모는 필터 적용 전 전체 입력 대수다. 교체·이동·세대 불일치·근거 부족은 **미확인**으로 센다. 유효한 근거가 있는 행은 최초 등록이 시작 전이면 **시작 전 등록**, 등록과 기대 세대의 첫 수신이 모두 시작부터 종료까지(양끝 포함) 기록됐으면 **30분 이내**, 나머지는 **30분 초과**다.

이 대조는 기존 등록·수신 이력을 사용한다. 현재 접속 상태와 실제 배포 성공은 현장에서 별도로 확인한다.

#### 30분 이내 확인 제외 대상 선별 (PRD-257)

유효한 작업 시작 시각을 입력한 뒤 **30분 이내 확인 제외**를 선택하면 **30분 초과**, **시작 전 등록**, **미확인** 행을 모아 볼 수 있다. 등록과 첫 수신이 모두 기록된 행도 작업 구간을 벗어나면 포함된다. 기존 **첫 수신 대조가 필요한 설치본만**은 기대 세대나 첫 수신 근거 등 별도 확인이 필요한 행을 선별한다. 각 행의 **시간 대조 사유**에서 제외 이유를 확인한다. 근거 부족만으로 실제 등록 실패를 판단할 수 없다.

시간 필터는 기존 조회 결과에 적용되며 사업장·세대·보고 등 다른 필터와 함께 쓰면 모든 조건을 만족하는 행만 표시한다. **30분 이내 확인 제외** 대수는 필터 적용 전 전체 입력 기준이다. 시작 시각을 편집하면 시간 필터만 전체로 돌아간다. 전체 초기화나 새 조회에서도 시간 필터는 전체로 돌아간다.

설치 예정 행의 등록 예외는 해당 행에서 패널을 직접 열거나 새로 고쳐 조회한다. 시간 조건이 바뀌면 열린 예외 결과는 폐기되며, 필터 변경만으로 예외를 조회하지 않는다.

#### 사업장별 최근 보고 상태 (PRD-224)

일괄 대조의 각 행은 해당 묶음의 조회 기준 시각과 최근 수신 시각을 사용한다. 묶음마다 기준 시각이 다를 수 있다. 미조회·비활성 등록은 비활성으로 분류한다. 활성 등록은 보고 정지, 수집 장애, 잘못된 시각 또는 기준 시각보다 늦은 수신(판정 대기), 수신 이력 없음(미보고) 순으로 우선 분류한다. 나머지는 수신 후 180초 이하 정상, 180초 초과 900초 이하 지연, 900초 초과 장기 미보고다.

최근 보고 상태 요약은 선택한 사업장 ID와 정확히 일치하는 행을 다른 필터 적용 전에 집계한다. 전체 사업장을 선택하면 전체 행을 집계한다. 첫 수신 요약은 현재 등록 결속의 첫 수락 근거를 보여 주며 전체 입력 대수를 분모로 유지한다. 사업장·상태 필터는 기존 응답에 적용한다. 최근 보고 분류만으로 장애 원인이나 복구 여부를 확정할 수 없다.

#### 첫 수신 대조 확인 필요 필터 (PRD-212)

첫 보고 필터를 지원하는 일괄 대조에서 **첫 수신 대조가 필요한 설치본만**을 켜면 등록 사건, 보고 근거, 세대 대조, 첫 보고 조건과 모두 일치하는 행만 표시한다. 각 행에 확인 사유를 표시한다. 사유는 조회 기록 없음, 설치 예정, 퇴역, 기대 세대 미입력, 등록 세대 불일치, 첫 보고 대기, 첫 수신 근거 없음으로 구분한다.

필터는 기존 조회 결과에 적용되며 추가 요청을 보내지 않는다. 전체 요약의 확인 필요 대수는 필터 적용 전 기준이다. 보고 정지나 수집 장애가 발생해도 기존 첫 수신 근거는 유지된다. 이 대조로 현재 연결 상태, 등록 실패 여부, 30분 내 배포 성공 여부를 판단할 수 없다.

### 3.3 IdP 설정 (시험용 W6)

```json
{
  "issuer": "https://localhost:9445",
  "cert": "/private/idp.pem",
  "key": "/private/idp.key",
  "clientId": "test-console",
  "clientSecret": "example-only",
  "redirectUri": "https://console.localhost:9443/auth/callback"
}
```

`redirectUri`는 콘솔 `origin + /auth/callback`이다. `clientId`·`clientSecret`은 서버 OIDC 설정과 같아야 한다. 시험 전용 계정 선택 화면의 버튼은 `button[data-subject="u1"]`, `u2`, `outsider`다. W6는 시험 전용 키·로컬 계정만 사용하며 외부 접속, 제품 번들, 고객 정보를 쓰지 않는다.

## 4. 설치·기동 순서

저장소 루트에서 Node.js 26.x와 npm, Python 3, OpenSSL을 사용한다. 인수 시험에는 Python Playwright와 Chrome이 필요하다. 아래 `TEST_DIR`은 신뢰할 수 있는 기존 상위 디렉터리 아래의 새 절대 경로로 바꾼다. 저장소 밖 경로를 쓰고 각 터미널에서 같은 값을 지정한다.

```sh
node --version
npm ci --prefix integration/management
npm ci --prefix client
TEST_DIR=/tmp/rete-management-test
python3 integration/management/tests/setup.py "$TEST_DIR"
(cd client && node management/build.mjs "$TEST_DIR/ui")
```

- 생성기는 시험 CA·서버·IdP·기기 인증서와 `server.json`, `provider.json`, `report.json`을 만든다. 디렉터리는 0700, 파일은 0600이다. 시험 인증서는 하루 동안 유효하며 시스템 신뢰 저장소는 변경하지 않는다.
- 저장소 루트에서 별도 터미널로 IdP를 시작한다. `curl --cacert "$TEST_DIR/ca.pem" https://localhost:9445/.well-known/openid-configuration`이 HTTP 200이면 준비 완료다.

```sh
node integration/management/tests/provider/provider.mjs "$TEST_DIR/provider.json"
```

- 저장소 루트에서 서버를 시작한다. 브라우저는 시험 프로필에서만 인증서를 신뢰하도록 설정한 뒤 `https://console.localhost:9443/`에 접속한다.

```sh
node integration/management/server.mjs "$TEST_DIR/server.json"
```

- 수동 보고와 인수 시험 중 하나를 선택한다. 수동 보고는 저장소 루트의 별도 터미널에서 실행한다. 새 세대의 최초 보고에는 `--init --once`가 모두 필요하다. 첫 명령이 성공하면 같은 설정 파일로 플래그 없이 다시 실행해 주기 보고를 시작한다.

```sh
TEST_DIR=/tmp/rete-management-test
node integration/management/report.mjs "$TEST_DIR/report.json" --init --once &&
  node integration/management/report.mjs "$TEST_DIR/report.json"
```

- 최초 단발 보고만 필요하면 첫 번째 `node` 명령에서 `&&`를 빼고 실행한다. 주기 보고는 55~65초 간격으로 반복된다. 같은 세대에서 재시작할 때는 두 번째 `node` 명령만 실행한다. 이후 단발 보고에는 `--once`만 붙인다.
- 인수 시험은 수동 보고를 시작하기 전 새 시험 환경에서 실행한다. `--chrome`은 값 없는 플래그다. 서버와 IdP는 미리 기동한다. 인수 시험은 서버 설정 옆 `provider.json`과 `report.json`을 읽고 호스트별 공개키 핀을 쓰는 전용 Chromium 프로필을 사용한다.

```sh
python3 integration/management/tests/acceptance/check.py --config "$TEST_DIR/server.json" --output "$TEST_DIR/acceptance" --chrome
```

- 보고 도구, 서버, 시험 IdP는 Ctrl-C 또는 SIGTERM으로 중지한다. 보고 도구가 종료되면 전송이 멈춘다.

### macOS 프로필 빌드와 관리 보고 대조 (PRD-206)

macOS에서 Rust·Cargo와 Xcode Command Line Tools를 준비한다. 네이티브 빌드는 `client/src-tauri/Info.plist`도 생성하므로, 검증할 소스가 있는 전용 임시 체크아웃을 사용한다. 그 루트에서 §4의 의존성 설치를 마친 뒤 다음 명령으로 세 프로필을 순차 빌드한다. Vite 출력과 Cargo 타깃은 프로필별 새 경로를 사용한다.

```sh
(
  set -eu
  profiles=$(mktemp -d /tmp/rete-profile-reports.XXXXXXXX)
  for profile in full controller agent; do
    out="$profiles/$profile"
    mkdir "$out"
    (
      cd client
      TAURI_ENV_PLATFORM=macos RETE_PROFILE=$profile node scripts/build-profile.mjs --out "$out/ui"
    )
    (
      cd client/src-tauri
      TAURI_CONFIG=$(python3 -c 'import json, sys; print(json.dumps({"build": {"frontendDist": sys.argv[1]}}))' "$out/ui")
      export TAURI_CONFIG
      export CARGO_TARGET_DIR="$out/target"
      cargo build --locked --bin rete --no-default-features --features "profile-$profile"
      cp "$CARGO_TARGET_DIR/debug/rete.d" "$out/rete.d"
      "$CARGO_TARGET_DIR/debug/rete" --print-desktop-build > "$out/desktop-build.json"
    )
  done
  printf 'Profiles directory: %s\n' "$profiles"
)
```

§4의 `setup.py`와 관리 UI 빌드 명령으로 새 `TEST_DIR`을 준비한다. 같은 절의 명령으로 시험 IdP와 관리 서버를 별도 터미널에서 기동한다. 수동 보고를 시작하면 최초 미보고 검증에 사용할 수 없으므로 인수 시험을 먼저 실행한다. `PROFILES_DIR`에는 위에서 출력한 절대 경로를 지정한다.

```sh
python3 integration/management/tests/acceptance/profile_reports.py \
  --config "$TEST_DIR/server.json" --profiles "$PROFILES_DIR" --chrome
```

세 프로필의 실제 macOS 빌드 JSON, Cargo 의존 파일의 네이티브 소스 경계, Vite 청크 목록과 실제 JS 파일을 대조한다. 임시 OIDC·mTLS 환경에서 관리자 로그인과 최초 미보고를 확인하고, 프런트엔드 빌드 보고와 합성 기능 상태 두 회차의 갱신을 화면과 API에서 확인한다. 이어 데스크톱 빌드 보고 후 관리자 상세에서 현재 빌드와 직전 기능 보고의 비교 셀, 세 행, 차이 없음 표시를 확인한다.

디버그 빌드와 합성 기능 상태의 검증이다. 실제 OS 권한 확인·변경, 기능 실행, 서명·배포, 개인 모드 변경은 범위 밖이다. 시험이 끝나면 IdP와 서버를 중지하고 임시 산출물과 시험 인증서·설정을 폐기한다.

### 관리자 변경 후 접근 재확인 (PRD-180)

저장소 루트에서 Node.js 26.x, npm, Python 3, OpenSSL, Python Playwright, Chrome을 준비하고 로컬 포트 9443~9445를 비운다.

```sh
python3 -B integration/management/tests/acceptance/access_recheck.py --chrome
```

외부 설정 인자 없이 매번 비공개 임시 폴더에 합성 환경을 만들고 콘솔을 빌드한다. 로컬 OIDC 공급자와 동일 Chrome 페이지를 유지한 채, 임시 서버 설정에서 `u1`을 `s1` 조회자로, `u2`를 `s1`·`s2` 관리자로 바꾸고 동일 SQLite DB로 서버를 재시작한다. 브라우저 신뢰 예외는 시험 인증서의 SPKI 핀으로 한정한다.

`PASS PRD-180`은 변경 전 `u1`의 관리자 접근, 재시작 뒤 기존 쿠키와 이전 범위 리비전 거부, 재로그인 뒤 `u1`의 관리자 조회 403·`pc1`만 표시·`pc2` 상세 404·조직 메뉴 숨김, 새 브라우저 컨텍스트에서 `u2`의 관리자 접근과 두 기기 조회를 확인했다는 뜻이다. `member_scope_read_audit`는 변경 전 `m1` 한 행, 변경 후 `m1`, `m2` 순서로 총 두 행이며, 각 행은 구성원 두 명을 반환한 성공 조회를 나타낸다.

감사 증거의 범위는 구성원 범위 조회다. 역할 변경 자체의 중앙 감사 여부는 별도 검증 사항이다. 합성 루프백 환경에 한정하며 운영 권한·자격 증명, 외부 IdP, 디렉터리 실시간 동기화, 정책 명령은 범위 밖이다.

### 기기 분류 인수 시험

위 절차로 생성한 시험 디렉터리에서 기존 IdP와 UI 빌드를 사용한다. 기본 서버를 중지한 뒤 분류 시험 전용 설정을 생성하고, 같은 포트에 해당 설정으로 서버를 시작한다. 분류 시험 설정은 서울에 pc3를 추가하고 새 SQLite 파일을 사용한다.

```sh
python3 integration/management/tests/acceptance/fleet.py --config "$TEST_DIR/server.json" --prepare
node integration/management/server.mjs "$TEST_DIR/server-fleet.json"
```

서버가 기동하면 별도 터미널에서 실행한다.

```sh
python3 integration/management/tests/acceptance/fleet.py --config "$TEST_DIR/server-fleet.json" --chrome
node --test integration/management/registry.test.mjs integration/management/server.test.mjs
```

Chrome 시험은 관리자 브라우저 세션 두 개와 조회자 세션 하나로 단일·일괄 편집, 다른 사업장과 조회자 쓰기 차단, 검색·그룹 필터·상세 이력, 오래된 일괄 요청의 원자성을 확인한다. Node 시험은 재기동·사업장 이동·재등록 시 SQLite 분류와 이력의 결속도 확인한다.

## 5. 운영자 결정과 한계

- **사전 배정만 허용**: 첫 운영자와 설치본은 서버 관리자가 설정 파일로 사전 배정한다. 가입 신청·자동 편입·자기 등록은 없다. 미소속 로그인은 403이다.
- **계정·기기 제거**: 설정을 교체하고 서버를 재시작해 적용한다. 제거한 회원의 기존 세션과 제거한 기기의 보고는 차단된다. 제거한 기기의 재등록·재사용은 증가한 세대와 새 인증서가 모두 필요하다.
- **세대와 지문**: 등록부는 조직 ID, 기기 ID, 세대, 사용한 모든 인증서 지문과 회수 이력을 영속화한다. DB 조직 변경, 세대 역행, 같은 세대의 키 변경, 중복 결속은 거절된다. 상태 손실 시에는 새 키와 새 세대로 다시 등록하고 새 설정으로 `--init --once`를 실행한다. 성공 후 같은 설정으로 플래그 없이 다시 실행해 주기 보고를 재개한다.
- **순번**: 보고 도구는 전송 전 순번을 디스크에 원자적으로 기록한다. 주기 보고를 재시작할 때는 설정 파일만 지정해 이어 간다. 같은 세대에서 순번을 임의로 초기화하지 않는다. 역순·중복 보고는 409, 미승인·세대 오류는 403, 입력 오류는 400이다.
- **수락 확인**: HTTP 200과 완결된 JSON `{"accepted":true}`를 모두 받아야 성공이다. 응답이 유실되거나 전송이 중단되면 수락 여부는 미확인이다. `--check`로 조회 시점의 로컬·서버 순번을 대조한다. 전송 전에 저장한 순번은 유지하고 같은 순번의 보고를 재전송하지 않는다. 다음 정상 보고 주기에는 저장된 순번의 다음 값을 사용한다.
- **세션·범위**: 브라우저 세션은 `__Host-` 쿠키다. 목록·상세 응답은 `X-Rete-Scope-Revision`이 현재 값과 다르면 403이다. 로그아웃 후 이전 쿠키 재사용은 401이다.
- **조직 로그인 결속(PRD-222)**: 콘솔은 세션 확인 시(만료 쿠키 포함)와 검증된 OIDC 로그인 콜백에서 발급자·주체의 현재 구성원 매핑을 로그인 당시 내부 구성원 ID와 대조한다. 매핑이 사라진 것을 관측하면 현재 콘솔 프로세스에서 해당 발급자·주체의 모든 로그인 세션을 폐기한다. 내부 ID가 재배정되면 현재 ID와 다른 세션만 폐기한다. 매핑이 복원돼도 폐기된 쿠키는 다시 쓸 수 없으며, 유효한 매핑으로 다시 로그인해야 한다. 이 대조는 콘솔 내부 매핑에 한정된다. 외부 IdP 계정 삭제의 실시간 감지, 개인 모드, 웹 제어 키, 원격 세션 종료에는 적용되지 않는다.
- **로그인 구분과 로그아웃 재시도**: 유효한 현재 구성원의 `GET /api/management/me` 성공 응답에만 `X-Rete-Session-Revision`을 담는다. 값은 로그인마다 쿠키와 독립적으로 생성하는 소문자 16진수 32자다. JSON과 조회 권한은 기존 계약을 따르며, 표시값으로 인증할 수 없다. 값을 로그나 교차 탭 메시지에 남기지 않는다.
- **로그인 잔여 시간**: 유효한 `GET /api/management/me` 성공 응답에만 `X-Rete-Session-Remaining-Ms`를 단일 10진 정수(1~1800000 ms)로 담는다. 로그인 시각과 서버 단조 시계로 각각 정한 30분 기한 중 먼저 도달하는 시점에 만료된다. 재조회나 시스템 시계 역행으로 잔여 시간이 늘어나지 않는다. 조회 중 만료되면 401을 반환한다. 잔여 시간은 로그에 남기지 않는다. 로그아웃 재시도에는 잔여 시간 값 대신 로그인 구분 헤더 `X-Rete-Session-Revision`을 사용한다.
- `POST /auth/logout`에 이 헤더를 보내면 TLS·Origin 검증 후 현재 세션과 단일 값을 대조한다. 중복·불일치·유효 세션 부재는 409이며, 만료 세션 정리를 제외한 상태 변경은 없다. 일치하면 해당 서버 세션만 폐기하고 `Set-Cookie` 없이 204를 반환한다. 남은 HttpOnly 쿠키는 만료되거나 다음 로그인에서 교체된다. 헤더를 생략하면 기존 세션·로그인 흐름 쿠키 정리 경로를 사용한다.
- **진행 중인 조직 로그인(PRD-243)**: 유효한 콘솔 세션에서 시작한 OIDC 로그인은 그 세션에 연결된다. 다른 탭의 로그아웃, 세션 회수·만료, 새 로그인으로 인한 세션 교체, 콜백 요청의 세션 쿠키 누락·중복으로 같은 유효 세션을 확인할 수 없으면 콜백은 403을 반환한다. 토큰 교환 중 세션이 무효화된 경우에도 새 세션을 발급하지 않는다. 거부된 콜백은 재사용할 수 없으므로 콘솔에서 로그인 버튼을 다시 눌러 새 흐름을 시작한다. 유효한 콘솔 세션 없이 시작한 익명 로그인은 기존 절차를 따른다. 이 규칙은 조직 관리 콘솔에 한정되며 개인 페어링, 원격 제어 키·세션, 외부 IdP 세션에는 영향을 주지 않는다.
- **내 로그인**은 관리자와 조회자가 같은 콘솔 프로세스에서 본인의 현재 로그인 시작 시각, 다른 유효 로그인 수와 가장 최근에 생성된 다른 로그인의 시작 시각을 확인하는 기능이다. 시각은 UTC ISO 밀리초로 반환한다. 다른 로그인이 없으면 건수는 0, 최근 시각은 `null`이다. 현재 쿠키를 공유하는 탭은 같은 로그인이다. 일괄 종료 범위는 확인한 다른 콘솔 로그인에 한정된다. 다른 계정, 외부 IdP, 기기 인증, 원격 제어 세션, 개인 모드에는 영향을 주지 않는다.
- 브라우저의 `GET /api/management/my-logins`와 `POST /api/management/my-logins`는 현재 사람 세션과 `/me`에서 받은 단일 `X-Rete-Scope-Revision` 및 `X-Rete-Session-Revision`을 요구한다. 두 요청 모두 쿼리와 본문 없이 보낸다. POST는 명시적 확인 뒤 단일 동일 `Origin` 및 조회 응답의 `revision`을 단일 `X-Rete-Logins-Revision` 헤더로 보낸다. 이 헤더는 소문자 16진수 64자이며 GET에는 보내지 않는다.
- 응답 필드는 `scopeRevision`, `revision`, `startedAt`, `otherCount`, `latestOtherAt`, `revokedCount`다. 조회의 종료 건수는 항상 0이다. 종료 성공 시 새 `revision`과 실제 종료 건수를 반환하며, 남은 다른 로그인 수는 0, 최근 시각은 `null`이다. 계정·세션 식별자·쿠키·IP·사용자 에이전트·토큰은 응답에 포함되지 않으며 `Set-Cookie`를 보내지 않는다.
- 요청 형식 오류는 `400 invalid-query`다. 현재 로그인이나 확인 당시의 대상이 바뀌었거나 종료할 대상이 없으면 `409 stale-logins`다. 다른 로그인 추가 후 다시 사라져 이전 대상 집합으로 돌아와도 이전 확인은 무효다. 이때는 `/me`를 갱신하고 명시적으로 다시 조회한다.
- 조회와 종료는 `console_login_audit`에 조직 ID, 계정 해시, 작업, 시각, 건수가 일치하는 감사 행 한 건을 기록하고 커밋해야 성공한다. 감사 저장·대조·커밋 실패 시 두 요청 모두 `503 unavailable`을 반환한다. 종료는 감사 커밋 후에만 적용되므로 실패 시 유효 로그인은 유지된다. 문제가 해소되면 다시 조회하고 종료 대상을 재확인한 뒤 재시도한다.
- **개인과 조직 병행**: 개인은 기존 데스크톱과 개인용 웹 루트에서 조직 가입 없이 그대로 쓴다. 브라우저 로그인만으로는 이 PC가 등록되지 않는다. 담당자가 사전 승인한 설치본에서 사용자가 보고 도구를 명시적으로 실행한 동안만 전송하고, 종료하면 멈춘다. 기존 개인 기록은 이관하지 않으며 조직 탈퇴·기기 회수는 개인 사용을 막지 않는다. 설정 없는 개인 모드의 조직 관리 경로 네트워크 송신은 0건이다.
- **복구**: 서버를 재시작하면 SQLite에 보존된 수신 이력과 세대·지문 기록이 유지된다. 설정 교체·DB 백업·인증서 교체는 서버를 중지한 상태에서 수행한다. DB와 설정을 함께 잃으면 새 환경으로 다시 구성한다. 로그와 오류 응답에 토큰·비밀·인증 코드를 남기지 않는다.

### 시작 시 등록부 무결성 검사 (PRD-219)

- 등록부 조정 트랜잭션은 스키마 변경 전에 기존 DB의 조직 식별 행이 설정과 정확히 일치하고, 필수 등록·인증서 사용 이력 테이블이 있으며, 활성·퇴역 설치본의 지문이 사용 이력에 남아 있는지 확인한다. 사용된 지문은 동일한 활성 설치본 ID·세대·지문을 그대로 유지할 때만 구성에 다시 쓸 수 있다. 빈 DB는 새로 초기화할 수 있다.
- 등록부 조정과 등록 코드 초기화는 각각 커밋 직전에 같은 기준으로 조직, 기존 이력과 구성 지문의 합집합, 설치본의 활성·퇴역 상태와 세대·지문, 사업장 배정 및 고아 배정 여부를 대조한다. 불일치 시 서비스 시작을 중단하고 실패한 트랜잭션을 롤백한다. 등록 코드 초기화가 실패하면 먼저 커밋된 등록부 조정은 유지된다. 이 검사는 시작 단계에 적용된다.
- 실패 시 원본 DB와 관련 SQLite 보조 파일을 함께 보존하고, 별도로 보관한 조직 설정 및 등록·인증서 사용 기록과 대조한다. 시작을 재개하려고 DB를 삭제하거나 조직 행·사용 이력을 임의로 보완하지 않는다. DB 전체를 내부적으로 일관된 과거 시점으로 복원한 경우를 판별하려면 DB 외부의 최신 독립 증거가 필요하다.
- **이 단계의 한계**: 이 환경은 로컬 시험용 IdP와 합성 계정·기기로 검증하는 별도 실행 환경이다. 고객 IdP 연동, 운영 장비 실측, 배포된 고객 지원을 보장하지 않는다. 조직 서명 기반 일회성 등록, 자동 키 회전, IdP 제거 동기화, 감사 수집·복구, 부하 시험은 실서비스 전 별도 작업이다. M2 승인 보류, M3 정책·감사 증거 미확인, M5 미활성 상태를 유지한다.

### 조직 구성원 팀 조회

서버 시작 설정의 선택 항목 `memberTeams`에 구성원 분류를 정의한다. 다음은 등록된 구성원 ID가 `m1`, `m2`인 합성 예시다.

```json
{
  "memberTeams": [
    { "id": "field", "label": "현장 운영", "memberIds": ["m1", "m2"] },
    { "id": "review", "label": "검토 담당", "memberIds": ["m2"] },
    { "id": "reserve", "label": "예비 팀", "memberIds": [] }
  ]
}
```

팀은 최대 100개다. 각 항목에는 `id`, `label`, `memberIds`만 둔다. 팀 ID는 영문 대소문자·숫자·밑줄·하이픈으로 구성된 1~64자의 고유 값이다. 팀 이름은 양끝 공백과 제어문자가 없는 1~80자다. 팀별 구성원 ID는 등록된 구성원을 가리켜야 하며 한 팀 안에서 중복할 수 없다. 동명 팀, 빈 팀, 여러 팀 소속을 허용한다. 설정을 생략하거나 빈 배열을 지정하면 팀 없이 시작한다. 변경은 설정 검증 후 서버를 다시 시작하면 반영된다.

관리자 전용 일반 `GET /api/management/member-scopes`에서 `team=*`는 전체 구성원과 팀 소속을 표시한다. `team=~`는 팀 미소속 구성원, `team=<팀 ID>`는 해당 팀 구성원만 조회한다. 팀·사업장·구성원 ID 조건을 모두 만족하는 인원으로 역할별 집계를 계산하고, 그 뒤에 역할 필터를 적용한다. 응답에는 선택 조건 `team`, 전체 팀 목록 `teams`, 각 결과의 전체 소속 `teamIds`를 담는다. 두 팀 목록은 각각 ID의 코드 단위 오름차순이다. 페이지당 최대 20건이며 커서는 해당 조회 조건과 결과에 묶인다. 성공 조회는 0건도 감사 기록을 남긴다.

`team`을 생략하면 기존 응답 형식을 사용한다. 빈 값·중복 값·미등록 팀 ID는 `400 invalid-query`를 반환한다. 팀 설정은 조회용 분류에만 쓰며, 인증·역할·사업장 열람 범위·기기 그룹·개인 주소록·세션·실행 권한은 각 기존 설정으로 결정된다. 팀 정보는 설정으로만 공급하며 외부 디렉터리와의 동기화는 지원하지 않는다.

### 구성원별 열람 기기 수

관리자 전용 일반 `GET /api/management/member-scopes?deviceCounts=1`은 응답 최상위에 `deviceCounts: true`, 각 행에 정수 `deviceCount`를 추가한다. 옵션을 생략하면 두 필드 모두 빠진다. 빈 값, 중복, `1` 이외의 값, `device`·`generation`·`grant`와의 조합은 `400 invalid-query`를 반환한다.

`site`를 지정하면 해당 사업장의 기기만 센다. 생략하면 관리자는 전체 사업장, 조회자는 배정된 모든 사업장의 기기를 합산하며 미배정 조회자는 0대다. 조회 시점에 등록된 현행 기기를 세며 보고가 정지된 기기는 포함하고 계획·퇴역 기기는 제외한다. 팀·이름·미배정 등 기존 필터는 구성원 목록에 적용된다. 이 수는 사업장 배정에 따른 열람 범위를 나타낸다. 접속 권한은 기존 설정으로 결정된다.

페이지당 최대 20건이며 커서는 기존 조회 조건, 옵션 사용 여부, 범위별 집계에 묶인다. 옵션이나 해당 범위의 집계가 바뀌면 기존 커서는 `400 cursor-expired`를 반환한다. 성공한 각 페이지는 0건도 기존 조회 감사를 남긴다.

### 기기별 조직 열람 범위

관리자 전용 `GET /api/management/member-scopes`에 `device=<기기 ID>&generation=<세대>&site=<사업장 ID>`를 지정하면 현재 승인된 결속의 열람 범위를 조회한다. `device`와 `generation`은 함께 지정하며, 세대는 앞에 0이 없는 양의 십진 안전 정수다. `role`, `member`, `cursor`를 함께 사용할 수 있다. 중복·누락·잘못된 매개변수는 400이며, 미승인·비활성 기기와 사업장 또는 세대 불일치는 동일한 404를 반환한다. 커서는 현재 결속과 조회 필터에 묶인다.

기기 상세에서 특정 팀 주소록 공유의 조회자 목록을 열 때는 같은 요청에 `grant=<공유 ID>&role=viewer&team=<팀 ID>`도 지정한다(PRD-193). `grant`에는 주소록의 `grantId`를 소문자 UUID v4로 보내고 `team`에는 정확한 팀 ID를 보낸다. `*` 및 `~`는 사용할 수 없으며 `member`와 `name`은 생략한다. `cursor`는 보낼 수 있다. 비관리자 요청에는 쿼리 검사보다 먼저 `403 forbidden`을 반환하며, 잘못된 쿼리에는 `400 invalid-query`를 반환한다.

서버는 매 페이지에서 공유가 활성 상태이고 기기·등록 세대·사업장·팀이 일치하는지 확인한 뒤 해당 팀과 사업장 범위에 속한 조회자를 반환한다. 성공 응답은 `grant`를 최상위에 그대로 돌려주고 페이지마다 조회 감사를 남긴다. 회수·만료·배정 변경으로 무효가 됐거나 결속이 다른 공유에는 `404 not-found`를 반환한다. 같은 팀에 다시 공유하면 새 `grantId`로 첫 페이지부터 열어야 한다. 새 공유에 이전 공유의 커서를 보내면 `400 cursor-expired`를 반환한다. 일반 관리자 구성원 범위 조회에는 `grant`가 필요 없으며 해당 응답에도 이 키가 없다.

현재 공유의 조회자 요청에는 `X-Rete-Share-Coverage: 1` 헤더를 한 번 보낼 수 있다(PRD-223). 관리자 검사 후 잘못된 값, 중복 헤더, `grant` 없는 사용은 `400 invalid-query`로 거부한다. 지원 서버는 최상위 `coverage`에 팀 조회자 전체 `total`, 다른 사업장만 배정된 `otherSites`, 사업장 미배정 `unassigned`를 반환한다. 대상 사업장에 배정된 조회자는 다른 사업장에도 배정됐어도 `counts.viewer`에 한 번만 집계한다. `total`은 `counts.viewer + otherSites + unassigned`이며 페이지 전체에 적용된다. 관리자는 집계에서 제외하며 범위 밖 조회자의 ID·이름·사업장 목록은 반환하지 않는다.

커서는 집계 요청 여부와 집계 값에도 묶인다. 헤더 사용을 바꾸거나 집계가 달라지면 `400 cursor-expired`를 반환한다. 헤더를 생략한 응답과 구형 서버 응답에는 `coverage`가 없을 수 있으며 콘솔은 기존 조회자 목록을 표시한다. 이 집계는 현재 설정상 사업장 배정 범위를 보여준다. 팀 가입만으로 해당 사업장을 조회할 수 없다.

이 확인은 이후 조회 요청에 적용된다. 이미 표시된 사본을 실시간으로 철회하거나 기기 접속·세션 실행 권한을 부여하지 않는다. 개인 모드와 개인 주소록은 기존 동작을 유지한다.

기기 지정 응답에는 `device`(문자열)와 `generation`(숫자)이 추가된다. 조직 관리자의 `siteIds`는 `null`이고, 해당 사업장 조회자의 `siteIds`에는 선택 사업장 하나만 담긴다. 결과는 현재 서버 설정상 열람 범위를 뜻하며, 로그인 여부·IdP 활성 상태·원격 접속 또는 제어 권한을 나타내지 않는다. 0건을 포함한 성공 조회마다 기존 `member_scope_read_audit`에 한 행을 기록한다. 감사 행에는 기기 ID 원문을 포함하지 않는다.

기기 조회에도 `team=*`, `team=~`, `team=<팀 ID>`를 지정할 수 있다. 이때 `device`와 `generation`, `siteIds`의 사업장 최소화를 유지하면서 `team`, `teams`, 각 행의 `teamIds`를 추가한다. `team=*`는 해당 사업장의 열람 범위에 속한 모든 구성원을 표시한다. 역할별 집계는 사업장·팀·구성원 ID의 교집합을 기준으로 하며 역할 필터 적용 전에 계산한다. 커서는 현재 기기 결속과 팀 조건에 묶이므로 다른 기기, 일반 조회, 다른 팀 조건에서 재사용하면 `400 cursor-expired`를 반환한다. 감사 기록에 실패하면 결과를 반환하지 않는다.

### 퇴역 등록부 날짜·세대 조회

관리자는 조직 콘솔에서 시작일과 종료일 중 하나만 지정하거나 두 날짜를 함께 지정할 수 있다. 브라우저 시간대와 관계없이 한국 표준시(고정 UTC+09:00)로 양끝 날짜를 포함한다. 검색어와 사업장 조건을 함께 적용할 수 있다. 현재 퇴역 상태인 설치본 중 마지막 퇴역일이 조건에 맞는 설치본만 표시한다. 각 설치본의 등록 이력에는 조회 기간 밖의 기록도 열람 권한 범위에서 포함한다.

`GET /api/management/retired`의 `retiredFrom`(시작일)과 `retiredTo`(종료일)는 `YYYY-MM-DD` 형식의 실제 날짜(0001~9999년)로 지정한다. 빈 값, 공백, 중복 키, 잘못된 날짜 형식이나 존재하지 않는 날짜, 종료일보다 늦은 시작일은 HTTP 400 `invalid-query`로 거부한다. 날짜 조건을 추가·변경·삭제하면 첫 페이지부터 다시 조회한다. 이전 조건의 커서를 재사용하면 HTTP 400 `cursor-expired`를 반환한다.

선택 조건 `generation`은 선행 0 없는 ASCII 십진수로 `1`부터 `9007199254740991`까지 지정한다. 빈 값, 중복 키, 공백, 부호, 소수, 지수 표기, 비ASCII 숫자와 범위 밖 값은 HTTP 400 `invalid-query`로 거부한다. 현재 퇴역 설치본의 마지막 퇴역 세대와 정확히 일치하는 행에 검색어·사업장·KST 날짜 조건을 함께 적용한 뒤 `total`을 계산하고 페이지를 나눈다. 각 행의 등록 이력에는 열람 범위 안의 이전 세대 기록도 포함한다.

`generation`을 지정하면 0건이어도 응답 최상위에 해당 세대를 숫자로 반환한다. 생략하면 기존 `scopeRevision`, `total`, `items`, `nextCursor` 네 필드를 반환한다. 세대 조건을 추가·변경·삭제한 뒤 이전 커서를 쓰면 조회 결과가 같아도 HTTP 400 `cursor-expired`를 반환한다.

#### 퇴역 세대 공유 이력 (PRD-250)

조직 관리자는 조직 콘솔의 퇴역 등록부에서 해당 기기의 **이력 보기**를 누른 뒤 **퇴역 세대 공유 이력**을 연다. 조회 조건은 기기 ID, 마지막 퇴역 세대, 퇴역 당시 사업장으로 고정하며 모든 팀의 공유·회수 기록을 포함한다. 최근 최대 20건과 전체 일치 건수를 표시한다. 20건을 넘으면 **조직 정보 > 구성원 > 팀 주소록 공유 이력**에서 같은 기기 ID, 등록 세대, 공유 당시 사업장으로 검색한다.

이 기록으로 확인할 수 있는 것은 관리자가 직접 수행한 공유·회수다. 현재 접근 권한, 퇴역에 따른 자동 해제 여부, 기기의 물리적 회수 여부는 이 기록만으로 확인할 수 없다. 이력을 열거나 조회해도 과거 공유나 접근 권한이 복원되지 않는다.

### 첫 보고 대기 기간 조회

관리자 온보딩 GET에서 `stage=awaiting`과 `collection`을 명시하면 `age`를 추가할 수 있다. `all`은 전체 대기, `day`는 24시간 이상, `unknown`은 시각 근거 미확인이다. 빈 값, 중복 키, 잘못된 조합은 400으로 거절한다.

`age`를 지정하면 응답에 서버 기준 시각 `asOf`와 각 행의 `since`가 추가된다. 현재 사업장·세대와 일치하는 최신 등록 이벤트가 유효하면 `since`는 `{kind, recordedAt}`이다. 등록·이동·교체·재활성 이벤트의 미래가 아닌 UTC 밀리초 시각만 인정한다. 기준선, 누락, 불일치, 잘못된 시각은 `null`이고 과거 이벤트로 대체하지 않는다. 24시간은 조회 기준이며 연결 장애, 등록 실패, 정지 시간을 뺀 대기 기간을 판정하지 않는다.

`counts`는 검색어·사업장 필터까지 적용한 집계다. `total`과 페이지에는 모든 필터가 적용된다. 결과나 근거가 바뀌면 커서가 만료되며, 수명은 최초 발급부터 5분이다. `age` 생략 시 기존 응답 형식을 사용한다.

### 설치 예정 자산의 공개키 사전 승인 상태 조회

`GET /api/management/onboarding`에 `stage=planned`, `collection=all|outage|unflagged`, `review=all|missing|pending|approved|revoked`를 함께 지정한다. 이 조회는 조직 관리자에게 허용되며 `age`와 함께 쓸 수 없다. 빈 값, 중복 키, 잘못된 조합은 HTTP 400 `invalid-query`로 거부한다. 후보가 설정된 조직의 관리자에게는 `/api/management/me`에서 `enrollmentReviewSupported: true`와 함께 `onboardingReviewSupported: true`를 반환한다.

`review`를 지정한 행에는 조회 시점의 `reviewState`가 추가된다. `missing`은 후보 미설정, `pending`은 승인 대기, `approved`는 사전 승인됨, `revoked`는 철회다. `all`은 네 상태를 모두 조회한다. 현재 설정과 결속을 기준으로 판단하며 조직에서 철회한 지문을 다른 자산에 다시 지정해도 철회가 우선한다. 목록에서 추가로 제공하는 후보 정보는 상태뿐이다. 최신 상태는 기존 사전 승인 상세에서 확인한다. 사전 승인은 등록이나 접속 권한을 부여하지 않는다.

`counts`에는 검색어와 사업장 조건만 적용된다. `total`과 페이지에는 단계, 수집 상태, 사전 승인 상태까지 적용되며 한 페이지에 최대 20개를 반환한다. 조회 조건, 결과 또는 결과 행의 후보 결속이나 상태가 바뀌면 기존 커서는 HTTP 400 `cursor-expired`를 반환한다. `review`를 생략하면 기존 응답 형식을 사용한다.

조직 관리자는 `GET /api/management/enrollment-reviews/:id`에서 현재 후보를 확인한 뒤 같은 경로에 `approve` 또는 `revoke` 명령을 보낸다. 승인 대기 후보는 사전 승인할 수 있고, 승인된 후보를 회수하면 해당 공개키 지문은 조직에서 철회 상태가 된다. 구성 동기화 중 사업장·이름·후보 키가 바뀌거나 후보가 삭제되면 기존 승인은 무효화된다. 기존 승인의 무효화는 감사에 기록된다.

승인·회수와 구성 동기화는 같은 SQLite 트랜잭션에서 변경 결과와 해당 감사 기록을 대조한다. 회수되거나 구성이 변경된 후보에 기존 등록 증명이나 사용 가능한 개발 코드가 남아 있으면 커밋하지 않는다. 대조 실패 시 전체 변경을 롤백하고 API 요청에는 `503 unavailable`을 반환한다. 오류 후에는 사전 승인 상세를 다시 조회해 현재 후보와 상태를 확인한 뒤 필요한 경우 명령을 다시 보낸다. 구성 적용이 실패했다면 원인을 해결한 뒤 다시 적용한다.

이 절차는 미등록 설치 예정 자산의 공개키 후보와 등록 증명을 다룬다. 코드는 `developmentEnrollmentCodes`를 켠 개발 환경에만 적용된다. 사전 승인으로 설치본이 등록되거나 접속 권한이 부여되지는 않는다. 이미 배포된 운영 키의 폐기·신뢰 회전과 활성 세션 종료는 별도 운영 절차다.

### 등록 작업 응답 유실 후 확인 (PRD-265)

변경 결과를 확인할 수 없다는 안내가 뜨면 같은 요청을 다시 전송하기 전에 해당 자산의 현재 기록을 조회한다.

- **사전 승인·철회**는 사전 승인 상세의 **다시 조회**에서 상태와 변경자를 확인한다.
- **질문 생성·서명 확인**은 **공개키 서명 확인** 영역의 **다시 조회**에서 질문과 서명 확인 상태를 확인한다. 만료 시각은 대기 중인 질문에만 표시된다. 기록이 없어도 만료나 미생성을 단정할 수 없다. 새 질문을 만들면 이 계정의 기존 질문과 서명 확인 기록이 대체된다.
- **예외 저장·해제**는 등록 예외의 **갱신**에서 담당자·사유·재시도 준비 상태 또는 예외가 해제된 상태를 확인한다.

재조회 결과는 조회 시점의 기록이다. 이전 요청의 성공 여부는 이 기록만으로 확정할 수 없다. 조회가 실패하면 변경 요청을 재전송하지 말고 조회부터 다시 시도한다.

### 첫 보고 전·수락 응답 유실 후 준비 점검

이미 승인된 설치본의 로컬 보고 설정으로 실행한다.

```sh
node integration/management/report.mjs "$TEST_DIR/report.json" --check
```

- `--check`는 단독 옵션이다. 설정된 HTTPS 127.0.0.1 보고 포트에서 현재 인증서 결속을 확인한다. 정상 점검은 `state`, `hasReport`, `collectionOutage`만 포함한 JSON 한 줄과 종료 코드 0을 반환한다. 오류는 고정 진단과 비영 종료 코드를 반환한다.
- HTTP 상태나 미디어 유형이 계약과 다르거나, 응답이 잘렸거나, JSON 키가 중복되거나, 응답 상태가 요청 시점의 로컬 순번과 모순되면 점검 실패다. 취소와 시간 초과도 실패 처리한다. 실패 시 상태 JSON 없이 고정 진단을 출력하며 보고 수락 여부는 미확인으로 남는다.
- `initial`이면 안전한 상태 경로에 파일이 없고 서버도 아직 순번을 받지 않았다. 첫 보고가 필요할 때 승인된 설정으로 별도 `--init --once`를 실행한다. `current`이면 요청 시점의 로컬 순번이 서버의 마지막 수락 순번과 일치한다. 이 결과로 유실된 수락 응답 자체를 복구할 수는 없다.
- `behind`이면 로컬 상태가 없거나 서버 순번보다 뒤처진다. 설치본 설정과 상태 보존 여부를 확인하고, 상태를 잃었다면 관리자와 재등록 절차를 따른다. `ahead`이면 로컬에 저장한 순번이 서버의 마지막 수락 순번보다 앞선다. 보고 실행 기록을 확인하고 순번은 수동 조정하지 않는다.
- `suspended`이면 관리자에게 수신 재개 여부를 확인한다. 이 상태와 `behind`도 점검 성공이다. `hasReport`는 현재 결속의 보고 수신 여부다. 같은 세대로 사업장을 이동하면 서버 순번이 이어지므로 `current`여도 새 결속의 첫 보고 전에는 `hasReport: false`이고 수신 이력은 비어 있다. `collectionOutage`는 순번 및 수신 여부와 별개인 사업장 수집 장애이므로 참이면 수집 상태를 확인한다.
- 점검은 상태 파일이나 잠금을 생성하지 않고 보고·기능 탐색·재시도를 실행하지 않는다. 이전 세대의 상태는 거부한다. 결과는 조회 시점 기준이며 이후 실제 보고에서 인증서 결속, 수신 정지, 순번을 다시 검사한다.

### 미확인 사업장 대기열 변경 조회

관리자 세션과 현재 `X-Rete-Scope-Revision`으로 `GET /api/management/site-review-queue`를 호출한다. 쿼리와 본문은 허용되지 않는다. `X-Rete-Queue-Changes: 1`을 한 번 보내면 모든 행에 64자 소문자 16진수 `changeRevision`이 포함된다. 중복 헤더나 다른 값은 `400 invalid-query`다.

`changeRevision`은 같은 범위 안에서 영향 기기나 진단 근거가 달라졌는지 비교하는 값이다. 장애 확인이나 인수는 상태만 바꾸며, 상세 쓰기에는 상세 API의 `revision`을 사용한다.

변경 알림(PRD-261)은 같은 조회 범위에서 기준과 현재 모두 미확인인 같은 사업장의 진단 원인과 영향 기기 대수를 비교한다. 대수는 증가·감소·동일로 표시하며, 원인과 대수가 모두 같으면 진단 근거 변경만 표시한다. 새로 미확인 목록에 들어온 사업장은 신규로 표시한다. 대수만으로 두 시점의 영향 기기가 같은지, 장애가 복구됐는지, 경보를 종료해도 되는지 판단할 수 없다. **비교 기준 갱신** 후에는 새 기준과 비교한다.

진단 확인·담당 인수로 상태가 바뀌면 서버는 변경 결과와 새 감사 기록을 같은 트랜잭션에서 저장하고 대조한다. 대조가 실패하면 전체 변경을 롤백하고 `503 unavailable`을 반환한다. 오류가 해소되면 해당 사업장의 전체 진단을 다시 조회해 현재 근거·확인 상태·담당자를 확인하고, 여전히 필요한 작업만 최신 `revision`으로 수동 재시도한다.

### 미확인 사업장 경과와 우선 점검

조직 관리자는 미확인 사업장 대기열에서 **미확인 사업장 변경 알림**을 켜면 경과를 볼 수 있다. 대기열 필터와 관계없이 전체 미확인 사업장을 집계한다. 같은 진단 근거를 처음 관측한 서버 집계 시각부터 15분 이상이면 점검 권장, 60분 이상이면 우선 점검이다. 두 기준에 해당하는 사업장 수와 영향 기기 수를 표시하며, 60분 이상은 15분 이상 집계에도 포함된다.

15분 이상인 사업장을 오래된 순으로 10곳씩 표시한다. **더 보기**로 다음 사업장을 확인하고, 각 행의 **전체 진단 열기**로 해당 사업장 진단을 연다. 관측 시작 시각은 KST로 표시하며 실제 장애 시작이나 SLA 기준으로 사용하지 않는다.

**비교 기준 갱신**은 변경 알림의 비교 기준만 바꾼다. 진단 근거 변경, 3분 초과 공백 또는 서버 시각 역행 시 경과를 다시 센다.

- **관리자 공유 관측(PRD-141)**. 지원 서버는 미확인(`status=new`) 사업장만 관측한다. 같은 근거로 3분 이내에 관측을 이어 가면 관리자 교대나 재접속 후에도 최초 관측 시각(`since`)을 공유한다. 서버는 회차마다 첫 관측(`observing`), 15분 점검 권장(`review`), 60분 우선 점검(`priority`)에 진입할 때 각각 감사 1건을 남긴다.
- **이 화면의 관측(PRD-114)**. 공유 관측 미지원 서버에서는 현재 화면에서만 경과를 계산한다. 서버에 관측을 저장하거나 단계 감사를 남기지 않는다. 조회 실패 시 경과를 다시 세고 알림을 끄거나 화면을 떠나거나 세션이 바뀌면 화면의 관측 기록을 지운다.

### 그룹 한정 서비스 조회 필터

서비스 읽기 토큰은 표준 입력으로 전달한다. 아래 CLI는 모두 `--origin https://console.localhost:9443`과 절대 경로의 `--ca`를 요구한다.

- `inventory-cli.mjs --version-state`는 마지막 보고 버전을 기준으로 `below`(목표 미달), `met`(목표 이상), `unknown`(버전 미확인), `unconfigured`(목표 미설정) 중 하나를 고른다. 수신 지연이나 보고 정지 여부는 별도 상태다.
- `inventory-cli.mjs --feature terminal|clipboard.text-image|core.host`는 `--feature-status available|not-included|policy-blocked|permission-required|not-applicable|unknown`과 함께 쓴다. `not-applicable`은 `core.host`에서만 허용한다. `--device`와 `--version-state`를 함께 지정하면 모든 조건을 적용한다. 필터를 사용한 행에는 `featureReport`의 `id`와 `status`가 포함된다.
- 합성 시험용 서버 설정에서는 해당 그룹의 `serviceReaders` 항목에 `"permission": "inventory:read", "featureFilter": true`를 명시해 기능 필터를 허용한다. `featureFilter`를 생략하면 기능 필터 요청은 HTTP 403 `forbidden`이다. 조회는 허용된 그룹의 현재 기기 결속에 한정하며, 지연·정지 기기도 마지막 수락 보고를 기준으로 조회한다. 미보고 또는 최신 보고에 해당 기능이 없으면 `unknown`이다.
- 기능 필터 조회도 기존 인벤토리 감사에 서비스·조직·사업장·그룹 범위, 결과, 반환 건수를 기록한다. 권한 거부는 `denied`로 기록한다. 다음 페이지는 두 기능 옵션을 같은 값으로 전달하며, 일치 여부 판단에 쓰인 조회 상태가 바뀌면 기존 커서가 거부될 수 있다.
- `inventory-cli.mjs --report-status suspended|never|reported`는 현재 등록 결속의 보고 상태를 고른다. `reportSuspended`가 `true`면 과거 보고 유무와 관계없이 `suspended`다. `false`일 때 `lastReportAt`이 `null`이면 최초 보고 대기(`never`), 수신 시각이 있으면 `reported`다. 이 값으로 지연, 온라인 여부, 수집 장애 또는 보고 재개 가능성을 판단할 수 없다.
- 보고 상태는 `--device`, `--version-state`, 권한이 필요한 기능 필터와 함께 적용할 수 있다. `total`은 모든 조건에 맞는 건수이며 한 페이지는 최대 20행이다. 다음 페이지는 `nextCursor`를 `--cursor`로 전달하고 필터 지정을 그대로 유지한다. `--report-status`를 추가·변경·제거하면 서버가 기존 커서를 `cursor-expired`로 거부한다.
- `policy-cli.mjs`는 `--module terminal|clipboard.text-image`와 `--comparison different|same|unknown`을 함께 받는다. `different`와 `same`은 선택한 모듈의 로컬 정책과 유효값을 비교한다. `unknown`은 최신 결속에서 쓸 수 있는 근거가 없는 경우다. 미보고, 오래된 보고, 보고 정지, 수집 장애 등이 포함된다.
- `policy-cli.mjs`에서 `--change lower|changed|incomparable`과 `--comparison`은 각각 `--module terminal|clipboard.text-image`이 필요하며 서로 함께 쓸 수 없다. 합성 서버의 단일 그룹용 `serviceReaders[]` 항목에 `"permission": "policy-evidence:read"`와 `"policyChangeFilter": true`를 함께 지정한다. 정책 조회 권한이 있는 서비스가 이 옵션 없이 `change`를 요청하면 HTTP 403 `forbidden`이다. 정책 조회 경로가 있을 때 유효하지 않거나 다른 권한용인 토큰은 HTTP 401 `unauthenticated`, 경로가 없으면 HTTP 404 `not-found`다. API는 현재 결속에서 수락한 최근 두 보고의 순번이 연속이고 비교 가능할 때 버전 하락을 `lower`, 동일 버전의 유효값 변경을 `changed`로 분류한다. 비교 근거가 부족하면 `incomparable`이다. `change` 조회에서만 각 행에 `"change": "<module>:<change>"`(예: `"change": "terminal:lower"`)를 추가한다. 과거 값과 발급 이력은 제공하지 않는다.
- `watch-cli.mjs --state waiting|received|expired|interrupted|cancelled|attention`은 조회 시점의 보고 확인 상태로 검색한다. `attention`은 만료·중단·취소(`expired`, `interrupted`, `cancelled`)를 포함한다. `--device`, `--operation-id`와 함께 쓰면 모든 조건을 적용한다.
- 세 CLI 모두 `--device`를 함께 쓸 수 있다. 필터 적용 후 건수를 계산하고 한 페이지에 최대 20건을 반환한다. 결과가 없으면 `total: 0`, `items: []`, `nextCursor: null`이다.
- 이어받을 때는 동일한 그룹 권한, 기기 조건, 필터를 유지하고 직전 응답의 `nextCursor`를 `--cursor`에 전달한다. 커서가 만료되거나 조회 범위·필터·서버 스냅샷이 바뀌면 이어받기가 거부될 수 있다. 이 경우 커서를 빼고 첫 페이지부터 조회한다.

### 다음 상태 보고 확인 점유

승인된 설치본은 mTLS 보고 포트에서만 `POST /api/management/report-lease`를 호출할 수 있다. `claim`은 `action`, `id`, `generation`, `requestId`, `sequence`를 보낸다. `start`는 같은 요청 값에 점유 응답의 `operationId`, `attempt`를 추가한다. `requestId`와 `operationId`는 소문자 UUID v4다. 보고 순번은 서버가 마지막으로 수락한 순번보다 커야 한다.

- 관리자가 만든 단일·일괄 확인 작업의 대기 기기에만 점유가 생긴다. `leased` 응답의 `expiresAt`은 60초와 원래 확인 만료 시각 중 이른 값이다. 같은 요청의 반복은 점유가 유효하고 시작 전일 때 같은 응답을 돌려준다. 시작 전 점유가 만료되면 새 요청 ID로 시도할 수 있으며 작업당 최대 3회다.
- `started` 응답은 한 번만 반환한다. ACK 유실, 시작 후 만료, 시계 역전 이후에는 재시작할 수 없다. 사용할 수 있는 작업이나 점유가 없으면 `idle`을 반환한다. 잘못된 본문은 `400 invalid-report-lease`, 인증·결속 불일치 또는 보고 정지는 `403 forbidden`이다.
- 일반 상태 보고는 기존 경로에서 계속 수락한다. 시작된 점유는 유효 시간 안에 같은 순번이 수락되면 `received`로 기록한다. 점유·시작·보고 수락은 서버 기록이며, 명령 실행이나 부작용 성공의 증거로 사용할 수 없다.
- 점유·시작·만료·종료·수신·확인 중 전환마다 같은 트랜잭션에서 점유 행 1건과 감사 행 1건을 저장한다. 커밋 전에 전체 변경이 정확히 2건인지 확인하고, 다시 읽은 점유 행의 11개 열과 새 감사 행의 작업 ID·시도 번호·상태·기록 시각을 예정 값과 대조한다. 변경 건수나 값이 다르면 트랜잭션을 롤백한다.
- 최신 시도가 시작 전에 만료된 3차 점유(`expired`)이면 같은 확인 작업의 점유 3회 한도에 도달한 것이다. 시작 후 만료된 시도는 `checking`으로 남는다. 관리자 화면에서 두 상태를 구분하며, 일괄 조회에는 한도에 도달한 기기 수를 표시한다.
- 재기동 후 관리자는 단일 또는 일괄 확인의 **설치본 시도 조회**를 다시 열고, 같은 기기·등록 세대·작업 ID·시도 번호의 예정 보고 순번을 설치본의 마지막 온전한 현장 저널 행과 수동 대조한다. 설치본의 `--check` 결과와 서버의 최근 수락 보고 순번도 함께 확인한다. 저널이 없거나 기록이 불완전하면 수락 여부를 미확인으로 두고 같은 작업을 다시 실행하지 않는다.

### 승인 설치본에서 보고 확인 한 번 처리

```bash
node integration/management/report.mjs "$TEST_DIR/report.json" --watch-once
```

`--watch-once`는 Linux·macOS의 초기화된 보고 도구에서 단독 옵션으로 사용한다. 기존 보고 설정과 인증서 결속, 상태 파일 및 잠금을 사용한다. Windows에서는 점유 요청 전에 중단한다. 주기 실행과 수동 일반 보고, 초기화, `--check`, 개인 사용 경로는 기존 방식으로 동작한다.

- 대기 작업이 없으면 `{"state":"idle"}`을 출력한다. 로컬 순번을 그대로 유지하고 일반 보고를 보내지 않는다.
- 작업을 점유하면 상태 파일 옆에 작업별 저널을 소유자 전용으로 새로 만든다. `starting`과 로컬 순번을 차례로 영속화한 뒤 시작 요청을 한 번 보낸다. 일치하는 시작 응답을 받으면 `sending`을 영속화하고 같은 순번의 일반 보고를 한 번 전송한다.
- 유효한 보고 ACK를 기한 안에 확인하고 `accepted` 기록을 영속화하면 `{"state":"accepted"}`를 출력한다. 이는 일반 상태 보고의 수락을 뜻한다. 관리자 작업의 최종 상태는 관리자 조회에서 확인한다.
- 취소, 만료, 응답 유실, 기록 실패는 고정된 한국어 안내와 종료 코드 1로 처리한다. CLI 로그에는 보고 본문, 비밀값, 개별 작업 식별자를 출력하지 않는다. 저장된 순번은 되돌리지 않는다.

마지막 기록이 `starting` 또는 `sending`이거나 파일이 비어 있거나 일부만 기록된 경우 확인이 필요하다. 네트워크 응답 유실과 로컬 기록 실패가 겹칠 수 있으므로 파일만으로 서버 수락 여부를 판단할 수 없다. 같은 작업 ID는 새 시도로 다시 점유되어도 기존 파일이 실행을 차단한다.

1. 저널을 그대로 보존하고 접근을 소유자로 제한한다. 저널에는 작업 식별자와 순번이 있으므로 공유 로그에 첨부하지 않는다.
2. 설치본에서 `--check`로 결속과 순번을 대조한다. 관리자는 확인 작업의 현재 상태와 해당 기기의 최근 수락 보고를 조회한다.
3. 기존 작업을 완료할 수 없고 확인이 여전히 필요하면, 관리자가 상태를 확인한 뒤 취소할 수 있는 기존 작업을 취소하고 새 작업을 생성한다. 새 작업에는 별도 작업 ID가 부여된다.

기한은 서버가 발급한 UTC 시각이며 설치본도 실행 중 현지 시계로 비교한다. 시계 오차나 서버 수락과 로컬 영속화 사이의 중단으로 양쪽 상태가 일시적으로 다를 수 있다. 관리자 조회와 로컬 순번을 함께 대조한다.

### 보고 확인 시도 내역 조회

조직 관리자는 기기 상세에서 현재 보고 확인 작업의 시도 내역을 직접 불러올 수 있다. 각 시도의 예상 보고 순번과 점유·시작·만료 시각을 표시한다. 빈 목록은 현재 작업에 기록된 시도가 없다는 뜻이다.

일반 상태 보고로도 작업이 `received`가 될 수 있다. 개별 시도의 `received`는 서버가 해당 순번의 보고를 수락했다는 뜻이다. 확인 중인 시도는 설치본의 로컬 저널과 보고 순번을 대조한다. 결과가 불확실하면 다시 실행하지 않는다.

인증된 브라우저에서 `GET /api/management/report-watches/<id>` 요청에 `X-Rete-Watch-Attempts: 1` 헤더를 한 번만 보내면 기존 응답에 `attempts`와 `asOf`가 추가된다. 값이 잘못되거나 중복된 경우 또는 보고 확인 POST 요청에 이 헤더를 사용한 경우 `400 invalid-watch`를 반환한다.

일괄 확인에서는 작업을 시작한 조직 관리자가 작업 ID를 입력하고 **설치본 시도 조회**를 선택한다. API를 직접 호출할 때는 인증된 세션으로 `GET /api/management/report-watch-batches/<operationId>`에 `X-Rete-Watch-Attempts: 1` 헤더를 한 번 보낸다. 헤더를 생략하면 기존 응답을 받는다. 잘못된 값, 중복 헤더 또는 일괄 확인 생성 POST에 이 헤더를 사용하면 `400 invalid-watch-batch`를 반환한다.

선택 응답의 `asOf`는 서버가 결과를 정산한 UTC 시각이다. `attempts`는 `items`와 같은 순서이며 각 행의 `id`, `watchId`, 시도 목록을 제공한다. `busy`·`suspended` 행은 `watchId: null`과 빈 목록을 반환한다. 기기에서 후속 작업을 시작했어도 일괄 확인 당시의 작업 ID로 조회한다. 대상 결속이 바뀌면 전체 조회가 숨겨지고, 시도 기록이 손상되면 `503 unavailable`을 반환한다. 조회로 새 작업이나 시도를 시작하지 않는다.

일괄 **설치본 시도 조회**의 **후속 점검만** 필터(PRD-225)는 기존 점검 대상에 더해, 개별 작업 ID가 있고 최신 시도가 결과 미확인(`checking`)이거나 세 번째 점유가 시작 전에 만료된(`expired`) 기기를 포함한다. 원작업 상태·검색·설치본 시도·등록 세대 필터도 모두 충족해야 표시된다. 이 추가 조건은 설치본 시도 조회 화면에만 적용된다.

정기 보고가 수락되면 원작업이 `received`가 될 수 있다. 수락된 보고 순번이 해당 시도의 예정 순번과 다르면 시도는 `checking`으로 남는다. 결과 미확인 또는 세 번째 점유 만료가 표시되면 설치본 현장 저널과 서버 보고 순번을 수동 대조한다. 목록에 표시돼도 재실행 권한은 생기지 않으며, 콘솔은 같은 작업을 자동으로 재실행하지 않는다.

### 현장 저널 대조 (PRD-189)

1. 조직 관리자 기기 상세에서 현재 보고 확인 작업의 **설치본 시도 조회**를 실행하고 **현장 저널 대조**를 연다.
2. 설치본에서 해당 작업의 마지막 온전한 저널 행을 확인한다. 기기 ID(`id`), 등록 세대(`generation`), 작업 ID(`operationId`), 시도 번호(`attempt`), 보고 순번(`sequence`)을 각각 직접 입력하고 행에 기록된 단계(`starting`, `sending`, `accepted`)를 선택한다. 기기 ID는 ASCII 영문 대소문자, 숫자, 밑줄, 하이픈으로 구성된 1~64자(`[A-Za-z0-9_-]{1,64}`), 작업 ID는 소문자 UUID v4 형식이다. 세대와 순번은 앞에 0이 없는 양의 십진 안전 정수이며 시도 번호는 1~3이다. 마지막 행이 없거나 일부만 기록됐다면 값을 추정하지 않는다.
3. 대조를 실행한다. 다섯 값이 모두 일치하고 해당 시도가 서버에서 `received`, 현장 저널에서 `accepted`이면 일반 상태 보고가 수락됐다는 뜻이다. 명령 실행, 설치 성공, 작업 완료를 입증할 별도 근거가 필요하다. 그 밖의 단계와 서버 상태 조합은 수락 미확인으로 본다.

불일치나 미확인이면 먼저 원본 행과 입력값을 확인하고 기기 상세의 현재 등록 세대와 시도를 다시 조회한다. 기기 이름이나 순번이 같아도 이전 세대 기록을 현재 세대에 연결하지 않는다. 근거가 부족하면 미확인으로 두고 같은 작업을 재실행하지 않는다.

저널 원문을 붙여 넣거나 업로드하지 않는다. 인증서, 개인 키, 토큰, 자격 증명, 보고 본문 등 민감정보는 입력하지 않는다. 대조는 브라우저에서만 수행하며 입력을 저장하거나 서버로 전송하지 않는다. 수동 입력은 오기입이나 잘못 고른 저널 행까지 검증할 수 없으므로 결과는 시도를 조회한 시점의 참고 자료로만 사용한다.

### 일괄 확인 후속 점검

작업을 시작한 조직 관리자는 작업 ID를 입력하고 **후속 점검**을 선택한다. API에서는 인증된 세션으로 `GET /api/management/report-watch-batches/<operationId>`에 `X-Rete-Watch-Follow-Up: 1`을 한 번 보낸다. 값이 다르거나, 헤더가 중복되거나, 시도 조회 헤더와 함께 보내거나, 일괄 확인 생성 POST에 사용하면 `400 invalid-watch-batch`를 반환한다. 후속 점검 헤더를 생략하면 기존 일반 조회와 시도 조회 계약이 적용된다.

응답의 `asOf`는 전체 조회에 공통으로 적용한 UTC 밀리초 정밀도 기준 시각이다. `followUp`은 `items`와 같은 길이·순서의 `{id, status, lastReportAt, lastSequence}` 목록이다. 상태와 보고 필드는 일괄 확인 기기 상세와 같은 의미를 가진다. 후속 점검에서 확인 필요 필터를 켜면 원작업의 제외·미완료 또는 현재 상태가 `normal` 외인 행을 확인할 수 있다. 원작업 결과는 `items`에 남는다.

**현재 보고 상태** 필터는 조회 기준 시각의 상태를 기준으로 원작업 보고 확인 상태, 검색, 후속 점검 조건과 함께 적용된다. 각 옵션의 대수는 필터 적용 전 전체 대상 기준이며 해당 상태가 없으면 0대로 표시한다. 필터 변경은 화면에 표시할 결과만 좁힌다.

수집 장애는 사업장 수집 경로부터 점검한다. 이 상태만으로 개별 기기 장애나 작업 재실행 필요 여부를 판단할 수 없다. 보고 정지는 수신 재개 여부를 확인한다. 두 상태의 마지막 수신 순번과 시각은 과거 기록이다. 판정 보류는 조회 기준 시각을 확인한다. 보고 지연·최초 미보고·장기 미보고는 개별 기기의 보고 경로를 점검하며, 접속 가능 여부는 별도로 확인한다. 보고 정상은 보고 수신 근거이며 접속 가능 여부나 원작업 성공을 보장하지 않는다.

#### 미완료 종료 시각 대조 (PRD-260)

유효한 후속 점검 응답에서 만료·중단·취소된 원작업의 종료 시각을 같은 기기의 최신 정기 보고 수신 시각과 비교한다. 현재 보고 상태가 정상·지연·장기 미보고이고 양의 안전 정수 순번과 `asOf` 이하의 유효한 수신 시각이 있으면, 종료보다 늦을 때 **종료 후 수신**, 같거나 빠를 때 **종료 시점 또는 이전 수신**으로 표시한다. 최초 미보고이고 수신 시각과 순번이 모두 비어 있으면 **수신 기록 없음**으로 표시한다. 그 밖의 원작업 상태는 **대상 아님**으로 표시한다.

수집 장애·보고 정지·시각 판정 보류는 과거 수신 기록이 있어도 **대조 보류**로 표시한다. 기기 ID 불일치, 잘못된 시각, `asOf` 이후 종료 또는 불충분한 수신 근거도 보류한다. 수집 장애가 표시되면 개별 기기보다 사업장 수집 경로를 먼저 점검한다.

이 필터는 현재 보고 상태·검색·원작업 등 기존 조건과 교집합으로 적용된다. 옵션별 대수는 필터 적용 전 전체 대상 기준이다. 필터를 바꾸면 열린 상세·선택·재확인 계획을 지우고, 새 응답·모드 변경·초기화 시 **전체**로 돌아간다. 대조는 화면 표시만 좁히며 원작업 결과와 집계, 재확인 가능 조건은 그대로 적용된다.

종료 후 수신은 정기 보고가 들어왔다는 근거다. 원작업 성공·장애 복구·재실행 권한은 각각 별도로 확인한다. 대조 결과에 따라 작업을 자동으로 재실행하지 않는다.

서버는 최대 100대 전체의 현재 등록 결속과 조회 권한을 다시 확인한다. 기기별 조회 감사와 일괄 조회 감사를 한 트랜잭션에 기록하며, 대상 불일치나 감사 실패 시 전체 조회를 거부하고 정산·감사 기록을 롤백한다. 후속 점검은 조회 기능이며 새 일괄 작업이나 재시도를 시작하지 않는다.

### 지연 후 보고 간격 (PRD-228)

관리자 그룹 화면은 서버 수신 시각을 기준으로 지연 직전 보고부터 지연 후 첫 수신까지의 간격을 표시한다. 첫 간격이 180초를 초과하면 관찰을 시작하며, 다음 보고가 첫 수신 후 180초 이내에 도착해 확정되면 첫 수신부터 두 번째 수신까지의 간격도 표시한다. 간격은 밀리초까지 초 단위로 표시한다. 확정은 연속 수신의 근거다. 지연 원인 해소와 수집 장애 종료는 별도로 확인한다.

서버는 현재 등록 결속·보고 제어 리비전·사업장 수집 장애 세대와 직전 수신 순번·시각이 일치하는 기존 근거의 시각을 검증한다. 새 근거를 저장하면 해당 쓰기가 정확히 한 행을 변경했는지 확인하고, 결속으로 다시 읽은 8개 열을 기대값과 대조한다. 보고 확인 작업과 최초 수신 기록을 포함한 후속 쓰기 뒤, 커밋 직전에도 같은 값을 재확인한다.

일치한 기존 근거가 손상됐거나 새 근거의 쓰기 건수나 재조회 값이 어긋나면 보고 전체를 롤백하고 `503 unavailable`을 반환한다. 실패한 순번은 소비되지 않으므로 같은 순번으로 다시 보고할 수 있다. 관리자 화면의 마지막 수락 순번과 서버 수신 시각을 대조해 해당 보고가 반영됐는지 확인한다.

그룹 복구 화면(PRD-233)은 조회 기준 시각의 보고 정지, 시각 판정 보류, 보고 지연을 구분한다. **보고 정지 기기 보기**는 같은 사업장·그룹에서 `reportMode=suspended`로 현재 목록을 다시 조회하므로 복구 화면의 집계와 조회 시점이 다를 수 있다. 수신 시각이 조회 기준보다 늦은 기기는 판정 보류로 표시하며, 서버 시각과 수집 기록을 확인한 뒤 다시 조회한다. 지연 기기는 개별 보고 경로를 확인한다. 이 조회는 보고를 재개하거나 경보를 종료하지 않으며, 연속 수신만으로 경보 종료를 판단할 수 없다.

정상 보고 대조(PRD-262)는 같은 조회 시각의 전체 그룹 정상 대수를 최근 24시간 내 지연 후 첫 수신만 확인된 기기, 연속 두 번 수신이 확인된 기기, 해당 기간 지연 후 수신 근거가 없는 기기로 나눈다. 집계는 선택한 단계나 목록 상한과 무관하다. 단건 조회, 사업장 수집 장애, 영향 집계가 없는 응답에서는 이 대조를 표시하지 않는다.

예를 들어 20대 중 19대가 지연 후 두 번째 수신까지 확인됐다면, 나머지 1대가 현재 정상이고 최근 지연 후 수신 근거가 없을 때는 정상 대조의 근거 없음에 포함된다. 아직 지연 중이면 현재 지연 합계에서 확인한다. 이 집계만으로 기기들이 같은 장애의 영향을 받았는지, 원인이 해소됐는지, 경보를 종료해도 되는지 판단할 수 없다.

대수가 있는 다른 단계로 전환하거나 현재 단계 필터를 해제하면 같은 사업장·그룹을 다시 조회하고 단계 선택기도 맞춘다. 선택한 단계가 0대여도 필터를 해제할 수 있다. 조회 중 이전 근거는 숨기며 새 조회 시각에 따라 대수가 달라질 수 있다. 조회는 기기나 작업 상태를 변경하지 않는다.

### 팀 주소록에서 임시 기기 공유

`memberTeams`를 설정하면 관리자는 조직 클라이언트 목록의 **팀 주소록**에서 전체 공유를 확인할 수 있다. 공유 또는 회수는 기기 상세의 **팀 주소록**에서 대상을 확인한 뒤 실행한다. 조회자는 현재 소속 팀에 공유된 기기 중 자신의 사업장 범위에 속한 기기만 볼 수 있다. 공유는 기기 참조를 1시간 동안 표시한다. 서버가 재시작되거나 기기의 현재 등록 결속 또는 배정이 바뀌면 공유가 만료된다. 접속·실행 권한과 개인 주소록은 기존 방식으로 관리한다.

인증된 브라우저에서 `GET /api/management/team-book`에 현재 `/me`의 `scopeRevision`을 `X-Rete-Scope-Revision` 헤더로 한 번 보낸다. 쿼리와 GET 본문은 생략한다. 응답의 `asOf`와 `expiresAt`은 UTC 밀리초 ISO 시각이다. 관리자에게는 전체 팀과 변경용 `revision`을 반환한다. 조회자의 `teams`는 빈 배열이고 `revision`은 `null`이다.

조직 관리자는 `GET /api/management/team-book` 요청에 `X-Rete-Team-Coverage: 1` 헤더를 한 번 추가해 팀 주소록 공유 현황을 조회할 수 있다. 응답 최상위의 `coverage`는 주소록 필터를 적용하기 전, 관리자가 조회할 수 있는 전체 레지스트리 범위에서 동일한 스냅샷을 기준으로 등록 기기 수(`registered`), 공유 기기 수(`shared`), 미공유 기기 수(`unshared`)를 중복 없이 집계한다. 보고가 중지돼도 등록 상태를 유지하는 기기는 포함하며, 등록 예정이거나 퇴역한 기기와 세대가 일치하지 않는 기기는 제외한다. 여러 팀에 공유한 기기도 `shared`에 한 번만 집계한다. 이 통계는 주소록에 기기가 표시되는 범위만 나타내며 연결 권한을 부여하지 않는다. 미공유 기기 목록은 제공하지 않는다.

관리자는 같은 URL에 동일 Origin과 같은 scope 헤더를 사용해 JSON 본문(최대 4096바이트)을 POST한다. 공유는 `{action:"share",revision,id,editVersion,teamId}`, 회수는 `{action:"revoke",revision,grantId}`를 보낸다. 공유의 `editVersion`은 현재 기기 상세에서 가져온다. 성공 응답은 갱신된 전체 주소록이다. 팀과 기기 조합마다 활성 공유 하나, 전체 최대 100개를 허용한다. `409 stale-team-book`이 반환되면 목록과 기기 상세를 새로 조회하고, 대상이 맞는지 확인한 뒤 변경을 명시적으로 다시 요청한다.

서버는 조회·공유·회수마다 `team_book_audit`에 감사 행 한 건을 기록하고 같은 트랜잭션에서 모든 값을 대조한다. 조회 감사에는 반환 건수가 남는다. 감사 저장·대조·커밋에 실패하면 `503 unavailable`을 반환하고 공유·회수 변경을 롤백한다. 회수 실패 시 기존 공유가 계속 유효할 수 있다. 오류가 해소되면 관리자는 최신 주소록을 조회해 공유 상태와 회수 대상을 확인하고, 공유가 여전히 활성 상태면 최신 리비전으로 회수를 다시 요청한다.

### 팀 주소록 검색 및 만료 예정 확인

조직 기기 목록에서 **팀 주소록**을 연다. 기기 ID는 앞뒤 공백과 대소문자를 무시해 일부만 입력해도 찾을 수 있다. 팀은 같은 이름일 경우 ID로 구분하고, 사업장은 ID로 고른다. **15분 이내**를 선택하면 조회 기준 시각 이후 15분 안에 만료되는 공유만 표시한다. 각 조건은 함께 적용되며, **초기화**로 조건을 모두 지울 수 있다.

검색 범위는 현재 관리자 또는 조회자에게 허용된 공유 목록이다. 요약에서 전체 공유, 일치 공유, 일치 기기, 일치 공유 중 만료 예정인 건수를 확인한다. 같은 기기가 여러 팀에 공유돼도 일치 기기 수에는 한 번만 센다. 목록은 일찍 만료되는 공유부터 10건씩 표시하며, **더 보기**로 다음 10건을 연다. 조건을 바꾸면 첫 10건부터 표시한다. 조회된 공유가 없는 경우와 조건에 맞는 공유가 없는 경우는 별도로 안내한다.

**공유 범위**에서 **전체**, **한 팀**, **여러 팀**을 선택할 수 있다. 각 행의 **조회 범위 내 N개 팀**은 같은 사업장·기기 ID·등록 세대에 대해, 검색 조건과 페이지 구분을 적용하기 전 현재 열람 가능한 공유 목록에서 중복을 뺀 팀 수다. **여러 팀**은 두 팀 이상인 경우를 표시하며, 다른 검색 조건과 함께 적용된다. 이 목록으로는 조회 범위 밖의 공유나 기기의 미공유 여부를 확인할 수 없다.

기준 시각과 만료 시각은 한국 표준시(KST)로 표시한다. 만료 예정 표시는 서버 조회 시각을 기준으로 계산한다. 최신 목록은 **다시 조회**로 불러오며 검색 조건도 초기화된다. 공유와 회수는 권한이 있는 관리자가 기기 상세에서 실행한다.

### 다른 탭에서 팀 주소록 변경 후 다시 조회

같은 관리 웹 출처와 브라우저 저장소 파티션에서 팀 공유·회수 또는 기기 분류 저장이 성공하면, 통지를 받은 다른 열린 팀 주소록은 기존 행과 조회자 목록, 확인 창을 닫고 이전 요청에서 늦게 도착한 목록을 폐기한다. 최신 목록은 사용자가 **다시 조회**를 눌러 불러온다. 자동 조회는 하지 않는다.

탭 간 통지는 다시 조회하라는 힌트다. 브라우저가 탭 간 통지를 지원하지 않거나 전달에 실패하면 열린 화면에 이전 내용이 남을 수 있다. 다른 브라우저, 저장소 파티션, 기기로의 실시간 전파는 보장하지 않는다. 접근 여부는 서버의 기존 권한 검사와 공유 만료 기준에 따른다. 통지로 접근 권한이 생기거나 모든 사본이 철회됐다고 판단할 수 없다. 기기 실행과 개인 모드는 기존 방식으로 동작한다.

### 팀 주소록 공유 이력

조직 관리자는 **조직 정보 > 구성원 > 팀 주소록 공유 이력**에서 명시적 공유와 회수 기록을 조회한다. 기록은 서버 재시작 뒤에도 남으며, 팀 설정이 사라졌거나 기기가 삭제·교체된 경우에도 현재 조직과 조회 가능한 사업장의 당시 기기 ID, 팀 ID, 사업장 ID, 세대를 표시한다. 만료·재시작·배정 변경 이후에도 저장된 이력으로 당시 변경을 확인할 수 있다. 활성 공유는 **팀 주소록**에서 확인한다.

인증된 관리자 세션으로 `GET /api/management/team-book-audit`를 호출한다. 현재 `/me`의 `scopeRevision`을 `X-Rete-Scope-Revision` 헤더로 한 번 보내고 본문은 생략한다. 선택 쿼리 `device`, `team`은 유효한 ID와 완전 일치하며, `action`은 `share` 또는 `revoke`다. 선택 쿼리 `generation`은 `device`와 함께 지정하며, 앞에 0이 없는 ASCII 십진 정수(1~9007199254740991)만 허용한다. `device` 없이 지정한 세대, 범위를 벗어난 세대, 공백·지수 표기·부호·소수점이 포함된 세대, 빈 값, 중복 키, 지원하지 않는 키에는 `400 invalid-query`를 반환한다. 서버는 기기 ID·세대·팀·작업 조건과 조회 가능한 사업장 범위를 함께 적용한 뒤 전체 건수를 집계하고 페이지를 나눈다. 세대는 공유·회수 기록에 저장된 당시 등록 세대를 뜻하며, 현재 등록부와 대조하지 않는다.

응답은 `{scopeRevision,device,team,action,total,items,nextCursor}`다. `device`, `team`, `action`을 생략하면 해당 응답 값은 `null`이다. `generation`을 지정하면 응답 최상위에 요청과 정확히 일치하는 숫자 `generation`을 반환하며, 모든 행의 `generation`도 같은 값이다. 일치 기록이 0건이어도 최상위 값은 반환한다. `generation`을 생략하면 최상위 키만 생략하고 기존 응답 형식과 각 행의 세대 값은 유지한다. `total`은 일치 기록 전체 건수이고 `items`는 최신 삽입 기록부터 최대 20건이다. 각 행에는 `action`, `recordedAt`, `expiresAt`, `id`, `teamId`, `siteId`, `generation`, `grantId`, `actor`가 있다. 시각은 UTC 밀리초 ISO 형식이다. 회수 행에도 최초 공유 당시 예정 기한을 표시한다. `actor`는 조회 관리자 본인이 기록한 변경이면 `self`, 다른 관리자면 `admin`이다.

조직 탭이나 기기 상세에서 **공유 당시 사업장**을 선택하고 **적용**을 누르면 기록에 저장된 당시 사업장 ID로 조회한다. 선택 목록에는 현재 조회가 허용된 사업장의 이름과 ID가 표시된다. **전체 사업장**은 현재 허용 범위의 모든 사업장을 포함한다. 사업장과 등록 세대 조건을 함께 쓰면 둘 다 일치하는 기록만 표시한다. 이력으로 확인할 수 있는 것은 기록 당시의 공유·회수이며, 현재 기기의 사업장이나 실제 접근 권한은 별도로 확인해야 한다.

API의 선택 쿼리 `site`에는 현재 조회가 허용된 사업장 ID 원문을 보낸다. 앞뒤 공백, 한글, `+`, `&`도 원문 그대로 보존하도록 URL 인코딩한다. 빈 값, 공백뿐인 값, 중복 키, 허용 범위 밖 ID에는 `400 invalid-query`를 반환한다. 서버는 기록에 저장된 당시 사업장 ID와 일치하는 행에 기존 조건을 함께 적용한 뒤 건수를 집계하고 페이지를 나눈다. `site`를 지정하면 일치 행이 0건이어도 응답 최상위에 동일한 `site`를 반환하며, 모든 행의 `siteId`가 요청 값과 일치한다. 생략하면 응답 최상위에서도 `site`를 생략한다.

다음 페이지는 세대와 사업장 각각의 값 또는 생략 여부를 포함해 같은 조건과 범위 헤더에 `cursor=<nextCursor>`를 추가해 요청한다. 커서는 최초 요청의 조건과 범위에 묶이며, 유효한 조건이라도 세대나 사업장을 추가·제거·변경하면 `400 cursor-expired`를 반환한다. 마지막 페이지의 `nextCursor`는 `null`이다. 커서는 최초 발급부터 5분간 유효하다. 같은 조건에 일치하는 변경 기록이 새로 추가되거나 커서 검증에 실패해 `400 cursor-expired`가 반환되면 커서를 빼고 첫 페이지를 다시 조회한다.

성공한 페이지마다 `team_book_audit_access`에 해당 관리자와 반환 건수를 한 번 기록하고 같은 트랜잭션에서 대조한다. 일치 기록의 공유·회수 짝은 페이지와 필터 밖까지 검증한다. 기록 손상이나 조회 감사 저장·대조·커밋 실패 시 `503 unavailable`을 반환한다. 대조 범위는 로컬 DB의 새 감사 행과 조회 시 확인하는 기록의 일관성이다. 과거 감사 기록의 진위·완전성을 독립적으로 확인하려면 외부 증거가 필요하다.

합성 레지스트리 회귀는 `node --test integration/management/team-book-audit.test.mjs`로 실행한다.

### 그룹 변경 전 팀 주소록 공유 영향

팀 주소록을 지원하는 조직에서 관리자는 단일·일괄 그룹 변경 검토 중 **팀 공유 확인**을 함께 실행할 수 있다. 결과에는 기기별 및 전체 현재 공유 건수와 그룹 변경으로 해제될 예상 건수가 표시된다. 그룹이 그대로인 기기도 현재 건수에는 포함된다. 결과는 `asOf` 시점의 예상치이며 이후 공유·회수·만료로 달라질 수 있다. 별칭·담당자·태그 등 다른 배정 변경도 현재 공유를 무효화할 수 있다.

인증된 관리자 세션으로 기존 `POST /api/management/group-impact` 본문 `{targets:[{id,editVersion}],group}`과 동일 Origin을 사용한다. 한 사업장의 대상을 선택하고 현재 `editVersion`을 보낸다. `X-Rete-Team-Book-Impact: 1`을 한 번 보내면 각 `items` 행에만 `teamShares`가 추가된다. 전체 현재 건수는 모든 행의 `teamShares` 합계이며 최대 100이다. 해제 예상 건수는 `changed: true`인 행의 `teamShares` 합계다. 헤더를 생략하면 기존 응답을 받는다. 잘못된 값, 중복 헤더 또는 `POST /api/management/assignments`에서 이 헤더를 사용하면 `400 invalid-assignment`를 반환한다.

서버는 서비스 조회 범위와 활성 공유를 같은 기준 시각에 평가한다. 성공한 선택 조회는 `group_impact_audit`와 `group_share_impact_audit`에 각 한 행을 기록한다. 두 감사와 DB 변경은 같은 트랜잭션에서 처리된다. 감사 실패 후에도 이미 관측한 만료·시계 역행·결속 무효화는 유효하다. 조회는 배정을 저장하거나 공유를 회수하지 않는다.

합성 레지스트리 회귀는 `node --test integration/management/group-share-impact.test.mjs`로 실행한다.

그룹 이동 저장 결과가 서버의 커밋 전 검증과 일치하지 않으면 배정 변경, 변경 이력, 저장 영수증이 배치 전체에서 롤백된다. 저장 실패 시 기기 목록이나 상세를 다시 조회해 현재 그룹, 등록 세대, 편집 버전과 팀 공유 상태를 확인한다. 실패 원인이 해소되고 이동이 여전히 필요하면 최신 상태를 기준으로 대상을 다시 선택해 저장한다. 검증 범위는 서버 등록부의 배정·버전, 변경 이력, 이동 전 그룹의 보고 감시 범위 해제까지다. 실제 설치본 교체, 새 그룹에 대한 설치본 증명, 독립 감사 보관은 별도로 확인한다.

### 그룹 설치 전 점검 대상 조회

조직 관리자는 `GET /api/management/group-preflight?site=s1&os=linux&gap=stale&reason=evidence`로 그룹 설치 전 점검 대상을 조회한다. `os`는 선택이며 `windows`, `macos`, `linux`, `unknown` 중 하나만 지정한다. 마지막으로 보고된 OS를 기준으로 하며 지연·정지 보고도 포함하고, `unknown`은 미보고를 뜻한다.

선택 조건 `gap`은 `suspended`(보고 정지), `outage`(사업장 수집 장애), `never`(최초 미보고), `stale`(보고 지연 또는 미래 시각), `missing`(최신 보고에 점검 정보 누락) 중 하나를 받는다. 보고 정지는 사업장 수집 장애보다 우선한다. 수집 장애는 사업장 상태이며 개별 기기의 고장 여부는 이 조회로 판단할 수 없다. 응답 최상위의 `gap`은 지정한 경우에만 표시한다. 권한과 사업장·그룹 존재 확인을 먼저 수행하며, 빈 값·중복·지원하지 않는 값은 `400 invalid-query`다.

사업장·그룹 범위에서 OS, 기기 ID 완전 일치, 근거 상태의 교집합으로 `total`과 `counts`를 집계한다. 이후 `reason`으로 행을 거르고 기기 ID 순으로 최대 20건을 반환한다. `gap`과 `reason=clear`를 함께 쓰면 행은 비어도 `total`과 `counts.evidence`는 집계한 값을 유지한다. 기기 하나를 재확인하면 콘솔은 `os`, `gap`, `reason`을 초기화하고 정확한 기기 ID와 사업장·그룹을 유지한다. 조회 중 기기 설정 변경이나 설치는 수행되지 않는다.

### 일괄 설치 전 점검 후속 조치

관리자 콘솔은 설치본마다 다음 순서에서 처음 해당하는 후속 조치 하나를 표시한다.

1. **점검 근거 확인** — 점검 결과 없음, 보고 정지, 수집 장애, 최초 미보고, 보고 지연 또는 점검 정보 누락
2. **설치 공간 확보** — 설치 공간 부족
3. **운영체제 조치** — Windows, macOS 또는 Linux에서 조치가 필요하다는 사유가 표시됨. 공간이 충분해도 해당할 수 있다.
4. **진단 정보 확인** — 진단 정보 미확인
5. **해당 사유 없음** — 위 사유에 모두 해당하지 않음

후속 조치별 대수는 필터 적용 전 전체 조회 결과를 기준으로 하며 설치본당 한 번만 집계한다. 기존 사유별 집계에서는 한 설치본이 여러 항목에 포함될 수 있다. 함께 해당하는 사유는 각 행의 상세에서 확인한다.

후속 조치 필터는 기존 상태·사유·플랫폼 상태·기기 ID·버전 조건의 교집합을 표시한다. 기본값은 **전체**이며, **전체 조건 초기화**를 누르거나 새로 조회하면 모든 필터가 기본값으로 돌아간다.

분류와 필터는 서버의 기존 읽기 전용 결과를 사용하며 추가 요청을 보내지 않는다. 설치본의 배포·복구 필요 여부, 실제 설치나 작업 성공 여부, 접속 가능 여부는 별도로 확인한다. 재시도 대상은 관리자가 직접 판단한다.

### Windows·macOS·Linux 플랫폼 점검 보고 대조

기기 상세에서 서버 수신 시각을 먼저 확인한다. 지연·수집 장애에 표시되는 이전 보고는 당시 값이다. 현재 상태는 현장에서 수동으로 다시 확인한다. 일괄 점검의 플랫폼 상태 필터에는 운영체제와 점검 구조, 공간 상태가 일치하는 최신 유효 결과만 집계한다. 대수는 필터 적용 전 조회 전체 기준이며 한 기기가 여러 조건에 중복 집계될 수 있다. 해당 조건은 각 행의 **플랫폼 점검 항목**에 모두 표시된다. 항목이 비어 있으면 권한이나 정상 동작 여부는 별도로 확인한다. 플랫폼 상태는 기존 상태·사유·기기 ID·버전 조건과 함께 적용된다.

Windows의 사용자별 설치 조건은 설치 범위가 사용자별이고 서비스가 해당 없음으로 보고된 경우다. 로그인 세션과 트레이를 확인한다. 시스템 설치에서 서비스가 중지됐거나 없으면 현장 관리자가 서비스 상태와 설치 범위를 확인한다. 설치 범위 미확인은 현장에서 따로 확인한다.

macOS에서는 화면 기록과 입력 제어 권한의 **허용 안 됨**, **재실행 필요**, **미확인**을 각각 표시한다. 재실행 필요는 보고 시점의 권한 상태이며 현재 권한이나 실제 캡처·입력 동작을 보장하지 않는다. 현장에서 권한과 재실행 후 동작을 확인한다.

Linux의 승인 대기는 Wayland 세션에서 화면 캡처 또는 입력 제어에 포털 승인이 필요하다는 보고다. 해당 승인 창은 현장 사용자가 확인하며 중계 연결 상태는 별도로 점검한다. 차단, 그래픽 세션 없음, X11은 보고된 세션과 상태에 맞춰 현장에서 점검한다.

**플랫폼 항목 미확인**(PRD-242)은 필터 적용 전 일괄 점검 결과 전체를 기준으로, 최신 유효 보고에서 아래 플랫폼 항목이 하나라도 `unknown`인 기기를 한 대씩 센다. 보고 도구는 프로세스 아키텍처와 지정 디렉터리의 가용 공간을 확인하고, Linux 그래픽 세션은 `XDG_SESSION_TYPE`이 `x11` 또는 `wayland`일 때만 보고한다. Windows 설치 범위·서비스·트레이·로그인 세션, macOS 화면 기록·입력 제어 권한, Linux 화면 캡처·입력 제어는 도구가 직접 확인하지 않아 미확인으로 보고한다. 공간·아키텍처만 미확인이거나 보고가 누락·지연·정지됐거나 수집 장애가 있으면 이 대수에서 제외한다. 미확인 값만으로 기기 장애나 권한 거부를 판단할 수 없다. 현장에서 필요한 항목을 확인하고 새 보고가 수신된 뒤 같은 기기와 등록 세대로 일괄 점검을 다시 조회한다.

합성 보고의 표시·집계·안내는 `cd client && node --test tests/management/platformSignalView.test.ts`로 확인한다. Windows 사용자별·시스템 설치, macOS 화면 기록·입력 제어, Linux Wayland 포털의 실제 동작은 현장에서 확인한 뒤 동일 기기와 등록 세대의 최신 보고와 대조한다. 콘솔은 기존 일괄 점검 응답으로 조건을 표시하고 필터링하며 추가 네트워크 요청이나 OS 권한 요청을 보내지 않는다. 설치·승인·복구·재실행은 현장에서 수행하며 무인 지원 가능 여부는 실제 세션에서 별도로 확인한다.

## 조직 전용 중계의 데스크톱 초기 품질 (PRD-263)

웹·데스크톱의 `full` 또는 `controller` 빌드에서 `core.controller`와 해당 플랫폼 UI를 포함하고, 빌드 프로세스에 아래 환경 변수를 전달한다. `server`는 조직 전용 중계의 ASCII DNS 이름 또는 IPv4 주소와 포트를 지정한다. 잘못된 설정은 빌드를 중단한다.

```sh
export VITE_RETE_PROFILES=1
export RETE_MANAGED_QUALITY='{"server":"relay.example.org:7383","quality":{"fps":30,"bitrateKbps":8000,"maxShort":1080,"adaptive":true,"codec":"h264"}}'
```

중계 주소와 포트가 정확히 일치하면 해당 중계의 모든 새 데스크톱 연결에 지정 품질이 우선한다. 지정 코덱을 지원하지 않으면 연결을 시작하지 않는다. 같은 제어 코드라도 다른 중계에서는 개인 설정을 사용한다. 공유 중계나 개인·조직 혼용 계정에는 적용하지 않는다. 관리 연결의 품질은 개인 저장값을 덮어쓰지 않는다. `store.ts`는 최근 연결의 품질 설정을 메모리에 유지한다. 최근 연결에서 데스크톱을 다시 열면 초기 품질 정책을 다시 적용한다.

설정은 배포본에서 볼 수 있으므로 기기 코드·키·인증 정보·사용자 입력을 넣지 않는다. 변경하거나 해제하려면 설정을 수정하거나 환경 변수를 제거한 뒤 재빌드하고 재배포한다. 적용 범위는 연결 시작 품질까지다. 세션 중 품질 변경과 네트워크 접근은 제한하지 않는다. 서명된 원격 정책 발행·회수(#65)는 별도이며 이 기능에 별도 과금은 없다.
