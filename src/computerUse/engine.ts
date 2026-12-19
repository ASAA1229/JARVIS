/**
 * Computer-use engine: every pointer action runs as observe -> resolve -> act ->
 * observe -> verify.
 *
 * Retries are deliberately narrow. JARVIS retries only when it can show nothing
 * happened: the target was not found yet, a guard refused the point before any
 * input was sent, or (with an `expect`) the screen did not change at all. It never
 * retries after a timeout (side effects unknown) or after the UI changed in an
 * unexpected way, so a click is not repeated blindly.
 *
 * Manual takeover: the first observation pins the foreground process, and the
 * engine remembers where it left the cursor. If the person moves the mouse or
 * switches windows between attempts, the engine stops and hands control back.
 */
import { setTimeout as delay } from 'node:timers/promises';
import { ExecutionResult, VerificationOutcome } from '../core/types.js';
import { WindowsAgentError, classifyPowerShellError } from '../adapters/windowsWindows.js';
import {
  ComputerUseInputError, assessChange, cursorMovedByUser, rectContains, resolveTarget, summarizeObservation, unmetExpectations,
  validateExpectProcess, validateExpectation, validatePoint, validateSelector,
} from './analysis.js';
import { PointerAction, Rect, ResolvedTarget, ScreenDriver, ScreenObservation, TargetSelector } from './types.js';

export const COMPUTER_USE_OPERATIONS = [
  'screen:list_monitors',
  'screen:observe',
  'screen:read_text',
  'desktop:mouse_move',
  'desktop:mouse_click',
  'desktop:scroll',
  'desktop:click_element',
] as const;
export type ComputerUseOperation = typeof COMPUTER_USE_OPERATIONS[number];

export function isComputerUseOperation(operation: string): operation is ComputerUseOperation {
  return (COMPUTER_USE_OPERATIONS as readonly string[]).includes(operation);
}

export interface ComputerUseOptions {
  /** Wait for the UI to settle after input before observing again. */
  settleMs?: number;
  /** Wait before re-resolving a target that was not found yet. */
  retryDelayMs?: number;
  /** Told about each target before input and about each result; used by the visual overlay. */
  observer?: ComputerUseObserver;
}

export interface TargetEvent {
  operation: string;
  action: PointerAction;
  /** What will be acted on: the resolved control, or a small box around the point. */
  bounds: Rect;
  label?: string;
  source?: 'uia' | 'ocr';
  window: Rect;
  monitorIndex: number;
  attempt: number;
}

export interface ResultEvent {
  operation: string;
  result: ExecutionResult;
  bounds?: Rect;
  monitorIndex?: number;
}

/**
 * Observers may show progress but can never change or block an action: they are
 * awaited for at most OBSERVER_BUDGET_MS and their errors are ignored.
 */
export interface ComputerUseObserver {
  onTarget?(event: TargetEvent): void | Promise<void>;
  onResult?(event: ResultEvent): void | Promise<void>;
}

const OBSERVER_BUDGET_MS = 600;

async function notify(callback: (() => void | Promise<void>) | undefined): Promise<void> {
  if (!callback) return;
  try {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.resolve().then(callback),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, OBSERVER_BUDGET_MS); timer.unref(); }),
    ]).finally(() => clearTimeout(timer));
  } catch {
    // Drawing progress must never affect the action itself.
  }
}

export type LocateResult =
  | { ok: true; target: ResolvedTarget; window: ScreenObservation['window']; monitorIndex: number }
  | { ok: false; message: string; reason: string; candidates: string[] };

interface CallContext {
  bounds?: Rect;
  monitorIndex?: number;
}

interface Attempt {
  attempt: number;
  target?: { source: string; label: string; x: number; y: number };
  mechanism?: string;
  result: string;
  signals?: string[];
  unmet?: string[];
}

class Takeover extends Error {}

export class ComputerUseEngine {
  private readonly settleMs: number;
  private readonly retryDelayMs: number;
  private readonly observer?: ComputerUseObserver;

  constructor(private readonly driver: ScreenDriver, options: ComputerUseOptions = {}) {
    this.settleMs = options.settleMs ?? 400;
    this.retryDelayMs = options.retryDelayMs ?? 500;
    this.observer = options.observer;
  }

  public isSupportedHost(): boolean {
    return this.driver.isSupportedHost();
  }

