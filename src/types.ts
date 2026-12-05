export interface BoundingRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface NodeStyles {
  display: string;
  position: string;
  overflow: string;
  overflowX: string;
  overflowY: string;
  fontSize: string;
  lineHeight: string;
  fontFamily: string;
  color: string;
  backgroundColor: string;
  padding: string;
  margin: string;
  gap: string;
  zIndex: string;
  opacity: string;
  whiteSpace: string;
}

export interface RawDomSnapshotNode {
  /** Index inside snapshot */
  id: number;
  parentId: number | null;
  tag: string;
  domId?: string;
  className: string;
  role?: string;
  ariaLabel?: string;
  text: string;
  directText: string;
  selector: string;
  rect: BoundingRect;
  scrollWidth: number;
  clientWidth: number;
  scrollHeight: number;
  clientHeight: number;
  isInteractive: boolean;
  isBrokenImage?: boolean;
  styles: NodeStyles;
}

export type AnnotationSeverity = 'error' | 'warn' | 'info';

export type AnnotationKind =
  | 'horizontal-overflow'
  | 'vertical-clip'
  | 'viewport-overflow'
  | 'sibling-overlap'
  | 'unexpected-wrap'
  | 'small-font'
  | 'font-fallback'
  | 'missing-a11y-label'
  | 'broken-image'
  | 'zero-size-interactive'
  | 'runtime-error';

export interface UiAnnotation {
  kind: AnnotationKind;
  severity: AnnotationSeverity;
  selector: string;
  message: string;
  rect?: BoundingRect;
  details?: Record<string, unknown>;
}

export interface RuntimeLogEntry {
  level: 'error' | 'warn' | 'exception';
  text: string;
  timestamp: string;
}

export interface SnapshotReport {
  capturedAt: string;
  url: string;
  title: string;
  viewport: { width: number; height: number; devicePixelRatio: number };
  totalDomCount: number;
  visibleNodeCount: number;
  /** Full visible nodes (non-destructive). Never hidden behind summary-only filtering unless --scope used. */
  nodes: RawDomSnapshotNode[];
  /** Deterministic geometric/visual highlights added alongside full data. */
  annotations: UiAnnotation[];
  runtimeErrors: RuntimeLogEntry[];
  /** Base64 PNG screenshot data (without data: prefix) */
  screenshotBase64?: string;
}

export interface CssDeclarationTrace {
  name: string;
  value: string;
  overloaded: boolean;
  important?: boolean;
}

export interface CssRuleMatch {
  selector: string;
  origin: string;
  sourceUrl?: string;
  line?: number;
  declarations: CssDeclarationTrace[];
}

export interface ReactFrame {
  component: string;
  source?: string;
  props?: Record<string, unknown>;
}

export interface ElementInspection {
  selector: string;
  tag: string;
  rect: BoundingRect;
  text: string;
  computedStyles: Record<string, string>;
  resolvedTokens: Record<string, string>;
  matchedRules: CssRuleMatch[];
  reactStack: ReactFrame[];
  screenshotBase64?: string;
}

export interface CdpTargetInfo {
  id: string;
  type: string;
  title: string;
  url: string;
  webSocketDebuggerUrl?: string;
}

export interface UiDiffChange {
  selector: string;
  kind: 'added' | 'removed' | 'moved' | 'resized' | 'style-changed' | 'text-changed';
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
}

export interface UiDiffResult {
  resolvedAnnotations: UiAnnotation[];
  newAnnotations: UiAnnotation[];
  persistingAnnotations: UiAnnotation[];
  layoutChanges: UiDiffChange[];
  summary: string;
}

export interface PickQueueItem {
  index: number;
  selector: string;
  comment?: string;
}

export interface QueuedElementInspection extends ElementInspection {
  index: number;
  comment?: string;
}

export interface PickBundleResult {
  capturedAt: string;
  url: string;
  title: string;
  items: QueuedElementInspection[];
}
