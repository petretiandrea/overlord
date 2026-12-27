/**
 * Median time of an idle scheduler tick as closed Works pile up: `npm run bench:tick`. Fails when the largest
 * history makes the tick more than three times slower than the smallest (and slower than a 5 ms noise floor).
 */
import { fixture } from "../fixtures/engine.js";
import { seedClosedWorks } from "../fixtures/history.js";

const SIZES = [100, 1000, 5000];
const TICKS = 51;

async function medianTick(closed: number): Promise<number> {
  const f = await fixture();
  try {
    const work = await f.service.create({
      prompt: "Template",
      agentId: "developer",
      workspaceId: "empty",
      environmentId: "docker",
      idempotencyKey: "bench",
    });
    // One open Work, idle once its turn is over: what every tick still has to look at.
    await f.scheduler.tick();
    await f.scheduler.drain();
    seedClosedWorks(f.repository, f.repository.works.getWork(work.id)!, closed);
    const times: number[] = [];
    for (let index = 0; index < TICKS; index++) {
      const start = performance.now();
      await f.scheduler.tick();
      times.push(performance.now() - start);
    }
    return times.sort((a, b) => a - b)[Math.floor(TICKS / 2)];
  } finally {
    await f.close();
  }
}

const results: number[] = [];
for (const size of SIZES) {
  results.push(await medianTick(size));
  console.log(`${size} closed Works: median tick ${results.at(-1)!.toFixed(2)} ms`);
}
if (results.at(-1)! > Math.max(5, results[0] * 3)) {
  console.error("Tick time grows with the number of closed Works");
  process.exit(1);
}
