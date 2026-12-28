# PRD-272 앱 잠금 모듈 선택과 배포본 설정 대조 (#141 #148)
관리 빌드의 네이티브와 화면 설정이 다르면 잠금 없이 주소록을 여는 경로를 차단한다. macOS full/controller 대상, 개인 기본 OFF 유지. 기존 운영 모듈 61개와 후보 명세는 변경하지 않는다. 조직 상한만 제공하던 PRD-264 방식은 그대로 켜진다. 무료 ui.app-lock 후보의 독립 옵션 RETE_APP_LOCK_MODULE은 미설정 또는 정확한 0/1만 허용. 0 + 상한 또는 1 + 상한 없음은 빌드 실패. 과금·실행 중 설정·자격 변경 없음.
- W1 client/src/lib/appLockBuild.ts 및 client/vite.config.ts 단독. appLockLimit 기존 4인자 뒤 mode?:string 추가, 위 옵션 엄격 처리. export function validateAppLockCandidate(input:unknown):void. 활성 빌드에서만 Vite가 crates/rete-module/seeds/ux-candidates.json을 읽고 검증. schema_version 1, github 141 또는 module.id ui.app-lock 해당 행 유일, 둘 다 일치, candidate/free/Optional, default_enabled false, entitlement null, roles Local만, platforms.local Macos 포함, Local→Local core.ui-shell Macos 의존 확인. 부정확하면 오류 원문 노출 없이 중단. __RETE_APP_LOCK_MS__ 기존 유지. 미설정 시 후보 파일 읽기 금지.
- W2 client/src-tauri/build.rs와 client/src-tauri/src/lib.rs 단독. 같은 옵션 처리·rerun-if-env-changed. 활성시 컴파일에 검증한 정수 ms를 rustc-env로 전달하고 메인 웹뷰 initialization_script에서 window.__RETE_NATIVE_LOCK_MS__를 해당 숫자로 지정(비설정은 생략). 기존 명령·플랫폼 유지, 옵션 원문·비밀 출력 금지. 미활성 개인 빌드에서 인증 브리지 제외. 허용되지 않는 mode 또는 조합은 타 플랫폼도 거절. 전체 파일 재포맷 금지.
- W3 client/src/lib/appLockAgreement.ts 신규와 client/src/main.tsx 단독. export function appLockAgreement(frontend:number|null, native:unknown):boolean. null과 undefined 짝만 OFF 허용, 양쪽 동일 1000~86400000 정수 ms(1000 배수)만 ON. 다른 조합은 모두 false. 데스크톱에서만 검사. 불일치 시 App·하위 콘텐츠·보기 필터·인증 컴포넌트 모두 마운트 금지, role=alert data-testid=app-lock-mismatch 에 한영 관리자 재빌드 안내 (getLang), 정책값 출력 없음. 정상 시 기존 닫기 보호와 동적 import 유지. 웹은 기존 경로 유지. Tauri 주입 데이터는 배포 오류 감지용이며 클라이언트 변조 방지 보장 아님.
- W4 client/tests/appLockBuild.test.ts만. W1 조합·잘못된 옵션·경계, 실제 후보 파일에서 파싱 후 각 제약 변조 시 거부, 기존 호출 호환 검사.
- W5 client/tests/appLockAgreement.test.ts 신규만. W3 함수의 ON/OFF·형식·불일치·누락·초/밀리초 혼동 검증. 실제 마운트는 메인 Chrome.
- W6 integration/management/README.md만. 앱 잠금 빌드 선택 표, 후보 분류와 실제 지원 범위, 설정 불일치 복구 절차, 구형 화면 혼용 금지·서명/변조 보호 경계. 운영 인증·회수는 별도.
- 메인 실제 Vite·Cargo 옵션 조합과 Chrome 진입점 모의 네이티브 일치/불일치, 잠금·유휴·재잠금·주소록·이력·종료 보호 및 OFF 기본 접속 검증. 실제 OS 인증 대화상자 실행·자격 변경·외부 배포 금지.

## 사전 검토 반영
- 활성 여부는 appLockLimit의 반환값 기준이다. 상한이 설정됐다면 mode 생략 시에도 후보 검증 필수. null인 비활성에서만 후보 파일을 읽지 않는다.
- W1 활성일 때만 Vite index.html head에 정확히 한 번 <meta name="rete-app-lock-ms" content="2000"> 형식(2000은 실제 정수 ms로 치환)의 마커 삽입. 따옴표 포함한 실제 빌드 결과가 이 형식이어야 한다.
- W2 관리 네이티브에서 tauri_build::is_dev()가 false이거나 PROFILE=release이면 빌드 단계 검증 필수. 기존 설정 병합이 끝난 뒤 tauri_build::build() 전에 최종 ../dist/index.html 마커가 정확히 1개이고 W1과 동일한 상한인지 검사. tauri.conf.json과 TAURI_CONFIG의 build.frontendDist가 기본 ../dist 외면 관리 패키지 빌드는 거부(미지정 override 허용). rerun-if-changed 적용. 활성 빌드만 적용, 구형 OFF 화면 조합과 모호한 중복 표식을 거부. 기존 디버그 개발 서버는 런타임 대조. 실제 자격 증명·환경값 로그 금지.
- W6 활성 패키지 빌드 마커 검사와 dev server 제한 기록. 혼용 방지이며 악의적으로 변경한 번들 검증은 배포 서명 영역이다.
