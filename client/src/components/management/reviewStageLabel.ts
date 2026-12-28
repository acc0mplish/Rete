export function reviewStageLabel(
  key: "observedAt" | "reviewAt" | "priorityAt",
): string {
  switch (key) {
    case "observedAt":
      return "관측 시작";
    case "reviewAt":
      return "점검 권장";
    case "priorityAt":
      return "우선 점검";
  }
}
