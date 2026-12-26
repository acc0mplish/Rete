# M2 GitHub 이슈 등록 매핑 (등록 완료, 2026-12-26)

원본 분해 문서는 `docs/prd/M2-issues.md`다. 이 문서는 **2026-12-26 등록 결과**와 코드 기준선 `5caab5e`(main; `M1-gate-report.md` 스냅샷 `cafea74` 이후 커밋 포함)의 상태를 반영한다. 3장 위상 순서대로 Epic과 12개 이슈를 생성하고, 각 이슈 본문의 의존 ID 참조를 GitHub 이슈 링크로 바꾸며, 마일스톤·라벨·분해 문서 링크를 달았다.

- 분해 문서: `docs/prd/M2-issues.md`
- Epic: [#40 `[Epic] M2 확산 — PRD 이슈 분해`](https://github.com/acc0mplish/Rete/issues/40) (자식 이슈 인덱스만 담당; 기존 M0 Epic #38은 M0 전용이므로 재사용하지 않음)
- 마일스톤: `M2 확산` (#4) — 설명: "M2 확산 단계: 기존 Optional 등록, 리브랜딩·데이터 이주 검증, 프로필 패키징·공증·서명"
- 기준 이슈: M1/M4 이관·추적 이슈 #33, #35, #37, #39 (아래 4장)

## 1. 라벨과 마일스톤

기존 라벨 중 `task-split`, `errata`, `게이트`는 재사용 가능하나 `게이트` 설명이 M0 전용이므로 M2 범위로 설명을 갱신하는 대신 별도 `m2-게이트`를 만들었다. 신규 라벨·마일스톤은 2026-12-26 등록 시 생성했다.

| 라벨/마일스톤 | 종류 | 설명 | 적용 |
|---|---|---|---|
| `phase2` | 생성 라벨 | "M2 단계 작업" | 모든 M2 이슈 + Epic #40 |
| `m2` | 생성 라벨 | "M2 범위 작업" | 모든 M2 이슈 + Epic #40 |
| `m2-게이트` | 생성 라벨(기존 `게이트`는 M0 설명 유지) | "M2 게이트 직결 항목" | M2-01, M2-04, M2-05, M2-06, M2-07, M2-08, M2-09, M2-10, M2-11 |
| `user-decision` | 생성 라벨 | "사용자 결정 대기" | M2-E01, M2-01(#35 차단), M2-02(Controller Web 확인), M2-03, M2-04(Controller Web 확인·#35 Pending 경계), M2-05, M2-06, M2-07, M2-08, M2-09, M2-10 |
| `task-split` | 기존 재사용 | "PRD 이슈 분해 작업" | 모든 M2 이슈 |
| `errata` | 기존 재사용 | "PRD 정본 errata" | M2-E01 |
| `epic` | 기존 재사용 | "에픽 이슈" | Epic #40 |
| `M2 확산` | 생성 마일스톤 (#4) | "M2 확산 단계: 기존 Optional 등록, 리브랜딩·데이터 이주 검증, 프로필 패키징·공증·서명" | 모든 M2 이슈 + Epic #40 |

## 2. M2 이슈 등록 순서와 매핑

GitHub 생성 순서는 아래 표의 순서(3장 위상 순서)를 따랐다. `GitHub` 열의 번호가 실제 등록 이슈이며, 모든 이슈 본문의 의존 ID는 GitHub 링크로 바뀌었다.

| 순서 | ID | 제목 | 라벨 | 크기 | 게이트 | 상태 | GitHub | 선행·차단 |
|---|---|---|---|---|---|---|---|---|
| 1 | M2-E01 | [M2] 선행 errata: 미작성 PRD 장·결정 기록·게이트 정합 | `phase2`, `m2`, `task-split`, `errata`, `user-decision` | M | 범위완료 | 미착수·결정 기록 대기 | [#41](https://github.com/acc0mplish/Rete/issues/41) | 없음(사용자 결정·PRD 작성 대기) |
| 2 | M2-01 | [M2] 확산 전제 검증: M1 게이트 완료 확인과 clipboard.files bulk 검증 | `phase2`, `m2`, `task-split`, `m2-게이트`, `user-decision` | M | **게이트** | 미착수·**M1-gate-report 미통과·#35 차단** | [#42](https://github.com/acc0mplish/Rete/issues/42) | M1 #32·#34·#36 완료, **#35 열림**(결정 제안 수용 대기), `M1-gate-report.md` 미통과 항목 해소, M0-17·M0-20 |
| 3 | M2-02 | [M2] 기존 Optional 전부 런타임·매니페스트 등록 완성 | `phase2`, `m2`, `task-split`, `user-decision` | L | 범위완료 | 미착수·M2-01 대기·Controller Web 확인 대기 | [#43](https://github.com/acc0mplish/Rete/issues/43) | M2-01, M2-E01, M0-03·04·17·20·25 |
| 4 | M2-03 | [M2] 소비자 필드 구현: 서명 매니페스트·마이그레이션·assets/services·data_retention(+ shared_data M2 소비자) | `phase2`, `m2`, `task-split`, `user-decision` | L | 범위완료 | 미착수·erratum·seed hook 대기 | [#44](https://github.com/acc0mplish/Rete/issues/44) | M2-E01, M2-02, M0-02·04·07·08·17, M1 #34 |
| 5 | M2-04 | [M2] capability 계약 테스트 확장 (M2 게이트) | `phase2`, `m2`, `task-split`, `m2-게이트`, `user-decision` | L | **게이트** | 미착수·Controller Web 확인·#35 Pending 경계 | [#45](https://github.com/acc0mplish/Rete/issues/45) | M2-01, M2-02, M0-13–16, M1 #32·#34·#36 |
| 6 | M2-05 | [M2] 식별자 단일 출처 완성과 단일 출처 검사 게이트 | `phase2`, `m2`, `task-split`, `m2-게이트`, `user-decision` | L | **게이트** | 부분 착수(preflight 검사기 존재, CI 게이트 승격 전)·#33 조정 | [#46](https://github.com/acc0mplish/Rete/issues/46) | M2-E01, M4 #33(W3/W4/W14 완료분 포함 조정); M2-02 비의존 |
| 7 | M2-06 | [M2] 개명 게이트 집행 (부록 E + 상표·스토어 확인) | `phase2`, `m2`, `task-split`, `m2-게이트`, `user-decision` | L | **게이트** | 미착수·**사용자 결정·상표/스토어 대기** | [#47](https://github.com/acc0mplish/Rete/issues/47) | M2-05, M2-E01, 사용자 결정, #33 조정 |
| 8 | M2-07 | [M2] 리브랜딩 데이터 마이그레이션 검증 (M2 게이트) | `phase2`, `m2`, `task-split`, `m2-게이트`, `user-decision` | L | **게이트** | 부분 착수(opt-in 이주 헬퍼 존재)·M2-06 결정 대기 | [#48](https://github.com/acc0mplish/Rete/issues/48) | M2-06, M2-E01, M2-03, M2-02, M1 #34 |
| 9 | M2-08 | [M2] 프로필 패키징과 산출물 검사 0건 (M2 게이트) | `phase2`, `m2`, `task-split`, `m2-게이트`, `user-decision` | L | **게이트** | 미착수·M2-06/M2-E01 대기 | [#49](https://github.com/acc0mplish/Rete/issues/49) | M2-06, M2-02, M2-03, M2-05, M2-E01, M0-17·M0-19 |
| 10 | M2-09 | [M2] 업데이트 자산 프로필 ID 규칙 집행 | `phase2`, `m2`, `task-split`, `m2-게이트`, `user-decision` | M | **게이트** | 부분 착수(`b815a9f` 기준선)·**자산명·호환 결정 대기(M2-06·M2-08·M2-05 선행)** | [#50](https://github.com/acc0mplish/Rete/issues/50) | M2-08, M2-06, M2-E01, M2-05, #33 스키마 조정 |
| 11 | M2-10 | [M2] macOS 공증·iOS 서명 완료 (M2 게이트) | `phase2`, `m2`, `task-split`, `m2-게이트`, `user-decision` | L | **게이트** | 미착수·**인증서/계정·시크릿 대기** | [#51](https://github.com/acc0mplish/Rete/issues/51) | M2-08, M2-06, M2-09, M2-E01, 사용자 결정·Apple 자격 증명 |
| 12 | M2-11 | [M2] M2 게이트 검증 패키지 | `phase2`, `m2`, `task-split`, `m2-게이트` | M | **게이트** | 미착수·전체 선행 대기 | [#52](https://github.com/acc0mplish/Rete/issues/52) | M2-E01, M2-01–M2-10 |

- 이슈 수: 12개(코드 11 + 선행 errata 1). 크기 분포: M 4개(M2-E01, M2-01, M2-09, M2-11), L 8개(M2-02, M2-03, M2-04, M2-05, M2-06, M2-07, M2-08, M2-10).
- 등록 시 각 이슈 본문에 `docs/prd/M2-issues.md`의 해당 절, 마일스톤, Epic #40, 선행 GitHub 이슈 링크를 붙였다. 의존 ID 참조는 GitHub 링크로 바꿨다.

## 3. 의존성 그래프와 병렬·임계 경로

```text
M2-E01 ──> M2-02, M2-03, M2-05, M2-06, M2-07, M2-08, M2-09, M2-10, M2-11
M1 게이트(#32,#34,#36,#35; M1-gate-report.md 미통과 해소) ──> M2-01
M2-01 ──> M2-02
M2-01 + M2-02 ──> M2-04
M2-02 ──> M2-03
M2-E01 + M4 #33(W3/W4/W14 완료분 포함) ──> M2-05 ──> M2-06(개명 게이트)
M2-06 + M2-E01 + M2-03 + M2-02 (+ M1 #34 감사) ──> M2-07(데이터 이주 검증)
M2-02 + M2-03 + M2-05 + M2-06 + M2-E01 ──> M2-08(프로필 패키징)
M2-06 + M2-08 + M2-E01 + M2-05 ──> M2-09(업데이트 자산 프로필 ID; + M4 #33 조정)
M2-06 + M2-08 + M2-09 + M2-E01 (+ 사용자 결정·Apple 자격 증명) ──> M2-10(macOS 공증·iOS 서명)
M2-01..M2-10 + M2-E01 ──> M2-11(M2 게이트 패키지)
소프트: M2-05 ← M4 #33(로더·스키마 재사용·조정), M2-06 ↔ #33(도메인), M2-09 ↔ #33(브랜드 매니페스트), M2-07 ↔ #33(토큰 도메인·데이터 경로), M2-08 ← #39(호환만, 비차단)
```
M2-05는 M2-02에 의존하지 않는다.

- 임계 경로: M1 게이트(`M1-gate-report.md` 미통과 항목 해소·#35) → M2-01 → M2-02 → M2-08 → M2-09/M2-10 → M2-11. 병행 임계 분기: M2-E01/M2-05 → M2-06 → M2-07/M2-08.
- 병렬 가능: M2-03·M2-04(둘 다 M2-02 이후), M2-05는 M2-02와 무관하게 M2-E01·M4 #33 조정과 병행 가능, M2-10의 Apple 계정·시크릿 준비는 M2-08과 병행 가능.
- M2-E01 결정 기록은 코드를 막지 않는 부분이 있으나 M2-02·M2-03·M2-05·M2-06·M2-07·M2-08·M2-09·M2-10·M2-11 완료는 막는다.

## 4. 기존 이슈 관계

| 기존 이슈 | 현재 상태 | M2 관계 | 담당 M2 이슈 | 처리 원칙 |
|---|---|---|---|---|
| [#35](https://github.com/acc0mplish/Rete/issues/35) M1 원격 승인 채널 | 열림(M1 scope blocker: 조직 서버 실체 미결; `docs/prd/M1-approval-org-server-decision.md` 결정 제안 수용 대기, PRD-rest 20장 미결) | **M1 게이트 차단 → M2 확산 착수 차단**(M2-01·M2-02·M2-04·M2-08) | M2-01, M2-02, M2-04, M2-08 | #35 해소(서버 실체 확정 또는 명시적 범위 축소)와 M1 게이트 통과(`M1-gate-report.md` 미통과 항목 해소) 전에는 M2 확산 착수·게이트 통과 금지. 특히 M2-04 capability 계약은 #35가 열린 동안 로컬 Pending 계약으로 한정하고 한계를 명시하며, M2-08 프로필 패키징·M2 게이트 통과는 #35 해소를 전제로 한다. 제안은 수용 전이며 수용을 주장하지 않음. M2가 #35를 닫지 않음 |
| [#33](https://github.com/acc0mplish/Rete/issues/33) M4 상품 토큰·화이트라벨 | 열림(M4 코어·어댑터·W3/W4/W14 기본 신원/모바일·web 배선 완료, 호스팅·테마 UI·브랜드 릴리스 잡·제품 결정 잔여) | **직접 겹침**: 기본 신원+overlay·식별자 배선·업데이트 자산/브랜드 스키마·토큰 도메인 | M2-05, M2-06, M2-07, M2-09, M2-10 | 기본 환경은 `client/build-identity.json`(W3), 화이트라벨은 그 위 overlay다. M2-05가 #33의 `WhiteLabelConfig` 로더·스키마·`AIRHAND_WHITE_LABEL_CONFIG` 경로와 W4/W14 `AIRHAND_WHITE_LABEL_PLAN` 배선을 재사용·확장하고 `BASE_*` 중복 상수를 정리한다(별도 세 번째 원본을 만들지 않음). M2-06·M2-07·M2-09는 #33 테스트·스키마와 조정. #33은 호스팅 발급·테마 UI·브랜드별 릴리스 잡·키 보관으로 열린 상태 유지 |
| [#37](https://github.com/acc0mplish/Rete/issues/37) M0-R3 errata 목록 | 열림 | M2 이관 추적: R3-M5의 "업데이트 자산명 프로필 ID(M2)" 전용 이슈는 M2-09(#50)로 배정 | M2-09([#50](https://github.com/acc0mplish/Rete/issues/50); 소유), M2-01([#42](https://github.com/acc0mplish/Rete/issues/42))·M2-08([#49](https://github.com/acc0mplish/Rete/issues/49))(M1 출하 0건 게이트 연결), M2-E01([#41](https://github.com/acc0mplish/Rete/issues/41))(기록) | M2-09로 R3-M5의 M2 항목을 닫을 수 있음. R3-M1·R3-M8·R3-M9 잔여는 #37 소유 유지. #37은 M2가 대신 닫지 않음 |
| [#39](https://github.com/acc0mplish/Rete/issues/39) 중국어 제거 병행 트랙 | 열림(소유자 Main, 별도 트랙) | **별도 트랙·M2 게이트 비차단**: UI·로케일 문자열 개명과 로케일 분리 순서만 조정 | M2-06([#47](https://github.com/acc0mplish/Rete/issues/47); 조정), M2-E01([#41](https://github.com/acc0mplish/Rete/issues/41); 기록) | M2는 en·ko 리소스 개명을 우선하고 로케일 모듈 분리는 #39 완료 후로 유지. zh 처리 여부는 사용자 결정. #39 미완은 M2 게이트를 막지 않음 |
| [#32](https://github.com/acc0mplish/Rete/issues/32) M1 정책 번들 | 닫힘 | M1 게이트·capability 계약 입력 | M2-01, M2-04 | 재사용, 변경 없음 |
| [#34](https://github.com/acc0mplish/Rete/issues/34) M1 로컬 감사 저장 | 닫힘 | M2 감사 경로 이주·감사 기록·M2-03·M2-04 입력 | M2-01, M2-03, M2-04, M2-07 | 감사 코퍼스·저장 경로 이주 호환 검증 |
| [#36](https://github.com/acc0mplish/Rete/issues/36) M1 세션 경로 집행 | 닫힘 | M2 snapshot·capability 계약·산출물 검사 입력 | M2-01, M2-04, M2-08 | 재사용, 변경 없음 |
| [#9](https://github.com/acc0mplish/Rete/issues/9) [#10](https://github.com/acc0mplish/Rete/issues/10) E-05·E-06 | 닫힘 | M1 형식 동결 입력 | M2-01, M2-04, M2-07 | 변경 없음 |
| [#38](https://github.com/acc0mplish/Rete/issues/38) M0 Epic | 열림 | M0-issue-map 지연·연기 추적의 M2 몫을 이 문서가 이어받음 | 전체 | M0 Epic은 M0 인덱스 전용. M2 Epic은 별도 생성([#40](https://github.com/acc0mplish/Rete/issues/40)) |
| M0-13·14·15·16·17·19·20·25 | 완료 | 프로필 매트릭스·파일럿 프레임·광고/협상·CI 게이트 입력 | M2-01, M2-02, M2-04, M2-08 | 기존 산출물 재사용, M2 강도·범위만 확장 |

## 5. 사용자 결정·차단 항목 (값 미창작)

아래 값은 이 문서에서 정하지 않는다. M2-E01 결정 기록표에 사용자 결정이 기록되기 전까지 해당 이슈는 값 치환·서명·자산명 확정을 완료로 선언하지 않는다.

| 결정·차단 항목 | 원문 위치 | 영향 M2 이슈 | 현재 상태 |
|---|---|---|---|
| 번들 ID·applicationId 체계(업데이트 연속성·스토어 등록 포함) | PRD-rest 부록 E "앱 식별자" 행, 20장 | M2-06, M2-07, M2-08, M2-10 | 미결 |
| 서버 DB 파일명(`airhand.db` 대체 값)과 이주 방식 | PRD-rest 부록 E "서버 DB 파일" 행 | M2-06, M2-07 | 미결 |
| 감사 로그 경로(시스템·사용자 디렉터리)와 이주 규칙 | PRD-rest 부록 E "감사 로그 경로" 행, PRD-3 형식 동결표 | M2-06, M2-07 | 미결(구현이 이미 존재 → 이주 규칙 필요) |
| 내부 식별자(`airhand.single-instance.{}` 등) 항목별 wire 노출 여부 | PRD-rest 부록 E "내부 식별자" 행 | M2-06, M2-07 | 미결 |
| 빌드 서명 설정 속성 이름(Gradle `airhand.keystore` 등) | PRD-rest 부록 E "빌드 서명 설정" 행 | M2-05, M2-06, M2-08, M2-10 | 미결 |
| 동결 wire/persisted·파생 도메인 목록의 명시적 결정 | PRD-1 0장 1항, `scripts/ci/check_rename_readiness.py` | M2-06, M2-07 | 미결(명시적 결정 없이 치환 금지) |
| 기본판 업데이트 자산명 최종 템플릿·채널·구 자산명 호환 정책·기본판 profile 필드 여부 | PRD-1 0장 G2, PRD-rest 부록 E·F, M4 설계 4장 | M2-09(및 M2-08) | 미결 |
| 코드 서명 인증서 소유자(고객사/제작사) | PRD-rest 20장, M4 설계 7장 | M2-10 | 미결 |
| 앱 스토어 등록 계정 주체(고객사/제작사) | PRD-rest 20장, M4 설계 7장 | M2-10 | 미결 |
| Apple Developer Team ID·인증서·프로비저닝 시크릿·notary 자격 증명, iOS export method·App Store 제출 여부 | PRD-3 16장 M2 게이트, PRD-rest 20장 | M2-10 | 미제공(외부) |
| 상표·스토어 확인 완료 | PRD-1 0장 1항 개명 게이트 조건 | M2-06 | 미확인 |
| UI zh 리소스 포함 여부·로케일 분리 시점 | PRD-rest 부록 E, PRD-3 16장, #39 | M2-06(#39 비차단) | 미결 |
| 웹 콘솔 Controller Web 표기 미확인 항목(`media.mic`·`media.camera`·`input.gamepad`·`app.remote`·`session.direct`)의 실제 동작 확인; 확인 전 PRD-1 7장 61종 표 불변 | PRD-rest 20장 | M2-E01, M2-02, M2-04 | 미결(표 변경 금지) |
| 화이트라벨 지원 플랫폼 범위(데스크톱만 vs 모바일 포함) — W4/W14 Android/iOS/web plan 배선과 조정 | PRD-rest 20장, 부록 F | M2-E01, M2-05, M2-08 (M4 #33 조정) | 미결(W4/W14 배선 완료, 제품 결정 미결) |
| M1 #35 scope 결정(조직 서버 실체 확정 또는 명시 범위 축소; `M1-approval-org-server-decision.md` 제안 수용 여부), M1 게이트 통과(`M1-gate-report.md` 미통과 항목 해소) | PRD-rest 20장(미결), PRD-3 15·16장, #35 | M2-01, M2-02, M2-04, M2-08 | #35 열림·결정 제안 수용 대기, M1-gate-report 미통과(부분 충족) |
| PRD-rest 12·13·17·19장 내용, 프로필별 패키징 대상 플랫폼·포맷·설치 범위, 프로필 단계 M2 선언 | PRD-rest "큰 범주", PRD-1 7장 | M2-E01, M2-08, M2-11 | 미작성 |
| 매니페스트 서명 필드 형식·서명 키 운용 | PRD-1 7장 소비자 없는 필드 표("스키마 필드 없음") | M2-03 | 미결(기술 errata 필요) |

- 참고(비차단): 화이트라벨 빌드의 토큰 없는 브랜드 유지 여부, 브랜드 키 보관은 PRD-rest 20장·M4 설계 7장의 M4 결정이며 M2 기본판 게이트를 막지 않는다. 화이트라벨 지원 플랫폼 범위는 위 표에 M2 관련 항목으로 기록한다(현재 W4/W14 배선이 Android/iOS/web에서 plan을 소비하지만 제품 결정은 미결). M2-08 프로필 패키징이 브랜드 설정을 얹을 수 있는지 범위 확인은 M4 #33과 조정한다.

## 6. 분해 중 발견한 gaps

1. **M1 게이트 미통과·#35 차단**: M1 이관 이슈 #32·#34·#36은 닫혔으나 #35 원격 승인 채널이 열려 있고, `docs/prd/M1-gate-report.md`(2026-12-26, 스냅샷 cafea74)의 최종 판정은 **미통과(부분 충족)**다. CI run 51901868017 `m0-17-final-matrix`는 gate-strength 6셀·controller 3셀 통과였지만 agent 3셀이 criterion 4 위반 2건(`client/src-tauri/src`·`client/src` core.ui-shell container)으로 deferred_fail이다. 데이터그램 rate cap·standalone terminal 강제 종료·lifecycle pure dispatch·host 연결·HostM1 ledger/intake는 반영됐고, M1-gate-report 스냅샷 기준 남은 공백은 agent shell 소유권, lifecycle seed hook 선언 부재, 운영 피드 외부 경계, #35 결정 제안 수용이다. 다만 cafea74 이후 `acbe5f0`이 agent 컴파일 shell 파일 소유권을 정리했고(M1-gate-report 스냅샷에는 미반영, 재검증 필요), 현재 기준선 `5caab5e`에는 `b815a9f` 프로필 ID 업데이트 자산명, `3cb7d95` M2-migration-design 제안, `a6a9532` 감사 경로 이주 헬퍼, `c984fd8` 서버 DB 이주 헬퍼도 반영됐다. #35는 `docs/prd/M1-approval-org-server-decision.md`의 결정 제안이 있으나 수용 전이며 PRD-rest 20장 조직 서버 실체는 미결이다. M1 게이트는 아직 통과 선언 전이므로 M2-01이 잔여 항목 해소·전제 증거를 소유한다.
2. **M1 출하 0건 게이트 전용 이슈 미배정**: `M0-issue-map.md` 지연·연기 추적에 "출하 0건 게이트(M1): 전용 이관 이슈 미배정"이 남아 있다. M2 게이트는 controller/agent/test 산출물 0건을 다시 요구하므로 M2-08이 M2 강도 집행을 맡고 M2-01이 M1 증거를 연결하되, M1 소유자와 소유 경계를 확인해야 한다.
3. **PRD-rest 12·13·14·17·19장 미작성**: "해당 단계에서 작성" 상태로 남아 있어 M2 프로필 패키징·릴리스 CI·테스트 전략·수용 기준의 원문이 없다. M2-E01이 선행 작성·결정 기록을 소유한다.
4. **부록 E·F·20장 미결값 다수**: 번들 ID/applicationId, 서버 DB 파일명, 감사 로그 경로(구현 존재 → 이주 규칙), 빌드 서명 속성, 내부 식별자 노출 분류, 업데이트 자산명 정확한 규칙, 서명 인증서·스토어 계정 주체가 미결이다. PRD-rest 20장의 M2 관련 항목 — 웹 콘솔 Controller Web 표기 미확인 항목(PRD-1 7장 61종 표는 확인 전 불변), 화이트라벨 지원 플랫폼 범위(W4/W14 Android/iOS/web 배선과 조정) — 도 5장·M2-E01에 모았다. 값을 창작하지 않는다.
5. **업데이트 자산명 프로필 ID 부분 집행**: cafea74 이후 `b815a9f`가 `client/build-identity.json` 템플릿 `Airhand_{version}_{profile}_{target}`와 데스크톱 `full`/`controller`/`agent` 프로필, 모바일 기본 `full`, `release.yml` `full` 프로필 게시·byte-identical legacy alias `Airhand_<version>_<target>`, `sign-update.mjs` 두 키 병기(원래 `airhand-update-v1` shape 유지, 기본판 `profile` 필드 없음), `full` 업데이터 canonical 우선·legacy fallback과 `controller`/`agent` 자기 프로필 전용 선택을 구현했다. 다만 최종 자산명 템플릿·채널·구 자산명 호환 정책·기본판 `profile` 필드 여부는 사용자 결정이 남아 있고, 기존 모바일 런타임 템플릿과 M4 화이트라벨 `{brand}`·`{profile}` 템플릿과의 정합 검증이 필요하다. G2와 부록 E가 M2 집행을 명시하므로 M2-09가 소유한다.
6. **프로필 패키징 파이프라인 부재**: `release.yml`은 full 단일 빌드만 산출하고 프로필별 설치 패키지·프로필 교체 자산/서비스 수명주기·프로필 단계 M2 선언이 없다. M0-17 19셀 중 13셀은 유예 상태이며 controller/agent 데스크톱 6셀은 아직 게이트 강도가 아니다. M2-08이 패키징·0건 강제·단계 동기화를 담당한다.
7. **macOS 공증·iOS 서명 미완**: `tauri.macos.conf.json`은 ad-hoc `signingIdentity: "-"`이고 `release.yml`은 macOS 미공증·iOS unsigned IPA를 게시하며 `xattr -dr` 우회를 안내한다. Apple 서명·notary 시크릿 계약이 문서화되어 있지 않다. M2-10이 담당하되 사용자 결정·외부 자격 증명이 필요하다.
8. **식별자 단일 출처 미완**: W3가 `client/build-identity.json` 기반 데스크톱 기본 신원을, W4/W14가 `scripts/mobile/white-label-config.mjs` + Android/iOS/web의 base identity·white-label plan(`AIRHAND_WHITE_LABEL_PLAN`) 소비를 완료했고, `scripts/ci/check_identity_single_source.py`(+ 테스트 `scripts/ci/test_identity_single_source.py`)가 preflight/informational 검사기로 존재한다(기본 신원 스키마·값, Tauri 정적 fallback, `white_label.rs` `BASE_*` 동기화, 모바일 resolver·web branding 파생, iOS App Group/URL scheme/fallback, Android namespace·debug 접미사·archive·update 템플릿, 릴리스 매니페스트·staging·산출물 이름, 하드코딩 리터럴과 동결 wire/persisted 허용 목록 검사; `--check` unexpected 0건, 24 tests 통과). 하지만 이 검사기는 `scripts/ci/gates.py`·`.github/workflows/ci.yml`·`docs/ci/CI_GATES.md`에 등록되지 않았고, 남은 소유권 공백(서버 설정·DB·인증서 SAN·토큰 도메인, 감사 경로, 설치 프로그램·패키징·릴리스 산출물 이름, 빌드 서명 설정, OS/서비스/가상 장치 식별자, 웹 인증 cookie/domain·로그 문구, 모바일 업데이터 런타임 템플릿, Cargo 패키지·바이너리·문자열, `BASE_*` 파생 정리)이 남아 있다. `scripts/ci/check_rename_readiness.py`(+ `scripts/ci/test_rename_readiness.py`)는 별도 개명 대상 스캔 preflight로 informational이다. M2-05가 기존 단일 출처 검사기를 CI 게이트로 승격하고 남은 소유권 공백을 정리하며(새 중복 검사기를 만들지 않음), M2-06이 개명 값을 한 곳에서 치환한다.
9. **프로필 단계표·오라클 M1 고정**: `profile_matrix.json` stage와 코드 `CURRENT_STAGE`가 M1로 고정되어 있다. M2 릴리스 게이트에서 M2로 갱신하는 규칙은 PRD-1 7장에 있으나 수행 이슈가 없다. M2-08·M2-11이 동기화한다.
10. **M2 소비자 필드 미구현**: PRD-1 7장 소비자 없는 필드 표에서 첫 소비 단계가 M2인 `settings_version`/`data_version`/`migration`, `assets`/`services`, `data_retention`, 매니페스트 서명 배포·검증 실패가 아직 소비자를 갖지 않는다. `shared_data`는 M1 `core.identity` 페어링이 첫 소비이고 M2 `devices.address-book`·`core.controller` 소비자만 미구현이다. 특히 매니페스트 서명은 "스키마 필드 없음" 상태라 M2-E01/M2-03의 errata·구현이 필요하다.
11. **capability 계약 테스트 범위**: 현재 테스트는 M0-13~M0-16 생성·코덱·상태기계 수준이며, M2에서 실등록되는 기존 Optional 20종 전반의 세션 경로·프로필/역할/플랫폼 매트릭스 계약과 추적표가 없다. M2-04가 담당한다.
12. **ci 게이트 문서·목록의 M2 확장 필요**: `docs/ci/CI_GATES.md`와 `scripts/ci/gates.py`는 M0-19 기준 13게이트이며, M2의 식별자 단일 출처 검사(기존 `check_identity_single_source.py --check` 승격)·프로필 게이트 강도 변경·업데이트 자산명 검사·계약 테스트 증거를 등록할 자리가 아직 없다. M2-05·M2-08·M2-09·M2-11이 각 담당 게이트를 등록·문서화한다.
13. **중국어·로케일 트랙과 개명의 접점**: M2는 부록 E UI 문자열을 en·ko 기준으로 개명하지만 zh 리소스와 이후 로케일 분리(#39)의 처리 시점이 미정이다. M2-06이 사용자 결정·#39와 조정하고, 로케일 분리는 M2 범위에 넣지 않는다. `docs/building.zh-CN.md`는 W3 이후 오래된 상태다(문자열 가드 기준선 유지용; 중국어 추가 금지).
14. **M1 lifecycle hook seed 선언 부재**: PRD-1 7장은 `lifecycle_hooks` M1 소비자(`OnEnable`·`OnDisable`·`OnPolicyDeny`)를 M1에 배정하고, pure dispatch(`crates/airhand-module/src/lifecycle.rs`)와 host 연결(`client/src-tauri/src/host/lifecycle.rs`: 모듈 활성/비활성 토글·정책 deny 경로, sink panic 격리)은 구현돼 있다. 다만 61종 seed manifest의 `lifecycle_hooks`가 모두 빈 목록이라 프로덕션 dispatch invocation은 0건이다. M2-01이 M1 게이트 공백으로 기록하고 M2-03이 seed 선언·프로덕션 invocation 통합 테스트를 소유한다.
15. **검증 명령·배선 커버리지 한계**: `scripts/mobile/white-label-config.test.mjs`는 resolver만 검증하며 CI에 연결되지 않았고 Android Gradle/Xcode 소비 배선은 CI 자동 검증이 없다. `scripts/ci/test_identity_single_source.py`와 `scripts/ci/test_rename_readiness.py`도 현재 CI 작업에 연결되지 않았다. `python3 docs/prd/gen_inventory.py --check`는 clean checkout에서 `client/src/lib/riv_web.wasm`이 필요하다(`cd client && npm ci --no-audit --no-fund && node scripts/build-riv-web.mjs` 선행; CI gates/python-tests가 실행). 기여자 테스트 명령은 `docs/development.md`, CI 게이트 로컬 재현은 `docs/ci/CI_GATES.md`를 따른다.

## 7. M2 게이트 체크리스트 (등록·관리용 요약)

상세 원문은 `M2-issues.md` 2장이다. Epic [#40](https://github.com/acc0mplish/Rete/issues/40)과 마일스톤 `M2 확산`에 다음 체크리스트를 요약해 링크했다.

- [ ] 진입 전제: `M1-gate-report.md` 미통과 항목 해소(15장 파일럿 + agent/controller 0건), #35 해소(결정 제안 수용 여부 구분), `clipboard.files` 같은 틀 검증, M2-E01 결정 기록
- [ ] M2 게이트 ① 산출물 검사 0건(controller/agent/테스트 빌드) — M2-08
- [ ] M2 게이트 ② capability 계약 테스트 — M2-04
- [ ] M2 게이트 ③ 리브랜딩 데이터 마이그레이션 검증 — M2-07
- [ ] M2 게이트 ④ macOS 공증·iOS 서명 완료 — M2-10
- [ ] M2 게이트 ⑤ 식별자 단일 출처 검사(리브랜딩 전제) — M2-05, 개명 후 M2-06
- [ ] 범위 완료: 기존 Optional 20종 등록(M2-02), M2 소비자 필드(M2-03), 개명 게이트·상표/스토어(M2-06), 프로필 패키징(M2-08), 업데이트 자산 프로필 ID(M2-09), M2-E01 문서·결정, M2-11 게이트 보고서
- [ ] 결정 대기 0건(또는 미해소 시 게이트 보류·차단 명시): 부록 E/F·20장(웹 콘솔 Controller Web 확인, 화이트라벨 지원 플랫폼 범위 포함), 동결/파생 도메인 목록, #35
- [ ] 공통 검증 명령 묶음 통과(최종 커밋 기준): v5 FAIL 0/WARN 0, appendices PASS, inventory --check(clean checkout: `cd client && npm ci --no-audit --no-fund && node scripts/build-riv-web.mjs` 선행; CI gates/python-tests가 실행), manifest/profile matrix drift 0, 19셀+0건, store permissions, string guard/critical baseline, `python3 scripts/ci/check_identity_single_source.py --check --root .` unexpected 0건·`python3 scripts/ci/test_identity_single_source.py` 통과, `python3 scripts/ci/run_gates.py --baseline-ref main --out-dir ci-artifacts/gates` 전 게이트, `cargo test --workspace`, `client npm test`, sign-update tests, Android `cd android && ./gradlew testDebugUnitTest -Pairhand.abis=x86_64`, iOS `cd ios && xcodegen generate && xcodebuild -project Airhand.xcodeproj -scheme Airhand -sdk iphonesimulator -destination 'platform=iOS Simulator,name=iPhone 17' test`, 릴리스 서명 CI run
- [ ] `python3 scripts/ci/check_rename_readiness.py --check` preflight 보고 오류 0(동결 목록·미결 결정 목록 포함; CI 게이트 아님), `python3 scripts/ci/test_rename_readiness.py` 통과

## 8. GitHub 등록 결과 (2026-12-26 실행)

1. 라벨 `phase2`·`m2`·`m2-게이트`·`user-decision`과 마일스톤 `M2 확산`(#4)을 생성했다(기존 `task-split`·`errata`·`epic` 재사용).
2. Epic [#40](https://github.com/acc0mplish/Rete/issues/40)을 먼저 생성하고 2장 순서대로 12개 이슈를 생성한 뒤, 모든 이슈 본문의 M2 ID 참조를 GitHub 링크로 바꾸고 Epic·분해 문서·매핑 문서 링크를 달았다.
3. 기존 이슈 #33·#35·#37·#39는 상태·본문·라벨을 바꾸지 않고 M2 이슈 연결 댓글만 남겼다.
4. 이 매핑 문서의 `GitHub` 열과 상태를 실제 번호로 갱신하고 `M2-issues.md`의 초기 "아직 생성하지 않았다" 표기를 정리했다. PRD 정본(PRD-1/2/3/rest)·코드·워크플로는 변경하지 않았다.
