# PRD-108 그룹 변경 전 팀 주소록 공유 영향 확인 (#63 #65 #64 #101)
조직 관리자가 단일·일괄 그룹 변경 검토에서 서비스 조회 범위와 함께 현재 활성 팀 공유 건수를 확인한다. 그룹 변경만 가정해 무효화될 건수를 기기별·전체로 알린다. 그룹 외 별칭·담당자·태그 등 실제 배정 변경도 공유를 무효화할 수 있으므로 유지 보장 금지. 조회 뒤 공유·회수·만료될 수 있다. 저장·회수·권한 확대·개인 모드 변경 없음.
- POST /api/management/group-impact 기존 요청과 인증 유지. X-Rete-Team-Book-Impact: 1 단일 헤더 선택 시만 각 item에 teamShares:number(해당 기기 현재 유효한 팀 공유 건수, 변경 없는 기기도 포함) 추가. 응답 전체 합계 최대 100. 그 외 추가 필드 없음. 헤더 오류·중복 및 /assignments에 해당 헤더 사용은 400 invalid-assignment. 기본 응답·기존 그룹 저장은 그대로.
- W1 integration/management/{registry.mjs,registry/team-book.mjs,registry/group-impact.mjs,server.mjs}. registry.groupImpact(member,body,true) 선택. 기존 조직 관리자·동일 사업장·대상 및 editVersion 검사 후 기존 단일 트랜잭션·동일 asOf에서 PRD-106과 동일한 활성 공유 판정(단조 시계·시계 역행·회수·결속·세대·배정 변경 포함). 하나의 공유 저장소와 시계 상태 재사용. 공유 목록 공개·신규 권한·정상 공유 제거 금지. 전체 공유 1회 순회 및 대상별 집계. 기존 group_impact_audit와 선택 시 별도 group_share_impact_audit(actor_hash,site_id,recorded_at,target_count,share_count,affected_count) 각 1행. 실패 시 모두 롤백.
- W2 integration/management/group-share-impact.test.mjs와 integration/management/README.md만. 합성 개별·혼합·복수 공유·범위·기한·시계·회수·배정·재시작·감사 실패·기본 계약 검증과 사용법.
- W3 client/src/components/management/contracts.ts, client/management/groupImpact.ts 및 client/management/groupShareImpact.test.ts. previewGroupImpact 두 번째 요청에 includeTeamShares?:boolean, GroupImpactPage.items 원소 teamShares?:number. 명시적 true일 때만 헤더. 각 행과 전체 0..100 안전 정수, 모드·필드·기존 실패·권한·취소 검증. 기존 siteId는 서버 설정과 같은 비공백 원문(유니코드·기호·양끝 공백 보존) 허용, 관련 기존 테스트 확인.
- W4 client/src/components/management/{ManagementShell.tsx,GroupImpact.tsx,groupImpact.css} 및 client/tests/management/groupShareImpact.test.ts. 기존 group-impact-read 버튼으로 관리자 live 및 account.teamBookSupported===true일 때만 includeTeamShares:true 전송. 버튼 문구에 팀 공유 확인 포함. 선택 결과 전체 현재 및 그룹 변경 시 해제 예정 건수(data-testid=group-share-summary)와 기기별 현재 및 그룹 변경 영향(data-testid=group-share-row). 저장 전 기준 시각과 예상치 한계·그룹 외 배정 변경 안내. 기본 경로 유지, 오류·변경·닫기·지연 응답 시 이전 표시 금지. KLIC 320px·SSR.
- 메인 OIDC Chrome 320px·회수·배정·기본 모드·미리보기 검증 및 통합.

## 적대검토 반영
- W1·W2 감사 실패 시 DB 변경·두 감사 행 롤백. 이미 관측한 만료·시계 역행·결속 무효화는 계속 유효해야 한다. invalidated.clear()는 삭제 커밋 성공 뒤에만 허용. 감사 실패 뒤 시계를 복원해도 기존 공유 부활 금지와 이전 revision 거부 검증.
- W3 client/management/groupImpact.test.ts 추가 허용. 서버의 사이트 설정과 맞춰 "a/b" 원문 성공으로 변경, 공백만 있는 값 거부 유지. W4 요청한 행의 사업장과 정확 일치 검증 유지.
