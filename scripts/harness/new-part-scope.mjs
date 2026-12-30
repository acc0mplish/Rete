import { LANE_ID, LIST } from "./issues.mjs";

export function canReservePart({ issues, list }, lane, section) {
  const parentId = section.slice(0, -1);
  if (!/^[a-z]$/.test(section.at(-1)) || !/\d$/.test(parentId) || !LANE_ID.test(parentId)) return false;
  if (!lane.scope.includes(`${LIST}#${parentId}`)) return false;

  const parent = issues.get(parentId);
  if (!parent?.listed || parent.of || parent.githubState !== "OPEN" ||
      parent.blocked || parent.done || parent.said || parent.mapped || parent.closedPending) return false;

  // Existing parts govern when the parent can start, not whether another part can be listed.
  return parent.hard.every((id) => parent.parts?.includes(id) || issues.get(id)?.done) &&
    !Object.hasOwn(list.issues[parentId].parts ?? {}, section.at(-1)) && !issues.has(section);
}
