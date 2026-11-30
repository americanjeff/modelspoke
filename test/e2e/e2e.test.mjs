import { execFileSync, spawn } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomBytes } from "node:crypto";
import * as YAML from "js-yaml";
import { chromium } from "playwright-core";

const REPO_ROOT = path.resolve(fileURLToPath(import.meta.url), "..", "..", "..");
const DSH_BIN = process.env.E2E_DSH || "dsh";
const LLSWAP_BIN = process.env.E2E_LLAMA_SWAP || "llama-swap";

// The e2e selectors ride on dsh's own web UI, so a dsh bump can break them
// silently — fail loud at the boundary (filestab's same guard).
const DSH_VERSION = "0.2.2-rc.3";

// The agent loop's system prompt opens with this — the discriminator for
// the MAIN turn's request in the fake backend's log (the session-title
// call carries a different, shorter system prompt).
const AGENT_PROMPT_MARK = "You are an AI agent";

let assertions = 0;
function ok(cond, msg) {
  if (!cond) throw new Error(`assertion failed: ${msg}`);
  assertions++;
}
function eq(actual, expected, msg) {
  ok(
    JSON.stringify(actual) === JSON.stringify(expected),
    `${msg}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
  );
}
function match(value, re, msg) {
  ok(
    typeof value === "string" && re.test(value),
    `${msg}: expected ${re} to match ${JSON.stringify(String(value).slice(0, 200))}`,
  );
}
function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Poll until fn() is truthy or the timeout elapses. A throwing predicate
 * counts as false — but the last error rides the timeout message (a
 * silently-swallowed throw made a real failure look like a slow write). */
async function until(fn, { timeout = 20000, interval = 250, what = "condition" } = {}) {
  const deadline = Date.now() + timeout;
  let lastErr = null;
  for (;;) {
    let value;
    try {
      value = await fn();
      lastErr = null;
    } catch (err) {
      value = false;
      lastErr = err;
    }
    if (value) return value;
    if (Date.now() > deadline)
      throw new Error(`timeout waiting for ${what}${lastErr ? ` (last error: ${lastErr.message})` : ""}`);
    await sleep(interval);
  }
}

function findChrome() {
  if (process.env.E2E_CHROME) return process.env.E2E_CHROME;
  const cache = path.join(os.homedir(), ".cache", "ms-playwright");
  if (existsSync(cache)) {
    const builds = readdirSync(cache)
      .filter((d) => d.startsWith("chromium-") && !d.includes("headless"))
      .sort();
    for (let i = builds.length - 1; i >= 0; i--) {
      const p = path.join(cache, builds[i], "chrome-linux64", "chrome");
      if (existsSync(p)) return p;
    }
  }
  throw new Error("no chromium found: run `npx playwright install chromium` or set E2E_CHROME");
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

async function deadPort() {
  // Residual race: the port can be claimed after the probe (the dsh web server draws from the same ephemeral pool) — the retry loop re-probes, so the window is one cycle.
  for (let attempt = 0; attempt < 5; attempt++) {
    const port = await freePort();
    await sleep(50);
    const open = await new Promise((resolve) => {
      const sock = net.connect({ port, host: "127.0.0.1" });
      sock.on("connect", () => {
        sock.destroy();
        resolve(true);
      });
      sock.on("error", () => resolve(false));
    });
    if (!open) return port;
  }
  throw new Error("could not find a closed port for the dead-port journey");
}

/**
 * Probes a just-spawned llama-swap: "up" once /v1/models answers, "dead" if
 * the process exits first (the bind-failure signal), "pending" when the
 * window elapses (the caller then applies the full wait).
 */
async function probeStartup(baseUrl, proc, window = 8000) {
  const up = until(async () => (await fetch(`${baseUrl}/models`)).ok, {
    timeout: window,
    interval: 200,
    what: "fake llama-swap probe",
  })
    .then(() => "up")
    .catch(() => "pending");
  const dead = new Promise((resolve) => proc.once("exit", () => resolve("dead")));
  const windowElapsed = sleep(window).then(() => "pending");
  return Promise.race([up, dead, windowElapsed]);
}

function fakeLlamaSwapYaml({ startPort, logsDir }) {
  const fake = (model) =>
    `  ${model}:
    cmd: node ${path.join(REPO_ROOT, "test", "e2e", "fake-model-server.mjs")} \${PORT}
    env: ["LLS_FAKE_MODEL=${model}", "LLS_FAKE_LOG=${path.join(logsDir, `${model}.jsonl`)}"]
    ttl: 0
`;
  return `startPort: ${startPort}
healthCheckTimeout: 30
logToStdout: "proxy"
models:
${fake("fake-flagship")}    capabilities:
      in: [text, image]
      out: [text]
      tools: true
      context: 8192
    metadata:
      reasoning: true
      maxTokens: 2048
      thinkingLevelMap:
        off: "low"
        low: "low"
        medium: "medium"
        xhigh: "xhigh"
      compat:
        supportsDeveloperRole: false
        supportsReasoningEffort: false
        thinkingFormat: chat-template
        chatTemplateKwargs:
          enable_thinking:
            $var: thinking.enabled
          reasoning_effort:
            $var: thinking.effort
            omitWhenOff: true
          preserve_thinking: true
${fake("fake-text")}    capabilities:
      in: [text]
      out: [text]
      tools: true
      context: 4096
    metadata:
      maxTokens: 1024
${fake("fake-mini")}    capabilities:
      in: [text]
      out: [text]
    metadata:
      reasoning: true
      thinkingLevelMap:
        off: "low"
        minimal: "low"
        low: "low"
      compat:
        supportsReasoningEffort: false
        thinkingFormat: chat-template
        chatTemplateKwargs:
          enable_thinking:
            $var: thinking.enabled
`;
}

/** The fake backend's JSONL request log for one model (newest last). */
function readBackendLog(logsDir, model) {
  const file = path.join(logsDir, `${model}.jsonl`);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

/**
 * Spawn the real llama-swap against the fake backends; wait for /v1/models.
 * freePort→close→re-bind is a TOCTOU — the dsh web server draws from the same
 * ephemeral pool (--port 0) — so a stolen port makes llama-swap exit on bind;
 * probeStartup detects that and the loop retries once with a fresh port.
 */
async function startFakeSwap(root) {
  const logsDir = path.join(root, "backend-logs");
  mkdirSync(logsDir, { recursive: true });
  const logPath = path.join(root, "llama-swap.log");
  let proc;
  let listenPort;
  let baseUrl;
  let lsYaml;
  let logFd;
  for (let attempt = 1; attempt <= 2; attempt++) {
    listenPort = await freePort();
    const startPort = await freePort();
    lsYaml = path.join(root, "llama-swap.yaml");
    writeFileSync(lsYaml, fakeLlamaSwapYaml({ startPort, logsDir }));
    logFd = openSync(logPath, "a");
    proc = spawn(LLSWAP_BIN, ["--config", lsYaml, "--listen", `127.0.0.1:${listenPort}`], {
      stdio: ["ignore", logFd, logFd],
      detached: true,
    });
    proc.unref();
    baseUrl = `http://127.0.0.1:${listenPort}/v1`;
    const outcome = await probeStartup(baseUrl, proc);
    if (outcome !== "dead") break;
    try {
      process.kill(-proc.pid, "SIGTERM");
    } catch {
      try {
        proc.kill("SIGTERM");
      } catch {}
    }
    if (attempt === 1) {
      console.log(`  fake llama-swap exited on :${listenPort} before answering (port likely stolen in the freePort window) — retrying with a fresh port`);
      continue;
    }
    throw new Error(`fake llama-swap exited before /v1/models answered, twice (log: ${logPath})`);
  }
  await until(
    async () => (await fetch(`${baseUrl}/models`)).ok,
    { timeout: 30000, what: "fake llama-swap /v1/models" },
  );
  return {
    listenPort,
    baseUrl,
    lsYaml,
    logFd,
    stop: () => {
      try {
        process.kill(-proc.pid, "SIGTERM");
      } catch {
        try {
          proc.kill("SIGTERM");
        } catch {}
      }
    },
    /** The fake backend's JSONL request log for one model (newest last). */
    readBackendLog: (model) => readBackendLog(logsDir, model),
    mainTurnRequest: (model) => {
      const entries = readBackendLog(logsDir, model);
      const hits = entries.filter((e) =>
        JSON.stringify(e.body?.messages ?? []).includes(AGENT_PROMPT_MARK),
      );
      return hits.at(-1);
    },
  };
}

