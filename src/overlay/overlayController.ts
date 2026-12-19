/**
 * Visual overlay controller: turns computer-use events and task progress into
 * overlay scenes, and runs the teaching-mode operations.
 *
 * - Before each pointer action it outlines the target, says what is about to
 *   happen and what comes next, then pauses briefly (`previewMs`) so the owner
 *   can see it and say "stop" before input is sent.
 * - After the action it recolours the target by the verified outcome.
 * - overlay:show_guide points at a control and explains it without acting.
 * - overlay:show_steps / overlay:annotate / overlay:clear draw plans and marks.
 *
 * Drawing is best effort and never changes what an action does.
 */
import { setTimeout as delay } from 'node:timers/promises';
import { ExecutionResult, OperationRequest, VerificationOutcome } from '../core/types.js';
import { ComputerUseInputError } from '../computerUse/analysis.js';
import { ComputerUseObserver, LocateResult, ResultEvent, TargetEvent } from '../computerUse/engine.js';
import { MonitorInfo } from '../computerUse/types.js';
import { OverlayRenderer } from '../adapters/windowsOverlay.js';
import {
  OverlayInputError, ProgressState, cleanText, describeOperation, guideScene, monitorFor, resultScene, stepsScene, targetScene, validateShapes,
} from './scene.js';

export const OVERLAY_OPERATIONS = ['overlay:show_guide', 'overlay:show_steps', 'overlay:annotate', 'overlay:clear'] as const;

export function isOverlayOperation(operation: string): boolean {
  return (OVERLAY_OPERATIONS as readonly string[]).includes(operation);
}

/** Only tasks that act on the screen show progress on it. */
const SCREEN_OPERATIONS = /^(desktop:|screen:|overlay:show_guide|app:launch)/;

export interface OverlayDependencies {
  listMonitors(signal?: AbortSignal): Promise<MonitorInfo[]>;
  locate(parameters: Record<string, unknown>, signal?: AbortSignal): Promise<LocateResult>;
}

export interface OverlayControllerOptions {
  /** Pause after outlining a target, before input is sent. Default 350 ms. */
  previewMs?: number;
  /** Owner switch (JARVIS_OVERLAY=off). Default on. */
  enabled?: boolean;
}

function ttl(value: unknown, fallbackMs: number): number {
  if (value === undefined) return fallbackMs;
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > 120) throw new OverlayInputError('ttlSeconds must be 1-120.');
  return (value as number) * 1000;
}

function describeAction(event: TargetEvent): string {
  const label = event.label ? `"${cleanText(event.label, 60)}"` : `${event.action.x}, ${event.action.y}`;
  switch (event.action.kind) {
    case 'move': return `Moving the pointer to ${label}`;
    case 'scroll': return `Scrolling ${event.action.direction} ${event.action.amount}x`;
    default: {
      const verb = event.action.button === 'right' ? 'Right-clicking' : event.action.clicks === 2 ? 'Double-clicking' : 'Clicking';
      return `${verb} ${label}${event.attempt > 1 ? ` (attempt ${event.attempt})` : ''}`;
    }
  }
}

export function describeResult(result: ExecutionResult): string {
  if (result.interrupted) return result.error ?? 'Stopped; you have control.';
  if (result.outcome === VerificationOutcome.UNCERTAIN) return 'Unclear whether it worked; check the screen. ' + (result.error ?? '');
  if (result.outcome === VerificationOutcome.VERIFIED_SUCCESS) return 'Done and verified.';
  if (result.success) return (result.data as { changeObserved?: boolean } | undefined)?.changeObserved ? 'Done; the screen changed.' : 'Done; no visible change.';
  return 'Not done: ' + (result.error ?? 'failed.');
}

export class OverlayController implements ComputerUseObserver {
  private progress?: ProgressState;
  private monitors?: { at: number; list: MonitorInfo[] };
  private readonly previewMs: number;
  private readonly enabled: boolean;

  constructor(private readonly renderer: OverlayRenderer, private readonly deps: OverlayDependencies, options: OverlayControllerOptions = {}) {
    this.previewMs = options.previewMs ?? 350;
    this.enabled = options.enabled ?? true;
  }

  public isActive(): boolean {
    return this.enabled && this.renderer.isAvailable();
  }

  /** Called by the task runner before each step of a screen task. */
  public setProgress(title: string, operations: OperationRequest[], index: number): void {
    if (!operations.some((op) => SCREEN_OPERATIONS.test(op.operation))) {
      this.progress = undefined; // never show a finished task's steps on a later one
      return;
    }
    this.progress = { title: cleanText(title, 60) || 'JARVIS', steps: operations.map((op) => describeOperation(op.operation, op.parameters)), index };
  }

  public clearProgress(): void {
    this.progress = undefined;
  }

  public dispose(): void {
    this.renderer.dispose();
  }

  private async monitorList(signal?: AbortSignal): Promise<MonitorInfo[]> {
    if (this.monitors && Date.now() - this.monitors.at < 30_000) return this.monitors.list;
    try {
      const list = await this.deps.listMonitors(signal);
      this.monitors = { at: Date.now(), list };
      return list;
    } catch {
      return this.monitors?.list ?? [];
    }
  }

