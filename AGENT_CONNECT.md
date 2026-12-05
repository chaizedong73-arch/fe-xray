# fe-xray — Agent Self-Onboarding Protocol (`local-agent-connect-v1`)

`fe-xray` implements the **信桥 (`local-agent-connect-v1`)** zero-port handshake specification so any MCP-capable coding agent (Claude Code, Codex, Cursor, Antigravity, OpenCode) can pair via a one-time code, probe your frontend repo, inspect live Web/Electron DOM/CSS/React Fiber state, and emit `hello-ok` wakeup telemetry.

## 1. Zero-Port Shared State Layout

- Windows: `%LOCALAPPDATA%/fe-xray/agent-bridge.json`
- macOS / Linux: `$XDG_DATA_HOME/fe-xray/agent-bridge.json` (fallback `~/.local/share/fe-xray/agent-bridge.json`)
- Overrides: `FE_XRAY_BRIDGE_DIR` or `LOCAL_AGENT_CONNECT_DIR`

## 2. MCP Configuration Snippet

```json
{
  "mcpServers": {
    "fe-xray": {
      "command": "npx",
      "args": [
        "--yes",
        "--package",
        "fe-xray",
        "fe-xray-mcp"
      ]
    }
  }
}
```

From a local checkout, point `command`/`args` at `node <path-to-fe-xray>/dist/mcp.js` instead.

### Strict mode

To strictly enforce `agent_id` pairing, pass `--require-agent` (or set `FE_XRAY_REQUIRE_AGENT=1`). In strict mode **every** tool except `xray_agent_check_code`, `xray_agent_connect` and `xray_agent_heartbeat` (which itself requires a valid `agent_id`) rejects calls without a paired, non-revoked `agent_id` — this includes `xray_probe_repo`, `xray_snapshot`, `xray_inspect`, `xray_interact`, `xray_diff` and `xray_pick`.

Pass `--no-eval` (or set `FE_XRAY_NO_EVAL=1`) to disable arbitrary JavaScript `expression` evaluation in `xray_interact`; declarative actions such as `clickSelector` keep working.

```json
{
  "mcpServers": {
    "fe-xray": {
      "command": "node",
      "args": [
        "<path-to-fe-xray>/dist/mcp.js",
        "--require-agent",
        "--no-eval"
      ]
    }
  }
}
```

## 3. Handshake Flow

1. Human or desktop app runs `fe-xray bridge issue` -> prints one-time `FXR-XXXX-XXXX` code and ready-to-paste prompt.
2. Agent calls `xray_agent_check_code({ code })` -> inspects `protocol_version` and `capabilities` without consuming the code.
3. Agent calls `xray_agent_connect({ code, agent_name, agent_type, workspace_path })` -> consumes code once and receives `agent_id: "agt_..."`.
4. Agent calls `xray_probe_repo({ repo_path, agent_id })` -> performs safe read-only preflight scan (Tier A/B/C, React/Electron/Vite detection, dev scripts). `agent_id` is required in strict mode; `src_subdir` must stay inside `repo_path` and sensitive system/home directories are refused.
5. Agent calls `xray_agent_heartbeat({ agent_id, project, status: "ready", summary })` -> emits `hello-ok` wakeup event into `agent-bridge.json`.
6. Agent runs `xray_snapshot`, `xray_inspect`, `xray_interact`, `xray_diff`, `xray_pick` passing `agent_id`; each call updates `last_seen` and emits tool telemetry.

## 4. Security

- Codes expire in 30 minutes by default (`--ttl <seconds>` configurable) and are single-use: every read-modify-write runs under an exclusive, token-owned cross-process lock file (`agent-bridge.json.lock`, see section 5) followed by an atomic temp-file rename.
- Agent tokens are 128-bit (`agt_` + 32 hex chars); legacy 12-hex tokens from other `local-agent-connect-v1` implementations are still accepted. Malformed tokens are rejected before any lookup.
- The state directory is created with `0700` and the state file written with `0600` permissions. A corrupted, unreadable or schema-invalid state file (missing/null `codes` or `agents`, malformed code/agent records) is never silently reset: writes abort with `bridge_state_error` and the file is left byte-for-byte intact until it is repaired.
- Expired or redeemed codes older than 24 hours are pruned automatically.

## 5. Cooperative Locking Contract (multi-process / multi-language writers)

Atomic multi-process safety applies to **cooperative writers** that implement this `.lock` protocol. Any runtime (Node, Python, desktop app) that modifies `agent-bridge.json` must:

