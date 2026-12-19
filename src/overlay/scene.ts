/**
 * Visual overlay scenes: what JARVIS draws on top of the screen to show what it
 * is looking at, what it is about to do and what comes next.
 *
 * Pure logic only (validation, layout, wording). The Windows renderer draws a
 * scene in a click-through, never-focused window that is excluded from screen
 * capture, so the overlay can never block input, steal focus or confuse
 * JARVIS's own change detection and OCR.
 */
import { MonitorInfo, Rect } from '../computerUse/types.js';

export type OverlayTone = 'info' | 'ok' | 'warn' | 'error';

export type OverlayShape =
  | { kind: 'box'; x: number; y: number; w: number; h: number; tone: OverlayTone }
  | { kind: 'circle'; x: number; y: number; w: number; h: number; tone: OverlayTone }
  | { kind: 'arrow'; x: number; y: number; x2: number; y2: number; tone: OverlayTone }
  | { kind: 'label'; x: number; y: number; text: string; tone: OverlayTone };

export interface OverlayPanel {
  x: number;
  y: number;
  w: number;
  title: string;
  current?: string;
  next?: string;
  steps?: string[];
  stepIndex?: number;
  hint?: string;
  tone: OverlayTone;
}

export interface OverlayScene {
  shapes: OverlayShape[];
  panel?: OverlayPanel;
  /** Hide the scene automatically after this long (0 keeps it until replaced). */
  ttlMs: number;
}

export const MAX_SHAPES = 24;
export const MAX_TEXT = 200;
export const MAX_STEPS = 12;
export const PANEL_WIDTH = 400;
const MARGIN = 16;
const LIMIT = 32_000;
export const TAKEOVER_HINT = 'Say "stop", or move the mouse, to take over.';

export class OverlayInputError extends Error {}

/** Single-line printable text, trimmed and capped; control characters become spaces. */
export function cleanText(value: unknown, max = MAX_TEXT): string {
  if (typeof value !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  const text = value.replace(/[\u0000-\u001F\u007F]+/g, ' ').replace(/\s+/g, ' ').trim();
  return text.length > max ? text.slice(0, max - 1) + '…' : text;
}

const TONES = new Set<OverlayTone>(['info', 'ok', 'warn', 'error']);

function coord(value: unknown, field: string): number {
  if (!Number.isInteger(value) || Math.abs(value as number) > LIMIT) throw new OverlayInputError(`${field} must be an integer screen coordinate.`);
  return value as number;
}

function size(value: unknown, field: string): number {
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > LIMIT) throw new OverlayInputError(`${field} must be a positive integer.`);
  return value as number;
}

/** Validate planner-supplied shapes; nothing unknown or oversized reaches the renderer. */
export function validateShapes(raw: unknown): OverlayShape[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_SHAPES) throw new OverlayInputError(`shapes must be a list of 1-${MAX_SHAPES} shapes.`);
  return raw.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new OverlayInputError(`Shape ${index} must be an object.`);
    const s = item as Record<string, unknown>;
    const tone = (s.tone === undefined ? 'info' : s.tone) as OverlayTone;
    if (!TONES.has(tone)) throw new OverlayInputError(`Shape ${index}: tone must be info, ok, warn or error.`);
    const at = `Shape ${index}`;
    switch (s.kind) {
      case 'box':
      case 'circle':
        return { kind: s.kind, x: coord(s.x, `${at} x`), y: coord(s.y, `${at} y`), w: size(s.w, `${at} w`), h: size(s.h, `${at} h`), tone };
      case 'arrow':
        return { kind: 'arrow', x: coord(s.x, `${at} x`), y: coord(s.y, `${at} y`), x2: coord(s.x2, `${at} x2`), y2: coord(s.y2, `${at} y2`), tone };
      case 'label': {
        const text = cleanText(s.text);
        if (!text) throw new OverlayInputError(`${at}: label text is required.`);
        return { kind: 'label', x: coord(s.x, `${at} x`), y: coord(s.y, `${at} y`), text, tone };
      }
      default:
        throw new OverlayInputError(`${at}: kind must be box, circle, arrow or label.`);
    }
  });
}

