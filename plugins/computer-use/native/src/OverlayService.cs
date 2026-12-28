using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Drawing.Text;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Threading;

namespace Crw.Cua
{
    internal sealed class OverlayElement
    {
        public string Id;
        public string Kind;
        // rect/ellipse: (X1,Y1)-(X2,Y2) corners; line/arrow: endpoints; text: anchor (X1,Y1).
        public int X1;
        public int Y1;
        public int X2;
        public int Y2;
        public string Text;
        public int ColorRgb;
        public int StrokeWidth;
        public bool Fill;
        public int FontSize;
        public long ExpiresAt;
    }

    // Pure parsing/validation/clamping for overlayShow so the serial worker
    // rejects bad input before anything reaches the overlay UI thread, and the
    // self-test can exercise it without a desktop.
    internal static class OverlayProtocol
    {
        public const int MaxElements = 64;
        public const int MaxTextLength = 200;
        public const int MinTtlMs = 200;
        public const int MaxTtlMs = 60_000;
        public const int DefaultTtlMs = 10_000;
        public const int MaxStrokeWidth = 16;
        public const int DefaultStrokeWidth = 3;
        public const int MinFontSize = 10;
        public const int MaxFontSize = 48;
        public const int DefaultFontSize = 16;
        public const int MaxDimension = 20000;
        public const long MaxElementPixels = 16000000L;
        public const int DefaultShapeColorRgb = 0xFFB300;
        public const int DefaultTextColorRgb = 0xFFFFFF;
        public static readonly string[] Kinds = { "rect", "ellipse", "arrow", "line", "text" };

        public static int ParseTtl(Dictionary<string, object> parameters)
        {
            int ttl = Arg.OptInt(parameters, "ttlMs", DefaultTtlMs);
            if (ttl < MinTtlMs || ttl > MaxTtlMs)
                throw new NativeFailure("INVALID_ARGUMENT",
                    "ttlMs must be between " + MinTtlMs.ToString(CultureInfo.InvariantCulture) +
                    " and " + MaxTtlMs.ToString(CultureInfo.InvariantCulture));
            return ttl;
        }

        public static List<OverlayElement> ParseElements(object raw, long expiresAt)
        {
            var list = raw as List<object>;
            if (list == null) throw new NativeFailure("INVALID_ARGUMENT", "elements must be an array");
            if (list.Count == 0) throw new NativeFailure("INVALID_ARGUMENT", "elements must not be empty");
            if (list.Count > MaxElements)
                throw new NativeFailure("INVALID_ARGUMENT",
                    "at most " + MaxElements.ToString(CultureInfo.InvariantCulture) + " overlay elements are allowed");
            var result = new List<OverlayElement>();
            for (int i = 0; i < list.Count; i++)
            {
                var item = list[i] as Dictionary<string, object>;
                if (item == null)
                    throw new NativeFailure("INVALID_ARGUMENT",
                        "elements[" + i.ToString(CultureInfo.InvariantCulture) + "] must be an object");
                result.Add(ParseElement(item, i, expiresAt));
            }
            return result;
        }

