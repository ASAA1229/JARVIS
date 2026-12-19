/**
 * Windows screen driver for the computer-use engine.
 *
 * - Observation: DPI-aware capture of the foreground window, its UI Automation
 *   element map with screen bounds, the focused control, the cursor, which
 *   monitor it is on, a 32x32 grayscale thumbnail used only for change
 *   detection, and (only when asked) local text recognition with
 *   Windows.Media.Ocr. Pixels and text never leave this machine; the full
 *   capture is discarded inside the PowerShell process.
 * - Pointer input: move, click, double/right click and wheel scroll, only inside
 *   the foreground window, only when no other window covers the point, never on
 *   payment/financial controls, and (for a resolved control) only when that
 *   control is still under the point. Each guard runs before any input is sent.
 *
 * Every foreground call starts with the shared guard from windowsDesktopAgent
 * (locked desktop, payment windows, expected process).
 */
import { PAYMENT_POWERSHELL_PATTERN } from '../policy/exclusions.js';
import { MonitorInfo, PointerAction, PointerResult, Rect, ScreenDriver, ScreenElement, ScreenObservation, TextLine } from '../computerUse/types.js';
import { buildForegroundGuardScript } from './windowsDesktopAgent.js';
import { classifyPowerShellError } from './windowsWindows.js';
import { PowerShellHost } from './powershellHost.js';

export const MAX_ELEMENTS = 200;
const MAX_TEXT_LINES = 300;
const PROCESS_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

/** Win32 helpers: DPI awareness, visible window bounds (DWM), window title, cursor and mouse input. */
const SCREEN_INTEROP = [
  "Add-Type -TypeDefinition 'using System; using System.Text; using System.Runtime.InteropServices;",
  'public class JarvisScreen {',
  ' [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L; public int T; public int R; public int B; }',
  ' [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }',
  ' [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();',
  ' [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);',
  ' [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int a, out RECT r, int s);',
  ' [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder b, int n);',
  ' [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);',
  ' [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);',
  ' [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);',
  ' [DllImport("user32.dll")] public static extern void mouse_event(uint f, int dx, int dy, int d, UIntPtr e);',
  ' public static int[] Bounds(IntPtr h) { RECT r; if (DwmGetWindowAttribute(h, 9, out r, Marshal.SizeOf(typeof(RECT))) != 0) { GetWindowRect(h, out r); } return new int[] { r.L, r.T, r.R - r.L, r.B - r.T }; }',
  ' public static string Title(IntPtr h) { StringBuilder b = new StringBuilder(512); GetWindowText(h, b, 512); return b.ToString(); }',
  ' public static int[] Cursor() { POINT p; GetCursorPos(out p); return new int[] { p.X, p.Y }; }',
  "}' -ErrorAction SilentlyContinue;",
  '[void][JarvisScreen]::SetProcessDPIAware();',
  // Window titles and OCR text are Unicode; the console default (OEM code page) would garble them.
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
].join(' ');

const UIA = 'System.Windows.Automation';

export function buildListMonitorsScript(): string {
  return [
    '$ErrorActionPreference = "Stop"',
    SCREEN_INTEROP,
    'Add-Type -AssemblyName System.Windows.Forms',
    '$list = New-Object System.Collections.Generic.List[object]',
    '$i = 0',
    'foreach ($s in [System.Windows.Forms.Screen]::AllScreens) { $list.Add(@{ index = $i; name = $s.DeviceName; primary = $s.Primary; bounds = @($s.Bounds.X, $s.Bounds.Y, $s.Bounds.Width, $s.Bounds.Height); work = @($s.WorkingArea.X, $s.WorkingArea.Y, $s.WorkingArea.Width, $s.WorkingArea.Height) }); $i++ }',
    'ConvertTo-Json -InputObject $list.ToArray() -Depth 4 -Compress',
  ].join('; ');
}

