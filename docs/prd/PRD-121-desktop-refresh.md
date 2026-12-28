# PRD-121 설치본 데스크톱 빌드 근거 주기 갱신 (#59 #60 #70 #101)
관리자가 명시적으로 갱신을 선택한 조직 보고 도구가 업데이트 후 교체된 desktop-build.json을 재시작 없이 다음 보고에 반영한다. 실제 설치·실행 여부나 서명, 업데이트 성공을 증명하지 않는다. 바이너리 실행·파일 검색·자동 등록·자격 변경 없음.
- config.refreshDesktopManifest 선택 boolean. 미지정·false는 기존 시작 시 고정. true는 desktopManifest 필수. 잘못된 값·조합은 보고 시작 전 거부. --check는 기존처럼 근거 설정을 읽거나 전송하지 않는다. --once, --init --once, --watch-once는 기존 최초 검증 한 번만 수행. 경로·옵션은 시작 시 고정. 기존 features/frontendManifest 배타 유지.
- W1 integration/management/report.mjs 단독. 최초 유효 파일 검증은 지금처럼 잠금·순번 저장 전, 첫 전송은 이 결과 사용. 주기 모드 두 번째부터 선택한 경우에만 매 주기 같은 경로 readDesktopBuild(path,os) 한 번 완료 후 저장 전 취소 확인. 본문 version·desktopBuild는 같은 단일 스냅샷. 재읽기 실패 시 해당 회차 순번 저장·전송·이전 근거 재사용 없이 onError 정적 오류 한 번, 기존 대기 후 재시도. CLI에 별도 한국어 안내, 경로·본문 노출 금지. 기존 상태 저장 실패는 치명적, 전송 실패는 순번 소비 유지. 무한 즉시 재시도 금지. 최초 실패는 기존처럼 중단.
- W2 integration/management/desktop-refresh.test.mjs 단독. 실제 runReporter와 임시 상태 및 주입한 wait/send로 원자 교체·비정상 후 복구·연속 실패·취소·전송 실패 및 순번·기본 고정·설정 변조·기존 모드 회귀 검증. 외부 통신 금지.
- W3 integration/management/build-manifest.mjs 및 desktop-refresh-file.test.mjs 단독. 기존 readDesktopBuild API와 고정 오류 유지. 데스크톱에만 파일 읽기 직후 열린 FD 및 경로의 bigint stat/lstat를 대조해 읽는 중 교체·일반 파일 아님·크기 불일치·mtimeNs/ctimeNs 변경 거부. 절대 경로, basename, 4096, UTF-8, OS, nofollow, nonblock 유지. 프런트 변경 금지. 결정론적 테스트, 제품에 테스트 전용 주입점 추가 금지.
- W4 integration/management/README.md 및 desktop-refresh-cli.test.mjs 단독. 운영자용 한국어 설정·동일 디렉터리 임시 파일 후 원자 교체·권한 관리·기본값·실패와 순번·한계 안내. 합성 임시 디렉터리에서 실제 CLI 무효 설정과 최초 실패 정적 오류·비노출·잠금과 순번 부재 확인. 실제 자격·외부 통신 금지.
- 메인 합성 mTLS 주기 전송과 OIDC 기기 상세·실제 로컬 빌드 근거·기존 점검·독립 검토 2인 확인.

## 검토 반영
- W1·W2 재읽기 실패 시 메모리 순번도 유지한다. 복구 후 마지막 저장 순번 N+1만 사용. 재읽기 중 취소 시 성공·실패 모두 onError·대기·저장·전송 없이 잠금 해제. 저장 시작 뒤 취소 시 기존 순번 소비 원칙 유지. 두 경계 회귀 검증.
