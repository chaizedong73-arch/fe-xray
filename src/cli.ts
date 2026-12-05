#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  CdpClient,
  LocalAgentBridge,
  buildClickSelectorExpression,
  buildHtmlReport,
  buildOnboardingPrompt,
  captureSnapshot,
  diffSnapshots,
  inspectElement,
  inspectPickQueue,
  launchBrowserSession,
  launchElectronSession,
  listCdpTargets,
  pickCdpTarget,
  pickQueueInteractively,
  probeRepository,
  renderAgentConnectGuide,
  renderConnectSkillTemplate,
  type ElementInspection,
  type SnapshotReport,
} from './index.js';
import type { TargetFilter } from './cdp/targets.js';
import { parseCoordinate } from './collectors/inspect.js';

function parseArgs(argv: string[]): {
  cmd: string;
  positionals: string[];
  flags: Record<string, string | boolean>;
} {
  const [cmd = 'help', ...rest] = argv;
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    if (eq > 0) {
      flags[arg.slice(2, eq)] = arg.slice(eq + 1);
    } else {
      const next = rest[i + 1];
      if (next && !next.startsWith('--')) {
        flags[arg.slice(2)] = next;
        i++;
      } else {
        flags[arg.slice(2)] = true;
      }
    }
  }
  return { cmd, positionals, flags };
}

function targetOpts(flags: Record<string, string | boolean>) {
  return {
    port: typeof flags.port === 'string' ? Number(flags.port) : 9222,
    browserUrl: typeof flags['browser-url'] === 'string' ? flags['browser-url'] : undefined,
    match: typeof flags.match === 'string' ? flags.match : undefined,
    allowRemote: flags['allow-remote'] === true,
  };
}

async function withClient<T>(opts: TargetFilter, fn: (cdp: CdpClient) => Promise<T>): Promise<T> {
  const target = await pickCdpTarget(opts);
  const cdp = await CdpClient.connect(target.webSocketDebuggerUrl!);
  try {
    return await fn(cdp);
  } finally {
    await cdp.close();
  }
}

function saveArtifact(dir: string, filename: string, content: string | Buffer): string {
  const absDir = resolve(dir);
  mkdirSync(absDir, { recursive: true });
  const filePath = join(absDir, filename);
  writeFileSync(filePath, content);
  return filePath;
}

async function inspectAnnotatedTargets(
  cdp: CdpClient,
  snapshot: SnapshotReport,
  limit = 6,
): Promise<ElementInspection[]> {
  const seen = new Set<string>();
  const out: ElementInspection[] = [];
  for (const ann of snapshot.annotations) {
    if (!ann.selector || ann.selector === 'window' || seen.has(ann.selector)) continue;
    seen.add(ann.selector);
    try {
      out.push(await inspectElement(cdp, { selector: ann.selector, includeScreenshot: false }));
    } catch {
      /* element might have detached */
    }
    if (out.length >= limit) break;
  }
  return out;
}

function saveTextOut(outFile: string | undefined, content: string): void {
  if (!outFile) {
    console.log(content);
    return;
  }
  const abs = resolve(outFile);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, 'utf8');
  console.log(JSON.stringify({ saved: abs }, null, 2));
}

async function handleBridgeCommand(
  subcmd: string,
  flags: Record<string, string | boolean>,
): Promise<void> {
  const bridgeDir = typeof flags['bridge-dir'] === 'string' ? flags['bridge-dir'] : undefined;
  const bridge = new LocalAgentBridge({ bridgeDir });

  if (subcmd === 'issue') {
    const ttl = typeof flags.ttl === 'string' ? Number(flags.ttl) : 1800;
    const issued = bridge.issueCode(Number.isFinite(ttl) ? ttl : 1800);
    const onboarding = buildOnboardingPrompt({
      code: issued.code,
      expiresAt: issued.expires_at,
    });
    if (flags.json === true) {
      console.log(JSON.stringify({ ...issued, ...onboarding }, null, 2));
    } else {
      console.log(
        [
          `Code: ${issued.code} (expires ${onboarding.expires_label})`,
          `State: ${issued.state_file}`,
          '',
          '--- Copy-Paste Agent Onboarding Prompt ---',
          onboarding.prompt,
        ].join('\n'),
      );
    }
    return;
  }

  if (subcmd === 'status') {
    console.log(JSON.stringify(bridge.getStatus(), null, 2));
    return;
  }

  if (subcmd === 'revoke') {
    const agentId = typeof flags['agent-id'] === 'string' ? flags['agent-id'] : '';
    if (!agentId) throw new Error('bridge revoke requires --agent-id <agt_...>');
    const res = bridge.revokeAgent(agentId);
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exitCode = 1;
    return;
  }

  if (subcmd === 'probe') {
    const repoPath = typeof flags.path === 'string' ? flags.path : process.cwd();
    const srcSubdir = typeof flags.subdir === 'string' ? flags.subdir : undefined;
    const extraExcludes =
      typeof flags.exclude === 'string'
        ? flags.exclude
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined;
    console.log(JSON.stringify(probeRepository(repoPath, { srcSubdir, extraExcludes }), null, 2));
    return;
  }

  if (subcmd === 'render-guide') {
    const outFile = typeof flags.out === 'string' ? flags.out : undefined;
    saveTextOut(outFile, renderAgentConnectGuide());
    return;
  }

  if (subcmd === 'render-skill') {
    const outFile = typeof flags.out === 'string' ? flags.out : undefined;
    saveTextOut(outFile, renderConnectSkillTemplate());
    return;
  }

  throw new Error(
    `Unknown bridge action: ${subcmd}. Expected issue | status | revoke | probe | render-guide | render-skill`,
  );
}