  public async onTarget(event: TargetEvent): Promise<void> {
    if (!this.isActive()) return;
    const monitors = await this.monitorList();
    const centre = { x: event.bounds.x + event.bounds.width / 2, y: event.bounds.y + event.bounds.height / 2 };
    void this.renderer.show(targetScene({ bounds: event.bounds, label: event.label, action: describeAction(event), window: event.window, monitor: monitorFor(monitors, centre, event.monitorIndex), progress: this.progress }));
    // Give the owner a moment to see the target before input is sent.
    await delay(this.previewMs);
  }

  public async onResult(event: ResultEvent): Promise<void> {
    if (!this.isActive()) return;
    const monitors = await this.monitorList();
    const centre = event.bounds ? { x: event.bounds.x + event.bounds.width / 2, y: event.bounds.y + event.bounds.height / 2 } : { x: 0, y: 0 };
    const uncertain = event.result.outcome === VerificationOutcome.UNCERTAIN || event.result.interrupted === true;
    void this.renderer.show(resultScene({ bounds: event.bounds, success: event.result.success, uncertain, message: describeResult(event.result), monitor: monitorFor(monitors, centre, event.monitorIndex ?? 0), progress: this.progress }));
  }

  /** overlay:* operations. They only draw; nothing on screen is clicked or changed. */
  public async execute(operation: string, parameters: Record<string, unknown>, signal?: AbortSignal): Promise<ExecutionResult> {
    const evidence = { host: 'windows', operation, mechanism: 'click-through overlay window excluded from capture' };
    if (!this.isActive()) {
      return { success: false, outcome: VerificationOutcome.VERIFIED_FAILURE, error: this.enabled ? 'The visual overlay is available only on a Windows desktop.' : 'The visual overlay is turned off (JARVIS_OVERLAY=off).', failureKind: 'unsupported', evidence };
    }
    try {
      if (operation === 'overlay:clear') {
        this.renderer.clear();
        return { success: true, outcome: VerificationOutcome.VERIFIED_SUCCESS, data: { cleared: true }, evidence };
      }
      const monitors = await this.monitorList(signal);
      let data: Record<string, unknown>;
      let drawn: boolean;
      if (operation === 'overlay:show_guide') {
        const note = parameters.note === undefined ? undefined : cleanText(parameters.note);
        const { note: _note, ttlSeconds, ...selector } = parameters;
        const found = await this.deps.locate(selector, signal);
        if (!found.ok) {
          return { success: false, outcome: VerificationOutcome.VERIFIED_FAILURE, error: found.message, failureKind: found.reason === 'blocked' ? 'blocked' : 'unavailable', data: { candidates: found.candidates }, evidence };
        }
        const centre = found.target.point;
        drawn = await this.renderer.show(guideScene({
          bounds: found.target.bounds, label: found.target.source === 'uia' ? found.target.label : String(parameters.name ?? parameters.text ?? ''),
          note, window: found.window.bounds, monitor: monitorFor(monitors, centre, found.monitorIndex), ttlMs: ttl(ttlSeconds, 20_000),
        }));
        // OCR line text is screen content: only the caller's own words and the box are returned.
        data = { bounds: found.target.bounds, center: centre, source: found.target.source, ...(found.target.source === 'uia' ? { label: found.target.label } : {}), window: found.window.process };
      } else if (operation === 'overlay:show_steps') {
        const steps = parameters.steps;
        if (!Array.isArray(steps) || steps.length < 1 || steps.length > 12 || steps.some((s) => typeof s !== 'string' || !cleanText(s))) throw new OverlayInputError('steps must be a list of 1-12 short texts.');
        const current = parameters.current === undefined ? 0 : parameters.current;
        if (!Number.isInteger(current) || (current as number) < 0 || (current as number) >= steps.length) throw new OverlayInputError('current must index into steps.');
        drawn = await this.renderer.show(stepsScene({ title: cleanText(parameters.title, 60) || 'Plan', steps: steps as string[], index: current as number, monitor: monitors.find((m) => m.primary) ?? monitors[0], ttlMs: ttl(parameters.ttlSeconds, 30_000) }));
        data = { steps: steps.length, current };
      } else if (operation === 'overlay:annotate') {
        const shapes = validateShapes(parameters.shapes);
        drawn = await this.renderer.show({ shapes, ttlMs: ttl(parameters.ttlSeconds, 15_000) });
        data = { shapes: shapes.length };
      } else {
        return { success: false, outcome: VerificationOutcome.VERIFIED_FAILURE, error: 'Unsupported overlay operation.', failureKind: 'unsupported', evidence };
      }
      return drawn
        ? { success: true, outcome: VerificationOutcome.VERIFIED_SUCCESS, data: { ...data, drawn: true }, evidence: { ...evidence, acknowledgedByOverlay: true } }
        : { success: false, outcome: VerificationOutcome.VERIFIED_FAILURE, error: 'The overlay did not confirm drawing the scene.', failureKind: 'unavailable', data, evidence: { ...evidence, acknowledgedByOverlay: false } };
    } catch (error) {
      if (error instanceof OverlayInputError || error instanceof ComputerUseInputError) {
        return { success: false, outcome: VerificationOutcome.VERIFIED_FAILURE, error: error.message, failureKind: /policy blocks/.test(error.message) ? 'blocked' : 'unsupported', evidence: { ...evidence, inputValidated: false } };
      }
      return { success: false, outcome: VerificationOutcome.VERIFIED_FAILURE, error: error instanceof Error ? error.message.slice(0, 200) : 'Overlay failed.', failureKind: 'unavailable', evidence };
    }
  }
}
