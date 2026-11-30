/**
 * Tier→canonical normalization. Every value that enters the canonical form
 * (user override, discovery, preset) passes through these so all tiers speak
 * the same canonical spelling:
 *
 * - `thinkingLevelMap` is canonicalized: `null` entries (pi-ai's "declared
 *   unsupported" spelling) are DROPPED — the canonical form simply omits
 *   unsupported levels. The `off` entry (spelled `off: "low"` — non-null so it
 *   stays selectable; its value is moot under `omitWhenOff`) is preserved.
 * - `input` is filtered to real modalities and ordered text-first.
 * - capacities are positive integers; booleans pass through (`reasoning: false`
 *   is a meaningful value — an explicit "this model does not reason").
 * - `compat` is passed through verbatim (pi-ai's `OpenAICompletionsCompat`).
 *
 * Lenient: invalid values are dropped, not errors (config validation with
 * helpful errors is deferred).
 */

import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type {
  CanonicalModelFields,
  Compat,
  ModelModality,
  ThinkingLevelMap,
} from "../types.js";

/**
 * The STORED spelling of the explicit "no thinking levels" (nothink) state —
 * `thinkingLevelMap: "none"` in a per-model override entry. A STRING on
 * purpose: the settings mirror's schema-resolved view materializes an ABSENT
 * map to `{}`, so an empty-object store spelling could never be told apart
 * from "unset" at the client read boundary; the string survives resolution
 * unchanged and is never a phantom. See {@link canonicalizeThinkingLevelMap}
 * and the resolver's tier-1 expansion (the declaration expands to
 * `reasoning: false` — "no reasoning dimension").
 */
export const NO_THINKING_LEVELS = "none";

/** pi levels the canonical form may carry; `off` first, then the effort levels. */
export const CANONICAL_LEVELS: readonly ModelThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

const MODALITY_ORDER: readonly ModelModality[] = ["text", "image"];

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

/**
 * Canonicalize a pi-ai raw `thinkingLevelMap`: drop `null` entries (null =
 * "declared unsupported"; the canonical spelling omits the level instead of
 * spelling it null), keep non-null string values verbatim, order keys
 * canonically (`off` first). Returns `undefined` when nothing selectable
 * remains.
 *
 * EXPLICIT NONE (the nothink state): the stored sentinel `"none"` (the
 * {@link NO_THINKING_LEVELS} string — the schema's non-object alternative)
 * maps to a PRESENT-EMPTY map: the canonical marker for "no selectable
 * levels" (a meaningful tier value, consumed by the resolver's tier-1
 * expansion). The empty OBJECT form is NOT the marker — it is the
 * schema-resolved phantom and keeps canonicalizing to
 * `undefined` (= unset, falls through the chain). Any other string is
 * invalid and dropped.
 */
export function canonicalizeThinkingLevelMap(raw: unknown): ThinkingLevelMap | undefined {
  if (raw === NO_THINKING_LEVELS) return {};
  if (!isPlainObject(raw)) return undefined;
  const acc: Record<string, string> = {};
  for (const level of CANONICAL_LEVELS) {
    const value = raw[level];
    if (typeof value === "string" && value.length > 0) {
      acc[level] = value;
    }
    // `null` (unsupported) and absent levels are dropped; invalid values too.
  }
  // Tolerate non-standard level keys (forward-compat) after the canonical ones.
  for (const [level, value] of Object.entries(raw)) {
    if (acc[level] === undefined && value !== null && typeof value === "string" && value.length > 0) {
      acc[level] = value;
    }
  }
  return Object.keys(acc).length > 0 ? (acc as ThinkingLevelMap) : undefined;
}