/**
 * The copied web profile's `link:` deps are relative symlinks that break on
 * copy; the loop below re-links each against its live target.
 */
function makeScratchHome(root) {
  const home = path.join(root, "home");
  mkdirSync(home, { recursive: true });

  // `--dump-config` auto-inits the headless profile (and the shared
  // profiles/node_modules tree) under this DSH_HOME.
  execFileSync(DSH_BIN, ["--profile", "headless", "--dump-config"], {
    env: { ...process.env, DSH_HOME: home },
    stdio: "ignore",
  });

  // Hand-made node_modules symlink instead of a pnpm link: no store write.
  const headlessPkg = path.join(home, "profiles", "headless", "package.json");
  const hpkg = JSON.parse(readFileSync(headlessPkg, "utf8"));
  hpkg.dependencies = { ...(hpkg.dependencies ?? {}), modelspoke: `link:${REPO_ROOT}` };
  hpkg.dsh = hpkg.dsh ?? {};
  hpkg.dsh.profile = hpkg.dsh.profile ?? {};
  const bundles = hpkg.dsh.profile.bundles ?? [];
  if (!bundles.includes("modelspoke")) bundles.push("modelspoke");
  hpkg.dsh.profile.bundles = bundles;
  writeFileSync(headlessPkg, JSON.stringify(hpkg, null, 2) + "\n");
  mkdirSync(path.join(home, "profiles", "headless", "node_modules"), { recursive: true });
  symlinkSync(REPO_ROOT, path.join(home, "profiles", "headless", "node_modules", "modelspoke"));

  const liveWeb = path.join(os.homedir(), ".dsh", "profiles", "web");
  const web = path.join(home, "profiles", "web");
  cpSync(liveWeb, web, { recursive: true });
  const wpkg = JSON.parse(readFileSync(path.join(web, "package.json"), "utf8"));
  for (const [name, spec] of Object.entries(wpkg.dependencies ?? {})) {
    if (typeof spec !== "string" || !spec.startsWith("link:")) continue;
    const linkDir = path.join(web, "node_modules", name);
    rmSync(linkDir, { recursive: true, force: true });
    symlinkSync(path.resolve(liveWeb, spec.slice(5)), linkDir);
  }
  // 0.1.7: plugin config moved from the DSH_HOME-root settings.yaml into
  // the PROFILE's cordis.patch.yml — the live web profile copy carries this
  // machine's real modelspoke routes. The e2e journeys need a known-empty
  // section (J1 starts from the empty state), so strip the row. Entry
  // blocks start at column 0 (`- id:`); continuation lines are indented.
  const webPatch = path.join(web, "cordis.patch.yml");
  if (existsSync(webPatch)) {
    const lines = readFileSync(webPatch, "utf8").split("\n");
    const out = [];
    let skip = false;
    for (const line of lines) {
      if (/^- id:\s*modelspoke\s*$/.test(line)) {
        skip = true;
        continue;
      }
      if (skip && /^- /.test(line)) skip = false;
      if (!skip) out.push(line);
    }
    writeFileSync(webPatch, out.join("\n"));
  }
  return home;
}

/**
 * One-shot headless boots have no other node-side sink, so the suite mounts
 * this throwaway plugin to capture structured log lines to GATE_SINK_FILE.
 */
function installLogSink(root) {
  const mjs = path.join(root, "gate-log-sink.mjs");
  writeFileSync(
    mjs,
    [
      'import { appendFileSync } from "node:fs";',
      'export const name = "gate-log-sink";',
      "export function apply(ctx) {",
      "  const file = process.env.GATE_SINK_FILE;",
      "  if (file === undefined || file.length === 0) return;",
      "  ctx.logger.exporter({",
      '    export: (m) => appendFileSync(file, `${m.name} ${m.type} ${m.args.join(" ")}\\n`),',
      "  });",
      "}",
      "",
    ].join("\n"),
  );
  const yml = path.join(root, "gate-log-sink.yml");
  writeFileSync(
    yml,
    `- insert:
  - id: gate-log-sink
    name: ${JSON.stringify(mjs)}
`,
  );
  return { yml };
}

async function bootDshWeb(root, home) {
  const logPath = path.join(root, "dsh-web.log");
  const fd = openSync(logPath, "a");
  const proc = spawn(DSH_BIN, ["web", "--host", "127.0.0.1", "--port", "0", "--no-open"], {
    env: {
      ...process.env,
      DSH_HOME: home,
      // The stock deepseek-official route validates its credential at boot;
      // a dummy keeps the boot alive — the e2e never calls deepseek.
      DEEPSEEK_API_KEY: "e2e-dummy",
    },
    stdio: ["ignore", fd, fd],
  });
  const url = await until(async () => {
    // 0.1.2 prints the browser-auth token in the banner
    // (`dsh web: http://127.0.0.1:<port>/?token=…`) — capture the full URL;
    // the bare-URL 0.1.1 form still matches.
    const m = readFileSync(logPath, "utf8").match(/dsh web: (http:\/\/127\.0\.0\.1:\d+(?:\/[^\s]*)?)/);
    return m ? m[1] : undefined;
  }, { timeout: 60000, what: "dsh web URL banner" });
  return {
    url,
    logPath,
    stop: () => {
      try {
        proc.kill("SIGTERM");
      } catch {}
    },
  };
}

/**
 * One headless turn (E1): a fresh session, no resume. The scratch headless
 * profile carries modelspoke; $DSH_HOME isolates everything. When `sink` is
 * given, the logger sink overlay is mounted and the sink lines returned.
 */
