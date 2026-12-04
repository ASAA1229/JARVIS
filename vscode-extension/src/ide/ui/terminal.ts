import * as vscode from 'vscode';
import { stripAnsi, tail } from '../../episodes';
import { commandNamesProtectedFile, isDangerousCommand } from '../safety';
import type { CommandOutcome } from '../agent/loop';

const TERMINAL_NAME = 'JARVIS';

function terminal(cwd?: string): vscode.Terminal {
  const existing = vscode.window.terminals.find((t) => t.name === TERMINAL_NAME && t.exitStatus === undefined);
  return existing ?? vscode.window.createTerminal({ name: TERMINAL_NAME, ...(cwd ? { cwd } : {}) });
}

async function waitForIntegration(term: vscode.Terminal, ms: number): Promise<vscode.TerminalShellIntegration | undefined> {
  if (term.shellIntegration) return term.shellIntegration;
  return new Promise((resolve) => {
    const timer = setTimeout(() => { sub.dispose(); resolve(term.shellIntegration); }, ms);
    const sub = vscode.window.onDidChangeTerminalShellIntegration((event) => {
      if (event.terminal === term) { clearTimeout(timer); sub.dispose(); resolve(event.shellIntegration); }
    });
  });
}

/**
 * Runs a command in a VS Code terminal. Call this ONLY after the user explicitly asked for it (clicked Run, or approved the
 * agent's command). With shell integration the exit code and output tail come back; otherwise the command is sent and
 * the outcome is unknown.
 */
export async function runInTerminal(command: string, cwd: string | undefined, capture: boolean): Promise<CommandOutcome> {
  const term = terminal(cwd);
  term.show(true);
  if (capture) {
    const integration = await waitForIntegration(term, 4000);
    if (integration) {
      const execution = integration.executeCommand(command);
      let output = '';
      const reader = (async () => { try { for await (const chunk of execution.read()) output = tail(output + chunk, 12_000); } catch { /* stream ended */ } })();
      const exitCode = await new Promise<number | undefined>((resolve) => {
        const sub = vscode.window.onDidEndTerminalShellExecution((event) => {
          if (event.execution === execution) { sub.dispose(); resolve(event.exitCode); }
        });
        setTimeout(() => { sub.dispose(); resolve(undefined); }, 10 * 60_000);
      });
      await Promise.race([reader, new Promise((resolve) => setTimeout(resolve, 500))]);
      return { exitCode, output: stripAnsi(output).replace(/\r/g, '') };
    }
  }
  term.sendText(command, true);
  return { exitCode: undefined, output: '(The command was sent to the terminal; its output was not captured because shell integration is unavailable.)' };
}

/** Extra confirmation text for risky commands. The caller shows it in a modal; the user decides. */
export function riskNote(command: string): string | undefined {
  if (commandNamesProtectedFile(command)) return 'This command names a secret file. JARVIS will not run it.';
  if (isDangerousCommand(command)) return 'This command looks destructive or irreversible. Read it carefully before running.';
  return undefined;
}

export async function confirmRun(command: string, title: string, options: { strict?: boolean } = {}): Promise<boolean> {
  const risk = riskNote(command);
  if (risk && commandNamesProtectedFile(command)) { void vscode.window.showErrorMessage(risk); return false; }
  const detail = `${risk ? risk + '\n\n' : ''}${command}`;
  if (!options.strict && !risk) return true; // the click on Run was the confirmation
  const choice = await vscode.window.showWarningMessage(title, { modal: true, detail }, 'Run in terminal');
  return choice === 'Run in terminal';
}
