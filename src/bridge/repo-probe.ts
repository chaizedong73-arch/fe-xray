import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, extname, isAbsolute, join, parse as parsePath, relative, resolve, sep } from 'node:path';

export const DEEP_EXTS = new Set([
  '.py',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.vue',
  '.svelte',
  '.css',
  '.scss',
  '.less',
  '.html',
  '.go',
  '.rs',
  '.java',
  '.kt',
  '.cs',
  '.cpp',
  '.c',
  '.h',
]);

export const LITE_EXTS = new Set([
  '.json',
  '.yaml',
  '.yml',
  '.toml',
  '.md',
  '.sql',
  '.sh',
  '.ps1',
  '.cmd',
  '.bat',
  '.env',
  '.lock',
]);

export const DEFAULT_NOISE_DIRS = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  '__pycache__',
  '.venv',
  'venv',
  'dist',
  'build',
  'out',
  '.next',
  '.nuxt',
  '.vite',
  '.turbo',
  'target',
  'coverage',
  '.cache',
  '.fe-xray',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
]);

export const MAX_SINGLE_FILE_BYTES = 524_288;
export const MAX_SCAN_FILES = 12_000;

export interface RepoProbeOptions {
  srcSubdir?: string;
  extraExcludes?: string[];
  maxFiles?: number;
}

export interface RepoProbeWarning {
  code: 'PRE-SYNC' | 'PRE-NOGIT' | 'PRE-ENC' | 'PRE-LARGE' | 'PRE-NOFRONTEND';
  message: string;
}

export interface RepoProbeResult {
  ok: true;
  repo_path: string;
  scan_root: string;
  tier: 'Tier A full' | 'Tier B hybrid' | 'Tier C lite';
  total_files: number;
  deep_files: number;
  lite_files: number;
  skipped_noise_dirs: number;
  skipped_large_files: number;
  truncated_by_cap: boolean;
  languages: Record<string, number>;
  inferred_modules: string[];
  frontend_frameworks: string[];
  dev_scripts: Record<string, string>;
  git: {
    present: boolean;
    branch?: string;
    head_commit?: string;
  };
  warnings: RepoProbeWarning[];
}