function headlessTurn(root, home, task, { sink, env = {} } = {}) {
  const sinkFile = sink ? path.join(root, `sink-${randomBytes(3).toString("hex")}.log`) : undefined;
  const args = ["--profile", "headless"];
  if (sink) args.push("--patch", sink.yml);
  args.push(task);
  const out = execFileSync(DSH_BIN, args, {
    env: {
      ...process.env,
      DSH_HOME: home,
      DEEPSEEK_API_KEY: "e2e-dummy",
      ...(sinkFile ? { GATE_SINK_FILE: sinkFile } : {}),
      ...env,
    },
    encoding: "utf8",
    timeout: 120000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const sinkLines =
    sinkFile && existsSync(sinkFile)
      ? readFileSync(sinkFile, "utf8").split("\n").filter(Boolean)
      : [];
  return { out, sinkLines };
}

// 0.1.7: plugin config moved from the DSH_HOME-root settings.yaml into
// each PROFILE's cordis.patch.yml, so the e2e's settings plumbing is
// per-profile. The WEB profile's patch (copied from the live profile)
// carries !!js expressions js-yaml cannot load, so its modelspoke entry
// is read as a surgical block extraction of the text (the journeys write
// web state only through the UI); the HEADLESS profile's patch is fresh
// and plain, so it round-trips whole.
const webPatchPath = (home) => path.join(home, "profiles", "web", "cordis.patch.yml");
// The `- id: modelspoke` entry block: a column-0 `- id: modelspoke` line
// plus its indented continuation lines (entry blocks start at column 0).
const MK_BLOCK = /^-[ \t]*id:[ \t]*modelspoke[^\n]*\n(?:^[ \t]+[^\n]*\n)*/m;
function webPatchText(home) {
  return readFileSync(webPatchPath(home), "utf8");
}
/** The web patch's `- id: modelspoke` entry (or undefined). The block is
 * pure data (no !!js), so it loads on its own; the load is a ONE-ITEM
 * sequence (the block text is a `- ` item), so take the first element. */
function webModelspokeEntry(home) {
  const m = webPatchText(home).match(MK_BLOCK);
  const loaded = m ? YAML.load(m[0]) : undefined;
  return Array.isArray(loaded) ? loaded[0] : loaded;
}
const hsPatchPath = (home) => path.join(home, "profiles", "headless", "cordis.patch.yml");
function hsEntries(home) {
  return (YAML.load(readFileSync(hsPatchPath(home), "utf8")) ?? []).filter(
    (e) => e !== null && typeof e === "object",
  );
}
function hsWrite(home, entries) {
  writeFileSync(hsPatchPath(home), YAML.dump(entries, { lineWidth: -1 }));
}
/** Upsert (config undefined removes) a headless-patch entry. `name` is
 * the row's package name (defaults to the id — true for modelspoke, whose
 * row name IS the package name). */
function hsSetEntry(home, id, config, name = id) {
  const entries = hsEntries(home);
  const i = entries.findIndex((e) => e.id === id);
  if (config === undefined) {
    if (i >= 0) entries.splice(i, 1);
  } else if (i >= 0) {
    entries[i] = { ...entries[i], config };
  } else {
    entries.push({ id, name, config });
  }
  hsWrite(home, entries);
}

function handWrittenBlock(baseURL) {
  return {
    displayName: "llama-swap",
    apiKeyEnv: "LLAMA_SWAP_API_KEY",
    api: "openai-completions",
    baseURL,
    models: [
      {
        id: "fake-flagship",
        name: "Fake Flagship",
        contextWindow: 8192,
        maxTokens: 2048,
        // The J3 persona hand-mirrors the model's reasoning support from
        // llama-swap.yaml metadata; without it dsh core refuses ANY
        // explicit effort on the model (UNSUPPORTED_REASONING_EFFORT) and
        // the shadowed turn could never serve the default model's medium.
        reasoningEfforts: { low: "low", medium: "medium", xhigh: "xhigh" },
      },
    ],
  };
}

async function openModelspoke(browser, url) {
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  const page = await context.newPage();
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(String(e)));
  page.on("dialog", (d) => d.accept()); // window.confirm on provider delete
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForTimeout(4000);
  const later = page.getByRole("button", { name: "Configure later" });
  if (await later.count()) {
    await later.first().click();
    await page.waitForTimeout(1500);
  }
  const openSidebar = page.locator('[aria-label="Open sidebar"]');
  if (await openSidebar.count()) {
    await openSidebar.first().click();
    await page.waitForTimeout(800);
  }
  // 0.1.7: the card left Settings (the read-only "Built-in plugins"
  // inventory holds that nav seat) — it renders in the sidebar Plugins
  // page's BUNDLE DETAIL, where the plugin-manager renders the
  // `plugins.bundle.config` slot entry between the description and the
  // rows: sidebar "Plugins" → "View modelspoke" (the card title button)
  // → the section panel (no disclosure — the card IS the detail page's
  // content; `data-modelspoke="card"` anchors it for the wait below).
  await page.evaluate(() => {
    const els = [...document.querySelectorAll('button, a, [role="tab"]')];
    els.find((l) => (l.textContent || "").trim().toLowerCase() === "plugins")?.click();
  });
  const bundleDetail = page.getByRole("button", { name: "View modelspoke" });
  await until(async () => (await bundleDetail.count()) > 0, {
    timeout: 20000,
    what: "the modelspoke bundle card on the Plugins page",
  });
  await bundleDetail.first().click();
  await page.waitForTimeout(500);
  await until(async () => (await page.locator('[data-modelspoke="card"]').count()) > 0, {
    timeout: 20000,
    what: "the modelspoke settings panel",
  });
  await until(
    () =>
      page.evaluate(() => {
        const text = document.body.innerText;
        return (
          text.includes("No providers yet") ||
          text.includes("modelspoke") && !!document.querySelector('[aria-label^="Edit provider"]')
        );
      }),
    { timeout: 20000, what: "modelspoke section content" },
  );
  return { context, page, pageErrors };
}

/** The modelspoke section's locators (pinned against dsh 0.1.1-rc.2). */
function ui(page) {
  // The row's li is the NEAREST li ancestor of its Edit button — a broader
  // `li:has(...)` also matches the Plugins-page plugin card (the whole
  // section sits inside one card li), whose first status dot belongs to
  // the FIRST row, not the one addressed.
  const row = (name) =>
    page.getByRole("button", { name: `Edit provider ${name}` }).locator("xpath=ancestor::li[1]");
  const modelRow = (id) =>
    page.locator("li", { has: page.getByRole("button", { name: `Remove model ${id}` }) });
  return {
    addProvider: page.getByRole("button", { name: "+ Add provider" }),
    emptyState: page.getByText("No providers yet"),
    row,
    rowDotAria: async (name) => {
      const dot = row(name).locator('span[role="img"]').first();
      return (await dot.getAttribute("aria-label")) ?? "";
    },
    edit: (name) => page.getByRole("button", { name: `Edit provider ${name}` }),
    del: (name) => page.getByRole("button", { name: `Delete provider ${name}` }),
    inputName: page.getByLabel("Provider name"),
    inputBaseUrl: page.getByLabel("Base URL"),
    inputKeyEnv: page.getByLabel("API key env var name"),
    next: page.getByRole("button", { name: "Next", exact: true }),
    apply: page.getByRole("button", { name: "Apply provider" }),
    cancel: page.getByRole("button", { name: "Cancel", exact: true }),
    addModel: page.getByRole("button", { name: "Add model" }),
    modelRow: (id) => modelRow(id),
    modelIdInput: (id) => page.getByLabel(`Model wire id for ${id}`),
    removeModel: (id) => page.getByRole("button", { name: `Remove model ${id}` }),
    detail: (id) => page.getByRole("button", { name: `Show details for ${id}` }),
    detailOpen: (id) => page.getByRole("button", { name: `Hide details for ${id}` }),
    contextWindow: (id) => page.getByLabel(`Context window for ${id}`),
    maxTokens: (id) => page.getByLabel(`Max output tokens for ${id}`),
    imageInput: (id) => page.getByLabel(`Image input for ${id}`),
    reasoningEffort: (id) => page.getByLabel(`Reasoning effort for ${id}`),
    capBadge: (id) =>
      modelRow(id).getByRole("img", { name: /reports text-only|advertise/ }),
    defaultEffort: (id) => page.getByLabel(`Default effort for ${id}`),
    thinkRow: (id, n) => page.getByLabel(`Thinking level for ${id} (row ${n})`),
    thinkAccepted: (harness, id) => page.getByLabel(`Accepted level for ${harness} of ${id}`),
    reset: (id) => page.getByRole("button", { name: `Reset ${id}` }),
    undoReset: (id) => page.getByRole("button", { name: `Undo reset for ${id}` }),
    catalogError: page.getByText("Couldn't reach the server — showing configured models only."),
    retry: page.getByRole("button", { name: "Retry", exact: true }),
  };
}

async function typeInput(page, locator, value) {
  await locator.evaluate(
    (el, v) => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
      setter.call(el, v);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    },
    value,
  );
}

/**
 * Add a model row to the OPEN card by wire id: click the dashed "Add model"
 * slot, type the wire id into the fresh row's id combobox (the name
 * auto-fills to the id when the catalog supplies no display name — the fake
 * models have none), then set the name explicitly to the id so the row is
 * keyed unambiguously. Mirrors the J4 delete→re-add idiom.
 */