function buildOcrScript(): string {
  // Windows.Media.Ocr through WinRT from Windows PowerShell 5.1. The capture is
  // handed over in memory as a BMP stream; nothing is written to disk.
  return [
    'Add-Type -AssemblyName System.Runtime.WindowsRuntime',
    '$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]',
    '$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics, ContentType = WindowsRuntime]',
    '$null = [Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime]',
    "$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]",
    'function Wait-Jarvis($op, [Type]$type) { $task = $asTask.MakeGenericMethod($type).Invoke($null, @($op)); [void]$task.Wait(15000); if (-not $task.IsCompleted) { throw "OCR timed out" }; $task.Result }',
    '$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()',
    "if ($null -eq $engine) { throw 'OCR_UNAVAILABLE' }",
    '$ms = New-Object System.IO.MemoryStream; $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Bmp)',
    '$stream = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream',
    '$writer = New-Object Windows.Storage.Streams.DataWriter($stream.GetOutputStreamAt(0)); $writer.WriteBytes($ms.ToArray()); [void](Wait-Jarvis ($writer.StoreAsync()) ([UInt32])); $ms.Dispose()',
    '$decoder = Wait-Jarvis ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])',
    '$soft = Wait-Jarvis ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])',
    '$ocr = Wait-Jarvis ($engine.RecognizeAsync($soft)) ([Windows.Media.Ocr.OcrResult])',
    '$lines = New-Object System.Collections.Generic.List[object]',
    `foreach ($line in @($ocr.Lines)) { if ($lines.Count -ge ${MAX_TEXT_LINES}) { break }; $words = New-Object System.Collections.Generic.List[object]; foreach ($w in @($line.Words)) { $r = $w.BoundingRect; $words.Add(@{ t = [string]$w.Text; b = @([int]($r.X + $b[0]), [int]($r.Y + $b[1]), [int]$r.Width, [int]$r.Height) }) }; $text = [string]$line.Text; if ($text.Length -gt 300) { $text = $text.Substring(0, 300) }; $lines.Add(@{ t = $text; w = $words.ToArray() }) }`,
    '$soft.Dispose(); $stream.Dispose()',
  ].join('; ');
}

/** Foreground-window observation; OCR only when includeText is true. */
export function buildObserveScript(expectProcess: string | undefined, includeText: boolean): string {
  return [
    buildForegroundGuardScript(expectProcess),
    SCREEN_INTEROP,
    'Add-Type -AssemblyName System.Windows.Forms, System.Drawing, UIAutomationClient, UIAutomationTypes',
    // A minimized window reports its controls at about (-32000, -32000); never observe or act on one.
    "if ([JarvisScreen]::IsIconic($foregroundHwnd)) { throw 'WINDOW_MINIMIZED' }",
    '$b = [JarvisScreen]::Bounds($foregroundHwnd)',
    "if ($b[2] -lt 1 -or $b[3] -lt 1) { throw 'NO_WINDOW' }",
    '$cur = [JarvisScreen]::Cursor()',
    '$bmp = New-Object System.Drawing.Bitmap $b[2], $b[3]',
    '$g = [System.Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($b[0], $b[1], 0, 0, $bmp.Size); $g.Dispose()',
    '$thumb = New-Object System.Drawing.Bitmap 32, 32',
    '$g = [System.Drawing.Graphics]::FromImage($thumb); $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBilinear; $g.DrawImage($bmp, 0, 0, 32, 32); $g.Dispose()',
    '$fp = New-Object byte[] 1024',
    'for ($y = 0; $y -lt 32; $y++) { for ($x = 0; $x -lt 32; $x++) { $p = $thumb.GetPixel($x, $y); $fp[$y * 32 + $x] = [byte][Math]::Floor(($p.R * 299 + $p.G * 587 + $p.B * 114) / 1000) } }',
    '$thumb.Dispose()',
    '$screens = @([System.Windows.Forms.Screen]::AllScreens); $mon = 0',
    '$cx = $b[0] + [int]($b[2] / 2); $cy = $b[1] + [int]($b[3] / 2)',
    'for ($i = 0; $i -lt $screens.Count; $i++) { if ($screens[$i].Bounds.Contains($cx, $cy)) { $mon = $i } }',
    '$focused = $null',
    `try { $fe = [${UIA}.AutomationElement]::FocusedElement; if ($null -ne $fe -and $fe.Current.ProcessId -eq $foregroundPid) { $focused = @{ name = [string]$fe.Current.Name; controlType = ($fe.Current.ControlType.ProgrammaticName -replace '^ControlType\\.', ''); automationId = [string]$fe.Current.AutomationId } } } catch { }`,
    `$root = [${UIA}.AutomationElement]::FromHandle($foregroundHwnd)`,
    `$isControl = New-Object ${UIA}.PropertyCondition([${UIA}.AutomationElement]::IsControlElementProperty, $true)`,
    `$onScreen = New-Object ${UIA}.PropertyCondition([${UIA}.AutomationElement]::IsOffscreenProperty, $false)`,
    `$cond = New-Object ${UIA}.AndCondition -ArgumentList (,[${UIA}.Condition[]]@($isControl, $onScreen))`,
    // One CacheRequest fetches every property in a single cross-process batch instead of
    // seven round trips per element; elements are read through .Cached only.
    `$cache = New-Object ${UIA}.CacheRequest`,
    `foreach ($prop in @('NameProperty', 'ControlTypeProperty', 'AutomationIdProperty', 'IsEnabledProperty', 'HasKeyboardFocusProperty', 'IsPasswordProperty', 'BoundingRectangleProperty')) { $cache.Add([${UIA}.AutomationElement]::$prop) }`,
    `$cache.AutomationElementMode = [${UIA}.AutomationElementMode]::None`,
    '$activation = $cache.Activate()',
    `try { $all = $root.FindAll([${UIA}.TreeScope]::Descendants, $cond) } finally { $activation.Dispose() }`,
    '$items = New-Object System.Collections.Generic.List[object]',
    `for ($i = 0; $i -lt $all.Count -and $items.Count -lt ${MAX_ELEMENTS}; $i++) { try { $c = $all.Item($i).Cached; $r = $c.BoundingRectangle; if ($r.IsEmpty -or $r.Width -lt 1 -or $r.Height -lt 1) { continue }; $n = [string]$c.Name; if ($n.Length -gt 120) { $n = $n.Substring(0, 120) }; $items.Add(@{ n = $n; t = ($c.ControlType.ProgrammaticName -replace '^ControlType\\.', ''); a = [string]$c.AutomationId; e = [bool]$c.IsEnabled; f = [bool]$c.HasKeyboardFocus; p = [bool]$c.IsPassword; b = @([int]$r.X, [int]$r.Y, [int]$r.Width, [int]$r.Height) }) } catch { } }`,
    '$lines = $null',
    ...(includeText ? [buildOcrScript()] : []),
    '$bmp.Dispose()',
    `$out = @{ process = $foreground.ProcessName; pid = [int]$foregroundPid; title = [JarvisScreen]::Title($foregroundHwnd); bounds = @($b); cursor = @($cur); monitor = $mon; focused = $focused; elements = $items.ToArray(); truncated = ($all.Count -gt $i); fingerprint = [Convert]::ToBase64String($fp) }`,
    'if ($null -ne $lines) { $out.text = $lines.ToArray() }',
    '$out | ConvertTo-Json -Depth 7 -Compress',
  ].join('; ');
}

