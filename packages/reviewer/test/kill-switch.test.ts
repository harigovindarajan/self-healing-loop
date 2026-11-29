import { test } from "node:test";
import assert from "node:assert/strict";
import { killSwitch } from "../src/guardrails/kill-switch.js";
import type {
  GuardrailContext,
  KillSwitch,
} from "../src/guardrails/types.js";

/**
 * Build a GuardrailContext whose ONLY meaningful field for guardrail 8 is `killSignal`. Everything
 * else is injected as a benign placeholder so the test stays offline (no DB, no network) and the
 * guardrail is proven to consult nothing but the kill signals. `kill` lets each test script the env
 * and DB flags independently.
 */
function ctx(kill: KillSwitch): GuardrailContext {
  const fail = () => {
    throw new Error("kill-switch read a field other than killSignal");
  };
  return {
    // These are guarded so the test ALSO proves the guardrail is cheap: if it reached for the diff,
    // prior heals, or a rerun, the fakes would throw and fail the test.
    diff: { text: "", changedFiles: [], addedLines: [], removedLines: [] },
    target: {
      testId: "settings.spec.ts > theme",
      specFile: "settings.spec.ts",
      originalLocator: "#a",
      newLocator: "#b",
      action: "click",
    },
    classification: {
      bucket: "locator-drift",
      confidence: 0.9,
      evidence: { rule: "n/a", hits: [] },
    },
    provenance: {
      model: "heuristic",
      promptHash: "",
      traceId: "t-1",
      confidence: 0.9,
      diff: "",
      priorHeals: [],
      reviewer: "test",
    },
    loop: { forTest: fail as never },
    rerunSpec: fail as never,
    killSignal: kill,
  };
}

const clearDbFlag = () => Promise.resolve(false);

test("metadata: stable id and one-line description", () => {
  assert.equal(killSwitch.id, "kill-switch");
  assert.equal(typeof killSwitch.description, "string");
  assert.ok(killSwitch.description.length > 0);
});

// RED — env var set: must abort.
test("RED: aborts when PLAYWRIGHT_AGENTS_DISABLE is set (env signal)", async () => {
  const kill: KillSwitch = { envDisabled: () => true, dbFlag: clearDbFlag };
  const res = await killSwitch.check(ctx(kill));

  assert.equal(res.ok, false);
  assert.equal(res.action, "abort");
  assert.match(res.reason ?? "", /env|PLAYWRIGHT_AGENTS_DISABLE/i);
});

// RED — env clear but the injected DB flag getter reports disabled: must abort.
test("RED: aborts when the DB kill flag reports disabled (db signal)", async () => {
  const kill: KillSwitch = {
    envDisabled: () => false,
    dbFlag: () => Promise.resolve(true),
  };
  const res = await killSwitch.check(ctx(kill));

  assert.equal(res.ok, false);
  assert.equal(res.action, "abort");
  assert.match(res.reason ?? "", /db|flag/i);
});

// Env signal short-circuits BEFORE the DB getter is awaited (it stays cheap).
test("env signal short-circuits without consulting the DB flag getter", async () => {
  let dbConsulted = false;
  const kill: KillSwitch = {
    envDisabled: () => true,
    dbFlag: () => {
      dbConsulted = true;
      return Promise.resolve(false);
    },
  };
  const res = await killSwitch.check(ctx(kill));

  assert.equal(res.action, "abort");
  assert.equal(dbConsulted, false, "DB getter must not run once the env flag has tripped");
});

// GREEN — both signals clear: benign context passes, no action.
test("GREEN: passes when both env and DB kill signals are clear", async () => {
  const kill: KillSwitch = { envDisabled: () => false, dbFlag: clearDbFlag };
  const res = await killSwitch.check(ctx(kill));

  assert.equal(res.ok, true);
  assert.equal(res.action, undefined);
});
