# PRD-372 · 선택 빌드의 로컬 도구 4종 사용 설정

기준 16f3d7c9. PRD-365의 독립 로컬 범위만 허용한다. #134 ui.minimap VITE_RETE_MINIMAP, #139 ui.history VITE_RETE_LOCAL_HISTORY, #145 ui.workspace VITE_RETE_WORKSPACE_LAYOUT, #146 ui.snippets VITE_RETE_LOCAL_SNIPPETS. #131의 기각한 실험 및 #137은 제외한다.

## 공통 계약

기존 localToolAvailable, localToolEnabled, useLocalToolEnabled, localToolPreferences API를 확장한다. 빌드 값이 정확히 1이고 기존 full 또는 controller 프로필이면서 플랫폼과 소유 모듈이 허용될 때만 표시한다. 웹은 console.web, 데스크톱은 core.ui-shell을 확인한다. 제외·비활성 소유자와 미지원 프로필은 숨긴다. 무료 후보만 사용하고 entitlement와 통신·배포 시드는 건드리지 않는다. 기본 빌드에는 선택 기능 본문이 포함되지 않는다.

기존 홈·팔레트·키 기본값과 저장 형식을 보존한다. 새 4종은 사용자가 도구 설정을 켜기 전까지 비활성이다. 전용 키 rete.ui.<이름>.v1의 값 1만 활성으로 인정한다. 데이터 키와 분리한다. 설정 실패·차단·잘못된 값은 안전하게 처리하고 저장 실패를 알린다. 같은 창·다른 창과 재시작에 반영한다. KLIC의 기존 한영 설정 행과 스위치, local-tool-minimap, local-tool-history, local-tool-workspace, local-tool-snippets testid를 사용한다.

## 기능 경계

이력 도구 사용과 기록 동의는 별도다. 단순히 도구를 켜도 새 동의를 만들지 않는다. 도구만 끄면 즉시 기록을 중단하고 기존 내역과 기록 동의를 보존하며 설정 설명에 이를 안내한다. 비활성 중에는 이미 요청한 동의 철회를 위한 이력 키 삭제만 허용한다. 홈을 벗어나도 도구와 기록이 모두 켜진 경우에만 기록한다. 미니맵은 비활성화 시 제거하고 원격 입력·스크롤과 픽셀 접근을 바꾸지 않는다. 레이아웃은 홈·그리드 동시 적용 및 자동 연결 없음, 스니펫은 해제 시 미저장 본문·검색어 폐기, 저장된 항목 보존을 확인한다.

## #139 탭 간 기록 경계

도구를 켜거나 삭제한 기록 동의를 다시 만들 때 활성값을 쓰기 전에 `rete.ui.history.generation.v1`에 무작위 128비트 세대값 하나를 저장하고 다시 읽어 확인한다. 이미 켜진 설정을 유지할 때는 갱신하지 않는다. 기존 활성 설치에 세대값이 없으면 첫 관찰 시 초기화한다. 도구 값 `1`과 이력 배열 형식은 유지한다. 세대값에는 사용자·기기·세션 정보가 없으며 외부로 전송하지 않는다.

활성 구간 시작 시 세대값을 확보하고 배열 저장 직전에 대조한다. 읽기 실패·불일치 시 해당 구간을 버린다. 세대값 저장 실패 시 활성화를 중단하며 도구 끄기와 동의 삭제에는 세대값 접근이 필요 없다. 다른 탭에서 도구를 껐다 켜거나 동의를 삭제 후 다시 켠 뒤 이벤트 전달 전에 세션이 종료돼도 이전 구간이 남지 않아야 한다. 지연된 이력 키 삭제나 세대값 변경 이벤트를 받으면 현재 활성 상태여도 기존 관찰을 끊고 새로 시작한다.

브라우저의 동의 변경·추가·개별 삭제·전체 삭제·만료 정리는 동일 출처의 단일 Web Lock `rete.localSessionHistory.v1`에서 처리한다. 조회와 관찰 전환은 동기식이다. 정리가 필요하면 잠금을 얻은 뒤 최신 배열을 다시 읽는다. 도구를 끄면 이미 요청한 동의 철회를 제외한 대기 작업을 무효화한다. 기존 설치의 세대값 초기화·검증 실패도 새로고침에서 표시한다.

동의 철회를 요청한 탭은 즉시 관찰을 중단한다. 잠금 대기 중 도구를 끄거나 껐다 켜도 철회가 끝날 때까지 구독을 재개하지 않는다. 철회는 이력과 세대값을 읽지 않고 이력 키만 삭제한다. 잠금을 사용할 수 없으면 오류를 표시하고 이 삭제만 허용한다. 삭제 실패 시 관찰을 중단한 채 재시도를 허용하며 도구가 꺼져 있으면 다시 켰을 때 오류를 표시한다.

### #139 브라우저 회귀 확인

탭 A가 이력 잠금을 보유한 상태에서 탭 B가 기록 동의를 끈다. A에서 도구를 끄고 잠금을 해제하는 경우와 도구를 다시 켠 뒤 해제하는 경우를 각각 확인한다. B의 철회가 끝나면 이력 키가 없어야 하며 도구를 켜도 동의와 기록이 복구되지 않아야 한다.

별도 브라우저 컨텍스트에서 도구만 켜고 동의가 없는 홈을 연다. Playwright의 실제 체크 동작 후 저장 완료와 체크 상태를 각각 확인한다.

```python
consent = page.locator(".local-history-consent input")
await consent.check()
await expect(consent).to_be_enabled()
await expect(consent).to_be_checked()
await page.wait_for_function("localStorage.getItem('rete.localSessionHistory.v1') === '[]'")
await consent.uncheck()
await expect(consent).to_be_enabled()
await expect(consent).not_to_be_checked()
await page.wait_for_function("localStorage.getItem('rete.localSessionHistory.v1') === null")
```

## 판정

기능별 프로필·소유자·후보·환경 값 검사와 실제 선택 빌드 포함·제외, 320px 한영 브라우저 전환, 비활성·저장 실패·재시작을 확인한다. #52와 조직·보안·출시 게이트는 유지한다.