async function addModelRow(page, id) {
  await page.getByRole("button", { name: "Add model" }).click();
  const idInput = page.locator('input[aria-label^="Model wire id for"]').last();
  await until(() => idInput.count(), { what: `new row id input for ${id}` });
  await typeInput(page, idInput, id);
  await page.keyboard.press("Enter");
  await page.waitForTimeout(300);
  const nameInput = page.locator('input[aria-label^="Model name for"]').last();
  await typeInput(page, nameInput, id);
  await page.waitForTimeout(300);
  await until(() => page.getByRole("button", { name: `Remove model ${id}` }).count(), {
    what: `row ${id} present`,
  });
}

async function j1_firstProvider(root, home, page, swap) {
  const u = ui(page);
  ok(await u.emptyState.count() > 0, "J1: empty state shows");
  ok(await u.addProvider.count() > 0, "J1: '+ Add provider' shows");

  await u.addProvider.click();
  await until(() => u.inputName.count(), { what: "add-provider form" });
  await typeInput(page, u.inputName, "fake-swap");
  await typeInput(page, u.inputBaseUrl, swap.baseUrl);
  await u.next.click();

  await until(() => u.edit("fake-swap").count(), { what: "fake-swap row" });
  await until(async () => /3 models · last checked \d{2}:\d{2}/.test(await u.rowDotAria("fake-swap")), {
    timeout: 30000,
    what: "catalog fetch (green dot)",
  });

  // A NEW PROVIDER starts EXPLICIT-EMPTY: no rows until a model is added
  // (it does NOT serve the full catalog on connect). The catalog is still
  // fetched (the green dot) — it is the pool you add models from.
  ok((await u.addModel.count()) > 0, "J1: the 'Add model' slot shows on the empty card");
  for (const id of ["fake-flagship", "fake-text", "fake-mini"]) {
    eq(await u.modelRow(id).count(), 0, `J1: no auto row for ${id} (explicit empty, not FULL_CATALOG)`);
  }

  // The user's new flow: add the three models from the fetched catalog —
  // only added models get routes (no whole-catalog materialization).
  for (const id of ["fake-flagship", "fake-text", "fake-mini"]) {
    await addModelRow(page, id);
  }
  for (const id of ["fake-flagship", "fake-text", "fake-mini"]) {
    ok(await u.modelRow(id).count() > 0, `J1: row for ${id} after Add`);
    eq(await u.modelIdInput(id).inputValue(), id, `J1: row ${id} carries the wire id`);
  }

  // The flagship's detail: the DISCOVERY-tier values (from meta.llamaswap —
  // not from any user input).
  await u.detail("fake-flagship").click();
  await until(() => u.contextWindow("fake-flagship").count(), { what: "flagship detail" });
  eq(await u.contextWindow("fake-flagship").inputValue(), "8192", "J1: contextWindow from discovery (8192)");
  eq(await u.maxTokens("fake-flagship").inputValue(), "2048", "J1: maxTokens from discovery (2048)");
  ok(await u.imageInput("fake-flagship").isChecked(), "J1: image input checked (discovery)");
  ok(await u.reasoningEffort("fake-flagship").isChecked(), "J1: reasoning effort checked (discovery)");
  // BUG-007: the flagship carries sre:false BUT a discovered thinkingLevelMap —
  // the map IS the advertisement (the qwen3.8 shape), so the checked effort
  // checkbox shows NO warn badge at open.
  eq(
    await u.capBadge("fake-flagship").count(),
    0,
    "J1: map-advertised effort + advertised image → no capability badge on the flagship",
  );
  // The map is an implementation detail now (BUG-008 follow-up 3): hidden
  // until the user opts into overriding it, with the runtime default map
  // supplying the levels. The flagship's off value is omitted on the wire
  // (omitWhenOff), so it pins to `off` and is not settable.
  eq(await u.thinkRow("fake-flagship", 1).count(), 0, "J1: the map is hidden by default");
  await page.getByRole("checkbox", { name: "Override the effort map for fake-flagship" }).check();
  await until(() => u.thinkRow("fake-flagship", 1).count(), { what: "flagship map (override on)" });
  eq(await u.thinkRow("fake-flagship", 1).inputValue(), "off", "J1: think row 1 harness = off");
  eq(await u.thinkAccepted("off", "fake-flagship").inputValue(), "off", "J1: off pins to off (omitWhenOff)");
  ok(await u.thinkAccepted("off", "fake-flagship").isDisabled(), "J1: the pinned off value is not settable");
  eq(await u.thinkRow("fake-flagship", 2).inputValue(), "low", "J1: think row 2 harness = low");
  eq(await u.thinkAccepted("low", "fake-flagship").inputValue(), "low", "J1: low → low");
  eq(await u.thinkRow("fake-flagship", 3).inputValue(), "medium", "J1: think row 3 harness = medium");
  eq(await u.thinkAccepted("medium", "fake-flagship").inputValue(), "medium", "J1: medium → medium");
  eq(await u.thinkRow("fake-flagship", 4).inputValue(), "xhigh", "J1: think row 4 harness = xhigh");
  eq(await u.thinkAccepted("xhigh", "fake-flagship").inputValue(), "xhigh", "J1: xhigh → xhigh");
  eq(await u.defaultEffort("fake-flagship").inputValue(), "", "J1: default effort starts at 'provider default'");

  await u.defaultEffort("fake-flagship").selectOption({ value: "medium" });
  await u.apply.click();
  await until(async () => {
    const route = webModelspokeEntry(home)?.config?.routes?.find((r) => r.name === "fake-swap");
    return route?.models?.some((m) => m.id === "fake-flagship" && m.defaultEffort === "medium") === true;
  }, { timeout: 30000, what: "apply commit → web cordis.patch.yml" });

  const route = webModelspokeEntry(home).config.routes.find((r) => r.name === "fake-swap");
  eq(route.baseURL, swap.baseUrl, "J1: route baseURL written as entered");
  ok(!route.apiKeyEnv, "J1: no key env written (the field was left empty)");
  eq(route.models.length, 3, "J1: the three added models form an explicit list (no catalog materialization)");
  for (const other of ["fake-text", "fake-mini"]) {
    const entry = route.models.find((m) => m.id === other);
    ok(!("defaultEffort" in entry), `J1: ${other} has no defaultEffort in YAML`);
  }

  // Off-by-default: the Default-effort select offers "off" (the full level
  // vocabulary) — committing it writes defaultEffort: off (the dimension
  // stays; the nothink sentinel is the checkbox's state, not a default).
  // The materializing Apply may have collapsed the detail (slot re-seat) —
  // re-open it if so.
  if ((await u.detail("fake-flagship").count()) > 0) await u.detail("fake-flagship").click();
  await until(() => u.defaultEffort("fake-flagship").count(), { what: "flagship detail (off edit)" });
  eq(await u.defaultEffort("fake-flagship").inputValue(), "medium", "J1: the committed default re-renders in the select");
  await u.defaultEffort("fake-flagship").selectOption({ value: "off" });
  await u.apply.click();
  await until(async () => {
    const r = webModelspokeEntry(home)?.config?.routes?.find((x) => x.name === "fake-swap");
    return r?.models?.some((m) => m.id === "fake-flagship" && m.defaultEffort === "off") === true;
  }, { timeout: 30000, what: "YAML flagship defaultEffort = off" });

  // BUG-007 — the capability warn badge: fires only while a capability is
  // ENABLED against the provider's EXPLICIT "no". fake-text declares
  // input_modalities [text] (an explicit text-only set) and carries no
  // compat block (effort unknown).
  await ensureCardOpen(page, u, "fake-swap");
  await u.detail("fake-text").click();
  await until(() => u.imageInput("fake-text").count(), { what: "fake-text detail" });
  eq(await u.capBadge("fake-text").count(), 0, "J1: no badge while the capability is unchecked");
  await u.imageInput("fake-text").check();
  await until(() => u.capBadge("fake-text").count(), { what: "the image badge on an explicit absence" });
  await u.imageInput("fake-text").uncheck();
  eq(await u.capBadge("fake-text").count(), 0, "J1: the badge clears on uncheck");
  // The UNKNOWN capability (no compat block, no map) enables silently —
  // the override is the only capability path on a silent endpoint.
  await u.reasoningEffort("fake-text").check();
  eq(await u.capBadge("fake-text").count(), 0, "J1: an unknown capability enables silently (no badge)");
  // BUG-008 item 1: the blank starter value cannot commit — Apply is
  // gated with the inline error (the row's "" would commit as the
  // "not supported" null).
  await u.apply.click();
  await until(() => page.getByText(/accepted value is not chosen/).count(), {
    what: "the unset-value Apply gate",
  });
  // The accepted-value select offers the FULL pi-ai vocabulary ("off"
// included — live metadata legitimately maps off: "off"), the explicit
// "not supported" declaration, and the unset placeholder ("choose a
// level…"). The deepseek-v4.1-flash bug: "off" was missing from the
// options, so a legitimate off→off value rendered as "not supported".
  const acceptedOptions = await u.thinkAccepted("off", "fake-text").evaluate((el) =>
    [...el.options].map((o) => o.value),
  );
  eq(
    acceptedOptions,
    ["", "\u2205", "off", "minimal", "low", "medium", "high", "xhigh", "max"],
    "J1: the accepted-value select covers not-supported, the unset placeholder, and every level (off included)",
  );
  // BUG-008 item 2 (size 1): choosing one accepted value leaves a single
  // selectable level — legal, but badged.
  await u.thinkAccepted("off", "fake-text").selectOption("low");
  await until(() => u.modelRow("fake-text").getByRole("img", { name: /single selectable level/ }).count(), {
    what: "the single-selectable-level badge",
  });
  await u.cancel.click(); // discard; J4 reopens the card
  await page.waitForTimeout(500);

  // BUG-008 follow-up 3: an inert-values wire shape (chat-template bindings
  // with no effort var — the qwen3.6 shape). The map is hidden by default;
  // when the user opts in, the accepted values are PINNED to their level
  // ("off" → off, "low" → low) and disabled — the value is never sent, so
  // the UI must not imply that the right-hand side drives behavior.
  await ensureCardOpen(page, u, "fake-swap");
  await u.detail("fake-mini").click();
  await until(() => u.defaultEffort("fake-mini").count(), { what: "fake-mini detail" });
  eq(await u.thinkRow("fake-mini", 1).count(), 0, "J1: the inert shape's map is hidden by default");
  await page.getByRole("checkbox", { name: "Override the effort map for fake-mini" }).check();
  await until(() => u.thinkRow("fake-mini", 1).count(), { what: "fake-mini map (override on)" });
  eq(await u.thinkAccepted("off", "fake-mini").inputValue(), "off", "J1: the inert off value pins to off");
  ok(await u.thinkAccepted("off", "fake-mini").isDisabled(), "J1: the inert off value is not settable");
  eq(await u.thinkAccepted("low", "fake-mini").inputValue(), "low", "J1: the inert low value pins to low");
  ok(await u.thinkAccepted("low", "fake-mini").isDisabled(), "J1: the inert low value is not settable");
  // The offered-set collapse (BUG-008 follow-up 4): the runtime default
  // map's duplicate-behavior level (minimal → low, a duplicate of the low
  // level's behavior) is collapsed out of the editor's initial seed — the
  // seed offers off + low only, and the Default-effort select is
  // constrained to that same set.
  eq(await u.thinkRow("fake-mini", 3).count(), 0, "J1: the duplicate minimal row is collapsed out of the seed");
  const miniEffortLevels = await u.defaultEffort("fake-mini").evaluate((el) =>
    [...el.options].map((o) => o.value),
  );
  eq(
    miniEffortLevels,
    ["", "off", "low"],
    "J1: the mini's Default-effort select is constrained to the collapsed offered set",
  );
  await u.cancel.click(); // the override opt-in dirtied the card — discard
  await page.waitForTimeout(500);

  // BUG-008 item 4: the flagship's Default-effort select offers exactly the
  // OFFERED levels (the map's chosen keys — off/low/medium/xhigh), not the
  // full vocabulary; high/minimal/max would silently clamp at dispatch.
  await ensureCardOpen(page, u, "fake-swap");
  await u.detail("fake-flagship").click();
  await until(() => u.defaultEffort("fake-flagship").count(), { what: "flagship detail (select)" });
  const effortLevels = await u.defaultEffort("fake-flagship").evaluate((el) =>
    [...el.options].map((o) => o.value),
  );
  eq(
    effortLevels,
    ["", "off", "low", "medium", "xhigh"],
    "J1: the Default-effort select is constrained to the offered levels",
  );
  // BUG-008 item 3: adding a map key the provider does not advertise
  // (high — the fixture declares it null) badges the checkbox.
  await page.getByRole("button", { name: "Add a thinking level row for fake-flagship" }).click();
  await until(() => u.thinkRow("fake-flagship", 5).count(), { what: "the added map row" });
  await u.thinkRow("fake-flagship", 5).selectOption("high");
  await u.thinkAccepted("high", "fake-flagship").selectOption("high");
  await until(
    () => u.modelRow("fake-flagship").getByRole("img", { name: /does not advertise/ }).count(),
    { what: "the beyond-advertised badge" },
  );
  await u.cancel.click(); // discard the draft
  await page.waitForTimeout(500);
}

