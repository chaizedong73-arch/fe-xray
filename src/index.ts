export * from './types.js';
export { CdpClient } from './cdp/client.js';
export {
  listCdpTargets,
  pickCdpTarget,
  normalizeBrowserUrl,
  isLoopbackHost,
  isLoopbackWebSocketUrl,
} from './cdp/targets.js';
export {
  REMOTE_DEBUGGING_ADDRESS_ARG,
  buildBrowserLaunchArgs,
  buildElectronLaunchArgs,
  findBrowserExecutable,
  findExecutableOnPath,
  findFreePort,
  spawnGuarded,
  validateLaunchUrl,
  waitForDocumentReady,
  launchBrowserSession,
  launchElectronSession,
  resolveElectronBinary,
  type LaunchBrowserOptions,
  type LaunchElectronOptions,
  type LaunchedTargetSession,
  type ResolvedElectronBinary,
} from './cdp/launcher.js';
export { captureSnapshot, type SnapshotOptions } from './collectors/snapshot.js';
export { computeAnnotations } from './collectors/annotations.js';
export {
  dedupeRuleDeclarations,
  extractCssVarNames,
  inspectCssCascade,
  type CssCascadeDetails,
} from './collectors/css-cascade.js';
export { inspectReactFiber, buildReactFiberExpression } from './collectors/react-fiber.js';
export {
  inspectElement,
  inspectPickQueue,
  resolveSelectorAtPoint,
  parseCoordinate,
  type InspectOptions,
} from './collectors/inspect.js';
export { annotationIdentity, diffSnapshots } from './diff/layout-diff.js';
export {
  pickElementInteractively,
  pickQueueInteractively,
  buildCancelPickerExpression,
  PICKER_SESSION_KEY,
  type PickOverlayOptions,
} from './picker/overlay.js';
export {
  buildHtmlReport,
  REPORT_CSP,
  sanitizeReportInput,
  sanitizeScreenshot,
  sanitizeSeverity,
  type HtmlReportInput,
} from './report/html-report.js';
export { buildClickSelectorExpression } from './collectors/dom-helpers.js';
export {
  AGENT_ID_PATTERN,
  BridgeStateError,
  CODE_RETENTION_SECONDS,
  STALE_LOCK_MS,
  DEFAULT_LOCK_TIMEOUT_MS,
  LOCK_PROTOCOL,
  isProcessAlive,
  isValidAgentId,
  type LockPayload,
  type LockSnapshot,
  DEFAULT_APP_ID,
  DEFAULT_APP_NAME,
  DEFAULT_CAPABILITIES,
  DEFAULT_CODE_PREFIX,
  DEFAULT_TOOL_PREFIX,
  DEFAULT_TTL_SECONDS,
  LocalAgentBridge,
  PROTOCOL_VERSION,
  resolveBridgeDir,
  type AgentRecord,
  type BridgeConfig,
  type BridgeEventRecord,
  type BridgeState,
  type ConnectCodeRecord,
} from './bridge/local-agent-connect.js';
export {
  probeRepository,
  isUnsafeRoot,
  DEFAULT_NOISE_DIRS,
  DEEP_EXTS,
  LITE_EXTS,
  MAX_SCAN_FILES,
  MAX_SINGLE_FILE_BYTES,
  type RepoProbeOptions,
  type RepoProbeResult,
  type RepoProbeWarning,
} from './bridge/repo-probe.js';
export {
  NPX_MCP_ARGS,
  buildMcpSnippet,
  buildOnboardingPrompt,
  formatExpiryLabel,
  renderAgentConnectGuide,
  renderConnectSkillTemplate,
  resolveDefaultMcpLaunch,
  type OnboardingPromptOptions,
  type OnboardingPromptResult,
} from './bridge/prompt.js';
export { BoundedLruMap, MAX_MCP_BASELINES } from './lru.js';
