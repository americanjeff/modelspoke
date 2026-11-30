import { describe, expect, it } from "vitest";
import {
  CANONICAL_LEVELS,
  canonicalizeThinkingLevelMap,
  collapseThinkingLevelMap,
  DEFAULT_FIELDS,
  extractThinkingLevelMap,
  resolveModel,
} from "../src/index.js";
import type {
  CanonicalModelFields,
  DiscoveryModelInfo,
  OpenAIModelEntry,
  Preset,
} from "../src/index.js";
import { presetCatalog } from "../src/index.js";

const FLAGSHIP_ID = "qwen3.8-27b-6000pro";
const FLAGSHIP_PRESET_SOURCE = "preset:qwen3.8-chat-template";

function discoveryOf(canonical: CanonicalModelFields | undefined): DiscoveryModelInfo {
  return { id: FLAGSHIP_ID, discoveredCanonical: canonical };
}

/** A /v1/models entry carrying the LIVE 7-level raw thinkingLevelMap (incl. nulls). */
const rawMapEntry: OpenAIModelEntry = {
  id: FLAGSHIP_ID,
  object: "model",
  meta: {
    llamaswap: {
      type: "model",
      reasoning: true,
      thinkingLevelMap: {
        off: "low",
        minimal: null,
        low: "low",
        medium: "medium",
        high: null,
        xhigh: "xhigh",
        max: null,
      },
    },
  },
};

describe("per-field precedence (first non-empty wins per field)", () => {
  it("draws different fields from different tiers and reports the exact source map", () => {
    const { resolved, sources } = resolveModel({
      modelId: FLAGSHIP_ID,
      userOverride: { maxTokens: 1234 },
      discovery: discoveryOf({ input: ["text"], contextWindow: 999_999, reasoning: true }),
    });

    expect(resolved.maxTokens).toBe(1234);
    expect(resolved.input).toEqual(["text"]);
    expect(resolved.contextWindow).toBe(999_999);
    expect(resolved.reasoning).toBe(true);
    expect(resolved.thinkingLevelMap).toEqual({
      off: "low",
      low: "low",
      medium: "medium",
      xhigh: "xhigh",
    });
    expect(resolved.compat).toMatchObject({ thinkingFormat: "chat-template" });

    expect(sources).toEqual({
      input: "discovery",
      reasoning: "discovery",
      contextWindow: "discovery",
      maxTokens: "user",
      thinkingLevelMap: FLAGSHIP_PRESET_SOURCE,
      compat: FLAGSHIP_PRESET_SOURCE,
    });
  });

  it("user override beats discovery for the same field (a present false is a definitive answer)", () => {
    const { resolved, sources } = resolveModel({
      modelId: FLAGSHIP_ID,
      userOverride: { reasoning: false },
      discovery: discoveryOf({ reasoning: true, compat: { thinkingFormat: "chat-template" } }),
    });

    expect(resolved.reasoning).toBe(false);
    expect(sources.reasoning).toBe("user");
    expect(sources.compat).toBe("discovery");
    expect(sources.thinkingLevelMap).toBe(FLAGSHIP_PRESET_SOURCE);
  });

  it("discovery beats preset (the llama-swap flagship path)", () => {
    const { resolved, sources } = resolveModel({
      modelId: FLAGSHIP_ID,
      discovery: discoveryOf({
        reasoning: true,
        contextWindow: 262144,
        maxTokens: 32768,
        thinkingLevelMap: { off: "low", low: "low" },
      }),
    });

    expect(resolved.contextWindow).toBe(262144);
    expect(resolved.maxTokens).toBe(32768); // discovery value, not the preset's 65536
    expect(resolved.thinkingLevelMap).toEqual({ off: "low", low: "low" });
    expect(sources.maxTokens).toBe("discovery");
    expect(sources.thinkingLevelMap).toBe("discovery");
    expect(resolved.input).toEqual(["text", "image"]);
    expect(sources.input).toBe(FLAGSHIP_PRESET_SOURCE);
  });

  it("a field no tier supplies at all falls to the default tier", () => {
    const { resolved, sources } = resolveModel({
      modelId: "some-bare-model", // no preset match
      discovery: discoveryOf({ maxTokens: 4096 }),
    });
    expect(resolved.maxTokens).toBe(4096);
    expect(sources.maxTokens).toBe("discovery");
    expect(resolved.input).toEqual(["text"]);
    expect(sources.input).toBe("default");
    expect(resolved.contextWindow).toBeUndefined();
    expect(sources.contextWindow).toBe("default");
  });

  it("treats each whole field as one unit (no cross-tier merging)", () => {
    const { resolved, sources } = resolveModel({
      modelId: FLAGSHIP_ID,
      discovery: discoveryOf({ compat: { thinkingFormat: "chat-template" } }),
    });
    expect(resolved.compat).toEqual({ thinkingFormat: "chat-template" });
    expect(sources.compat).toBe("discovery");
  });

  it("ignores empty/absent tier fields when looking for a winner", () => {
    const { resolved, sources } = resolveModel({
      modelId: FLAGSHIP_ID,
      userOverride: { input: [], thinkingLevelMap: { minimal: null, high: null } },
    });
    expect(resolved.thinkingLevelMap).toEqual({
      off: "low",
      low: "low",
      medium: "medium",
      xhigh: "xhigh",
    });
    expect(sources.thinkingLevelMap).toBe(FLAGSHIP_PRESET_SOURCE);
    expect(resolved.input).toEqual(["text", "image"]);
    expect(sources.input).toBe(FLAGSHIP_PRESET_SOURCE);
  });
});

