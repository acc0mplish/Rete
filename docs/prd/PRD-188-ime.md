# PRD-188 · 한글 조합 중 기기 검색과 앱 선택

#73 #126 · 개인 홈·데스크톱의 검색·이름 변경에서 조합 확정 키가 원치 않는 앱 선택이나 초점 이동으로 이어지지 않아야 한다. 원격 키 전송과 OS별 실제 입력기, 운영 권한 검증은 별도다.

- W1 client/src/lib/ime-key.ts 및 client/tests/ime-key.test.ts. 순수 함수 isImeKey(event: Pick<KeyboardEvent, "isComposing" | "keyCode">, composing: boolean): boolean. 로컬 조합 중, native isComposing 또는 keyCode 229 중 하나면 참. 세 신호 조합과 일반 입력 검사.
- W2 client/src/components/DeviceList.tsx. 기기 검색과 별칭 편집 각각 독립 ref, compositionstart/end 및 blur 초기화, isImeKey로 조합 중 Escape·Enter 무시. 편집 중 상위 행 Escape가 초점이나 펼침 상태를 변경하지 않게 한다. 조합 자체와 기존 일반 키 동작 보존.
- W3 client/src/components/ApplicationPanel.tsx. ApplicationPicker 검색도 동일한 독립 ref와 isImeKey 사용. 양쪽 NFC 정규화, Enter는 조합 종료 후 일반 키로 단일 후보를 선택할 때만, 로딩·잠김 등 상태 안내 중이거나 반복 키면 선택 금지. 버튼도 같은 상태 제한 적용.
- W4 client/tests/palette-actions.test.ts. 한글 완성형·분해형 교차 검색과 한글 이름·별칭·세션·설정 검색, 비공개 중계 주소 제외를 실제 함수로 검증한다.
- 메인 Chrome 합성 입력으로 조합 신호별 차단, 일반 키 복귀, 검색과 단일 앱 선택을 확인한다. 실제 접속이나 설치본 인증을 수행하지 않는다.
