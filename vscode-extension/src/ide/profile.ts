/**
 * Workspace learning (E3:D4.20): derives coding-style signals from the local index into a "project profile" the user
 * can view and edit. The profile is sent to JARVIS only as a PENDING episode that the owner approves in Studio;
 * nothing is learned without approval. Pure: file contents come in through `readText`.
 */
import { stableId, type Episode } from '../episodes';
import { isProtectedPath } from './safety';

export interface ProjectProfile {
  version: 1;
  workspace: string;
  generatedAt: string;
  languages: Array<{ name: string; files: number }>;
  naming: { files: string; functions: string; classes: string; constants: string };
  formatting: { indent: string; quotes: string; semicolons: string; maxLineLength: number; finalNewline: string };
  frameworks: string[];
  testing: { framework: string; layout: string };
  folders: string[];
  notes: string[];
}

export interface ProfileInput {
  workspace: string;
  files: string[];
  symbols: Array<{ name: string; kind: string; path: string }>;
  readText(path: string): Promise<string | undefined>;
  now?: () => Date;
  excludes?: readonly string[];
}

const LANGUAGE_BY_EXTENSION: Record<string, string> = {
  ts: 'TypeScript', tsx: 'TypeScript', js: 'JavaScript', jsx: 'JavaScript', mjs: 'JavaScript', cjs: 'JavaScript', py: 'Python', java: 'Java', kt: 'Kotlin',
  go: 'Go', rs: 'Rust', cs: 'C#', cpp: 'C++', c: 'C', h: 'C', rb: 'Ruby', php: 'PHP', swift: 'Swift', vue: 'Vue', svelte: 'Svelte', sql: 'SQL',
  sh: 'Shell', ps1: 'PowerShell', html: 'HTML', css: 'CSS', scss: 'CSS', md: 'Markdown', json: 'JSON', yml: 'YAML', yaml: 'YAML',
};
const CODE_LANGUAGES = new Set(['TypeScript', 'JavaScript', 'Python', 'Java', 'Kotlin', 'Go', 'Rust', 'C#', 'C++', 'C', 'Ruby', 'PHP', 'Swift', 'Vue', 'Svelte']);

const FRAMEWORKS: Array<[RegExp, string]> = [
  [/"react"\s*:/, 'React'], [/"vue"\s*:/, 'Vue'], [/"@angular\/core"\s*:/, 'Angular'], [/"svelte"\s*:/, 'Svelte'], [/"next"\s*:/, 'Next.js'],
  [/"express"\s*:/, 'Express'], [/"fastify"\s*:/, 'Fastify'], [/"@nestjs\/core"\s*:/, 'NestJS'], [/"tailwindcss"\s*:/, 'Tailwind CSS'],
  [/"electron"\s*:/, 'Electron'], [/"playwright(-core)?"\s*:/, 'Playwright'], [/"vite"\s*:/, 'Vite'], [/"webpack"\s*:/, 'webpack'],
];
const PY_FRAMEWORKS: Array<[RegExp, string]> = [[/\bdjango\b/i, 'Django'], [/\bflask\b/i, 'Flask'], [/\bfastapi\b/i, 'FastAPI'], [/\bpytest\b/i, 'pytest'], [/\bnumpy\b/i, 'NumPy']];
const TEST_FRAMEWORKS: Array<[RegExp, string]> = [[/"vitest"\s*:/, 'vitest'], [/"jest"\s*:/, 'jest'], [/"mocha"\s*:/, 'mocha'], [/node --test/, 'node:test'], [/"playwright(-core)?"\s*:/, 'Playwright'], [/\bpytest\b/i, 'pytest']];

