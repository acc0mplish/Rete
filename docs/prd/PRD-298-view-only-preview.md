# PRD-298 보기 전용 세션 요청의 정책 초안 (#65 #60 #64)
콘솔에서 session.view-only 모듈을 요청하는 경우의 조직·그룹·기기 규칙과 충돌을 비교한다. 기존 모듈 카탈로그의 ID를 쓴다. 호스트의 host_view_only는 현장 잠금 설정이다. 이 초안은 잠금을 변경하지 않으며 보기 전용 요청 거부가 원격 입력 허용을 뜻하지 않는다. 기존 보고기는 이 모듈의 로컬 정책을 보고하지 않으므로 실제 적용·로컬·유효값은 미확인으로 둔다. 개인 모드·모듈 등록부·기능 상태 보고·정책 발행·실제 접속 불변.
- W1 integration/management/registry/policy-preview.mjs만. 기존 미리보기 허용 목록에 session.view-only 추가. 이 모듈은 readObservations를 호출하지 않고 기존 거부 > 승인 필요 > 허용, 출처·충돌·대상 순서·권한·감사 유지. observation 생략, local/effective unknown 강제. 관측 요청 감사는 요청 그대로, 관측 수 0.
- W2 client/src/components/management/contracts.ts 및 client/management/policyPreview.ts만. PolicyPreviewModule = PolicyModule | "session.view-only" 별도 export. PolicyDraft와 PolicyPreview의 module만 확장. 기존 PolicyModule·보고·필터 그대로. 응답 모듈 검증 확장. 신규 모듈은 observation 또는 unknown 이외 로컬·유효값 거부. 기존 출처·충돌·우선순위 등 보존.
- W3 client/src/components/management/PolicyPreviewPanel.tsx와 PolicyPreviewResults.tsx만. W2 타입을 모듈 선택에 사용. 기존 셀렉트에 보기 전용 세션 요청 옵션 추가. 선택 시 초안 아래에 현장 잠금 설정 변경 없음, 거부해도 원격 입력 허용 아님 안내. 결과 제목 아래 이 모듈에서만 data-testid="policy-view-only-scope" 문단에 '보기 전용 세션 요청', '현장 잠금', '원격 입력', '미확인' 포함. 초안의 거부가 입력 허용이나 보기 전용 강제 해제를 뜻하지 않고 로컬 설정과 집행 여부는 미확인임을 명시. 기존 KLIC·초안 변경 시 결과 초기화·다른 모듈 보존.
- W4 integration/management/policy-preview.test.mjs만. 기존 fixture로 새 모듈 양쪽 모드, 조직·그룹·기기 충돌과 거부 우선·순서·로컬 미확인·관측 수 0·권한·오래된 대상 거부, 기존 터미널 보고 격리 검증.
- W5 client/management/inventory.test.ts만. 새 모듈 응답 정상 수락·정확한 요청, 모듈·결정값·충돌 변조 및 가짜 observation과 로컬·유효값 거부. 기존 시험 유지.
- W6 client/tests/management/policyPreviewResults.test.ts만. SSR로 새 모듈 전용 안내와 예상값·출처·미확인, 기존 두 모듈 안내 없음 확인. 제품 신규 런타임 심볼 사용 금지.
- W7 integration/management/README.md만. 미리보기 범위와 현장 잠금·원격 입력 구분, 관측·감사·한계 설명.
W4·5·6 fixture 전용 선행. 메인 해시와 assertion RED 검증 뒤 제품 병렬 실행. 임시 OIDC·mTLS 320px에서 모듈 전환, 거부 우선, 관측 격리·감사, 폭 확인. 실제 보기 전용 강제 정책 배포가 아니다.
검토 반영. W3 추가 소유 client/src/components/management/PolicyRuleSources.tsx. 신규 모듈에서만 '마지막 기기 보고 유효값과 비교합니다', '기기 보고와 초안을 대조한 결과', '보고된 로컬 설정이 유지된다고 가정합니다' 문구와 로컬 거부 차이 필터·로컬 거부 차이 수치 숨김. 미지원 안내로 대체하고 초안 출처 필터와 대상별 미확인 유지. 다른 모듈 변경 금지. W6 세 문구와 로컬 거부 차이 옵션 미노출 확인.