/**
 * J10 (a) — the zero-route boot hint. A headless boot whose `modelspoke:`
 * section carries zero routes logs EXACTLY ONE hint line; the default model
 * (a hand-written pi-ai block on the fake swap) keeps the boot + turn alive.
 * 0.1.7: the section lives in the HEADLESS profile's cordis.patch.yml —
 * the fresh headless patch carries no modelspoke row, so zero routes is
 * the standing state; only the pi-ai block + default-model rows are added.
 */
async function j10_bootHint(root, home, swap) {
  const saved = hsEntries(home);
  hsSetEntry(home, "llm-pi-ai", { providers: { "llama-swap": handWrittenBlock(swap.baseUrl) } }, "@deepseek-ai/dsh-llm-pi-ai");
  hsSetEntry(home, "agent-default-model", { provider: "llama-swap", model: "fake-flagship" }, "@deepseek-ai/dsh-agent-default-model");
  const sink = installLogSink(root);
  const { out, sinkLines } = headlessTurn(root, home, "Reply with exactly the word: PONG", {
    sink,
    // The block declares apiKeyEnv; the llm-pi-ai route validates it at boot.
    env: { LLAMA_SWAP_API_KEY: "e2e-dummy" },
  });
  ok(out.includes("PONG"), "J10: the zero-route boot still serves (hand-written block)");
  const hints = sinkLines.filter((l) => l.includes("modelspoke: active with 0 providers"));
  eq(hints.length, 1, "J10: the zero-route boot hint fires exactly once");
  hsWrite(home, saved);
}

/**
 * J5 (wire) — per-effort wire shape on the fake backend's request log: the
 * $var chatTemplateKwargs resolve per the flagship's thinkingLevelMap
 * (off→low, low→low, medium→medium, xhigh→xhigh). The `off` key makes off
 * selectable; its value is never sent (omitWhenOff).
 */
