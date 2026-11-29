// The five failure-classifier buckets (design doc §05) and their routed action:
//   locator-drift   -> heal        timing-flake -> quarantine
//   real-regression -> block PR     environment  -> ticket        data -> ticket
export const BUCKETS = [
  "locator-drift",
  "timing-flake",
  "real-regression",
  "environment",
  "data",
] as const;

export type Bucket = (typeof BUCKETS)[number];
