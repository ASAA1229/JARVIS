/**
 * Slash command registry for JARVIS for VS Code (E3:D4.20). Pure TypeScript (no vscode import) so it is unit tested.
 * Each command has an id, a description, a prompt template and the context it requires. Users add their own
 * commands as `.jarvis/commands/<id>.md` files (front-matter + template).
 */

export type ContextNeed = 'file' | 'selection' | 'workspace' | 'staged-diff';
export type CommandKind =
  /** Template is sent to the model; the reply is shown as chat. */
  | 'prompt'
  /** Like prompt, but the reply must contain a jarvis-edits block that the user reviews as multi-file diffs. */
  | 'edits'
  /** Needs no model call: handled locally by the extension (search-code). */
  | 'local'
  /** Answers only from organization sources (registry, policy files, approved knowledge). */
  | 'org'
  /** Handled by an extension action (run, commit, deploy, rag-search, knowledge-search). */
  | 'action';
export type CommandAction = 'run' | 'commit' | 'deploy' | 'search-code' | 'rag-search' | 'knowledge-search' | 'git-diff';
export type OrgTopic = 'org-standards' | 'architecture' | 'coding-guidelines' | 'security-policy' | 'project-context';

export interface SlashCommand {
  id: string;
  description: string;
  template: string;
  requires: ContextNeed[];
  kind: CommandKind;
  action?: CommandAction;
  org?: OrgTopic;
  source: 'builtin' | 'custom';
  /** Shown after the command in the input box. */
  hint?: string;
}

export const COMMAND_ID = /^[a-z][a-z0-9-]{0,39}$/;
export const MAX_TEMPLATE_CHARS = 8000;
const NEEDS: readonly ContextNeed[] = ['file', 'selection', 'workspace', 'staged-diff'];

const CODE_RULES = 'Use only the supplied editor context. If something you need is not supplied, say so instead of guessing. Be concise.';
const ORG_RULES = 'Answer ONLY from the organization sources supplied in the context (files under organization/, Configuration/ or jarvis-server/ and any approved knowledge). Quote or cite the source name for every rule you state. If the sources do not cover the question, say exactly what is missing and do not invent standards, policies or requirements.';

const b = (id: string, description: string, template: string, extra: Partial<SlashCommand> = {}): SlashCommand => ({
  id, description, template, requires: [], kind: 'prompt', source: 'builtin', ...extra,
});

