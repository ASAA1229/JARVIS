/**
 * Agent mode loop (E3:D4.20). The model proposes a plan, multi-file edits and commands. This loop only orchestrates:
 * every effect goes through an injected dependency that asks the user first.
 *
 *  - Edits are applied only for files the user accepted in review, and never for protected (secret/excluded) paths.
 *  - Every command needs its own approval; nothing runs from an earlier "yes".
 *  - A failing test/build command feeds its (redacted, trimmed) output back to the model for a fix, at most
 *    `maxFixIterations` times, and the number of commands per run and model calls per run are capped.
 */
import { redactText } from '../../redact';
import { parseEditPlan, type EditPlan, type PlannedChange, type ProposedCommand } from '../diff/editPlan';
import { classifyKind, commandNamesProtectedFile, isDangerousCommand, isProtectedPath } from '../safety';

export interface AgentLimits { maxFixIterations: number; maxCommands: number; maxModelCalls: number }
export const DEFAULT_AGENT_LIMITS: AgentLimits = { maxFixIterations: 3, maxCommands: 6, maxModelCalls: 5 };

export interface CommandOutcome { exitCode: number | undefined; output: string }

export interface AgentDeps {
  /** Sends a prompt (the task, then follow-ups) and returns the full assistant reply. */
  ask(prompt: string): Promise<string>;
  planChanges(plan: EditPlan): Promise<PlannedChange[]>;
  /** Shows the changes and returns the paths the user accepted. Must not apply anything. */
  reviewChanges(changes: PlannedChange[], plan: EditPlan): Promise<string[]>;
  applyChanges(changes: PlannedChange[]): Promise<void>;
  /** Asks the user about ONE command. */
  approveCommand(command: ProposedCommand, info: { dangerous: boolean; ordinal: number }): Promise<boolean>;
  runCommand(command: string): Promise<CommandOutcome>;
  excludes(): readonly string[];
  report(message: string): void;
}

export type AgentStatus = 'completed' | 'no-plan' | 'rejected' | 'stopped' | 'fix-limit' | 'model-limit';
export interface AgentResult {
  status: AgentStatus;
  modelCalls: number;
  fixIterations: number;
  applied: string[];
  commandsRun: string[];
  skippedCommands: string[];
  lastReply: string;
}

const TAIL_CHARS = 4000;

export async function runAgent(task: string, deps: AgentDeps, limits: AgentLimits = DEFAULT_AGENT_LIMITS): Promise<AgentResult> {
  const result: AgentResult = { status: 'completed', modelCalls: 0, fixIterations: 0, applied: [], commandsRun: [], skippedCommands: [], lastReply: '' };
  let prompt = task;
  while (true) {
    if (result.modelCalls >= limits.maxModelCalls) { result.status = 'model-limit'; return result; }
    result.modelCalls += 1;
    const reply = await deps.ask(prompt);
    result.lastReply = reply;
    const parsed = parseEditPlan(reply);
    if (!parsed.plan) {
      deps.report(parsed.error ?? 'No plan.');
      result.status = result.modelCalls === 1 ? 'no-plan' : 'stopped';
      return result;
    }
    const plan = parsed.plan;
    const planned = await deps.planChanges(plan);
    const applicable = planned.filter((change) => !change.error && !isProtectedPath(change.path, deps.excludes()));
    if (planned.length) {
      const accepted = new Set(await deps.reviewChanges(planned, plan));
      const toApply = applicable.filter((change) => accepted.has(change.path));
      if (toApply.length) {
        await deps.applyChanges(toApply);
        for (const change of toApply) if (!result.applied.includes(change.path)) result.applied.push(change.path);
      } else if (plan.edits.length) {
        deps.report('No changes were accepted; stopping.');
        result.status = 'rejected';
        return result;
      }
    }

    let failure: { command: string; output: string } | undefined;
    for (const proposed of plan.commands) {
      if (failure) { result.skippedCommands.push(proposed.command); continue; }
      if (result.commandsRun.length >= limits.maxCommands) { deps.report(`Command limit (${limits.maxCommands}) reached; skipping "${proposed.command}".`); result.skippedCommands.push(proposed.command); continue; }
      if (commandNamesProtectedFile(proposed.command)) { deps.report(`Refused a command that names a secret file: ${proposed.command}`); result.skippedCommands.push(proposed.command); continue; }
      const approved = await deps.approveCommand(proposed, { dangerous: isDangerousCommand(proposed.command), ordinal: result.commandsRun.length + 1 });
      if (!approved) { result.skippedCommands.push(proposed.command); continue; }
      const outcome = await deps.runCommand(proposed.command);
      result.commandsRun.push(proposed.command);
      if (outcome.exitCode !== undefined && outcome.exitCode !== 0 && classifyKind(proposed.command) !== 'other') {
        failure = { command: proposed.command, output: outcome.output };
      }
    }

    if (!failure) { result.status = 'completed'; return result; }
    if (result.fixIterations >= limits.maxFixIterations) {
      deps.report(`"${failure.command}" is still failing after ${limits.maxFixIterations} fix attempts; stopping.`);
      result.status = 'fix-limit';
      return result;
    }
    result.fixIterations += 1;
    const output = redactText(failure.output.length > TAIL_CHARS ? failure.output.slice(-TAIL_CHARS) : failure.output);
    prompt = `The command \`${failure.command}\` failed. Output (tail):\n\n${output}\n\nPropose the smallest fix as a new jarvis-edits block. Do not repeat changes that were already applied.`;
  }
}
