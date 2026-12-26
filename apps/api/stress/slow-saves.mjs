/**
 * Makes every load and save wait a few milliseconds, as a real database would.
 * Without this, demo mode finishes each request before it starts the next, so requests never overlap
 * and a mix-up between two people could not show.
 */
import { isMainThread } from "node:worker_threads";

// The threads that read files load this too, and they save nothing.
const persistenceService = isMainThread ? (await import("../src/services/persistence.ts")).persistenceService : {};

for (const [name, work] of Object.entries(persistenceService)) {
  if (typeof work !== "function") continue;
  persistenceService[name] = async function slow(...args) {
    await new Promise((done) => setTimeout(done, Math.random() * 10));
    return work.apply(this, args);
  };
}
