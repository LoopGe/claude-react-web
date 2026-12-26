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

    internal sealed class ModalPopup
    {
        public IntPtr Hwnd;
        public IntPtr OwnerHwnd;
        public bool Visible;
        public bool OwnerIsWindow;
        public bool OwnerEnabled;
    }

    // Owner-chain and owned-modal classification. The pure helpers take a
    // delegate for the owner lookup so the self-test can exercise cycle,
    // depth-cap and blocking rules without real windows.
    internal static class ModalWindows
    {
        public const int MaxOwnerDepth = 8;

        public static IntPtr OwnerOf(IntPtr hwnd)
        {
            return NativeMethods.GetWindow(hwnd, NativeMethods.GW_OWNER);
        }

        // Walks GW_OWNER from `start` (excluding start) up to the root owner.
        // Stops at the first missing owner, a repeated handle (cycle) or the
        // depth cap, so malformed owner graphs can never loop forever.
        public static List<IntPtr> OwnerChain(IntPtr start, Func<IntPtr, IntPtr> nextOwner)
        {
            var chain = new List<IntPtr>();
            if (start == IntPtr.Zero || nextOwner == null) return chain;
            var seen = new HashSet<IntPtr>();
            seen.Add(start);
            IntPtr current = start;
            for (int depth = 0; depth < MaxOwnerDepth; depth++)
            {
                IntPtr owner = nextOwner(current);
                if (owner == IntPtr.Zero) break;
                if (!seen.Add(owner)) break;
                chain.Add(owner);
                current = owner;
            }
            return chain;
        }

        // A visible owned popup whose owner window is disabled is modal: the
        // system blocks the owner while the popup is open.
        public static bool IsModalOwnedPopup(IntPtr hwnd, IntPtr ownerHwnd, bool ownerIsWindow, bool visible, bool ownerEnabled)
        {
            if (hwnd == IntPtr.Zero || ownerHwnd == IntPtr.Zero || ownerHwnd == hwnd) return false;
            if (!visible || !ownerIsWindow) return false;
            return !ownerEnabled;
        }

        // Chooses the popup that blocks input to `target`, if any.
        //   - an unowned target is blocked by a modal popup owned by the target
        //     or any window in its owner chain;
        //   - an owned target (dialog/popup) is never blocked by its own
        //     owner's modal state, only by a modal popup it owns directly.
        public static ModalPopup FindBlockingModal(IntPtr target, bool targetHasOwner, IList<IntPtr> ownerChain, IList<ModalPopup> candidates)
        {
            if (candidates == null) return null;
            for (int i = 0; i < candidates.Count; i++)
            {
                ModalPopup popup = candidates[i];
                if (popup == null) continue;
                if (popup.Hwnd == IntPtr.Zero || popup.Hwnd == target) continue;
                if (!IsModalOwnedPopup(popup.Hwnd, popup.OwnerHwnd, popup.OwnerIsWindow, popup.Visible, popup.OwnerEnabled)) continue;
                bool ownedByTarget = popup.OwnerHwnd == target;
                if (!ownedByTarget && !targetHasOwner && ownerChain != null)
                {
                    for (int c = 0; c < ownerChain.Count; c++)
                    {
                        if (ownerChain[c] == popup.OwnerHwnd) { ownedByTarget = true; break; }
                    }
                }
                if (!ownedByTarget) continue;
                return popup;
            }
            return null;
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
        public WindowRegistry Registry;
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
            return new ResolvedWindow { Entry = entry, Process = process, Registry = this };
        }

        // Returns the id of a live, interned window for this HWND, or null when
        // the HWND is unknown, dead, or now belongs to another process.
        public long? FindByHwnd(IntPtr hwnd)
        {
            if (hwnd == IntPtr.Zero) return null;
            foreach (var entry in _byId.Values)
            {
                if (entry.Hwnd != hwnd) continue;
                if (!NativeMethods.IsWindow(entry.Hwnd)) continue;
                uint pid;
                NativeMethods.GetWindowThreadProcessId(entry.Hwnd, out pid);
                if (pid != entry.Pid) continue;
                if (entry.StartTicks.HasValue)
                {
                    ProcessInfo process = ProcessQuery.Query(entry.Pid);
                    if (process.StartTicks.HasValue && process.StartTicks.Value != entry.StartTicks.Value) continue;
                }
                return entry.Id;
            }
            return null;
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

        private sealed class ListedWindow
        {
            public IntPtr Hwnd;
            public long Id;
            public string Title;
            public string ClassName;
            public uint Pid;
            public ProcessInfo Process;
            public NativeMethods.RECT Bounds;
            public bool Minimized;
            public bool Maximized;
            public bool Foreground;
            public IntPtr OwnerHwnd;
            public IntPtr RootOwnerHwnd;
            public string Aumid;
            public string PackageFamilyName;
            public uint Dpi;
            public MonitorInfo Monitor;
        }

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
            var listed = new List<ListedWindow>();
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
                if (listed.Count >= MaxListedWindows) { truncated = true; break; }
                ProcessInfo process = ProcessQuery.Query(pid);
                long id = registry.Intern(hwnd, pid, process.StartTicks, className);
                string aumid = AppMetadata.ReadWindowAumid(hwnd);
                if (string.IsNullOrEmpty(aumid)) aumid = process.Aumid;
                string packageFamily = process.PackageFamilyName;
                if (!string.IsNullOrEmpty(aumid))
                {
                    int separator = aumid.IndexOf('!');
                    if (separator > 0) packageFamily = aumid.Substring(0, separator);
                }
                MonitorInfo monitor = DisplayService.MonitorForWindow(hwnd);
                listed.Add(new ListedWindow
                {
                    Hwnd = hwnd,
                    Id = id,
                    Title = title,
                    ClassName = className,
                    Pid = pid,
                    Process = process,
                    Bounds = rect,
                    Minimized = NativeMethods.IsIconic(hwnd),
                    Maximized = NativeMethods.IsZoomed(hwnd),
                    Foreground = IsForegroundWindow(hwnd, foreground),
                    OwnerHwnd = NativeMethods.GetWindow(hwnd, NativeMethods.GW_OWNER),
                    RootOwnerHwnd = NativeMethods.GetWindow(hwnd, NativeMethods.GA_ROOTOWNER),
                    Aumid = string.IsNullOrWhiteSpace(aumid) ? null : aumid.Trim(),
                    PackageFamilyName = string.IsNullOrWhiteSpace(packageFamily) ? null : packageFamily.Trim(),
                    Dpi = monitor != null ? monitor.Dpi : DisplayService.DpiForWindow(hwnd),
                    Monitor = monitor
                });
            }

            var idsByHwnd = new Dictionary<IntPtr, long>();
            foreach (var window in listed)
            {
                if (!idsByHwnd.ContainsKey(window.Hwnd)) idsByHwnd[window.Hwnd] = window.Id;
            }

            var windows = new List<object>();
            var ownerWindowCache = new Dictionary<IntPtr, bool>();
            foreach (var window in listed)
            {
                string ownerId = ResolveOwnerId(window, idsByHwnd);
                string rootOwnerId = ResolveRootOwnerId(window, idsByHwnd);
                bool modal = IsModalWindow(window, ownerWindowCache);
                NativeMethods.RECT rect = window.Bounds;
                int width = rect.Right - rect.Left;
                int height = rect.Bottom - rect.Top;
                windows.Add(Json.Map(
                    "windowId", WindowIds.Format(window.Id),
                    "title", window.Title,
                    "className", window.ClassName,
                    "pid", (long)window.Pid,
                    "processName", window.Process.ProcessName,
                    "executablePath", window.Process.ExecutablePath,
                    "aumid", window.Aumid,
                    "packageFamilyName", window.PackageFamilyName,
                    "ownerWindowId", ownerId,
                    "rootOwnerWindowId", rootOwnerId,
                    "bounds", Json.Map("x", rect.Left, "y", rect.Top, "width", width, "height", height),
                    "minimized", window.Minimized,
                    "maximized", window.Maximized,
                    "foreground", window.Foreground,
                    "modal", modal,
                    "elevated", window.Process.Elevated.HasValue ? (object)window.Process.Elevated.Value : null,
                    "integrity", Integrity.Label(window.Process.IntegrityRid),
                    "dpi", window.Dpi,
                    "monitor", window.Monitor != null ? window.Monitor.ToJson() : null
                ));
            }
            return Json.Map("windows", windows, "truncated", truncated);
        }

        private static string ResolveRootOwnerId(ListedWindow window, Dictionary<IntPtr, long> idsByHwnd)
        {
            long rootOwnerId;
            if (window.RootOwnerHwnd != IntPtr.Zero && window.RootOwnerHwnd != window.Hwnd &&
                idsByHwnd.TryGetValue(window.RootOwnerHwnd, out rootOwnerId) && rootOwnerId != window.Id)
                return WindowIds.Format(rootOwnerId);
            return null;
        }

        private static bool IsModalWindow(ListedWindow window, Dictionary<IntPtr, bool> ownerWindowCache)
        {
            if (window.OwnerHwnd == IntPtr.Zero || window.OwnerHwnd == window.Hwnd) return false;
            bool ownerIsWindow;
            if (!ownerWindowCache.TryGetValue(window.OwnerHwnd, out ownerIsWindow))
            {
                ownerIsWindow = NativeMethods.IsWindow(window.OwnerHwnd);
                ownerWindowCache[window.OwnerHwnd] = ownerIsWindow;
            }
            if (!ownerIsWindow) return false;
            bool ownerEnabled = NativeMethods.IsWindowEnabled(window.OwnerHwnd);
            return ModalWindows.IsModalOwnedPopup(window.Hwnd, window.OwnerHwnd, true, true, ownerEnabled);
        }

        private static string ResolveOwnerId(ListedWindow window, Dictionary<IntPtr, long> idsByHwnd)
        {
            long ownerId;
            if (window.OwnerHwnd != IntPtr.Zero && window.OwnerHwnd != window.Hwnd &&
                idsByHwnd.TryGetValue(window.OwnerHwnd, out ownerId) && ownerId != window.Id)
                return WindowIds.Format(ownerId);
            if (window.RootOwnerHwnd != IntPtr.Zero && window.RootOwnerHwnd != window.Hwnd &&
                idsByHwnd.TryGetValue(window.RootOwnerHwnd, out ownerId) && ownerId != window.Id)
                return WindowIds.Format(ownerId);
            return null;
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

        public static string ClassName(IntPtr hwnd)
        {
            return ReadClassName(hwnd);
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