const psQuote = (value: string) => "'" + value.replace(/'/g, "''") + "'";

/** Pointer input confined to the foreground window, with pre-input guards. */
export function buildPointerScript(action: PointerAction, expectProcess: string | undefined): string {
  const { x, y } = action;
  const lines = [
    buildForegroundGuardScript(expectProcess),
    SCREEN_INTEROP,
    'Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase',
    "if ([JarvisScreen]::IsIconic($foregroundHwnd)) { throw 'WINDOW_MINIMIZED' }",
    '$b = [JarvisScreen]::Bounds($foregroundHwnd)',
    `if (${x} -lt $b[0] -or ${y} -lt $b[1] -or ${x} -ge ($b[0] + $b[2]) -or ${y} -ge ($b[1] + $b[3])) { throw 'POINT_OUTSIDE_TARGET' }`,
    '$el = $null',
    `try { $el = [${UIA}.AutomationElement]::FromPoint((New-Object System.Windows.Point(${x}, ${y}))) } catch { }`,
    "if ($null -ne $el -and $el.Current.ProcessId -ne $foregroundPid) { throw 'POINT_COVERED' }",
    `if ($null -ne $el -and (([string]$el.Current.Name + ' ' + [string]$el.Current.AutomationId) -match '${PAYMENT_POWERSHELL_PATTERN}')) { throw 'JARVIS policy blocks interaction with financial/payment controls.' }`,
  ];
  if (action.kind === 'move') {
    lines.push(`[void][JarvisScreen]::SetCursorPos(${x}, ${y})`, '$mech = "mouse"');
  } else if (action.kind === 'scroll') {
    const flag = action.direction === 'up' || action.direction === 'down' ? '0x0800' : '0x1000';
    const delta = action.direction === 'up' || action.direction === 'right' ? 120 : -120;
    lines.push(
      `[void][JarvisScreen]::SetCursorPos(${x}, ${y})`,
      'Start-Sleep -Milliseconds 30',
      `for ($n = 0; $n -lt ${action.amount}; $n++) { [JarvisScreen]::mouse_event(${flag}, 0, 0, ${delta}, [UIntPtr]::Zero); Start-Sleep -Milliseconds 20 }`,
      '$mech = "mouse"',
    );
  } else {
    // The control must still be under the point (itself or one of three ancestors,
    // since FromPoint returns the deepest child such as a button's text).
    const hit = [
      '$hit = $el',
      ...(action.expectName ? [
        `$want = ${psQuote(action.expectName.trim().toLowerCase())}`,
        `$walker = [${UIA}.TreeWalker]::ControlViewWalker; $probe = $el; $hit = $null`,
        'for ($k = 0; $k -lt 4 -and $null -ne $probe; $k++) { if (([string]$probe.Current.Name).Trim().ToLower() -eq $want) { $hit = $probe; break }; $probe = $walker.GetParent($probe) }',
        "if ($null -eq $hit) { throw 'ELEMENT_MOVED' }",
      ] : []),
    ];
    const down = action.button === 'right' ? '0x0008' : '0x0002';
    const up = action.button === 'right' ? '0x0010' : '0x0004';
    lines.push(
      ...hit,
      '$mech = $null',
      ...(action.preferInvoke && action.button === 'left' && action.clicks === 1 ? [
        `if ($null -ne $hit) { $pat = $null; if ($hit.TryGetCurrentPattern([${UIA}.InvokePattern]::Pattern, [ref]$pat)) { try { $pat.Invoke(); $mech = "invoke" } catch { $mech = $null } } }`,
      ] : []),
      `if ($null -eq $mech) { [void][JarvisScreen]::SetCursorPos(${x}, ${y}); Start-Sleep -Milliseconds 30; for ($n = 0; $n -lt ${action.clicks}; $n++) { [JarvisScreen]::mouse_event(${down}, 0, 0, 0, [UIntPtr]::Zero); [JarvisScreen]::mouse_event(${up}, 0, 0, 0, [UIntPtr]::Zero); if ($n -eq 0 -and ${action.clicks} -gt 1) { Start-Sleep -Milliseconds 60 } }; $mech = "mouse" }`,
    );
  }
  lines.push('$after = [JarvisScreen]::Cursor()', '[Console]::Out.WriteLine("ACT " + $mech + " " + $after[0] + "," + $after[1])');
  return lines.join('; ');
}

const toRect = (value: unknown): Rect => {
  const [x, y, width, height] = Array.isArray(value) ? value.map(Number) : [0, 0, 0, 0];
  return { x: x || 0, y: y || 0, width: width || 0, height: height || 0 };
};
const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : value === null || value === undefined ? [] : [value]);

