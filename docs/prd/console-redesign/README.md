# 조직 관리 콘솔 복원 계획

- **Epic:** [#191](https://github.com/acc0mplish/Rete/issues/191)
- **Project:** [Rete 프로젝트 #11](https://github.com/users/acc0mplish/projects/11)
- **기준선:** `main` `35ce5526` / 참조 구현 `ffc900d`는 비공개 저장소에 보관
- **관리 콘솔:** 루트 `/`에서 `VITE_RETE_REDESIGN=1` 및 `RETE_MANAGEMENT_ORGANIZATION_WORKSPACE=1` 사용

## 단계별 계획

로컬 계획 문서: [1단계](01-shell.md) · [2단계](02-operations.md) · [3단계](03-workflows.md)

## 상태

- UI-17은 재오픈되어 **In Progress** 상태다.
- Epic #191은 In Progress, 하위 이슈 #192–206은 등록 시점에 Todo다. 실제 작업 상태는 프로젝트에서 확인한다.

## 공통 통합 원칙

- **공통 통합 순서:** 1단계 → 2단계 → 3단계. 각 작업은 표의 선행 작업을 충족한 뒤 통합한다.
- 승인·철회는 서버의 최신 권한과 고객 동의에 따른다. 화면 표시만으로 권한을 부여하거나 실제 호스트 동작을 완료로 판정하지 않는다.
- **증명 매트릭스:** 5개 너비 × 2개 로케일 × 2개 테마 × 2개 역할 × 성공/실패 = 최소 80개 케이스.

## 1단계 — 셸

| ID | UI 초안 | 우선순위 | 선행 작업 | 작업명 | GitHub |
| --- | --- | --- | --- | --- | --- |
| ORG-01 | UI-17 | P0 | 없음 | 관리 서버 진입점과 공통 셸 통합 | [#192](https://github.com/acc0mplish/Rete/issues/192) |
| ORG-02 | UI-17 | P0 | ORG-01 | 역할별 탐색과 공통 도구막대 | [#193](https://github.com/acc0mplish/Rete/issues/193) |
| ORG-03 | UI-17 | P0 | ORG-02 | 장치 표와 그리드·조치 필터 | [#194](https://github.com/acc0mplish/Rete/issues/194) |
| ORG-04 | UI-17 | P0 | ORG-03 | 선택 기기 상세와 변경 이력 | [#195](https://github.com/acc0mplish/Rete/issues/195) |
| ORG-05 | UI-17 | P0 | ORG-04 | 일괄 사전 점검과 원격 연결 진입 | [#196](https://github.com/acc0mplish/Rete/issues/196) |

## 2단계 — 운영

| ID | UI 초안 | 우선순위 | 선행 작업 | 작업명 | GitHub |
| --- | --- | --- | --- | --- | --- |
| ORG-06 | UI-18 | P1 | ORG-02 | 그룹과 정책 관리 | [#197](https://github.com/acc0mplish/Rete/issues/197) |
| ORG-07 | UI-18 | P1 | ORG-02 | 조직 구성원과 위임 범위 | [#198](https://github.com/acc0mplish/Rete/issues/198) |
| ORG-08 | UI-18 | P1 | ORG-02 | 모듈 카탈로그와 관리자 설정 | [#199](https://github.com/acc0mplish/Rete/issues/199) |
| ORG-09 | UI-18 | P1 | ORG-02 | 감사 로그와 리소스 분석 | [#200](https://github.com/acc0mplish/Rete/issues/200) |
| ORG-10 | UI-18 | P1 | ORG-05 | 관리자 원격 CLI 작업 공간 | [#201](https://github.com/acc0mplish/Rete/issues/201) |
| ORG-11 | UI-21 | P2 | ORG-02 | 관리자 OTP·원격 승인과 웹훅·알림 | [#202](https://github.com/acc0mplish/Rete/issues/202) |

## 3단계 — 워크플로

| ID | UI 초안 | 우선순위 | 선행 작업 | 작업명 | GitHub |
| --- | --- | --- | --- | --- | --- |
| ORG-12 | UI-24 | P0 | ORG-03, ORG-07 | 사내직원·위임 관리자 업무 화면 | [#203](https://github.com/acc0mplish/Rete/issues/203) |
| ORG-13 | UI-23 | P0 | ORG-01 | 고객지원 접수·인계·동의 계약 | [#204](https://github.com/acc0mplish/Rete/issues/204) |
| ORG-14 | UI-19 | P1 | ORG-12, ORG-13 | 지원 대기열·배정·인계·종료 | [#205](https://github.com/acc0mplish/Rete/issues/205) |
| ORG-15 | UI-22 | P1 | ORG-01, ORG-02, ORG-03, ORG-04, ORG-05, ORG-06, ORG-07, ORG-08, ORG-09, ORG-10, ORG-11, ORG-12, ORG-13, ORG-14 | 원본 대조·접근성·권한 회귀와 복귀 검수 | [#206](https://github.com/acc0mplish/Rete/issues/206) |