1. **Acquire** `agent-bridge.json.lock` by writing the complete JSON payload `{ "protocol": "local-agent-connect-v1-lock", "token": "<random hex>", "pid": <pid>, "host": "<hostname>", "acquired_at": <epoch ms> }` to a unique sibling file `agent-bridge.json.lock.init.<pid>.<token>` (mode `0600`), closing it, then publishing it with a hard link `link(init, "agent-bridge.json.lock")` (Node `linkSync`, Python `os.link`). The link is an atomic exclusive create on POSIX and Windows NTFS (`EEXIST` when held), so the lock file contains valid JSON the instant it exists. Always delete the `.init.` file afterwards. Atomic hard-link publish is **required**: if hard links are unsupported (`EXDEV`/`ENOSYS`/`ENOTSUP`/`EOPNOTSUPP`), delete the `.init.` file and fail explicitly (fe-xray raises `bridge_state_error` with reason `lock_atomic_create_unsupported`). Never fall back to a non-atomic `open(..., O_CREAT | O_EXCL)` empty-file create followed by a write, because other writers could observe an empty, unparseable lock. On `EEXIST`, back off and retry until your lock timeout (default 8 s), then fail with a lock-timeout error.
2. **Never preempt a live holder.** A lock is reclaimable only when (a) its payload names this host (`host` equals the local hostname) and its `pid` is provably dead, or (b) the lock file is unparseable (not a valid JSON lock payload) and older than a 10 s grace window. A live same-host holder keeps its lock for as long as it runs, however long it pauses; waiters time out instead. Locks from another host (shared network storage) are never reclaimed automatically: this cooperative lock targets local single-host storage.
3. **Reclaim** a dead-owner lock under the short-lived mutex `agent-bridge.json.lock.reclaim-mutex`, published with the same `.init.` + hard-link protocol and subject to the same rule (a live mutex holder is never preempted; a dead-PID or corrupt mutex may be removed after re-reading it). While holding the mutex, re-read `agent-bridge.json.lock`, verify it still carries the observed `token` and is still reclaimable, then `unlink` it directly (its owner is dead, so no live holder can race), release the mutex by token, and retry the acquire.
4. **Read-modify-write under the lock**: read and strictly validate `agent-bridge.json` (abort on any malformed content; never reset it), apply the change, and write a unique temp file (`agent-bridge.json.<pid>.<rand>.tmp`). Re-check `revoked` under the lock before writing heartbeats. Immediately before **every** attempt to atomically rename/replace the temp file over `agent-bridge.json` (including each retry after a transient Windows `EPERM`/`EBUSY`/`EACCES` sharing violation), re-read the lock and verify it still carries your `token`; if it is missing or different, delete the temp file and abort with `lock_lost` instead of writing unlocked.
5. **Release** by re-reading `agent-bridge.json.lock` and, only if it still carries your own `token`, unlinking it directly (retry transient Windows `EPERM`/`EBUSY` sharing errors so the lock is never orphaned). Never rename the lock away. If the lock is missing or carries a different token, leave it untouched.

**Lock boundary (single-host local developer tool).** This protocol targets local single-host storage and deliberately uses only portable filesystem primitives (hard links, atomic rename, PID liveness) so that every runtime works with zero native addons. One theoretical boundary is explicitly accepted: if the primary lock holder and the `reclaim-mutex` holder both crash at the same moment, a later reclaimer can in rare interleavings observe a stale mutex/lock pair (an ABA window). This simultaneous double-crash case is a known, accepted limitation of a local developer tool, not a guarantee of this contract.

Every writer must persist all required record fields. Codes: `code` (equal to its key), `created_at`, `expires_at`, `ttl_seconds` (> 0) as numbers, `redeemed` boolean; optional `redeemed_at` (number) and `redeemed_by` (string). Agents: `agent_id` (equal to its key), `agent_name`, `agent_type`, `status` as non-empty strings, `connected_at` and `last_seen` as epoch numbers or local timestamp strings, `revoked` boolean; optional `revoked_at` (number), `revoked_reason`, `workspace_path`, `project`, `summary` (strings) and `meta` (object).

Writers that skip this protocol (e.g. hand edits) can race with fe-xray; readers need no lock because every write is an atomic rename.

## 6. Revocation

- Revoke a compromised or stale agent anytime with `fe-xray bridge revoke --agent-id <agt_...>`; subsequent calls fail immediately with `agent_revoked`.
