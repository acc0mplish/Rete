# PRD-302 RND 33개 이슈의 시드 통합 출력 (#148)
분산된 20개 무료 UX와 11개 제안, 2개 기존 부모 항목을 이슈별 전 필드로 생성하고 미결정 필드를 드러낸다. 운영 동결 61개·광고·폐기·기존 생성물 불변. 가격이나 프로토콜 식별자를 임의 부여하지 않는다.
- C1 crates/rete-module/scripts/export_rnd_seeds.py 신규만. 기존 strict read_inventory 및 validate_proposed(inventory,ux,catalog,proposed) 사용. render(inventory,ux,catalog,proposed) -> bytes. CLI 인자 없이 SEEDS의 4개 파일을 읽고 UTF8 JSON indent 2, ensure_ascii False, 끝 LF stdout 전용. 오류 시 stdout 없음과 nonzero. 최상위 schema_version=1, entries 배열. 기존 catalog 순서대로 각 행은 github, status, tier, extension_id, module(후보 또는 기존 부모 원본 모듈 전체 객체)만. 후보는 tier 원본과 extension_id null, existing-parent는 core.identity 원본과 tier "inherited", extension_id null. 기존 부모 2건은 별도 모듈 생성 금지. 새 wire ID나 상품 등급 승인으로 취급하지 않는다.
- C2 crates/rete-module/scripts/test_export_rnd_seeds.py 신규만. unittest로 전 33행 원본 전 필드·순서·재현성·무변경, 변조 거부·기존 부모·미결정 등급·CLI 확인. 기존 파일 수정 금지.
신규 생성기와 시험 병렬 작성 후 메인 검증. 실제 유료 등급 확정과 동결 변경은 별도다.
검토 반영. 부모 core.identity 전체 객체에 대해 고정된 SHA256 ddab0df002638154b20b935ae49857f905d923448ecda827acda35376c400764 를 대조한다. JSON sort_keys=True,ensure_ascii=False,separators=(",",":") UTF8. C2 permissions 및 entitlement 변조 거부 시험.
