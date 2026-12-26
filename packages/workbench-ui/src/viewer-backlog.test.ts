import { expect, it } from "vitest";
import { ViewerBacklog } from "./viewer-backlog.ts";

it.each([60, 90, 120])("absorbs jitter at %i Hz and removes persistent extra latency", (hz) => {
  const queue = new ViewerBacklog();
  const dt = 1000 / hz;
  const tick = (i: number, lag: number) => queue.catchUp(i * dt, (i - lag - 1) * dt, (i - lag) * dt, dt);
  for (let n = 1; n <= 30; n++) expect(tick(n, n % 4 ? 0.7 : 0.1)).toBe(false);
  expect(queue.catchUp(31 * dt, 30 * dt, undefined, dt)).toBe(false);
  for (let n = 32; n <= 36; n++) expect(tick(n, 0.6)).toBe(false);
  expect(tick(37, 0.6)).toBe(true);
  for (let n = 38; n < 37 + hz; n++) expect(tick(n, 0.6)).toBe(false);
  expect(tick(38 + hz, 0.6)).toBe(true);
  expect(tick(42 + hz, 1.5)).toBe(true);
  expect(queue.catchUp((50 + hz) * dt, (43 + hz) * dt, undefined, dt)).toBe(false);
  queue.reset();
  for (let n = 0; n < 5; n++) expect(tick(n, 0.6)).toBe(false);
  expect(tick(5, 0.6)).toBe(true);
});
