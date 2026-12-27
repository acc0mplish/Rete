# PRD-10 · 검색 결과 전체 선택과 페이지 이동

[#61](https://github.com/acc0mplish/Rete/issues/61) · [#71](https://github.com/acc0mplish/Rete/issues/71) · [기기 분류](PRD-6-fleet.md)

내부 HTTPS 관리 콘솔에서 현재 페이지와 전체 검색 결과를 구별한다. 기존 서버의 서명된 커서는 범위·검색·정렬·기준 시각·행 스냅샷을 묶고 변경 시 만료되므로 같은 연속 조회로만 전체 대상을 확정한다. 개인 모드·미리보기의 데이터 출처·접속 권한을 바꾸지 않는다. 새 원격 관리 명령이나 서버 쓰기 경로를 추가하지 않는다.

- 현재 페이지 체크는 보이는 행만 추가·해제한다. 선택한 기기 ID를 페이지 이동 및 상세 복귀와 갱신 뒤에도 유지한다. 전체 선택은 실제 관리자의 분류 가능 목록에서 제공하며, 검색 결과가 1~2,000대일 때만 제공한다. 초과 시 검색 범위를 좁히도록 안내한다. 전체 선택 해제는 한 번에 가능하다.
- 첫 페이지부터 100행 단위로 조회한다. 전체 선택 전용 함수는 현재 필터를 복사하고 signal을 전파한다. 매 페이지 동일한 scopeRevision, asOf, total, 중복 없는 ID, 유효한 editVersion, 최대 20회와 정확한 종료를 확인한다. 절대 부분 선택하지 않는다. 실패 시 명확히 알리고 재시도한다. 오래된 결과와 권한 오류를 무시하지 않는다.
- 선택은 확정 시점의 행·버전을 메모리에만 고정한다. 자동 갱신 때 추가된 행은 자동 선택하지 않는다. 필터·정렬·계정·조직·권한 범위 변경, 로그아웃, 저장 성공, 충돌 재조회는 선택을 비운다. 진행 중 검색 변경·이동·중단 후 늦은 응답은 적용하지 않는다. 권한 오류는 기존 로그인·금지 처리로 전달한다. 이전 페이지 커서가 만료되면 첫 화면으로 돌아간다.
- KLIC 화면에서 전체 선택 수와 현재 페이지 선택 수, 처리 중·취소·실패를 명시한다. 기존 분류 편집기는 같은 사업장 최대 100대만 허용하고 선택 당시 버전과 확인 목록을 사용한다. 101대 이상 또는 여러 사업장이면 제한 이유를 표시하며 축소·분할 제출하지 않는다. 화면을 벗어난 선택도 확인 목록에 빠짐없이 표시한다.
- W1은 GH-100 client/src/components/management/querySelection.ts 및 client/tests/management/querySelection.test.ts에 순수 선택·페이지 조회와 오류 테스트를 맡는다. W2는 ManagementShell.tsx와 필요한 훅에 상태·취소·쓰기 연결을 맡는다. W3는 ManagementHome.tsx, contracts.ts, list.css, home.test.ts에서 표시와 KLIC 접근성을 맡는다. W4는 GH-101 integration/management/tests/acceptance/selection.py에서 기존 scale_setup.py의 서버와 시험 공급자를 써 Chrome으로 1,202대·현재 페이지·해제·필터 축소·이동·100대 제한을 검증한다.

## 인터페이스

W1은 collectSelection(inventory: Inventory<LiveInventoryRequest>, filters: ClientFilters, request: LiveInventoryRequest & { readonly scopeRevision: ScopeRevision }): Promise<InventoryResult<readonly DeviceRow[]>>와 toggleSelection(previous: readonly DeviceRow[], rows: readonly DeviceRow[]): readonly DeviceRow[]를 내보낸다. 모든 대상이 이미 있으면 해제하고 아니면 기존 버전을 유지한 채 누락분만 추가한다. 상한 초과 등 계약 오류는 400 invalid-query, 범위 불일치는 403 forbidden이다. W2와 W3의 PageSelection은 기존 속성에 선택 속성 totalSelected?: number, onSelectAll?: () => void, onClear?: () => void, onCancel?: () => void, collecting?: boolean, message?: string을 더한다. ids는 현재 페이지에 한정한다. data-testid는 select-results, clear-selection, selection-total, cancel-selection이다.

## 검토 반영

- 수동 누적과 전체 선택 모두 최대 2,000대다. 초과하면 기존 선택을 그대로 두고 사유를 표시한다. 전체 선택은 기존 선택과 결과를 ID로 합치며 겹치는 행은 이전 버전을 보존한다. 결과가 줄어도 이전 선택을 유지하고 현재 선택 총수를 명시한다. 사용자 필터 변경은 별도로 전체 초기화한다.
- 일반 페이지 만료는 기존 선택을 보존하고 첫 페이지로 복귀한다. 전체 수집 실패·취소는 부분 결과만 버리고 재시도는 처음부터 시작한다. 같은 세션의 401·403은 늦더라도 즉시 접근 오류로 처리한다. 이전 세션 결과는 모두 폐기한다.
- W4는 동일 사업장 필터로 첫 두 페이지 100대 허용과 세 번째 페이지의 101번째 차단, 사업장이 다른 두 대 차단, 페이지 밖 대상 확인과 실제 제출 ID·버전, 경쟁 변경 후 기존 버전 유지 및 409까지 검사한다. 화면 문구는 100대 초과와 혼합 사업장의 제한 사유를 구분한다.
