# PRD-182 · 모듈 후보와 광고 번호 검증

#148 · 조직 클라이언트의 기능 목록에서 미구현 후보나 폐기된 확장 번호를 실제 지원으로 간주하지 않는다. 동결 매니페스트와 바인딩은 읽기 전용이다. 광고 예산 21종 중 18종 유지. 빈 3칸은 신규 번호 승인을 뜻하지 않는다.

- W1 crates/rete-module/seeds/rnd-catalog.json 단독. 정확히 {"schema_version":1,"entries":[...]} 형식으로 33건을 번호순 정의한다. 각 행은 github 정수, module 문자열, status 문자열 세 필드만 둔다. ux-candidates.json의 20건은 ux-candidate. #102 codec.color, #104 input.pen, #105 session.collab, #108 devices.printer, #109 usb.passthrough, #110 ui.ocr, #112 session.chat, #113 console.terminal, #116 ops.inventory, #117 ops.patch, #118 session.watermark는 proposed. #115와 #147은 core.identity의 기존 기능 확장안으로 existing-parent. #114·#137 및 공동제어 하위 작업은 제외한다.
- W2 crates/rete-module/scripts/check_advertisement_budget.py 단독. validate_budget(inventory) 함수. manifests.json 파싱 결과를 인자로 받아 PRD-2 부록 C 18개 활성·14개 tombstone의 ID와 번호를 독립 상수로 대조한다. 61개 전체를 대상으로 광고 우선순위와 protocol, tombstone, 비광고의 advertised_actions 비어 있음, 중복과 미할당·테스트 번호, bool·실수 등 잘못된 타입, 21종 초과를 ValueError로 거부한다. 성공 시 None.
- W3 crates/rete-module/scripts/check_catalog_coverage.py 단독. validate_catalog(inventory, ux, catalog) 세 인자는 파싱된 객체. W2 호출, generate_ux_candidates.render 결과와 엄격 대조(참 거짓과 정수 구별), 위 33개 번호·ID·분류·순서와 정확한 키, 기존 모듈 충돌·부모 실재 검사. 실패 ValueError. 인자 없는 읽기 전용 CLI는 generate_ux_candidates.read_inventory로 세 JSON을 읽고 성공 시 한 줄 RND catalog OK: 33 issues, 20 free UX, 11 proposed, 2 existing-parent, 18/21 advertised, 14 tombstones 출력. 실패 시 비정상 종료.
- W4 test_advertisement_budget.py 단독. W2 공개 함수에 정상 및 번호 교환, 활성·폐기 충돌과 전환, 미할당 광고, 범위·타입·개수 변조 등 독립 unittest. W5 test_catalog_coverage.py 단독. W3 공개 함수 및 CLI 정상, 분류·개수·누락·연동·UX 유료화와 권한·광고·숫자 변조 회귀. 두 파일 모두 crates/rete-module/scripts 아래이며 임시 복사 또는 메모리만 사용한다. 직접 실행 시 unittest.main().
- W6 scripts/ci/run_gates.py 단독. 기존 manifest-drift 검사에 W3 CLI 및 위 성공 문구 검사 추가. 기존 검사와 게이트 수 유지.
- 메인에서 GitHub 87개와 하네스 대조, 종료 6개 중 독립 3개(#99 #100 #101)를 하네스에 반영한다. CI completeness·manifest-drift와 합성 변조, 기존 생성기·바인딩, 독립 검토 2건을 확인한다. 전체 시드 확정·운영 활성화는 별도다.

## 선행 조건 대조

GitHub와 실행 대장에서 종료된 #61 #62 #97은 배정하지 않는다. 하네스의 기존 완료 검사는 #60 #59 #55 #64 중 관련 선행 항목이 열려 있으면 이 세 항목의 종료 반영을 거부한다. 선행 조건을 유지하며 세 항목의 스냅샷 동기화를 보류한다.
