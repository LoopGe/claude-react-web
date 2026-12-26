using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

namespace Crw.Cua
{
    // Physical display metadata for one monitor. Bounds are the monitor rect in
    // physical virtual-screen pixels (MONITORINFO.rcMonitor); Dpi is the
    // effective DPI of the monitor; Scale is dpi / 96 rounded to 3 decimals.
    internal sealed class MonitorInfo
    {
        public string Id;
        public string DeviceName;
        public NativeMethods.RECT Bounds;
        public uint Dpi;
        public double Scale;
        public bool Primary;

        public int Width { get { return Bounds.Right - Bounds.Left; } }
        public int Height { get { return Bounds.Bottom - Bounds.Top; } }

        public Dictionary<string, object> ToJson()
        {
            return Json.Map(
                "id", Id,
                "deviceName", DeviceName,
                "bounds", Json.Map("x", Bounds.Left, "y", Bounds.Top, "width", Width, "height", Height),
                "dpi", Dpi,
                "scale", Scale,
                "primary", Primary);
        }
    }

    // Monitor enumeration, per-window DPI awareness and virtual-desktop lookup.
    // Every entry point degrades to a sane default instead of throwing: the
    // helper must keep working on single-monitor, headless and RDP desktops.
    internal static class DisplayService
    {
        public const int DpiAwarenessUnknown = -1;
        public const int DpiAwarenessUnaware = 0;
        public const int DpiAwarenessSystemAware = 1;
        public const int DpiAwarenessPerMonitor = 2;

        public const uint DefaultDpi = 96;
        private const string FallbackMonitorId = "\\\\.\\DISPLAY1";

        public static uint NormalizeDpi(uint dpi)
        {
            return dpi < DefaultDpi ? DefaultDpi : dpi;
        }

        public static double ScaleForDpi(uint dpi)
        {
            return Math.Round(NormalizeDpi(dpi) / 96.0, 3);
        }

        public static MonitorInfo MonitorForWindow(IntPtr hwnd)
        {
            try
            {
                if (hwnd != IntPtr.Zero)
                {
                    IntPtr handle = NativeMethods.MonitorFromWindow(hwnd, NativeMethods.MONITOR_DEFAULTTONEAREST);
                    if (handle != IntPtr.Zero)
                    {
                        MonitorInfo monitor = FromHandle(handle, hwnd);
                        if (monitor != null) return monitor;
                    }
                }
            }
            catch (EntryPointNotFoundException) { }
            catch (DllNotFoundException) { }
            catch (Exception) { }
            return FallbackMonitor(hwnd);
        }

        public static List<MonitorInfo> EnumerateMonitors()
        {
            var monitors = new List<MonitorInfo>();
            try
            {
                NativeMethods.MonitorEnumProc callback = delegate(IntPtr hMonitor, IntPtr hdc, IntPtr lprcMonitor, IntPtr lParam)
                {
                    MonitorInfo monitor = FromHandle(hMonitor, IntPtr.Zero);
                    if (monitor != null) monitors.Add(monitor);
                    return true;
                };
                NativeMethods.EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, callback, IntPtr.Zero);
            }
            catch (EntryPointNotFoundException) { }
            catch (DllNotFoundException) { }
            catch (Exception) { }
            if (monitors.Count == 0) monitors.Add(FallbackMonitor(IntPtr.Zero));
            return monitors;
        }

        private static MonitorInfo FromHandle(IntPtr handle, IntPtr hwndForDpi)
        {
            try
            {
                var info = new NativeMethods.MONITORINFOEX();
                info.cbSize = Marshal.SizeOf(typeof(NativeMethods.MONITORINFOEX));
                if (!NativeMethods.GetMonitorInfoW(handle, ref info)) return null;
                string device = info.szDevice;
                if (string.IsNullOrEmpty(device)) device = FallbackMonitorId;
                uint dpi = DpiForMonitorHandle(handle, hwndForDpi);
                return new MonitorInfo
                {
                    Id = device,
                    DeviceName = device,
                    Bounds = info.rcMonitor,
                    Dpi = dpi,
                    Scale = ScaleForDpi(dpi),
                    Primary = (info.dwFlags & NativeMethods.MONITORINFOF_PRIMARY) != 0
                };
            }
            catch (EntryPointNotFoundException) { return null; }
            catch (DllNotFoundException) { return null; }
            catch (Exception) { return null; }
        }

