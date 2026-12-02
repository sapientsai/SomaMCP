/** A repeating timer that never keeps the process alive by itself. Node-only: Workers have no `unref`. */
export const background = (intervalMs: number, run: () => void): (() => void) => {
  const timer = setInterval(run, intervalMs)
  timer.unref()
  return () => clearInterval(timer)
}