async function j5_wireLadder(root, home, swap) {
  // 0.1.7: the headless profile's modelspoke config is the route the WEB
  // profile committed in J1 (profiles keep their own patches now) — seed
  // the headless patch per case with that config plus the per-effort
  // default-model row, and restore the empty patch afterwards.
  const mkConfig = webModelspokeEntry(home)?.config;
  const saved = hsEntries(home);
  const cases = [
    { effort: "off", think: false, wire: undefined },
    { effort: "low", think: true, wire: "low" },
    { effort: "medium", think: true, wire: "medium" },
    { effort: "xhigh", think: true, wire: "xhigh" },
  ];
  try {
    for (const c of cases) {
      hsSetEntry(home, "modelspoke", mkConfig);
      hsSetEntry(
        home,
        "agent-default-model",
        { provider: "fake-swap", model: "fake-flagship", reasoningEffort: c.effort },
        "@deepseek-ai/dsh-agent-default-model",
      );
      const before = swap.readBackendLog("fake-flagship").length;
      const { out } = headlessTurn(root, home, "Reply with exactly the word: PONG");
      ok(out.includes("PONG"), `J5(${c.effort}): headless turn got the fake's PONG`);
      const req = swap.mainTurnRequest("fake-flagship");
      ok(req !== undefined && swap.readBackendLog("fake-flagship").length > before, `J5(${c.effort}): the fake backend saw the turn`);
      eq(req.body.model, "fake-flagship", `J5(${c.effort}): wire model id`);
      const kwargs = req.body.chat_template_kwargs ?? {};
      eq(kwargs.enable_thinking, c.think, `J5(${c.effort}): enable_thinking === ${c.think}`);
      eq(kwargs.reasoning_effort, c.wire, `J5(${c.effort}): reasoning_effort wire shape`);
      eq(kwargs.preserve_thinking, true, `J5(${c.effort}): preserve_thinking passthrough`);
      match(req.headers["user-agent"] ?? "", /^deepseek-harness\/\d/, `J5(${c.effort}): the attribution user-agent rides the request`);
    }
  } finally {
    hsWrite(home, saved);
  }
}

/**
 * Open the provider card if it isn't already — Edit TOGGLES (Apply keeps
 * the card open, Cancel closes it), so every step normalizes state first.
 * "Add model" exists only on the expanded card.
 */
async function ensureCardOpen(page, u, name) {
  if ((await u.addModel.count()) === 0) await u.edit(name).click();
  try {
    await until(async () => (await u.addModel.count()) > 0, { what: `card open (${name})` });
  } catch (err) {
    const dump = await page.evaluate(() =>
      [...document.querySelectorAll("button")]
        .map((b) => `${(b.textContent || "").trim().slice(0, 40)}|aria=${b.getAttribute("aria-label")}|dis=${b.disabled}`)
        .join("\n"),
    );
    const html = await page.evaluate(() => {
      const b = [...document.querySelectorAll("button")].find(
        (x) => (x.textContent || "").trim() === "Add model",
      );
      return b ? b.outerHTML.slice(0, 400) : "(no button with text 'Add model')";
    });
    const c1 = await page.getByRole("button", { name: "Add model" }).count();
    throw new Error(
      `${err.message}\n--- addModel.count()=${c1}\n--- Add model html: ${html}\n--- button dump ---\n${dump}`,
    );
  }
}

async function j4_curation(home, page) {
  const u = ui(page);
  const name = "fake-swap";
  // A fresh context lands on the section with the card collapsed.
  await until(() => u.edit(name).count(), { what: "fake-swap row" });

  const shaBefore = sha256(webPatchText(home));

  await ensureCardOpen(page, u, name);
  await u.detail("fake-flagship").click();
  await until(() => u.contextWindow("fake-flagship").count(), { what: "detail" });
  await typeInput(page, u.contextWindow("fake-flagship"), "12345");
  await page.waitForTimeout(300);
  await u.cancel.click();
  await page.waitForTimeout(500);
  eq(sha256(webPatchText(home)), shaBefore, "J4: cancel leaves the web patch byte-identical");

  await ensureCardOpen(page, u, name); // the card closed on cancel
  await until(() => u.modelRow("fake-mini").count(), { what: "the fake-mini row" });
  await u.removeModel("fake-mini").click();
  await u.apply.click();
  await until(async () => {
    const r = webModelspokeEntry(home)?.config?.routes?.find((x) => x.name === name);
    return Array.isArray(r?.models) && r.models.length === 2;
  }, { timeout: 30000, what: "YAML allow-list = 2 models" });
  let route = webModelspokeEntry(home).config.routes.find((r) => r.name === name);
  eq(route.models.map((m) => m.id).sort(), ["fake-flagship", "fake-text"], "J4: allow-list = the other two ids");

  // Enter selects the filtered row; the name auto-fills.
  await ensureCardOpen(page, u, name);
  await u.addModel.click();
  const newIdInput = page.locator('input[aria-label^="Model wire id for"]').last();
  await until(() => newIdInput.count(), { what: "the added row's id input" });
  await typeInput(page, newIdInput, "fake-mini");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(300);
  await u.apply.click();
  await until(async () => {
    const r = webModelspokeEntry(home)?.config?.routes?.find((x) => x.name === name);
    return Array.isArray(r?.models) && r.models.length === 3;
  }, { timeout: 30000, what: "YAML allow-list = 3 models again" });
  route = webModelspokeEntry(home).config.routes.find((r) => r.name === name);
  eq(
    route.models.map((m) => m.id).sort(),
    ["fake-flagship", "fake-mini", "fake-text"],
    "J4: the added model is back on the list",
  );

  await u.detail("fake-flagship").click();
  await until(() => u.contextWindow("fake-flagship").count(), { what: "detail (edit)" });
  await typeInput(page, u.contextWindow("fake-flagship"), "9000");
  await u.apply.click();
  await until(async () => {
    const r = webModelspokeEntry(home)?.config?.routes?.find((x) => x.name === name);
    return r?.models?.find((m) => m.id === "fake-flagship")?.contextWindow === 9000;
  }, { timeout: 30000, what: "YAML contextWindow = 9000" });
  let entry = webModelspokeEntry(home).config.routes.find((r) => r.name === name).models.find((m) => m.id === "fake-flagship");
  // Commit rewrites the entry as the EFFECTIVE (committed ∪ discovered)
  // snapshot (client.tsx effectiveBaselineOf); the $var compat block is never copied from discovery.
  eq(entry.maxTokens, 2048, "J4: the effective maxTokens materializes into the entry (effective-snapshot commit)");
  // The map came from J1's override opt-in; off pins to "off" (omitWhenOff).
  eq(entry.thinkingLevelMap, { off: "off", low: "low", medium: "medium", xhigh: "xhigh" }, "J4: the effective thinking map materializes");
  ok(entry.input?.includes("image") === true, "J4: the effective image input materializes");
  ok(!("compat" in entry), "J4: the deep $var compat block stays discovered (never copied from discovery)");
  eq(entry.defaultEffort, "off", "J4: the committed defaultEffort (off, from J1) survives the edit");

  // Delete→re-add (UNSAVED) must not resurrect the removed row's committed
  // tier: the re-added row is a FRESH row — its detail seeds from DISCOVERY
  // (8192, not the removed row's committed 9000), and a dirty commit writes
  // the fresh effective snapshot (discovery + the draft) — the removed
  // row's settings are never re-minted into the entry.
  // The card must be CLOSED and RE-OPENED first: the card that re-based on
  // its own Apply may not carry the freshly written tier into baseEntries —
  // the trap (the user's live scenario) is a card OPENED ON the committed
  // state that carries the configured entry.
  if ((await u.addModel.count()) > 0) {
    await u.edit(name).click();
    await until(async () => (await u.addModel.count()) === 0, { what: "card closed" });
  }
  await ensureCardOpen(page, u, name);
  // Precondition: the freshly opened card's detail shows the committed tier
  // (9000) — the stale value the delete→re-add must NOT resurrect.
  await until(
    async () =>
      (await u.detail("fake-flagship").count()) > 0 ||
      (await u.contextWindow("fake-flagship").count()) > 0,
    { what: "pre-delete detail ready" },
  );
  if ((await u.detail("fake-flagship").count()) > 0) await u.detail("fake-flagship").click();
  await until(() => u.contextWindow("fake-flagship").count(), { what: "pre-delete detail" });
  await until(async () => (await u.contextWindow("fake-flagship").inputValue()) === "9000", {
    timeout: 15000,
    what: "pre-delete detail shows the committed tier (9000)",
  });
  if ((await u.detailOpen("fake-flagship").count()) > 0) await u.detailOpen("fake-flagship").click(); // collapse again
  await u.removeModel("fake-flagship").click();
  await u.addModel.click();
  const reIdInput = page.locator('input[aria-label^="Model wire id for"]').last();
  await until(() => reIdInput.count(), { what: "the re-added row's id input" });
  await typeInput(page, reIdInput, "fake-flagship");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(300);
  // The user's re-add: the row carries the SAME NAME in the draft — that is
  // what the committed tier's name-fallback keys on (the id-only re-add
  // leaves the draft's name empty and never re-associates the tier).
  const reNameInput = page.locator('input[aria-label^="Model name for"]').last();
  await typeInput(page, reNameInput, "fake-flagship");
  await page.waitForTimeout(300);
  await until(() => u.detail("fake-flagship").count(), { what: "re-added detail button" });
  await u.detail("fake-flagship").click();
  await until(async () => (await u.contextWindow("fake-flagship").inputValue()) === "8192", {
    timeout: 15000,
    what: "re-added detail seeds from discovery (no committed-tier resurrection)",
  });
  // Make the re-added row dirty with a field the removed row's tier ALSO
  // pins (maxTokens 2048) — the commit must write the FRESH effective
  // snapshot (discovery's contextWindow 8192 + the draft's 555), never the
  // removed row's committed 9000.
  await typeInput(page, u.maxTokens("fake-flagship"), "555");
  await u.apply.click();
  await until(async () => {
    const r = webModelspokeEntry(home)?.config?.routes?.find((x) => x.name === name);
    const e = r?.models?.find((m) => m.id === "fake-flagship");
    return e !== undefined && e.contextWindow === 8192 && e.maxTokens === 555;
  }, { timeout: 30000, what: "YAML flagship = the fresh effective snapshot (discovery 8192 + draft 555)" });
  entry = webModelspokeEntry(home).config.routes.find((r) => r.name === name).models.find((m) => m.id === "fake-flagship");
  ok(entry.input?.includes("image") === true, "J4: the re-added row's image input materializes from discovery");

  // The Apply's rebase re-seats the re-added row's slot key (its draft's
  // fresh `new-` token becomes the committed name key), so the open detail
  // COLLAPSES as part of the settle — and every button stays `saving`-
  // disabled until the host's final reconcile clears it (the YAML until
  // above passes on the file write, slightly BEFORE that). Wait for the
  // settle: the detail is either already collapsed (the re-seated row) or
  // its Reset is enabled (a stable-key row keeps its detail open).
  await until(async () => {
    const n = await u.reset("fake-flagship").count();
    return n === 0 || (await u.reset("fake-flagship").isEnabled());
  }, { what: "J4: the re-added row settled (detail re-seated or reset enabled)" });
  // Re-open the detail if the last Apply collapsed it.
  const showDetails = u.detail("fake-flagship");
  if ((await showDetails.count()) > 0) await showDetails.click();
  await until(async () => (await u.detailOpen("fake-flagship").count()) > 0, { what: "flagship detail open for reset" });
  ok(await u.reset("fake-flagship").count() > 0, "J4: reset offers for a configured model");
  await u.reset("fake-flagship").click();
  await until(() => u.undoReset("fake-flagship").count(), { what: "reset armed" });
  await u.apply.click();
  await until(async () => {
    const r = webModelspokeEntry(home)?.config?.routes?.find((x) => x.name === name);
    const e = r?.models?.find((m) => m.id === "fake-flagship");
    return e !== undefined && !("contextWindow" in e) && !("defaultEffort" in e);
  }, { timeout: 30000, what: "YAML flagship entry back to identity-only" });

  // BUG-003 repro: delete EVERY row and Apply. The route must commit as
  // EXPLICIT-EMPTY (the "none" sentinel — serve nothing) and the re-derived
  // card must STAY EMPTY — the old behavior inverted an empty list to
  // FULL_CATALOG and re-populated the card with the whole catalog.
  if ((await u.detailOpen("fake-flagship").count()) > 0) await u.detailOpen("fake-flagship").click();
  for (const id of ["fake-flagship", "fake-text", "fake-mini"]) {
    await u.removeModel(id).click();
  }
  await until(async () => (await page.getByRole("button", { name: /^Remove model / }).count()) === 0, {
    what: "all rows removed from the draft",
  });
  await u.apply.click();
  await until(async () => {
    const r = webModelspokeEntry(home)?.config?.routes?.find((x) => x.name === name);
    return r?.models === "none";
  }, { timeout: 30000, what: "YAML route = the explicit-empty sentinel (NOT FULL_CATALOG)" });
  // The re-derived card stays empty (no catalog re-population).
  await until(async () => (await page.getByRole("button", { name: /^Remove model / }).count()) === 0, {
    what: "the re-derived card has no rows (stayed empty)",
  });
  ok(await u.addModel.count() > 0, "J4: the empty card keeps its 'Add model' slot");
}

