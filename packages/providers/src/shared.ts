// The call timeout shared by both backends (local classifier, opencode healer).

/** Default LLM call timeout: a single classifier or healer call is capped at 120s. */
export const TIMEOUT_MS = 120_000;

/** Promise.race a call against a timeout; clears the timer either way so the process can exit. */
export async function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