/**
 * The DEFAULT effort map's OFFERED-SET correspondence (the session effort
 * menu's choices): one harness level per distinct model value — the harness
 * level that SPELLS the model value (the identity pairing, `K === V`)
 * preferred, else the first candidate in canonical order (`CANONICAL_LEVELS`
 * order; forward-compat keys after, in their insertion order). The `off` row
 * is EXEMPT: it is the off state's carrier (the session menu's off choice
 * and the wire's off switch — pi-ai offers `off` whenever its map entry is
 * non-null), so dropping it would remove the off choice entirely; it is also
 * the representative for its own value, so a non-off level mapping to the
 * off switch's spelling (a duplicate of the off state's behavior) drops
 * unless it is itself the identity pairing.
 *
 * The runtime tiers' map (discovery / preset) is presented this way — the
 * session menu then offers no duplicate-behavior choices ("a bunch of
 * different but actually same choices") — while the user tier's map is the
 * user's own declaration and is taken verbatim. The override editor still
 * offers the full canonical vocabulary, so the user may fill the dropped
 * keys back in; the collapse shapes only the default map and the editor's
 * initial seed.
 *
 * Keys are emitted in the canonicalizer's own ordering discipline
 * (`CANONICAL_LEVELS` first, then forward-compat keys in insertion order),
 * so the rows a map folds to keep their canonical order. Never throws.
 */
export function collapseThinkingLevelMap(map: ThinkingLevelMap): ThinkingLevelMap {
  const offValue = typeof map.off === "string" && map.off.length > 0 ? map.off : undefined;
  // The representative per distinct model value. The off row is skipped
  // here (kept separately below) and owns its own value outright.
  const kept = new Map<string, string>();
  for (const [key, value] of Object.entries(map)) {
    if (key === "off") continue;
    if (typeof value !== "string" || value.length === 0) continue; // not offered
    if (key === value) {
      kept.set(value, key); // the identity pairing wins outright
      continue;
    }
    if (value === offValue) continue; // the off row is the representative for its own value
    if (!kept.has(value)) kept.set(value, key); // the first canonical candidate
  }
  // Assemble in the canonicalizer's own order: `off` first, then the kept
  // canonical representatives in `CANONICAL_LEVELS` order, then the kept
  // forward-compat representatives in their insertion order.
  const reps = new Set(kept.values());
  const ordered: string[] = [];
  for (const level of CANONICAL_LEVELS) {
    if (reps.has(level)) ordered.push(level);
  }
  for (const key of Object.keys(map)) {
    if (reps.has(key) && !ordered.includes(key)) ordered.push(key);
  }
  const out: Record<string, string> = {};
  if (offValue !== undefined) out.off = offValue;
  const raw = map as Record<string, string | null>;
  for (const key of ordered) {
    const value = raw[key];
    if (typeof value === "string") out[key] = value;
  }
  return out as ThinkingLevelMap;
}

/**
 * Canonicalize a partial canonical-fields object from any tier. Returns
 * `undefined` when no canonical field survives validation.
 */
export function canonicalizeFields(raw: unknown): CanonicalModelFields | undefined {
  if (!isPlainObject(raw)) return undefined;
  const out: CanonicalModelFields = {};

  if (Array.isArray(raw.input)) {
    const present = new Set<ModelModality>(
      raw.input.filter((m): m is ModelModality => m === "text" || m === "image"),
    );
    const ordered = MODALITY_ORDER.filter((m) => present.has(m));
    if (ordered.length > 0) out.input = ordered;
  }
  if (typeof raw.reasoning === "boolean") out.reasoning = raw.reasoning;
  if (isPositiveInt(raw.contextWindow)) out.contextWindow = raw.contextWindow;
  if (isPositiveInt(raw.maxTokens)) out.maxTokens = raw.maxTokens;

  const tlm = canonicalizeThinkingLevelMap(raw.thinkingLevelMap);
  // `!== undefined` (NOT truthy): a PRESENT-EMPTY map is the explicit-none
  // (nothink) marker and must survive canonicalization; only `undefined`
  // (absent / phantom-only / invalid) is dropped.
  if (tlm !== undefined) out.thinkingLevelMap = tlm;

  if (isPlainObject(raw.compat) && Object.keys(raw.compat).length > 0) {
    out.compat = raw.compat as unknown as Compat;
  }

  return Object.keys(out).length > 0 ? out : undefined;
}
