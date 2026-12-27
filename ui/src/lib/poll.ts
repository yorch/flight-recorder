/**
 * Self-scheduling poll loop shared by every refresher: the next round starts only
 * after the previous one settled, so rounds never overlap. Runs `task` at once, then
 * after each `delay()` ms; a null delay ends the loop. Returns the stop function.
 */
export function startPoll(task: () => Promise<unknown>, delay: () => number | null): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const tick = async () => {
    await task().catch(() => {});
    const ms = stopped ? null : delay();
    if (ms !== null) timer = setTimeout(tick, ms);
  };
  void tick();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
