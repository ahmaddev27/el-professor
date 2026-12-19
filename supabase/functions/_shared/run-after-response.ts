/**
 * Lets a task finish after the response through EdgeRuntime.waitUntil. Returns
 * false where the runtime has no such hook, and the caller then awaits the task
 * itself. Probed on 15.09.2026 in the staging functions container: v1.76.2 user
 * workers have it, and a send handed to it finished 1.5 s after the response.
 *
 * No Deno, npm: or jsr: import, so vitest can load it. Moved out of otp.ts on
 * 19.12.2026 for the simulator's cache stores; otp.ts re-exports it unchanged.
 */
export function runAfterResponse(task: Promise<unknown>): boolean {
  const runtime = (globalThis as { EdgeRuntime?: { waitUntil?: (promise: Promise<unknown>) => void } }).EdgeRuntime;
  if (typeof runtime?.waitUntil !== 'function') return false;
  runtime.waitUntil(task);
  return true;
}
