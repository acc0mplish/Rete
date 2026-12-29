# PRD-478 · #64 기기별 감사 미리보기와 승인된 내보내기

## 범위와 검증

합성 기기 감사가 명시적으로 활성화된 기존 관리 서버의 조직 관리자 화면만 사용한다. 기본값과 일반 조회자에게 기능을 노출하지 않는다. `/api/management/me`의 `deviceAuditExportSupported: true`와 현재 관리자 범위를 모두 확인한다. `POST /api/management/audit-preview` 본문은 `{id,generation,from,until}`이며 시각은 밀리초다. 응답은 `{previewId,rows}`만 제공한다. `POST /api/management/audit-export` 본문은 `{previewId}`만 받고 성공하면 `{version:1,rows}` JSON을 반환한다. 두 요청 모두 기존 로그인·동일 출처·조직 범위 리비전 검증을 적용한다. 오류·응답은 캐시하지 않는다. 미리보기는 발급 세션과 현재 기기 세대에 귀속하고 5분 이내 한 번만 사용한다. 화면과 저장 파일의 행은 `source,sequence,receivedAt,timestamp,event,module,reason`으로 제한한다. 등록부·독립 검증 정보·기존 감사 연산자를 이용하며 운영 권한을 신설하지 않는다. 재로그인·범위 회수·이력 변경·시각 만료·실패 시에는 이전 내보내기를 차단한다. 시험은 임시 OIDC·mTLS·Chrome과 가상 장치로 한정한다.
