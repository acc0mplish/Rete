# PRD-12 · 목표 버전 대비 설치본 보고 현황

[#61](https://github.com/acc0mplish/Rete/issues/61) · [#62](https://github.com/acc0mplish/Rete/issues/62) · [#70](https://github.com/acc0mplish/Rete/issues/70)

## 범위

조직 운영자는 관리 서비스 설정에서 운영체제별 목표 버전을 지정한다. 기기 목록에서 목표 미달만 찾고 상세에서 가장 최근에 보고한 버전과 확인 시각을 대조한다. PRD-5의 보고 도구는 소스 트리 버전을 보내므로 이 값은 설치 바이너리의 검증 결과가 아니다. 업데이트 실행·정책 강제·원격 작업·개인 모드 변경은 포함하지 않는다.

- 선택 항목 versionTargets는 windows·macos·linux 중 필요한 운영체제만 키로 갖는 객체다. 기존 보고와 같은 SemVer 제한을 적용한다. 잘못된 값·알 수 없는 키·배열·null이면 DB 변경 전 기동을 거부한다. 생략 또는 빈 객체는 기존 동작이다.
- 각 목록 행과 상세에 versionTarget: {target: string | null, state: "below" | "met" | "unknown" | "unconfigured"}를 제공한다. 관측이 없으면 unknown, 관측은 있으나 OS 목표가 없으면 unconfigured, 있으면 마지막 보고와 비교한다. SemVer 2.0 우선순위를 따른다. 빌드 메타데이터를 무시하고 사전 버전 숫자는 정수 정밀도 손실 없이 비교한다. 지연·장기·수집 장애에서도 마지막 보고 기준임을 표시한다.
- 기존 조회 파라미터에 versionState를 추가한다. 생략은 전체, 중복·알 수 없는 값은 거부한다. 권한·기존 검색·사업장·그룹·OS를 적용한 집합의 버전별 집계를 versionCounts로 제공하고, 이후 versionState를 적용해 기존 보고 상태 counts를 계산한다. 마지막에 보고 상태 필터를 적용한다. 버전 필터가 있으면 설치 예정은 0이다. 보고 상태 합계에 버전 문제를 더하지 않는다. 조회·전체 선택·커서 결속에 똑같이 적용한다.
- KLIC 목록 필터에 전체·목표 미달·목표 충족·보고 없음·목표 미지정을 표시한다. 기존 시험 화면 및 구버전 응답은 필드가 없으면 숨긴다. 조건 변경은 첫 페이지 복귀와 기존 선택 초기화를 따른다. 상세는 목표 및 보고값·관측 시각과 수동 확인 안내를 표시한다. 업데이트 실행 버튼은 제공하지 않는다.
- W1 GH-101는 registry.mjs, registry/{validation,versions,page}.mjs 및 server/config.mjs를 맡는다. W2 GH-101은 server.mjs, server/http.mjs, client/management/inventory.ts 및 전용 어댑터 테스트를 맡는다. W3 GH-100은 관리 컴포넌트와 계약 및 렌더 검사를 맡는다. W4 GH-101은 versions.test.mjs, tests/acceptance/versions.py 및 검증 안내를 맡는다. 390px 화면, 권한 범위, 최초 미보고·수집 장애, 긴 버전, 교차 커서, 이전 데이터 호환성 및 실제 조회 요청을 검사한다.

## 검토 반영

- 모든 목표가 미설정이면 versionTarget·versionCounts를 생략하고 UI를 숨긴다. 일부 목표만 설정하면 미설정 OS의 기존 관측은 unconfigured로 센다. 대상 필터가 있으나 서버가 전체 미설정이면 invalid-query로 거부한다. 구버전 응답으로 바뀌면 활성 버전 필터·선택을 해제하고 안내한다. null·undefined는 전송하지 않는다.
- 판정은 lastReportAt에 근거한다. 수집 장애로 상태가 pending이어도 수신 기록이 있으면 그 버전을 비교한다. 장애 전후 보고에 대해 독립성 검증을 추가한다.
- 전체 선택 시 활성 versionState와 각 행의 versionTarget.state가 일치하지 않거나 값이 없으면 전체를 거부한다. 버전 필터 중 커서 만료 시 선택을 비우고 안내한다. 다른 필터의 PRD-10 만료 처리는 유지한다. 버전 비교는 분류 권한을 부여하지 않으며 선택 시점의 조건이다.
- 목록·상세의 '설치 버전'을 '보고 버전'으로 명시한다. 390px에서 목표 상태와 보고값이 보이도록 좁은 행의 보조 정보에도 노출한다. 기존 미리보기 응답의 선택 필드 누락과 동작 호환성을 시험한다.
- 공유 타입은 VersionState, versionState?: VersionState | null, versionTarget?: {target: string | null, state: VersionState}, versionCounts?: Readonly<Record<VersionState, number>>로 통일한다. data-testid는 version-state-filter, version-target, detail-version-target이다.
