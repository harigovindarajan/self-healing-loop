import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { Collector, FailureBundle } from "@shl/core";

// Reads the FailureBundles emitted by the reporter from local Playwright artifacts. A
// Currents.dev adapter would implement the same Collector interface for the real-suite bridge.
export class LocalCollector implements Collector {
  constructor(private dir = process.env.SHL_BUNDLE_DIR ?? "test-results/bundles") {}

  async collect(): Promise<FailureBundle[]> {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => JSON.parse(readFileSync(join(this.dir, f), "utf8")) as FailureBundle);
  }
}
