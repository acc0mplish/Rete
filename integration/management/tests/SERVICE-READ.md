# PRD-27 · 서비스 버전 조회 CLI

저장소 루트에서 실행한다. stdin은 합성 시험 실행기가 준비한 비대화형 스트림이어야 한다. 소문자 16진수 64자 한 줄을 EOF까지 보낸다. 끝의 LF는 생략할 수 있다.

```sh
node integration/management/inventory-cli.mjs --origin https://console.localhost:9443 --ca /absolute/ca.pem
```

`--ca`에는 합성 로컬 시험 CA의 절대 경로를 지정한다. `--device ID`는 기기 ID 완전 일치 필터다. 다음 페이지는 같은 필터와 응답의 `nextCursor`를 `--cursor CURSOR`로 전달해 조회한다. 페이지마다 새 stdin 스트림을 제공한다. `nextCursor`가 null이면 탐색을 마친다.

CLI는 `127.0.0.1:9443`에 직접 연결하고 `console.localhost`의 인증서 이름과 지정 CA를 검증한다. 요청 전체에 5초, 응답 본문에 64 KiB 제한을 둔다. HTTP 200 JSON에서 정확한 페이지 및 행 필드를 검증한 뒤 stdout에 JSON 한 줄을 쓰고 0으로 종료한다. 실패 시 stdout은 비어 있고 종료값은 1이다. stderr에는 `invalid-arguments`, `invalid-stdin`, `invalid-ca`, `inventory-request-failed` 중 하나만 출력한다.

```sh
node --test integration/management/inventory-cli.test.mjs
```

단위 테스트는 합성 입력과 응답 스트림으로 인수, stdin, 응답 계약 및 실패 출력을 검사한다. HTTPS 통합 검증은 별도 W4 테스트가 담당한다.