  public async execute(operation: string, parameters: Record<string, unknown>, signal?: AbortSignal): Promise<ExecutionResult> {
    const evidence = { host: 'windows', operation, mechanism: 'computer-use engine (UI Automation + local OCR + pointer)' };
    if (!this.driver.isSupportedHost()) {
      return { success: false, outcome: VerificationOutcome.VERIFIED_FAILURE, error: 'Computer use is available only on a Windows host.', failureKind: 'unsupported', evidence };
    }
    try {
      if (signal?.aborted) throw new WindowsAgentError('cancelled', 'Cancelled before execution.');
      switch (operation) {
        case 'screen:list_monitors': {
          const monitors = await this.driver.listMonitors(signal);
          return { success: true, outcome: VerificationOutcome.VERIFIED_SUCCESS, data: { monitors }, evidence: { ...evidence, monitors: monitors.length } };
        }
        case 'screen:observe':
        case 'screen:read_text': {
          const includeText = operation === 'screen:read_text';
          const observation = await this.driver.observe({ expectProcess: validateExpectProcess(parameters.expectProcess), includeText }, signal);
          return {
            success: true,
            outcome: VerificationOutcome.VERIFIED_SUCCESS,
            data: summarizeObservation(observation, includeText),
            evidence: { ...evidence, elements: observation.elements.length, textLines: observation.text?.length, localOnly: true, pixelsRetained: false },
          };
        }
        case 'desktop:mouse_move':
        case 'desktop:mouse_click':
        case 'desktop:scroll':
        case 'desktop:click_element':
        {
          const context: CallContext = {};
          const result = await this.verifiedPointer(operation, parameters, signal, context).catch((error) => this.failure(operation, error, signal));
          await notify(this.observer?.onResult && (() => this.observer!.onResult!({ operation, result, bounds: context.bounds, monitorIndex: context.monitorIndex })));
          return result;
        }
        default:
          return { success: false, outcome: VerificationOutcome.VERIFIED_FAILURE, error: 'Unsupported computer-use operation.', failureKind: 'unsupported', evidence };
      }
    } catch (error) {
      return this.failure(operation, error, signal);
    }
  }

  /** Failures raised before any input was sent (validation, observation, guards). */
  private failure(operation: string, error: unknown, signal?: AbortSignal): ExecutionResult {
    const evidence = { host: 'windows', operation, mechanism: 'computer-use engine (UI Automation + local OCR + pointer)' };
    if (error instanceof ComputerUseInputError) {
      return { success: false, outcome: VerificationOutcome.VERIFIED_FAILURE, error: error.message, failureKind: /policy blocks/.test(error.message) ? 'blocked' : 'unsupported', evidence: { ...evidence, inputValidated: false } };
    }
    const classified = classifyPowerShellError(error, signal);
    return { success: false, outcome: VerificationOutcome.VERIFIED_FAILURE, error: classified.message, failureKind: classified.kind, interrupted: classified.kind === 'cancelled' ? true : undefined, evidence: { ...evidence, inputSent: false } };
  }

  /**
   * Find a control the same way a click would (UI Automation first, then local
   * OCR), without acting. Used by teaching mode to point at things.
   */
  public async locate(parameters: Record<string, unknown>, signal?: AbortSignal): Promise<LocateResult> {
    const selector = validateSelector(parameters);
    const expectProcess = validateExpectProcess(parameters.expectProcess);
    let observation = await this.driver.observe({ expectProcess, includeText: Boolean(selector.text) }, signal);
    let resolution = resolveTarget(observation, selector);
    if (!resolution.ok && resolution.needsText) {
      observation = await this.driver.observe({ expectProcess, includeText: true }, signal);
      resolution = resolveTarget(observation, selector);
    }
    if (!resolution.ok) return { ok: false, message: resolution.message, reason: resolution.reason, candidates: resolution.candidates };
    return { ok: true, target: resolution.target, window: observation.window, monitorIndex: observation.monitorIndex };
  }

