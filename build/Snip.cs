// dsh-wx-screenshot / Snip.cs — WeChat-style full-screen snip overlay.
//
// A browser plugin cannot paint outside its own window, so a mask that covers
// the whole desktop has to live in its own process. This is that process: it
// owns one borderless topmost form the size of the virtual screen, captures the
// desktop into it, and lets the user drag a rectangle or click a window.
//
// Flow (WeChat order):
//   minimize the caller's window -> capture -> show mask -> pick a region
//   -> confirm / cancel / retry -> restore the caller's window -> exit
//
// There are deliberately no annotations (arrows, mosaic, text, numbering).
// This snip is selection-only: three round buttons, × retry ✓.
//
// Compile with the in-box .NET Framework compiler (no SDK, no NuGet):
//   csc.exe /target:winexe /out:snip.exe /r:System.Windows.Forms.dll /r:System.Drawing.dll Snip.cs
//
// Usage:
//   snip.exe --out <png> --result <json> [--owner-pid <pid>] [--delay <ms>]
//            [--log <path>] [--no-minimize] [--selftest] [--restore <hwnd>]
//
// result JSON:
//   { "ok": true,  "x":.., "y":.., "w":.., "h":.., "path":".." }
//   { "ok": false, "cancelled": true }
//   { "ok": false, "error": ".." }
//
// Exit codes: 0 cropped, 2 cancelled by the user, 1 failure.

using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

namespace DshWxSnip
{
  internal static class Native
  {
    [DllImport("user32.dll")]
    public static extern bool SetProcessDPIAware();

    [DllImport("user32.dll")]
    public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int x, int y, int cx, int cy, uint flags);

    [DllImport("user32.dll")]
    public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    [DllImport("user32.dll")]
    public static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll")]
    public static extern IntPtr SendMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll")]
    public static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    public static extern bool IsWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern bool IsIconic(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);