function caseOf(name: string): 'camelCase' | 'PascalCase' | 'snake_case' | 'kebab-case' | 'UPPER_SNAKE' | 'other' {
  if (/^[A-Z][A-Z0-9]*(_[A-Z0-9]+)+$|^[A-Z][A-Z0-9]{2,}$/.test(name)) return 'UPPER_SNAKE';
  if (/^[a-z][a-z0-9]*(_[a-z0-9]+)+$/.test(name)) return 'snake_case';
  if (/^[a-z][a-z0-9]*(-[a-z0-9]+)+$/.test(name)) return 'kebab-case';
  if (/^[a-z][a-z0-9]*([A-Z][a-z0-9]*)+$/.test(name)) return 'camelCase';
  if (/^[A-Z][a-z0-9]+([A-Z][a-z0-9]*)*$/.test(name)) return 'PascalCase';
  return 'other';
}

function dominant(values: string[], fallback: string, minShare = 0.5): string {
  const counts = new Map<string, number>();
  for (const value of values) if (value !== 'other') counts.set(value, (counts.get(value) ?? 0) + 1);
  const total = [...counts.values()].reduce((a, b) => a + b, 0);
  if (!total) return fallback;
  const [top, count] = [...counts].sort((a, b) => b[1] - a[1])[0]!;
  return count / total >= minShare ? top : `mixed (mostly ${top})`;
}

