# PRD-12 · 목표 버전 검증

저장소 루트에서 Node.js 26.x로 실행한다.

```sh
node --test integration/management/versions.test.mjs
```

등록부 공개 API로 SemVer 형식과 128자 제한, 큰 정수 우선순위, 빌드 메타데이터, 권한별 집계와 필터 순서, 설치 예정 수, 교차 커서와 만료를 검사한다. 목표 없이 저장한 보고를 다시 읽어 목표를 켜고 끌 때의 호환성을 확인한다. 수집 장애 중 기존 보고와 신규 보고가 모두 버전 비교에 반영되는지 확인한다.

## HTTPS 및 390px 화면

[통합 환경 설치 안내](../README.md#4-설치기동-순서)에 따라 의존성을 설치한다. `TEST_DIR`은 저장소 밖의 새 절대 경로로 지정한다. 각 단계가 성공한 뒤 다음 단계로 진행한다.

```sh
TEST_DIR=/tmp/rete-management-versions
python3 integration/management/tests/setup.py "$TEST_DIR"
python3 integration/management/tests/acceptance/versions.py --config "$TEST_DIR/server.json" --prepare
(cd client && node management/build.mjs "$TEST_DIR/ui")
```

준비 명령은 기본 설정을 읽어 권한 0600의 `server-versions.json`을 만들고 별도 DB 경로를 지정한다. 다음 두 명령을 별도 터미널에서 실행한다.

```sh
node integration/management/tests/provider/provider.mjs "$TEST_DIR/provider.json"
```

```sh
node integration/management/server.mjs "$TEST_DIR/server-versions.json"
```

IdP와 서버가 준비되면 Python Playwright와 설치된 Chrome으로 실행한다.

```sh
python3 integration/management/tests/acceptance/versions.py --config "$TEST_DIR/server-versions.json" --chrome
```

시험은 새 DB에서 시작한다. 실제 mTLS로 두 기기의 첫 보고를 보내고, 실제 OIDC 세션에서 관리자와 서울 조회자의 권한 범위를 확인한다. 브라우저에서 버전 필터를 조작해 실제 요청과 결과를 검사한다. 390px에서 `version-state-filter`, `version-target`, `detail-version-target` 및 128자 보고 버전 표시를 확인한다. 재실행하려면 새 시험 디렉터리를 준비한다.