    [DllImport("user32.dll")]
    public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetClassName(IntPtr hWnd, StringBuilder name, int maxCount);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetWindowTextLength(IntPtr hWnd);

    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll")]
    public static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);

    public static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
    public const uint SWP_NOSIZE = 0x0001;
    public const uint SWP_NOMOVE = 0x0002;
    public const uint SWP_NOACTIVATE = 0x0010;
    public const uint SWP_SHOWWINDOW = 0x0040;

    public const int SW_SHOWNOACTIVATE = 4;
    public const int SW_SHOW = 5;
    public const int SW_MINIMIZE = 6;
    public const int SW_RESTORE = 9;

    public const uint WM_SYSCOMMAND = 0x0112;
    public static readonly IntPtr SC_MINIMIZE = new IntPtr(0xF020);
    public static readonly IntPtr SC_RESTORE = new IntPtr(0xF120);

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT
    {
      public int Left;
      public int Top;
      public int Right;
      public int Bottom;
    }
  }

  /// <summary>Desktop-window helpers shared by the mask and the restore path.</summary>
  internal static class Windows
  {
    /// <summary>
    /// Try hard to minimize a window owned by another process. ShowWindow is
    /// often blocked by UIPI when the target runs at a higher integrity level,
    /// so fall back to WM_SYSCOMMAND (the window minimizes itself). Verify with
    /// IsIconic after each attempt instead of trusting the API return value.
    /// Returns true only when the window is actually minimized.
    /// </summary>
    public static bool Minimize(IntPtr h)
    {
      if (h == IntPtr.Zero) return false;
      if (Native.IsIconic(h)) return true;

      // 1) ShowWindow is the normal path and works for same-integrity windows.
      Native.ShowWindow(h, Native.SW_MINIMIZE);
      System.Threading.Thread.Sleep(80);
      if (Native.IsIconic(h)) return true;

      // 2) Ask the window to minimize itself. PostMessage is not subject to the
      //    same UIPI restriction as ShowWindow for the SC_MINIMIZE command.
      Native.PostMessage(h, Native.WM_SYSCOMMAND, Native.SC_MINIMIZE, IntPtr.Zero);
      System.Threading.Thread.Sleep(120);
      if (Native.IsIconic(h)) return true;

      // 3) SendMessage as a last resort (synchronous, but may block on a hung UI).
      Native.SendMessage(h, Native.WM_SYSCOMMAND, Native.SC_MINIMIZE, IntPtr.Zero);
      System.Threading.Thread.Sleep(120);
      return Native.IsIconic(h);
    }

    /// <summary>Restore a window that Minimize() hid.</summary>
    public static void Restore(IntPtr h)
    {
      if (h == IntPtr.Zero) return;
      Native.ShowWindow(h, Native.SW_RESTORE);
      Native.PostMessage(h, Native.WM_SYSCOMMAND, Native.SC_RESTORE, IntPtr.Zero);
    }

    private static readonly HashSet<string> Ignored = new HashSet<string>(StringComparer.Ordinal)
    {
      "Progman", "WorkerW", "Shell_TrayWnd", "Shell_SecondaryTrayWnd",
      "Windows.UI.Core.CoreWindow", "ApplicationFrameWindow_Hidden",
    };

    /// <summary>Top-level, visible, non-minimized window owned by <paramref name="pid"/>.</summary>
    public static IntPtr FindByProcess(uint pid)
    {
      IntPtr best = IntPtr.Zero;
      long bestArea = 0;

      Native.EnumWindows(delegate(IntPtr hWnd, IntPtr lParam)
      {
        if (!Native.IsWindowVisible(hWnd)) return true;
        uint owner;
        Native.GetWindowThreadProcessId(hWnd, out owner);
        if (owner != pid) return true;

        Native.RECT raw;
        if (!Native.GetWindowRect(hWnd, out raw)) return true;
        long area = (long)(raw.Right - raw.Left) * (raw.Bottom - raw.Top);
        if (area > bestArea)
        {
          bestArea = area;
          best = hWnd;
        }
        return true;
      }, IntPtr.Zero);

      return best;
    }

    /// <summary>
    /// The window under a client-space point, as a client-space rectangle.
    /// Skips the desktop, the taskbar, tool windows and anything tiny.
    /// </summary>
    public static Rectangle WindowAt(Point point, Rectangle virtualScreen, IntPtr self)
    {
      Point screenPoint = new Point(point.X + virtualScreen.X, point.Y + virtualScreen.Y);
      IntPtr found = IntPtr.Zero;

      Native.EnumWindows(delegate(IntPtr hWnd, IntPtr lParam)
      {
        if (hWnd == self) return true;
        if (!Native.IsWindowVisible(hWnd)) return true;
        if (Native.IsIconic(hWnd)) return true;
        if (Native.GetWindowTextLength(hWnd) == 0) return true;

        StringBuilder name = new StringBuilder(256);
        Native.GetClassName(hWnd, name, name.Capacity);
        if (Ignored.Contains(name.ToString())) return true;

        Native.RECT raw;
        if (!Native.GetWindowRect(hWnd, out raw)) return true;
        Rectangle rect = Rectangle.FromLTRB(raw.Left, raw.Top, raw.Right, raw.Bottom);
        if (rect.Width < 60 || rect.Height < 60) return true;
        if (!rect.Contains(screenPoint)) return true;

        found = hWnd;
        return false;
      }, IntPtr.Zero);

      if (found == IntPtr.Zero) return Rectangle.Empty;

      Native.RECT box;
      if (!Native.GetWindowRect(found, out box)) return Rectangle.Empty;

      Rectangle result = Rectangle.FromLTRB(
        box.Left - virtualScreen.X,
        box.Top - virtualScreen.Y,
        box.Right - virtualScreen.X,
        box.Bottom - virtualScreen.Y);
      result.Intersect(new Rectangle(0, 0, virtualScreen.Width, virtualScreen.Height));
      return result;
    }
  }

  internal sealed class SnipForm : Form
  {
    private const int ButtonSize = 34;
    private const int ButtonGap = 12;
    private const int MinSelection = 4;

    private static readonly Color Accent = Color.FromArgb(0, 174, 255);
    private static readonly Color ConfirmFill = Color.FromArgb(7, 193, 96);

    private readonly Bitmap _screen;
    private readonly Rectangle _virtualScreen;
    private readonly string _outPath;
    private readonly string _resultPath;

    private Rectangle _selection = Rectangle.Empty;
    private Rectangle _hover = Rectangle.Empty;
    private bool _dragging;
    private Point _dragOrigin;
    private int _hoverButton = -1;
    private int _activeButton = -1;
    private bool _finished;

    /// <summary>
    /// Test hook: a rectangle to preselect and how long to hold it before
    /// confirming, so an external screenshot can prove the mask rendered.
    /// Null in every real run.
    /// </summary>
    public Rectangle? AutoSelect;
    public int HoldMs;
    /// <summary>Test hook: auto-cancel after this many ms. 0 disables it.</summary>
    public int AutoCancelMs;
    /// <summary>Test hook: send a right-button click to self after this many ms, to exercise the right-click-cancel path.</summary>
    public int AutoRightClickMs;
    /// <summary>Test hook: after HoldMs, restart (hide mask + recapture), then confirm after another HoldMs.</summary>
    public bool AutoRetry;

    public SnipForm(Bitmap screen, Rectangle virtualScreen, string outPath, string resultPath)
    {
      _screen = screen;
      _virtualScreen = virtualScreen;
      _outPath = outPath;
      _resultPath = resultPath;

      FormBorderStyle = FormBorderStyle.None;
      StartPosition = FormStartPosition.Manual;
      Bounds = virtualScreen;
      TopMost = true;
      ShowInTaskbar = false;
      KeyPreview = true;
      BackColor = Color.Black;
      Cursor = Cursors.Cross;
      SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.UserPaint, true);
    }

    protected override void OnShown(EventArgs e)
    {
      base.OnShown(e);
      Native.SetWindowPos(Handle, Native.HWND_TOPMOST, 0, 0, 0, 0,
        Native.SWP_NOMOVE | Native.SWP_NOSIZE | Native.SWP_NOACTIVATE | Native.SWP_SHOWWINDOW);
      Activate();
      Focus();
      Program.Log("form shown bounds=" + Bounds + " topmost=" + TopMost);

      if (AutoCancelMs > 0)
      {
        Timer cancelTimer = new Timer();
        cancelTimer.Interval = AutoCancelMs;
        cancelTimer.Tick += delegate
        {
          cancelTimer.Stop();
          cancelTimer.Dispose();
          Program.Log("autocancel");
          Finish(true);
        };
        cancelTimer.Start();
      }

      if (AutoRightClickMs > 0)
      {
        Timer rcTimer = new Timer();
        rcTimer.Interval = AutoRightClickMs;
        rcTimer.Tick += delegate
        {
          rcTimer.Stop();
          rcTimer.Dispose();
          Program.Log("autorightclick posting WM_RBUTTONDOWN");
          // Post a real right-button-down message so the normal input path
          // (OnMouseDown -> Finish(true)) is exercised, not a shortcut call.
          Native.PostMessage(Handle, 0x0204, (IntPtr)0x0002, IntPtr.Zero); // WM_RBUTTONDOWN, MK_RBUTTON
        };
        rcTimer.Start();
      }

      if (AutoSelect.HasValue)
      {
        _selection = AutoSelect.Value;
        Invalidate();
        Program.Log("autoselect " + _selection);
        if (HoldMs > 0)
        {
          Timer timer = new Timer();
          timer.Interval = HoldMs;
          timer.Tick += delegate
          {
            timer.Stop();
            timer.Dispose();
            if (AutoRetry)
            {
              // Simulate the retry button: hide the mask, grab a clean frame,
              // then reselect and confirm. If the ghost fix works, the final
              // crop contains no trace of the previous darkened frame.
              Rectangle saved = _selection;
              Restart();
              _selection = saved;
              Invalidate();
              Program.Log("autoretry reselected " + saved);
              Timer confirmTimer = new Timer();
              confirmTimer.Interval = Math.Max(HoldMs, 300);
              confirmTimer.Tick += delegate
              {
                confirmTimer.Stop();
                confirmTimer.Dispose();
                Finish(false);
              };
              confirmTimer.Start();
            }
            else
            {
              Finish(false);
            }
          };
          timer.Start();
        }
      }
    }

    // ── painting ────────────────────────────────────────────────────────────

    protected override void OnPaint(PaintEventArgs e)
    {
      Graphics g = e.Graphics;
      g.InterpolationMode = InterpolationMode.NearestNeighbor;
      g.PixelOffsetMode = PixelOffsetMode.Half;

      // The whole desktop, dimmed.
      g.DrawImage(_screen, new Rectangle(0, 0, ClientSize.Width, ClientSize.Height));
      using (SolidBrush dim = new SolidBrush(Color.FromArgb(118, 0, 0, 0)))
      {
        g.FillRectangle(dim, ClientRectangle);
      }

      // A hovered window lights up while nothing is selected and nothing is dragged.
      if (!_dragging && _selection.Width <= 0 && _hover.Width > 0)
      {
        DrawLitRegion(g, _hover);
        using (Pen pen = new Pen(Accent, 2f))
        {
          g.DrawRectangle(pen, _hover.X, _hover.Y, _hover.Width - 1, _hover.Height - 1);
        }
      }

      if (_selection.Width > 0)
      {
        DrawLitRegion(g, _selection);
        using (Pen pen = new Pen(Accent, 1.6f))
        {
          g.DrawRectangle(pen, _selection.X, _selection.Y, _selection.Width - 1, _selection.Height - 1);
        }
        DrawSizeBadge(g);
        DrawButtons(g);
      }
      else if (!_dragging)
      {
        DrawHint(g);
      }
    }

    private void DrawLitRegion(Graphics g, Rectangle region)
    {
      if (region.Width <= 0 || region.Height <= 0) return;
      Rectangle source = region;
      source.Intersect(new Rectangle(0, 0, _screen.Width, _screen.Height));
      if (source.Width <= 0 || source.Height <= 0) return;
      g.DrawImage(_screen, source, source, GraphicsUnit.Pixel);
    }

    private void DrawSizeBadge(Graphics g)
    {
      string label = string.Format("{0} × {1}", _selection.Width, _selection.Height);
      using (Font font = new Font("Microsoft YaHei UI", 9f, FontStyle.Regular, GraphicsUnit.Point))
      {
        SizeF measured = g.MeasureString(label, font);
        int w = (int)Math.Ceiling(measured.Width) + 14;
        int h = (int)Math.Ceiling(measured.Height) + 6;
        int x = _selection.Left;
        int y = _selection.Top - h - 6;
        if (y < 0) y = _selection.Top + 6;
        if (x + w > ClientSize.Width) x = ClientSize.Width - w - 2;
        if (x < 0) x = 0;

        using (SolidBrush back = new SolidBrush(Color.FromArgb(214, 0, 0, 0)))
        {
          g.FillRectangle(back, x, y, w, h);
        }
        using (SolidBrush text = new SolidBrush(Color.White))
        {
          g.DrawString(label, font, text, x + 7, y + 3);
        }
      }
    }

    /// <summary>Button slots: × (cancel), ↻ (retry), ✓ (confirm), left to right.</summary>
    private Rectangle[] ButtonRects()
    {
      if (_selection.Width <= 0) return new Rectangle[0];
      int total = ButtonSize * 3 + ButtonGap * 2;
      int x = _selection.Right - total;
      int y = _selection.Bottom + 10;
      if (y + ButtonSize > ClientSize.Height) y = _selection.Bottom - ButtonSize - 10;
      if (y < 0) y = _selection.Bottom + 10;
      if (x < 2) x = _selection.Left;
      if (x + total > ClientSize.Width) x = Math.Max(2, ClientSize.Width - total - 2);

      return new Rectangle[]
      {
        new Rectangle(x, y, ButtonSize, ButtonSize),
        new Rectangle(x + ButtonSize + ButtonGap, y, ButtonSize, ButtonSize),
        new Rectangle(x + (ButtonSize + ButtonGap) * 2, y, ButtonSize, ButtonSize),
      };
    }

    private void DrawButtons(Graphics g)
    {
      Rectangle[] rects = ButtonRects();
      g.SmoothingMode = SmoothingMode.AntiAlias;
      for (int i = 0; i < rects.Length; i++)
      {
        Rectangle r = rects[i];
        bool hot = i == _hoverButton || i == _activeButton;
        Color fill = i == 2
          ? (hot ? ControlPaint.Light(ConfirmFill, 0.18f) : ConfirmFill)
          : (hot ? Color.FromArgb(238, 62, 62, 62) : Color.FromArgb(208, 34, 34, 34));

        using (SolidBrush brush = new SolidBrush(fill))
        {
          g.FillEllipse(brush, r);
        }

        if (i == 0) DrawCrossGlyph(g, r);
        else if (i == 1) DrawRetryGlyph(g, r);
        else DrawCheckGlyph(g, r);
      }
      g.SmoothingMode = SmoothingMode.Default;
    }

    private static void DrawCrossGlyph(Graphics g, Rectangle r)
    {
      using (Pen pen = new Pen(Color.White, 2.2f))
      {
        pen.StartCap = LineCap.Round;
        pen.EndCap = LineCap.Round;
        float m = r.Width * 0.32f;
        g.DrawLine(pen, r.X + m, r.Y + m, r.Right - m, r.Bottom - m);
        g.DrawLine(pen, r.Right - m, r.Y + m, r.X + m, r.Bottom - m);
      }
    }

    private static void DrawRetryGlyph(Graphics g, Rectangle r)
    {
      Rectangle inner = Rectangle.Inflate(r, -11, -11);
      using (Pen pen = new Pen(Color.White, 2f))
      {
        pen.StartCap = LineCap.Round;
        pen.EndCap = LineCap.Round;
        // An open circle: the gap on the right is where the arrow head sits.
        g.DrawArc(pen, inner, 40, 280);
      }

      float cx = inner.X + inner.Width / 2f;
      float cy = inner.Y + inner.Height / 2f;
      float radius = inner.Width / 2f;
      double angle = 40 * Math.PI / 180.0;
      float px = (float)(cx + radius * Math.Cos(angle));
      float py = (float)(cy + radius * Math.Sin(angle));
      using (SolidBrush brush = new SolidBrush(Color.White))
      {
        PointF[] head =
        {
          new PointF(px + 4.5f, py + 0.5f),
          new PointF(px - 3.5f, py - 4.5f),
          new PointF(px - 3.5f, py + 5.5f),
        };
        g.FillPolygon(brush, head);
      }
    }

    private static void DrawCheckGlyph(Graphics g, Rectangle r)
    {
      using (Pen pen = new Pen(Color.White, 2.4f))
      {
        pen.StartCap = LineCap.Round;
        pen.EndCap = LineCap.Round;
        PointF a = new PointF(r.X + r.Width * 0.29f, r.Y + r.Height * 0.52f);
        PointF b = new PointF(r.X + r.Width * 0.44f, r.Y + r.Height * 0.68f);
        PointF c = new PointF(r.X + r.Width * 0.72f, r.Y + r.Height * 0.34f);
        g.DrawLines(pen, new PointF[] { a, b, c });
      }
    }

    private void DrawHint(Graphics g)
    {
      const string hint = "拖拽框选区域 · 单击截取窗口 · 右键 / Esc 取消";
      using (Font font = new Font("Microsoft YaHei UI", 10f, FontStyle.Regular, GraphicsUnit.Point))
      {
        SizeF measured = g.MeasureString(hint, font);
        int w = (int)Math.Ceiling(measured.Width) + 24;
        int h = (int)Math.Ceiling(measured.Height) + 14;
        int x = (ClientSize.Width - w) / 2;
        const int y = 40;
        using (SolidBrush back = new SolidBrush(Color.FromArgb(190, 0, 0, 0)))
        {
          g.FillRectangle(back, x, y, w, h);
        }
        using (SolidBrush text = new SolidBrush(Color.FromArgb(235, 235, 235)))
        {
          g.DrawString(hint, font, text, x + 12, y + 7);
        }
      }
    }

    // ── input ───────────────────────────────────────────────────────────────

    protected override void OnMouseDown(MouseEventArgs e)
    {
      base.OnMouseDown(e);

      // Right-click anywhere cancels immediately — same as WeChat. This also
      // works mid-drag, so the user can abort a selection with one click.
      if (e.Button == MouseButtons.Right)
      {
        Program.Log("right-click cancel");
        Finish(true);
        return;
      }

      if (e.Button != MouseButtons.Left) return;

      Rectangle[] buttons = ButtonRects();
      for (int i = 0; i < buttons.Length; i++)
      {
        if (buttons[i].Contains(e.Location))
        {
          _activeButton = i;
          Invalidate();
          return;
        }
      }

      _dragging = true;
      _dragOrigin = e.Location;
      _selection = new Rectangle(e.Location.X, e.Location.Y, 0, 0);
      _hover = Rectangle.Empty;
      Invalidate();
    }

    protected override void OnMouseMove(MouseEventArgs e)
    {
      base.OnMouseMove(e);

      if (_dragging)
      {
        int x = Math.Min(_dragOrigin.X, e.Location.X);
        int y = Math.Min(_dragOrigin.Y, e.Location.Y);
        int w = Math.Abs(e.Location.X - _dragOrigin.X);
        int h = Math.Abs(e.Location.Y - _dragOrigin.Y);
        _selection = new Rectangle(x, y, w, h);
        Invalidate();
        return;
      }

      int hoverButton = -1;
      Rectangle[] buttons = ButtonRects();
      for (int i = 0; i < buttons.Length; i++)
      {
        if (buttons[i].Contains(e.Location)) { hoverButton = i; break; }
      }

      Rectangle hoverWindow = Rectangle.Empty;
      if (_selection.Width <= 0 && hoverButton < 0)
      {
        hoverWindow = Windows.WindowAt(e.Location, _virtualScreen, Handle);
      }

      if (hoverButton != _hoverButton || hoverWindow != _hover)
      {
        _hoverButton = hoverButton;
        _hover = hoverWindow;
        Cursor = hoverButton >= 0 ? Cursors.Hand : Cursors.Cross;
        Invalidate();
      }
    }

    protected override void OnMouseUp(MouseEventArgs e)
    {
      base.OnMouseUp(e);
      if (e.Button != MouseButtons.Left) return;

      if (_activeButton >= 0)
      {
        int pressed = _activeButton;
        _activeButton = -1;
        Rectangle[] buttons = ButtonRects();
        if (pressed < buttons.Length && buttons[pressed].Contains(e.Location))
        {
          if (pressed == 0) Finish(true);        // ×
          else if (pressed == 1) Restart();      // ↻
          else Finish(false);                    // ✓
        }
        Invalidate();
        return;
      }

      if (!_dragging) return;
      _dragging = false;

      int dx = Math.Abs(e.Location.X - _dragOrigin.X);
      int dy = Math.Abs(e.Location.Y - _dragOrigin.Y);

      if (dx < MinSelection && dy < MinSelection)
      {
        // A click without a drag selects the whole window under the pointer.
        Rectangle window = Windows.WindowAt(e.Location, _virtualScreen, Handle);
        if (window.Width >= MinSelection && window.Height >= MinSelection)
        {
          _selection = window;
          _hover = Rectangle.Empty;
          Invalidate();
          return;
        }
        _selection = Rectangle.Empty;
        Invalidate();
        return;
      }

      if (_selection.Width < MinSelection || _selection.Height < MinSelection)
      {
        _selection = Rectangle.Empty;
      }
      Invalidate();
    }

    protected override void OnKeyDown(KeyEventArgs e)
    {
      base.OnKeyDown(e);
      if (e.KeyCode == Keys.Escape)
      {
        e.Handled = true;
        Finish(true);
      }
      else if (e.KeyCode == Keys.Enter)
      {
        e.Handled = true;
        if (_selection.Width >= MinSelection && _selection.Height >= MinSelection) Finish(false);
      }
    }

    /// <summary>Retry: grab a fresh frame and drop the current selection.</summary>
    private void Restart()
    {
      // The mask itself is on screen (dim layer, selection, buttons, hint).
      // A plain CopyFromScreen would capture those too, leaving the previous
      // selection's "ghost" baked into the retry frame. Hide the form first,
      // let the desktop repaint, then grab a clean frame.
      try
      {
        Visible = false;
        Application.DoEvents();
        System.Threading.Thread.Sleep(120);
        using (Graphics g = Graphics.FromImage(_screen))
        {
          g.CopyFromScreen(_virtualScreen.Location, Point.Empty, _virtualScreen.Size);
        }
        Program.Log("retry recaptured (mask hidden)");
      }
      catch (Exception error)
      {
        // Keep the previous frame if a re-capture fails; the mask stays usable.
        Program.Log("retry failed " + error.Message);
      }
      finally
      {
        Visible = true;
        TopMost = true;
        Native.SetWindowPos(Handle, Native.HWND_TOPMOST, 0, 0, 0, 0,
          Native.SWP_NOMOVE | Native.SWP_NOSIZE | Native.SWP_NOACTIVATE | Native.SWP_SHOWWINDOW);
        Application.DoEvents();
      }
      _selection = Rectangle.Empty;
      _hover = Rectangle.Empty;
      _hoverButton = -1;
      _activeButton = -1;
      Cursor = Cursors.Cross;
      Invalidate();
    }

    // ── result ──────────────────────────────────────────────────────────────

    private void Finish(bool cancelled)
    {
      if (_finished) return;
      _finished = true;

      if (cancelled || _selection.Width < MinSelection || _selection.Height < MinSelection)
      {
        WriteResult("{\"ok\":false,\"cancelled\":true}");
        Environment.ExitCode = 2;
        Close();
        return;
      }

      try
      {
        Rectangle r = _selection;
        r.Intersect(new Rectangle(0, 0, _screen.Width, _screen.Height));
        using (Bitmap crop = new Bitmap(r.Width, r.Height, PixelFormat.Format32bppArgb))
        {
          using (Graphics g = Graphics.FromImage(crop))
          {
            g.DrawImage(_screen, new Rectangle(0, 0, r.Width, r.Height), r, GraphicsUnit.Pixel);
          }
          crop.Save(_outPath, ImageFormat.Png);
        }
        WriteResult(string.Format(
          "{{\"ok\":true,\"x\":{0},\"y\":{1},\"w\":{2},\"h\":{3},\"path\":{4}}}",
          r.X, r.Y, r.Width, r.Height, Program.Quote(_outPath)));
        Program.Log("cropped " + r.Width + "x" + r.Height);
        Environment.ExitCode = 0;
      }
      catch (Exception error)
      {
        WriteResult("{\"ok\":false,\"error\":" + Program.Quote(error.Message) + "}");
        Program.Log("crop failed " + error.Message);
        Environment.ExitCode = 1;
      }
      Close();
    }

    private void WriteResult(string json)
    {
      try
      {
        File.WriteAllText(_resultPath, json, new UTF8Encoding(false));
      }
      catch
      {
        // The caller falls back to "no result" and reports a capture failure.
      }
    }

    protected override void Dispose(bool disposing)
    {
      if (disposing && _screen != null) _screen.Dispose();
      base.Dispose(disposing);
    }
  }

  internal static class Program
  {
    private static string _logPath;

    internal static void Log(string message)
    {
      if (_logPath == null) return;
      try
      {
        File.AppendAllText(_logPath, DateTime.Now.ToString("HH:mm:ss.fff") + " " + message + "\r\n");
      }
      catch
      {
        // Diagnostics must never break the snip.
      }
    }

    internal static string Quote(string value)
    {
      StringBuilder builder = new StringBuilder("\"");
      foreach (char c in value)
      {
        if (c == '"' || c == '\\') builder.Append('\\').Append(c);
        else if (c == '\n') builder.Append("\\n");
        else if (c == '\r') builder.Append("\\r");
        else if (c == '\t') builder.Append("\\t");
        else builder.Append(c);
      }
      return builder.Append('"').ToString();
    }

    private static void WriteJson(string path, string json)
    {
      try
      {
        File.WriteAllText(path, json, new UTF8Encoding(false));
      }
      catch
      {
        // Nothing left to report to.
      }
    }

    [STAThread]
    private static int Main(string[] args)
    {
      string outPath = null;
      string resultPath = null;
      string markerPath = null;
      long restoreHandle = 0;
      uint ownerPid = 0;
      int delay = 220;
      bool selftest = false;
      bool minimize = true;
      string uiTest = null;
      int cancelTestMs = 0;
      bool minimizeTest = false;
      bool retryTest = false;
      int rightClickTestMs = 0;

      // Headless fallback modes. The browser mask cannot cover the whole
      // desktop, but when the native overlay cannot start it is still useful
      // to grab a frame for the browser to display and crop on a coordinate
      // callback. --grab writes a full-screen PNG; --crop cuts a rectangle.
      bool grabMode = false;
      bool cropMode = false;
      string sourcePath = null;
      int cropX = 0, cropY = 0, cropW = 0, cropH = 0;

      for (int i = 0; i < args.Length; i++)
      {
        string key = args[i].ToLowerInvariant();
        if (key == "--selftest") { selftest = true; continue; }
        if (key == "--no-minimize") { minimize = false; continue; }
        if (key == "--grab") { grabMode = true; continue; }
        if (key == "--crop") { cropMode = true; continue; }
        if (key == "--cancel-test") { cancelTestMs = 400; continue; }
        if (key == "--minimize-test") { minimizeTest = true; continue; }
        if (key == "--retry-test") { retryTest = true; continue; }
        if (key == "--rightclick-test") { rightClickTestMs = 500; continue; }
        if (i + 1 >= args.Length) break;

        string value = args[i + 1];
        if (key == "--out") { outPath = value; i++; }
        else if (key == "--result") { resultPath = value; i++; }
        else if (key == "--source") { sourcePath = value; i++; }
        else if (key == "--delay") { int.TryParse(value, out delay); i++; }
        else if (key == "--log") { _logPath = value; i++; }
        else if (key == "--owner-pid") { uint.TryParse(value, out ownerPid); i++; }
        else if (key == "--marker") { markerPath = value; i++; }
        else if (key == "--restore") { long.TryParse(value, out restoreHandle); i++; }
        else if (key == "--ui-test") { uiTest = value; i++; }
        else if (key == "--x") { int.TryParse(value, out cropX); i++; }
        else if (key == "--y") { int.TryParse(value, out cropY); i++; }
        else if (key == "--w") { int.TryParse(value, out cropW); i++; }
        else if (key == "--h") { int.TryParse(value, out cropH); i++; }
      }

      // Standalone restore path: used by the host when a previous run died
      // before it could un-minimize the caller's window.
      if (restoreHandle > 0)
      {
        Windows.Restore(new IntPtr(restoreHandle));
        Native.SetForegroundWindow(new IntPtr(restoreHandle));
        return 0;
      }

      if (_logPath == null && resultPath != null) _logPath = resultPath + ".log";
      Log("start args=" + string.Join(" ", args));

      if (outPath == null || resultPath == null)
      {
        Console.Error.WriteLine("usage: snip.exe --out <png> --result <json> [--owner-pid <pid>] [--delay ms] [--log <path>] [--no-minimize] [--selftest] [--restore <hwnd>] [--grab] [--crop --source <png> --x .. --y .. --w .. --h ..]");
        return 1;
      }

      // Headless full-screen grab for the browser-mask fallback. The browser
      // cannot see the whole desktop, but it can show this frame and crop a
      // selection on a coordinate callback. Optionally minimize the owner.
      if (grabMode)
      {
        IntPtr gOwner = IntPtr.Zero;
        try
        {
          Native.SetProcessDPIAware();
          if (minimize)
          {
            if (ownerPid > 0) gOwner = Windows.FindByProcess(ownerPid);
            // Fall back to the foreground window when the pid lookup finds
            // nothing (e.g. the owner is in another session or already hidden).
            if (gOwner == IntPtr.Zero) gOwner = Native.GetForegroundWindow();
            if (gOwner != IntPtr.Zero && Native.IsWindow(gOwner))
            {
              if (markerPath != null)
              {
                try { File.WriteAllText(markerPath, gOwner.ToInt64().ToString()); }
                catch { /* crash insurance is best-effort */ }
              }
              bool ok = Windows.Minimize(gOwner);
              Program.Log("grab minimize hwnd=" + gOwner.ToInt64() + " ok=" + ok);
              // The window closes itself after the capture; nothing else to do.
              if (delay > 0) System.Threading.Thread.Sleep(delay);
            }
            else
            {
              gOwner = IntPtr.Zero;
            }
          }

          Rectangle bounds = SystemInformation.VirtualScreen;
          using (Bitmap bmp = new Bitmap(bounds.Width, bounds.Height, PixelFormat.Format32bppArgb))
          {
            using (Graphics g = Graphics.FromImage(bmp))
            {
              g.CopyFromScreen(bounds.Location, Point.Empty, bounds.Size);
            }
            bmp.Save(outPath, ImageFormat.Png);
          }
          WriteJson(resultPath, string.Format(
            "{{\"ok\":true,\"width\":{0},\"height\":{1},\"path\":{2}}}",
            bounds.Width, bounds.Height, Quote(outPath)));
          Log("grab " + bounds.Width + "x" + bounds.Height);
          Restore(gOwner, markerPath);
          return 0;
        }
        catch (Exception error)
        {
          Log("grab failed " + error.Message);
          WriteJson(resultPath, "{\"ok\":false,\"error\":" + Quote(error.Message) + "}");
          Restore(gOwner, markerPath);
          return 1;
        }
      }

      // Headless crop: cut a physical-pixel rectangle out of a source PNG.
      if (cropMode)
      {
        try
        {
          Native.SetProcessDPIAware();
          using (Bitmap src = new Bitmap(sourcePath))
          {
            Rectangle rect = new Rectangle(cropX, cropY, cropW, cropH);
            rect.Intersect(new Rectangle(0, 0, src.Width, src.Height));
            if (rect.Width <= 0 || rect.Height <= 0) throw new ArgumentOutOfRangeException("crop rectangle is empty");
            using (Bitmap crop = new Bitmap(rect.Width, rect.Height, PixelFormat.Format32bppArgb))
            {
              using (Graphics g = Graphics.FromImage(crop))
              {
                g.DrawImage(src, new Rectangle(0, 0, rect.Width, rect.Height), rect, GraphicsUnit.Pixel);
              }
              crop.Save(outPath, ImageFormat.Png);
            }
          }
          WriteJson(resultPath, string.Format(
            "{{\"ok\":true,\"width\":{0},\"height\":{1},\"path\":{2}}}",
            cropW, cropH, Quote(outPath)));
          Log("crop " + cropW + "x" + cropH);
          return 0;
        }
        catch (Exception error)
        {
          Log("crop failed " + error.Message);
          WriteJson(resultPath, "{\"ok\":false,\"error\":" + Quote(error.Message) + "}");
          return 1;
        }
      }

      IntPtr owner = IntPtr.Zero;
      try
      {
        Native.SetProcessDPIAware();
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);

        // Diagnostic: try to minimize the real owner and report the raw
        // Win32 result. Used to distinguish "snip lacks permission" from
        // "the code did not run". Never used in normal captures.
        if (minimizeTest)
        {
          IntPtr t = ownerPid > 0 ? Windows.FindByProcess(ownerPid) : Native.GetForegroundWindow();
          if (t != IntPtr.Zero && ownerPid > 0 && !Native.IsWindow(t)) t = Native.GetForegroundWindow();
          bool wasIconic = Native.IsIconic(t);
          bool nowIconic = Windows.Minimize(t);
          Log(string.Format("MINIMIZE-TEST hwnd={0} pid={1} wasIconic={2} nowIconic={3}",
            t.ToInt64(), ownerPid, wasIconic, nowIconic));
          WriteJson(resultPath, string.Format(
            "{{\"ok\":true,\"hwnd\":{0},\"pid\":{1},\"wasIconic\":{2},\"nowIconic\":{3}}}",
            t.ToInt64(), ownerPid, wasIconic ? "true" : "false", nowIconic ? "true" : "false"));
          Windows.Restore(t);
          return 0;
        }

        // Minimize first so the capture shows what the caller was covering.
        // WeChat does the same; the delay lets the window animation finish.
        if (minimize && !selftest)
        {
          if (ownerPid > 0) owner = Windows.FindByProcess(ownerPid);
          // Fall back to the foreground window when the pid lookup finds
          // nothing, so "hide current window" still works in that case.
          if (owner == IntPtr.Zero) owner = Native.GetForegroundWindow();
          if (owner != IntPtr.Zero && Native.IsWindow(owner))
          {
            if (markerPath != null)
            {
              try { File.WriteAllText(markerPath, owner.ToInt64().ToString()); }
              catch { /* the marker is best-effort crash insurance */ }
            }
            bool minimized = Windows.Minimize(owner);
            Log("minimize hwnd=" + owner.ToInt64() + " iconic=" + minimized);
          }
          else
          {
            owner = IntPtr.Zero;
            Log("no owner window to minimize");
          }
          if (delay > 0) System.Threading.Thread.Sleep(delay);
        }
        else if (delay > 0)
        {
          System.Threading.Thread.Sleep(delay);
        }

        Rectangle bounds = SystemInformation.VirtualScreen;
        Log("virtual screen " + bounds.Width + "x" + bounds.Height);

        Bitmap screen = new Bitmap(bounds.Width, bounds.Height, PixelFormat.Format32bppArgb);
        try
        {
          using (Graphics g = Graphics.FromImage(screen))
          {
            g.CopyFromScreen(bounds.Location, Point.Empty, bounds.Size);
          }
          Log("captured");
        }
        catch (Exception error)
        {
          Log("capture failed " + error.Message);
          WriteJson(resultPath, "{\"ok\":false,\"error\":" + Quote(error.Message) + "}");
          screen.Dispose();
          Restore(owner, markerPath);
          return 1;
        }

        // Headless check for the plugin's own verification: capture, crop a
        // known rectangle, write both files, never show the mask.
        if (selftest)
        {
          try
          {
            Rectangle r = new Rectangle(
              Math.Min(200, screen.Width / 4),
              Math.Min(150, screen.Height / 4),
              Math.Min(600, screen.Width / 2),
              Math.Min(400, screen.Height / 2));
            using (Bitmap crop = new Bitmap(r.Width, r.Height, PixelFormat.Format32bppArgb))
            {
              using (Graphics g = Graphics.FromImage(crop))
              {
                g.DrawImage(screen, new Rectangle(0, 0, r.Width, r.Height), r, GraphicsUnit.Pixel);
              }
              crop.Save(outPath, ImageFormat.Png);
            }
            WriteJson(resultPath, string.Format(
              "{{\"ok\":true,\"x\":{0},\"y\":{1},\"w\":{2},\"h\":{3},\"path\":{4},\"selftest\":true}}",
              r.X, r.Y, r.Width, r.Height, Quote(outPath)));
            Log("selftest cropped " + r.Width + "x" + r.Height);
            screen.Dispose();
            return 0;
          }
          catch (Exception error)
          {
            Log("selftest failed " + error.Message);
            WriteJson(resultPath, "{\"ok\":false,\"error\":" + Quote(error.Message) + "}");
            screen.Dispose();
            return 1;
          }
        }

        Log("showing mask");
        int code;
        using (SnipForm form = new SnipForm(screen, bounds, outPath, resultPath))
        {
          if (cancelTestMs > 0) form.AutoCancelMs = cancelTestMs;
          if (retryTest) form.AutoRetry = true;
          if (rightClickTestMs > 0) form.AutoRightClickMs = rightClickTestMs;
          if (uiTest != null)
          {
            // --ui-test X,Y,W,H,holdMs: preselect, hold so an outside observer
            // can screenshot the mask, then confirm through the normal path.
            string[] parts = uiTest.Split(',');
            if (parts.Length == 5)
            {
              int rx, ry, rw, rh, hold;
              if (int.TryParse(parts[0], out rx) && int.TryParse(parts[1], out ry) &&
                  int.TryParse(parts[2], out rw) && int.TryParse(parts[3], out rh) &&
                  int.TryParse(parts[4], out hold))
              {
                form.AutoSelect = new Rectangle(rx, ry, rw, rh);
                form.HoldMs = hold;
                Log("ui-test " + form.AutoSelect);
              }
            }
          }
          Application.Run(form);
          code = Environment.ExitCode;
        }
        Log("mask closed code=" + code);
        Restore(owner, markerPath);
        return code;
      }
      catch (Exception fatal)
      {
        Log("FATAL " + fatal);
        WriteJson(resultPath, "{\"ok\":false,\"error\":" + Quote(fatal.Message) + "}");
        Restore(owner, markerPath);
        return 1;
      }
    }

    /// <summary>Bring the caller's window back and clear the crash marker.</summary>
    private static void Restore(IntPtr owner, string markerPath)
    {
      if (owner != IntPtr.Zero && Native.IsWindow(owner))
      {
        Windows.Restore(owner);
        Native.SetForegroundWindow(owner);
        Log("restored hwnd=" + owner.ToInt64() + " iconic=" + Native.IsIconic(owner));
      }
      if (markerPath != null)
      {
        try { File.Delete(markerPath); }
        catch { /* a stale marker only costs one extra restore next time */ }
      }
    }
  }
}
