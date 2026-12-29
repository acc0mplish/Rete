# 로컬 설치 준비 점검

PRD-489와 PRD-433의 로컬 합성 입력용 CLI. 저장소 루트에서 실행한다. Node.js 26을 사용한다.

## 설치 전

설치에 사용할 계정으로 실행한다. 현재 기기의 OS와 아키텍처에 맞춰 `os`와 `arch`를 지정하고, `directory`에는 실제로 존재하는 로컬 설치 디렉터리의 절대 경로를 넣는다. 예제는 Linux x64 기준이다.

```sh
node integration/management/install-readiness-cli.mjs before <<'JSON'
{"os":"linux","arch":"x64","directory":"/tmp","requiredMiB":64}
JSON
```

지원 값은 `windows`, `macos`, `linux`와 `x64`, `arm64`다. 필요 공간은 1~1048576 MiB 정수다. 디렉터리에 쓸 수 있고 탐색할 수 있는지 조회한 뒤 `statfs`의 사용 가능 공간을 비교한다. Windows는 현재 토큰으로 디렉터리 탐색과 파일 및 하위 디렉터리 추가 권한을 요청해 기존 디렉터리 핸들을 열고 닫는다. PowerShell 사용이나 권한 조회가 차단된 환경에서는 점검도 차단된다. 점검 전후에 경로 해석과 디렉터리 식별값을 비교한다. 결과는 점검 시점 기준이며 실제 설치 시점의 권한과 공간은 달라질 수 있다.

## 설치 후

직접 만든 신뢰된 로컬 합성 JSON을 표준 입력으로 전달한다. 다음 예제의 `receivedAt`을 실행 직전 UTC 시각으로 바꾼다.

```sh
node integration/management/install-readiness-cli.mjs after < ./synthetic-after.json
```

```json
{
  "scopeRevision": "demo",
  "targets": [{"id":"demo-a","generation":1,"os":"windows","requiredMiB":64}],
  "snapshot": {
    "scopeRevision":"demo",
    "items":[{
      "id":"demo-a","generation":1,"os":"windows","status":"enough",
      "preflight":{
        "requiredMiB":64,"space":"enough","arch":"x64","install":"system",
        "service":"running","tray":"running","session":"active",
        "receivedAt":"2026-12-30T00:00:00.000Z"
      },
      "optionalDriver":"missing"
    }]
  }
}
```

설치 후에는 기존 러너가 범위, 등록 세대, 보고 시각, 필요 공간, OS별 보고를 확인한다. macOS 보고에는 `screen`, `input`이 필요하다. Linux 보고에는 `session`, `capture`, `input`이 필요하며 지원되는 경우 `capturePath`도 넣을 수 있다. 전체 보고 형식은 [registry/preflight.mjs](./registry/preflight.mjs)를 따른다. `optionalDriver`는 `present`, `missing`, `unknown` 중 하나다. 생략하면 `unknown`이다. 선택 드라이버는 기본 연결 준비 판정에 영향을 주지 않는다. 기본 연결 준비는 보고된 OS 상태 판정이며 실제 연결을 열지 않는다.

출력의 `target`은 원래 선택 배열의 1부터 시작하는 순번이다. 실패하면 한국어 복구 안내를 따른 뒤, 설치 전에는 같은 입력으로 다시 실행한다. 설치 후에는 같은 원래 선택과 현재 범위 및 등록 세대의 새 보고로 다시 실행한다. 호출 간 보고 이력을 유지하려면 `createAfterCheck` 호출 결과를 메모리에서 재사용한다. CLI는 실행별로 새 러너를 만든다.

종료 코드 0은 전부 준비, 1은 차단·판정 불가·범위 변경, 2는 잘못된 입력이다. 표준 입력은 최대 64 KiB UTF-8 JSON이며 중복 키를 거부한다. 공유 또는 원격 파일 시스템과 운영 보고에는 사용하지 않는다. CLI는 설치 디렉터리의 내용을 읽거나 파일을 만들지 않으며 설치, 연결, 권한 변경, 업데이트를 실행하지 않는다. 출력에는 경로, 기기 ID, 계정, 원본 보고를 넣지 않는다.