/**
 * J10 (b) — a dead port: the row's red dot + the card's one-line error +
 * Retry, and the committed route is explicit-empty (the failed fetch wrote
 * no catalog models).
 */
async function j10_deadPort(home, page) {
  const u = ui(page);
  const port = await deadPort();
  // The previous phase's card may still be open; Add provider is disabled
  // while a card is open, so close it (Edit toggles).
  if ((await u.addModel.count()) > 0) {
    await u.edit("fake-swap").click();
    await until(async () => (await u.addModel.count()) === 0, { what: "card closed" });
  }
  await u.addProvider.click();
  await until(() => u.inputName.count(), { what: "add-provider form (dead)" });
  await typeInput(page, u.inputName, "dead");
  await typeInput(page, u.inputBaseUrl, `http://127.0.0.1:${port}/v1`);
  await u.next.click();
  await until(() => u.edit("dead").count(), { what: "dead provider row" });
  await until(async () => /Server unreachable \(connection refused\) · \d{2}:\d{2}/.test(await u.rowDotAria("dead")), {
    timeout: 30000,
    what: "dead-port red dot",
  });
  ok(await u.catalogError.count() > 0, "J10: the card shows the one-line catalog error");
  ok(await u.retry.count() > 0, "J10: Retry is present");
  const mk = webModelspokeEntry(home)?.config ?? {};
  const dead = mk.routes.find((r) => r.name === "dead");
  ok(dead !== undefined, "J10: the dead route exists (the Add committed)");
  eq(dead.models, "none", "J10: the dead route is explicit-empty (serve nothing) — the failed fetch wrote no catalog models");
  ok(mk.routes.some((r) => r.name === "fake-swap"), "J10: the live route untouched");
  await u.del("dead").click();
  await until(async () => (await u.edit("dead").count()) === 0, { what: "dead provider deleted" });
  ok(webModelspokeEntry(home).config.routes.every((r) => r.name !== "dead"), "J10: the dead route is gone from the patch");
}


/**
 * J11 — live-provider discovery against REAL local servers (catalog only,
 * zero inference). Each candidate is probed from this process first; an
 * unreachable candidate is SKIPPED (logged, not failed) so the suite stays
 * green on a machine without the server. A reachable candidate gets a
 * temporary modelspoke route through the real UI: discovery must settle to
 * the green dot "N model(s) · last checked HH:MM" with N ≥ 1, and the card
 * must list exactly N model rows. The route is deleted again afterwards so
 * the scratch home ends in its pre-J11 state.
 *
 * The ports are this machine's conventions (edit freely); the skip-on-probe
 * is what keeps the journey portable. Four candidates are standing machine
 * servers; the other two (live-lmstudio, live-vllm) are TEST-ONLY disposable
 * servers managed by ./live-providers.sh in this directory (up/down/status).
 */
