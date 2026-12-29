// Only the console process can compare the two producers' interval starts.
export class FrameRateBoundary {
  private generation = 0;
  private fence: number | null = null;
  private lastPresentation = -1;

  async change(request: () => Promise<number> | undefined) {
    const generation = ++this.generation;
    this.fence = null;
    // Finish the synchronous settings/view commands and coalesce their invalidations.
    await Promise.resolve();
    if (generation !== this.generation) return;
    try {
      const stamp = await request();
      if (generation === this.generation && stamp !== undefined && Number.isSafeInteger(stamp) && stamp >= 0) {
        this.fence = stamp;
      }
    } catch {
      // Unsupported or disconnected console. Stay closed until another change.
    }
  }

  accepts(start: number | null | undefined): start is number {
    return this.fence !== null && start != null && Number.isSafeInteger(start) && start > this.fence;
  }

  acceptPresentation(start: number | undefined) {
    if (!this.accepts(start) || start <= this.lastPresentation) return false;
    this.lastPresentation = start;
    return true;
  }
}
