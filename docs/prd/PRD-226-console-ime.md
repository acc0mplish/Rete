# PRD-226 · 조직 콘솔 한글 조합과 현장 권한 안내

#73 기기 별칭·그룹·담당자·태그 입력 및 구성원 이름 검색에서 한글 조합 중 Enter가 변경 확인이나 검색으로 이어지지 않도록 한다. #60 권한 필요 상태에서 기능별 현장 확인 방법을 표시한다. 기존 KLIC, 일반 키보드·취소·명시적 저장과 개인 모드를 유지한다.

- W1 client/src/components/management/useImeForm.ts 신규. export function useImeForm()은 form에 spread할 React compositionstart/end·blur·keydown·keyup 및 onSubmitCapture 핸들러 반환. 인스턴스별 ref. text/search input만. 조합 중 또는 기존 ../../lib/ime-key.ts isImeKey(nativeEvent,composing)인 Enter는 해당 키의 암묵적 submit을 capture에서 preventDefault·stopPropagation, Escape는 상위 대화상자 전달 방지. 조합 입력 자체를 막는 keydown.preventDefault 금지. 229 신호 포함, keyup·blur·다음 일반 키에서 키 단위 보호 해제. 조합 종료 직후 해당 키의 keyup 전 submit은 차단, 이후 명시적 버튼·일반 키 정상. IME 비활성 경로·IME 조합과 무관한 다른 입력에 영향 금지.
- W2 AssignmentEditor.tsx와 MemberScopes.tsx 단독. 각 폼마다 W1 훅을 조건부 반환 앞에서 호출, form에 spread. 승인·저장 및 커서 처리 불변.
- W3 DeviceDetail.tsx 단독. 기존 reportedFeatureGuidance 문구와 controller 예외 유지. permission-required인 terminal, clipboard.text-image, core.host에만 각각 ‘터미널’, ‘클립보드’, ‘화면’ 단어 포함한 짧은 한국어 추가 안내. 현장 기기에서 해당 기능의 접근 권한을 확인하고 새 보고 후 다시 조회하도록 한다. 특정 OS 권한 원인·자동 복구·실제 실행 단정 금지. 기존 small 내부 data-testid feature-permission-step span. 특권 동작·요청 추가 금지.
- W4 client/tests/management/imeForm.test.ts 신규. Vite SSR 등으로 실제 W1 핸들러를 획득해 조합 시작·종료·Enter·229·Escape·keyup·blur·일반 키 복귀·폼별 독립과 버튼 제외 검증. 제품 테스트 전용 노출 금지.
- W5 client/tests/management/detail.test.ts 단독. 실제 권한 필요 3종, 다른 상태·제어 전용·미보고에서 추가 안내 없음, 기존 문구·비실행 보존.
- W6 integration/management/README.md 단독. 조합 키와 일반 제출·명시 저장, 새 기능 보고 대조 방법과 실제 입력기·권한 변경 검증 한계 작성.
- 메인 합성 OIDC·Chrome 320px에서 조합 중 submit·Escape 및 정상 복귀, 권한 필요와 새 보고 갱신 확인. 물리 입력기·OS 권한 조작은 별도.

적대 검토 반영 · W3/W5 제어 전용 예외는 core.host not-applicable에만 적용한다. controller의 terminal·clipboard.text-image 권한 필요 보고에는 안내를 제공한다.

반복 입력 검토 반영 · 같은 필드에서 조합 Enter를 누른 채 다른 키를 누르거나 떼도 보호를 유지한다. Enter 해제·초점 이탈·입력 대상 변경·새 일반 Enter에서 보호를 해제한다.
