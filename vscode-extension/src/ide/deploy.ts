/**
 * /deploy support (E3:D4.20): finds the deploy steps the project DOCUMENTS. It never deploys and never invents steps:
 * commands come only from fenced code blocks under deploy/release/publish headings and from package.json scripts
 * named deploy*, release* or publish*. The extension then asks for explicit confirmation of each command.
 */

export interface DeployStep { command: string; source: string; section: string }

const SHELL_LANGS = new Set(['', 'sh', 'bash', 'shell', 'zsh', 'console', 'powershell', 'pwsh', 'ps1', 'cmd', 'bat', 'terminal']);

/** Likely documentation files, from a list of workspace-relative paths. */
export function deployDocCandidates(paths: readonly string[]): string[] {
  return paths.filter((path) => /(^|\/)(readme|deploy|deployment|release|runbook|operations)[^/]*\.md$/i.test(path) || /(^|\/)docs\/[^/]*(deploy|release|runbook)[^/]*\.md$/i.test(path)).slice(0, 12);
}

export function extractDeploySteps(source: string, markdown: string): DeployStep[] {
  const steps: DeployStep[] = [];
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  let sectionLevel = 0;
  let sectionTitle = '';
  let inDeploySection = false;
  let fence: { lang: string; lines: string[] } | undefined;
  for (const line of lines) {
    if (fence) {
      if (/^\s*```/.test(line)) {
        if (inDeploySection && SHELL_LANGS.has(fence.lang)) {
          let pending = '';
          for (const raw of fence.lines) {
            const text = raw.replace(/^\s*(\$|PS [^>]*>|>)\s+/, '').trim();
            if (!text || text.startsWith('#') || text.startsWith('//') || text.startsWith('REM ')) continue;
            if (text.endsWith('\\')) { pending += text.slice(0, -1).trim() + ' '; continue; }
            const command = (pending + text).trim();
            pending = '';
            if (command.length <= 500 && !steps.some((step) => step.command === command && step.source === source)) steps.push({ command, source, section: sectionTitle });
          }
        }
        fence = undefined;
      } else fence.lines.push(line);
      continue;
    }
    const open = /^\s*```\s*([A-Za-z0-9+-]*)/.exec(line);
    if (open) { fence = { lang: (open[1] ?? '').toLowerCase(), lines: [] }; continue; }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      const level = heading[1]!.length;
      if (inDeploySection && level <= sectionLevel) inDeploySection = false;
      if (!inDeploySection && /deploy|release|publish|rollout|go.live/i.test(heading[2]!)) { inDeploySection = true; sectionLevel = level; sectionTitle = heading[2]!.trim().slice(0, 80); }
    }
  }
  return steps.slice(0, 30);
}

export function deployStepsFromPackageJson(packageJson: string): DeployStep[] {
  try {
    const scripts = (JSON.parse(packageJson) as { scripts?: Record<string, unknown> }).scripts ?? {};
    return Object.keys(scripts).filter((name) => /^(pre|post)?(deploy|release|publish)/i.test(name) && typeof scripts[name] === 'string')
      .slice(0, 10).map((name) => ({ command: `npm run ${name}`, source: 'package.json', section: `scripts.${name}: ${String(scripts[name]).slice(0, 80)}` }));
  } catch { return []; }
}