  private async verifiedPointer(operation: ComputerUseOperation, parameters: Record<string, unknown>, signal: AbortSignal | undefined, context: CallContext): Promise<ExecutionResult> {
    // Validate everything up front; nothing is observed or sent for bad input.
    let expectProcess = validateExpectProcess(parameters.expectProcess);
    const expectation = validateExpectation(parameters.expect);
    const retries = parameters.retries === undefined ? 1 : parameters.retries;
    if (!Number.isInteger(retries) || (retries as number) < 0 || (retries as number) > 2) throw new ComputerUseInputError('retries must be 0, 1 or 2.');
    const maxAttempts = 1 + (retries as number);
    const button = parameters.button === undefined ? 'left' : parameters.button;
    if (button !== 'left' && button !== 'right') throw new ComputerUseInputError("button must be 'left' or 'right'.");
    const clicks = parameters.clicks === undefined ? 1 : parameters.clicks;
    if (clicks !== 1 && clicks !== 2) throw new ComputerUseInputError('clicks must be 1 or 2.');
    let selector: TargetSelector | undefined;
    let fixedPoint: { x: number; y: number } | undefined;
    let direction: 'up' | 'down' | 'left' | 'right' = 'down';
    let amount = 3;
    if (operation === 'desktop:click_element') {
      selector = validateSelector(parameters);
    } else if (operation === 'desktop:scroll') {
      if (!['up', 'down', 'left', 'right'].includes(parameters.direction as string)) throw new ComputerUseInputError("direction must be 'up', 'down', 'left' or 'right'.");
      direction = parameters.direction as typeof direction;
      amount = parameters.amount === undefined ? 3 : parameters.amount as number;
      if (!Number.isInteger(amount) || amount < 1 || amount > 15) throw new ComputerUseInputError('amount must be 1-15 wheel notches.');
      if (parameters.x !== undefined || parameters.y !== undefined) fixedPoint = validatePoint(parameters.x, parameters.y);
    } else {
      fixedPoint = validatePoint(parameters.x, parameters.y);
    }

    const attempts: Attempt[] = [];
    let cursorLeftAt: { x: number; y: number } | undefined;
    let pinnedPid: number | undefined;
    let needsText = Boolean(selector?.text) || Boolean(expectation?.textVisible);

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (signal?.aborted) throw new WindowsAgentError('cancelled', 'The action was cancelled.');
      if (attempt > 1) await delay(this.retryDelayMs, undefined, { signal });
      const before = await this.driver.observe({ expectProcess, includeText: needsText }, signal);
      try {
        this.checkTakeover(before, pinnedPid, cursorLeftAt);
      } catch (takeover) {
        return this.handBack(operation, (takeover as Error).message, attempts);
      }
      // Pin the window seen first: later attempts must act on the same application.
      pinnedPid = before.window.pid;
      expectProcess = expectProcess ?? (/^[A-Za-z0-9._-]{1,64}$/.test(before.window.process) ? before.window.process : undefined);

      let target: ResolvedTarget | undefined;
      let action: PointerAction;
      if (selector) {
        const resolution = resolveTarget(before, selector);
        if (!resolution.ok) {
          if (resolution.needsText && !needsText) {
            // No accessible control matched: read the window text locally and try again at once.
            needsText = true;
            attempt--;
            continue;
          }
          attempts.push({ attempt, result: resolution.reason });
          if (resolution.reason === 'not_found' && attempt < maxAttempts) continue;
          return {
            success: false,
            outcome: VerificationOutcome.VERIFIED_FAILURE,
            error: resolution.message,
            failureKind: resolution.reason === 'blocked' ? 'blocked' : 'unavailable',
            data: { candidates: resolution.candidates },
            evidence: { operation, inputSent: false, attempts, window: before.window.process },
          };
        }
        target = resolution.target;
        action = {
          kind: 'click', x: target.point.x, y: target.point.y, button: button as 'left' | 'right', clicks: clicks as 1 | 2,
          ...(target.source === 'uia' && target.element?.name ? { expectName: target.element.name } : {}),
          preferInvoke: target.source === 'uia',
        };
      } else if (operation === 'desktop:scroll') {
        const b = before.window.bounds;
        const point = fixedPoint ?? { x: Math.round(b.x + b.width / 2), y: Math.round(b.y + b.height / 2) };
        action = { kind: 'scroll', x: point.x, y: point.y, direction, amount };
      } else {
        if (!rectContains(before.window.bounds, fixedPoint!)) {
          return { success: false, outcome: VerificationOutcome.VERIFIED_FAILURE, error: 'The point is outside the target window; no input was sent.', failureKind: 'target_mismatch', evidence: { operation, inputSent: false, window: before.window } };
        }
        action = operation === 'desktop:mouse_move'
          ? { kind: 'move', ...fixedPoint! }
          : { kind: 'click', ...fixedPoint!, button: button as 'left' | 'right', clicks: clicks as 1 | 2 };
      }

      context.bounds = target?.bounds ?? { x: action.x - 12, y: action.y - 12, width: 24, height: 24 };
      context.monitorIndex = before.monitorIndex;
      await notify(this.observer?.onTarget && (() => this.observer!.onTarget!({
        operation, action, bounds: context.bounds!, label: target?.label, source: target?.source, window: before.window.bounds, monitorIndex: before.monitorIndex, attempt,
      })));
      if (signal?.aborted) throw new WindowsAgentError('cancelled', 'The action was cancelled.');

      let pointer;
      try {
        pointer = await this.driver.pointer(action, { expectProcess }, signal);
      } catch (error) {
        const classified = classifyPowerShellError(error, signal);
        if (classified.kind === 'target_mismatch' && attempt < maxAttempts) {
          // Every target_mismatch guard fires before input: safe to observe and resolve again.
          attempts.push({ attempt, result: 'guard:' + classified.message });
          continue;
        }
        if (classified.kind === 'timeout' || classified.kind === 'cancelled') {
          attempts.push({ attempt, result: classified.kind });
          return { success: false, outcome: VerificationOutcome.UNCERTAIN, error: classified.message + ' Check the screen before retrying.', failureKind: classified.kind, interrupted: classified.kind === 'cancelled' ? true : undefined, evidence: { operation, attempts, inputSent: 'unknown' } };
        }
        throw classified;
      }
      cursorLeftAt = pointer.cursor;
      const record: Attempt = { attempt, mechanism: pointer.mechanism, result: 'sent', ...(target ? { target: { source: target.source, label: target.label, x: target.point.x, y: target.point.y } } : {}) };
      attempts.push(record);

      let after: ScreenObservation;
      try {
        await delay(this.settleMs, undefined, { signal });
        after = await this.driver.observe({ expectProcess: undefined, includeText: Boolean(expectation?.textVisible) }, signal);
      } catch (error) {
        const classified = classifyPowerShellError(error, signal);
        return { success: false, outcome: VerificationOutcome.UNCERTAIN, error: 'Input was delivered, but the result could not be observed: ' + classified.message, failureKind: classified.kind, interrupted: classified.kind === 'cancelled' ? true : undefined, evidence: { operation, attempts, inputSent: true, verification: 'after-observation failed' } };
      }
      const change = assessChange(before, after);
      record.signals = change.signals;
      const data = {
        action: action.kind,
        ...(target ? { target: record.target } : { point: { x: action.x, y: action.y } }),
        mechanism: pointer.mechanism,
        changeObserved: change.changed,
        changedRegion: change.changedRegion,
        window: { process: after.window.process, title: after.window.title },
      };
      const baseEvidence = { operation, attempts, change, inputSent: true, cursor: pointer.cursor };

      if (expectation) {
        const unmet = unmetExpectations(after, expectation);
        record.unmet = unmet;
        if (!unmet.length) return { success: true, outcome: VerificationOutcome.VERIFIED_SUCCESS, data: { ...data, expectationMet: true }, evidence: { ...baseEvidence, verification: 'expectation met after action' } };
        if (!change.changed && attempt < maxAttempts && operation !== 'desktop:mouse_move') {
          record.result = 'no_change';
          continue; // Nothing happened at all, so one more try cannot double an effect.
        }
        return {
          success: false,
          outcome: change.changed ? VerificationOutcome.PARTIAL_SUCCESS : VerificationOutcome.VERIFIED_FAILURE,
          error: change.changed
            ? `Input was delivered and the screen changed, but ${unmet.join(', ')} did not match. Not retried, to avoid repeating the action.`
            : `Input was delivered but nothing changed and ${unmet.join(', ')} did not match.`,
          data: { ...data, expectationMet: false, unmet },
          evidence: { ...baseEvidence, verification: 'expectation not met' },
        };
      }
      // No expectation: report what was observed and never retry, because an
      // unchanged screen may still mean success (for example an already-selected tab).
      return {
        success: true,
        outcome: VerificationOutcome.PARTIAL_SUCCESS,
        data,
        evidence: { ...baseEvidence, verification: change.changed ? 'screen change observed; intent not independently verified' : 'input delivered; no visible change observed' },
      };
    }
    return {
      success: false,
      outcome: VerificationOutcome.VERIFIED_FAILURE,
      error: 'The target could not be acted on after ' + maxAttempts + ' attempts.',
      failureKind: 'unavailable',
      evidence: { operation, attempts, inputSent: attempts.some((a) => a.result === 'sent' || a.result === 'no_change') },
    };
  }

  private checkTakeover(observation: ScreenObservation, pinnedPid: number | undefined, cursorLeftAt: { x: number; y: number } | undefined): void {
    if (pinnedPid !== undefined && observation.window.pid !== pinnedPid) throw new Takeover('The foreground window changed during the task.');
    if (cursorMovedByUser(cursorLeftAt, observation.cursor)) throw new Takeover('The mouse was moved by someone else during the task.');
  }

  private handBack(operation: string, reason: string, attempts: Attempt[]): ExecutionResult {
    return {
      success: false,
      outcome: VerificationOutcome.UNCERTAIN,
      error: reason + ' JARVIS stopped and handed control back to you.',
      failureKind: 'cancelled',
      interrupted: true,
      data: { manualTakeover: true },
      // inputSent is exact: a hand-back happens before this attempt's input, so only an earlier attempt can have sent any.
      evidence: { operation, manualTakeover: true, attempts, inputSent: attempts.some((a) => a.result === 'sent' || a.result === 'no_change') },
    };
  }
}
