import type { EnrollmentEvent } from "./contracts.ts";

export function generationOptions(generation: number, events: readonly EnrollmentEvent[]): EnrollmentEvent[] {
  if (!Number.isSafeInteger(generation) || generation <= 0) return [];

  const firstByGeneration = new Map<number, EnrollmentEvent>();
  for (const event of events) {
    const candidate = event.generation;
    if (!Number.isSafeInteger(candidate) || candidate <= 0 || candidate >= generation) continue;
    if (!firstByGeneration.has(candidate)) firstByGeneration.set(candidate, event);
  }

  return [...firstByGeneration.values()].sort((a, b) => b.generation - a.generation);
}
