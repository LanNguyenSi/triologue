/**
 * The exact edge of the sweep and the unref, driven with an injected clock. That
 * the message route hands over the right windows is held by its own test.
 */
import { createExpiringMap } from "../lib/expiringMap";

afterEach(() => jest.useRealTimers());

it("sweeps once a minute, dropping entries whose age has reached the window", () => {
  jest.useFakeTimers();
  let now = 100_000;
  const map = createExpiringMap<{ at: number }>(5_000, (v) => v.at, () => now);
  map.set("older", { at: 90_000 });
  map.set("at-the-edge", { at: 95_000 });
  map.set("inside", { at: 95_001 });

  jest.advanceTimersByTime(59_999);
  expect([...map.keys()]).toEqual(["older", "at-the-edge", "inside"]);
  jest.advanceTimersByTime(1);
  expect([...map.keys()]).toEqual(["inside"]);

  now = 100_001;
  jest.advanceTimersByTime(60_000);
  expect(map.size).toBe(0);
});

it("does not keep the process alive", () => {
  const spy = jest.spyOn(global, "setInterval");
  createExpiringMap<number>(1, (v) => v);
  const timer = spy.mock.results[0].value as NodeJS.Timeout;
  const keepsAlive = timer.hasRef();
  // Cleared before the assertion, so a ref'ed timer fails instead of hanging.
  clearInterval(timer);
  spy.mockRestore();
  expect(keepsAlive).toBe(false);
});