/** Parse the observe script's JSON defensively (PowerShell collapses one-item arrays). */
export function parseObservation(output: string, now = Date.now()): ScreenObservation {
  const raw = JSON.parse(output) as Record<string, unknown>;
  const cursor = asArray(raw.cursor).map(Number);
  const focused = raw.focused as Record<string, unknown> | null | undefined;
  const elements: ScreenElement[] = asArray(raw.elements).map((item, index) => {
    const e = item as Record<string, unknown>;
    return { ref: 'e' + index, name: String(e.n ?? ''), controlType: String(e.t ?? ''), automationId: String(e.a ?? ''), enabled: e.e !== false, focused: e.f === true, password: e.p === true, bounds: toRect(e.b) };
  });
  const text: TextLine[] | undefined = raw.text === undefined ? undefined : asArray(raw.text).map((item) => {
    const line = item as Record<string, unknown>;
    const words = asArray(line.w).map((w) => ({ text: String((w as Record<string, unknown>).t ?? ''), bounds: toRect((w as Record<string, unknown>).b) }));
    const bounds = words.length
      ? (() => { const xs = words.map((w) => w.bounds.x), ys = words.map((w) => w.bounds.y); const r = Math.max(...words.map((w) => w.bounds.x + w.bounds.width)), btm = Math.max(...words.map((w) => w.bounds.y + w.bounds.height)); return { x: Math.min(...xs), y: Math.min(...ys), width: r - Math.min(...xs), height: btm - Math.min(...ys) }; })()
      : { x: 0, y: 0, width: 0, height: 0 };
    return { text: String(line.t ?? ''), bounds, words };
  });
  return {
    capturedAt: now,
    window: { process: String(raw.process ?? ''), pid: Number(raw.pid) || 0, title: String(raw.title ?? ''), bounds: toRect(raw.bounds) },
    monitorIndex: Number(raw.monitor) || 0,
    cursor: { x: cursor[0] || 0, y: cursor[1] || 0 },
    ...(focused ? { focused: { name: String(focused.name ?? ''), controlType: String(focused.controlType ?? ''), automationId: String(focused.automationId ?? '') } } : {}),
    elements,
    elementsTruncated: raw.truncated === true,
    fingerprint: String(raw.fingerprint ?? ''),
    ...(text ? { text } : {}),
  };
}