function normalizeForCompare(p: string): string {
  let norm = resolve(p);
  if (process.platform === 'win32') {
    norm = norm.replace(/\//g, '\\');
    if (norm.startsWith('\\\\?\\')) norm = norm.slice(4);
    norm = norm.toLowerCase();
  }
  if (norm.length > 1 && norm.endsWith(sep) && norm !== parsePath(norm).root) {
    norm = norm.slice(0, -1);
  }
  return norm;
}

function isSameOrInside(child: string, parent: string): boolean {
  if (child === parent) return true;
  const withSep = parent.endsWith(sep) ? parent : parent + sep;
  return child.startsWith(withSep);
}

function sensitiveRoots(): Array<{ path: string; label: string; exactOnly?: boolean }> {
  const home = homedir();
  const roots: Array<{ path: string; label: string; exactOnly?: boolean }> = [
    { path: join(home, '.ssh'), label: '~/.ssh' },
    { path: join(home, '.aws'), label: '~/.aws' },
    { path: join(home, '.gnupg'), label: '~/.gnupg' },
    { path: join(home, '.kube'), label: '~/.kube' },
    { path: join(home, '.docker'), label: '~/.docker' },
    { path: join(home, '.azure'), label: '~/.azure' },
    { path: join(home, '.config', 'gcloud'), label: '~/.config/gcloud' },
    { path: join(home, 'Library', 'Keychains'), label: '~/Library/Keychains' },
    // Broad personal folders: refuse the folder itself, allow specific repos below them.
    { path: join(home, 'Desktop'), label: 'Desktop', exactOnly: true },
    { path: join(home, 'Downloads'), label: 'Downloads', exactOnly: true },
    { path: join(home, 'Documents'), label: 'Documents', exactOnly: true },
    { path: join(home, 'AppData'), label: 'AppData', exactOnly: true },
    { path: join(home, 'AppData', 'Roaming', 'Microsoft', 'Credentials'), label: 'Windows credentials' },
    { path: join(home, 'AppData', 'Local', 'Microsoft', 'Credentials'), label: 'Windows credentials' },
  ];
  if (process.platform === 'win32') {
    const sysRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
    roots.push(
      { path: sysRoot, label: 'Windows system directory' },
      { path: process.env.ProgramFiles || 'C:\\Program Files', label: 'Program Files' },
      { path: process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', label: 'Program Files (x86)' },
      { path: process.env.ProgramData || 'C:\\ProgramData', label: 'ProgramData' },
    );
  } else {
    for (const p of ['/etc', '/proc', '/sys', '/dev', '/boot', '/root', '/var/log', '/var/lib', '/usr', '/bin', '/sbin', '/lib', '/System', '/private/etc']) {
      roots.push({ path: p, label: p });
    }
  }
  return roots;
}

/**
 * Returns a refusal reason when `absPath` is a filesystem root, the user home directory itself,
 * a broad personal folder, or a sensitive directory (or any descendant of one); otherwise `null`.
 */
export function isUnsafeRoot(absPath: string): string | null {
  const norm = normalizeForCompare(absPath);
  const home = normalizeForCompare(homedir());

  if (norm === parsePath(norm).root || /^[a-z]:\\?$/i.test(norm) || norm === normalizeForCompare(resolve(norm, '..'))) {
    return `Refusing filesystem root directory: ${absPath}`;
  }
  if (norm === home) {
    return `Refusing user home directory: ${absPath}`;
  }
  for (const entry of sensitiveRoots()) {
    const target = normalizeForCompare(entry.path);
    if (entry.exactOnly ? norm === target : isSameOrInside(norm, target)) {
      return `Refusing sensitive or broad directory (${entry.label}): ${absPath}. Point repo_path to a specific repository folder.`;
    }
  }
  return null;
}

function canonicalize(p: string, label: string): string {
  try {
    return realpathSync.native(p);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new Error(`${label} does not exist: ${p}`);
    }
    throw new Error(`Cannot resolve ${label} ${p}: ${(err as Error).message}`);
  }
}

function detectGitInfo(repoPath: string): { present: boolean; branch?: string; head_commit?: string } {
  if (!existsSync(join(repoPath, '.git'))) {
    return { present: false };
  }
  try {
    const branch = execFileSync('git', ['-C', repoPath, 'rev-parse', '--abbrev-ref', 'HEAD'], {
      encoding: 'utf8',
      timeout: 2500,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const headCommit = execFileSync('git', ['-C', repoPath, 'rev-parse', '--short', 'HEAD'], {
      encoding: 'utf8',
      timeout: 2500,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return { present: true, branch, head_commit: headCommit };
  } catch {
    return { present: true };
  }
}

function detectFrontendMetadata(repoPath: string): {
  frameworks: string[];
  devScripts: Record<string, string>;
} {
  const pkgPath = join(repoPath, 'package.json');
  if (!existsSync(pkgPath)) {
    return { frameworks: [], devScripts: {} };
  }
  try {
    const stat = statSync(pkgPath);
    if (stat.size > MAX_SINGLE_FILE_BYTES) {
      return { frameworks: [], devScripts: {} };
    }
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      scripts?: Record<string, string>;
    };
    const allDeps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
    const candidates: Array<[string, string]> = [
      ['react', 'React'],
      ['react-dom', 'ReactDOM'],
      ['electron', 'Electron'],
      ['vite', 'Vite'],
      ['next', 'Next.js'],
      ['vue', 'Vue'],
      ['svelte', 'Svelte'],
      ['tailwindcss', 'Tailwind CSS'],
      ['@tanstack/react-router', 'TanStack Router'],
      ['react-router-dom', 'React Router'],
    ];
    const frameworks: string[] = [];
    for (const [dep, label] of candidates) {
      if (allDeps[dep]) {
        frameworks.push(`${label} (${allDeps[dep]})`);
      }
    }
    const devScripts: Record<string, string> = {};
    for (const key of ['dev', 'start', 'build', 'preview', 'dev:electron', 'smoke']) {
      if (pkg.scripts?.[key]) {
        devScripts[key] = pkg.scripts[key]!;
      }
    }
    return { frameworks, devScripts };
  } catch {
    return { frameworks: [], devScripts: {} };
  }
}

function classifyModules(relPaths: string[]): string[] {
  const found = new Set<string>();
  for (const rel of relPaths) {
    const lower = rel.replace(/\\/g, '/').toLowerCase();
    if (lower.includes('/renderer/') || lower.includes('/components/') || lower.includes('/features/') || lower.startsWith('src/ui')) {
      found.add('ui');
    }
    if (lower.includes('/shared/') || lower.includes('/ipc') || lower.includes('contract')) {
      found.add('contract');
    }
    if (lower.includes('/main/') || lower.includes('/preload/') || lower.includes('/bridge/')) {
      found.add('bridge');
    }
    if (lower.includes('/styles/') || lower.endsWith('.css') || lower.endsWith('.scss')) {
      found.add('styles');
    }
    if (lower.includes('/src/')) {
      found.add('core');
    }
  }
  return [...found];
}

/**
 * Fast read-only repository probe compatible with `local-agent-connect-v1` preflight semantics,
 * enriched with frontend framework and dev-script detection for `fe-xray`.
 */
export function probeRepository(repoPath: string, options: RepoProbeOptions = {}): RepoProbeResult {
  const requested = resolve(repoPath);
  const preReason = isUnsafeRoot(requested);
  if (preReason) {
    throw new Error(preReason);
  }
  const absRepo = canonicalize(requested, 'Repository path');
  if (!statSync(absRepo).isDirectory()) {
    throw new Error(`Repository path is not a directory: ${absRepo}`);
  }
  const unsafeReason = isUnsafeRoot(absRepo);
  if (unsafeReason) {
    throw new Error(unsafeReason);
  }

  let scanRoot = absRepo;
  if (options.srcSubdir !== undefined && options.srcSubdir.trim() !== '') {
    const sub = options.srcSubdir.trim();
    if (isAbsolute(sub) || /^[a-zA-Z]:/.test(sub) || sub.startsWith('\\\\')) {
      throw new Error(`src_subdir must be a relative path inside repo_path: ${sub}`);
    }
    const lexical = resolve(absRepo, sub);
    const lexRel = relative(absRepo, lexical);
    if (lexRel === '..' || lexRel.startsWith('..' + sep) || isAbsolute(lexRel)) {
      throw new Error(`src_subdir escapes repo_path: ${sub}`);
    }
    scanRoot = canonicalize(lexical, 'src_subdir');
    const rel = relative(absRepo, scanRoot);
    if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
      throw new Error(`src_subdir resolves outside repo_path (symlink escape?): ${sub}`);
    }
    if (!statSync(scanRoot).isDirectory()) {
      throw new Error(`src_subdir is not a directory: ${scanRoot}`);
    }
    const scanReason = isUnsafeRoot(scanRoot);
    if (scanReason) {
      throw new Error(scanReason);
    }
  }

  const excludes = new Set(DEFAULT_NOISE_DIRS);
  for (const extra of options.extraExcludes ?? []) {
    if (extra.trim()) excludes.add(extra.trim());
  }

  const maxFiles = Math.max(100, Math.min(MAX_SCAN_FILES, options.maxFiles ?? MAX_SCAN_FILES));
  // Null-prototype map: extensionless files named `constructor` / `__proto__` cannot corrupt counts.
  const languages: Record<string, number> = Object.create(null) as Record<string, number>;
  const sampleRelPaths: string[] = [];
  let totalFiles = 0;
  let deepFiles = 0;
  let liteFiles = 0;
  let skippedNoiseDirs = 0;
  let skippedLargeFiles = 0;
  let truncatedByCap = false;
  let hasBomOrEncodingHint = false;

  const stack: string[] = [scanRoot];
  while (stack.length > 0 && !truncatedByCap) {
    const dir = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (totalFiles >= maxFiles) {
        truncatedByCap = true;
        break;
      }
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (excludes.has(entry.name) || entry.name.startsWith('.git')) {
          skippedNoiseDirs++;
          continue;
        }
        try {
          if (lstatSync(fullPath).isSymbolicLink()) continue;
        } catch {
          continue;
        }
        stack.push(fullPath);
        continue;
      }

      if (!entry.isFile()) continue;
      if (entry.name.endsWith('.min.js') || entry.name.endsWith('.min.css')) continue;

      totalFiles++;
      const ext = extname(entry.name).toLowerCase() || basename(entry.name).toLowerCase();
      languages[ext] = (languages[ext] ?? 0) + 1;

      if (sampleRelPaths.length < 1500) {
        sampleRelPaths.push(relative(absRepo, fullPath));
      }

      try {
        const size = statSync(fullPath).size;
        if (size > MAX_SINGLE_FILE_BYTES) {
          skippedLargeFiles++;
        }
      } catch {
        /* ignore unreadable file stat */
      }

      if (DEEP_EXTS.has(ext)) {
        deepFiles++;
      } else if (LITE_EXTS.has(ext)) {
        liteFiles++;
      }
    }
  }

  // Spot check README / package.json for UTF-8 replacement chars if present
  for (const probeFile of ['package.json', 'README.md']) {
    const p = join(absRepo, probeFile);
    if (existsSync(p)) {
      try {
        const txt = readFileSync(p, 'utf8');
        if (txt.includes('\uFFFD')) hasBomOrEncodingHint = true;
      } catch {
        hasBomOrEncodingHint = true;
      }
    }
  }

  const git = detectGitInfo(absRepo);
  const { frameworks, devScripts } = detectFrontendMetadata(absRepo);
  const inferredModules = classifyModules(sampleRelPaths);

  const tier: RepoProbeResult['tier'] =
    deepFiles > 0 && liteFiles === 0
      ? 'Tier A full'
      : deepFiles > 0
        ? 'Tier B hybrid'
        : 'Tier C lite';

  const warnings: RepoProbeWarning[] = [];
  if (absRepo.toLowerCase().includes('onedrive') || absRepo.toLowerCase().includes('dropbox')) {
    warnings.push({
      code: 'PRE-SYNC',
      message: 'Repository sits inside a cloud-sync folder (OneDrive/Dropbox); file watchers or locks may occur.',
    });
  }
  if (!git.present) {
    warnings.push({
      code: 'PRE-NOGIT',
      message: 'No .git repository detected; diff rollback requires external backups.',
    });
  }
  if (hasBomOrEncodingHint) {
    warnings.push({
      code: 'PRE-ENC',
      message: 'Detected potential encoding anomaly (replacement chars) in root metadata files.',
    });
  }
  if (skippedLargeFiles > 0 || truncatedByCap) {
    warnings.push({
      code: 'PRE-LARGE',
      message: `Skipped ${skippedLargeFiles} files >512KB${truncatedByCap ? ` and capped scan at ${maxFiles} files` : ''}.`,
    });
  }
  if (frameworks.length === 0 && !languages['.html'] && !languages['.tsx'] && !languages['.jsx']) {
    warnings.push({
      code: 'PRE-NOFRONTEND',
      message: 'No obvious web/Electron frontend stack detected at repository root.',
    });
  }

  return {
    ok: true,
    repo_path: absRepo,
    scan_root: scanRoot,
    tier,
    total_files: totalFiles,
    deep_files: deepFiles,
    lite_files: liteFiles,
    skipped_noise_dirs: skippedNoiseDirs,
    skipped_large_files: skippedLargeFiles,
    truncated_by_cap: truncatedByCap,
    languages: { ...languages },
    inferred_modules: inferredModules,
    frontend_frameworks: frameworks,
    dev_scripts: devScripts,
    git,
    warnings,
  };
}