describe("canonical off handling (discovery→canonical boundary)", () => {
  it("preserves off: 'low' and drops null entries", () => {
    expect(extractThinkingLevelMap(rawMapEntry)).toEqual({
      off: "low",
      low: "low",
      medium: "medium",
      xhigh: "xhigh",
    });
  });

  it("canonicalizeThinkingLevelMap drops nulls, keeps order canonical (off first)", () => {
    expect(
      canonicalizeThinkingLevelMap({
        high: null,
        xhigh: "xhigh",
        off: "low",
        max: null,
        low: "low",
        minimal: null,
        medium: "medium",
      }),
    ).toEqual({ off: "low", low: "low", medium: "medium", xhigh: "xhigh" });
    expect(canonicalizeThinkingLevelMap({ minimal: null, high: null })).toBeUndefined();
    expect(canonicalizeThinkingLevelMap("nope")).toBeUndefined();
    expect(canonicalizeThinkingLevelMap(undefined)).toBeUndefined();
  });

  it("the resolver canonicalizes user-override nulls too", () => {
    const { resolved } = resolveModel({
      modelId: "some-bare-model",
      userOverride: {
        reasoning: true,
        thinkingLevelMap: { off: "low", minimal: null, low: "low", high: null, xhigh: "xhigh" },
      },
    });
    expect(resolved.thinkingLevelMap).toEqual({ off: "low", low: "low", xhigh: "xhigh" });
  });
});

describe("conservative guard (qwen3.8 preset vocabulary)", () => {
  it("the flagship preset offers ONLY off/low/medium/xhigh — never high/max", () => {
    const preset: Preset | undefined = presetCatalog.find(
      (p) => p.id === "qwen3.8-chat-template",
    );
    expect(preset).toBeDefined();
    const map = preset!.thinkingLevelMap;
    expect(map).toBeDefined();
    const levels = Object.keys(map!).sort();
    // Exactly the verified template vocabulary. The template RAISES on
    // anything else, so high/max must never appear — even as nulls.
    expect(levels).toEqual(["low", "medium", "off", "xhigh"]);
    expect(levels).not.toContain("high");
    expect(levels).not.toContain("max");
  });
});

/**
 * The DEFAULT map's OFFERED-SET correspondence (the session effort menu's
 * choices): one harness level per distinct model value — the identity
 * pairing (the harness level that spells the model value) preferred, else
 * the first candidate in canonical order. The `off` row is EXEMPT (the off
 * state's carrier — the session menu's off choice and the wire's off
 * switch) and is the representative for its own value. Applied to the
 * runtime tiers' map (discovery / preset) on the session path and mirrored
 * by the card's default-map helpers; the USER tier's map is the user's own
 * declaration and is taken verbatim.
 */
