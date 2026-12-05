---
name: fe-xray
description: Use fe-xray (CLI, 信桥 local-agent-connect-v1 pairing, and MCP) to inspect Web and Electron frontends with full-fidelity DOM/Rect/CSS snapshots, zero-intrusion React 18/19 Fiber source mapping, multi-element queue picking, before/after layout diff verification, and standalone HTML diagnostic reports.
---

# fe-xray — AI Frontend X-Ray & Visual Auditor

## Core Rules

1. **Zero-Port 信桥 (`local-agent-connect-v1`) Onboarding**
   - MCP server launch: `npx --yes --package fe-xray fe-xray-mcp` (JSON args `["--yes", "--package", "fe-xray", "fe-xray-mcp"]`; `fe-xray-mcp` is a bin of the `fe-xray` package, never a package name) or `node <path-to-fe-xray>/dist/mcp.js` from a checkout.
   - When connecting via a one-time connect code (`FXR-XXXX-XXXX`), always follow this handshake order:
     1. `xray_agent_check_code({ code })` -> validate without consuming
     2. `xray_agent_connect({ code, agent_name, agent_type, workspace_path })` -> obtain `agent_id` (`agt_...`)
     3. `xray_probe_repo({ repo_path, agent_id })` -> inspect React/Electron/Vite stack, dev scripts, and noise dirs (`src_subdir` must stay inside `repo_path`)
     4. `xray_agent_heartbeat({ agent_id, project, status: "ready", summary })` -> emit `hello-ok` wakeup event
   - Pass `agent_id` to subsequent `xray_*` calls so `agent-bridge.json` records live telemetry (`xray.probe_repo`, `xray.snapshot`, `xray.inspect`, `xray.diff`, `xray.pick`).
   - Strict mode (`--require-agent` / `FE_XRAY_REQUIRE_AGENT=1`): every tool except `xray_agent_check_code` and `xray_agent_connect` — including `xray_probe_repo` — rejects calls without a paired, non-revoked `agent_id`. With `--no-eval` / `FE_XRAY_NO_EVAL=1`, `xray_interact` only accepts `clickSelector` (no arbitrary `expression`).

2. **Full-Fidelity First (Never Rely on Summary-Only Audits)**
   - Always inspect **both** the PNG screenshot (`screenshotBase64` / `.png`) **and** the full `nodes[]` + `annotations[]` from `xray_snapshot` / `fe-xray snapshot` (automatically pierces open Shadow DOM with `>>>` selectors).
   - Rule-based `annotations[]` highlight probable defects (sibling overlaps, unexpected short-label wrapping, horizontal clipping, SimSun fallback, zero-size buttons, runtime errors), while full screenshots + `nodes[]` catch subjective visual/semantic bugs (error screens, visual imbalance, ugly proportions).

3. **Standard 4-Step Fix Workflow**
   - **Step 1 · Baseline Snapshot**: Run `fe-xray snapshot --port 9222 --out .fe-xray` (or `xray_snapshot(..., saveBaselineAs="before")`).
   - **Step 2 · 4D Target Inspection**: For every broken region/annotation, run `fe-xray inspect --selector "<sel>"` (or `xray_inspect`) to fetch:
     - `reactStack[]`: React 18/19 component hierarchy + `file:line:col` + props
     - `matchedRules[]`: CSS cascade precedence + `[overloaded]` rules
     - `resolvedTokens`: CSS `--var` custom property values
     - Cropped PNG screenshot
   - **Step 3 · Edit Source Code**: Fix the root `.tsx`/`.css` cause using exact component/file coordinates from Step 2.
   - **Step 4 · Regression Diff & Visual Report**: Run `fe-xray diff --before .fe-xray/snapshot-latest.json --port 9222 --report .fe-xray/xray-report.html` (or `xray_diff`) to confirm the target annotation disappeared AND zero sibling layout regressions occurred.

4. **Human-in-the-Loop Multi-Pick**
   - When the user says UI looks wrong without naming selectors, run `fe-xray pick --port 9222` (or `xray_pick`). Let the user click multiple elements in the Shadow DOM overlay pill with optional comments, then inspect the returned `QueuedElementInspection[]` bundle.

5. **One-Command Launch (No Manual Debug Flags Needed)**
   - Web URL: `fe-xray launch --url http://127.0.0.1:5173 --action snapshot --out .fe-xray`
   - Electron app: `fe-xray launch --electron . --action snapshot --out .fe-xray`
