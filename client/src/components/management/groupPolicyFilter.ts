import type {PolicyReport} from "./contracts.ts";

const MODULE_REPORT = {
	terminal: "terminal",
	clipboard: "clipboard.text-image",
} as const;

const STATUS_REPORT = {
	same: "same",
	different: "different",
	unknown: "unverified",
} as const;

export function groupPolicyFilter(
	module: "terminal" | "clipboard",
	status: "same" | "different" | "unknown",
): PolicyReport {
	return `${MODULE_REPORT[module]}:${STATUS_REPORT[status]}` as PolicyReport;
}
