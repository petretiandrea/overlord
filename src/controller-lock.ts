/**
 * One controller per data directory (ADR 0029). A Pod deleted or evicted is replaced while it is still finishing
 * its Works: the new one waits here until the old one has exited.
 */
import { join } from "node:path";
import Database from "better-sqlite3";

/**
 * Holds an exclusive lock on `controller.lock` until released or until the process dies, however it dies, so it
 * never goes stale.
 */
export async function acquireControllerLock(dataDir: string, retryMs = 1000) {
  const database = new Database(join(dataDir, "controller.lock"), { timeout: 0 });
  for (let waited = false; ; waited = true) {
    try {
      database.exec("BEGIN EXCLUSIVE");
      return {
        release: (): void => {
          database.close();
        },
      };
    } catch (error) {
      if (!(error as { code?: string }).code?.startsWith("SQLITE_BUSY")) throw error;
      if (!waited) console.log("Waiting for the previous controller to exit");
      await new Promise((done) => setTimeout(done, retryMs));
    }
  }
}