export function parseMonitors(output: string): MonitorInfo[] {
  return asArray(JSON.parse(output)).map((item) => {
    const m = item as Record<string, unknown>;
    return { index: Number(m.index) || 0, name: String(m.name ?? ''), primary: m.primary === true, bounds: toRect(m.bounds), workArea: toRect(m.work) };
  });
}

export function parsePointerOutput(output: string): PointerResult {
  const match = output.match(/ACT (invoke|mouse) (-?\d+),(-?\d+)/);
  if (!match) throw new Error('The pointer action was not acknowledged.');
  return { mechanism: match[1] as 'invoke' | 'mouse', cursor: { x: Number(match[2]), y: Number(match[3]) } };
}

type ScriptRunner = (script: string, signal?: AbortSignal, timeoutMs?: number) => Promise<string>;

export class WindowsScreenDriver implements ScreenDriver {
  private host?: PowerShellHost;

  /**
   * `runScript` replaces PowerShell in tests; it receives the complete script.
   * Otherwise scripts run in one persistent PowerShell host (warm calls take
   * milliseconds instead of a 0.5-1.5 s process start per step).
   */
  constructor(private readonly runScript?: ScriptRunner, host?: PowerShellHost) {
    this.host = host;
  }

  /** Stop the persistent PowerShell host (it also stops by itself when idle). */
  public dispose(): void {
    this.host?.dispose();
  }

  public isSupportedHost(): boolean {
    return this.runScript !== undefined || process.platform === 'win32';
  }

  private async run(script: string, signal: AbortSignal | undefined, timeoutMs: number): Promise<string> {
    if (!this.isSupportedHost()) throw new Error('Computer use is available only on a Windows host.');
    try {
      if (this.runScript) return (await this.runScript(script, signal, timeoutMs)).trim();
      this.host ??= new PowerShellHost();
      return (await this.host.run(script, { timeoutMs, signal })).trim();
    } catch (error) {
      throw classifyPowerShellError(error, signal);
    }
  }

  private static checkProcess(expectProcess?: string): string | undefined {
    if (expectProcess === undefined) return undefined;
    if (!PROCESS_PATTERN.test(expectProcess)) throw new Error('expectProcess must be a plain process name.');
    return expectProcess.replace(/\.exe$/i, '');
  }

  public async listMonitors(signal?: AbortSignal): Promise<MonitorInfo[]> {
    return parseMonitors(await this.run(buildListMonitorsScript(), signal, 8_000));
  }

  public async observe(options: { expectProcess?: string; includeText?: boolean }, signal?: AbortSignal): Promise<ScreenObservation> {
    const script = buildObserveScript(WindowsScreenDriver.checkProcess(options.expectProcess), options.includeText === true);
    return parseObservation(await this.run(script, signal, options.includeText ? 30_000 : 20_000));
  }

  public async pointer(action: PointerAction, options: { expectProcess?: string }, signal?: AbortSignal): Promise<PointerResult> {
    if (!Number.isInteger(action.x) || !Number.isInteger(action.y)) throw new Error('Pointer coordinates must be integers.');
    if (action.kind === 'scroll' && (!Number.isInteger(action.amount) || action.amount < 1 || action.amount > 15)) throw new Error('Scroll amount must be 1-15 notches.');
    const script = buildPointerScript(action, WindowsScreenDriver.checkProcess(options.expectProcess));
    return parsePointerOutput(await this.run(script, signal, 8_000));
  }
}
