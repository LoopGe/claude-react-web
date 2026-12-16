using System;
using System.Collections.Generic;
using System.Globalization;
using System.Text;

namespace Crw.Cua
{
    internal static class WindowIds
    {
        public static string Format(long id)
        {
            return "w" + id.ToString(CultureInfo.InvariantCulture);
        }

        public static long Parse(string text)
        {
            long id;
            if (string.IsNullOrEmpty(text) || text.Length < 2 || text[0] != 'w' ||
                !long.TryParse(text.Substring(1), NumberStyles.None, CultureInfo.InvariantCulture, out id) || id <= 0)
                throw new NativeFailure("INVALID_ARGUMENT", "windowId must look like w<number>");
            return id;
        }
    }

    internal sealed class WindowEntry
    {
        public long Id;
        public string Key;
        public IntPtr Hwnd;
        public uint Pid;
        public long? StartTicks;
        public string ClassName;
    }

    internal sealed class ResolvedWindow
    {
        public WindowEntry Entry;
        public ProcessInfo Process;
        public IntPtr Hwnd { get { return Entry.Hwnd; } }
        public uint Pid { get { return Entry.Pid; } }
        public string ClassName { get { return Entry.ClassName; } }
    }

    internal sealed class WindowRegistry
    {
        private readonly Dictionary<long, WindowEntry> _byId = new Dictionary<long, WindowEntry>();
        private readonly Dictionary<string, long> _byKey = new Dictionary<string, long>(StringComparer.Ordinal);
        private long _nextId;

        public long Intern(IntPtr hwnd, uint pid, long? startTicks, string className)
        {
            string key = hwnd.ToInt64().ToString(CultureInfo.InvariantCulture) + ":" +
                         pid.ToString(CultureInfo.InvariantCulture) + ":" +
                         (startTicks.HasValue ? startTicks.Value.ToString(CultureInfo.InvariantCulture) : "?");
            long id;
            if (_byKey.TryGetValue(key, out id)) return id;
            id = ++_nextId;
            _byKey[key] = id;
            _byId[id] = new WindowEntry
            {
                Id = id,
                Key = key,
                Hwnd = hwnd,
                Pid = pid,
                StartTicks = startTicks,
                ClassName = className
            };
            return id;
        }

        public ResolvedWindow Resolve(string windowId)
        {
            long id = WindowIds.Parse(windowId);
            WindowEntry entry;
            if (!_byId.TryGetValue(id, out entry))
                throw new NativeFailure("WINDOW_NOT_FOUND", "The window is not known to this helper; list windows again");
            if (!NativeMethods.IsWindow(entry.Hwnd))
            {
                Remove(entry);
                throw new NativeFailure("WINDOW_NOT_FOUND", "The window is no longer open; list windows again");
            }
            uint pid;
            NativeMethods.GetWindowThreadProcessId(entry.Hwnd, out pid);
            if (pid != entry.Pid)
            {
                Remove(entry);
                throw new NativeFailure("WINDOW_NOT_FOUND", "The window handle now belongs to another process; list windows again");
            }
            ProcessInfo process = ProcessQuery.Query(entry.Pid);
            if (entry.StartTicks.HasValue && process.StartTicks.HasValue && process.StartTicks.Value != entry.StartTicks.Value)
            {
                Remove(entry);
                throw new NativeFailure("WINDOW_NOT_FOUND", "The window handle was reused by another process; list windows again");
            }
            return new ResolvedWindow { Entry = entry, Process = process };
        }

        public void PruneDead()
        {
            var dead = new List<WindowEntry>();
            foreach (var entry in _byId.Values)
            {
                uint pid;
                NativeMethods.GetWindowThreadProcessId(entry.Hwnd, out pid);
                if (!NativeMethods.IsWindow(entry.Hwnd) || pid != entry.Pid) dead.Add(entry);
            }
            foreach (var entry in dead) Remove(entry);
        }

        private void Remove(WindowEntry entry)
        {
            _byId.Remove(entry.Id);
            long mapped;
            if (_byKey.TryGetValue(entry.Key, out mapped) && mapped == entry.Id) _byKey.Remove(entry.Key);
        }
    }

    internal static class WindowService
    {
        private const int MaxListedWindows = 300;
        private const int MaxTitleChars = 512;

