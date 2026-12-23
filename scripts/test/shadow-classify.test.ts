import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createServer, type IncomingMessage } from "node:http";
import { promisify } from "node:util";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findFailure, findFailures, toBundle } from "../real-suite.js";
import { shadowStats, summarize, summaryLine, type ShadowRow } from "../shadow-classify.js";

const SAMPLE = join(import.meta.dirname, "fixtures", "results.sample.json");
const report = () => JSON.parse(readFileSync(SAMPLE, "utf8"));

test("findFailures: every failed test in report order, across nested suites; passed + skipped ignored", () => {
  const found = findFailures(report());
  assert.deepEqual(
    found.map((f) => `${f.specFile} > ${f.title} [${f.projectName}]`),
    [
      "typing.spec.ts > restarts the test [chromium]",
      "typing.spec.ts > shows wpm after a test [chromium]",
      "typing.spec.ts > wpm is computed from the typed words [chromium]", // spec file inherited from the parent suite
      "settings.spec.ts > loads saved settings [chromium]",
    ],
  );
});

test("findFailures: first failing attempt, retries used, and whether a retry passed", () => {
  const [drift, flaky] = findFailures(report());
  assert.equal(drift!.status, "timedOut");
  assert.equal(drift!.retries, 1);
  assert.equal(drift!.rerunPassed, false);
  assert.equal(drift!.trace, "test-results/typing-restarts/trace.zip");
  assert.doesNotMatch(drift!.message, /\u001b/); // ANSI colour codes stripped

  assert.equal(flaky!.retries, 1);
  assert.equal(flaky!.rerunPassed, true);
});

test("findFailure is the first of findFailures (the single-failure drivers are unchanged)", () => {
  assert.deepEqual(findFailure(report()), findFailures(report())[0]);
  assert.equal(findFailure({ suites: [] }), null);
});

test("toBundle carries retries + rerunPassed, so the heuristics see the flake signal", () => {
  const flaky = toBundle(findFailures(report())[1]!);
  assert.equal(flaky.retries, 1);
  assert.equal(flaky.rerunPassed, true);
  const drift = toBundle(findFailures(report())[0]!);
  assert.equal(drift.failedLocator, "#restartButton");
});

