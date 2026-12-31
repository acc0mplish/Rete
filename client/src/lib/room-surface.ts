// Ordinary open tabs stay separate from collaboration-room participants.
export function activeSessionTabs<T>(sessions: readonly T[], parkedTabs: readonly T[]): T[] {
  return sessions.filter((session) => !parkedTabs.includes(session));
}