        private static OverlayElement ParseElement(Dictionary<string, object> item, int index, long expiresAt)
        {
            string prefix = "elements[" + index.ToString(CultureInfo.InvariantCulture) + "]";
            string kind = Arg.String(item, "kind");
            if (Array.IndexOf(Kinds, kind) < 0)
                throw new NativeFailure("INVALID_ARGUMENT", prefix + ".kind must be one of: " + string.Join(", ", Kinds));
            var element = new OverlayElement();
            element.Kind = kind;
            element.ExpiresAt = expiresAt;
            string id = Arg.OptString(item, "id", null);
            if (id != null)
            {
                if (!IsValidId(id))
                    throw new NativeFailure("INVALID_ARGUMENT", prefix + ".id must be 1-32 characters of [A-Za-z0-9_-]");
                if (id.StartsWith("fb-", StringComparison.Ordinal))
                    throw new NativeFailure("INVALID_ARGUMENT", prefix + ".id uses the reserved 'fb-' prefix");
                element.Id = id;
            }
            string color = Arg.OptString(item, "color", null);
            element.ColorRgb = color == null
                ? (kind == "text" ? DefaultTextColorRgb : DefaultShapeColorRgb)
                : ParseColor(color, prefix + ".color");
            if (kind == "rect" || kind == "ellipse")
            {
                int x = Arg.Int(item, "x");
                int y = Arg.Int(item, "y");
                int width = Arg.Int(item, "width");
                int height = Arg.Int(item, "height");
                if (width < 1 || width > MaxDimension || height < 1 || height > MaxDimension)
                    throw new NativeFailure("INVALID_ARGUMENT",
                        prefix + ".width/height must be between 1 and " + MaxDimension.ToString(CultureInfo.InvariantCulture));
                if ((long)width * height > MaxElementPixels)
                    throw new NativeFailure("INVALID_ARGUMENT",
                        prefix + " covers too many pixels (max " + MaxElementPixels.ToString(CultureInfo.InvariantCulture) + ")");
                element.X1 = x;
                element.Y1 = y;
                element.X2 = x + width;
                element.Y2 = y + height;
                element.StrokeWidth = ParseStrokeWidth(item, prefix);
                element.Fill = Arg.OptBool(item, "fill", false);
            }
            else if (kind == "line" || kind == "arrow")
            {
                element.X1 = Arg.Int(item, "x1");
                element.Y1 = Arg.Int(item, "y1");
                element.X2 = Arg.Int(item, "x2");
                element.Y2 = Arg.Int(item, "y2");
                if (element.X1 == element.X2 && element.Y1 == element.Y2)
                    throw new NativeFailure("INVALID_ARGUMENT", prefix + " line endpoints must differ");
                element.StrokeWidth = ParseStrokeWidth(item, prefix);
            }
            else
            {
                element.X1 = Arg.Int(item, "x");
                element.Y1 = Arg.Int(item, "y");
                string text = Arg.String(item, "text");
                if (text.Length == 0 || text.Length > MaxTextLength)
                    throw new NativeFailure("INVALID_ARGUMENT",
                        prefix + ".text must be 1-" + MaxTextLength.ToString(CultureInfo.InvariantCulture) + " characters");
                if (text.IndexOf('\n') >= 0 || text.IndexOf('\r') >= 0)
                    throw new NativeFailure("INVALID_ARGUMENT", prefix + ".text must be a single line");
                element.Text = text;
                int fontSize = Arg.OptInt(item, "fontSize", DefaultFontSize);
                if (fontSize < MinFontSize || fontSize > MaxFontSize)
                    throw new NativeFailure("INVALID_ARGUMENT",
                        prefix + ".fontSize must be between " + MinFontSize.ToString(CultureInfo.InvariantCulture) +
                        " and " + MaxFontSize.ToString(CultureInfo.InvariantCulture));
                element.FontSize = fontSize;
            }
            return element;
        }

        private static int ParseStrokeWidth(Dictionary<string, object> item, string prefix)
        {
            int strokeWidth = Arg.OptInt(item, "strokeWidth", DefaultStrokeWidth);
            if (strokeWidth < 1 || strokeWidth > MaxStrokeWidth)
                throw new NativeFailure("INVALID_ARGUMENT",
                    prefix + ".strokeWidth must be between 1 and " + MaxStrokeWidth.ToString(CultureInfo.InvariantCulture));
            return strokeWidth;
        }

        private static int ParseColor(string text, string field)
        {
            if (text.Length != 7 || text[0] != '#')
                throw new NativeFailure("INVALID_ARGUMENT", field + " must be a #rrggbb color");
            int value = 0;
            for (int i = 1; i < 7; i++)
            {
                char c = text[i];
                int digit;
                if (c >= '0' && c <= '9') digit = c - '0';
                else if (c >= 'a' && c <= 'f') digit = c - 'a' + 10;
                else if (c >= 'A' && c <= 'F') digit = c - 'A' + 10;
                else throw new NativeFailure("INVALID_ARGUMENT", field + " must be a #rrggbb color");
                value = (value << 4) | digit;
            }
            return value;
        }

        private static bool IsValidId(string id)
        {
            if (id.Length == 0 || id.Length > 32) return false;
            for (int i = 0; i < id.Length; i++)
            {
                char c = id[i];
                bool ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '-';
                if (!ok) return false;
            }
            return true;
        }

        public static int Clamp(int value, int min, int max)
        {
            if (value < min) return min;
            if (value > max) return max;
            return value;
        }

