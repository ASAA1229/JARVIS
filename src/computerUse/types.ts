/**
 * Shared types for the computer-use engine: what JARVIS can see on screen and how
 * it names a target. All coordinates are physical screen pixels in virtual-screen
 * space (the observing process is DPI-aware), so a point taken from an observation
 * can be passed straight back to a pointer action.
 */

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface MonitorInfo {
  index: number;
  name: string;
  primary: boolean;
  bounds: Rect;
  workArea: Rect;
}

/** One accessible UI element from the Windows UI Automation tree. */
export interface ScreenElement {
  /** Position in this observation only; never reuse across observations. */
  ref: string;
  name: string;
  controlType: string;
  automationId: string;
  enabled: boolean;
  focused: boolean;
  /** Password fields: the name (label) is kept, the value is never read. */
  password: boolean;
  bounds: Rect;
}

/** One line of locally recognised text (Windows.Media.Ocr; nothing leaves the machine). */
export interface TextLine {
  text: string;
  bounds: Rect;
  words: Array<{ text: string; bounds: Rect }>;
}

export interface ScreenObservation {
  capturedAt: number;
  window: { process: string; pid: number; title: string; bounds: Rect };
  monitorIndex: number;
  cursor: { x: number; y: number };
  focused?: { name: string; controlType: string; automationId: string };
  elements: ScreenElement[];
  /** True when the element list was cut at the cap. */
  elementsTruncated: boolean;
  /** 32x32 grayscale thumbnail of the window (1024 bytes, base64); used only for change detection. */
  fingerprint: string;
  text?: TextLine[];
}

/** How the caller names what to act on. Semantic fields are preferred over OCR text. */
export interface TargetSelector {
  name?: string;
  automationId?: string;
  controlType?: string;
  /** Visible text to locate by OCR when the element is not exposed to UI Automation. */
  text?: string;
  /** 1-based pick among several matches, ordered top-to-bottom then left-to-right. */
  index?: number;
}

/** What must be true after an action for it to count as verified. */
export interface ActionExpectation {
  titleContains?: string;
  elementVisible?: string;
  elementGone?: string;
  focusedName?: string;
  textVisible?: string;
}

export interface ResolvedTarget {
  source: 'uia' | 'ocr';
  label: string;
  point: { x: number; y: number };
  bounds: Rect;
  element?: ScreenElement;
}

export interface ChangeAssessment {
  changed: boolean;
  signals: string[];
  changedCells: number;
  /** Screen-space box around the thumbnail cells that changed. */
  changedRegion?: Rect;
}

export type PointerAction =
  | { kind: 'move'; x: number; y: number }
  | { kind: 'click'; x: number; y: number; button: 'left' | 'right'; clicks: 1 | 2; expectName?: string; preferInvoke?: boolean }
  | { kind: 'scroll'; x: number; y: number; direction: 'up' | 'down' | 'left' | 'right'; amount: number };

export interface PointerResult {
  mechanism: 'invoke' | 'mouse';
  cursor: { x: number; y: number };
}

/** The platform side of computer use; implemented on Windows by WindowsScreenDriver. */
export interface ScreenDriver {
  isSupportedHost(): boolean;
  listMonitors(signal?: AbortSignal): Promise<MonitorInfo[]>;
  observe(options: { expectProcess?: string; includeText?: boolean }, signal?: AbortSignal): Promise<ScreenObservation>;
  pointer(action: PointerAction, options: { expectProcess?: string }, signal?: AbortSignal): Promise<PointerResult>;
}
