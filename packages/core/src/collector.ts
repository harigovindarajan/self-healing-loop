import type { FailureBundle } from "./failure-bundle.js";

// The seam between failure sources and the rest of the loop. The local adapter reads
// Playwright artifacts; a Currents.dev adapter (later) implements the same interface so the
// real-suite bridge is a drop-in swap.
export interface Collector {
  collect(): Promise<FailureBundle[]>;
}