export const BUILTIN_COMMANDS: readonly SlashCommand[] = [
  b('explain', 'Explain the selected code or current file', `Explain this code in {{language}}: what it does, how it works, and anything surprising. ${CODE_RULES}\n\nFile: {{path}}\n{{args}}\n\n{{code}}`, { requires: ['file'], hint: 'optional focus' }),
  b('fix', 'Find and fix the problem in the selection or file', `Find the bug or problem in this code and propose a fix. Show the corrected code and explain the root cause. Problems reported by the editor are included when available. ${CODE_RULES}\n\nFile: {{path}}\nUser note: {{args}}\nEditor problems:\n{{problems}}\n\n{{code}}`, { requires: ['file'], hint: 'describe the problem' }),
  b('review', 'Review code for bugs, risks and style', `Review this code. List concrete issues ordered by severity (bugs, security, error handling, performance, readability) with the line or snippet each refers to, then a short summary. ${CODE_RULES}\n\nFile: {{path}}\n{{args}}\n\n{{code}}`, { requires: ['file'] }),
  b('refactor', 'Suggest a refactor that keeps behaviour', `Refactor this code for clarity and maintainability without changing behaviour. Show the refactored code and list what changed and why. Follow the project profile when supplied. ${CODE_RULES}\n\nFile: {{path}}\nGoal: {{args}}\n\n{{code}}`, { requires: ['file'], hint: 'goal' }),
  b('test', 'Propose tests for the selected code', `Propose a focused test plan for this code (cases, edge cases, failure modes), using the project's existing test framework if it appears in the context. ${CODE_RULES}\n\nFile: {{path}}\n{{args}}\n\n{{code}}`, { requires: ['file'] }),
  b('generate-tests', 'Write unit tests as a ready-to-review change', `Write unit tests for this code using the project's existing test framework and conventions. Create or extend a test file and return the result as a jarvis-edits change so it can be reviewed as a diff. ${CODE_RULES}\n\nFile: {{path}}\n{{args}}\n\n{{code}}`, { requires: ['file'], kind: 'edits' }),
  b('document', 'Add documentation comments', `Write documentation comments for this code in the idiomatic style of {{language}}. Return the commented code only for the parts that change. ${CODE_RULES}\n\nFile: {{path}}\n{{args}}\n\n{{code}}`, { requires: ['file'] }),
  b('optimize', 'Suggest performance improvements', `Analyse this code for performance (time, memory, I/O). List the real bottlenecks, then show an optimised version of the hot parts. Do not suggest micro-optimisations without a reason. ${CODE_RULES}\n\nFile: {{path}}\n{{args}}\n\n{{code}}`, { requires: ['file'] }),
  b('security-check', 'Check code for security problems', `Audit this code for security problems (injection, unsafe deserialisation, path traversal, secrets, authz, unsafe dependencies, unsafe defaults). For each finding give severity, the vulnerable snippet and a fix. If you find nothing, say what you checked. ${CODE_RULES}\n\nFile: {{path}}\n{{args}}\n\n{{code}}`, { requires: ['file'] }),
  b('search-code', 'Search the workspace index', '', { kind: 'local', action: 'search-code', requires: ['workspace'], hint: 'keywords' }),
  b('git-diff', 'Show current staged and unstaged Git changes', '', { kind: 'local', action: 'git-diff', requires: ['workspace'] }),
  b('run', 'Propose a terminal command (runs only when you click Run)', `The user wants to do this in a terminal: {{args}}\nPlatform: {{platform}}. Propose exactly one command in a single fenced sh code block, then explain what it does and any risk. Do not claim to have run it. Prefer commands defined in the project (for example package.json scripts) when the context shows them.`, { action: 'run', hint: 'what to do' }),
  b('commit', 'Draft a commit message from the staged diff', `Write a commit message for the staged changes below. First line: imperative, at most 72 characters. Then a blank line and a short body of bullet points for what changed and why. Output only the message inside a single fenced text code block.\n\nStaged diff:\n{{diff}}`, { action: 'commit', requires: ['staged-diff'] }),
  b('create-api', 'Scaffold an API endpoint as multi-file changes', `Scaffold this API endpoint following the conventions of this project (routing style, validation, error handling, tests): {{args}}\nReturn the new and changed files as one jarvis-edits change. ${CODE_RULES}`, { kind: 'edits', requires: ['workspace'], hint: 'endpoint description' }),
  b('create-component', 'Scaffold a UI component as multi-file changes', `Scaffold this UI component following the conventions of this project (framework, styling, file layout, tests): {{args}}\nReturn the new and changed files as one jarvis-edits change. ${CODE_RULES}`, { kind: 'edits', requires: ['workspace'], hint: 'component description' }),
  b('create-db', 'Scaffold a database schema or migration as multi-file changes', `Scaffold this database change following the conventions of this project (migration tool, naming, types, rollback): {{args}}\nReturn the new and changed files as one jarvis-edits change. Never include real credentials or connection strings. ${CODE_RULES}`, { kind: 'edits', requires: ['workspace'], hint: 'schema description' }),
  b('deploy', 'Show the documented deploy steps (never deploys by itself)', '', { kind: 'action', action: 'deploy', requires: ['workspace'] }),
  b('org-standards', 'Organization standards that apply to this work', `${ORG_RULES}\nQuestion: {{args}}\nSummarise the organization standards that apply, as a checklist.`, { kind: 'org', org: 'org-standards', hint: 'topic' }),
  b('architecture', 'Organization architecture guidance', `${ORG_RULES}\nQuestion: {{args}}\nExplain the relevant architecture, boundaries and contracts.`, { kind: 'org', org: 'architecture', hint: 'topic' }),
  b('coding-guidelines', 'Organization coding and engineering guidelines', `${ORG_RULES}\nQuestion: {{args}}\nList the coding and engineering guidelines that apply.`, { kind: 'org', org: 'coding-guidelines', hint: 'topic' }),
  b('security-policy', 'Organization security, privacy and data policy', `${ORG_RULES}\nQuestion: {{args}}\nList the security, privacy and data rules that apply and what they mean for the change at hand.`, { kind: 'org', org: 'security-policy', hint: 'topic' }),
  b('project-context', 'Project context from the organization registry and this workspace', `${ORG_RULES}\nQuestion: {{args}}\nDescribe this project: its role, dependencies, contracts and the conventions detected in the workspace profile.`, { kind: 'org', org: 'project-context', hint: 'topic' }),
  b('rag-search', 'Answer from workspace code plus approved JARVIS knowledge', `Answer the question using ONLY the retrieved workspace snippets and approved JARVIS knowledge supplied in the context. Cite file paths or knowledge labels. If they do not contain the answer, say so.\nQuestion: {{args}}`, { action: 'rag-search', requires: ['workspace'], hint: 'question' }),
  b('knowledge-search', 'Search approved JARVIS knowledge (episodes, memory, documents)', '', { kind: 'local', action: 'knowledge-search', hint: 'keywords' }),
];

