# PRD-202 · 팀 공유 회수와 배정 변경 후 열린 주소록 폐기

#63 #55 · 같은 관리 웹 출처와 브라우저 저장소 파티션에서 팀 공유·회수·기기 분류 저장 후 다른 열린 주소록의 오래된 행·조회자·확인 창을 없앤다. 통지는 다시 조회하라는 힌트로만 쓴다. 권한 판정, 서버 재검사, 기기 실행, 개인 모드에는 관여하지 않는다. 다른 브라우저와 기기로의 실시간 전파는 보장하지 않는다.

- W1 client/src/components/management/teamBookInvalidation.ts 단독. export function subscribeTeamBookInvalidation(owner:object,listener:()=>void):()=>void 및 export function invalidateTeamBooks(source?:object):void. 같은 문서에서는 source와 동일한 owner 제외 동기 통지. 같은 모듈의 구독자가 공유하는 BroadcastChannel("rete.management.team-book.v1")로 문자열 "invalidate"만 주고받기. 수신 시 동일 문서 전체 통지, 재전송 금지. 자기 채널 에코 방지, 마지막 구독 해제 시 닫기, 구독자 없어도 송신 가능. SSR에서 전역 채널 생성 금지. 미지원·생성/전송/종료 예외·개별 구독자 오류 격리. 데이터·ID·저장소·네트워크 사용 금지.
- W2 같은 폴더 TeamBook.tsx 단독. 열린 패널만 W1 구독, useRef 고유 owner. 통지 시 기존 clearSnapshot으로 전체 행과 조회자·확인 폐기, data-testid team-book-invalidated 재조회 안내, 자동 조회 금지. 이전 응답이 되살리지 않도록 요청별 무효화 세대 대조. 요청 진행 중에는 완료까지 busy 유지, 진행 중 쓰기를 통지로 취소하지 않는다. 늦은 401/403 권한 처리 보존. 공유·회수 명령 성공 시 (기존 패널 교체·숨김·무효화됐어도) source 제외 통지. GET은 통지 금지. 기존 만료·접기·403·응답 폐기 유지.
- W3 같은 폴더 ManagementShell.tsx 단독. 기존 assign 결과 updated면 stale UI 조기 반환 전에 invalidateTeamBooks() 호출. 기존 영수증 재확인에서 reload true에도 호출. 조회·검증 실패·모호한 503 단독으로 성공 판정 금지. 기존 접근 보호 유지.
- W4 client/tests/management/teamBookInvalidation.test.ts 단독. 실제 W1으로 SSR·로컬 source 격리·다중 구독·해제·구독자 없음 송신·가짜 브라우저 채널·외부 수신 재전파 없음·메시지 제한·예외 검증. 전역 복구.
- W5 integration/management/README.md 단독. 동작·범위·수동 재조회·한계 명시. 기존 서버 권한과 만료가 기준이며 탭 간 통지는 접근 권한 부여나 전역 철회 증명이 아님.
- 메인 Chrome 320px 합성 OIDC에서 같은 컨텍스트 두 탭의 공유 회수, 지연된 응답 폐기, 실제 기기 분류와 수동 재조회, 별도 세션의 기존 404, 미리보기 격리 검증.
