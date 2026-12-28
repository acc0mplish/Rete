# PRD-166 · 저장 기기 이름과 별칭 검색 일치 (#126, #143, #73)

현재 저장 기기에 별칭을 지정하면 홈 기기 검색은 원래 이름으로도 찾지만 명령 팔레트는 별칭만 찾는다. 홈은 분해된 한글도 놓친다. 두 진입점 모두 별칭·원래 기기명·공백이 섞인 숫자 코드로 같은 기기를 찾게 한다. 기존 선택 중계, 모듈 가시성·홈 도구 및 키보드 동작 유지.

- 검색만 NFC, 소문자, 연속 공백 축약 및 양끝 공백 제거. 저장 데이터, 실제 표시 이름과 코드, 정렬·선택 키는 변경하지 않는다. 서버·세션·OS·토큰·메모·권한 검색 금지. 기기 외 기존 팔레트 동작 보존. 원래 이름은 기기 검색용 내부 값으로만 사용하고 팔레트 label, hint, DOM 속성 등에 추가하지 않는다.
- 선택 빌드에서 기기 선택은 기존 device-open에 초점만 이동하며 자동 연결 금지. 재검증·중계 전환·접근 제한·한글 조합 처리 유지. 기본 빌드에 팔레트 전용 코드·CSS 포함 금지. 일반 홈은 동일 이름·코드 규칙만 개선한다. 네트워크·저장·조직 콘솔 변경 없음.
- 소유권 client/ 기준
  - W1 src/lib/device-search.ts 신규 export function normalizeDeviceSearch(value:string):string, export function matchesDeviceSearch(label:string,name:string,code:string,query:string):boolean. 빈 검색 허용. label 또는 name 부분 일치, 숫자 코드 검색은 양쪽 공백 제거 후 ASCII 숫자만. 추가 데이터 접근 없음.
  - W2 src/lib/devices.ts matchDevice만 W1 helper로 위임. deviceTitle과 d.name, d.code 전달. 타입 전용 순환 의존 주의.
  - W3 src/lib/palette-actions.ts 기기 분기에만 searchName?:string 추가. 기존 일반 label·hint 검색 유지, W1을 통해 별칭 뒤 이름·코드 검색. 기존 normalizeSearch 중복 제거. 현재 대상 검증 로직 보존.
  - W4 src/components/HomePalette.tsx 기기 액션에 searchName: device.name 추가. 다른 대상·표시·키·선택 동작 변경 금지.
  - W5 tests/devices.test.ts 기기 검색 한글 NFC/NFD·공백·별칭·원래 이름·빈 이름·숫자·다른 필드 배제 회귀.
  - W6 tests/palette-actions.test.ts 원래 이름과 별칭·한글·공백·코드·순서·참조 보존·비기기 액션·중계 필드 배제 및 기기명 중복 검증.
- 메인이 합성 Chrome의 선택 빌드에서 홈 빠른 도구와 팔레트 검색, 이름 비노출, 다른 중계 제외, 초점 이동과 연결 미실행, 기본 빌드 격리 및 독립 검토 2건을 검증한다.

## 검토 반영
- W4는 src/components/CommandPalette.tsx의 기존 React key 직렬화에서도 searchName만 제외한다. 원래 이름 변경만으로 행을 재생성하거나 키에 검색용 원문을 추가하지 않는다. 나머지 직렬화 유지. W3 searchName은 기존 기기 타입의 선택 필드이며 코드·타깃 검증과 구분한다.
