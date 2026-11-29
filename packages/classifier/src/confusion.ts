import { BUCKETS, type Bucket } from "@shl/core";

export interface Prediction {
  trueBucket: Bucket;
  predicted: Bucket;
}

export interface ConfusionResult {
  matrix: Record<Bucket, Record<Bucket, number>>;
  accuracy: number;
  total: number;
  correct: number;
  // precision per predicted bucket (correct predictions / all predictions of that bucket)
  precision: Record<Bucket, number>;
}

export function confusionMatrix(preds: Prediction[]): ConfusionResult {
  const matrix = Object.fromEntries(
    BUCKETS.map((t) => [t, Object.fromEntries(BUCKETS.map((p) => [p, 0]))]),
  ) as Record<Bucket, Record<Bucket, number>>;

  for (const { trueBucket, predicted } of preds) matrix[trueBucket][predicted]++;

  const correct = preds.filter((p) => p.trueBucket === p.predicted).length;
  const precision = Object.fromEntries(
    BUCKETS.map((p) => {
      const predictedTotal = BUCKETS.reduce((acc, t) => acc + matrix[t][p], 0);
      return [p, predictedTotal === 0 ? NaN : matrix[p][p] / predictedTotal];
    }),
  ) as Record<Bucket, number>;

  return {
    matrix,
    total: preds.length,
    correct,
    accuracy: preds.length === 0 ? NaN : correct / preds.length,
    precision,
  };
}

export function formatConfusion(result: ConfusionResult): string {
  const short = (b: Bucket) => b.slice(0, 9).padStart(9);
  const lines: string[] = [];
  lines.push("confusion matrix (rows = true, cols = predicted):");
  lines.push("true\\pred " + BUCKETS.map(short).join(" "));
  for (const t of BUCKETS) {
    lines.push(short(t) + " " + BUCKETS.map((p) => String(result.matrix[t][p]).padStart(9)).join(" "));
  }
  lines.push("");
  lines.push(
    "precision: " +
      BUCKETS.map((b) => `${b}=${Number.isNaN(result.precision[b]) ? "—" : result.precision[b].toFixed(2)}`).join("  "),
  );
  const acc = Number.isNaN(result.accuracy) ? "—" : `${(result.accuracy * 100).toFixed(0)}%`;
  lines.push(`accuracy: ${result.correct}/${result.total} = ${acc}`);
  return lines.join("\n");
}

/** The GATE-1 bar: locator-drift precision ≥ 0.90 and no predicted bucket's precision below 0.70. */
export const GATE1 = { locatorDriftPrecision: 0.9, minBucketPrecision: 0.7 } as const;

/** Every way `result` misses the GATE-1 bar; empty means it passes. A never-predicted bucket (NaN) is skipped, except locator-drift, which must be predicted. */
export function gate1Failures(result: ConfusionResult): string[] {
  const failures: string[] = [];
  const ld = result.precision["locator-drift"];
  if (Number.isNaN(ld) || ld < GATE1.locatorDriftPrecision)
    failures.push(`locator-drift precision ${fmtPrecision(ld)} < ${GATE1.locatorDriftPrecision.toFixed(2)}`);
  for (const b of BUCKETS) {
    const p = result.precision[b];
    if (!Number.isNaN(p) && p < GATE1.minBucketPrecision)
      failures.push(`bucket ${b} precision ${fmtPrecision(p)} < ${GATE1.minBucketPrecision.toFixed(2)}`);
  }
  return failures;
}

const fmtPrecision = (p: number) => (Number.isNaN(p) ? "—" : p.toFixed(2));