        // Keeps every element inside the physical virtual desktop so an
        // off-screen coordinate can never create a stray layered window.
        public static void ClampToDesktop(List<OverlayElement> elements, NativeMethods.RECT desktop)
        {
            if (desktop.Right <= desktop.Left || desktop.Bottom <= desktop.Top) return;
            int maxX = desktop.Right - 1;
            int maxY = desktop.Bottom - 1;
            foreach (OverlayElement e in elements)
            {
                e.X1 = Clamp(e.X1, desktop.Left, maxX);
                e.Y1 = Clamp(e.Y1, desktop.Top, maxY);
                if (e.Kind == "text") continue;
                e.X2 = Clamp(e.X2, desktop.Left, desktop.Right);
                e.Y2 = Clamp(e.Y2, desktop.Top, desktop.Bottom);
                if (e.Kind == "rect" || e.Kind == "ellipse")
                {
                    if (e.X2 <= e.X1) e.X2 = Math.Min(desktop.Right, e.X1 + 1);
                    if (e.Y2 <= e.Y1) e.Y2 = Math.Min(desktop.Bottom, e.Y1 + 1);
                }
                else if (e.X1 == e.X2 && e.Y1 == e.Y2)
                {
                    e.X2 = Math.Min(desktop.Right, e.X1 + 1);
                }
            }
        }
    }

    // Owns a dedicated STA UI thread with a Win32 message loop that draws the
    // click-through overlay windows. All window creation/update/expiry runs on
    // that thread; protocol calls queue a command and wait for it to apply.
    internal sealed class OverlayService
    {
        private const string WindowClassName = "CrwCuaOverlayWindow";
        private const int TimerIntervalMs = 100;
        private const int CommandWaitTimeoutMs = 2000;
        private const int StopJoinTimeoutMs = 750;
        private const int FeedbackTtlMs = 600;
        private const int PulseRadius = 18;
        private const int FeedbackPulseColorRgb = 0xFFB300;
        private const int FeedbackWindowColorRgb = 0x4C8DFF;
        private const string FeedbackPulseId = "fb-pulse";
        private const string FeedbackWindowId = "fb-window";
        private const int ShapePadding = 2;
        private const int TextPadX = 8;
        private const int TextPadY = 4;
        private const int TextCornerRadius = 6;

        private sealed class OverlayCommand
        {
            public Action Action;
            public readonly ManualResetEventSlim Done = new ManualResetEventSlim(false);
            public Exception Error;
        }

        private readonly object _queueLock = new object();
        private readonly Queue<OverlayCommand> _queue = new Queue<OverlayCommand>();
        private readonly ManualResetEventSlim _ready = new ManualResetEventSlim(false);
        private readonly Dictionary<string, OverlayElement> _elements = new Dictionary<string, OverlayElement>(StringComparer.Ordinal);
        private readonly Dictionary<string, IntPtr> _windows = new Dictionary<string, IntPtr>(StringComparer.Ordinal);

        private Thread _thread;
        private volatile int _threadId;
        private IntPtr _control;
        private IntPtr _hInstance;
        private Exception _startError;
        private NativeMethods.WndProcDelegate _wndProc; // kept alive for the window class
        private bool _classRegistered;
        private long _nextAutoSeq;
        private bool _disposed;

        public static Dictionary<string, object> CapabilitiesJson()
        {
            var kinds = new List<object>();
            foreach (string kind in OverlayProtocol.Kinds) kinds.Add(kind);
            return Json.Map(
                "supported", WindowsInfo.IsSupported,
                "kinds", kinds,
                "maxElements", OverlayProtocol.MaxElements,
                "maxTextLength", OverlayProtocol.MaxTextLength,
                "maxTtlMs", OverlayProtocol.MaxTtlMs,
                "captureExcluded", WindowsInfo.Build >= WindowsInfo.MinimumSupportedBuild);
        }

        public Dictionary<string, object> Show(Dictionary<string, object> parameters, RequestContext context)
        {
            context.Check();
            DesktopSession.RequireInteractive();
            int ttlMs = OverlayProtocol.ParseTtl(parameters);
            object raw;
            if (!parameters.TryGetValue("elements", out raw) || raw == null)
                throw new NativeFailure("INVALID_ARGUMENT", "elements is required");
            long now = NowMs();
            List<OverlayElement> elements = OverlayProtocol.ParseElements(raw, now + ttlMs);
            OverlayProtocol.ClampToDesktop(elements, VirtualDesktop(DisplayService.EnumerateMonitors()));
            var ids = new List<object>();
            foreach (OverlayElement element in elements)
            {
                if (string.IsNullOrEmpty(element.Id))
                    element.Id = "o" + (++_nextAutoSeq).ToString(CultureInfo.InvariantCulture);
                ids.Add(element.Id);
            }
            RunOnUiThread(delegate { ApplyShow(elements); });
            return Json.Map("ids", ids, "expiresAt", now + ttlMs);
        }

        public Dictionary<string, object> Clear(Dictionary<string, object> parameters, RequestContext context)
        {
            context.Check();
            List<string> ids = Arg.OptStringList(parameters, "ids");
            int cleared = 0;
            RunOnUiThread(delegate
            {
                if (ids.Count == 0)
                {
                    cleared = ClearAllOnThread();
                }
                else
                {
                    foreach (string id in ids)
                    {
                        if (RemoveElement(id)) cleared++;
                    }
                }
            });
            return Json.Map("cleared", cleared);
        }