describe("collapseThinkingLevelMap (the default map's offered-set correspondence)", () => {
  it("collapses the runtime tiers' duplicate-behavior levels (the llama-swap qwen3.8 shape)", () => {
    // The live discovery shape: minimal→off duplicates the off state's
    // behavior, medium→high duplicates high, xhigh→max duplicates max.
    expect(
      collapseThinkingLevelMap({
        off: "off",
        minimal: "off",
        low: "low",
        medium: "high",
        high: "high",
        xhigh: "max",
        max: "max",
      }),
    ).toEqual({ off: "off", low: "low", high: "high", max: "max" });
  });

  it("keeps the identity pairing per distinct model value (the ollama gemma4 family table)", () => {
    // Every effort level maps to "medium": the harness level that spells
    // the model value is the representative; the others are duplicates.
    expect(
      collapseThinkingLevelMap({
        off: "none",
        low: "medium",
        medium: "medium",
        high: "medium",
        xhigh: "medium",
        max: "medium",
      }),
    ).toEqual({ off: "none", medium: "medium" });
  });

  it("keeps the off row verbatim and drops only non-identity duplicates of its value", () => {
    // minimal→off is a non-identity duplicate of the off state's behavior
    // (the off switch owns the "off" spelling) — it drops; the off row stays.
    expect(collapseThinkingLevelMap({ off: "off", minimal: "off" })).toEqual({ off: "off" });
    // A non-vocabulary off value ("none") likewise owns its value: a level
    // mapping to "none" would duplicate the off state and drops.
    expect(collapseThinkingLevelMap({ off: "none", minimal: "none" })).toEqual({ off: "none" });
  });

  it("keeps a value's identity level even when the off row also maps to it (the degenerate on/off preset)", () => {
    // off→"low" + low→"low": the off row is exempt (the off state's carrier)
    // and low is the identity pairing for "low" — both stay; only a
    // NON-identity duplicate of "low" would drop.
    expect(collapseThinkingLevelMap({ off: "low", low: "low" })).toEqual({ off: "low", low: "low" });
    // ...and a third level mapping to "low" drops (a non-identity duplicate).
    expect(collapseThinkingLevelMap({ off: "low", minimal: "low", low: "low" })).toEqual({
      off: "low",
      low: "low",
    });
  });

  it("breaks a non-vocabulary tie by the first canonical candidate (deterministic)", () => {
    // No harness level spells "think": the first candidate in canonical
    // order is the representative.
    expect(collapseThinkingLevelMap({ low: "think", medium: "think" })).toEqual({ low: "think" });
  });

  it("prefers a forward-compat identity key and orders the output canonically", () => {
    expect(collapseThinkingLevelMap({ off: "off", low: "think", think: "think" })).toEqual({
      off: "off",
      think: "think",
    });
    // Canonical order: `CANONICAL_LEVELS` first, then forward-compat keys in
    // insertion order.
    expect(Object.keys(collapseThinkingLevelMap({ low: "low", off: "off", think: "think" }))).toEqual([
      "off",
      "low",
      "think",
    ]);
  });

  it("is a no-op over the duplicate-free shapes (the presets, LM Studio 1:1, the cloud glm table)", () => {
    expect(
      collapseThinkingLevelMap({ off: "low", low: "low", medium: "medium", xhigh: "xhigh" }),
    ).toEqual({ off: "low", low: "low", medium: "medium", xhigh: "xhigh" });
    expect(collapseThinkingLevelMap({ off: "off", low: "low", high: "high" })).toEqual({
      off: "off",
      low: "low",
      high: "high",
    });
    expect(
      collapseThinkingLevelMap({ off: "none", low: "low", medium: "medium", high: "high", max: "max" }),
    ).toEqual({ off: "none", low: "low", medium: "medium", high: "high", max: "max" });
  });

  it("collapses the ollama gpt-oss family table (no off row; xhigh is the representative for 'max')", () => {
    // off: null is dropped by the canonicalizer (the off state is unsupported
    // for harmony), so no off row exists. max→"high" duplicates high's
    // behavior and drops; xhigh→"max" has no identity (the map's "max" key
    // maps to "high", not to "max") and is the first candidate — the
    // representative for the model's strongest value.
    expect(
      collapseThinkingLevelMap({ low: "low", medium: "medium", high: "high", xhigh: "max", max: "high" }),
    ).toEqual({ low: "low", medium: "medium", high: "high", xhigh: "max" });
  });

  it("passes the empty map through unchanged", () => {
    expect(collapseThinkingLevelMap({})).toEqual({});
  });

  it("the resolver collapses the DISCOVERY/PRESET map and takes the USER map verbatim", () => {
    // Discovery wins → collapsed (the session menu's contract).
    const discovery = resolveModel({
      modelId: "qwen3.8-flash-next",
      discovery: discoveryOf({
        reasoning: true,
        thinkingLevelMap: {
          off: "off",
          minimal: "off",
          low: "low",
          medium: "high",
          high: "high",
          xhigh: "max",
          max: "max",
        },
      }),
    });
    expect(discovery.resolved.thinkingLevelMap).toEqual({ off: "off", low: "low", high: "high", max: "max" });
    expect(discovery.sources.thinkingLevelMap).toBe("discovery");

    // The user tier wins → verbatim (the user's own declaration).
    const user = resolveModel({
      modelId: "qwen3.8-flash-next",
      userOverride: {
        thinkingLevelMap: { off: "off", minimal: "off", low: "low", high: "high" },
      },
    });
    expect(user.resolved.thinkingLevelMap).toEqual({
      off: "off",
      minimal: "off",
      low: "low",
      high: "high",
    });
    expect(user.sources.thinkingLevelMap).toBe("user");

    // The nothink pin overrides either shape.
    const nothink = resolveModel({
      modelId: "qwen3.8-flash-next",
      userOverride: { thinkingLevelMap: "none" },
    });
    expect(nothink.resolved.thinkingLevelMap).toEqual({});
    expect(nothink.sources.thinkingLevelMap).toBe("user");
    expect(nothink.nothink).toBe(true);
  });
});

describe("default tier shape", () => {
  it("an unlisted model with no discovery resolves to the default tier", () => {
    const { resolved, sources } = resolveModel({ modelId: "gemma-4-E4B-it" });

    expect(resolved).toEqual({
      input: ["text"],
      reasoning: false,
      compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
    });
    expect(resolved.contextWindow).toBeUndefined();
    expect(resolved.maxTokens).toBeUndefined();
    expect(resolved.thinkingLevelMap).toBeUndefined();

    expect(sources).toEqual({
      input: "default",
      reasoning: "default",
      contextWindow: "default",
      maxTokens: "default",
      thinkingLevelMap: "default",
      compat: "default",
    });
  });

  it("DEFAULT_FIELDS is the tier-4 contract", () => {
    expect(DEFAULT_FIELDS).toEqual({
      reasoning: false,
      input: ["text"],
      compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
    });
  });
});
