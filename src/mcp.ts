#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  CdpClient,
  LocalAgentBridge,
  buildClickSelectorExpression,
  captureSnapshot,
  diffSnapshots,
  inspectElement,
  inspectPickQueue,
  pickCdpTarget,
  pickQueueInteractively,
  probeRepository,
  type SnapshotReport,
} from './index.js';
import { BoundedLruMap, MAX_MCP_BASELINES } from './lru.js';

const MAX_BASELINES = MAX_MCP_BASELINES;

function envFlag(value: string | undefined): boolean {
  return value === '1' || value === 'true';
}

function parseMcpFlags(argv: string[]): { requireAgent: boolean; noEval: boolean; bridgeDir?: string } {
  let requireAgent = envFlag(process.env.FE_XRAY_REQUIRE_AGENT);
  let noEval = envFlag(process.env.FE_XRAY_NO_EVAL);
  let bridgeDir = process.env.FE_XRAY_BRIDGE_DIR || undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--require-agent') {
      requireAgent = true;
    } else if (arg === '--no-eval') {
      noEval = true;
    } else if (arg === '--bridge-dir' && argv[i + 1]) {
      bridgeDir = argv[i + 1];
      i++;
    } else if (arg.startsWith('--bridge-dir=')) {
      bridgeDir = arg.slice('--bridge-dir='.length);
    }
  }
  return { requireAgent, noEval, bridgeDir };
}

const { requireAgent, noEval, bridgeDir } = parseMcpFlags(process.argv.slice(2));
const bridge = new LocalAgentBridge({ bridgeDir });

/** In-memory baselines, capped with an LRU so long sessions cannot grow memory unboundedly. */
const baselines = new BoundedLruMap<string, SnapshotReport>(MAX_BASELINES);

const targetSchema = {
  port: z.number().int().min(1).max(65535).default(9222),
  browserUrl: z.string().optional(),
  match: z.string().optional(),
  agent_id: requireAgent ? z.string().min(1) : z.string().optional(),
};

function jsonResponse(payload: unknown, isError = false) {
  return {
    ...(isError ? { isError: true } : {}),
    content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }],
  };
}

function guardAgent(agentId?: string) {
  if (!requireAgent && !agentId) return null;
  try {
    const check = bridge.verifyAgent(agentId);
    if (!check.ok) {
      return jsonResponse(check, true);
    }
  } catch (err) {
    return jsonResponse(
      { ok: false, error: 'bridge_state_error', message: err instanceof Error ? err.message : String(err) },
      true,
    );
  }
  return null;
}

