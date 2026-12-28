# PRD-7 · 사업장 수집 장애 검증

## 등록부 자동 검사

저장소 루트에서 Node.js 26.x로 실행한다.

```sh
node --test integration/management/outage.test.mjs
```

각 테스트는 고정 시계와 임시 SQLite 파일을 사용한다. 공개 `createRegistry` 메서드로 제한된 회원의 조회 범위, 사업장·그룹 선택, 검색·OS·상태 필터, 페이지별 장애 목록과 상태별 집계를 검증한다. 180초와 900초 경계, 최초 미보고와 판정 보류, 장애 중 최신 보고 수락, 재시작 후 재판정을 검사한다. 사업장 이동 후 이전 OS·버전·수신 시각이 사라지고 같은 세대의 중복·역순 보고가 계속 거부되는지도 확인한다.

## HTTPS 재시작 및 재로그인

1. [통합 환경 안내의 설치·기동 절차](../README.md#4-설치기동-순서)에 따라 새 합성 시험 환경을 준비한다. IdP와 통합 서버를 시작한 뒤 `report.json --init --once`로 최초 단발 보고를 보낸다. 관리자 `u1`로 로그인하고 `pc1` 상세의 `lastReportAt`을 기록한다.
2. 통합 서버만 중지한다. 같은 `server.json`에 `collectionOutages`를 추가한다. `s1`의 `lastConfirmedAt`에는 1단계의 `lastReportAt`을 UTC 밀리초 문자열 그대로 쓴다. DB, 등록, 세대, 보고 순번 파일을 유지한다. 통합 서버를 같은 설정 파일로 다시 시작한다.
3. 기존 탭에서 새 로그인 전에 보호된 API를 호출해 이전 세션의 HTTP 401을 확인한다. 아래 호출은 콘솔 출처의 브라우저 개발자 도구에서 실행한다. 이후 `u1`로 다시 로그인하고 같은 호출을 다시 실행한다.

   ```js
   (await fetch('/api/management/me', { cache: 'no-store' })).status
   ```

4. 재로그인 후 아래 호출을 실행한다. `me`, 첫 페이지, 상세는 각각 200이어야 한다. `collection`과 `collectionOutage`는 서울과 기록한 확인 기준을 반환한다. `pc1`은 확인 기준과 수신 시각이 같아 `normal`이다. 첫 페이지의 `nextCursor`를 따로 기록한다.

   ```js
   {
     const root = '/api/management';
     const me = await fetch(root + '/me', { cache: 'no-store' });
     const { scopeRevision } = await me.json();
     const options = {
       cache: 'no-store',
       headers: { 'X-Rete-Scope-Revision': scopeRevision },
     };
     const page = await fetch(root + '/clients?limit=1', options);
     const detail = await fetch(root + '/clients/pc1', options);
     console.log(me.status, page.status, detail.status, await page.json(), await detail.json());
   }
   ```

5. 장애를 유지한 채 같은 보고 설정으로 `--once`를 실행한다. 수락 후 다시 첫 페이지를 조회해 새 `nextCursor`를 기록하고, `pc1` 상세에서 기준 이후의 실제 수신 시각과 `pending`을 확인한다. 보고 설정과 순번 파일을 그대로 사용한다.
6. 통합 서버만 중지하고 `collectionOutages`를 제거한 뒤 같은 DB로 재시작한다. 이전 세션의 401을 다시 확인하고, 재로그인 후 새 범위 리비전으로 첫 페이지와 상세를 조회한다. 목록 `collection`은 빈 배열이고 상세 `collectionOutage`는 `null`이다. 최신 수신 시각과 버전은 유지되고, 상태는 경과 시간에 따라 즉시 재판정된다. 180초 이내에 재조회하면 `pc1`은 `normal`이다.
7. 새 세션과 새 범위 리비전으로 `/api/management/clients?limit=1&cursor=<인코딩한 이전 커서>`를 요청한다. 5단계에서 기록한 커서를 `URLSearchParams`로 인코딩한다. HTTP 400과 `cursor-expired`를 확인한다. 커서를 생략한 첫 페이지와 상세는 200이어야 한다.

## PRD-159 · 그룹 복구

저장소 루트에서 다음 검사를 실행한다.

```sh
node --test integration/management/group-recoveries.test.mjs
```

그룹 복구 조회에는 사업장 ID를 지정하는 `site`가 필수다. `GET /api/management/group-recoveries?site=a&collection=1`처럼 `collection=1`을 추가하면 응답에 `collectionOutage` 필드가 포함된다. `collectionOutage: null`은 해당 사업장에 수집 장애가 설정되어 있지 않다는 뜻이며, 수집이 정상임을 보장하지 않는다. `collectionOutage`가 객체이면 수집 장애가 설정된 상태다. 이 객체의 `lastConfirmedAt: null`은 마지막 확인 시각을 알 수 없다는 뜻이다. 요청에서 `collection`을 생략하면 응답에 `collectionOutage` 필드 자체가 없다. 조직의 그룹 복구 패널은 수집 장애 동안 판정을 보류하고 다시 확인할 수 있게 한다.