test("summarize: verdict counts, model latency/errors, and heuristic-vs-model disagreements", () => {
  const row = (bucket: ShadowRow["verdict"]["bucket"], model: ShadowRow["model"], heur = bucket): ShadowRow => ({
    failureId: "x",
    testId: "t",
    projectName: null,
    status: "failed",
    retries: 0,
    rerunPassed: false,
    failedLocator: null,
    error: "",
    heuristic: { bucket: heur, confidence: 0.7, rule: "r" },
    verdict: { bucket, confidence: 0.8, source: model?.bucket ? "agent" : "heuristic", route: null },
    model,
    humanLabel: null,
  });
  const out = summarize([
    row("locator-drift", { bucket: "locator-drift", confidence: 0.9, ms: 1200 }),
    row("data", { bucket: "data", confidence: 0.8, ms: 3000 }, "environment"),
    row("timing-flake", { ms: 120000, error: "timed out" }),
    row("real-regression", null),
  ]);
  assert.match(out, /failures classified: 4/);
  assert.match(out, /model calls: 3 · errors 1 \(33%/);
  assert.match(out, /agree on 1\/2 \(50%\)/);
  assert.match(out, /1 {2}environment → data/);
});

test("shadowStats + summaryLine: every bucket counted, one greppable line, empty buckets left out", () => {
  const row = (bucket: ShadowRow["verdict"]["bucket"], extra: Partial<ShadowRow> = {}): ShadowRow => ({
    failureId: "x",
    testId: "t",
    projectName: null,
    status: "failed",
    retries: 0,
    rerunPassed: false,
    failedLocator: null,
    error: "",
    heuristic: { bucket, confidence: 0.9, rule: "r" },
    verdict: { bucket, confidence: 0.9, source: "heuristic", route: null },
    model: null,
    humanLabel: null,
    ...extra,
  });
  const stats = shadowStats([
    row("locator-drift"),
    row("locator-drift", { model: { bucket: "locator-drift", ms: 900 }, verdict: { bucket: "locator-drift", confidence: 0.7, source: "agent", route: "human" } }),
    row("timing-flake", { rerunPassed: true, model: { ms: 100, error: "boom" } }),
  ]);
  assert.deepEqual(stats, {
    failures: 3,
    verdicts: { "locator-drift": 2, "timing-flake": 1, "real-regression": 0, environment: 0, data: 0 },
    source: { heuristic: 2, model: 1 },
    humanReview: 1,
    modelCalls: 2,
    modelErrors: 1,
    passedOnRetry: 1,
  });
  assert.equal(summaryLine(stats), "SHADOW 3 failures | locator-drift 2 | timing-flake 1 | human 1 | model errors 1/2");
  assert.equal(summaryLine(shadowStats([])), "SHADOW 0 failures | human 0 | model errors 0/0");
});

test("end to end, heuristic only: classifies every failure into JSONL, no model or server needed", () => {
  const dir = mkdtempSync(join(tmpdir(), "shl-shadow-"));
  try {
    const out = join(dir, "run.jsonl");
    const stdout = execFileSync(
      process.execPath,
      ["--import", "tsx", join(import.meta.dirname, "..", "shadow-classify.ts"), SAMPLE, "--heuristic-only", "--out", out, "--summary-json", join(dir, "summary.json")],
      { encoding: "utf8", env: { ...process.env, PLAYWRIGHT_AGENTS_DISABLE: "" } },
    );
    const rows = readFileSync(out, "utf8").trim().split("\n").map((l) => JSON.parse(l) as ShadowRow);
    assert.equal(rows.length, 4);
    assert.ok(rows.every((r) => r.model === null && r.verdict.source === "heuristic" && r.humanLabel === null));
    assert.equal(rows[0]!.verdict.bucket, "locator-drift");
    assert.equal(rows[1]!.verdict.bucket, "timing-flake"); // passed on retry
    assert.match(stdout, /SHADOW SUMMARY/);
    assert.match(stdout.trimEnd().split("\n").at(-1)!, /^SHADOW 4 failures \| locator-drift 1 \| timing-flake 1 \| .*\| model errors 0\/0$/);
    const summary = JSON.parse(readFileSync(join(dir, "summary.json"), "utf8"));
    assert.equal(summary.failures, 4);
    assert.equal(summary.complete, true);
    assert.equal(summary.out, out);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the kill switch stops the run before anything is classified", () => {
  const dir = mkdtempSync(join(tmpdir(), "shl-shadow-"));
  try {
    assert.throws(
      () =>
        execFileSync(
          process.execPath,
          ["--import", "tsx", join(import.meta.dirname, "..", "shadow-classify.ts"), SAMPLE, "--heuristic-only", "--out", join(dir, "x.jsonl")],
          { encoding: "utf8", stdio: "pipe", env: { ...process.env, PLAYWRIGHT_AGENTS_DISABLE: "1" } },
        ),
      (e: { status?: number; stderr?: string }) => e.status === 2 && /kill switch/.test(e.stderr ?? ""),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A stand-in for LM Studio: lists one model and answers chat completions, recording each request. */
async function fakeLocalServer(): Promise<{ baseURL: string; requests: any[]; close: () => Promise<void> }> {
  const requests: any[] = [];
  const body = (req: IncomingMessage) =>
    new Promise<string>((ok) => {
      let b = "";
      req.on("data", (c) => (b += c));
      req.on("end", () => ok(b));
    });
  const server = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.method === "GET" && req.url === "/v1/models") {
      res.end(JSON.stringify({ data: [{ id: "fake-qwen" }] }));
      return;
    }
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      const params = JSON.parse(await body(req));
      requests.push(params);
      const user: string = params.messages[1].content;
      const bucket = user.includes("ERR_CONNECTION_REFUSED") ? "environment" : "locator-drift";
      const content = `<think>looking at {the error}</think>${JSON.stringify({ bucket, confidence: 0.9, evidence: { rule: "fake", hits: [] } })}`;
      res.end(JSON.stringify({ id: `cmpl-${requests.length}`, object: "chat.completion", created: 0, model: params.model, choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content } }] }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const { port } = server.address() as { port: number };
  return { baseURL: `http://127.0.0.1:${port}/v1`, requests, close: () => new Promise((ok) => server.close(() => ok())) };
}

test("end to end with a model: preflight, json_schema request, --force-model on every failure", async () => {
  const fake = await fakeLocalServer();
  const dir = mkdtempSync(join(tmpdir(), "shl-shadow-"));
  try {
    const out = join(dir, "run.jsonl");
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ["--import", "tsx", join(import.meta.dirname, "..", "shadow-classify.ts"), SAMPLE, "--force-model", "--out", out],
      {
        encoding: "utf8",
        env: { ...process.env, PLAYWRIGHT_AGENTS_DISABLE: "", SHL_LOCAL_BASE_URL: fake.baseURL, SHL_CLASSIFIER_MODEL: "fake-qwen" },
      },
    );
    const rows = readFileSync(out, "utf8").trim().split("\n").map((l) => JSON.parse(l) as ShadowRow);

    assert.equal(fake.requests.length, 4); // one call per failure, including the heuristic-settled flake
    assert.ok(fake.requests.every((r) => r.model === "fake-qwen" && r.response_format?.type === "json_schema"));
    assert.ok(rows.every((r) => r.model?.bucket !== undefined && r.model.error === undefined));

    // Production semantics: the flake clears the 0.85 floor, so the heuristic verdict stands …
    assert.equal(rows[1]!.verdict.source, "heuristic");
    assert.equal(rows[1]!.verdict.bucket, "timing-flake");
    // … while the low-confidence connection failure is decided by the model.
    assert.equal(rows[3]!.verdict.source, "agent");
    assert.equal(rows[3]!.verdict.bucket, "environment");
    assert.match(stdout, /model calls: 4 · errors 0/);
  } finally {
    await fake.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a model the server doesn't list stops the run before classifying anything", async () => {
  const fake = await fakeLocalServer();
  try {
    await assert.rejects(
      promisify(execFile)(
        process.execPath,
        ["--import", "tsx", join(import.meta.dirname, "..", "shadow-classify.ts"), SAMPLE, "--out", join(tmpdir(), "shl-unused.jsonl")],
        { encoding: "utf8", env: { ...process.env, PLAYWRIGHT_AGENTS_DISABLE: "", SHL_LOCAL_BASE_URL: fake.baseURL, SHL_CLASSIFIER_MODEL: "qwen-typo" } },
      ),
      (e: { stderr?: string }) => /qwen-typo is not listed/.test(e.stderr ?? ""),
    );
    assert.equal(fake.requests.length, 0);
  } finally {
    await fake.close();
  }
});