async function main(): Promise<void> {
  const { cmd, positionals, flags } = parseArgs(process.argv.slice(2));
  const outDir = typeof flags.out === 'string' ? flags.out : '.fe-xray';

  if (cmd === 'help' || flags.help === true) {
    console.log(
      [
        'fe-xray — AI-native frontend X-Ray for Web & Electron',
        '',
        'Commands:',
        '  targets [--port 9222]                               List Chrome/Electron targets',
        '  launch --url <url> | --electron <dir> [--action snapshot|pick|report]',
        '                                                      Launch with CDP and run action automatically',
        '  snapshot [--port 9222] [--scope sel] [--report]     Full-fidelity snapshot (+ optional HTML report)',
        '  inspect --selector sel | --x N --y N                4D inspection (DOM + CSS cascade + React Fiber + PNG)',
        '  pick [--port 9222] [--single]                       Shadow DOM queued multi-element picker',
        '  interact [--click sel | --eval js]                  Trigger UI interaction',
        '  diff --before a.json [--after b.json] [--report]    Compare before/after snapshots & emit diff report',
        '  report --snapshot a.json [--before b.json]          Build standalone interactive HTML report',
        '  bridge <issue|status|revoke|probe|render-guide|render-skill>',
        '                                                      信桥 (local-agent-connect-v1) pairing & repo probe',
      ].join('\n'),
    );
    return;
  }

  if (cmd === 'bridge') {
    const subcmd =
      positionals[0] ||
      (typeof flags.action === 'string' ? flags.action : 'status');
    await handleBridgeCommand(subcmd, flags);
    return;
  }

  if (cmd === 'targets') {
    console.log(JSON.stringify(await listCdpTargets(targetOpts(flags)), null, 2));
    return;
  }

  if (cmd === 'launch') {
    const action = typeof flags.action === 'string' ? flags.action : 'snapshot';
    const session =
      typeof flags.electron === 'string'
        ? await launchElectronSession({
            appPath: flags.electron,
            port: typeof flags.port === 'string' ? Number(flags.port) : undefined,
          })
        : typeof flags.url === 'string'
          ? await launchBrowserSession({
              url: flags.url,
              port: typeof flags.port === 'string' ? Number(flags.port) : undefined,
              headless: flags.headed !== true && action !== 'pick',
              allowFileUrl: flags['allow-file-url'] === true,
            })
          : (() => {
              throw new Error('launch requires --url <http://...> or --electron <dir>');
            })();

    try {
      const opts = { port: session.port, match: typeof flags.match === 'string' ? flags.match : undefined };
      if (action === 'pick') {
        const bundle = await withClient(opts, async (cdp) => {
          const items = await pickQueueInteractively(cdp, { multi: flags.single !== true });
          if (items.length === 0) return null;
          return inspectPickQueue(cdp, items);
        });
        console.log(JSON.stringify(bundle ?? { cancelled: true }, null, 2));
        return;
      }

      const { report, inspections } = await withClient(opts, async (cdp) => {
        const snap = await captureSnapshot(cdp, { includeScreenshot: flags['no-screenshot'] !== true });
        const ins = action === 'report' ? await inspectAnnotatedTargets(cdp, snap) : [];
        return { report: snap, inspections: ins };
      });
      const jsonOut = saveArtifact(outDir, 'snapshot-latest.json', JSON.stringify(report, null, 2));
      const pngOut = report.screenshotBase64
        ? saveArtifact(outDir, 'snapshot-latest.png', Buffer.from(report.screenshotBase64, 'base64'))
        : undefined;
      const reportOut =
        action === 'report' || flags.report === true
          ? saveArtifact(outDir, 'xray-report.html', buildHtmlReport({ snapshot: report, inspections }))
          : undefined;
      const { screenshotBase64: _img, ...rest } = report;
      console.log(JSON.stringify({ ...rest, savedJson: jsonOut, savedPng: pngOut, savedHtml: reportOut }, null, 2));
      return;
    } finally {
      await session.close();
    }
  }

  if (cmd === 'snapshot') {
    const withHtml = flags.report === true;
    const { report, inspections } = await withClient(targetOpts(flags), async (cdp) => {
      const snap = await captureSnapshot(cdp, {
        scope: typeof flags.scope === 'string' ? flags.scope : undefined,
        includeScreenshot: flags['no-screenshot'] !== true,
      });
      const ins = withHtml ? await inspectAnnotatedTargets(cdp, snap) : [];
      return { report: snap, inspections: ins };
    });
    const jsonOut = saveArtifact(outDir, 'snapshot-latest.json', JSON.stringify(report, null, 2));
    const pngOut = report.screenshotBase64
      ? saveArtifact(outDir, 'snapshot-latest.png', Buffer.from(report.screenshotBase64, 'base64'))
      : undefined;
    const htmlOut = withHtml
      ? saveArtifact(outDir, 'xray-report.html', buildHtmlReport({ snapshot: report, inspections }))
      : undefined;
    const { screenshotBase64: _img, ...rest } = report;
    console.log(
      JSON.stringify({ ...rest, savedJson: jsonOut, savedPng: pngOut, savedHtml: htmlOut }, null, 2),
    );
    return;
  }

  if (cmd === 'inspect') {
    const selector = typeof flags.selector === 'string' ? flags.selector : undefined;
    const x = parseCoordinate(flags.x, 'x');
    const y = parseCoordinate(flags.y, 'y');
    if ((x === undefined) !== (y === undefined)) {
      throw new Error('inspect requires both --x and --y when inspecting by point');
    }
    const detail = await withClient(targetOpts(flags), (cdp) =>
      inspectElement(cdp, {
        selector,
        point: x !== undefined && y !== undefined ? { x, y } : undefined,
        includeScreenshot: flags['no-screenshot'] !== true,
      }),
    );
    const pngOut = detail.screenshotBase64
      ? saveArtifact(outDir, 'inspect-latest.png', Buffer.from(detail.screenshotBase64, 'base64'))
      : undefined;
    const { screenshotBase64: _img, ...rest } = detail;
    console.log(JSON.stringify({ ...rest, savedPng: pngOut }, null, 2));
    return;
  }

  if (cmd === 'interact') {
    const result = await withClient(targetOpts(flags), async (cdp) => {
      if (typeof flags.click === 'string') {
        return cdp.evaluate(buildClickSelectorExpression(flags.click));
      }
      if (typeof flags.eval === 'string') {
        return cdp.evaluate(flags.eval, true);
      }
      throw new Error('interact requires --click <selector> or --eval <expr>');
    });
    console.log(JSON.stringify({ ok: true, result }, null, 2));
    return;
  }

  if (cmd === 'diff') {
    const beforePath = typeof flags.before === 'string' ? flags.before : undefined;
    if (!beforePath) throw new Error('diff requires --before <snapshot.json>');
    const before = JSON.parse(readFileSync(beforePath, 'utf8')) as SnapshotReport;
    const after =
      typeof flags.after === 'string'
        ? (JSON.parse(readFileSync(flags.after, 'utf8')) as SnapshotReport)
        : await withClient(targetOpts(flags), (cdp) =>
            captureSnapshot(cdp, { includeScreenshot: flags.report === true }),
          );
    const diff = diffSnapshots(before, after);
    const htmlOut =
      flags.report === true
        ? saveArtifact(
            outDir,
            'xray-diff-report.html',
            buildHtmlReport({ snapshot: after, beforeSnapshot: before, diff }),
          )
        : undefined;
    console.log(JSON.stringify({ ...diff, savedHtml: htmlOut }, null, 2));
    return;
  }

  if (cmd === 'report') {
    const snapPath = typeof flags.snapshot === 'string' ? flags.snapshot : undefined;
    if (!snapPath) throw new Error('report requires --snapshot <snapshot.json>');
    const snapshot = JSON.parse(readFileSync(snapPath, 'utf8')) as SnapshotReport;
    const before =
      typeof flags.before === 'string'
        ? (JSON.parse(readFileSync(flags.before, 'utf8')) as SnapshotReport)
        : undefined;
    const diff = before ? diffSnapshots(before, snapshot) : undefined;
    const outFile =
      typeof flags.html === 'string' ? flags.html : join(outDir, 'xray-report.html');
    const html = buildHtmlReport({ snapshot, beforeSnapshot: before, diff });
    writeFileSync(resolve(outFile), html, 'utf8');
    console.log(JSON.stringify({ savedHtml: resolve(outFile) }, null, 2));
    return;
  }

  if (cmd === 'pick') {
    const bundle = await withClient(targetOpts(flags), async (cdp) => {
      const items = await pickQueueInteractively(cdp, { multi: flags.single !== true });
      if (items.length === 0) return null;
      return inspectPickQueue(cdp, items, flags['no-screenshot'] !== true);
    });
    if (!bundle) {
      console.log(JSON.stringify({ cancelled: true }));
      return;
    }
    const jsonOut = saveArtifact(outDir, 'pick-bundle.json', JSON.stringify(bundle, null, 2));
    const pngs: string[] = [];
    const stripped = bundle.items.map(({ screenshotBase64, ...rest }) => {
      if (screenshotBase64) {
        pngs.push(
          saveArtifact(outDir, `pick-${rest.index}.png`, Buffer.from(screenshotBase64, 'base64')),
        );
      }
      return rest;
    });
    console.log(JSON.stringify({ ...bundle, items: stripped, savedJson: jsonOut, savedPngs: pngs }, null, 2));
    return;
  }

  throw new Error(`Unknown command: ${cmd}. Run "fe-xray help" for usage.`);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