        public static Dictionary<string, object> ListWindows(WindowRegistry registry, RequestContext context)
        {
            var handles = new List<IntPtr>();
            NativeMethods.EnumWindowsProc callback = delegate(IntPtr hwnd, IntPtr lParam)
            {
                handles.Add(hwnd);
                return true;
            };
            if (!NativeMethods.EnumWindows(callback, IntPtr.Zero))
                throw new NativeFailure("WINDOW_ENUM_FAILED", "Windows did not enumerate top-level windows");
            context.Check();
            registry.PruneDead();

            IntPtr foreground = NativeMethods.GetForegroundWindow();
            var windows = new List<object>();
            bool truncated = false;
            foreach (var hwnd in handles)
            {
                context.Check();
                if (!NativeMethods.IsWindowVisible(hwnd)) continue;
                long exStyle = NativeMethods.GetWindowLongPtr(hwnd, NativeMethods.GWL_EXSTYLE).ToInt64();
                if ((exStyle & NativeMethods.WS_EX_TOOLWINDOW) != 0) continue;
                string title = ReadTitle(hwnd);
                if (title.Length == 0) continue;
                string className = ReadClassName(hwnd);
                if (IsShellClass(className)) continue;
                if (IsCloaked(hwnd)) continue;
                uint pid;
                NativeMethods.GetWindowThreadProcessId(hwnd, out pid);
                if (pid == 0) continue;
                NativeMethods.RECT rect;
                if (!TryGetBounds(hwnd, out rect)) continue;
                int width = rect.Right - rect.Left;
                int height = rect.Bottom - rect.Top;
                if (width <= 0 || height <= 0) continue;
                if (windows.Count >= MaxListedWindows) { truncated = true; break; }
                ProcessInfo process = ProcessQuery.Query(pid);
                long id = registry.Intern(hwnd, pid, process.StartTicks, className);
                windows.Add(Json.Map(
                    "windowId", WindowIds.Format(id),
                    "title", title,
                    "className", className,
                    "pid", (long)pid,
                    "processName", process.ProcessName,
                    "executablePath", process.ExecutablePath,
                    "bounds", Json.Map("x", rect.Left, "y", rect.Top, "width", width, "height", height),
                    "minimized", NativeMethods.IsIconic(hwnd),
                    "maximized", NativeMethods.IsZoomed(hwnd),
                    "foreground", IsForegroundWindow(hwnd, foreground),
                    "elevated", process.Elevated.HasValue ? (object)process.Elevated.Value : null,
                    "integrity", Integrity.Label(process.IntegrityRid)
                ));
            }
            return Json.Map("windows", windows, "truncated", truncated);
        }

        public static NativeMethods.RECT Bounds(IntPtr hwnd)
        {
            NativeMethods.RECT rect;
            if (!TryGetBounds(hwnd, out rect))
                throw new NativeFailure("WINDOW_CHANGED", "The window bounds are unavailable; list windows again");
            if (rect.Right - rect.Left <= 0 || rect.Bottom - rect.Top <= 0)
                throw new NativeFailure("WINDOW_MINIMIZED", "The window has no usable bounds (it may be minimized)");
            return rect;
        }

        public static bool TryGetBounds(IntPtr hwnd, out NativeMethods.RECT rect)
        {
            int hr = NativeMethods.DwmGetWindowAttribute(hwnd, NativeMethods.DWMWA_EXTENDED_FRAME_BOUNDS, out rect,
                System.Runtime.InteropServices.Marshal.SizeOf(typeof(NativeMethods.RECT)));
            if (hr == 0) return true;
            return NativeMethods.GetWindowRect(hwnd, out rect);
        }

        public static string Title(IntPtr hwnd)
        {
            return ReadTitle(hwnd);
        }

        private static string ReadTitle(IntPtr hwnd)
        {
            int length = NativeMethods.GetWindowTextLengthW(hwnd);
            if (length <= 0) return string.Empty;
            int capacity = Math.Min(length + 1, MaxTitleChars + 1);
            var buffer = new StringBuilder(capacity);
            int copied = NativeMethods.GetWindowTextW(hwnd, buffer, capacity);
            return copied <= 0 ? string.Empty : buffer.ToString();
        }

        private static string ReadClassName(IntPtr hwnd)
        {
            var buffer = new StringBuilder(256);
            int length = NativeMethods.GetClassNameW(hwnd, buffer, buffer.Capacity);
            return length <= 0 ? string.Empty : buffer.ToString();
        }

        private static bool IsCloaked(IntPtr hwnd)
        {
            int cloaked;
            int hr = NativeMethods.DwmGetWindowAttribute(hwnd, NativeMethods.DWMWA_CLOAKED, out cloaked, 4);
            return hr == 0 && cloaked != 0;
        }

        private static bool IsShellClass(string className)
        {
            return className == "Progman" ||
                   className == "WorkerW" ||
                   className == "Shell_TrayWnd" ||
                   className == "Shell_SecondaryTrayWnd";
        }

        private static bool IsForegroundWindow(IntPtr hwnd, IntPtr foreground)
        {
            if (foreground == IntPtr.Zero) return false;
            if (foreground == hwnd) return true;
            IntPtr owner = NativeMethods.GetWindow(foreground, NativeMethods.GW_OWNER);
            return owner != IntPtr.Zero && owner == hwnd;
        }
    }
}