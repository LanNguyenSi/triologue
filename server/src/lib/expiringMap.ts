const SWEEP_INTERVAL_MS = 60_000;

/**
 * A Map whose entries are dropped once they are `windowMs` old. A timer that
 * does not keep the process alive sweeps it once a minute, so an entry is gone
 * at most one minute after it left its window. An entry whose age has reached
 * `windowMs` is outside the window.
 */
export function createExpiringMap<V>(
  windowMs: number,
  timestampOf: (value: V) => number,
  now: () => number = () => Date.now(),
): Map<string, V> {
  const entries = new Map<string, V>();
  setInterval(() => {
    const cutoff = now() - windowMs;
    for (const [key, value] of entries) {
      if (timestampOf(value) <= cutoff) entries.delete(key);
    }
  }, SWEEP_INTERVAL_MS).unref();
  return entries;
}
