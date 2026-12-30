const messages = {
  en: {
    fixedOn: "Policy requires this setting to be on.",
    fixedOff: "Policy requires this setting to be off.",
    mismatch: "The current device setting differs from the policy value.",
    conflict: "Conflicting policy rules prevent changes to this setting.",
    unavailable: "The policy rule could not be verified. This setting cannot be changed.",
  },
  ko: {
    fixedOn: "정책에서 이 설정을 켜도록 지정했습니다.",
    fixedOff: "정책에서 이 설정을 끄도록 지정했습니다.",
    mismatch: "현재 기기 설정이 정책에서 지정한 값과 다릅니다.",
    conflict: "정책이 충돌하여 이 설정을 변경할 수 없습니다.",
    unavailable: "정책을 확인할 수 없어 이 설정을 변경할 수 없습니다.",
  },
};

const unsafeReason = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\p{Bidi_Control}]/u;

export function lockOnEndPolicy(
  rule: unknown,
  checked: boolean,
  lang: "ko" | "en",
): { locked: boolean; mismatch: boolean; description: string } {
  if (rule === undefined) return { locked: false, mismatch: false, description: "" };

  const copy = messages[lang];
  if (rule !== null && typeof rule === "object" && !Array.isArray(rule) && "kind" in rule) {
    if (rule.kind === "conflict") {
      return { locked: true, mismatch: false, description: copy.conflict };
    }
    if (rule.kind === "fixed" && "on" in rule && "reason" in rule) {
      const { on, reason } = rule;
      if (
        typeof on === "boolean" && typeof reason === "string" &&
        reason.length <= 320 && reason.trim() && !unsafeReason.test(reason) && [...reason].length <= 160
      ) {
        const mismatch = on !== checked;
        const description = [on ? copy.fixedOn : copy.fixedOff, reason.trim()];
        if (mismatch) description.push(copy.mismatch);
        return { locked: true, mismatch, description: description.join(" ") };
      }
    }
  }
  return { locked: true, mismatch: false, description: copy.unavailable };
}
