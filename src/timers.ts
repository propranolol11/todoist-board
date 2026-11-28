/**
 * Timers for non-DOM modules (service, store). Obsidian always has a window;
 * unit tests may not (or may mock one without timers). Without timers, timeouts
 * are simply not armed and delays resolve immediately.
 */
function timerWindow(): Window | null {
  return typeof window !== "undefined" && typeof window.setTimeout === "function" ? window : null;
}

/** Returns undefined when no timer could be scheduled. */
export function startTimer(handler: () => void, ms: number): number | undefined {
  return timerWindow()?.setTimeout(handler, ms);
}

export function stopTimer(id: number | undefined): void {
  if (id !== undefined) timerWindow()?.clearTimeout(id);
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    if (startTimer(resolve, ms) === undefined) resolve();
  });
}