        // Effective monitor DPI: GetDpiForMonitor (MDT_EFFECTIVE_DPI), falling
        // back to GetDpiForWindow for windows and the system DPI otherwise.
        public static uint DpiForMonitorHandle(IntPtr handle, IntPtr hwndForDpi)
        {
            uint dpiX, dpiY;
            try
            {
                if (handle != IntPtr.Zero)
                {
                    int hr = NativeMethods.GetDpiForMonitor(handle, NativeMethods.MDT_EFFECTIVE_DPI, out dpiX, out dpiY);
                    if (hr == 0 && dpiX >= DefaultDpi) return dpiX;
                }
            }
            catch (EntryPointNotFoundException) { }
            catch (DllNotFoundException) { }
            catch (Exception) { }
            if (hwndForDpi != IntPtr.Zero) return DpiForWindow(hwndForDpi);
            return SystemDpi();
        }

        public static uint DpiForWindow(IntPtr hwnd)
        {
            if (hwnd != IntPtr.Zero)
            {
                try
                {
                    uint dpi = NativeMethods.GetDpiForWindow(hwnd);
                    if (dpi >= DefaultDpi) return dpi;
                }
                catch (EntryPointNotFoundException) { }
                catch (DllNotFoundException) { }
                catch (Exception) { }
            }
            return SystemDpi();
        }

        public static uint SystemDpi()
        {
            try
            {
                int dpi = NativeMethods.GetDpiForSystem();
                if (dpi >= DefaultDpi) return (uint)dpi;
            }
            catch (EntryPointNotFoundException) { }
            catch (DllNotFoundException) { }
            catch (Exception) { }
            try
            {
                IntPtr primary = NativeMethods.MonitorFromPoint(0, 0, NativeMethods.MONITOR_DEFAULTTOPRIMARY);
                if (primary != IntPtr.Zero)
                {
                    uint dpiX, dpiY;
                    if (NativeMethods.GetDpiForMonitor(primary, NativeMethods.MDT_EFFECTIVE_DPI, out dpiX, out dpiY) == 0 &&
                        dpiX >= DefaultDpi)
                        return dpiX;
                }
            }
            catch (EntryPointNotFoundException) { }
            catch (DllNotFoundException) { }
            catch (Exception) { }
            return DefaultDpi;
        }

        public static MonitorInfo FallbackMonitor(IntPtr hwnd)
        {
            uint dpi = DpiForWindow(hwnd);
            int width = NativeMethods.GetSystemMetrics(NativeMethods.SM_CXSCREEN);
            int height = NativeMethods.GetSystemMetrics(NativeMethods.SM_CYSCREEN);
            if (width <= 0) width = 1;
            if (height <= 0) height = 1;
            return new MonitorInfo
            {
                Id = FallbackMonitorId,
                DeviceName = FallbackMonitorId,
                Bounds = new NativeMethods.RECT { Left = 0, Top = 0, Right = width, Bottom = height },
                Dpi = dpi,
                Scale = ScaleForDpi(dpi),
                Primary = true
            };
        }

        // DPI awareness of a target window: 0 unaware, 1 system aware,
        // 2 per-monitor aware, -1 unknown (API unavailable or failed).
        public static int WindowDpiAwareness(IntPtr hwnd)
        {
            if (hwnd == IntPtr.Zero) return DpiAwarenessUnknown;
            try
            {
                IntPtr context = NativeMethods.GetWindowDpiAwarenessContext(hwnd);
                if (context == IntPtr.Zero) return DpiAwarenessUnknown;
                int awareness = NativeMethods.GetAwarenessFromDpiAwarenessContext(context);
                if (awareness < DpiAwarenessUnaware || awareness > DpiAwarenessPerMonitor)
                    return DpiAwarenessUnknown;
                return awareness;
            }
            catch (EntryPointNotFoundException) { return DpiAwarenessUnknown; }
            catch (DllNotFoundException) { return DpiAwarenessUnknown; }
            catch (Exception) { return DpiAwarenessUnknown; }
        }

        // Virtual desktop bounding rect in physical pixels.
        public static NativeMethods.RECT VirtualDesktopRect()
        {
            int left = NativeMethods.GetSystemMetrics(NativeMethods.SM_XVIRTUALSCREEN);
            int top = NativeMethods.GetSystemMetrics(NativeMethods.SM_YVIRTUALSCREEN);
            int width = NativeMethods.GetSystemMetrics(NativeMethods.SM_CXVIRTUALSCREEN);
            int height = NativeMethods.GetSystemMetrics(NativeMethods.SM_CYVIRTUALSCREEN);
            if (width <= 0 || height <= 0)
            {
                left = 0;
                top = 0;
                width = NativeMethods.GetSystemMetrics(NativeMethods.SM_CXSCREEN);
                height = NativeMethods.GetSystemMetrics(NativeMethods.SM_CYSCREEN);
            }
            if (width <= 0) width = 1;
            if (height <= 0) height = 1;
            return new NativeMethods.RECT { Left = left, Top = top, Right = left + width, Bottom = top + height };
        }

