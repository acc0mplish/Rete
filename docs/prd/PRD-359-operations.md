# PRD-359 · 신뢰 교체 상태별 기기 조회

기준 571da27f. #56 #58 #59 관리자 기기별 신뢰 적용 보고에서 예외 기기를 찾는다. 기존 GET /api/management/trust-rollout에 선택 쿼리 status 하나를 추가한다. 값은 target, previous, unexpected, unreported, stale, suspended, outage 중 하나. 기존 선택 offset과 순서 무관, 중복·빈 값·비표준 값·미지원 키는 400. status 미지정 시 기존 응답·동작 그대로 유지한다. 지정하면 기존 필드에 status와 matched 두 필드만 추가한다. total 및 counts는 허용된 전체 기기 기준, matched는 counts[status]와 같다. 활성 바인딩·사업장 권한·장애·정지·180초 판정 뒤 전체에서 일치 항목을 추리고 ID순 20대씩 조회한다. offset은 추린 목록 기준. 0건이면 offset=0만 허용한다. 미설정 revision=null도 같은 방식으로 0건이다. 기존 관리자 권한·감사·검증 유지, 조회 시점마다 재계산. 기존 보고 데이터와 개인 모드, 키 설정 및 실제 폐기 동작은 변경하지 않는다.

## 검증

41대 이상 혼합 상태, 두 페이지 이상 필터 결과, 사업장 범위, 0건, 미설정, 중복 쿼리, 감사 실패와 기존 요청 호환성을 확인한다.
