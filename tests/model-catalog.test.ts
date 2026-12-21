import assert from "node:assert/strict";
import test from "node:test";
import {
  CLAUDE_CODE_MODELS,
  modelFromDiscovery,
  nativeModel,
  supportsNativeToolChanges,
} from "../src/model-catalog.ts";

test("fallback catalog matches Claude Code's selectable model families", () => {
  assert.deepEqual(
    CLAUDE_CODE_MODELS.map((model) => model.id),
    [
      "default",
      "claude-opus-5-6",
      "claude-fable-5-2",
      "claude-sonnet-5-6",
      "claude-haiku-5-5",
      "claude-haiku-4-5-20251001",
    ],
  );
  assert.equal(nativeModel("default"), "default");
  // Moving aliases such as `opus` would run a newer model than the one picked.
  for (const id of ["claude-opus-5-6", "claude-opus-5-5", "claude-sonnet-5", "claude-haiku-4-5-20251001"]) {
    assert.equal(nativeModel(id), id);
  }
  assert.equal(supportsNativeToolChanges("default"), true);
  assert.equal(supportsNativeToolChanges("claude-opus-5-5"), true);
  assert.equal(supportsNativeToolChanges("claude-fable-5-1"), true);
  assert.equal(supportsNativeToolChanges("claude-sonnet-5"), false);
});

test("maps discovered aliases to stable canonical Pi model ids", () => {
  const opus = modelFromDiscovery({
    value: "opus[1m]",
    resolvedModel: "claude-opus-5-5[1m]",
    displayName: "Opus (1M context)",
    description: "Opus 5.5 with 1M context",
    supportsEffort: true,
    supportedEffortLevels: ["low", "high", "max"],
    supportsAdaptiveThinking: true,
  });
  assert.equal(opus.id, "claude-opus-5-5");
  assert.equal(opus.name, "Claude Opus 5.5");
  assert.equal(opus.contextWindow, 1_000_000);
  assert.deepEqual(opus.cost, { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 });
  assert.deepEqual(opus.thinkingLevelMap, {
    off: null,
    minimal: null,
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: "xhigh",
    max: "max",
  });

  const future = modelFromDiscovery({
    value: "future",
    resolvedModel: "claude-future-1",
    displayName: "Future",
    description: "A newly available model",
  });
  assert.equal(future.id, "claude-future-1");
  assert.equal(future.cost.input, 0);
  assert.equal(future.contextWindow, 400_000);
});

test("a version newer than Pi's catalog inherits from the one before it", () => {
  for (const [id, name] of [
    ["claude-opus-5-6", "Claude Opus 5.6"],
    ["claude-opus-5-17", "Claude Opus 5.17"],
    ["claude-opus-97", "Claude Opus 97"],
    ["claude-sonnet-97-1", "Claude Sonnet 97.1"],
  ] as const) {
    // Claude Code's description does not mention the 1M window.
    const model = modelFromDiscovery({
      value: id,
      resolvedModel: id,
      displayName: name,
      description: "For complex work and everyday tasks",
      supportsAdaptiveThinking: true,
    });
    assert.equal(model.id, id);
    assert.equal(model.name, name);
    assert.equal(model.contextWindow, 1_000_000);
    assert.equal(model.maxTokens, 128_000);
    assert.equal(nativeModel(id), id);
    assert.equal(supportsNativeToolChanges(id), true);
  }
  // Older than anything in Pi's catalog: nothing to inherit from.
  const old = modelFromDiscovery({ value: "claude-opus-1", displayName: "Opus 1", description: "" });
  assert.equal(old.contextWindow, 400_000);
});

test("declares the 1-hour cache lifetime Claude Code requests use on both retention tiers", () => {
  const discovered = [
    { value: "opus[1m]", resolvedModel: "claude-opus-5-5[1m]", displayName: "Opus", description: "Opus 5.5 with 1M context" },
    { value: "future", resolvedModel: "claude-future-1", displayName: "Future", description: "A newly available model" },
  ];
  for (const model of [...CLAUDE_CODE_MODELS, ...discovered.map(modelFromDiscovery)]) {
    assert.deepEqual(model.promptCache, { short: 3600, long: 3600 }, model.id);
  }
});
