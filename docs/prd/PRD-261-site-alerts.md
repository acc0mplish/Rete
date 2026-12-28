# PRD-261 사업장 진단 영향 변화와 확인·담당 인수 이력 (#72 #64)

관리자가 미확인 사업장 알림에 표시된 변화의 근거를 확인하고 진단 확인·인수의 감사 기록이 누락되면 성공으로 표시하지 않는다. 기존 권한·조회 범위·미확인 기준·개인 모드 유지. 영향 대수 감소만으로 복구나 경보 종료를 판단하지 않는다. 외부 통지·자동 조치 없음.

- W1 integration/management/registry/reviews.mjs 단독. write의 실제 acknowledge/claim 상태 변경과 audit 삽입 각 changes 1건, 둘의 SQLite total_changes() 증가량 정확히 2 확인. 최종 site_review의 확인·담당자와 actor hash·시간, 해당 감사 6개 필드가 기대와 일치해야 한다. claim은 기존 확인자·확인 시각 보존. 불일치 503 unavailable로 전체 롤백. 기존 멱등 응답·권한·stale·실제 SQL ABORT 예외 유지. 스키마/응답 변경 금지.
- W2 integration/management/reviews.test.mjs 단독. SQLite에서 두 동작 각각 상태 및 감사 무시, 감사 삽입 뒤 삭제·변조, 다른 상태 변경 사례, 503·원본 보존·재시도 및 멱등 중복 방지 검증. 기존 fixture 사용.
- W3 client/src/components/management/queueChanges.ts, QueueAlerts.tsx 단독. QueueAlert를 added(기존), changed(이전 cause,affected만 담은 previous 필수) 구분. 같은 범위·같은 ID의 기존 new→new에서만 비교한다. 기존 알림 문구 아래 changed에만 data-testid queue-alert-impact로 '기준 원인 · 영향 기기 N대 → 현재 원인 · 영향 기기 M대' 한국어 실제 명칭과 함께 증가/감소/대수 동일 표시. 원인과 수가 그대로면 진단 근거 변경으로만 설명. 수 감소는 복구 판정이 아니며 동일 기기인지 알 수 없음을 안내한다. 새로 들어온 사업장·필터·페이지·기준 갱신 보존, 내부 revision 및 ID를 설명에 노출 금지. 기존 KLIC 스타일 유지.
- W4 client/tests/management/queueChanges.test.ts 단독. W3 기존 기대값에 previous:{cause,affected} 반영. 증가·감소·원인 변경·근거만 변경·신규·범위 변경 및 SSR 원문 비노출. 기존 회귀 보존.
- W5 integration/management/README.md 단독. 기준 대비 미확인 사업장 변경 해석과 한계·감사 오류 시 재조회 지침. 전송이나 자동 복구 주장 금지.
- 메인 합성 OIDC 320px에서 기준 갱신과 수집 장애·대수 변화, 감사 기록 누락 시 응답 및 재시도 확인.