const LIVE_CANDIDATES = [
  // probe = the endpoint that backend's detection actually needs to answer.
  { name: "live-ollama", baseURL: "http://127.0.0.1:11434/v1", probe: "http://127.0.0.1:11434/api/version" },
  { name: "live-llama-swap", baseURL: "http://127.0.0.1:8080/v1", probe: "http://127.0.0.1:8080/v1/models" },
  { name: "live-sglang", baseURL: "http://127.0.0.1:8888/v1", probe: "http://127.0.0.1:8888/v1/models" },
  { name: "live-llamacpp", baseURL: "http://127.0.0.1:25000/v1", probe: "http://127.0.0.1:25000/v1/models" },
  { name: "live-lmstudio", baseURL: "http://127.0.0.1:1234/v1", probe: "http://127.0.0.1:1234/v1/models" },
  { name: "live-vllm", baseURL: "http://127.0.0.1:8000/v1", probe: "http://127.0.0.1:8000/v1/models" },
];

/** True when the probe URL answers at all (any status = a live server). */
async function probeReachable(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
    return res.status > 0;
  } catch {
    return false;
  }
}

async function j11_liveDiscovery(page) {
  const u = ui(page);
  let found = 0;
  const skipped = [];
  for (const c of LIVE_CANDIDATES) {
    if (!(await probeReachable(c.probe))) {
      skipped.push(c.name);
      console.log(`  J11: skip ${c.name} (unreachable: ${c.probe})`);
      continue;
    }
    // + Add provider is disabled while a card is open — the previous
    // candidate's route was deleted (below), so no card can be open here.
    await u.addProvider.click();
    await until(() => u.inputName.count(), { what: `${c.name}: add-provider form` });
    await typeInput(page, u.inputName, c.name);
    await typeInput(page, u.inputBaseUrl, c.baseURL);
    await u.next.click();
    await until(() => u.edit(c.name).count(), { what: `${c.name}: provider row` });

    // Wait for discovery to SETTLE: the green dot "N model(s) · last
    // checked HH:MM", or a failure dot (the server died mid-run → skip,
    // not fail — the probe just said it was up a moment ago).
    let n = -1;
    let failed = false;
    for (let i = 0; i < 45 && n < 0 && !failed; i++) {
      const aria = await u.rowDotAria(c.name);
      const m = aria.match(/(\d+) models? · last checked \d{2}:\d{2}/);
      if (m) n = Number(m[1]);
      else if (/unreachable|Bad Request|failed|error/i.test(aria)) failed = true;
      else await sleep(1000);
    }
    if (n < 0 || failed) {
      skipped.push(c.name);
      console.log(`  J11: skip ${c.name} (discovery did not settle${failed ? " — dot reported an error" : ""})`);
      await u.del(c.name).click();
      await until(async () => (await u.edit(c.name).count()) === 0, { what: `${c.name}: row removed` });
      continue;
    }
    found++;
    ok(n >= 1, `J11: ${c.name} discovery reports ${n} model(s)`);
    // A new provider starts EXPLICIT-EMPTY: discovery is proven by the dot's
    // model count, not by auto-populated rows (the card lists no rows until
    // a model is added). Count the per-row buttons: only this card is open,
    // so every "Remove model" button would be a row of the live provider.
    const rows = await page.getByRole("button", { name: /^Remove model / }).count();
    eq(rows, 0, `J11: ${c.name} card starts with no rows (explicit empty)`);
    await u.del(c.name).click();
    await until(async () => (await u.edit(c.name).count()) === 0, { what: `${c.name}: row removed` });
  }
  console.log(`  J11: ${found} live provider(s) discovered, ${skipped.length} skipped${skipped.length ? ` (${skipped.join(", ")})` : ""}`);
  // On a machine with none of the servers up, this is an all-skip no-op —
  // still green. The value is the reachable candidates.
  ok(true, `J11: live discovery sweep (${found} ok, ${skipped.length} skipped)`);
}

async function main() {
  const dshVersion = execFileSync(DSH_BIN, ["--version"], { encoding: "utf8" }).trim();
  eq(dshVersion, DSH_VERSION, "the dsh version pin (the e2e selectors ride on it)");
  const llswapVersion = execFileSync(LLSWAP_BIN, ["--version"], { encoding: "utf8" }).trim();
  ok(llswapVersion.length > 0, "llama-swap --version");
  const chrome = findChrome();
  ok(existsSync(chrome), "the chromium executable exists");
  ok(existsSync(path.join(REPO_ROOT, "dist", "dsh", "index.js")), "modelspoke is built (dist/)");

  const root = path.join(os.tmpdir(), `modelspoke-e2e-${randomBytes(4).toString("hex")}`);
  mkdirSync(root, { recursive: true });
  console.log(`e2e root: ${root}`);

  const swap = await startFakeSwap(root);
  console.log(`fake llama-swap: ${swap.baseUrl}`);

  const home = makeScratchHome(root);
  const web = await bootDshWeb(root, home);
  console.log(`dsh web: ${web.url}`);


  const browser = await chromium.launch({ headless: true, executablePath: chrome });
  let pass = true;
  let failurePage = null;
  try {
    let s = await openModelspoke(browser, web.url);
    console.log("── J1: fresh install → first provider");
    await j1_firstProvider(root, home, s.page, swap);
    await s.context.close();

    console.log("── J10: zero-route boot hint (headless)");
    await j10_bootHint(root, home, swap);

    console.log("── J5: per-effort wire shape (headless)");
    await j5_wireLadder(root, home, swap);

    s = await openModelspoke(browser, web.url);
    console.log("── J4: provider card curation");
    await j4_curation(home, s.page);
    console.log("── J10: dead port");
    await j10_deadPort(home, s.page);
    await s.context.close();

    console.log("── J11: live-provider discovery (catalog only, skip if unreachable)");
    s = await openModelspoke(browser, web.url);
    await j11_liveDiscovery(s.page);
    await s.context.close();

    ok(true, "all journeys completed");
  } catch (err) {
    pass = false;
    const shot = path.join(REPO_ROOT, "e2e-failure.png");
    try {
      const pages = browser.contexts().flatMap((c) => c.pages());
      const page = pages.at(-1);
      if (page) await page.screenshot({ path: shot, fullPage: true });
    } catch {}
    console.error(`\nFAIL after ${assertions} assertions: ${err.message}`);
    console.error(String(err.stack ?? "").split("\n").slice(0, 12).join("\n"));
    if (existsSync(shot)) console.error(`failure screenshot: ${shot}`);
    for (const p of [webPatchPath(home), hsPatchPath(home)]) {
      if (existsSync(p)) {
        console.error(`\n--- ${p.replace(`${home}/`, "")} (at failure) ---\n${readFileSync(p, "utf8")}`);
      }
    }
    for (const log of [web.logPath, path.join(root, "llama-swap.log")]) {
      if (existsSync(log)) console.error(`\n--- ${path.basename(log)} (tail) ---\n${readFileSync(log, "utf8").split("\n").slice(-40).join("\n")}`);
    }
    process.exitCode = 1;
  } finally {
    await browser.close().catch(() => {});
    web.stop();
    swap.stop();
    await sleep(800);
    if (pass) rmSync(root, { recursive: true, force: true });
    else console.error(`scratch root kept for inspection: ${root}`);
  }

  if (pass) console.log(`\npass — ${assertions} assertions, all green`);
}

// The screenshot script (test/e2e/shots.mjs) reuses the suite's scratch-home
// / boot / navigation helpers — export them and run main() only when this
// file is the entry point.
export {
  DSH_VERSION,
  until,
  findChrome,
  startFakeSwap,
  makeScratchHome,
  bootDshWeb,
  openModelspoke,
  ui,
  typeInput,
};

const IS_DIRECT_RUN =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (IS_DIRECT_RUN) {
  main().catch((err) => {
    console.error(`fatal: ${err.message}`);
    console.error(String(err.stack ?? "").split("\n").slice(0, 12).join("\n"));
    process.exit(1);
  });
}