export function intersects(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

/** Rough panel height for layout; the renderer grows the panel to fit, never beyond this. */
export function estimatePanelHeight(panel: Pick<OverlayPanel, 'current' | 'next' | 'steps' | 'hint'>): number {
  return 48 + (panel.current ? 26 : 0) + (panel.next ? 26 : 0) + (panel.steps?.length ?? 0) * 22 + (panel.hint ? 26 : 0);
}

/**
 * Put the panel in a corner of the monitor's work area that does not overlap
 * anything it must not hide (the target and the window's title bar). Falls back
 * to the corner with the least overlap.
 */
export function placePanel(work: Rect, height: number, avoid: Rect[]): Rect {
  const w = Math.min(PANEL_WIDTH, Math.max(200, work.width - 2 * MARGIN));
  const h = Math.min(height, Math.max(80, work.height - 2 * MARGIN));
  const corners: Rect[] = [
    { x: work.x + work.width - w - MARGIN, y: work.y + work.height - h - MARGIN, width: w, height: h }, // bottom-right
    { x: work.x + MARGIN, y: work.y + work.height - h - MARGIN, width: w, height: h }, // bottom-left
    { x: work.x + work.width - w - MARGIN, y: work.y + MARGIN, width: w, height: h }, // top-right
    { x: work.x + MARGIN, y: work.y + MARGIN, width: w, height: h }, // top-left
  ];
  const overlap = (r: Rect) => avoid.reduce((sum, a) => {
    if (!intersects(r, a)) return sum;
    const ix = Math.min(r.x + r.width, a.x + a.width) - Math.max(r.x, a.x);
    const iy = Math.min(r.y + r.height, a.y + a.height) - Math.max(r.y, a.y);
    return sum + ix * iy;
  }, 0);
  return corners.reduce((best, r) => (overlap(r) < overlap(best) ? r : best), corners[0]);
}

export function monitorFor(monitors: MonitorInfo[], point: { x: number; y: number }, fallbackIndex = 0): MonitorInfo | undefined {
  const inside = monitors.find((m) => point.x >= m.bounds.x && point.y >= m.bounds.y && point.x < m.bounds.x + m.bounds.width && point.y < m.bounds.y + m.bounds.height);
  return inside ?? monitors[fallbackIndex] ?? monitors[0];
}

/** Plain-language description of an operation for "current" / "next" lines and step lists. */
export function describeOperation(operation: string, parameters: Record<string, unknown> = {}): string {
  const target = cleanText(parameters.name ?? parameters.text ?? parameters.automationId, 60);
  const app = cleanText(parameters.expectProcess ?? parameters.appId ?? parameters.processName, 40);
  const inApp = app ? ` in ${app}` : '';
  switch (operation) {
    case 'desktop:click_element':
    case 'desktop:click_control': return `Click "${target || 'control'}"${inApp}`;
    case 'desktop:mouse_click': return `Click at ${parameters.x}, ${parameters.y}${inApp}`;
    case 'desktop:mouse_move': return `Move the pointer to ${parameters.x}, ${parameters.y}`;
    case 'desktop:scroll': return `Scroll ${cleanText(parameters.direction, 10) || 'down'}${inApp}`;
    case 'desktop:type_text':
    case 'desktop:paste_text': return `Type ${typeof parameters.text === 'string' ? parameters.text.length : 0} characters${inApp}`;
    case 'desktop:hotkey': return `Press ${Array.isArray(parameters.keys) ? parameters.keys.map((k) => cleanText(k, 12)).join('+') : 'keys'}${inApp}`;
    case 'desktop:set_value': return `Fill "${target || 'field'}"${inApp}`;
    case 'desktop:set_toggle': return `Turn "${target || 'switch'}" ${parameters.state ? 'on' : 'off'}${inApp}`;
    case 'desktop:focus_window': return `Switch to ${app || cleanText(parameters.titleContains, 40) || 'the window'}`;
    case 'app:launch': return `Open ${app || 'the app'}`;
    case 'screen:observe':
    case 'desktop:inspect_window': return `Look at the screen${inApp}`;
    case 'screen:read_text': return `Read the text on screen${inApp}`;
    default: return cleanText(operation.replace(/[:_]/g, ' '), 60);
  }
}

export interface ProgressState {
  title: string;
  steps: string[];
  index: number;
}

function panelFrom(progress: ProgressState | undefined, current: string, tone: OverlayTone, hint: string | undefined): Omit<OverlayPanel, 'x' | 'y' | 'w'> {
  const steps = progress?.steps.slice(0, MAX_STEPS);
  const next = progress && progress.index + 1 < progress.steps.length ? progress.steps[progress.index + 1] : undefined;
  return {
    title: progress?.title ?? 'JARVIS',
    current,
    ...(next ? { next } : {}),
    ...(steps && steps.length > 1 ? { steps, stepIndex: Math.min(progress!.index, steps.length - 1) } : {}),
    ...(hint ? { hint } : {}),
    tone,
  };
}

function withPanel(panel: Omit<OverlayPanel, 'x' | 'y' | 'w'>, monitor: MonitorInfo | undefined, avoid: Rect[]): OverlayPanel | undefined {
  if (!monitor) return undefined;
  const rect = placePanel(monitor.workArea, estimatePanelHeight(panel), avoid);
  return { ...panel, x: rect.x, y: rect.y, w: rect.width };
}

const pad = (r: Rect, by: number): Rect => ({ x: r.x - by, y: r.y - by, width: r.width + 2 * by, height: r.height + 2 * by });

/** Arrow from the panel's nearest edge towards the target, stopping short of it. */
function arrowTo(panel: OverlayPanel | undefined, target: Rect, tone: OverlayTone): OverlayShape | undefined {
  if (!panel) return undefined;
  const tx = target.x + target.width / 2, ty = target.y + target.height / 2;
  const px = Math.max(panel.x, Math.min(tx, panel.x + panel.w));
  const py = ty < panel.y ? panel.y : panel.y + estimatePanelHeight(panel);
  const dx = tx - px, dy = ty - py, length = Math.hypot(dx, dy);
  const gap = Math.max(target.width, target.height) / 2 + 14;
  if (length < gap + 40) return undefined; // too close to be useful
  return { kind: 'arrow', x: Math.round(px), y: Math.round(py), x2: Math.round(tx - (dx / length) * gap), y2: Math.round(ty - (dy / length) * gap), tone };
}

/** Before an action: outline the target (or the point) and say what is about to happen. */
export function targetScene(input: { bounds: Rect; label?: string; action: string; window?: Rect; monitor?: MonitorInfo; progress?: ProgressState; ttlMs?: number }): OverlayScene {
  const box = pad(input.bounds, 4);
  const titleBar = input.window ? { x: input.window.x, y: input.window.y, width: input.window.width, height: 48 } : undefined;
  const panel = withPanel(panelFrom(input.progress, input.action, 'info', TAKEOVER_HINT), input.monitor, [box, ...(titleBar ? [titleBar] : [])]);
  const shapes: OverlayShape[] = [{ kind: 'box', x: box.x, y: box.y, w: box.width, h: box.height, tone: 'info' }];
  const arrow = arrowTo(panel, box, 'info');
  if (arrow) shapes.push(arrow);
  return { shapes, ...(panel ? { panel } : {}), ttlMs: input.ttlMs ?? 15_000 };
}

/** After an action: recolour the target and state the verified outcome. */
export function resultScene(input: { bounds?: Rect; success: boolean; uncertain: boolean; message: string; monitor?: MonitorInfo; progress?: ProgressState; ttlMs?: number }): OverlayScene {
  const tone: OverlayTone = input.uncertain ? 'warn' : input.success ? 'ok' : 'error';
  const box = input.bounds ? pad(input.bounds, 4) : undefined;
  const panel = withPanel(panelFrom(input.progress, cleanText(input.message), tone, undefined), input.monitor, box ? [box] : []);
  return {
    shapes: box ? [{ kind: 'box', x: box.x, y: box.y, w: box.width, h: box.height, tone }] : [],
    ...(panel ? { panel } : {}),
    ttlMs: input.ttlMs ?? 2_500,
  };
}

/** Teaching mode: point at a control and explain it, without acting. */
export function guideScene(input: { bounds: Rect; label: string; note?: string; window?: Rect; monitor?: MonitorInfo; ttlMs?: number }): OverlayScene {
  const box = pad(input.bounds, 6);
  const note = cleanText(input.note);
  const titleBar = input.window ? { x: input.window.x, y: input.window.y, width: input.window.width, height: 48 } : undefined;
  const panel = withPanel({ title: 'Guide', current: `This is "${cleanText(input.label, 60)}"`, ...(note ? { next: note } : {}), tone: 'info' }, input.monitor, [box, ...(titleBar ? [titleBar] : [])]);
  const shapes: OverlayShape[] = [
    { kind: 'circle', x: box.x - 6, y: box.y - 6, w: box.width + 12, h: box.height + 12, tone: 'warn' },
  ];
  const arrow = arrowTo(panel, box, 'warn');
  if (arrow) shapes.push(arrow);
  return { shapes, ...(panel ? { panel } : {}), ttlMs: input.ttlMs ?? 20_000 };
}

/** Step list only (no target), for long-running or multi-step tasks. */
export function stepsScene(input: { title: string; steps: string[]; index: number; monitor?: MonitorInfo; ttlMs?: number }): OverlayScene {
  const steps = input.steps.map((s) => cleanText(s, 80)).filter(Boolean).slice(0, MAX_STEPS);
  const index = Math.max(0, Math.min(input.index, steps.length - 1));
  const panel = withPanel(panelFrom({ title: cleanText(input.title, 60) || 'Plan', steps, index }, steps[index] ?? '', 'info', TAKEOVER_HINT), input.monitor, []);
  return { shapes: [], ...(panel ? { panel } : {}), ttlMs: input.ttlMs ?? 30_000 };
}
