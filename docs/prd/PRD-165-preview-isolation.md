# PRD-165 · 조직 미리보기와 제품 번들 분리 검증 (#100, #61, #62)

기존 프리뷰의 접근 회수·페이지 복귀 시나리오는 데스크톱에 한정된다. 390px 터치 화면까지 확대하고, 매 빌드에서 합성 데이터와 제품 진입점이 섞이지 않도록 로컬 산출물 검사를 추가한다. 제품 코드와 운영 세션·개인 데이터 변경 없음.

- 정적 검사는 로컬 Vite 출력 세 디렉터리 preview, console, personal을 순서대로 받는다. index.html의 고유 마운트와 로컬 모듈 진입 파일의 존재 및 비어 있지 않은 본문을 확인한다. 중복 루트, 심볼릭 링크, 외부·경로 이탈 진입점, 빈 디렉터리 거부. 파일 내용·경로·URL은 출력하지 않고 실패는 비정상 종료한다. 번들 실행·원격 조회 없음.
- 모든 JS·MJS 청크와 HTML에서 현재 빌드 표식을 대조한다. 프리뷰는 rete-management-preview, 시험 데이터, 서울 운영센터, rete-ms-scenarios 및 CSP meta의 connect-src 'none' 필수, /api/management 및 /auth/login, /auth/logout 금지. 조직용은 rete-management 마운트, /api/management 및 /auth/login, /auth/logout 필요. 개인용은 root 마운트, 조직 로그인·로그아웃·관리 마운트·관리 API 제외. 기존 /api/management/trust 정확한 경로는 개인 설정에서 허용한다. 제품 양쪽에서 시험 데이터·합성 사업장·시나리오·프리뷰 마운트 금지. CSS 공용 선택자와 비활성 UI 문자열은 API 실행으로 해석하지 않는다. 표식 검사는 빌드 회귀용이며 런타임 통신 차단은 기존 Chrome 시험으로 별도 검증한다.
- W1 client/tests/management/preview/bundleCheck.ts 단독. export type BundleKind="preview"|"console"|"personal"; export function checkBundle(kind:BundleKind,html:string,scripts:readonly string[]):void 위 표식·CSP·마운트 위반 시 throw. 읽기는 W2 담당.
- W2 client/tests/management/preview/check_bundles.ts 단독. export function checkBundles(roots:readonly string[]):void 루트 및 파일·모듈 진입점 검증 후 W1 호출. Node 26 직접 실행 CLI, import 시 동작 없음. 의존성 추가 금지.
- W3 client/tests/management/bundleCheck.test.ts W1 양성·오염·후속 청크·CSP·trust 경로 경계 node:test.
- W4 client/tests/management/bundleFiles.test.ts W2 임시 합성 경로로 세 디렉터리·누락·진입점·심볼릭 링크·경로 이탈·오염 및 CLI 실패 검증.
- W5 client/tests/management/browser/check_preview.py 기존 390px에서도 counts_and_detail, race_and_revoke를 수행한다. 기존 시나리오·차단 정책 유지. 상세·범위 교체·로그아웃 시 시험 데이터 배지 확인. 모바일에서 컨트롤 조작 불가 시 실패 근거 보고, 제품 수정 금지.
- W6 client/tests/management/scenarios.md만. 세 빌드와 검사 CLI 실행법, 브라우저 확대 범위, 정적 검사 한계, 빈 출력 디렉터리, Node 26 및 로컬 제약. 사용자 자료 사용 금지.
- 메인 검증은 새 출력 폴더의 세 실제 빌드, 합성 Chrome, 관리 콘솔 테스트 및 독립 검토 2건과 하네스 통합. 실제 모바일 OS 검증은 별도.

## 검토 반영
- W1·W2·W3·W4 scripts[0]은 index.html의 유일한 외부 module 진입 JS 본문이다. 필수 JS 표식은 이 첫 본문에서만 인정한다. 나머지 청크는 금지 표식만 검사. 마운트는 HTML div의 정확한 id. 개인용 JS 진입 본문은 기존 /api/management/trust 포함을 양성 기준으로 한다. 프리뷰 CSP는 실제 meta http-equiv 정책에서 확인한다. W4 정상 모듈을 미참조 청크로 남긴 채 다른 JS로 교체한 경우 실패 검증. HTML 예시는 실제 Vite의 script type="module" crossorigin src="./assets/index-xxxx.js" (조직은 /assets/) 형식이다.
- W5 모바일 페이지 이동, 상세 열기·닫기, 로그아웃은 tap() 실제 터치로 검증한다. 기존 키보드 검증 유지. 데스크톱·모바일 배지 확인. W6 빌드 출력은 mktemp -d로 만든 전용 임시 루트에 각각 신규 하위 경로만. build-profile.mjs --out은 기존 폴더를 비우므로 재사용 금지. 테스트도 임시 신규 폴더만 사용한다.
- 기존 check_organization.py는 전체 status 텍스트에 선택 건수가 추가되어 두 화면 모두 실패했다. 독립 수정 담당자가 첫 번째 결과 span의 정확한 대수와 별도 선택 상태를 검증한다. 제품 동작 변경 없음.
