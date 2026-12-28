# PRD-275 설치 범위와 그래픽 세션 보고 저장 대조 (#67 #69 #59)
Windows 로그인 주체나 설치 방식, Linux 그래픽 세션과 포털 상태가 바뀔 때 이전 점검 정보가 최신으로 남지 않도록 한다. 수락 직전 같은 트랜잭션에서 현재 점검과 최신 이력이 수신 원문과 일치하는지 대조한다. 새 보고가 점검을 생략하면 현재 점검은 비어야 한다. 이전 이력은 유지한다. 관리자 상세 새로고침 중에는 이전 플랫폼 진단을 숨긴다.
- W1 integration/management/registry/preflight-store.mjs 단독. createPreflightStore 반환 객체에 verify(binding,sequence,receivedAt,os,version,preflight) 추가. report_preflight를 결속 단독, report_history를 결속별 최신 순번 1행으로 조회해 sequence, received_at, os, version, preflight_origin='reported'와 preflight JSON을 실제 저장 방식으로 대조한다. 미제공이면 현재 행 자체 없어야 하고 최신 이력은 JSON 문자열 'null'. 읽기 필터로 불일치를 숨기지 말고 큰 정수 안전 처리. 이상은 fail(503,'unavailable'). 이전 이력·스키마 불변.
- W2 integration/management/registry.mjs만. 모든 보고 쓰기 이후 기존 stored 검사에 os와 version 일치 추가, 인증서 검사 후 성공 응답 직전에 W1 verify를 무조건 호출. 원문은 reportedPreflight. 기존 403·409 및 트랜잭션 보존.
- W3 integration/management/preflight-store.test.mjs만. 기존 fixture에서 AFTER INSERT/UPDATE 시 Windows 설치 상태 또는 Linux 포털 값 변조, 이력 변경·삭제, 생략 시 DELETE 무시, 이후 저장 단계에서 현재값·installation 변경 등 실제 수락 전 이상을 재현. 각 503 및 보고·점검·이력 롤백과 같은 순번 재시도 확인. 정상 Windows 시스템 설치 서비스와 트레이가 같은 ID·세대·순번으로 중복 보고 시 하나만 수락, 로그오프 후 같은 ID 이력 유지 대조. 실 OS 실행 금지.
- W4 client/src/components/management/DeviceDetail.tsx만. refreshing 중에는 PlatformChecks 전체 미표시, !refreshing 때만 현재 항목 표시. 기존 PreflightCompare 기준 보존과 권한 경계 유지.
- W5 client/tests/management/platformChecks.test.ts만. 실제 상세 SSR Windows 서비스와 Linux Wayland 보고에 대해 새로고침 중 기존 진단·무인 지원 안내·필드가 숨겨지고 정상 조회 후 복귀, 점검 누락이나 세션 변경 시 과거 포털 상태가 남지 않음 검증. 기존 테스트 유지.
- W6 integration/management/README.md만. 현재 점검과 최근 이력의 저장 대조, 불일치 503 및 재시도 조건, 미보고·중복 처리와 실 OS 검증 한계 기록.
- 단계 A W3·W5 fixture만 수정, 메인 원본 실패 확인 후 단계 B 나머지 작업. 메인 320px OIDC mTLS에서 Windows 중복 및 Linux Wayland 전환·갱신 지연·생략 확인. API·개인 모드·시스템 설정 불변.
