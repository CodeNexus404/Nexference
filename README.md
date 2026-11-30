<div align="center">

<img src="nexference-mark.svg" alt="Nexference logo" width="88" height="88" />

# Nexference

**Local-first AI provider and client management workspace**

Discover providers, manage models, configure supported AI clients, run a local Anthropic-compatible proxy for Claude Code, and keep configuration changes safe — all from one local dashboard.

[![Version](https://img.shields.io/badge/version-2.4.0-0ea5e9)](package.json)
[![Node.js](https://img.shields.io/badge/Node.js-20%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![Express](https://img.shields.io/badge/Express-5.x-000000?logo=express&logoColor=white)](https://expressjs.com)
[![JavaScript](https://img.shields.io/badge/Vanilla-JS%20ES%20Modules-F7DF1E?logo=javascript&logoColor=black)](https://developer.mozilla.org/en-US/docs/Web/JavaScript)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

</div>

![Nexference dashboard](docs/screenshots/01-dashboard.png)

## Overview

Nexference v2.4.0 is a local-first AI provider and client management workspace built with Node.js, Express, and vanilla JavaScript ES modules. It runs as a local web app and brings together provider discovery, curated/adopted/custom provider management, model exploration, execution, local runtime awareness, supported client configuration, a local Anthropic-compatible proxy, fallback workflows, and environment visibility.

The project is intentionally scoped around two principles:

- **Honesty over marketing claims:** provider status, integration behavior, and compatibility are distinguished from metadata-only records.
- **Local-first control:** provider and workspace state stays on the local machine, while the proxy session is kept in server memory and supported configuration writes use backup and verification safeguards.

> This README reflects the current repository state. Nexference is an evolving portfolio project; implemented, partial, and planned behavior are called out separately.

## Project Overview

At a high level, the browser UI talks to a local Express API. That API coordinates provider registries, discovery services, model/intelligence endpoints, execution routes, local runtime checks, client configuration stores, and the local proxy. Upstream AI providers are contacted by the server, while Claude Code or other supported clients interact with local endpoints and generated configuration.

## Project Status

| Area | Status in v2.4.0 |
|---|---|
| Provider discovery and provenance | Implemented |
| Curated/adopted/custom provider management | Implemented |
| Model catalogue and provider intelligence | Implemented, dependent on upstream endpoints and parsers |
| Unified execution gateway | Implemented for supported routes/capabilities |
| Local Anthropic-compatible proxy | Implemented for supported OpenAI-compatible/Gemini-provider paths |
| Fallback and recovery | Implemented in the dashboard workflow; active monitoring depends on an open tab |
| Local runtime management | Detection and configuration assistance where supported |
| Claude Code configuration | Managed flow implemented for `~/.claude/settings.json` |
| Other client configuration | Mixed assisted/manual/detection-only support |
| Automated test suite / CI | Not present in this repository |
## Key Features

| Area | What it does | User benefit |
|---|---|---|
| **Ecosystem discovery** | Discovers provider records from configured/implemented sources and normalizes them into inspectable records. | See where provider information came from before adopting it. |
| **Provider registries** | Works with curated providers, adopted/discovered dynamic providers, and user-created custom providers. | Manage different provider origins in one workspace. |
| **Model catalogue & intelligence** | Fetches/caches model data, classifies model availability/pricing signals where available, and exposes provider/model intelligence. | Compare models with more context and fewer guesswork labels. |
| **Unified execution** | Routes execution through the server-side execution gateway/adapters where supported. | Use one execution path instead of provider-specific UI logic. |
| **Local proxy for Claude Code** | Exposes a loopback Anthropic-compatible endpoint and translates requests to supported upstream provider dialects. | Use supported OpenAI-compatible/Gemini-provider paths from Claude Code without writing provider keys to Claude settings. |
| **Fallback & recovery** | Client-side fallback monitoring with per-client plans, tiered fallback, cooldown/fail thresholds, and auto-revert behavior (while dashboard is open). | Reduce manual recovery during provider/model failures. |
| **Local runtime management** | Detects local runtimes/models and exposes runtime-aware configuration paths. | Use local AI tools alongside cloud providers. |
| **Client registry & configuration** | Detects registered clients and provides capability-aware configuration flows. | Understand what Nexference can configure automatically vs. manually. |
| **Configuration safety** | Preview/diff, backup, atomic write, and verification/re-read for supported config writes, with proxy-disconnect restore and manually initiated backup restore. | Reduce risk when changing client config files. |
| **Workspace observability** | Environment health, activity, intelligence, topology, playground, and backup views. | Inspect what the system knows and what it changed. |
| **Workspace portability** | Export/import profiles or versioned workspace backups with preview, conflict handling, and recovery journaling. | Move selected workspace data between browsers/machines without transferring credentials. |

## Workspace Portability

Workspace Portability is available under **Settings → Configuration Profiles** and **Settings → Workspace Backup**. It lets you export selected workspace data as JSON and import it into another browser or machine after a read-only preview. It is useful for manual migration, backup, and reconstruction of provider/profile references without transferring credentials.

### Supported export and import capabilities

- **Profiles:** export one profile (`nexference-profile` v1) or a bundle (`nexference-profile-bundle` v2); import single, bundle, or legacy raw profile files.
- **Workspace backup:** export schema `1` JSON (`nexference-workspace-backup`) containing custom/adopted providers, safe model lists, allowlisted gateway settings, and profiles.
- **Workspace import:** strict validation, conflict detection, preview/confirmation, provider import through `POST /api/provider-import`, then gateway restoration and profile saving.
- **Restoration:** uses provider IDs actually returned by the backend; profiles are saved only and are not automatically applied.
- **Recovery:** interrupted imports are journaled in browser storage and can be inspected, retried, or rolled back for browser-local snapshots after explicit confirmation.

### Import modes

| Behavior | Skip Existing | Import as New Copy |
|---|---|---|
| Existing IDs | Preserved | New IDs generated |
| Conflicting providers | Skipped | Imported as copies |
| Existing records overwritten | No | No |
| References | Existing/imported mappings | Remapped to copied IDs |

## Screenshots

All screenshots below are from `docs/screenshots/` and reflect captured workspace states.

### Workspace & discovery

| Dashboard | Ecosystem discovery |
|---|---|
| ![Dashboard workspace showing health, providers, and quick actions](docs/screenshots/01-dashboard.png) | ![Ecosystem discovery view showing provider discovery sources and records](docs/screenshots/02-ecosystem-discovery.png) |
| *Main workspace with environment/provider visibility and quick navigation.* | *Discovery-oriented view for inspecting provider sources and ecosystem records.* |

### Providers & models

| Provider details | Cloud providers |
|---|---|
| ![Provider details modal with provider metadata and actions](docs/screenshots/03-provider-details.png) | ![Cloud providers grid with curated and managed providers](docs/screenshots/04-cloud-providers.png) |
| *Provider-level details, status, and available actions.* | *Cloud provider catalogue with registry/filter-oriented management.* |

| Custom providers | Playground |
|---|---|
| ![Custom providers view for user-created provider records](docs/screenshots/05-custom-providers.png) | ![Playground view for testing model execution](docs/screenshots/08-playground.png) |
| *User-created/custom provider management.* | *Execution/playground surface for model testing and comparison workflows.* |

### Configuration & safety

| Configuration workspace | Configuration diff |
|---|---|
| ![Configuration workspace for client/provider setup](docs/screenshots/06-configuration-workspace.png) | ![Configuration diff preview before applying changes](docs/screenshots/11-configuration-diff.png) |
| *Guided configuration workspace for supported client setup.* | *Review changes before applying them to a supported config target.* |

| Fallback system | Intelligence center |
|---|---|
| ![Fallback system configuration and monitoring UI](docs/screenshots/07-fallback-system.png) | ![Intelligence center with provider/model insights](docs/screenshots/09-intelligence-center.png) |
| *Fallback plan/tier management and recovery controls.* | *Provider/model intelligence and monitoring-oriented insights.* |

### Clients

| Client registry |
|---|
| ![Client registry showing detected and supported AI clients](docs/screenshots/10-client-registry.png) |
| *Registered clients with capability-aware support/detection status.* |

## Architecture Overview

Nexference is a local web app served by an Express server. The frontend is static ES-module JavaScript under `public/`; backend services and routes live under `src/server/`.

```mermaid
flowchart LR
    U["Browser<br/>localhost:3000"] --> FE["Frontend<br/>Vanilla JS ES modules"]
    FE --> API["Express API<br/>src/server/index.js + routes"]

    API --> DISC["Provider Discovery<br/>Ecosystem and provenance"]
    API --> REG["Provider Registry<br/>Curated, dynamic, custom"]
    API --> MODELS["Model Catalogue<br/>Intelligence services"]
    API --> EXEC["Unified Execution<br/>Gateway and adapters"]
    API --> PROXY["Local Proxy<br/>Anthropic-compatible /v1/messages"]
    API --> CFG["Client Configuration<br/>Preview, backup, write, verify"]
    API --> RT["Local Runtime<br/>Detection and model access"]
    API --> HEALTH["Environment Health<br/>Activity and topology"]

    PROXY --> UP["Supported Upstream Provider<br/>OpenAI-compatible or Gemini path"]
    CFG --> FILES["Supported Client Config Files<br/>with backups"]
    EXEC --> BRIDGES["Legacy, integration, runtime bridges"]
```

### Key implementation areas

- **Server entry**: `server.js` starts `src/server/index.js`.
- **API/routes**: `src/server/routes/*` (config, providers, custom providers, ecosystem, execution, local proxy, health, etc.).
- **Provider/model services**: `src/server/providers/*`, `src/server/models/*`, `src/server/execution/*`.
- **Local proxy**: `src/server/proxy/proxyRouter.js`, `proxyStore.js`, `anthropicCodec.js`.
- **Config safety**: `src/server/config/*` (settings/backup/config services and client-specific stores).
- **Frontend UI**: `public/index.html`, `public/src/ui/*`, `public/src/components/*`.

### Workspace portability workflow

```text
Export → Parse → Validate → Plan → Preview → Confirm → Provider Import → Gateway Restore → Profile Restore → Verify → Recovery Journal
```

The recovery journal is created before writes and updated at each stage; it is not only a final summary. Parsing, validation, and planning are pure browser-side steps. Provider writes happen on the server, while gateway and profile writes use narrow browser-local snapshots. The full import is not atomic across those boundaries.

### Workspace portability modules

| Module | Responsibility |
|---|---|
| `public/src/core/profilePortability.js` | Strict profile validation, single/bundle/legacy parsing, skip/copy planning, and export builders. |
| `public/src/core/workspaceExport.js` | Builds the allowlisted workspace backup, summary, and export filename. |
| `public/src/core/workspaceImport.js` | Validates backups, detects conflicts, plans skip/copy modes, and emits structured warnings. |
| `src/server/providers/providerImportService.js` | Revalidates requests, rebuilds provider records, writes stores, verifies persisted values, and compensates on failure. |
| `public/src/core/gatewayRestore.js` | Restores allowlisted gateway keys from a snapshot and verifies the result. |
| `public/src/core/profileRestore.js` | Saves profiles only, remaps references, and never applies a profile. |
| `public/src/core/workspaceRestore.js` | Orchestrates provider import → gateway restore → profile restore → verification using actual backend mappings. |
| `public/src/core/importRecovery.js` | Defines the recovery journal schema, states, transitions, limits, snapshots, and verified saves. |
| `public/src/core/workspaceRecovery.js` | Provides read-only inspection, confirmed rollback, Web Locks protection, and manual-backend limitation reporting. |
| `public/src/core/localStorageSnapshot.js` | Captures and restores only allowlisted browser keys, verifying restored values. |

The HTTP entry point is `src/server/routes/providerImport.js` (`POST /api/provider-import`). UI handlers live in `public/src/ui/app.js`; the backup panels are defined in `public/index.html`.

### Workspace portability data formats

- **Profile files:** single `nexference-profile` v1, bundle `nexference-profile-bundle` v2 (v1 accepted), or legacy raw profile objects.
- **Workspace backup:** `nexference-workspace-backup` schema `1` with `customProviders`, `adoptedProviders`, `gateway`, and `profiles` categories.
- **Gateway allowlist:** `gw_custom_format`, `gw_baseurl_<provider>`, `gw_model_<provider>`, and `gw_paid_<provider>`; `gw_key_*` is never read.
- **Provider import request:** `{ backup, mode, idMappings }`; mappings are allowed in copy mode only and use actual backend IDs for dependent restoration.
- **Recovery journal:** browser key `nx_workspace_recovery_v1`, schema `1`, with bounded entries for stages, statuses, mappings, and snapshots. Recovery tokens are consistency guards, not authentication secrets.

### Failure handling and concurrency

- Validation failures produce no planned writes.
- Provider import failure stops dependent gateway/profile restoration; partial provider imports are reported and may need manual reconciliation.
- Gateway and profile restoration restore recorded snapshots when a write or verification fails.
- Destructive recovery uses Web Locks with `ifAvailable: true`; missing, busy, or throwing locks fail closed.
- Recovery re-reads the journal, verifies the recovery token, and rechecks terminal state before committing. An invalid journal entry disables destructive recovery rather than risking partial actions.

## Technology Stack

| Layer | Technology | Notes |
|---|---|---|
| Runtime | Node.js | README badge targets Node 20+; verify your local Node version before running. |
| Server | Express 5 (`express@^5.1.0`) | Local HTTP server and API routes. |
| Frontend | Vanilla JavaScript (ES Modules), HTML, CSS | No React/Vue/TypeScript build pipeline in the repository. |
| Module system | ESM (`"type": "module"`) | Server and frontend modules use ES module syntax. |
| Storage | Local filesystem + browser localStorage | Config backups/files on disk; browser stores some workspace/provider UI state (never treat browser storage as a secret vault). |
| License | MIT | See [`LICENSE`](LICENSE). |

**Not claimed:** Docker setup, CI/CD pipelines, cloud deployment config, database server, TypeScript migration, or frontend framework build — unless added in the repository.

## Provider Integrations

Nexference separates **discovery**, **configuration/integration metadata**, and **execution**. A provider being discoverable does not mean it is fully configurable or executable in every client.

### Provider origins

- **Curated providers** — built-in provider records in the server/client registries.
- **Adopted/dynamic providers** — ecosystem/discovered providers that can be adopted into the managed workflow.
- **Custom providers** — user-created provider records stored locally by Nexference.

### Curated provider registry (server-side, verified in `src/server/providers/registry.js`)

| Provider | Format | Public model listing | Notes (from code) |
|---|---|---:|---|
| Agent Router | `anthropic` | Yes | Pricing endpoint configured. |
| AeroLink | `anthropic` | Yes | Public model endpoint behavior configured. |
| FreeModel | `anthropic` | Yes | Public model endpoint behavior configured. |
| OpenRouter | `openai` | Yes | OpenAI-compatible API format. |
| NVIDIA NIM | `openai` | No | Configured for keyed provider behavior. |
| Groq | `openai` | No | Excludes non-chat model classes from catalogue paths. |
| Gemini | `gemini` | No | Also declares an OpenAI-compatible surface for proxy/compat paths. |
| Cerebras | `openai` | No | Public model list API configured. |
| Orca Router | `openai` | Yes | Pricing endpoint configured. |
| Mistral | `openai` | No | Scrape/default-paid handling configured. |
| Hugging Face | `openai` | No | Router endpoint configured. |
| Chutes | `openai` | No | Public model list API configured. |
| TokenRouter | `openai` | No | Bearer-auth, pricing, and scrape behavior configured; OpenAI-compatible path is relevant to proxy compatibility. |

### Integration capabilities (verified direction)

- **Provider records** can include format, base URL, auth expectations, model listing strategy, and compatibility metadata.
- **Custom providers** support CRUD, validation, test-connection flows, duplicate checks, and lifecycle operations through server routes/services.
- **Execution support** is resolved by the execution gateway/capabilities layer; metadata-only or unsupported routes should be treated as non-executable until verified.

## Local Proxy and Claude Code Integration

The local proxy exists because Claude Code speaks the **Anthropic Messages API** shape, while many useful providers expose **OpenAI-compatible** (or Gemini-compatible) APIs. Nexference can act as a local translation hop.

### Actual flow

```text
Claude Code
  -> http://127.0.0.1:3000/v1/messages (Anthropic-compatible local endpoint)
  -> Nexference proxy/router + codec
  -> Supported upstream provider (OpenAI-compatible or configured Gemini-compatible path)
  -> Translated response/stream back to Anthropic-compatible shape
```

### Verified/implemented behavior (inspect `src/server/proxy/*`)

- **Loopback-only access**: proxy endpoints reject non-loopback requests (`127.0.0.1`, `::1`, localhost forms handled).
- **Proxy auth token required**: requests to `/v1/*` proxy endpoints require the generated proxy token (`x-api-key` or `Authorization: Bearer ...`), checked with constant-time comparison.
- **In-memory session state**: proxy store keeps token/upstream key/session details in memory only; it is not written to disk by the proxy store.
- **Upstream keys are not written to Claude settings by proxy design**: proxy flow is intended to avoid placing upstream provider API keys into `~/.claude/settings.json`.
- **Provider resolution**: supports dynamic/custom/curated provider IDs, including curated provider OpenAI-compatible surface where declared (e.g., Gemini `openaiCompat`).
- **Streaming/translation**: `anthropicCodec.js` handles request/response/stream translation and error mapping for supported paths.
- **Claude Code compatibility decision**: compatibility logic uses project compatibility helpers (including proxy-eligible OpenAI-compatible paths), not a naive “Anthropic format only” check.

### Important limitations

- **Not full Anthropic API compatibility**. The proxy implements the translation paths needed by the supported Claude Code workflow; do not assume every Anthropic API feature/edge case is supported.
- **Not every provider is proxy-compatible**. Compatibility depends on provider format, declared compatibility surface, credentials, and upstream behavior.
- **Session is ephemeral**. When Nexference stops/restarts, the armed in-memory proxy session/token is lost.
- **Do not expose the local service publicly**. It is designed for loopback/local use; exposing it to untrusted networks is unsafe.
- **Credentials still matter**. Upstream provider keys are supplied to Nexference for proxying; treat them as sensitive and avoid sharing logs/screenshots containing secrets.

## Fallback and Recovery System

Nexference includes a fallback model/plan concept in the UI/config workflow and client-side monitoring behavior. The README documents the behavior as implemented/represented in the current project state; validate in your environment before relying on it for critical workflows.

### Intended/implemented behavior

- **Per-client fallback plans**: primary + fallback tiers (UI/store supports multiple tiers; recent work targets up to 5 tiers).
- **Failure detection**: monitor/probe logic checks active provider/model health while the dashboard is open.
- **Cooldown/fail threshold**: configurable controls to avoid rapid flapping.
- **Auto-switch**: can move to next enabled tier after repeated real failures.
- **Primary-first recovery / auto-revert**: can probe primary and revert when healthy (when enabled).
- **Exhausted behavior**: if tiers fail, system can mark degraded/revert to primary according to plan logic.

### Honest limitations

- **No zero-downtime guarantee**. Fallback reduces disruption; it cannot guarantee uninterrupted model responses.
- **Dashboard-open monitoring**: client-side monitoring depends on an open Nexference tab/session; closing the dashboard stops active monitoring.
- **External config changes**: safety logic should avoid fighting manual/external changes; review pending changes before applying.
- **Provider/model-specific failures**: auth, rate limits, model removal, upstream outages, and unsupported request shapes may still fail.

## Local Runtime Management

Nexference includes local runtime awareness for developer workflows (e.g., Ollama/LM Studio style local model runtimes where detected/supported by the codebase).

- **Detection**: server-side environment/runtime services detect installed/local runtime signals.
- **Model visibility**: local model/runtime information can be surfaced in environment/intelligence views.
- **Configuration**: runtime-aware options are exposed where client adapters/capabilities allow.
- **Safety**: local runtime checks should be interpreted in context; cloud-only setups should not be treated as broken just because no local runtime is installed.

## Client Registry and Configuration

Client support is capability-driven. Nexference distinguishes detection, guidance, and actual config writing.

### Registered clients (verified in `src/server/clients/registry.js`)

| Client | Level | Support | Config path (as registered) | Nexference behavior |
|---|---:|---|---|---|
| Claude Code | 1 | Verified | `~/.claude/settings.json` | Full managed flow: read/generate/preview/backup/apply where supported. |
| OpenCode | 2 | Manual | `~/.config/opencode/opencode.json` | Assisted/manual support; capability exists in registry, but treat auto-write support as implementation-specific and verify in UI. |
| Codex CLI | 2 | Manual | `~/.codex/config.json` | Assisted/manual/cloud-oriented support; verify current write behavior before claiming full automation. |
| Antigravity CLI | 3 | Unsupported/Detection-oriented | `~/.gemini/antigravity-cli/settings.json` | Detection/catalog presence; configuration support coming soon. |
| Gemini CLI | 2 | Manual | `~/.gemini/settings.json` | Assisted guidance/manual flow. |
| Cursor | 3 | Unsupported | `~/.cursor/config.json` | Detection-only/catalog presence; no fabricated auto-config. |

> **Important:** The client registry contains capability metadata and notes. The UI may also mark some clients as “Coming soon”. Always trust the actual runtime behavior and capability checks over static marketing claims.

## Security and Configuration Safety

Nexference includes several safety mechanisms, but it is **not a security guarantee**.

### Implemented/verified safeguards

- **Local development default**: the app is intended for local use at `http://localhost:3000` and defaults to port `3000` (`src/server/index.js`). The proxy endpoints enforce loopback-only access; review the main server binding before exposing it on any untrusted network.
- **Proxy loopback guard**: rejects non-loopback proxy requests.
- **Proxy token auth**: constant-time token comparison for proxy requests.
- **In-memory proxy session**: the proxy store keeps its generated token and the upstream key supplied when arming the proxy in memory only; the proxy store does not persist them to disk. Provider keys entered in the UI are a separate, pre-existing browser-state concern documented below.
- **Config backups**: settings store creates Nexference-owned backups before overwriting existing Claude settings (`~/.nexference/backups/`).
- **Atomic write + verification**: settings writes use temp-file + rename and re-read/structural verification.
- **Secret redaction/safe rendering**: UI/services should avoid exposing raw secrets; do not paste keys into issues/screenshots.
- **Credential handling**: provider keys are used for requests/tests/proxy flows; avoid storing secrets in provider records.
- **Workspace portability data protection**: strict allowlists exclude API keys (`gw_key_*`), proxy tokens, environment secrets, runtime state, execution history, and raw Claude settings from exports. Portability imports do not overwrite existing credentials or write Claude settings.

### Configuration safety pipeline (supported config writes)

The intended safety model is:

```text
Preview -> Diff -> Backup -> Atomic Write -> Verified Re-read -> Abort on verification failure
```

This pipeline is most explicitly implemented for the Claude settings store and mirrored patterns exist for other config stores/services where present. A verification failure aborts the apply and leaves a timestamped backup available; it does **not** automatically roll back the already-renamed file. Restore can be initiated manually from the backup view, and the proxy flow restores the pre-proxy config when disconnected. Verify the exact path per client before assuming identical guarantees.

### Limitations / user warnings

- Do **not** expose Nexference or proxy endpoints to the public internet or untrusted LANs.
- Do **not** commit API keys, tokens, backup files containing secrets, or personal config paths.
- The existing browser storage layer stores raw provider API keys in `localStorage` under `gw_key_<provider-id>`. This is local browser state, not a hardened secret store, and any script or extension running on the app origin may be able to read it. Use a dedicated browser profile and avoid untrusted extensions.
- Gateway History stores only format, base URL, and model snapshots; it does not store API keys. Proxy tokens are generated at runtime and are not written to `localStorage`.
- Direct (non-proxy) Claude Code applies can write the provider key into `~/.claude/settings.json`; the resulting backups can also contain that key. Use the proxy flow when you want the upstream key to remain only in server memory.
- Some local configuration and backup API responses return raw settings/backup content. Treat those endpoints as sensitive and never expose the app to untrusted callers.
- Backups reduce risk but do not replace version control or manual review for critical environments.

## Recovery Limitations

Workspace portability recovery is deliberately conservative:

- Workspace import is not atomic across backend provider stores and browser `localStorage`.
- Browser-local rollback restores only recorded gateway/profile snapshots; it does not restore arbitrary storage or credentials.
- Destructive recovery and explicit backend removal require the Web Locks API. Busy or unavailable locks fail closed, so no destructive action is taken.
- Backend provider records are not automatically deleted during rollback. The explicit **Remove imported workspace** action deletes only records that still carry the matching import transaction marker; missing or unowned records are skipped.
- A corrupted or invalid journal record is preserved under a quarantine key before a new import starts anew, so one stale record no longer blocks every future import.

See the [Workspace Portability user guide](docs/WORKSPACE-PORTABILITY.md) for step-by-step recovery instructions.

## Installation and Setup

### Prerequisites

- **Node.js 20+** recommended (project uses modern ESM/Node APIs; `package.json` does not enforce `engines`).
- **npm** (comes with Node.js).
- A local machine where you can run Node processes and access `http://localhost:3000`.

### Clone and install

```bash
git clone https://github.com/CodeNexus404/Nexference.git
cd Nexference
npm install
```

### Run

Development mode (Node watch):

```bash
npm run dev
```

Production/simple start:

```bash
npm start
```

Then open:

```text
http://localhost:3000
```

### First-run checklist

1. Open the dashboard at `http://localhost:3000`.
2. Add/select a provider and set credentials where required.
3. Fetch/refresh models for the provider if needed.
4. Use the configuration workflow to preview/diff before applying supported client changes.
5. For Claude Code proxy use, arm/connect through the supported Nexference UI flow and keep Nexference running.

## Environment Configuration

No required `.env` file is documented in `package.json` or the default startup path. The default server port is hardcoded to `3000` in `src/server/index.js`.

- **Port**: `3000` (default)
- **Host/URL**: `http://localhost:3000`
- **Provider API keys**: entered through the UI/workflow and stored in the browser under `gw_key_<provider-id>` by the existing storage layer; do not hardcode them into source files.
- **Optional tokens**: some discovery/integration paths may support optional environment tokens in code (only use documented/supported variables and never commit them).

If you need custom environment behavior, inspect `src/server/index.js` and related services before documenting or depending on it.

## Development Workflow

```bash
# Install dependencies
npm install

# Start with file watch
npm run dev

# Start normally
npm start
```

### Suggested validation during development

- Run the app and smoke-test key pages: Dashboard, Cloud Providers, Ecosystem, Configuration, Playground, Intelligence, Clients.
- Verify provider/model fetches with and without keys (where applicable).
- Verify config preview/diff before applying any supported client write.
- Check browser console and server logs for errors.
- Inspect `git status` and `git diff` before committing.

## Project Structure

```text
.
├── LICENSE
├── README.md
├── package.json
├── package-lock.json
├── server.js                     # Thin entry point
├── nexference-mark.svg
├── docs/
│   └── screenshots/              # README/UI screenshots
├── public/                       # Frontend (static assets + ES modules)
│   ├── index.html
│   ├── style.css
│   ├── assets/
│   └── src/
│       ├── ui/
│       ├── components/
│       ├── config/
│       ├── providers/
│       ├── clients/
│       └── ...
└── src/
    └── server/                   # Express server, routes, services
        ├── index.js
        ├── routes/
        ├── config/
        ├── providers/
        ├── proxy/
        ├── execution/
        ├── local/
        ├── clients/
        ├── intelligence/
        ├── health/
        └── ...
```

## Troubleshooting

| Problem | Likely cause | What to check |
|---|---|---|
| App does not start | Node/npm issue, missing deps, port conflict | Run `npm install`; confirm Node 20+; ensure port `3000` is free. |
| `http://localhost:3000` not loading | Server not running or crashed | Check terminal output from `npm run dev` / `npm start`. |
| Provider models not loading | Missing/invalid API key, provider rate limit, endpoint change, CORS/upstream issue | Check provider key, base URL, and server logs; retry refresh. |
| Claude Code proxy not working | Proxy not armed, Nexference stopped, wrong token, unsupported provider path | Re-arm proxy from UI, keep Nexference running, confirm loopback URL and provider compatibility. |
| Config changes not applied | Unsupported client, validation failure, external change detected | Use Preview/Diff, check client support level, resolve external change warnings. |
| Fallback didn’t trigger | Dashboard closed, thresholds/cooldown not met, no enabled tiers | Keep dashboard open; verify plan tiers, fail threshold, cooldown, and model/provider availability. |
| Custom Gateway/Provider Integration looks empty | Missing URL/API key/model or intentionally hidden section | Fill required fields; integration section visibility depends on current UI rules. |

## Known Limitations

- **Not all registered clients are fully auto-configurable.** Some are detection/manual/coming soon.
- **Proxy compatibility is scoped.** It is not a complete Anthropic API implementation and not guaranteed for every provider/model/request type.
- **Fallback is not high availability.** It depends on monitoring conditions, open dashboard session, and upstream behavior.
- **Discovery/integration metadata can be incomplete.** Provider metadata, pricing, and model capabilities depend on upstream sources and parsers.
- **Local-only assumptions.** Security posture assumes trusted local usage; do not treat it as internet-facing auth/hardening.
- **No formal automated test/CI claims in README.** Validate by running and inspecting the code/app.

## Documentation Links

- [Workspace Portability user guide](docs/WORKSPACE-PORTABILITY.md)
- [Workspace Portability release notes](docs/WORKSPACE-PORTABILITY-RELEASE-NOTES.md)
- [Manual UAT checklist](docs/WORKSPACE-PORTABILITY-UAT.md)

## Roadmap

These are plausible next steps, not committed delivery promises:

- Expand safe, verified config writers for additional clients where feasible.
- Improve provider integration/execution coverage and diagnostics.
- Add automated tests for proxy translation, config safety, and fallback behavior.
- Improve documentation with architecture/API/developer guides (Step 7+).
- Harden observability and error reporting without exposing secrets.

## License and Credits

- **License:** [MIT](LICENSE) © 2026 CodeNexus404.
- **Project:** Nexference — local-first AI provider and client management workspace.
- **Built with:** Node.js, Express, vanilla JavaScript ES modules, HTML/CSS.
- **Thanks to:** the open-source ecosystem and provider/runtime/client projects that Nexference integrates with or detects.

---

*Nexference is a local developer tool. Review generated configs, protect API keys, and verify provider/client behavior before relying on it in critical workflows.*