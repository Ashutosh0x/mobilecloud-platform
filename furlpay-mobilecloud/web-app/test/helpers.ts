/** Force `navigator.onLine` for connectivity tests. */
export function setOnline(value: boolean): void {
  Object.defineProperty(navigator, 'onLine', {
    configurable: true,
    get: () => value,
  });
}

/** Poll a predicate until it holds or the timeout elapses. */
export async function until(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 2000,
  intervalMs = 5,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  if (!(await predicate())) {
    throw new Error('until(): condition not satisfied within timeout');
  }
}
