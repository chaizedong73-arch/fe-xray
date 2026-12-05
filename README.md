# fe-xray

**AI-native frontend X-Ray & visual inspector for Web and Electron apps.**

Most AI browser tools force an awkward trade-off:
- **DevTools / Playwright MCPs** dump massive DOM snapshots or lack React component/source mapping, and break on Electron CDP target extensions (`Target.getDevToolsTarget`).
- **Point-and-click grabbers** (`react-grab`) rely on manual human mouse clicks and cannot run autonomous multi-state layout verification.
- **Heuristic-only "token-saving" audits** return `0 issues` on broken screens (e.g. clipped logos, wrapped titles, error boundaries) whenever no pre-programmed rule triggers.

`fe-xray` combines the strongest pieces of these approaches into one **CLI + lean 5-tool MCP + Shadow DOM Queue Picker + Single-File HTML Diagnostic Report**:

1. **Full-Fidelity Default**: Every `snapshot` preserves full visible DOM nodes (including open Shadow DOM via `>>>` selectors), bounding `rect`, text, computed styles, runtime errors, AND a PNG screenshot, augmented (never filtered away) with deterministic `annotations[]`.
2. **Non-Destructive Layout & Typography Annotations**: Automatically flags sibling bounding-box collisions (`sibling-overlap`), unexpected short-label wrapping (`unexpected-wrap`), clipping/overflow, jagged font fallback (`SimSun`/宋体), broken images, zero-size buttons, and runtime errors (filtering `<svg>` child geometry and `1x1` `.sr-only` false positives).
3. **Zero-Intrusion React 18/19 Fiber + CDP CSS Cascade**: Inspect any mounted element (`inspect --selector ...` or `--x --y`) to resolve its React component stack (supporting both React <=18 `_debugSource` and React 19 `_debugStack`), `[overloaded]` CSS cascade precedence, and CSS `--var` design tokens—without modifying app entry files.
4. **Queued Multi-Element Shadow DOM Picker (`pick`)**: Injects an isolated Shadow DOM floating pill into the live Web or Electron page so a human can select multiple buggy elements, attach notes to each pin, and export all 4D inspection bundles at once.
5. **Zero-Friction `launch` Wrapper + Interactive `xray-report.html`**: Launch any Electron app or Web URL with automatic free-port CDP setup (`fe-xray launch`), run before/after `diff`, and generate a self-contained single-file visual HTML report (`xray-report.html`) with clickable bounding boxes, CSS cascade viewer, and Before/After comparison.
6. **Built-in Agent Skill**: Ships with `skills/fe-xray/SKILL.md` so AI coding agents know the exact full-fidelity inspect -> fix -> diff workflow.

## Quickstart

### Build & Test

```bash
pnpm install
pnpm build
pnpm test
npm link # installs global `fe-xray` and `fe-xray-mcp` binaries
```

### One-Command Launch & Report

```bash
# Inspect an Electron app automatically (no manual --remote-debugging-port needed)
npx fe-xray launch --electron ./my-electron-app --action report --out .fe-xray

# Inspect any local dev server and generate xray-report.html
npx fe-xray launch --url http://127.0.0.1:5173 --action report --out .fe-xray

# Interactive Shadow DOM multi-element queue picker on a running app
npx fe-xray pick --port 9222 --out .fe-xray

# Compare Before vs After snapshots and output visual diff report
npx fe-xray diff --before .fe-xray/before.json --port 9222 --report --out .fe-xray
```

### MCP Server Configuration & 信桥 (`local-agent-connect-v1`)

Exposes the 5 core X-Ray tools (`xray_snapshot`, `xray_inspect`, `xray_interact`, `xray_diff`, `xray_pick`) plus 4 zero-port `local-agent-connect-v1` handshake tools (`xray_agent_check_code`, `xray_agent_connect`, `xray_probe_repo`, `xray_agent_heartbeat`):

```json
{
  "mcpServers": {
    "fe-xray": {
      "command": "node",
      "args": ["/path/to/fe-xray/dist/mcp.js"]
    }
  }
}
```

Or, once published, use `"command": "npx", "args": ["--yes", "--package", "fe-xray", "fe-xray-mcp"]` (`fe-xray-mcp` is a bin of the `fe-xray` package, so the package must be named explicitly).

#### Strict mode & security flags

| Flag | Env | Effect |
| --- | --- | --- |
| `--require-agent` | `FE_XRAY_REQUIRE_AGENT=1` | Every tool except `xray_agent_check_code` / `xray_agent_connect` requires a paired, non-revoked `agent_id` — including `xray_probe_repo`, `xray_snapshot`, `xray_inspect`, `xray_interact`, `xray_diff`, `xray_pick`. `xray_agent_heartbeat` always requires a valid `agent_id`. |
| `--no-eval` | `FE_XRAY_NO_EVAL=1` | Disables arbitrary JavaScript `expression` evaluation in `xray_interact`; declarative `clickSelector` still works. |
| `--bridge-dir <dir>` | `FE_XRAY_BRIDGE_DIR` | Overrides the shared `agent-bridge.json` directory. |

Additional guarantees: CDP discovery only talks to loopback endpoints (and rejects non-loopback `webSocketDebuggerUrl`s) unless `allowRemote` is set; launched browsers/Electron bind remote debugging to `127.0.0.1`; `launch --url` accepts only `http:`/`https:` (`--allow-file-url` opts into `file:`); `xray_probe_repo` refuses filesystem roots, the home directory, credential folders (`~/.ssh`, `~/.aws`, `~/.gnupg`, …) and system directories, and `src_subdir` must stay inside `repo_path` (symlink escapes are rejected); the in-memory baseline store keeps at most 20 snapshots (LRU); HTML reports ship with a strict offline CSP and render untrusted data via DOM APIs only.

Use the bridge CLI to manage pairing (`FXR-XXXX-XXXX` -> `agt_...`):

```bash
# Issue a one-time pairing code + ready-to-paste onboarding prompt
npx fe-xray bridge issue

# Probe a frontend repository safely (React/Electron/Vite detection, noise filtering)
npx fe-xray bridge probe --path ./my-app

# Check paired agents, active codes, and last hello-ok wakeup event
npx fe-xray bridge status

# Revoke a paired agent token immediately
npx fe-xray bridge revoke --agent-id agt_<32-hex-token>
```

See [AGENT_CONNECT.md](./AGENT_CONNECT.md) for the full `local-agent-connect-v1` zero-port pairing specification (`%LOCALAPPDATA%/fe-xray/agent-bridge.json` on Windows, `$XDG_DATA_HOME/fe-xray/agent-bridge.json` on POSIX).