        public static bool IsRectInsideDesktop(NativeMethods.RECT bounds, NativeMethods.RECT desktop)
        {
            return desktop.Right > desktop.Left && desktop.Bottom > desktop.Top &&
                   bounds.Left >= desktop.Left && bounds.Top >= desktop.Top &&
                   bounds.Right <= desktop.Right && bounds.Bottom <= desktop.Bottom;
        }

        // Environment summary for hello: monitor count, primary DPI, whether
        // the desktop mixes effective DPIs and the distinct scales ascending.
        public static Dictionary<string, object> EnvironmentSummary()
        {
            List<MonitorInfo> monitors = EnumerateMonitors();
            uint primaryDpi = 0;
            var distinctDpi = new List<uint>();
            var distinctScales = new List<double>();
            foreach (MonitorInfo monitor in monitors)
            {
                if (monitor.Primary && primaryDpi == 0) primaryDpi = monitor.Dpi;
                if (!distinctDpi.Contains(monitor.Dpi)) distinctDpi.Add(monitor.Dpi);
                bool hasScale = false;
                foreach (double scale in distinctScales)
                {
                    if (Math.Abs(scale - monitor.Scale) < 0.0005) { hasScale = true; break; }
                }
                if (!hasScale) distinctScales.Add(monitor.Scale);
            }
            if (primaryDpi == 0) primaryDpi = monitors.Count > 0 ? monitors[0].Dpi : DefaultDpi;
            distinctDpi.Sort();
            distinctScales.Sort();
            var scales = new List<object>();
            foreach (double scale in distinctScales) scales.Add(scale);
            return Json.Map(
                "monitors", monitors.Count,
                "primaryDpi", primaryDpi,
                "mixedDpi", distinctDpi.Count > 1,
                "monitorScales", scales);
        }
    }

    // Converts UI Automation bounding rectangles to physical virtual-screen
    // pixels. Under a PerMonitorV2 helper, UIA reports physical pixels; a DPI
    // unaware (or system-DPI-aware on a different-DPI monitor) target can still
    // report coordinates virtualized to its DPI context. We only scale when the
    // root element's reported size is consistent with the scaled window size
    // and not with the physical window size, so existing physical targets keep
    // their exact coordinates.
    internal static class UiaCoordinates
    {
        public static double LogicalToPhysicalScale(int awareness, uint monitorDpi, uint systemDpi)
        {
            uint monitor = monitorDpi >= DisplayService.DefaultDpi ? monitorDpi : DisplayService.DefaultDpi;
            uint system = systemDpi >= DisplayService.DefaultDpi ? systemDpi : DisplayService.DefaultDpi;
            if (awareness == DisplayService.DpiAwarenessUnaware) return monitor / 96.0;
            if (awareness == DisplayService.DpiAwarenessSystemAware) return monitor / (double)system;
            return 1.0;
        }

        public static double ResolveScale(
            NativeMethods.RECT windowBounds,
            bool hasRootBounds,
            double rootX,
            double rootY,
            double rootWidth,
            double rootHeight,
            int awareness,
            uint monitorDpi,
            uint systemDpi)
        {
            double candidate = LogicalToPhysicalScale(awareness, monitorDpi, systemDpi);
            if (candidate <= 1.001) return 1.0;
            if (!hasRootBounds || rootWidth <= 0 || rootHeight <= 0) return 1.0;
            int windowWidth = windowBounds.Right - windowBounds.Left;
            int windowHeight = windowBounds.Bottom - windowBounds.Top;
            if (windowWidth <= 0 || windowHeight <= 0) return 1.0;
            if (SizeMatches(rootWidth, windowWidth) && SizeMatches(rootHeight, windowHeight)) return 1.0;
            if (SizeMatches(rootWidth * candidate, windowWidth) && SizeMatches(rootHeight * candidate, windowHeight))
                return candidate;
            return 1.0;
        }

        private static bool SizeMatches(double candidate, double actual)
        {
            double tolerance = Math.Max(16.0, actual * 0.12);
            return Math.Abs(candidate - actual) <= tolerance;
        }

        public static void ToPhysical(
            double x,
            double y,
            double width,
            double height,
            double scale,
            out double physicalX,
            out double physicalY,
            out double physicalWidth,
            out double physicalHeight)
        {
            double factor = scale > 0 ? scale : 1.0;
            physicalX = x * factor;
            physicalY = y * factor;
            physicalWidth = width * factor;
            physicalHeight = height * factor;
        }

        public static NativeMethods.POINT CenterPoint(double x, double y, double width, double height, double scale)
        {
            double physicalX, physicalY, physicalWidth, physicalHeight;
            ToPhysical(x, y, width, height, scale, out physicalX, out physicalY, out physicalWidth, out physicalHeight);
            var point = new NativeMethods.POINT();
            point.X = (int)Math.Round(physicalX + physicalWidth / 2.0);
            point.Y = (int)Math.Round(physicalY + physicalHeight / 2.0);
            return point;
        }
    }
}
