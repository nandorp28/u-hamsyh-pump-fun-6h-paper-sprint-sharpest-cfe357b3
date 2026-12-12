// ClipRider entrypoint: wire the deterministic strategy into the replay shim.
// The harness sends hello, then one batch per slot; we answer with orders.
import { runBot } from './vendor/makefun-bot.ts';
import { ClipRider } from './strategy.ts';

// One rider instance carries all per-coin state across the whole replay.
const rider = new ClipRider();

await runBot({
  onBatch(state, batch) {
    return rider.onBatch(state, batch);
  },
});