        // Transient pointer pulse / window border after an input call. Best
        // effort: never let an overlay failure fail the input itself.
        public void Feedback(NativeMethods.POINT? point, ResolvedWindow window)
        {
            try
            {
                if (!WindowsInfo.IsSupported || _disposed) return;
                if (!DesktopSession.IsInteractive()) return;
                var elements = new List<OverlayElement>();
                long expiresAt = NowMs() + FeedbackTtlMs;
                if (point.HasValue)
                {
                    elements.Add(new OverlayElement
                    {
                        Id = FeedbackPulseId,
                        Kind = "ellipse",
                        X1 = point.Value.X - PulseRadius,
                        Y1 = point.Value.Y - PulseRadius,
                        X2 = point.Value.X + PulseRadius,
                        Y2 = point.Value.Y + PulseRadius,
                        ColorRgb = FeedbackPulseColorRgb,
                        StrokeWidth = 3,
                        ExpiresAt = expiresAt
                    });
                }
                if (window != null)
                {
                    WindowGeometry geometry = WindowGeometry.Capture(window.Hwnd);
                    elements.Add(new OverlayElement
                    {
                        Id = FeedbackWindowId,
                        Kind = "rect",
                        X1 = geometry.Bounds.Left,
                        Y1 = geometry.Bounds.Top,
                        X2 = geometry.Bounds.Right,
                        Y2 = geometry.Bounds.Bottom,
                        ColorRgb = FeedbackWindowColorRgb,
                        StrokeWidth = 3,
                        ExpiresAt = expiresAt
                    });
                }
                if (elements.Count == 0) return;
                OverlayProtocol.ClampToDesktop(elements, VirtualDesktop(DisplayService.EnumerateMonitors()));
                RunOnUiThread(delegate { ApplyShow(elements); });
            }
            catch (Exception)
            {
                // Best effort only.
            }
        }

        // Stops the UI thread and destroys every overlay window. Called on
        // helper shutdown / exit.
        public void StopAll()
        {
            Thread thread;
            lock (_queueLock)
            {
                _disposed = true;
                thread = _thread;
            }
            if (thread == null) return;
            int threadId = _threadId;
            if (threadId != 0)
                NativeMethods.PostThreadMessageW((uint)threadId, NativeMethods.WM_QUIT, IntPtr.Zero, IntPtr.Zero);
            if (!thread.Join(StopJoinTimeoutMs)) return;
            lock (_queueLock)
            {
                if (_thread == thread) _thread = null;
            }
        }

        public static NativeMethods.RECT VirtualDesktop(List<MonitorInfo> monitors)
        {
            if (monitors == null || monitors.Count == 0)
            {
                int x = NativeMethods.GetSystemMetrics(NativeMethods.SM_XVIRTUALSCREEN);
                int y = NativeMethods.GetSystemMetrics(NativeMethods.SM_YVIRTUALSCREEN);
                int w = NativeMethods.GetSystemMetrics(NativeMethods.SM_CXVIRTUALSCREEN);
                int h = NativeMethods.GetSystemMetrics(NativeMethods.SM_CYVIRTUALSCREEN);
                return new NativeMethods.RECT { Left = x, Top = y, Right = x + w, Bottom = y + h };
            }
            int left = int.MaxValue;
            int top = int.MaxValue;
            int right = int.MinValue;
            int bottom = int.MinValue;
            foreach (MonitorInfo monitor in monitors)
            {
                if (monitor.Bounds.Left < left) left = monitor.Bounds.Left;
                if (monitor.Bounds.Top < top) top = monitor.Bounds.Top;
                if (monitor.Bounds.Right > right) right = monitor.Bounds.Right;
                if (monitor.Bounds.Bottom > bottom) bottom = monitor.Bounds.Bottom;
            }
            return new NativeMethods.RECT { Left = left, Top = top, Right = right, Bottom = bottom };
        }

        private static long NowMs()
        {
            return DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        }

