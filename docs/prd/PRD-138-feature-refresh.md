# PRD-138 설치본별 기능 상태 파일 갱신 (#59 #60 #68 #101)
기존 조직 mTLS 보고 도구에서 관리자가 명시한 기능 제한 상태를 다음 주기부터 갱신한다. 입력은 관리 도구가 작성한 관측값이다. 권한 실측·자동 수집·실행 승인·OS 권한 변경을 의미하지 않는다. 개인 모드·서버 계약과 정적 features 설정 유지.
- 선택 config.featureSnapshot 절대경로, 고정 파일명 feature-status.json. static features·desktopManifest·frontendManifest와 배타. 시작 시 경로 고정. 파일은 정확히 {schemaVersion:1,id,generation,os,version,features:{profile,modules}}. config.id/generation, 실행 OS, 현재 client/package.json version과 일치. 기존 validFeatures 준수. 전송에는 기존 body.features만 추가. preflightProbe 호환. --check는 파일 읽지 않음. --once/--init --once/--watch-once 최초 1회만 읽음.
- W1 integration/management/report.mjs 단독. 최초 유효 파일 확인 후 잠금·순번 저장. 주기 두 번째부터 매번 읽고 취소 확인 후 순번 처리. 재읽기 실패 시 이전 값 재사용·저장·전송 없이 onError(new Error('Feature snapshot refresh failed')) 1회, 기존 55~65초 대기, 복구 후 마지막 저장 N+1. 재읽기 중 취소 시 오류/저장/전송 없이 종료. 전송 실패는 기존 순번 소비, 저장 실패는 중단. CLI 주기 재읽기 오류 한국어 정적 문구. 경로·내용·비밀 비노출.
- W2 integration/management/build-manifest.mjs 단독. export async function readFeatureSnapshot(path,{id,generation,os,version}) 검증 후 동결한 features 및 modules 반환. 기존 readManifest 4096바이트 상한·UTF8 fatal·regular·nofollow·nonblock·verifyAfterRead 사용. 바인딩과 전체 필드 검증, 모든 오류는 Error('Invalid feature snapshot')로 통일. 기존 빌드 계약 유지.
- W3 integration/management/feature-refresh.test.mjs 단독 실제 runReporter와 합성 임시 파일·주입 wait/send로 주기 정상·교체·깨짐·복구·고정 경로·전송 실패 순번·취소 경계 검증.
- W4 integration/management/feature-snapshot.test.mjs 단독 W2 실제 파일 정상·형식·바인딩·모듈·잘못된 프로필·읽기 중 교체/심링크·과대·오류 비노출 검증. 제품 전용 테스트 훅 추가 금지.
- W5 integration/management/feature-snapshot-cli.test.mjs 단독 실제 CLI 잘못된 조합·누락·최초 오류 비노출과 순번·잠금 없음 및 --check 미접근 회귀. 합성, 외부 통신 금지.
- W6 integration/management/feature-snapshot-watch.test.mjs 단독 runReporter --watch-once/--once 및 preflightProbe 조합, 유효 featureSnapshot은 1회 읽고 전달, 유효하지 않으면 lease·journal·저장·전송 없음. 기존 정적 features 동작 검증. 합성 주입만.
- D1 integration/management/README.md 한국어 운영 안내. D2 docs/prd/PRD-138-feature-acceptance.md 합성 인수 절차. D3 integration/management/tests/feature-status.example.json 합성 예시. D4 integration/management/feature-snapshot-example.test.mjs 실제 예시 모듈 검증.
- 메인 합성 OIDC·mTLS 주기 교체·오류 후 복구 및 콘솔 확인. 실제 플랫폼 권한 자동 감지는 별도.

## 검토 반영
- 독립 검토 2건 PASS. W5 --check 검증은 합성 runReadiness와 주입 send로 확인 가능. W2 경로·본문·바인딩 모두 검증. D3 문서용 고정 합성 버전은 실행 시 현 버전으로 바꾼다.