export async function deriveProfile(input: ProfileInput): Promise<ProjectProfile> {
  const files = input.files.filter((path) => !isProtectedPath(path, input.excludes ?? []));
  const languageCounts = new Map<string, number>();
  for (const path of files) {
    const extension = path.includes('.') ? path.slice(path.lastIndexOf('.') + 1).toLowerCase() : '';
    const language = LANGUAGE_BY_EXTENSION[extension];
    if (language) languageCounts.set(language, (languageCounts.get(language) ?? 0) + 1);
  }
  const languages = [...languageCounts].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([name, count]) => ({ name, files: count }));
  const codeFiles = files.filter((path) => CODE_LANGUAGES.has(LANGUAGE_BY_EXTENSION[path.slice(path.lastIndexOf('.') + 1).toLowerCase()] ?? ''));

  const fileNameCases = codeFiles.map((path) => caseOf((path.split('/').pop() ?? '').replace(/\.(test|spec)\.[^.]+$|\.[^.]+$/, '')));
  const functionCases = input.symbols.filter((s) => s.kind === 'function' || s.kind === 'method').map((s) => caseOf(s.name));
  const classCases = input.symbols.filter((s) => s.kind === 'class' || s.kind === 'interface' || s.kind === 'type').map((s) => caseOf(s.name));

  // Formatting from a deterministic sample of code files.
  const sample = codeFiles.filter((_, index) => index % Math.max(1, Math.ceil(codeFiles.length / 40)) === 0).slice(0, 40);
  let tabs = 0; let two = 0; let four = 0; let single = 0; let double = 0; let semis = 0; let noSemis = 0; let finalNewline = 0; let readFiles = 0;
  const lengths: number[] = [];
  for (const path of sample) {
    const text = await input.readText(path);
    if (!text) continue;
    readFiles += 1;
    if (text.endsWith('\n')) finalNewline += 1;
    for (const line of text.split('\n').slice(0, 300)) {
      if (!line.trim()) continue;
      lengths.push(line.length);
      const indent = /^( +|\t+)\S/.exec(line);
      if (indent) {
        if (indent[1]![0] === '\t') tabs += 1;
        else if (indent[1]!.length % 4 === 0 && indent[1]!.length >= 4) four += 1;
        else if (indent[1]!.length % 2 === 0) two += 1;
      }
      if (/^\s*(?:\/\/|#|\*|\/\*)/.test(line)) continue;
      single += (line.match(/'/g) ?? []).length > 0 && !(line.match(/"/g) ?? []).length ? 1 : 0;
      double += (line.match(/"/g) ?? []).length > 0 && !(line.match(/'/g) ?? []).length ? 1 : 0;
      if (/[);\]}a-zA-Z0-9'"`]\s*$/.test(line) && !/[{(,]\s*$/.test(line)) { if (/;\s*$/.test(line)) semis += 1; else noSemis += 1; }
    }
  }
  lengths.sort((a, b) => a - b);
  const p95 = lengths.length ? lengths[Math.min(lengths.length - 1, Math.floor(lengths.length * 0.95))]! : 0;
  const jsLike = codeFiles.some((path) => /\.(ts|tsx|js|jsx|mjs|cjs|java|cs|c|cpp|kt|swift|go|rs|php)$/.test(path));
  const indent = tabs > two + four ? 'tabs' : four > two ? '4 spaces' : two > 0 ? '2 spaces' : 'unknown';
  const quotes = single + double === 0 ? 'unknown' : single > double * 1.5 ? 'single' : double > single * 1.5 ? 'double' : 'mixed';
  const semicolons = !jsLike || semis + noSemis < 20 ? 'n/a' : semis > noSemis * 2 ? 'used' : noSemis > semis * 2 ? 'omitted' : 'mixed';

  // Frameworks and test tooling from manifests.
  const frameworks = new Set<string>();
  let testFramework = 'unknown';
  for (const manifest of ['package.json', 'requirements.txt', 'pyproject.toml', 'go.mod', 'Cargo.toml', 'pom.xml']) {
    if (!files.includes(manifest)) continue;
    const text = (await input.readText(manifest)) ?? '';
    if (manifest === 'package.json') {
      for (const [pattern, name] of FRAMEWORKS) if (pattern.test(text)) frameworks.add(name);
    } else if (manifest === 'requirements.txt' || manifest === 'pyproject.toml') {
      for (const [pattern, name] of PY_FRAMEWORKS) if (pattern.test(text)) frameworks.add(name);
    } else if (manifest === 'go.mod') { frameworks.add('Go modules'); if (/gin-gonic/.test(text)) frameworks.add('Gin'); }
    else if (manifest === 'Cargo.toml') frameworks.add('Cargo');
    else if (manifest === 'pom.xml') { frameworks.add('Maven'); if (/spring-boot/.test(text)) frameworks.add('Spring Boot'); }
    for (const [pattern, name] of TEST_FRAMEWORKS) if (testFramework === 'unknown' && pattern.test(text)) testFramework = name;
  }

  const testFiles = files.filter((path) => /(^|\/)(__tests__|tests?|spec)\//.test(path) || /\.(test|spec)\.[a-z]+$/.test(path) || /(^|\/)test_[^/]+\.py$/.test(path));
  const colocated = testFiles.filter((path) => /\.(test|spec)\.[a-z]+$/.test(path) && !/(^|\/)(tests?|__tests__)\//.test(path)).length;
  const separate = testFiles.length - colocated;
  const layout = !testFiles.length ? 'no tests found' : colocated > separate ? 'tests next to the code (*.test / *.spec)' : 'tests in a separate test directory';

  const top = new Map<string, number>();
  for (const path of files) { const first = path.includes('/') ? path.split('/')[0]! : ''; if (first) top.set(first, (top.get(first) ?? 0) + 1); }
  const folders = [...top].filter(([name]) => !name.startsWith('.')).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([name, count]) => `${name}/ (${count} files)`);

  const notes: string[] = [];
  if (readFiles < 5) notes.push('Few source files were sampled; the style signals are weak.');
  if (p95 > 0) notes.push(`95% of sampled lines are at most ${p95} characters.`);
  return {
    version: 1, workspace: input.workspace, generatedAt: (input.now?.() ?? new Date()).toISOString(), languages,
    naming: {
      files: dominant(fileNameCases, 'unknown'), functions: dominant(functionCases, 'unknown'), classes: dominant(classCases, 'unknown'),
      constants: input.symbols.some((s) => caseOf(s.name) === 'UPPER_SNAKE') ? 'UPPER_SNAKE' : 'unknown',
    },
    formatting: { indent, quotes, semicolons, maxLineLength: p95, finalNewline: readFiles ? (finalNewline / readFiles >= 0.8 ? 'yes' : 'no') : 'unknown' },
    frameworks: [...frameworks].sort(), testing: { framework: testFramework, layout }, folders, notes,
  };
}

/** Compact text for the chat context and for the pending episode. */
export function profileToText(profile: ProjectProfile): string {
  const lines = [
    `Project profile: ${profile.workspace}`,
    `Languages: ${profile.languages.map((l) => `${l.name} (${l.files})`).join(', ') || 'unknown'}`,
    `Frameworks: ${profile.frameworks.join(', ') || 'none detected'}`,
    `Naming: files ${profile.naming.files}; functions ${profile.naming.functions}; classes/types ${profile.naming.classes}; constants ${profile.naming.constants}`,
    `Formatting: indent ${profile.formatting.indent}; quotes ${profile.formatting.quotes}; semicolons ${profile.formatting.semicolons}; max line ${profile.formatting.maxLineLength}; final newline ${profile.formatting.finalNewline}`,
    `Testing: ${profile.testing.framework}; ${profile.testing.layout}`,
    `Folders: ${profile.folders.join(', ') || 'flat'}`,
    ...profile.notes.map((note) => `Note: ${note}`),
  ];
  return lines.join('\n');
}

const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** Validates a user-edited profile file (the user may change any value, but the shape must hold). */
export function validateProfile(raw: unknown): { profile?: ProjectProfile; error?: string } {
  if (!isObject(raw) || raw['version'] !== 1) return { error: 'The profile must be a JSON object with "version": 1.' };
  const str = (value: unknown, max: number) => (typeof value === 'string' ? value.slice(0, max) : undefined);
  const list = (value: unknown, max: number) => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string').slice(0, max).map((item) => item.slice(0, 200)) : []);
  const naming = isObject(raw['naming']) ? raw['naming'] : {};
  const formatting = isObject(raw['formatting']) ? raw['formatting'] : {};
  const testing = isObject(raw['testing']) ? raw['testing'] : {};
  const workspace = str(raw['workspace'], 120);
  if (!workspace) return { error: 'The profile needs a "workspace" name.' };
  const languages = Array.isArray(raw['languages'])
    ? raw['languages'].filter(isObject).slice(0, 12).map((item) => ({ name: str(item['name'], 40) ?? 'unknown', files: typeof item['files'] === 'number' ? Math.max(0, Math.floor(item['files'])) : 0 }))
    : [];
  return {
    profile: {
      version: 1, workspace, generatedAt: str(raw['generatedAt'], 40) ?? new Date().toISOString(), languages,
      naming: { files: str(naming['files'], 60) ?? 'unknown', functions: str(naming['functions'], 60) ?? 'unknown', classes: str(naming['classes'], 60) ?? 'unknown', constants: str(naming['constants'], 60) ?? 'unknown' },
      formatting: {
        indent: str(formatting['indent'], 40) ?? 'unknown', quotes: str(formatting['quotes'], 40) ?? 'unknown', semicolons: str(formatting['semicolons'], 40) ?? 'n/a',
        maxLineLength: typeof formatting['maxLineLength'] === 'number' ? Math.max(0, Math.min(1000, Math.floor(formatting['maxLineLength']))) : 0,
        finalNewline: str(formatting['finalNewline'], 20) ?? 'unknown',
      },
      frameworks: list(raw['frameworks'], 20), testing: { framework: str(testing['framework'], 60) ?? 'unknown', layout: str(testing['layout'], 120) ?? 'unknown' },
      folders: list(raw['folders'], 20), notes: list(raw['notes'], 10),
    },
  };
}

/**
 * The pending episode for the owner to approve in Studio. It carries the (user-reviewed) profile text only:
 * no source code, no file contents. Source "jarvis-ide-profile" marks it as a knowledge candidate, not a session.
 */
export function profileToEpisode(profile: ProjectProfile, now: Date = new Date()): Episode {
  const text = profileToText(profile);
  return {
    schemaVersion: 1,
    id: stableId('ideprofile', profile.workspace, text),
    source: 'jarvis-ide-profile',
    startedAt: now.toISOString(),
    workspace: profile.workspace,
    prompt: text.slice(0, 7900),
    assistantGenerated: false,
    steps: [],
    outcome: { status: 'unknown', summary: 'Coding style profile derived locally by JARVIS for VS Code and reviewed by the user. Candidate knowledge: approve in Studio to make it searchable.' },
  };
}