        private void RunOnUiThread(Action action)
        {
            if (!WindowsInfo.IsSupported || _disposed)
                throw new NativeFailure("OVERLAY_UNSUPPORTED", "Screen overlays are not supported on this system");
            EnsureThread();
            IntPtr control = _control;
            if (control == IntPtr.Zero)
                throw new NativeFailure("OVERLAY_FAILED", "The overlay window could not be created");
            var command = new OverlayCommand { Action = action };
            lock (_queueLock) { _queue.Enqueue(command); }
            if (!NativeMethods.PostMessageW(control, NativeMethods.WM_APP, IntPtr.Zero, IntPtr.Zero))
                throw new NativeFailure("OVERLAY_FAILED", "The overlay thread is not responding");
            if (!command.Done.Wait(CommandWaitTimeoutMs))
                throw new NativeFailure("OVERLAY_FAILED", "The overlay did not apply in time");
            if (command.Error != null)
                throw new NativeFailure("OVERLAY_FAILED", "The overlay could not be shown: " + command.Error.Message);
        }

        private void EnsureThread()
        {
            lock (_queueLock)
            {
                if (_thread != null && _thread.IsAlive) return;
                _thread = null;
                _control = IntPtr.Zero;
                _threadId = 0;
                _ready.Reset();
                _startError = null;
                _wndProc = WndProc;
                var thread = new Thread(ThreadMain);
                thread.IsBackground = true;
                thread.Name = "overlay-ui";
                thread.SetApartmentState(ApartmentState.STA);
                _thread = thread;
                thread.Start();
            }
            if (!_ready.Wait(CommandWaitTimeoutMs))
                throw new NativeFailure("OVERLAY_FAILED", "The overlay thread did not start in time");
            if (_startError != null)
            {
                _thread = null;
                throw new NativeFailure("OVERLAY_FAILED", "The overlay thread failed to start: " + _startError.Message);
            }
        }

        private void ThreadMain()
        {
            try
            {
                _hInstance = NativeMethods.GetModuleHandleW(null);
                RegisterClass();
                IntPtr control = NativeMethods.CreateWindowExW(
                    0, WindowClassName, "", NativeMethods.WS_POPUP, 0, 0, 1, 1,
                    IntPtr.Zero, IntPtr.Zero, _hInstance, IntPtr.Zero);
                if (control == IntPtr.Zero)
                    throw new InvalidOperationException(
                        "CreateWindowEx failed for the overlay control window (error " +
                        Marshal.GetLastWin32Error().ToString(CultureInfo.InvariantCulture) + ")");
                _control = control;
                _threadId = (int)NativeMethods.GetCurrentThreadId();
                NativeMethods.SetTimer(control, new IntPtr(1), TimerIntervalMs, IntPtr.Zero);
                _ready.Set();
                NativeMethods.MSG msg;
                while (NativeMethods.GetMessageW(out msg, IntPtr.Zero, 0, 0) > 0)
                {
                    NativeMethods.TranslateMessage(ref msg);
                    NativeMethods.DispatchMessageW(ref msg);
                }
            }
            catch (Exception error)
            {
                _startError = error;
                _ready.Set();
            }
            finally
            {
                CleanupOnThread();
            }
        }

        private IntPtr WndProc(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam)
        {
            if (msg == NativeMethods.WM_NCHITTEST) return new IntPtr(NativeMethods.HTTRANSPARENT);
            try
            {
                if (msg == NativeMethods.WM_APP)
                {
                    if (hWnd == _control) DrainCommands();
                    return IntPtr.Zero;
                }
                if (msg == NativeMethods.WM_TIMER)
                {
                    if (hWnd == _control) ExpireDue();
                    return IntPtr.Zero;
                }
                if (msg == NativeMethods.WM_DISPLAYCHANGE)
                {
                    ClearAllOnThread();
                    return IntPtr.Zero;
                }
                if (msg == NativeMethods.WM_DESTROY)
                {
                    if (hWnd == _control) NativeMethods.PostQuitMessage(0);
                    return IntPtr.Zero;
                }
            }
            catch (Exception)
            {
                // A failing window procedure must not take the helper down.
            }
            return NativeMethods.DefWindowProcW(hWnd, msg, wParam, lParam);
        }

        private void RegisterClass()
        {
            var wc = new NativeMethods.WNDCLASSEX();
            wc.cbSize = (uint)Marshal.SizeOf(typeof(NativeMethods.WNDCLASSEX));
            wc.lpfnWndProc = Marshal.GetFunctionPointerForDelegate(_wndProc);
            wc.hInstance = _hInstance;
            wc.lpszClassName = WindowClassName;
            ushort atom = NativeMethods.RegisterClassExW(ref wc);
            if (atom == 0)
                throw new InvalidOperationException(
                    "RegisterClassEx failed (error " + Marshal.GetLastWin32Error().ToString(CultureInfo.InvariantCulture) + ")");
            _classRegistered = true;
        }