function emitToolTelemetry(agentId: string | undefined, toolName: string, summary: string) {
  if (!agentId) return;
  try {
    bridge.emitEvent({
      agentId,
      eventType: `xray.${toolName}`,
      summary,
    });
  } catch (err) {
    console.error(`[fe-xray] telemetry emit failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function withTarget<T>(
  opts: { port?: number; browserUrl?: string; match?: string },
  fn: (cdp: CdpClient) => Promise<T>,
): Promise<T> {
  const target = await pickCdpTarget(opts);
  const cdp = await CdpClient.connect(target.webSocketDebuggerUrl!);
  try {
    return await fn(cdp);
  } finally {
    await cdp.close();
  }
}

const server = new McpServer({
  name: 'fe-xray',
  version: '0.1.0',
});

server.tool(
  'xray_agent_check_code',
  'Validate a local-agent-connect-v1 one-time pairing code without consuming it and inspect protocol capabilities.',
  {
    code: z.string().min(1),
  },
  async ({ code }) => {
    try {
      const res = bridge.checkCode(code);
      return jsonResponse(res, !res.ok);
    } catch (err) {
      return jsonResponse({ ok: false, error: 'bridge_state_error', message: (err as Error).message }, true);
    }
  },
);

server.tool(
  'xray_agent_connect',
  'Redeem a one-time pairing code to register this external agent and receive a reusable agent_id.',
  {
    code: z.string().min(1),
    agent_name: z.string().min(1),
    agent_type: z.string().optional(),
    workspace_path: z.string().optional(),
  },
  async ({ code, agent_name, agent_type, workspace_path }) => {
    try {
      const res = bridge.redeemCode({
        code,
        agentName: agent_name,
        agentType: agent_type,
        workspacePath: workspace_path,
      });
      return jsonResponse(res, !res.ok);
    } catch (err) {
      return jsonResponse({ ok: false, error: 'bridge_state_error', message: (err as Error).message }, true);
    }
  },
);

server.tool(
  'xray_probe_repo',
  'Fast read-only repository preflight probe: detects React/Electron/Vite stack, language tiers, dev scripts, git status, and noise directories. Requires agent_id in --require-agent mode.',
  {
    repo_path: z.string().min(1),
    src_subdir: z.string().optional(),
    extra_excludes: z.array(z.string()).optional(),
    agent_id: requireAgent ? z.string().min(1) : z.string().optional(),
  },
  async ({ repo_path, src_subdir, extra_excludes, agent_id }) => {
    const blocked = guardAgent(agent_id);
    if (blocked) return blocked;
    try {
      const result = probeRepository(repo_path, {
        srcSubdir: src_subdir,
        extraExcludes: extra_excludes,
      });
      emitToolTelemetry(agent_id, 'probe_repo', `Probed ${result.repo_path} (${result.total_files} files).`);
      return jsonResponse(result);
    } catch (err) {
      return jsonResponse(
        {
          ok: false,
          error: 'probe_failed',
          message: err instanceof Error ? err.message : String(err),
        },
        true,
      );
    }
  },
);

server.tool(
  'xray_agent_heartbeat',
  'Emit a hello-ok wakeup / status heartbeat into the shared local-agent-connect bridge state.',
  {
    agent_id: z.string().min(1),
    project: z.string().optional(),
    status: z.string().optional(),
    summary: z.string().optional(),
  },
  async ({ agent_id, project, status, summary }) => {
    try {
      const res = bridge.heartbeat({ agentId: agent_id, project, status, summary });
      return jsonResponse(res, !res.ok);
    } catch (err) {
      return jsonResponse({ ok: false, error: 'bridge_state_error', message: (err as Error).message }, true);
    }
  },
);

server.tool(
  'xray_snapshot',
  'Capture full-fidelity UI snapshot (all visible DOM nodes with bounding rects, styles, runtime errors, non-destructive layout annotations, and PNG screenshot) for Chrome or Electron.',
  {
    ...targetSchema,
    scope: z.string().optional(),
    includeScreenshot: z.boolean().default(true),
    saveBaselineAs: z.string().optional(),
  },
  async ({ port, browserUrl, match, agent_id, scope, includeScreenshot, saveBaselineAs }) => {
    const blocked = guardAgent(agent_id);
    if (blocked) return blocked;
    const report = await withTarget({ port, browserUrl, match }, (cdp) =>
      captureSnapshot(cdp, { scope, includeScreenshot }),
    );
    if (saveBaselineAs) baselines.set(saveBaselineAs, report);
    emitToolTelemetry(
      agent_id,
      'snapshot',
      `Captured ${report.nodes.length} nodes and ${report.annotations.length} annotations.`,
    );
    const { screenshotBase64, ...structured } = report;
    const content: Array<
      | { type: 'text'; text: string }
      | { type: 'image'; data: string; mimeType: string }
    > = [{ type: 'text', text: JSON.stringify(structured, null, 2) }];
    if (screenshotBase64) {
      content.push({ type: 'image', data: screenshotBase64, mimeType: 'image/png' });
    }
    return { content };
  },
);

server.tool(
  'xray_inspect',
  'Deep 4D inspection of one UI element: DOM rect, CSS cascade + [overloaded] rules + resolved CSS tokens, zero-intrusion React 18/19 Fiber stack, and cropped screenshot.',
  {
    ...targetSchema,
    selector: z.string().optional(),
    x: z.number().optional(),
    y: z.number().optional(),
    includeScreenshot: z.boolean().default(true),
  },
  async ({ port, browserUrl, match, agent_id, selector, x, y, includeScreenshot }) => {
    const blocked = guardAgent(agent_id);
    if (blocked) return blocked;
    const detail = await withTarget({ port, browserUrl, match }, (cdp) =>
      inspectElement(cdp, {
        selector,
        point: x !== undefined && y !== undefined ? { x, y } : undefined,
        includeScreenshot,
      }),
    );
    emitToolTelemetry(agent_id, 'inspect', `Inspected ${detail.selector}`);
    const { screenshotBase64, ...structured } = detail;
    const content: Array<
      | { type: 'text'; text: string }
      | { type: 'image'; data: string; mimeType: string }
    > = [{ type: 'text', text: JSON.stringify(structured, null, 2) }];
    if (screenshotBase64) {
      content.push({ type: 'image', data: screenshotBase64, mimeType: 'image/png' });
    }
    return { content };
  },
);

server.tool(
  'xray_interact',
  noEval
    ? 'Trigger a declarative interaction (clickSelector) on the live page to switch UI states before inspecting. Arbitrary expression evaluation is disabled (--no-eval).'
    : 'Trigger an interaction (click selector or run bounded JS expression) on the live page to switch UI states before inspecting.',
  {
    ...targetSchema,
    clickSelector: z.string().optional(),
    expression: z.string().optional(),
  },
  async ({ port, browserUrl, match, agent_id, clickSelector, expression }) => {
    const blocked = guardAgent(agent_id);
    if (blocked) return blocked;
    if (expression && !clickSelector && noEval) {
      return jsonResponse(
        {
          ok: false,
          error: 'eval_disabled',
          message: 'Arbitrary expression evaluation is disabled by --no-eval / FE_XRAY_NO_EVAL=1. Use clickSelector.',
        },
        true,
      );
    }
    if (!clickSelector && !expression) {
      return jsonResponse({ ok: false, error: 'invalid_arguments', message: 'Provide clickSelector or expression' }, true);
    }
    const result = await withTarget({ port, browserUrl, match }, async (cdp) => {
      if (clickSelector) {
        return cdp.evaluate(buildClickSelectorExpression(clickSelector));
      }
      if (expression && !noEval) {
        return cdp.evaluate(expression, true);
      }
      throw new Error('Provide clickSelector or expression');
    });
    emitToolTelemetry(
      agent_id,
      'interact',
      clickSelector ? `Clicked ${clickSelector}` : 'Evaluated expression',
    );
    return { content: [{ type: 'text', text: JSON.stringify({ ok: true, result }) }] };
  },
);

server.tool(
  'xray_diff',
  'Compare current live UI against a saved baseline snapshot to confirm bug fixes and detect sibling layout regressions.',
  {
    ...targetSchema,
    baselineName: z.string().default('default'),
    scope: z.string().optional(),
  },
  async ({ port, browserUrl, match, agent_id, baselineName, scope }) => {
    const blocked = guardAgent(agent_id);
    if (blocked) return blocked;
    const before = baselines.get(baselineName);
    if (!before) {
      throw new Error(`No baseline named "${baselineName}". Capture one with xray_snapshot(saveBaselineAs="${baselineName}") first.`);
    }
    const after = await withTarget({ port, browserUrl, match }, (cdp) =>
      captureSnapshot(cdp, { scope, includeScreenshot: false }),
    );
    const diff = diffSnapshots(before, after);
    emitToolTelemetry(
      agent_id,
      'diff',
      `Diff "${baselineName}": ${diff.resolvedAnnotations.length} resolved, ${diff.newAnnotations.length} new annotations.`,
    );
    return { content: [{ type: 'text', text: JSON.stringify(diff, null, 2) }] };
  },
);

server.tool(
  'xray_pick',
  'Inject an isolated Shadow DOM multi-element picker pill into the live app so a human can select & comment on multiple elements, returning 4D inspection bundles for all picked elements.',
  {
    ...targetSchema,
    multi: z.boolean().default(true),
  },
  async ({ port, browserUrl, match, agent_id, multi }) => {
    const blocked = guardAgent(agent_id);
    if (blocked) return blocked;
    const bundle = await withTarget({ port, browserUrl, match }, async (cdp) => {
      const items = await pickQueueInteractively(cdp, { multi });
      if (items.length === 0) return null;
      return inspectPickQueue(cdp, items, true);
    });
    emitToolTelemetry(
      agent_id,
      'pick',
      bundle ? `Picked ${bundle.items.length} elements.` : 'Pick cancelled.',
    );
    if (!bundle) {
      return { content: [{ type: 'text', text: JSON.stringify({ cancelled: true }) }] };
    }
    const content: Array<
      | { type: 'text'; text: string }
      | { type: 'image'; data: string; mimeType: string }
    > = [];
    const stripped = bundle.items.map(({ screenshotBase64, ...rest }) => {
      if (screenshotBase64) {
        content.push({ type: 'image', data: screenshotBase64, mimeType: 'image/png' });
      }
      return rest;
    });
    content.unshift({
      type: 'text',
      text: JSON.stringify({ ...bundle, items: stripped }, null, 2),
    });
    return { content };
  },
);

async function run(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

run().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
