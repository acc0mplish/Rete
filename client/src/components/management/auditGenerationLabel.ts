export function auditGenerationLabel(recorded: number, current: number): string {
  return recorded === current ? "현재 세대" : "다른 세대";
}
