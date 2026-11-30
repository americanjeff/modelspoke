[![npm version](https://img.shields.io/npm/v/modelspoke)](https://www.npmjs.com/package/modelspoke)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

# <img src="assets/logo/modelspoke-icon-inline.svg" height="24" alt="modelspoke icon"> modelspoke

English | [中文](README.zh.md)

A plugin for DeepSeek Harness for managing connections to local, OpenAI-compatible model servers.
The stock dsh custom-provider setup covers the basics — a setup form, model-list discovery, and
per-model fields for context window, max output tokens, image input, and reasoning effort. What it
doesn't read from the server is the capability data behind those fields: its fetch parses the
generic listing shapes only, and local servers publish theirs in server-specific forms —
llama-swap's capability blocks, Ollama's API extensions, llama.cpp `/props`, LM Studio's
enumerated effort list. Modelspoke reads those, fills the rest from bundled presets, and keeps
the result editable in a settings card or the config file.

## Features

**First-class llama-swap and Ollama support**

The router llama-swap is highly recommended for local model hoarders since it can serve as a source of truth for model capabilities across harnesses. modelspoke understands the capability data that llama-swap adds to its extended OpenAI-compatible endpoint. Capability discovery also supports Ollama's API extensions.

**Presets for common models**

To help out with endpoints that don't have full capability discovery (e.g. llama-server, vLLM, sglang) modelspoke includes a table of capabilities for common base models to use in initial configuration.

**Full-featured setup UI**

Setup is easy to use and covers all the day-to-day fields (the deep template-contract fields — `compat` — stay hand-edited in the file). Allows for overriding presets and discovered capabilities and maintaining multiple setting profiles of the same underlying model.

**Reasoning effort levels**

The stock setup lets you declare reasoning levels by hand, one model at a time. Modelspoke can discover the supported effort levels from the server — LM Studio's enumerated per-model list, llama.cpp's chat-template probe, Ollama's capability flags, llama-swap's authored metadata — and allows customizing the map from the UI effort setting to the model supported setting. The map is hidden by default behind an **Override effort map** checkbox — the runtime default map (discovered from the server, else the preset) supplies the levels, and checking the box reveals the editor seeded from it; rows the wire ignores are pinned to their level (`off → off`). The runtime default map is also **collapsed to the closest correspondence**: the session effort menu offers one UI level per distinct model value (the level that spells the model value, when the map carries it), so duplicate-behavior choices never appear — and the editor's seed is that same collapsed map, with the full level vocabulary still available for filling in the rest.

**Image input**

The model list the stock setup fetches carries no modality information, so image input is another field to know and set by hand. Modelspoke can discover image input capability or allow you to specify it. dsh renders the `read_image` tool's inline results in session chat natively — modelspoke's role is surfacing which models accept images at all.

## Installation & setup

Prerequisite: dsh **0.1.7** or newer (e2e-verified against the 0.2.1 line) with the
`dsh plugin` command.

1. **Install:** dsh installs plugins with a tool called pnpm. If you don't
   have it yet, install it first:

   ```console
   npm install --global pnpm
   ```

   Then one command for each profile where you will use local models:

   ```console
   dsh plugin --profile web add modelspoke
   dsh plugin --profile headless add modelspoke
   ```

2. **Restart dsh if it is running**, so it picks up the plugin.

3. **Open the Modelspoke settings card.** In the dsh web UI, select
   **Plugins** in the left sidebar, open the **modelspoke** row in the
   Installed group — the Modelspoke card renders on its bundle detail
   page, then **+ Add provider**:

   ![Settings → Plugins → Modelspoke card — the provider row and the provider card](docs/screenshots/modelspoke-01-section.png)

4. **Point it at your server.** Set the provider's name, its base URL, the
   *environment variable name* holding the API key (omit for keyless local
   servers — no auth header is sent in that case) — then commit with the
   card's **Apply** button. The row's status dot goes green once the model
   fetch succeeds.

5. **Configure per model where you want to.** Expanding a provider fetches
   its model list; each model row has a chevron that opens an editable
   detail (context window, max output tokens, image input, reasoning
   effort, default effort — the effort map itself sits behind the detail's
   **Override effort map** checkbox, hidden by default):

   ![A model's editable detail inside the provider card](docs/screenshots/modelspoke-02-detail.png)

   The model list is the curation — a model is addressable by the agent
   only while it is in the list; clearing a detail field releases that
   field back down the resolution chain. Checking **Override effort map**
   reveals the effort map editor, seeded from the runtime default map —
   collapsed to the closest correspondence (one UI level per distinct
   model value, so the session menu never offers duplicate-behavior
   choices) — rows the wire ignores are pinned to their level and not
   settable:

   ![The effort map editor revealed by the Override effort map opt-in](docs/screenshots/modelspoke-03-override.png)

## Appendix

- [docs/usage.md](docs/usage.md) — using modelspoke after install: the
  resolution chain, the per-model detail, nothink models, images, and the
  profile patch configuration shape
- [docs/preset-authoring.md](docs/preset-authoring.md) — authoring a model
  preset from the template in the artifact (the `preset-draft` /
  `drift-check` workflow)
- [docs/llama-swap-setup.md](docs/llama-swap-setup.md) — the minimal
  llama-swap setup, and how modelspoke reads llama-swap's extended endpoint
- [docs/design.md](docs/design.md) — architecture and decisions
- [docs/provider-details.md](docs/provider-details.md) — the provider
  reference: why the five backends, where each capability value comes from,
  per-provider quirks
- [docs/dsh-plugin-guidance.md](docs/dsh-plugin-guidance.md) — integrating
  with dsh: the adapter registration contract, the web-UI half, settings
  writes, and the read_image tool-view history
