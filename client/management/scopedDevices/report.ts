import { validVersion } from "../desktopBuild.ts";
import { validTimestamp } from "../groupHealth.ts";

export type DeviceReport = Readonly<
  | {
    state: "normal" | "delayed" | "long-unreported";
    os: "linux" | "windows" | "macos";
    version: string;
    lastReportAt: string;
  }
  | {
    state: "never-reported" | "suspended" | "unavailable";
    os: null;
    version: null;
    lastReportAt: null;
  }
>;

export const reportKeys = ["state", "os", "version", "lastReportAt"] as const;

export function readReportFields(fields: Record<string, unknown>, checkedAt: number): DeviceReport | null {
  const { state, os, version, lastReportAt } = fields;
  switch (state) {
    case "normal":
    case "delayed":
    case "long-unreported":
      if ((os !== "linux" && os !== "windows" && os !== "macos") ||
          !validVersion(version) || !validTimestamp(lastReportAt) ||
          Date.parse(lastReportAt) > checkedAt) return null;
      return Object.freeze({ state, os, version, lastReportAt });
    case "never-reported":
    case "suspended":
    case "unavailable":
      if (os !== null || version !== null || lastReportAt !== null) return null;
      return Object.freeze({ state, os, version, lastReportAt });
    default:
      return null;
  }
}