export interface ParsedInput { kind: 'slash'; id: string; args: string }
export interface PlainInput { kind: 'text'; text: string }

/** `/id rest of the line` -> slash; anything else is plain chat. Ids are lower-case and hyphenated. */
export function parseSlashInput(input: string): ParsedInput | PlainInput {
  const match = /^\s*\/([A-Za-z][A-Za-z0-9-]*)(?:\s+([\s\S]*))?$/.exec(input);
  if (!match) return { kind: 'text', text: input };
  return { kind: 'slash', id: match[1]!.toLowerCase(), args: (match[2] ?? '').trim() };
}

export interface Mention { kind: 'file' | 'folder' | 'symbol'; value: string }

/** Extracts @file:<path>, @folder:<path> and @symbol:<name> mentions (value may be "quoted with spaces"). */
export function parseMentions(text: string): { text: string; mentions: Mention[] } {
  const mentions: Mention[] = [];
  const cleaned = text.replace(/@(file|folder|symbol):(?:"([^"]+)"|(\S+))/g, (_all, kind: Mention['kind'], quoted?: string, bare?: string) => {
    const trailing = quoted === undefined ? (/[.,;:)]+$/.exec(bare ?? '')?.[0] ?? '') : '';
    const value = quoted ?? (bare ?? '').slice(0, (bare ?? '').length - trailing.length);
    if (value && mentions.length < 12) mentions.push({ kind, value });
    return trailing;
  }).replace(/[ \t]{2,}/g, ' ').trim();
  return { text: cleaned, mentions };
}

/** Single-pass `{{name}}` substitution: substituted values are never re-expanded. Unknown names become empty. */
export function renderTemplate(template: string, values: Record<string, string | undefined>): string {
  return template.replace(/\{\{\s*([a-z][a-z0-9_]*)\s*\}\}/gi, (_all, name: string) => values[name.toLowerCase()] ?? '');
}

export function missingContext(command: SlashCommand, available: readonly ContextNeed[]): ContextNeed[] {
  return command.requires.filter((need) => !available.includes(need));
}

const NEED_TEXT: Record<ContextNeed, string> = {
  file: 'an open file', selection: 'a text selection', workspace: 'an open workspace folder', 'staged-diff': 'staged git changes',
};
export const describeNeeds = (needs: readonly ContextNeed[]) => needs.map((need) => NEED_TEXT[need]).join(' and ');

export interface CustomCommandResult { command?: SlashCommand; error?: string }

