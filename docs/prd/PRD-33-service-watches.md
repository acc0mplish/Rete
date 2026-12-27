# PRD-33 · 서비스용 보고 확인 작업 이력 조회

#97·#64·#59·#63. PRD-32 서버 내부의 정기 보고 확인 작업을 별도 서비스 주체로 조회한다. 실행 권한이나 작업 변경 API는 부여하지 않는다. 기존 inventory:read 토큰의 권한을 늘리지 않는다. 로컬 개발용 합성 설정만 사용한다. 개인·운영 계정과 설정은 변경하지 않는다.

- serviceReaders의 새 단일 permission은 report-watches:read. 기존 32개 총합·고유 ID와 토큰 해시·기한·조직·사업장·그룹 요건 유지. 별도 HTTPS GET /api/service/v1/report-watches. 해당 권한 설정 없으면 404. PRD-27과 동일한 인증·헤더·만료·띄어쓰기·메서드·감사 실패 차단 기준. 권한별 토큰 교차 사용은 401로 거부. 사람 세션·기기 보고 포트와 분리한다.
- 요청 선택 조건 device(기기 ID 완전 일치), operationId(소문자 UUIDv4 완전 일치), cursor뿐. 모두 교집합. 범위 밖과 없는 ID는 빈 결과. 오류는 PRD-27과 같다. 결과는 정확히 {total,items,nextCursor}. 생성 삽입 순번 역순 20행. 5분 커서는 서비스 주체·필터·결과와 결합하고 변조·재시작·결과 변경 시 400 cursor-expired. 각 행은 정확히 {id,generation,operationId,state,startedAt,expiresAt,finishedAt,sequence}. PRD-32 필드 규칙 준수. 사용자·서비스 정보·제어 revision·내부 순번·canCancel은 제외. 만료와 시계 역전은 조회 시 PRD-32 기준으로 투영만 하고 관리 작업·전이 감사를 변경하지 않는다. 영속 상태 처리 시점은 PRD-32와 같다.
- 현재 활성 결속과 등록 세대·지문·사업장·그룹이 일치하고 작업 생성 당시부터 같은 그룹에 계속 속한 경우에만 허용한다. 새 작업 생성과 같은 트랜잭션에서 별도 report_watch_scope 테이블에 operation_id·binding·group_id를 기록한다. 생성 당시 미지정 또는 도입 전 이력은 복원하지 않는다. 그룹 변경·해제·이동·교체·퇴역시 해당 결속의 조회 자격을 영구 제거한다. 같은 그룹으로 복귀해도 이전 자격은 복구되지 않는다. 이름·태그·소유자 변경은 유지한다. 그룹 ID는 기존 SHA-256(JSON.stringify([siteId, groupLabel])) 소문자 hex.
- W1 GH-101 integration/management/{registry.mjs,registry/report-watch.mjs,registry/service-watches.mjs,service-watches.test.mjs}. registry.serviceWatches(principal,params)와 serviceWatchDenied(principalOrNull) 제공. PRD-27 방식으로 주체·권한·기한 재검증, 단일 트랜잭션에서 범위 확인·조회·감사. 기기별 SQL 반복 금지. service_watch_audit 테이블은 service_inventory_audit와 같은 열·결과, action은 report-watches:read. 거부·오류도 기록. 감사 실패 시 반환 차단. 과거 기록·그룹 변경 및 복귀·교체·정렬·만료·커서·감사 원자성 테스트.
- W2 GH-101 integration/management/{server.mjs,server/service-readers.mjs,service-readers.test.mjs}. 새 권한 설정 허용, 두 GET 경로별 단일 권한과 DTO 분리, W1 API 연결, 인증 경계 테스트. 기존 serviceInventoryRoute 호출 계약 유지. 경로별로 해당하는 권한만 사용한다.
- W3 GH-101 integration/management/{inventory-cli.mjs,watch-cli.mjs,watch-cli.test.mjs,tests/SERVICE-READ.md}. node watch-cli.mjs --origin https://console.localhost:9443 --ca /absolute/ca.pem [--device ID] [--operation-id UUID] [--cursor CURSOR]. PRD-27의 stdin·TLS·대상 고정·길이·타임아웃·반사 토큰 차단·고정 오류·한 페이지 출력 준수. 기존 CLI와 공통 전송 처리 재사용. 요청 조건·응답 필드·시각·상태·중복·페이지 크기·완전 일치 필터 검사 및 테스트. 기존 CLI 운영 유지.
- W4 GH-101 integration/management/tests/acceptance/service_watches.mjs. 독립 node 실행, 새 setup.py 합성 환경만 사용. PRD-27 서비스 수용 시험 참고. 실제 createRegistry로 작업 21개 이상 시드 및 그룹 구성, 실제 HTTPS와 CLI를 함께 검사. 20+1 탐색·작업 ID·동명 사업장 격리·상태 변경과 커서 무효·그룹 이탈 및 복귀·권한 교차 사용 거절·감사·비밀 미노출 검증. 임시 디렉터리 정리, 외부 서비스와 사용자 자격 접근 금지. 동일 이벤트 루프 서버를 막지 않도록 비동기 자식 프로세스 사용.

메인은 실제 로컬 OIDC 관리자와 mTLS 합성 보고로 별도 검증한다. 사용자 자격 발급, 서비스의 작업 생성·취소·명령 실행, 기존 이력 소급 노출은 금지한다.

## 검토 반영

W3. 중복은 operationId 기준이다. 동일 기기 여러 작업과 --device 조건에서도 20+1을 지원한다. 단건 제한은 --operation-id에만 적용한다. 기기 ID 정렬·단건 제한은 기존 inventory 전용이다.
W4. 같은 기기 시작·취소 반복으로 21개를 만들고 마지막 작업은 waiting 유지. 서버 재시작 없이 상태 변경·커서 무효를 검증한다. 직접 SQL 수정 없이 registry.assign()으로 그룹 이탈과 복귀를 검증한다. 관리자 권한은 합성 registry에만 한정한다.
