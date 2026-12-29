# PRD-287 현장 조치 전후 점검 기준 해제와 재확인 안내 (#73 #81)
관리자가 점검 대조 기준이 사라진 이유와 다음 조치를 한국어로 확인한다. 무인 지원 가능·실제 권한·접속 직전 검증을 단정하지 않는다. 기존 API와 개인 모드 유지.
- W1 client/src/components/management/preflightCompare.ts만. export function checkInvalidation(base:CheckSnapshot,current:CheckSnapshot|null) 반환 "missing"|"binding"|"platform"|"sequence"|"clock"|"conflict"|null. 순서대로 최신 근거 없음, 기기/사업장/세대/관리 보고 revision 불일치, OS 변경 또는 unknown, 순번 감소, 시각 역전, 동일 순번에서 시각·버전·점검값 불일치. 기존 compareChecks의 검증·필드 대조를 공유하고 기존 반환 형식과 의미 유지. 중복 로직 금지.
- W2 같은 폴더 PreflightCompare.tsx만. W1 사유 코드를 invalid 상태에만 저장하고 이전 스냅샷 즉시 폐기. 기존 안내 유지 및 invalid 때 data-testid=preflight-recovery className=mgmt-preflight-compare__recovery 추가. missing '최신 점검 근거 부족', binding '등록 또는 보고 설정 변경', platform '운영체제 대조 불가', sequence '보고 순번 역전', clock '수신 시각 역전', conflict '동일 순번의 보고 내용 불일치'. 각각 확인할 내용과 현재 유효한 새 기준 필요를 한국어로 안내. 사유 원시값·식별자 노출 금지. 변경된 점검 항목이 로그인·권한·서비스 관련이면 data-testid=preflight-reconfirm 동일 class에 '접속 직전' 현장 잠금·권한·정책 재확인, 임의로 잠금 해제하지 말 것 표시. 설치 공간·아키텍처·요구 공간만 변경 시 제외. 갱신 중 숨김, 새 기준·닫기 시 예전 안내 제거. 자동 요청 금지.
- W3 client/tests/management/preflightCompare.test.ts만. 기존 모듈 namespace 추가해 checkInvalidation export 존재 assertion, 모든 사유·우선순위·정상 대기/변경과 기존 compareChecks API 대조. 원본 assertion 실패 필요.
- W4 client/src/components/management/preflightCompare.css만. 새 recovery 클래스 KLIC 토큰·320px 줄바꿈·가독성.
- W5 client/tests/management/preflightCompareView.test.ts만. 기존 SSR에서 초기·조회자·갱신 중 새 안내 미표시, 기존 기준 설정 버튼 호환성. 새 상태 전환은 메인 브라우저에서 검증.
- W6 integration/management/README.md만. 현장 재확인 및 6종 사유와 접속 판정 한계.
단계 A W3 단독 원본 실패 확인 후 나머지 배정. 메인 320px 합성 OIDC mTLS로 플랫폼 전환, 점검 누락 및 변경 시 안내 검증. 독립 검토 후 통합.
