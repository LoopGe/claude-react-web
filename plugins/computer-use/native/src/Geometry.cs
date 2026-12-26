using System;

namespace Crw.Cua
{
    internal enum GeometryContext
    {
        Observed,
        Captured,
        Observation,
        Screenshot
    }

    internal sealed class WindowGeometry
    {
        public const string ChangeDisplay = "DISPLAY_CHANGED";
        public const string ChangeWindow = "WINDOW_CHANGED";

        public NativeMethods.RECT Bounds;
        public int Width;
        public int Height;
        public uint Dpi;
        public MonitorInfo Monitor;

        public string MonitorId { get { return Monitor != null ? Monitor.Id : null; } }
        public NativeMethods.RECT MonitorBounds { get { return Monitor != null ? Monitor.Bounds : default(NativeMethods.RECT); } }
        public uint MonitorDpi { get { return Monitor != null ? Monitor.Dpi : Dpi; } }

        public static WindowGeometry Capture(IntPtr hwnd)
        {
            NativeMethods.RECT rect = WindowService.Bounds(hwnd);
            var geometry = new WindowGeometry();
            geometry.Bounds = rect;
            geometry.Width = rect.Right - rect.Left;
            geometry.Height = rect.Bottom - rect.Top;
            geometry.Monitor = DisplayService.MonitorForWindow(hwnd);
            geometry.Dpi = geometry.Monitor != null ? geometry.Monitor.Dpi : DisplayService.DpiForWindow(hwnd);
            return geometry;
        }

        public bool SameGeometry(WindowGeometry other)
        {
            return other != null &&
                   Bounds.Left == other.Bounds.Left && Bounds.Top == other.Bounds.Top &&
                   Width == other.Width && Height == other.Height && Dpi == other.Dpi;
        }

        public bool SameSize(WindowGeometry other)
        {
            return other != null && Width == other.Width && Height == other.Height;
        }

        // Classifies a geometry delta between two captures of the same window.
        // A DPI or monitor change is reported as DISPLAY_CHANGED even when the
        // bounds also changed; position/size-only changes are WINDOW_CHANGED.
        public static string ClassifyChange(WindowGeometry before, WindowGeometry after)
        {
            if (before == null || after == null) return null;
            if (before.Dpi != after.Dpi || !SameMonitor(before.Monitor, after.Monitor))
                return ChangeDisplay;
            if (before.Bounds.Left != after.Bounds.Left || before.Bounds.Top != after.Bounds.Top ||
                before.Width != after.Width || before.Height != after.Height)
                return ChangeWindow;
            return null;
        }

        private static bool SameMonitor(MonitorInfo a, MonitorInfo b)
        {
            if (a == null || b == null) return a == null && b == null;
            return a.Id == b.Id && a.Dpi == b.Dpi &&
                   a.Bounds.Left == b.Bounds.Left && a.Bounds.Top == b.Bounds.Top &&
                   a.Bounds.Right == b.Bounds.Right && a.Bounds.Bottom == b.Bounds.Bottom;
        }

        public static void RequireUnchanged(WindowGeometry before, WindowGeometry after, GeometryContext context)
        {
            string change = ClassifyChange(before, after);
            if (change == null) return;
            string message;
            if (change == ChangeDisplay)
            {
                switch (context)
                {
                    case GeometryContext.Observed:
                        message = "The window's display or DPI changed while it was observed; observe again";
                        break;
                    case GeometryContext.Captured:
                        message = "The window's display or DPI changed while it was captured; capture again";
                        break;
                    case GeometryContext.Screenshot:
                        message = "The window's display or DPI changed since the screenshot; take a new screenshot";
                        break;
                    default:
                        message = "The window's display or DPI changed since the observation; observe again";
                        break;
                }
            }
            else
            {
                switch (context)
                {
                    case GeometryContext.Observed:
                        message = "The window moved or resized while it was observed; observe again";
                        break;
                    case GeometryContext.Captured:
                        message = "The window moved or resized while it was captured; capture again";
                        break;
                    case GeometryContext.Screenshot:
                        message = "The window moved or resized since the screenshot; take a new screenshot";
                        break;
                    default:
                        message = "The window moved or resized since the observation; observe again";
                        break;
                }
            }
            throw new NativeFailure(change, message);
        }

        public static uint DpiForWindow(IntPtr hwnd)
        {
            return DisplayService.DpiForWindow(hwnd);
        }
    }
}
