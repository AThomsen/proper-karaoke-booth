import { executionAsyncResource } from 'node:async_hooks';

export type ShowTimer = { cancel(): void; unref(): void };

/**
 * Cancelling a one-shot timer from a before hook after Node has selected
 * its callback can clear that callback immediately before Node calls it.
 * In that narrow window, let the wrapper run and discard the cancelled
 * work. For normal cancellation, release the timer immediately.
 */
export function scheduleShowTimer(callback: () => void, delay: number): ShowTimer {
  let pending = true;
  const timer = setTimeout(() => {
    if (!pending) return;
    pending = false;
    callback();
  }, delay);
  return {
    cancel() {
      if (!pending) return;
      pending = false;
      if (executionAsyncResource() !== timer) clearTimeout(timer);
    },
    unref() { timer.unref(); },
  };
}