        private void DrainCommands()
        {
            while (true)
            {
                OverlayCommand command;
                lock (_queueLock)
                {
                    if (_queue.Count == 0) return;
                    command = _queue.Dequeue();
                }
                try
                {
                    command.Action();
                }
                catch (Exception error)
                {
                    command.Error = error;
                }
                finally
                {
                    command.Done.Set();
                }
            }
        }

        private void ExpireDue()
        {
            long now = NowMs();
            List<string> expired = null;
            foreach (KeyValuePair<string, OverlayElement> pair in _elements)
            {
                if (pair.Value.ExpiresAt > now) continue;
                if (expired == null) expired = new List<string>();
                expired.Add(pair.Key);
            }
            if (expired == null) return;
            foreach (string id in expired) RemoveElement(id);
        }

        private void ApplyShow(List<OverlayElement> elements)
        {
            var fresh = new HashSet<string>(StringComparer.Ordinal);
            foreach (OverlayElement element in elements)
            {
                if (!_elements.ContainsKey(element.Id)) fresh.Add(element.Id);
            }
            if (_elements.Count + fresh.Count > OverlayProtocol.MaxElements)
                throw new InvalidOperationException(
                    "Too many active overlay elements (max " + OverlayProtocol.MaxElements.ToString(CultureInfo.InvariantCulture) + ")");
            NativeMethods.RECT desktop = VirtualDesktop(DisplayService.EnumerateMonitors());
            foreach (OverlayElement element in elements)
            {
                Bitmap bitmap;
                int screenX;
                int screenY;
                RenderElement(element, desktop, out bitmap, out screenX, out screenY);
                int width = bitmap.Width;
                int height = bitmap.Height;
                IntPtr hwnd = IntPtr.Zero;
                bool created = false;
                try
                {
                    if (!_windows.TryGetValue(element.Id, out hwnd))
                    {
                        hwnd = CreateOverlayWindow();
                        _windows[element.Id] = hwnd;
                        created = true;
                    }
                    if (!UpdateLayered(hwnd, bitmap, screenX, screenY))
                        throw new InvalidOperationException(
                            "UpdateLayeredWindow failed (error " + Marshal.GetLastWin32Error().ToString(CultureInfo.InvariantCulture) + ")");
                }
                catch (Exception)
                {
                    if (created)
                    {
                        NativeMethods.DestroyWindow(hwnd);
                        _windows.Remove(element.Id);
                    }
                    throw;
                }
                finally
                {
                    bitmap.Dispose();
                }
                NativeMethods.SetWindowPos(hwnd, NativeMethods.HWND_TOPMOST, screenX, screenY, width, height,
                    NativeMethods.SWP_NOACTIVATE | NativeMethods.SWP_SHOWWINDOW);
                _elements[element.Id] = element;
            }
        }

        private IntPtr CreateOverlayWindow()
        {
            long exStyle = NativeMethods.WS_EX_LAYERED | NativeMethods.WS_EX_TRANSPARENT | NativeMethods.WS_EX_NOACTIVATE |
                           NativeMethods.WS_EX_TOOLWINDOW | NativeMethods.WS_EX_TOPMOST;
            IntPtr hwnd = NativeMethods.CreateWindowExW((uint)exStyle, WindowClassName, "", NativeMethods.WS_POPUP,
                0, 0, 1, 1, IntPtr.Zero, IntPtr.Zero, _hInstance, IntPtr.Zero);
            if (hwnd == IntPtr.Zero)
                throw new InvalidOperationException(
                    "Could not create an overlay window (error " + Marshal.GetLastWin32Error().ToString(CultureInfo.InvariantCulture) + ")");
            // Overlay pixels must never leak into screenshots or the screen stream.
            NativeMethods.SetWindowDisplayAffinity(hwnd, NativeMethods.WDA_EXCLUDEFROMCAPTURE);
            return hwnd;
        }

        private bool RemoveElement(string id)
        {
            IntPtr hwnd;
            if (_windows.TryGetValue(id, out hwnd))
            {
                NativeMethods.DestroyWindow(hwnd);
                _windows.Remove(id);
            }
            return _elements.Remove(id);
        }

        private int ClearAllOnThread()
        {
            int count = _elements.Count;
            foreach (IntPtr hwnd in _windows.Values) NativeMethods.DestroyWindow(hwnd);
            _windows.Clear();
            _elements.Clear();
            return count;
        }

        private void CleanupOnThread()
        {
            try
            {
                ClearAllOnThread();
                IntPtr control = _control;
                if (control != IntPtr.Zero)
                {
                    NativeMethods.KillTimer(control, new IntPtr(1));
                    NativeMethods.DestroyWindow(control);
                    _control = IntPtr.Zero;
                }
                if (_classRegistered)
                {
                    NativeMethods.UnregisterClassW(WindowClassName, _hInstance);
                    _classRegistered = false;
                }
            }
            catch (Exception)
            {
                // Shutdown cleanup is best effort.
            }
        }

