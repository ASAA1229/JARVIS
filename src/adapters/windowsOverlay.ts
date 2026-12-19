/**
 * Windows renderer for the visual overlay.
 *
 * One long-lived STA PowerShell process hosts a WinForms window compiled with
 * Add-Type (no new dependencies). The window:
 * - covers the virtual screen but is fully click-through (WS_EX_TRANSPARENT +
 *   colour-key transparency), so it never blocks input or UI Automation
 *   hit-testing;
 * - is never activated (WS_EX_NOACTIVATE, ShowWithoutActivation), so the
 *   foreground guards keep seeing the real application;
 * - is excluded from screen capture (WDA_EXCLUDEFROMCAPTURE), so JARVIS's own
 *   change detection and OCR never see the highlights;
 * - hides itself when no scene is shown and when a scene's time-to-live ends;
 * - exits when its stdin closes, so it cannot outlive JARVIS.
 *
 * Scenes arrive as one JSON object per line on stdin.
 */
import { ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { OverlayScene } from '../overlay/scene.js';

const OVERLAY_CSHARP = String.raw`
using System; using System.Collections; using System.Collections.Generic; using System.Drawing; using System.Drawing.Drawing2D;
using System.Drawing.Text; using System.Threading; using System.Windows.Forms; using System.Runtime.InteropServices;
using System.Web.Script.Serialization;
public class JarvisOverlay : Form {
  [DllImport("user32.dll")] static extern bool SetWindowDisplayAffinity(IntPtr h, uint a);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  Dictionary<string, object> scene; Rectangle origin; System.Windows.Forms.Timer expiry;
  public JarvisOverlay() {
    FormBorderStyle = FormBorderStyle.None; ShowInTaskbar = false; TopMost = true; DoubleBuffered = true;
    BackColor = Color.Magenta; TransparencyKey = Color.Magenta; StartPosition = FormStartPosition.Manual;
    origin = SystemInformation.VirtualScreen; Bounds = origin;
    expiry = new System.Windows.Forms.Timer(); expiry.Tick += delegate { expiry.Stop(); scene = null; Hide(); };
  }
  protected override bool ShowWithoutActivation { get { return true; } }
  protected override CreateParams CreateParams { get { CreateParams cp = base.CreateParams; cp.ExStyle |= 0x80000 | 0x20 | 0x80 | 0x8000000 | 0x8; return cp; } }
  protected override void OnHandleCreated(EventArgs e) { base.OnHandleCreated(e); SetWindowDisplayAffinity(Handle, 0x11); }
  static int I(Dictionary<string, object> d, string k, int fallback) { object v; return d.TryGetValue(k, out v) && v != null ? Convert.ToInt32(v) : fallback; }
  static string S(Dictionary<string, object> d, string k) { object v; return d.TryGetValue(k, out v) && v != null ? Convert.ToString(v) : null; }
  static Color Tone(string t) {
    if (t == "ok") return Color.FromArgb(46, 204, 113); if (t == "warn") return Color.FromArgb(241, 196, 15);
    if (t == "error") return Color.FromArgb(231, 76, 60); return Color.FromArgb(52, 152, 219);
  }
  public void Apply(string line) {
    try {
      Dictionary<string, object> cmd = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(line);
      string type = S(cmd, "type");
      if (type == "quit") { Close(); return; }
      expiry.Stop();
      if (type == "clear") { scene = null; Hide(); return; }
      scene = cmd; int ttl = I(cmd, "ttlMs", 8000);
      if (ttl > 0) { expiry.Interval = ttl; expiry.Start(); }
      if (!Visible) Show();
      TopMost = true; Invalidate();
      Console.Out.WriteLine("SHOWN"); Console.Out.Flush();
    } catch (Exception ex) { Console.Out.WriteLine("ERR " + ex.Message.Replace("\n", " ")); Console.Out.Flush(); }
  }
  Point P(int x, int y) { return new Point(x - origin.X, y - origin.Y); }
  protected override void OnPaint(PaintEventArgs e) {
    base.OnPaint(e);
    if (scene == null) return;
    Graphics g = e.Graphics;
    // No anti-aliasing on shapes: blended edges against the colour key would show magenta fringes.
    g.SmoothingMode = SmoothingMode.None;
    object raw; if (scene.TryGetValue("shapes", out raw) && raw is ArrayList) foreach (object o in (ArrayList)raw) DrawShape(g, (Dictionary<string, object>)o);
    if (scene.TryGetValue("panel", out raw) && raw is Dictionary<string, object>) DrawPanel(g, (Dictionary<string, object>)raw);
  }
  void DrawShape(Graphics g, Dictionary<string, object> s) {
    string kind = S(s, "kind"); Color c = Tone(S(s, "tone"));
    Point a = P(I(s, "x", 0), I(s, "y", 0));
    using (Pen pen = new Pen(c, 4)) {
      if (kind == "box") g.DrawRectangle(pen, a.X, a.Y, I(s, "w", 1), I(s, "h", 1));
      else if (kind == "circle") g.DrawEllipse(pen, a.X, a.Y, I(s, "w", 1), I(s, "h", 1));
      else if (kind == "arrow") { pen.CustomEndCap = new AdjustableArrowCap(4, 5); Point b = P(I(s, "x2", 0), I(s, "y2", 0)); g.DrawLine(pen, a, b); }
      else if (kind == "label") Label(g, S(s, "text"), a, c);
    }
  }
  void Label(Graphics g, string text, Point at, Color c) {
    using (Font f = new Font("Segoe UI", 11f, FontStyle.Bold)) {
      SizeF sz = g.MeasureString(text, f, 420);
      Rectangle r = new Rectangle(at.X, at.Y, (int)sz.Width + 16, (int)sz.Height + 10);
      using (SolidBrush bg = new SolidBrush(Color.FromArgb(24, 26, 32))) g.FillRectangle(bg, r);
      using (Pen p = new Pen(c, 2)) g.DrawRectangle(p, r);
      g.TextRenderingHint = TextRenderingHint.ClearTypeGridFit;
      using (SolidBrush fg = new SolidBrush(Color.White)) g.DrawString(text, f, fg, new RectangleF(r.X + 8, r.Y + 5, sz.Width + 2, sz.Height));
    }
  }
  void DrawPanel(Graphics g, Dictionary<string, object> p) {
    Point at = P(I(p, "x", 0), I(p, "y", 0)); int w = I(p, "w", 400); Color accent = Tone(S(p, "tone"));
    g.TextRenderingHint = TextRenderingHint.ClearTypeGridFit;
    using (Font title = new Font("Segoe UI", 12f, FontStyle.Bold)) using (Font body = new Font("Segoe UI", 10.5f)) using (Font small = new Font("Segoe UI", 9f, FontStyle.Italic)) {
      List<KeyValuePair<string, Font>> lines = new List<KeyValuePair<string, Font>>();
      string cur = S(p, "current"); string next = S(p, "next"); string hint = S(p, "hint");
      if (cur != null) lines.Add(new KeyValuePair<string, Font>("Now: " + cur, body));
      if (next != null) lines.Add(new KeyValuePair<string, Font>("Next: " + next, body));
      object raw; int stepIndex = I(p, "stepIndex", -1);
      if (p.TryGetValue("steps", out raw) && raw is ArrayList) { int i = 0; foreach (object st in (ArrayList)raw) { lines.Add(new KeyValuePair<string, Font>((i < stepIndex ? "\u2713 " : i == stepIndex ? "\u25B6 " : "   ") + (i + 1) + ". " + Convert.ToString(st), body)); i++; } }
      if (hint != null) lines.Add(new KeyValuePair<string, Font>(hint, small));
      int h = 40; foreach (KeyValuePair<string, Font> l in lines) h += (int)g.MeasureString(l.Key, l.Value, w - 24).Height + 4;
      Rectangle r = new Rectangle(at.X, at.Y, w, h + 8);
      using (SolidBrush bg = new SolidBrush(Color.FromArgb(24, 26, 32))) g.FillRectangle(bg, r);
      using (SolidBrush bar = new SolidBrush(accent)) g.FillRectangle(bar, r.X, r.Y, 6, r.Height);
      using (SolidBrush fg = new SolidBrush(Color.White)) using (SolidBrush dim = new SolidBrush(Color.FromArgb(170, 176, 190))) {
        g.DrawString(S(p, "title") ?? "JARVIS", title, fg, r.X + 16, r.Y + 10);
        float y = r.Y + 40;
        foreach (KeyValuePair<string, Font> l in lines) { SizeF sz = g.MeasureString(l.Key, l.Value, w - 24); g.DrawString(l.Key, l.Value, l.Value == small ? dim : fg, new RectangleF(r.X + 16, y, w - 24, sz.Height)); y += sz.Height + 4; }
      }
    }
  }
  public static void Run() {
    SetProcessDPIAware();
    JarvisOverlay form = new JarvisOverlay();
    Thread reader = new Thread(delegate () {
      string line;
      while ((line = Console.In.ReadLine()) != null) { string copy = line; form.BeginInvoke((MethodInvoker)delegate { form.Apply(copy); }); }
      form.BeginInvoke((MethodInvoker)delegate { form.Close(); });
    });
    reader.IsBackground = true;
    // Hide only once shown (WinForms makes the form visible after Load); it is transparent meanwhile.
    form.Shown += delegate { form.Hide(); reader.Start(); Console.Out.WriteLine("READY"); Console.Out.Flush(); };
    Application.Run(form);
  }
}
`;

/** PowerShell that compiles and runs the overlay; `compileOnly` stops after Add-Type (used by tests). */
export function buildOverlayScript(compileOnly = false): string {
  return [
    '$ErrorActionPreference = "Stop"',
    '$ProgressPreference = "SilentlyContinue"',
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
    '[Console]::InputEncoding = [Text.Encoding]::UTF8',
    'Add-Type -AssemblyName System.Windows.Forms, System.Drawing, System.Web.Extensions',
    "Add-Type -ReferencedAssemblies System.Windows.Forms, System.Drawing, System.Web.Extensions -TypeDefinition @'\n" + OVERLAY_CSHARP + "\n'@",
    compileOnly ? '[Console]::Out.WriteLine("COMPILED")' : '[JarvisOverlay]::Run()',
  ].join('\n');
}

export interface OverlayRenderer {
  isAvailable(): boolean;
  /** Resolves true once the overlay process confirms it drew the scene. */
  show(scene: OverlayScene): Promise<boolean>;
  clear(): void;
  dispose(): void;
}

/** Draws nothing; used off Windows, in tests, and when the owner turns the overlay off. */
export class NullOverlayRenderer implements OverlayRenderer {
  public scenes: Array<OverlayScene | 'clear'> = [];
  isAvailable() { return false; }
  async show(scene: OverlayScene) { this.scenes.push(scene); return false; }
  clear() { this.scenes.push('clear'); }
  dispose() {}
}

export interface WindowsOverlayOptions {
  /** Close the overlay process after this long without scenes. Default 10 minutes. */
  idleMs?: number;
  spawnProcess?: () => ChildProcessWithoutNullStreams;
}

export class WindowsOverlayRenderer implements OverlayRenderer {
  private child?: ChildProcessWithoutNullStreams;
  private failed = false;
  private idleTimer?: NodeJS.Timeout;
  private readonly idleMs: number;
  private readonly spawnProcess: () => ChildProcessWithoutNullStreams;
  private acks: Array<(drawn: boolean) => void> = [];
  private buffer = '';
  public starts = 0;

  constructor(options: WindowsOverlayOptions = {}) {
    this.idleMs = options.idleMs ?? 600_000;
    this.spawnProcess = options.spawnProcess ?? (() => spawn(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', Buffer.from(buildOverlayScript(), 'utf16le').toString('base64')],
      { windowsHide: true },
    ));
  }

  public isAvailable(): boolean {
    return !this.failed;
  }

  public show(scene: OverlayScene): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (drawn: boolean) => { if (!settled) { settled = true; clearTimeout(timer); resolve(drawn); } };
      // The first scene also pays for compiling the overlay (a few seconds).
      const timer = setTimeout(() => { this.acks = this.acks.filter((ack) => ack !== done); done(false); }, this.starts === 0 || !this.child ? 15_000 : 3_000);
      // Deliberately ref'd: a pending draw keeps Node alive for at most this bounded wait.
      // Register before sending: the confirmation may arrive before write() returns.
      this.acks.push(done);
      if (!this.send({ type: 'scene', ...scene })) {
        this.acks = this.acks.filter((ack) => ack !== done);
        done(false);
      }
    });
  }

  public clear(): void {
    if (this.child) this.send({ type: 'clear' });
  }

  public dispose(): void {
    clearTimeout(this.idleTimer);
    const child = this.child;
    this.child = undefined;
    this.flushAcks();
    if (child) {
      try { child.stdin.end(JSON.stringify({ type: 'quit' }) + '\n'); } catch { /* gone */ }
      setTimeout(() => { try { child.kill(); } catch { /* gone */ } }, 1_000).unref();
    }
  }

  /** Drawing is best effort: an overlay failure never affects the action it illustrates. */
  private send(message: Record<string, unknown>): boolean {
    if (this.failed) return false;
    try {
      const child = this.ensureStarted();
      child.stdin.write(JSON.stringify(message) + '\n');
      clearTimeout(this.idleTimer);
      this.idleTimer = setTimeout(() => this.dispose(), this.idleMs);
      this.idleTimer.unref();
      return true;
    } catch {
      this.failed = true;
      return false;
    }
  }

  private flushAcks(): void {
    const pending = this.acks;
    this.acks = [];
    for (const ack of pending) ack(false);
  }

  private onOutput(chunk: string): void {
    this.buffer += chunk;
    let newline: number;
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line === 'SHOWN') this.acks.shift()?.(true);
      else if (line.startsWith('ERR')) this.acks.shift()?.(false);
    }
    if (this.buffer.length > 64 * 1024) this.buffer = '';
  }

  private ensureStarted(): ChildProcessWithoutNullStreams {
    if (this.child) return this.child;
    const child = this.spawnProcess();
    this.starts++;
    this.child = child;
    this.buffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { if (this.child === child) this.onOutput(chunk); });
    child.stderr.on('data', () => undefined);
    child.stdin.on('error', () => undefined);
    child.on('error', () => { if (this.child === child) { this.child = undefined; this.flushAcks(); } this.failed = true; });
    child.on('exit', () => { if (this.child === child) { this.child = undefined; this.flushAcks(); } });
    child.unref();
    for (const stream of [child.stdin, child.stdout, child.stderr] as unknown as Array<{ unref?: () => void }>) stream.unref?.();
    return child;
  }
}