/** Parses one `.jarvis/commands/<id>.md` file: optional front-matter (description, requires, edits) then the template. */
export function parseCustomCommand(fileName: string, content: string, reserved: ReadonlySet<string>): CustomCommandResult {
  const id = fileName.replace(/\.md$/i, '').toLowerCase();
  if (!COMMAND_ID.test(id)) return { error: `${fileName}: the file name must be a lower-case id such as "my-command.md".` };
  if (reserved.has(id)) return { error: `${fileName}: "/${id}" is a built-in command and cannot be replaced.` };
  let body = content.replace(/^﻿/, '').replace(/\r\n/g, '\n');
  const meta: Record<string, string> = {};
  const front = /^---\n([\s\S]*?)\n---\n?/.exec(body);
  if (front) {
    for (const line of front[1]!.split('\n')) {
      const pair = /^([A-Za-z][A-Za-z-]*)\s*:\s*(.*)$/.exec(line.trim());
      if (pair) meta[pair[1]!.toLowerCase()] = pair[2]!.trim().replace(/^["']|["']$/g, '');
    }
    body = body.slice(front[0].length);
  }
  const template = body.trim();
  if (!template) return { error: `${fileName}: the template is empty.` };
  if (template.length > MAX_TEMPLATE_CHARS) return { error: `${fileName}: the template is longer than ${MAX_TEMPLATE_CHARS} characters.` };
  const requires: ContextNeed[] = [];
  const rawRequires = (meta['requires'] ?? '').replace(/^\[|\]$/g, '');
  for (const part of rawRequires.split(',').map((item) => item.trim().toLowerCase()).filter(Boolean)) {
    if (!(NEEDS as readonly string[]).includes(part)) return { error: `${fileName}: unknown requirement "${part}" (use ${NEEDS.join(', ')}).` };
    requires.push(part as ContextNeed);
  }
  const edits = /^(true|yes)$/i.test(meta['edits'] ?? '');
  return {
    command: {
      id, description: (meta['description'] || `Custom command from ${fileName}`).slice(0, 200), template, requires,
      kind: edits ? 'edits' : 'prompt', source: 'custom', ...(meta['hint'] ? { hint: meta['hint'].slice(0, 60) } : {}),
    },
  };
}

export class CommandRegistry {
  private readonly commands = new Map<string, SlashCommand>();
  readonly loadErrors: string[] = [];

  constructor(builtins: readonly SlashCommand[] = BUILTIN_COMMANDS) {
    for (const command of builtins) this.register(command);
  }

  register(command: SlashCommand): void {
    if (!COMMAND_ID.test(command.id)) throw new Error(`Invalid command id "${command.id}".`);
    const existing = this.commands.get(command.id);
    if (existing && (existing.source === 'builtin' || command.source === 'builtin')) throw new Error(`Command "/${command.id}" is already registered.`);
    this.commands.set(command.id, command);
  }

  get(id: string): SlashCommand | undefined { return this.commands.get(id.toLowerCase()); }

  list(): SlashCommand[] { return [...this.commands.values()].sort((a, b2) => a.id.localeCompare(b2.id)); }

  /** Commands whose id starts with the typed prefix, for autocomplete. */
  suggest(prefix: string): SlashCommand[] {
    const needle = prefix.replace(/^\//, '').toLowerCase();
    return this.list().filter((command) => command.id.startsWith(needle));
  }

  /** Replaces all custom commands with the parsed set; invalid files are reported in loadErrors and skipped. */
  loadCustom(files: ReadonlyArray<{ name: string; content: string }>): { added: string[]; errors: string[] } {
    for (const [id, command] of [...this.commands]) if (command.source === 'custom') this.commands.delete(id);
    const reserved = new Set([...this.commands.values()].filter((c) => c.source === 'builtin').map((c) => c.id));
    const added: string[] = [];
    const errors: string[] = [];
    for (const file of files.slice(0, 50)) {
      const result = parseCustomCommand(file.name, file.content, reserved);
      if (result.error) { errors.push(result.error); continue; }
      if (this.commands.has(result.command!.id)) { errors.push(`${file.name}: duplicate command "/${result.command!.id}".`); continue; }
      this.commands.set(result.command!.id, result.command!);
      added.push(result.command!.id);
    }
    this.loadErrors.splice(0, this.loadErrors.length, ...errors);
    return { added, errors };
  }
}
