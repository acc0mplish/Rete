export type Topic = "apple" | "banana" | "peach" | "grape" | "pineapple";

type PortalTarget = "support" | "customer";
type PortalLang = "ko" | "en";

type PortalHandoff = {
  topic: Topic;
  lang: PortalLang;
};

const TARGETS: readonly string[] = ["support", "customer"];
const TOPICS: readonly string[] = ["apple", "banana", "peach", "grape", "pineapple"];
const LANGS: readonly string[] = ["ko", "en"];
const HANDOFF_PATTERN = /^#topic=(apple|banana|peach|grape|pineapple)&lang=(ko|en)$/;

function isTarget(value: unknown): value is PortalTarget {
  return typeof value === "string" && TARGETS.includes(value);
}

function isTopic(value: unknown): value is Topic {
  return typeof value === "string" && TOPICS.includes(value);
}

function isLang(value: unknown): value is PortalLang {
  return typeof value === "string" && LANGS.includes(value);
}

export function portalLink(target: "support" | "customer", topic: Topic, lang: "ko" | "en"): string {
  if (!isTarget(target)) {
    throw new TypeError("Invalid portal target");
  }
  if (!isTopic(topic)) {
    throw new TypeError("Invalid portal topic");
  }
  if (!isLang(lang)) {
    throw new TypeError("Invalid portal language");
  }
  return `../${target}/#topic=${topic}&lang=${lang}`;
}

export function readPortalHandoff(hash: string): { topic: Topic; lang: "ko" | "en" } | null {
  if (typeof hash !== "string") {
    return null;
  }
  const match = HANDOFF_PATTERN.exec(hash);
  if (!match) {
    return null;
  }
  const topic = match[1];
  const lang = match[2];
  if (!isTopic(topic) || !isLang(lang)) {
    return null;
  }
  return { topic, lang };
}

export function consumePortalHandoff(): ReturnType<typeof readPortalHandoff> {
  try {
    const location = globalThis.location;
    const hash = location.hash;
    const search = location.search;
    const pathname = location.pathname;
    const handoff: PortalHandoff | null = search === "" ? readPortalHandoff(hash) : null;
    const history = globalThis.history;
    const state = history.state;
    history.replaceState(state, "", pathname);
    return handoff;
  } catch {
    return null;
  }
}
