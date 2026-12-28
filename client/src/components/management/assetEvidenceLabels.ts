import type { EventOption, ReportOption } from "./assetEvidence.ts";

export const eventLabels: Record<EventOption, string> = {
	all: "전체",
	registered: "최초 등록",
	baseline: "기준 등록 기록",
	moved: "사업장 이동",
	replaced: "설치본 교체",
	reactivated: "재편입",
	retired: "퇴역",
	planned: "설치 예정",
	missing: "확인 가능한 기록 없음",
};

export const reportLabels: Record<ReportOption, string> = {
	all: "전체",
	received: "수신 기록 있음",
	none: "수신 기록 없음",
	suspended: "보고 정지",
	outage: "사업장 수집 장애",
	future: "조회 시각 이후 수신",
};