        private static bool UpdateLayered(IntPtr hwnd, Bitmap bitmap, int x, int y)
        {
            IntPtr screenDc = NativeMethods.GetDC(IntPtr.Zero);
            if (screenDc == IntPtr.Zero) return false;
            IntPtr memDc = NativeMethods.CreateCompatibleDC(screenDc);
            IntPtr hBitmap = IntPtr.Zero;
            IntPtr oldObject = IntPtr.Zero;
            try
            {
                hBitmap = bitmap.GetHbitmap(Color.FromArgb(0));
                if (hBitmap == IntPtr.Zero) return false;
                oldObject = NativeMethods.SelectObject(memDc, hBitmap);
                var size = new NativeMethods.SIZE { cx = bitmap.Width, cy = bitmap.Height };
                var src = new NativeMethods.POINT { X = 0, Y = 0 };
                var dst = new NativeMethods.POINT { X = x, Y = y };
                var blend = new NativeMethods.BLENDFUNCTION
                {
                    BlendOp = 0,
                    BlendFlags = 0,
                    SourceConstantAlpha = 255,
                    AlphaFormat = 1
                };
                return NativeMethods.UpdateLayeredWindow(hwnd, IntPtr.Zero, ref dst, ref size, memDc, ref src, 0, ref blend, NativeMethods.ULW_ALPHA);
            }
            finally
            {
                if (oldObject != IntPtr.Zero) NativeMethods.SelectObject(memDc, oldObject);
                if (hBitmap != IntPtr.Zero) NativeMethods.DeleteObject(hBitmap);
                if (memDc != IntPtr.Zero) NativeMethods.DeleteDC(memDc);
                NativeMethods.ReleaseDC(IntPtr.Zero, screenDc);
            }
        }

        private static void RenderElement(OverlayElement element, NativeMethods.RECT desktop, out Bitmap bitmap, out int screenX, out int screenY)
        {
            Color color = Color.FromArgb((element.ColorRgb >> 16) & 0xFF, (element.ColorRgb >> 8) & 0xFF, element.ColorRgb & 0xFF);
            if (element.Kind == "text")
            {
                RenderText(element, color, desktop, out bitmap, out screenX, out screenY);
                return;
            }
            int strokeWidth = element.StrokeWidth < 1 ? OverlayProtocol.DefaultStrokeWidth : element.StrokeWidth;
            int pad = strokeWidth + ShapePadding;
            if (element.Kind == "rect" || element.Kind == "ellipse")
            {
                int x1 = Math.Min(element.X1, element.X2);
                int y1 = Math.Min(element.Y1, element.Y2);
                int w = Math.Max(1, Math.Max(element.X1, element.X2) - x1);
                int h = Math.Max(1, Math.Max(element.Y1, element.Y2) - y1);
                int bitmapWidth = w + pad * 2 + 1;
                int bitmapHeight = h + pad * 2 + 1;
                if ((long)bitmapWidth * bitmapHeight > OverlayProtocol.MaxElementPixels)
                    throw new InvalidOperationException("Overlay element is too large to render");
                bitmap = new Bitmap(bitmapWidth, bitmapHeight, PixelFormat.Format32bppPArgb);
                using (Graphics g = Graphics.FromImage(bitmap))
                {
                    g.SmoothingMode = SmoothingMode.AntiAlias;
                    g.Clear(Color.Transparent);
                    if (element.Fill)
                    {
                        using (var brush = new SolidBrush(Color.FromArgb(48, color)))
                        {
                            if (element.Kind == "rect") g.FillRectangle(brush, pad, pad, w, h);
                            else g.FillEllipse(brush, pad, pad, w, h);
                        }
                    }
                    using (var pen = new Pen(color, strokeWidth))
                    {
                        pen.LineJoin = LineJoin.Round;
                        if (element.Kind == "rect") g.DrawRectangle(pen, pad, pad, w, h);
                        else g.DrawEllipse(pen, pad, pad, w, h);
                    }
                }
                screenX = x1 - pad;
                screenY = y1 - pad;
                return;
            }
            // line / arrow
            int headLength = element.Kind == "arrow" ? Math.Max(10, strokeWidth * 4) : 0;
            int inflate = pad + headLength;
            int minX = Math.Min(element.X1, element.X2) - inflate;
            int minY = Math.Min(element.Y1, element.Y2) - inflate;
            int maxX = Math.Max(element.X1, element.X2) + inflate;
            int maxY = Math.Max(element.Y1, element.Y2) + inflate;
            int lineWidth = maxX - minX + 1;
            int lineHeight = maxY - minY + 1;
            if ((long)lineWidth * lineHeight > OverlayProtocol.MaxElementPixels)
                throw new InvalidOperationException("Overlay element is too large to render");
            bitmap = new Bitmap(lineWidth, lineHeight, PixelFormat.Format32bppPArgb);
            using (Graphics g = Graphics.FromImage(bitmap))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.Clear(Color.Transparent);
                using (var pen = new Pen(color, strokeWidth))
                {
                    pen.StartCap = LineCap.Round;
                    pen.EndCap = LineCap.Round;
                    float sx = element.X1 - minX;
                    float sy = element.Y1 - minY;
                    float ex = element.X2 - minX;
                    float ey = element.Y2 - minY;
                    g.DrawLine(pen, sx, sy, ex, ey);
                    if (element.Kind == "arrow")
                    {
                        double angle = Math.Atan2(element.Y2 - element.Y1, element.X2 - element.X1);
                        double spread = 0.45;
                        var p1 = new PointF(
                            (float)(ex - headLength * Math.Cos(angle - spread)),
                            (float)(ey - headLength * Math.Sin(angle - spread)));
                        var p2 = new PointF(
                            (float)(ex - headLength * Math.Cos(angle + spread)),
                            (float)(ey - headLength * Math.Sin(angle + spread)));
                        g.DrawLine(pen, ex, ey, p1.X, p1.Y);
                        g.DrawLine(pen, ex, ey, p2.X, p2.Y);
                    }
                }
            }
            screenX = minX;
            screenY = minY;
        }

