/**
 * Docs screenshots for the current UI — the Modelspoke card on the sidebar
 * Plugins page's bundle detail, a model's open detail (context/maxTokens +
 * capabilities + the "Override effort map" opt-in, the map editor hidden by
 * default), and the map editor revealed by that opt-in (the runtime default
 * map's rows). The shots ride on dsh's own web UI, so a dsh bump can change
 * them — pinned via the shared DSH_VERSION guard.
 *
 * Usage: node test/e2e/shots.mjs (build modelspoke first — dist/ must exist).
 * Env: E2E_DSH, E2E_CHROME, E2E_LLSWAP_URL (a local llama-swap for a rich
 * catalog; falls back to the e2e fake swap when unreachable).
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { chromium } from "playwright-core";
import {
  DSH_VERSION,
  until,
  findChrome,
  startFakeSwap,
  makeScratchHome,
  bootDshWeb,
  openModelspoke,
  ui,
  typeInput,
} from "./e2e.test.mjs";

const REPO_ROOT = path.resolve(fileURLToPath(import.meta.url), "..", "..", "..");
const SCREENSHOT_DIR = path.join(REPO_ROOT, "docs", "screenshots");
const PROVIDER_NAME = "llama-swap";
const LLSWAP_URL = process.env.E2E_LLSWAP_URL || "http://127.0.0.1:8080/v1";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const dshVersion = execFileSync(process.env.E2E_DSH || "dsh", ["--version"], {
    encoding: "utf8",
  }).trim();
  if (dshVersion !== DSH_VERSION) {
    throw new Error(`dsh version mismatch: ${dshVersion} (shots pinned to ${DSH_VERSION})`);
  }
  if (!existsSync(path.join(REPO_ROOT, "dist", "dsh", "index.js"))) {
    throw new Error("modelspoke is not built (dist/) — run the build first");
  }
  const chrome = findChrome();

  const root = path.join(os.tmpdir(), `modelspoke-shots-${randomBytes(4).toString("hex")}`);
  mkdirSync(root, { recursive: true });
  const home = makeScratchHome(root);

  // The live llama-swap (real model names, rich metadata) when reachable,
  // else the e2e fake swap (deterministic, three models).
  let swap = null;
  let catalog = await fetch(`${LLSWAP_URL}/models`)
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null);
  let baseUrl;
  if (catalog?.data?.length) {
    baseUrl = LLSWAP_URL;
    console.log(`live llama-swap: ${LLSWAP_URL} (${catalog.data.length} models)`);
  } else {
    swap = await startFakeSwap(root);
    baseUrl = swap.baseUrl;
    catalog = await fetch(`${baseUrl}/models`).then((r) => r.json());
    console.log(`live llama-swap unreachable — fake swap: ${baseUrl} (${catalog.data.length} models)`);
  }
  // The detail shot: a model with a thinkingLevelMap (rich detail:
  // context/maxTokens + capabilities + the override opt-in). Prefer the
  // qwen3.8 family — the flagship preset fills context/maxTokens and image
  // input, so the shot shows a fully-seeded detail.
  const flagship =
    catalog.data.find((m) => /qwen3[._-]?8/.test(m.id))?.id ??
    catalog.data.find((m) => m.meta?.llamaswap?.thinkingLevelMap)?.id ??
    catalog.data[0].id;
  // The section shot: up to three rows — the featured model plus the other
  // map-bearing ones (a fresh provider starts explicit-empty, so the rows
  // exist only after the user adds them).
  const withMaps = catalog.data
    .filter((m) => m.meta?.llamaswap?.thinkingLevelMap)
    .map((m) => m.id);
  const picks = [...new Set([flagship, ...withMaps, ...catalog.data.map((m) => m.id)])].slice(0, 3);
  console.log(`detail shot on ${flagship}; section rows: ${picks.join(", ")}`);

  const web = await bootDshWeb(root, home);
  console.log(`dsh web: ${web.url}`);

  const browser = await chromium.launch({ headless: true, executablePath: chrome });
  try {
    const s = await openModelspoke(browser, web.url);
    const u = ui(s.page);
    await u.addProvider.click();
    await until(() => u.inputName.count(), { what: "add-provider form" });
    await typeInput(s.page, u.inputName, PROVIDER_NAME);
    await typeInput(s.page, u.inputBaseUrl, baseUrl);
    await u.next.click();
    await until(() => u.edit(PROVIDER_NAME).count(), { what: "provider row" });
    await until(async () => /models · last checked/.test(await u.rowDotAria(PROVIDER_NAME)), {
      timeout: 30000,
      what: "catalog fetch (green dot)",
    });
    // A fresh provider starts explicit-empty — add the rows the shots show
    // (the add-model idiom from the suite: wire id, then the name).
    for (const id of picks) {
      await s.page.getByRole("button", { name: "Add model" }).click();
      const idInput = s.page.locator('input[aria-label^="Model wire id for"]').last();
      await until(() => idInput.count(), { what: `new row id input for ${id}` });
      await typeInput(s.page, idInput, id);
      await s.page.keyboard.press("Enter");
      await s.page.waitForTimeout(300);
      const nameInput = s.page.locator('input[aria-label^="Model name for"]').last();
      await typeInput(s.page, nameInput, id);
      await s.page.waitForTimeout(300);
      await until(
        () => s.page.getByRole("button", { name: `Remove model ${id}` }).count(),
        { what: `row ${id} present` },
      );
    }
    await sleep(1500);
    // Frame the shot at the bundle header (the "Modelspoke" title row) —
    // the editor below is tall, and a card-anchored scroll pushes the
    // header out of the pane.
    await s.page.evaluate(() => {
      const headings = [...document.querySelectorAll("h3")];
      headings.find((h) => (h.textContent || "").trim() === "Modelspoke")?.scrollIntoView({
        block: "start",
      });
    });
    await sleep(500);
    const p1 = path.join(SCREENSHOT_DIR, "modelspoke-01-section.png");
    await s.page.screenshot({ path: p1 });
    console.log(`shot 1 → ${p1}`);

    await u.detail(flagship).click();
    await until(() => u.contextWindow(flagship).count(), { what: "model detail" });
    // Frame on the detail itself: the default-effort select anchors at the
    // viewport bottom, so fields + capabilities + the override opt-in + the
    // default effort all fit in frame.
    await s.page.evaluate(() => {
      document.querySelector('select[aria-label^="Default effort for"]')?.scrollIntoView({
        block: "end",
      });
    });
    await sleep(800);
    const p2 = path.join(SCREENSHOT_DIR, "modelspoke-02-detail.png");
    await s.page.screenshot({ path: p2 });
    console.log(`shot 2 → ${p2}`);

    // Shot 3: the map editor revealed by the "Override effort map" opt-in —
    // seeded from the runtime default map (the discovered rows).
    await s.page.getByRole("checkbox", { name: `Override the effort map for ${flagship}` }).check();
    await until(() => u.thinkRow(flagship, 1).count(), { what: "the revealed map editor" });
    await s.page.evaluate(() => {
      document.querySelector('select[aria-label^="Default effort for"]')?.scrollIntoView({
        block: "end",
      });
    });
    await sleep(800);
    const p3 = path.join(SCREENSHOT_DIR, "modelspoke-03-override.png");
    await s.page.screenshot({ path: p3 });
    console.log(`shot 3 → ${p3}`);

    console.log("done — inspect the shots before committing");
  } finally {
    await browser.close().catch(() => {});
    web.stop();
    swap?.stop();
    await sleep(800);
    rmSync(root, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(`fatal: ${err.message}`);
  process.exit(1);
});
