import { test } from "node:test";
import assert from "node:assert/strict";
import {
  resolveLlmConfig,
  createClassifierAgent,
  createHealProvider,
  DEFAULT_CLASSIFIER_MODEL,
  DEFAULT_HEALER_MODEL,
} from "../src/index.js";

test("defaults: local Qwen classifier, opencode Opus healer, conventional POM dirs", () => {
  const cfg = resolveLlmConfig({});
  assert.equal(cfg.classifier.model, DEFAULT_CLASSIFIER_MODEL);
  assert.equal(cfg.classifier.model, "qwen3.6-35b-a3b");
  assert.equal(cfg.healer.model, DEFAULT_HEALER_MODEL);
  assert.equal(cfg.healer.model, "anthropic/claude-opus-4-8");
  assert.equal(cfg.classifier.suiteRoot, undefined);
  assert.deepEqual(cfg.classifier.pomDirs, ["poms/", "src/pages/", "src/components/"]);
});

test("env overrides models; an empty value falls back to the default", () => {
  const cfg = resolveLlmConfig({
    SHL_CLASSIFIER_MODEL: "qwen3.8-27b",
    SHL_HEALER_MODEL: "fireworks-ai/accounts/fireworks/models/kimi-k2p6",
  });
  assert.equal(cfg.classifier.model, "qwen3.8-27b");
  assert.equal(cfg.healer.model, "fireworks-ai/accounts/fireworks/models/kimi-k2p6");
  assert.equal(resolveLlmConfig({ SHL_CLASSIFIER_MODEL: "" }).classifier.model, DEFAULT_CLASSIFIER_MODEL);
});

test("suite root: SHL_SUITE_DIR wins, SHL_E2E_DIR is the fallback; SHL_POM_DIRS is trimmed", () => {
  assert.equal(resolveLlmConfig({ SHL_E2E_DIR: "/e2e" }).classifier.suiteRoot, "/e2e");
  assert.equal(
    resolveLlmConfig({ SHL_SUITE_DIR: "/suite", SHL_E2E_DIR: "/e2e" }).classifier.suiteRoot,
    "/suite",
  );
  assert.deepEqual(resolveLlmConfig({ SHL_POM_DIRS: " a/ , b/ ,," }).classifier.pomDirs, ["a/", "b/"]);
  assert.deepEqual(resolveLlmConfig({ SHL_POM_DIRS: " , " }).classifier.pomDirs, [
    "poms/",
    "src/pages/",
    "src/components/",
  ]);
});

test("the classifier factory builds the local backend offline (no server needed to construct)", () => {
  const agent = createClassifierAgent(resolveLlmConfig({}));
  assert.equal(typeof agent.classify, "function");
  assert.equal(agent.available(), true);
  agent.close();
});

test("the healer factory builds the opencode backend without touching the SDK (lazy import)", () => {
  const provider = createHealProvider(resolveLlmConfig({}));
  assert.equal(typeof provider.complete, "function");
  assert.equal(provider.available(), true); // boots lazily on complete()
});

test("the opencode healer rejects a model without a provider prefix", () => {
  assert.throws(
    () => createHealProvider(resolveLlmConfig({ SHL_HEALER_MODEL: "claude-opus" })),
    /<providerID>\/<modelID>/,
  );
});