        private static void RenderText(OverlayElement element, Color color, NativeMethods.RECT desktop, out Bitmap bitmap, out int screenX, out int screenY)
        {
            int fontSize = element.FontSize < OverlayProtocol.MinFontSize ? OverlayProtocol.DefaultFontSize : element.FontSize;
            using (var font = new Font("Segoe UI", fontSize, FontStyle.Bold, GraphicsUnit.Pixel))
            using (StringFormat format = StringFormat.GenericTypographic)
            using (var measureBitmap = new Bitmap(1, 1))
            using (Graphics measureGraphics = Graphics.FromImage(measureBitmap))
            {
                SizeF measured = measureGraphics.MeasureString(element.Text, font, 10000, format);
                int width = Math.Max(1, (int)Math.Ceiling(measured.Width)) + TextPadX * 2;
                int height = Math.Max(1, (int)Math.Ceiling(measured.Height)) + TextPadY * 2;
                if ((long)width * height > OverlayProtocol.MaxElementPixels)
                    throw new InvalidOperationException("Overlay text is too large to render");
                bitmap = new Bitmap(width, height, PixelFormat.Format32bppPArgb);
                using (Graphics g = Graphics.FromImage(bitmap))
                {
                    g.SmoothingMode = SmoothingMode.AntiAlias;
                    g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
                    g.Clear(Color.Transparent);
                    using (GraphicsPath path = RoundedRect(new Rectangle(0, 0, width - 1, height - 1), TextCornerRadius))
                    using (var background = new SolidBrush(Color.FromArgb(200, 20, 20, 24)))
                    {
                        g.FillPath(background, path);
                    }
                    using (var brush = new SolidBrush(color))
                    {
                        g.DrawString(element.Text, font, brush, TextPadX, TextPadY, format);
                    }
                }
                int x = OverlayProtocol.Clamp(element.X1, desktop.Left, Math.Max(desktop.Left, desktop.Right - width));
                int y = OverlayProtocol.Clamp(element.Y1, desktop.Top, Math.Max(desktop.Top, desktop.Bottom - height));
                screenX = x;
                screenY = y;
            }
        }

        private static GraphicsPath RoundedRect(Rectangle bounds, int radius)
        {
            int diameter = radius * 2;
            var path = new GraphicsPath();
            if (diameter <= 0 || bounds.Width < diameter || bounds.Height < diameter)
            {
                path.AddRectangle(bounds);
                return path;
            }
            path.AddArc(bounds.Left, bounds.Top, diameter, diameter, 180, 90);
            path.AddArc(bounds.Right - diameter, bounds.Top, diameter, diameter, 270, 90);
            path.AddArc(bounds.Right - diameter, bounds.Bottom - diameter, diameter, diameter, 0, 90);
            path.AddArc(bounds.Left, bounds.Bottom - diameter, diameter, diameter, 90, 90);
            path.CloseFigure();
            return path;
        }
    }
}
