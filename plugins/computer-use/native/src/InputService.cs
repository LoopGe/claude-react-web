using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows;
using System.Windows.Automation;

namespace Crw.Cua
{
    internal static class TargetResolver
    {
        public static NativeMethods.POINT Resolve(
            SnapshotStore snapshots,
            CaptureStore captures,
            ResolvedWindow window,
            Dictionary<string, object> target)
        {
            if (target == null) throw new NativeFailure("INVALID_ARGUMENT", "target is required");
            string windowId = WindowIds.Format(window.Entry.Id);
            string snapshotId = Arg.OptString(target, "snapshotId", null);
            string elementId = Arg.OptString(target, "elementId", null);
            string captureId = Arg.OptString(target, "captureId", null);
            object xValue;
            object yValue;
            bool hasX = target.TryGetValue("x", out xValue) && xValue != null;
            bool hasY = target.TryGetValue("y", out yValue) && yValue != null;
            bool hasElement = snapshotId != null || elementId != null;
            bool hasPoint = captureId != null || hasX || hasY;
            bool relative = Arg.OptBool(target, "relative", false);
            if (hasElement == hasPoint)
                throw new NativeFailure("INVALID_ARGUMENT", "target must specify either snapshotId+elementId or captureId+x+y");
            if (hasElement)
            {
                if (relative)
                    throw new NativeFailure("INVALID_ARGUMENT", "relative is only valid for point targets");
                if (snapshotId == null || elementId == null)
                    throw new NativeFailure("INVALID_ARGUMENT", "element targets require snapshotId and elementId");
                SnapshotRecord record;
                SnapshotElement element = AccessibilityService.RequireElementForWindow(
                    snapshots, snapshotId, elementId, windowId, out record);
                AccessibilityService.RequireGeometryUnchanged(record, window);
                if (!element.HasBounds)
                    throw new NativeFailure("ELEMENT_NOT_CLICKABLE", "The element has no usable bounds; observe again or use a screenshot coordinate");
                if (element.Offscreen)
                    throw new NativeFailure("ELEMENT_NOT_CLICKABLE", "The element is offscreen; scroll it into view first");
                Rect liveRect;
                bool liveOffscreen;
                try
                {
                    object liveBoundsValue = element.Element.GetCurrentPropertyValue(AutomationElement.BoundingRectangleProperty);
                    if (!(liveBoundsValue is Rect))
                        throw new NativeFailure("ELEMENT_NOT_CLICKABLE", "The element has no usable bounds; observe again or use a screenshot coordinate");
                    liveRect = (Rect)liveBoundsValue;
                    object offscreenValue = element.Element.GetCurrentPropertyValue(AutomationElement.IsOffscreenProperty);
                    liveOffscreen = offscreenValue is bool && (bool)offscreenValue;
                }
                catch (ElementNotAvailableException)
                {
                    throw new NativeFailure("STALE_SNAPSHOT", "The element is no longer available; observe again");
                }
                catch (InvalidOperationException)
                {
                    throw new NativeFailure("STALE_SNAPSHOT", "The element is no longer available; observe again");
                }
                catch (COMException error)
                {
                    throw new NativeFailure("UIA_FAILED", "UI Automation could not read the element (0x" + error.HResult.ToString("x8", CultureInfo.InvariantCulture) + ")");
                }
                if (liveOffscreen || liveRect.IsEmpty || liveRect.Width <= 0 || liveRect.Height <= 0 ||
                    double.IsNaN(liveRect.X) || double.IsNaN(liveRect.Y) || double.IsNaN(liveRect.Width) || double.IsNaN(liveRect.Height) ||
                    double.IsInfinity(liveRect.X) || double.IsInfinity(liveRect.Y) || double.IsInfinity(liveRect.Width) || double.IsInfinity(liveRect.Height))
                    throw new NativeFailure("ELEMENT_NOT_CLICKABLE", "The element is offscreen or has no usable bounds; observe again or use a screenshot coordinate");
                NativeMethods.POINT point = UiaCoordinates.CenterPoint(
                    liveRect.X, liveRect.Y, liveRect.Width, liveRect.Height, record.UiaScale);
                int right = record.WindowLeft + record.WindowWidth;
                int bottom = record.WindowTop + record.WindowHeight;
                if (point.X < record.WindowLeft || point.X >= right || point.Y < record.WindowTop || point.Y >= bottom)
                    throw new NativeFailure("ELEMENT_NOT_CLICKABLE", "The element center is outside the target window; observe again or scroll it into view");
                return point;
            }
            if (captureId == null || !hasX || !hasY)
                throw new NativeFailure("INVALID_ARGUMENT", "point targets require captureId, x and y");
            CaptureRecord capture = captures.Require(captureId);
            if (capture.WindowId != windowId)
                throw new NativeFailure("STALE_SNAPSHOT", "The capture belongs to another window; take a screenshot of this window");
            WindowGeometry geometry = WindowGeometry.Capture(window.Hwnd);
            WindowGeometry.RequireUnchanged(capture.ToGeometry(), geometry, GeometryContext.Screenshot);
            int localX;
            int localY;
            if (relative)
            {
                long relX;
                long relY;
                if (!Arg.TryLong(xValue, out relX) || !Arg.TryLong(yValue, out relY) ||
                    relX < 0 || relX > 999 || relY < 0 || relY > 999)
                    throw new NativeFailure("INVALID_ARGUMENT", "relative x and y must be integers from 0 to 999");
                localX = InputService.RelativeToLocal(relX, capture.WindowWidth);
                localY = InputService.RelativeToLocal(relY, capture.WindowHeight);
            }
            else
            {
                double x = Arg.Number(target, "x");
                double y = Arg.Number(target, "y");
                if (x < 0 || y < 0 || x >= capture.PixelWidth || y >= capture.PixelHeight)
                    throw new NativeFailure("INVALID_ARGUMENT", "point is outside the referenced screenshot");
                localX = (int)Math.Floor(x / capture.Scale);
                localY = (int)Math.Floor(y / capture.Scale);
                if (localX < 0 || localX >= capture.WindowWidth || localY < 0 || localY >= capture.WindowHeight)
                    throw new NativeFailure("INVALID_ARGUMENT", "point is outside the captured window");
            }
            NativeMethods.POINT screen;
            screen.X = capture.Bounds.Left + localX;
            screen.Y = capture.Bounds.Top + localY;
            return screen;
        }
    }

    internal sealed class HeldInputRecord
    {
        public string Kind; // "key" | "button"
        public string Name;
        public ushort Vk;
        public bool Extended;
    }

    // Keys and mouse buttons held down across calls, tracked per owner
    // (the plugin service passes the session id). A complete action refuses
    // the same key or button while it is held; releaseHeld clears an owner.
    internal static class HeldInputStore
    {
        private static readonly object Sync = new object();
        private static readonly Dictionary<string, List<HeldInputRecord>> Owners =
            new Dictionary<string, List<HeldInputRecord>>(StringComparer.Ordinal);

        public static void RequireKeyAvailable(string owner, ushort vk)
        {
            lock (Sync)
            {
                List<HeldInputRecord> list;
                if (Owners.TryGetValue(owner, out list) && list.Exists(entry => entry.Kind == "key" && entry.Vk == vk))
                    throw new NativeFailure("INPUT_BUSY", "This key is already held; release it before a complete action uses it");
            }
        }

        public static void RequireButtonAvailable(string owner, string button)
        {
            lock (Sync)
            {
                List<HeldInputRecord> list;
                if (Owners.TryGetValue(owner, out list) && list.Exists(entry => entry.Kind == "button" && entry.Name == button))
                    throw new NativeFailure("INPUT_BUSY", "This mouse button is already held; release it before a complete action uses it");
            }
        }

        public static void AddKey(string owner, ushort vk, bool extended, string name)
        {
            lock (Sync)
            {
                List<HeldInputRecord> list;
                if (!Owners.TryGetValue(owner, out list))
                {
                    list = new List<HeldInputRecord>();
                    Owners[owner] = list;
                }
                if (!list.Exists(entry => entry.Kind == "key" && entry.Vk == vk))
                    list.Add(new HeldInputRecord { Kind = "key", Name = name, Vk = vk, Extended = extended });
            }
        }

        public static void AddButton(string owner, string button)
        {
            lock (Sync)
            {
                List<HeldInputRecord> list;
                if (!Owners.TryGetValue(owner, out list))
                {
                    list = new List<HeldInputRecord>();
                    Owners[owner] = list;
                }
                if (!list.Exists(entry => entry.Kind == "button" && entry.Name == button))
                    list.Add(new HeldInputRecord { Kind = "button", Name = button });
            }
        }

        public static bool RemoveKey(string owner, ushort vk)
        {
            lock (Sync)
            {
                List<HeldInputRecord> list;
                if (!Owners.TryGetValue(owner, out list)) return false;
                int removed = list.RemoveAll(entry => entry.Kind == "key" && entry.Vk == vk);
                if (list.Count == 0) Owners.Remove(owner);
                return removed > 0;
            }
        }

        public static bool RemoveButton(string owner, string button)
        {
            lock (Sync)
            {
                List<HeldInputRecord> list;
                if (!Owners.TryGetValue(owner, out list)) return false;
                int removed = list.RemoveAll(entry => entry.Kind == "button" && entry.Name == button);
                if (list.Count == 0) Owners.Remove(owner);
                return removed > 0;
            }
        }

        public static List<string> List(string owner)
        {
            lock (Sync)
            {
                List<HeldInputRecord> list;
                if (!Owners.TryGetValue(owner, out list)) return new List<string>();
                var names = new List<string>();
                foreach (HeldInputRecord entry in list)
                    names.Add(entry.Kind == "button" ? entry.Name + " button" : entry.Name);
                return names;
            }
        }

        public static List<HeldInputRecord> Take(string owner)
        {
            lock (Sync)
            {
                List<HeldInputRecord> list;
                if (!Owners.TryGetValue(owner, out list)) return new List<HeldInputRecord>();
                Owners.Remove(owner);
                return list;
            }
        }

        public static List<HeldInputRecord> TakeAll()
        {
            lock (Sync)
            {
                var all = new List<HeldInputRecord>();
                foreach (List<HeldInputRecord> list in Owners.Values) all.AddRange(list);
                Owners.Clear();
                return all;
            }
        }

        public static int Count(string owner)
        {
            lock (Sync)
            {
                List<HeldInputRecord> list;
                return Owners.TryGetValue(owner, out list) ? list.Count : 0;
            }
        }
    }

    internal static class InputService
    {
        private const int MaxTextLength = 8000;
        private const int MaxScrollNotches = 50;
        public const int MaxChunkUnits = 64;
        public const string InputModeUnicode = "unicode";
        public const string ImeHint = "Unicode text was sent directly without IME composition. If the target needs IME composition or rich text input, use cua_set_value on a writable control; clipboard paste is not available.";

        public static void RequireInputAllowed(ResolvedWindow window)
        {
            DesktopSession.RequireInteractive();
            int? helperRid = Integrity.HelperIntegrityRid();
            int? targetRid = window.Process.IntegrityRid;
            if (!helperRid.HasValue || !targetRid.HasValue)
                throw new NativeFailure("PERMISSION_DENIED", "The helper or target process integrity level could not be determined");
            if (targetRid.Value > helperRid.Value)
                throw new NativeFailure("PERMISSION_DENIED", "The target window runs at a higher integrity level (e.g. elevated); input cannot be sent to it");
        }

        public static Dictionary<string, object> ActivateWindow(WindowRegistry registry, Dictionary<string, object> parameters, RequestContext context)
        {
            string requestedId = Arg.String(parameters, "windowId");
            ResolvedWindow window = registry.Resolve(requestedId);
            RequireInputAllowed(window);
            EnsureForeground(window, context);
            return Json.Map("activated", true, "windowId", WindowIds.Format(window.Entry.Id));
        }

        private const string DefaultOwner = "default";

        // Maps a relative coordinate (0-999 thousandths of the window size) to
        // a window-local pixel; used by point targets with relative: true.
        public static int RelativeToLocal(long value, int windowSize)
        {
            if (windowSize <= 1) return 0;
            int local = (int)Math.Round(value * (windowSize - 1) / 999.0);
            if (local < 0) return 0;
            if (local >= windowSize) return windowSize - 1;
            return local;
        }

        private static string OwnerOf(Dictionary<string, object> parameters)
        {
            string owner = Arg.OptString(parameters, "owner", DefaultOwner);
            if (string.IsNullOrEmpty(owner)) return DefaultOwner;
            if (owner.Length > 128)
                throw new NativeFailure("INVALID_ARGUMENT", "owner is too long");
            return owner;
        }

        private static List<object> HeldJson(string owner)
        {
            var names = new List<object>();
            foreach (string name in HeldInputStore.List(owner)) names.Add(name);
            return names;
        }

        private static ResolvedKey ResolveKeyEvent(string key)
        {
            if (string.IsNullOrEmpty(key) || key.Trim().Length == 0)
                throw new NativeFailure("INVALID_ARGUMENT", "key is required");
            string raw = key.Trim();
            if (raw.Length == 1 && char.IsUpper(raw[0]))
                throw new NativeFailure("INVALID_ARGUMENT", "Send shift as its own key event and use the lowercase key name");
            string token = raw.ToLowerInvariant();
            ushort modifier;
            if (KeyChord.TryModifier(token, out modifier))
                return new ResolvedKey { Vk = modifier, Extended = modifier == KeyChord.VkLWin };
            ResolvedKey resolved = KeyChord.ResolveKey(token);
            if (resolved.NeedsShift || resolved.NeedsControl || resolved.NeedsAlt)
                throw new NativeFailure(
                    "INVALID_ARGUMENT",
                    "Send the modifiers as their own key events instead of a shifted key");
            return resolved;
        }

        // Background restore without activating: the plugin exposes this as
        // cua_show (level 3), between background input and explicit activation.
        public static Dictionary<string, object> ShowWindow(
            WindowRegistry registry,
            Dictionary<string, object> parameters,
            RequestContext context)
        {
            string requestedId = Arg.String(parameters, "windowId");
            ResolvedWindow window = registry.Resolve(requestedId);
            RequireInputAllowed(window);
            context.Check();
            IntPtr before = NativeMethods.GetForegroundWindow();
            if (!NativeMethods.ShowWindowAsync(window.Hwnd, NativeMethods.SW_SHOWNOACTIVATE))
                throw new NativeFailure(
                    "UNSUPPORTED",
                    "Windows refused background restoration; activate the window instead if needed");
            IntPtr after = NativeMethods.GetForegroundWindow();
            return Json.Map(
                "shown", true,
                "windowId", WindowIds.Format(window.Entry.Id),
                "foregroundChanged", before != IntPtr.Zero && after != IntPtr.Zero && before != after);
        }

        public static Dictionary<string, object> MouseMove(
            OverlayService overlays,
            WindowRegistry registry,
            SnapshotStore snapshots,
            CaptureStore captures,
            Dictionary<string, object> parameters,
            RequestContext context)
        {
            string requestedId = Arg.String(parameters, "windowId");
            ResolvedWindow window = registry.Resolve(requestedId);
            RequireInputAllowed(window);
            Dictionary<string, object> target = Arg.Object(parameters, "target");
            NativeMethods.POINT point = TargetResolver.Resolve(snapshots, captures, window, target);
            ValidateScreenPoint(point);
            EnsureForeground(window, context);
            RequireStillForeground(window);
            context.Check();
            Send(new NativeMethods.INPUT[] { MoveEvent(point.X, point.Y) });
            Thread.Sleep(15);
            Feedback(overlays, parameters, point, window);
            string owner = OwnerOf(parameters);
            return Json.Map("moved", true, "x", point.X, "y", point.Y, "held", HeldJson(owner));
        }

        public static Dictionary<string, object> ToggleMouse(
            OverlayService overlays,
            WindowRegistry registry,
            Dictionary<string, object> parameters,
            RequestContext context)
        {
            string requestedId = Arg.String(parameters, "windowId");
            ResolvedWindow window = registry.Resolve(requestedId);
            RequireInputAllowed(window);
            string button = Arg.String(parameters, "button").ToLowerInvariant();
            uint downFlag;
            uint upFlag;
            ButtonFlags(button, out downFlag, out upFlag);
            string state = Arg.String(parameters, "state").ToLowerInvariant();
            if (state != "down" && state != "up")
                throw new NativeFailure("INVALID_ARGUMENT", "state must be down or up");
            string owner = OwnerOf(parameters);
            if (state == "down")
            {
                HeldInputStore.RequireButtonAvailable(owner, button);
                EnsureForeground(window, context);
                RequireStillForeground(window);
                context.Check();
                Send(new NativeMethods.INPUT[] { MouseEvent(downFlag, 0) });
                HeldInputStore.AddButton(owner, button);
                NativeMethods.POINT point;
                if (NativeMethods.GetCursorPos(out point)) Feedback(overlays, parameters, point, window);
            }
            else
            {
                if (!HeldInputStore.RemoveButton(owner, button))
                    throw new NativeFailure("INPUT_NOT_HELD", "This mouse button is not held by this session");
                context.Check();
                TrySend(MouseEvent(upFlag, 0));
            }
            return Json.Map("toggled", true, "button", button, "state", state, "held", HeldJson(owner));
        }

        public static Dictionary<string, object> SendKeyEvent(
            OverlayService overlays,
            WindowRegistry registry,
            Dictionary<string, object> parameters,
            RequestContext context)
        {
            string requestedId = Arg.String(parameters, "windowId");
            ResolvedWindow window = registry.Resolve(requestedId);
            RequireInputAllowed(window);
            string keyText = Arg.String(parameters, "key");
            ResolvedKey key = ResolveKeyEvent(keyText);
            string state = Arg.String(parameters, "state").ToLowerInvariant();
            if (state != "down" && state != "up")
                throw new NativeFailure("INVALID_ARGUMENT", "state must be down or up");
            string owner = OwnerOf(parameters);
            string token = keyText.Trim().ToLowerInvariant();
            if (state == "down")
            {
                HeldInputStore.RequireKeyAvailable(owner, key.Vk);
                EnsureForeground(window, context);
                RequireStillForeground(window);
                context.Check();
                Send(new NativeMethods.INPUT[] { KeyEvent(key.Vk, key.Extended, false) });
                HeldInputStore.AddKey(owner, key.Vk, key.Extended, token);
                Feedback(overlays, parameters, null, window);
            }
            else
            {
                if (!HeldInputStore.RemoveKey(owner, key.Vk))
                    throw new NativeFailure("INPUT_NOT_HELD", "This key is not held by this session");
                context.Check();
                TrySend(KeyEvent(key.Vk, key.Extended, true));
            }
            return Json.Map("sent", true, "key", token, "state", state, "held", HeldJson(owner));
        }

        public static Dictionary<string, object> ReleaseHeld(Dictionary<string, object> parameters)
        {
            string owner = OwnerOf(parameters);
            List<HeldInputRecord> entries = HeldInputStore.Take(owner);
            var released = new List<object>();
            foreach (HeldInputRecord entry in entries)
            {
                ReleaseEntry(entry);
                released.Add(entry.Kind == "button" ? entry.Name + " button" : entry.Name);
            }
            return Json.Map("released", released, "held", HeldJson(owner));
        }

        public static void ReleaseAllHeld()
        {
            foreach (HeldInputRecord entry in HeldInputStore.TakeAll()) ReleaseEntry(entry);
        }

        private static void ReleaseEntry(HeldInputRecord entry)
        {
            try
            {
                if (entry.Kind == "button")
                {
                    uint downFlag;
                    uint upFlag;
                    ButtonFlags(entry.Name, out downFlag, out upFlag);
                    TrySend(MouseEvent(upFlag, 0));
                }
                else
                {
                    TrySend(KeyEvent(entry.Vk, entry.Extended, true));
                }
            }
            catch (Exception)
            {
            }
        }

        public static Dictionary<string, object> LaunchApp(Dictionary<string, object> parameters, RequestContext context)
        {
            context.Check();
            string path = Arg.String(parameters, "path");
            string fullPath = NormalizePathArgument(path, "path", "a fully qualified executable path");
            if (!fullPath.EndsWith(".exe", StringComparison.OrdinalIgnoreCase))
                throw new NativeFailure("INVALID_ARGUMENT", "only absolute .exe paths are supported");
            if (!File.Exists(fullPath))
                throw new NativeFailure("INVALID_ARGUMENT", "path does not exist");
            List<string> args = Arg.OptStringList(parameters, "args");
            if (args.Count > 64)
                throw new NativeFailure("INVALID_ARGUMENT", "too many launch arguments");
            string cwd = Arg.OptString(parameters, "cwd", null);
            if (cwd != null)
            {
                cwd = NormalizePathArgument(cwd, "cwd", "a fully qualified path");
                if (!Directory.Exists(cwd))
                    throw new NativeFailure("INVALID_ARGUMENT", "cwd does not exist");
            }
            DesktopSession.RequireInteractive();

            var startInfo = new ProcessStartInfo();
            startInfo.FileName = fullPath;
            startInfo.UseShellExecute = false;
            startInfo.WorkingDirectory = cwd ?? (Path.GetDirectoryName(fullPath) ?? string.Empty);
            var arguments = new StringBuilder();
            for (int i = 0; i < args.Count; i++)
            {
                if (i > 0) arguments.Append(' ');
                arguments.Append(QuoteArgument(args[i]));
            }
            startInfo.Arguments = arguments.ToString();
            try
            {
                Process process = Process.Start(startInfo);
                int pid = process != null ? process.Id : 0;
                if (process != null) process.Dispose();
                return Json.Map("pid", pid, "path", fullPath);
            }
            catch (Exception error)
            {
                throw new NativeFailure("LAUNCH_FAILED", "Could not start the application: " + error.Message);
            }
        }

        public static Dictionary<string, object> Click(
            OverlayService overlays,
            WindowRegistry registry,
            SnapshotStore snapshots,
            CaptureStore captures,
            Dictionary<string, object> parameters,
            RequestContext context)
        {
            string requestedId = Arg.String(parameters, "windowId");
            ResolvedWindow window = registry.Resolve(requestedId);
            RequireInputAllowed(window);
            Dictionary<string, object> target = Arg.Object(parameters, "target");
            string button = Arg.OptString(parameters, "button", "left").ToLowerInvariant();
            uint downFlag;
            uint upFlag;
            ButtonFlags(button, out downFlag, out upFlag);
            int count = Arg.OptInt(parameters, "count", 1);
            if (count < 1 || count > 3)
                throw new NativeFailure("INVALID_ARGUMENT", "count must be between 1 and 3");
            int holdMs = Arg.OptInt(parameters, "holdMs", 0);
            if (holdMs < 0 || holdMs > 5000)
                throw new NativeFailure("INVALID_ARGUMENT", "holdMs must be between 0 and 5000");
            List<ushort> modifiers = KeyChord.ParseModifiers(Arg.OptStringList(parameters, "modifiers"));
            NativeMethods.POINT point = TargetResolver.Resolve(snapshots, captures, window, target);
            ValidateScreenPoint(point);
            string owner = OwnerOf(parameters);
            HeldInputStore.RequireButtonAvailable(owner, button);
            foreach (ushort modifier in modifiers) HeldInputStore.RequireKeyAvailable(owner, modifier);
            EnsureForeground(window, context);

            bool buttonDown = false;
            var pressed = new List<ushort>();
            try
            {
                foreach (ushort modifier in modifiers)
                {
                    context.Check();
                    Send(new NativeMethods.INPUT[] { KeyEvent(modifier, false, false) });
                    pressed.Add(modifier);
                }
                Send(new NativeMethods.INPUT[] { MoveEvent(point.X, point.Y) });
                Thread.Sleep(15);
                for (int i = 0; i < count; i++)
                {
                    context.Check();
                    RequireStillForeground(window);
                    Send(new NativeMethods.INPUT[] { MouseEvent(downFlag, 0) });
                    buttonDown = true;
                    Thread.Sleep(holdMs > 0 ? holdMs : 20);
                    Send(new NativeMethods.INPUT[] { MouseEvent(upFlag, 0) });
                    buttonDown = false;
                    if (i + 1 < count) Thread.Sleep(60);
                }
                for (int i = pressed.Count - 1; i >= 0; i--)
                {
                    Send(new NativeMethods.INPUT[] { KeyEvent(pressed[i], false, true) });
                    pressed.RemoveAt(i);
                }
            }
            finally
            {
                if (buttonDown) TrySend(MouseEvent(upFlag, 0));
                for (int i = pressed.Count - 1; i >= 0; i--) TrySend(KeyEvent(pressed[i], false, true));
            }
            Feedback(overlays, parameters, point, window);
            var result = Json.Map(
                "clicked", true, "button", button, "count", count, "x", point.X, "y", point.Y,
                "held", HeldJson(owner));
            if (holdMs > 0) result["holdMs"] = holdMs;
            return result;
        }

        public static Dictionary<string, object> Drag(
            OverlayService overlays,
            WindowRegistry registry,
            SnapshotStore snapshots,
            CaptureStore captures,
            Dictionary<string, object> parameters,
            RequestContext context)
        {
            string requestedId = Arg.String(parameters, "windowId");
            ResolvedWindow window = registry.Resolve(requestedId);
            RequireInputAllowed(window);
            Dictionary<string, object> fromTarget = Arg.Object(parameters, "from");
            Dictionary<string, object> toTarget = Arg.Object(parameters, "to");
            string button = Arg.OptString(parameters, "button", "left").ToLowerInvariant();
            uint downFlag;
            uint upFlag;
            ButtonFlags(button, out downFlag, out upFlag);
            int durationMs = Arg.OptInt(parameters, "durationMs", 400);
            if (durationMs < 50) durationMs = 50;
            if (durationMs > 5000) durationMs = 5000;
            NativeMethods.POINT from = TargetResolver.Resolve(snapshots, captures, window, fromTarget);
            NativeMethods.POINT to = TargetResolver.Resolve(snapshots, captures, window, toTarget);
            ValidateScreenPoint(from);
            ValidateScreenPoint(to);
            string owner = OwnerOf(parameters);
            HeldInputStore.RequireButtonAvailable(owner, button);
            EnsureForeground(window, context);

            int steps = Math.Max(2, Math.Min(60, (int)Math.Round(durationMs / 16.0)));
            int stepDelay = Math.Max(1, durationMs / steps);
            bool buttonDown = false;
            try
            {
                Send(new NativeMethods.INPUT[] { MoveEvent(from.X, from.Y) });
                Thread.Sleep(15);
                RequireStillForeground(window);
                Send(new NativeMethods.INPUT[] { MouseEvent(downFlag, 0) });
                buttonDown = true;
                for (int i = 1; i <= steps; i++)
                {
                    context.Check();
                    RequireStillForeground(window);
                    double t = (double)i / steps;
                    int x = (int)Math.Round(from.X + (to.X - from.X) * t);
                    int y = (int)Math.Round(from.Y + (to.Y - from.Y) * t);
                    Send(new NativeMethods.INPUT[] { MoveEvent(x, y) });
                    Thread.Sleep(stepDelay);
                }
                Send(new NativeMethods.INPUT[] { MouseEvent(upFlag, 0) });
                buttonDown = false;
            }
            finally
            {
                if (buttonDown) TrySend(MouseEvent(upFlag, 0));
            }
            Feedback(overlays, parameters, to, window);
            return Json.Map(
                "dragged", true, "button", button, "fromX", from.X, "fromY", from.Y, "toX", to.X, "toY", to.Y,
                "held", HeldJson(owner));
        }

        public static Dictionary<string, object> Scroll(
            OverlayService overlays,
            WindowRegistry registry,
            SnapshotStore snapshots,
            CaptureStore captures,
            Dictionary<string, object> parameters,
            RequestContext context)
        {
            string requestedId = Arg.String(parameters, "windowId");
            ResolvedWindow window = registry.Resolve(requestedId);
            RequireInputAllowed(window);
            int dx = Arg.OptInt(parameters, "dx", 0);
            int dy = Arg.OptInt(parameters, "dy", 0);
            if (dx < -MaxScrollNotches || dx > MaxScrollNotches || dy < -MaxScrollNotches || dy > MaxScrollNotches)
                throw new NativeFailure("INVALID_ARGUMENT", "dx and dy are limited to 50 notches per call");
            if (dx == 0 && dy == 0)
                throw new NativeFailure("INVALID_ARGUMENT", "dx or dy must be non-zero");
            Dictionary<string, object> at = Arg.OptObject(parameters, "at");
            NativeMethods.POINT point;
            if (at != null)
            {
                point = TargetResolver.Resolve(snapshots, captures, window, at);
                ValidateScreenPoint(point);
            }
            else
            {
                WindowGeometry geometry = WindowGeometry.Capture(window.Hwnd);
                point = new NativeMethods.POINT
                {
                    X = geometry.Bounds.Left + geometry.Width / 2,
                    Y = geometry.Bounds.Top + geometry.Height / 2
                };
                ValidateScreenPoint(point);
            }
            EnsureForeground(window, context);
            Send(new NativeMethods.INPUT[] { MoveEvent(point.X, point.Y) });
            Thread.Sleep(15);
            for (int i = 0; i < Math.Abs(dy); i++)
            {
                context.Check();
                RequireStillForeground(window);
                Send(new NativeMethods.INPUT[] { MouseEvent(NativeMethods.MOUSEEVENTF_WHEEL, unchecked((uint)(-120 * Math.Sign(dy)))) });
                Thread.Sleep(10);
            }
            for (int i = 0; i < Math.Abs(dx); i++)
            {
                context.Check();
                RequireStillForeground(window);
                Send(new NativeMethods.INPUT[] { MouseEvent(NativeMethods.MOUSEEVENTF_HWHEEL, unchecked((uint)(120 * Math.Sign(dx)))) });
                Thread.Sleep(10);
            }
            Feedback(overlays, parameters, point, window);
            return Json.Map(
                "scrolled", true, "dx", dx, "dy", dy, "x", point.X, "y", point.Y,
                "held", HeldJson(OwnerOf(parameters)));
        }

        public static Dictionary<string, object> TypeText(
            OverlayService overlays,
            WindowRegistry registry,
            Dictionary<string, object> parameters,
            RequestContext context)
        {
            string requestedId = Arg.String(parameters, "windowId");
            ResolvedWindow window = registry.Resolve(requestedId);
            RequireInputAllowed(window);
            string text = Arg.String(parameters, "text");
            if (text.Length == 0)
                throw new NativeFailure("INVALID_ARGUMENT", "text must not be empty");
            if (text.Length > MaxTextLength)
                throw new NativeFailure("INVALID_ARGUMENT", "text exceeds 8000 characters; split it into smaller calls");
            int intervalMs = Arg.OptInt(parameters, "intervalMs", 0);
            if (intervalMs < 0) intervalMs = 0;
            if (intervalMs > 50) intervalMs = 50;
            EnsureForeground(window, context);
            RequireStillForeground(window);

            List<string> chunks = SplitUnicodeChunks(text, MaxChunkUnits);
            for (int chunkIndex = 0; chunkIndex < chunks.Count; chunkIndex++)
            {
                context.Check();
                RequireStillForeground(window);
                string chunkText = chunks[chunkIndex];
                int chunk = chunkText.Length;
                var inputs = new NativeMethods.INPUT[chunk * 2];
                for (int i = 0; i < chunk; i++)
                {
                    ushort unit = chunkText[i];
                    inputs[i * 2] = UnicodeEvent(unit, false);
                    inputs[i * 2 + 1] = UnicodeEvent(unit, true);
                }
                try
                {
                    Send(inputs);
                }
                catch
                {
                    for (int i = 0; i < chunk; i++) TrySend(UnicodeEvent(chunkText[i], true));
                    throw;
                }
                if (intervalMs > 0 && chunkIndex + 1 < chunks.Count) Thread.Sleep(intervalMs);
            }

            // Best-effort context probe: never fail typing because the probe failed.
            string keyboardLayout = null;
            bool? imeOpen = null;
            bool imeLikely = false;
            try
            {
                ProbeInputContext(window.Hwnd, out keyboardLayout, out imeOpen, out imeLikely);
            }
            catch (Exception)
            {
                keyboardLayout = null;
                imeOpen = null;
                imeLikely = false;
            }
            Feedback(overlays, parameters, null, window);
            Dictionary<string, object> typed = BuildTypeTextResult(text.Length, keyboardLayout, imeOpen, imeLikely);
            typed["held"] = HeldJson(OwnerOf(parameters));
            return typed;
        }

        // Splits text into UTF-16 chunks of at most maxUnits code units without
        // ever placing a chunk boundary between a high and low surrogate pair.
        // A boundary split is repaired by shrinking the chunk by one unit; the
        // pair is then sent intact in the next chunk, so progress is guaranteed.
        public static List<string> SplitUnicodeChunks(string text, int maxUnits)
        {
            if (text == null) throw new ArgumentNullException("text");
            if (maxUnits < 2) throw new ArgumentOutOfRangeException("maxUnits", "maxUnits must be at least 2");
            var chunks = new List<string>();
            int index = 0;
            while (index < text.Length)
            {
                int chunk = Math.Min(maxUnits, text.Length - index);
                int boundary = index + chunk;
                if (boundary < text.Length &&
                    char.IsHighSurrogate(text[boundary - 1]) && char.IsLowSurrogate(text[boundary]))
                    chunk--;
                chunks.Add(text.Substring(index, chunk));
                index += chunk;
            }
            return chunks;
        }

        public static string FormatKeyboardLayout(IntPtr hkl)
        {
            ulong value = unchecked((ulong)hkl.ToInt64()) & 0xFFFFFFFFUL;
            return "0x" + value.ToString("x8", CultureInfo.InvariantCulture);
        }

        // LANGID low 10 bits are the primary language identifier.
        public static bool IsCjkLanguageId(int languageId)
        {
            int primary = languageId & 0x3FF;
            return primary == 0x04 || primary == 0x11 || primary == 0x12;
        }

        public static bool IsImeLikely(bool? imeOpen, int? languageId)
        {
            if (imeOpen == true) return true;
            if (!languageId.HasValue) return false;
            return IsCjkLanguageId(languageId.Value);
        }

        public static Dictionary<string, object> BuildTypeTextResult(int typed, string keyboardLayout, bool? imeOpen, bool imeLikely)
        {
            var result = Json.Map(
                "typed", typed,
                "inputMode", InputModeUnicode,
                "keyboardLayout", keyboardLayout,
                "imeOpen", imeOpen,
                "imeLikely", imeLikely);
            if (imeLikely) result["hint"] = ImeHint;
            return result;
        }

        // Reads the target thread's keyboard layout and the IME open state of the
        // target window. Read-only: never opens/closes the IME, never touches the
        // clipboard, and swallows every probe failure as null/false.
        private static void ProbeInputContext(IntPtr hwnd, out string keyboardLayout, out bool? imeOpen, out bool imeLikely)
        {
            keyboardLayout = null;
            imeOpen = null;
            imeLikely = false;
            int? languageId = null;
            try
            {
                uint processId;
                uint threadId = NativeMethods.GetWindowThreadProcessId(hwnd, out processId);
                if (threadId != 0)
                {
                    IntPtr hkl = NativeMethods.GetKeyboardLayout(threadId);
                    if (hkl != IntPtr.Zero)
                    {
                        keyboardLayout = FormatKeyboardLayout(hkl);
                        uint raw = unchecked((uint)(hkl.ToInt64() & 0xFFFFFFFFL));
                        languageId = (int)(raw & 0xFFFF);
                    }
                }
            }
            catch (Exception)
            {
                keyboardLayout = null;
                languageId = null;
            }
            try
            {
                IntPtr imeWnd = NativeMethods.ImmGetDefaultIMEWnd(hwnd);
                if (imeWnd != IntPtr.Zero)
                {
                    IntPtr status;
                    IntPtr sent = NativeMethods.SendMessageTimeout(
                        imeWnd,
                        NativeMethods.WM_IME_CONTROL,
                        (IntPtr)NativeMethods.IMC_GETOPENSTATUS,
                        IntPtr.Zero,
                        NativeMethods.SMTO_ABORTIFHUNG,
                        NativeMethods.ImeProbeTimeoutMs,
                        out status);
                    if (sent != IntPtr.Zero) imeOpen = status != IntPtr.Zero;
                }
            }
            catch (Exception)
            {
                imeOpen = null;
            }
            imeLikely = IsImeLikely(imeOpen, languageId);
        }

        public static Dictionary<string, object> PressKey(
            OverlayService overlays,
            WindowRegistry registry,
            Dictionary<string, object> parameters,
            RequestContext context)
        {
            string requestedId = Arg.String(parameters, "windowId");
            ResolvedWindow window = registry.Resolve(requestedId);
            RequireInputAllowed(window);
            string chordText = Arg.String(parameters, "chord");
            KeyChord chord = KeyChord.Parse(chordText);
            string owner = OwnerOf(parameters);
            HeldInputStore.RequireKeyAvailable(owner, chord.KeyVk);
            foreach (ushort modifier in chord.ModifierVks) HeldInputStore.RequireKeyAvailable(owner, modifier);
            EnsureForeground(window, context);
            RequireStillForeground(window);

            // Send modifiers, key down and key up in separate batches with short gaps:
            // a single SendInput array lets the system release modifiers before the
            // foreground app processes the key-down message and reads GetKeyState.
            var pressedModifiers = new List<ushort>();
            bool keyDown = false;
            try
            {
                foreach (ushort modifier in chord.ModifierVks)
                {
                    context.Check();
                    RequireStillForeground(window);
                    Send(new NativeMethods.INPUT[] { KeyEvent(modifier, false, false) });
                    pressedModifiers.Add(modifier);
                    Thread.Sleep(12);
                }
                if (pressedModifiers.Count > 0) Thread.Sleep(12);
                RequireStillForeground(window);
                Send(new NativeMethods.INPUT[] { KeyEvent(chord.KeyVk, chord.KeyExtended, false) });
                keyDown = true;
                Thread.Sleep(20);
                Send(new NativeMethods.INPUT[] { KeyEvent(chord.KeyVk, chord.KeyExtended, true) });
                keyDown = false;
                if (pressedModifiers.Count > 0) Thread.Sleep(12);
                for (int i = pressedModifiers.Count - 1; i >= 0; i--)
                {
                    Send(new NativeMethods.INPUT[] { KeyEvent(pressedModifiers[i], false, true) });
                    pressedModifiers.RemoveAt(i);
                    if (i > 0) Thread.Sleep(12);
                }
            }
            finally
            {
                if (keyDown) TrySend(KeyEvent(chord.KeyVk, chord.KeyExtended, true));
                for (int i = pressedModifiers.Count - 1; i >= 0; i--)
                    TrySend(KeyEvent(pressedModifiers[i], false, true));
            }
            Feedback(overlays, parameters, null, window);
            return Json.Map("pressed", chordText, "held", HeldJson(owner));
        }

        // Transient agent feedback overlay (pointer pulse / target window
        // border) after a successful input. Opt-in per request via `feedback`.
        private static void Feedback(
            OverlayService overlays,
            Dictionary<string, object> parameters,
            NativeMethods.POINT? point,
            ResolvedWindow window)
        {
            if (overlays == null) return;
            if (!Arg.OptBool(parameters, "feedback", false)) return;
            overlays.Feedback(point, window);
        }

        public static void EnsureForeground(ResolvedWindow window, RequestContext context)
        {
            IntPtr directOwner = NativeMethods.GetWindow(window.Hwnd, NativeMethods.GW_OWNER);
            bool targetHasOwner = directOwner != IntPtr.Zero && directOwner != window.Hwnd;
            List<IntPtr> ownerChain = ModalWindows.OwnerChain(window.Hwnd, ModalWindows.OwnerOf);
            RequireNoBlockingModal(window, targetHasOwner, ownerChain);
            RestoreMinimizedOwners(window.Hwnd, ownerChain, context);
            if (NativeMethods.IsIconic(window.Hwnd))
            {
                NativeMethods.ShowWindow(window.Hwnd, (int)NativeMethods.SW_RESTORE);
                Thread.Sleep(50);
                context.Check();
            }
            if (IsForeground(window.Hwnd)) return;
            EnsureMessageQueue();
            for (int attempt = 0; attempt < 12; attempt++)
            {
                context.Check();
                if (IsForeground(window.Hwnd)) return;
                ForceForeground(window.Hwnd);
                Thread.Sleep(30);
            }
            throw new NativeFailure("ACTIVATION_FAILED", "Could not bring the target window to the foreground");
        }

        // Modal check for operations that do not bring the target to the
        // foreground (UIA invoke/set-value on an owner blocked by a dialog).
        public static void RequireNoBlockingModal(ResolvedWindow target)
        {
            IntPtr directOwner = NativeMethods.GetWindow(target.Hwnd, NativeMethods.GW_OWNER);
            bool targetHasOwner = directOwner != IntPtr.Zero && directOwner != target.Hwnd;
            List<IntPtr> ownerChain = ModalWindows.OwnerChain(target.Hwnd, ModalWindows.OwnerOf);
            RequireNoBlockingModal(target, targetHasOwner, ownerChain);
        }

        // Throws OWNED_MODAL_OPEN when a visible owned modal popup blocks the
        // target. The popup id is resolved through the registry (interning the
        // popup when it was not listed yet) so the model can target it.
        private static void RequireNoBlockingModal(ResolvedWindow target, bool targetHasOwner, List<IntPtr> ownerChain)
        {
            var candidates = new List<ModalPopup>();
            NativeMethods.EnumWindowsProc callback = delegate(IntPtr hwnd, IntPtr lParam)
            {
                if (hwnd == target.Hwnd) return true;
                if (!NativeMethods.IsWindowVisible(hwnd)) return true;
                IntPtr owner = NativeMethods.GetWindow(hwnd, NativeMethods.GW_OWNER);
                if (owner == IntPtr.Zero || owner == hwnd) return true;
                if (!NativeMethods.IsWindow(owner)) return true;
                if (NativeMethods.IsWindowEnabled(owner)) return true;
                candidates.Add(new ModalPopup
                {
                    Hwnd = hwnd,
                    OwnerHwnd = owner,
                    Visible = true,
                    OwnerIsWindow = true,
                    OwnerEnabled = false
                });
                return true;
            };
            NativeMethods.EnumWindows(callback, IntPtr.Zero);
            ModalPopup blocking = ModalWindows.FindBlockingModal(target.Hwnd, targetHasOwner, ownerChain, candidates);
            if (blocking == null) return;
            string popupId = ResolvePopupWindowId(target.Registry, blocking.Hwnd);
            var details = new Dictionary<string, object>(StringComparer.Ordinal);
            details["popupWindowId"] = popupId;
            throw new NativeFailure(
                "OWNED_MODAL_OPEN",
                "The window is blocked by its open modal dialog " + popupId + "; operate that dialog (" + popupId + ") instead, or close it first",
                details);
        }

        private static string ResolvePopupWindowId(WindowRegistry registry, IntPtr popupHwnd)
        {
            if (registry != null)
            {
                long? known = registry.FindByHwnd(popupHwnd);
                if (known.HasValue) return WindowIds.Format(known.Value);
                uint pid;
                NativeMethods.GetWindowThreadProcessId(popupHwnd, out pid);
                if (pid != 0)
                {
                    ProcessInfo process = ProcessQuery.Query(pid);
                    string className = WindowService.ClassName(popupHwnd);
                    long id = registry.Intern(popupHwnd, pid, process.StartTicks, className);
                    return WindowIds.Format(id);
                }
            }
            return WindowIds.Format(popupHwnd.ToInt64());
        }

        // Restores minimized owners from the root down so an owned dialog can
        // be activated even when its owner (or root owner) was minimized.
        private static void RestoreMinimizedOwners(IntPtr target, List<IntPtr> ownerChain, RequestContext context)
        {
            for (int i = ownerChain.Count - 1; i >= 0; i--)
                RestoreIfMinimized(ownerChain[i], context);
            IntPtr rootOwner = NativeMethods.GetWindow(target, NativeMethods.GA_ROOTOWNER);
            if (rootOwner != IntPtr.Zero && rootOwner != target && !ownerChain.Contains(rootOwner))
                RestoreIfMinimized(rootOwner, context);
        }

        private static void RestoreIfMinimized(IntPtr hwnd, RequestContext context)
        {
            if (hwnd == IntPtr.Zero || !NativeMethods.IsWindow(hwnd)) return;
            context.Check();
            if (!NativeMethods.IsIconic(hwnd)) return;
            NativeMethods.ShowWindow(hwnd, (int)NativeMethods.SW_RESTORE);
            Thread.Sleep(50);
            context.Check();
        }


        // SendInput MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK takes dx/dy
        // in [0, 65535] mapped linearly over the physical virtual-desktop rect,
        // where 0 is the origin pixel and 65535 is the far-edge pixel
        // (origin + size - 1). The kernel maps a normalized value n back with
        // origin + floor(n * (size - 1) / 65535) (rounding yields the same
        // pixel at realistic widths). Rounding the forward value can fall
        // below the pixel's bucket and land one pixel short after truncation,
        // so we take the ceiling: it is the smallest normalized value that maps
        // back onto the requested pixel, and for size <= 32768 it still maps
        // back exactly under rounding. Negative origins (monitors left of or
        // above the primary) work because the offset is relative to origin.
        public static int NormalizeAbsolute(int coordinate, int origin, int size)
        {
            if (size <= 1) return 0;
            long offset = (long)coordinate - origin;
            if (offset <= 0) return 0;
            if (offset >= size - 1) return 65535;
            double normalized = offset * 65535.0 / (size - 1);
            int value = (int)Math.Ceiling(normalized);
            if (value < 0) return 0;
            if (value > 65535) return 65535;
            return value;
        }

        // Model of the kernel's normalized-to-pixel mapping, used by the
        // self-test to prove NormalizeAbsolute round-trips every pixel.
        public static int MapAbsoluteToPixel(int normalized, int origin, int size)
        {
            if (size <= 1) return origin;
            if (normalized <= 0) return origin;
            if (normalized >= 65535) return origin + size - 1;
            return origin + (int)((long)normalized * (size - 1) / 65535);
        }

        public static bool IsPointInVirtualDesktop(int x, int y, int left, int top, int width, int height)
        {
            if (width <= 0 || height <= 0) return false;
            return x >= left && x < left + width && y >= top && y < top + height;
        }

        private static bool IsForeground(IntPtr hwnd)
        {
            return NativeMethods.GetForegroundWindow() == hwnd;
        }

        internal static bool IsFullyQualifiedWindowsPath(string path)
        {
            if (string.IsNullOrEmpty(path)) return false;
            if (path.Length >= 3 && char.IsLetter(path[0]) && path[1] == ':' &&
                (path[2] == '\\' || path[2] == '/')) return true;
            if (path.Length >= 2 && (path[0] == '\\' || path[0] == '/') && (path[1] == '\\' || path[1] == '/')) return true;
            return false;
        }

        internal static string NormalizePathArgument(string path, string field, string requirement)
        {
            if (!IsFullyQualifiedWindowsPath(path))
                throw new NativeFailure("INVALID_ARGUMENT", field + " must be " + requirement);
            try
            {
                return Path.GetFullPath(path);
            }
            catch (ArgumentException)
            {
                throw new NativeFailure("INVALID_ARGUMENT", field + " is not a valid Windows path");
            }
            catch (NotSupportedException)
            {
                throw new NativeFailure("INVALID_ARGUMENT", field + " is not a valid Windows path");
            }
            catch (PathTooLongException)
            {
                throw new NativeFailure("INVALID_ARGUMENT", field + " is too long");
            }
        }

        private static void RequireStillForeground(ResolvedWindow window)
        {
            if (!IsForeground(window.Hwnd))
                throw new NativeFailure("ACTIVATION_FAILED", "The target window lost foreground focus; activate it and retry");
        }

        private static void EnsureMessageQueue()
        {
            NativeMethods.MSG message;
            NativeMethods.PeekMessageW(out message, IntPtr.Zero, 0, 0, 0);
        }

        private static void ForceForeground(IntPtr target)
        {
            IntPtr foreground = NativeMethods.GetForegroundWindow();
            uint currentThread = NativeMethods.GetCurrentThreadId();
            var attached = new List<uint>();
            try
            {
                // Attach to the foreground, the target, its root owner and the
                // rest of its owner chain so an owned dialog can take focus even
                // when its owner is in another thread or process.
                AttachThreadIfNeeded(currentThread, foreground, attached);
                AttachThreadIfNeeded(currentThread, target, attached);
                IntPtr rootOwner = NativeMethods.GetWindow(target, NativeMethods.GA_ROOTOWNER);
                if (rootOwner != IntPtr.Zero && rootOwner != target)
                    AttachThreadIfNeeded(currentThread, rootOwner, attached);
                List<IntPtr> ownerChain = ModalWindows.OwnerChain(target, ModalWindows.OwnerOf);
                for (int i = 0; i < ownerChain.Count; i++)
                    AttachThreadIfNeeded(currentThread, ownerChain[i], attached);
                NativeMethods.BringWindowToTop(target);
                NativeMethods.SetForegroundWindow(target);
            }
            finally
            {
                for (int i = attached.Count - 1; i >= 0; i--)
                    NativeMethods.AttachThreadInput(currentThread, attached[i], false);
            }
        }

        private static void AttachThreadIfNeeded(uint currentThread, IntPtr hwnd, List<uint> attached)
        {
            if (hwnd == IntPtr.Zero) return;
            uint pid;
            uint thread = NativeMethods.GetWindowThreadProcessId(hwnd, out pid);
            if (thread == 0 || thread == currentThread || attached.Contains(thread)) return;
            if (NativeMethods.AttachThreadInput(currentThread, thread, true)) attached.Add(thread);
        }

        private static void Send(NativeMethods.INPUT[] inputs)
        {
            if (inputs.Length == 0) return;
            uint sent = NativeMethods.SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(NativeMethods.INPUT)));
            if (sent != inputs.Length)
                throw new NativeFailure("INPUT_BLOCKED", "Windows did not dispatch all input; the target may be elevated, on a secure desktop, or user input may have intervened");
        }

        private static void TrySend(NativeMethods.INPUT input)
        {
            try
            {
                NativeMethods.SendInput(1, new NativeMethods.INPUT[] { input }, Marshal.SizeOf(typeof(NativeMethods.INPUT)));
            }
            catch (Exception)
            {
            }
        }

        private static void ButtonFlags(string button, out uint down, out uint up)
        {
            switch (button)
            {
                case "left": down = NativeMethods.MOUSEEVENTF_LEFTDOWN; up = NativeMethods.MOUSEEVENTF_LEFTUP; return;
                case "right": down = NativeMethods.MOUSEEVENTF_RIGHTDOWN; up = NativeMethods.MOUSEEVENTF_RIGHTUP; return;
                case "middle": down = NativeMethods.MOUSEEVENTF_MIDDLEDOWN; up = NativeMethods.MOUSEEVENTF_MIDDLEUP; return;
                default: throw new NativeFailure("INVALID_ARGUMENT", "button must be left, right or middle");
            }
        }

        private static void ValidateScreenPoint(NativeMethods.POINT point)
        {
            NativeMethods.RECT desktop = DisplayService.VirtualDesktopRect();
            if (!IsPointInVirtualDesktop(point.X, point.Y, desktop.Left, desktop.Top,
                desktop.Right - desktop.Left, desktop.Bottom - desktop.Top))
                throw new NativeFailure("INVALID_ARGUMENT", "point is outside the virtual desktop");
        }

        private static NativeMethods.INPUT MouseEvent(uint flags, uint mouseData)
        {
            var input = new NativeMethods.INPUT { type = NativeMethods.INPUT_MOUSE };
            input.U.mi = new NativeMethods.MOUSEINPUT
            {
                dx = 0,
                dy = 0,
                mouseData = mouseData,
                dwFlags = flags,
                time = 0,
                dwExtraInfo = IntPtr.Zero
            };
            return input;
        }

        private static NativeMethods.INPUT MoveEvent(int screenX, int screenY)
        {
            NativeMethods.RECT desktop = DisplayService.VirtualDesktopRect();
            int left = desktop.Left;
            int top = desktop.Top;
            int width = desktop.Right - desktop.Left;
            int height = desktop.Bottom - desktop.Top;
            var input = new NativeMethods.INPUT { type = NativeMethods.INPUT_MOUSE };
            input.U.mi = new NativeMethods.MOUSEINPUT
            {
                dx = NormalizeAbsolute(screenX, left, width),
                dy = NormalizeAbsolute(screenY, top, height),
                mouseData = 0,
                dwFlags = NativeMethods.MOUSEEVENTF_MOVE | NativeMethods.MOUSEEVENTF_ABSOLUTE | NativeMethods.MOUSEEVENTF_VIRTUALDESK,
                time = 0,
                dwExtraInfo = IntPtr.Zero
            };
            return input;
        }

        private static NativeMethods.INPUT KeyEvent(ushort vk, bool extended, bool keyUp)
        {
            ushort scan = (ushort)(NativeMethods.MapVirtualKeyW(vk, NativeMethods.MAPVK_VK_TO_VSC) & 0xFF);
            uint flags = 0;
            if (extended) flags |= NativeMethods.KEYEVENTF_EXTENDEDKEY;
            if (keyUp) flags |= NativeMethods.KEYEVENTF_KEYUP;
            var input = new NativeMethods.INPUT { type = NativeMethods.INPUT_KEYBOARD };
            input.U.ki = new NativeMethods.KEYBDINPUT
            {
                wVk = vk,
                wScan = scan,
                dwFlags = flags,
                time = 0,
                dwExtraInfo = IntPtr.Zero
            };
            return input;
        }

        private static NativeMethods.INPUT UnicodeEvent(ushort codeUnit, bool keyUp)
        {
            uint flags = NativeMethods.KEYEVENTF_UNICODE | (keyUp ? NativeMethods.KEYEVENTF_KEYUP : 0);
            var input = new NativeMethods.INPUT { type = NativeMethods.INPUT_KEYBOARD };
            input.U.ki = new NativeMethods.KEYBDINPUT
            {
                wVk = 0,
                wScan = codeUnit,
                dwFlags = flags,
                time = 0,
                dwExtraInfo = IntPtr.Zero
            };
            return input;
        }

        private static string QuoteArgument(string argument)
        {
            string value = argument ?? string.Empty;
            if (value.Length > 0 && value.IndexOfAny(new char[] { ' ', '\t', '"', '\n', '\v' }) < 0)
                return value;
            var builder = new StringBuilder();
            builder.Append('"');
            int backslashes = 0;
            foreach (char c in value)
            {
                if (c == '\\')
                {
                    backslashes++;
                    continue;
                }
                if (c == '"')
                {
                    builder.Append('\\', backslashes * 2 + 1);
                    builder.Append('"');
                    backslashes = 0;
                    continue;
                }
                if (backslashes > 0)
                {
                    builder.Append('\\', backslashes);
                    backslashes = 0;
                }
                builder.Append(c);
            }
            if (backslashes > 0) builder.Append('\\', backslashes * 2);
            builder.Append('"');
            return builder.ToString();
        }
    }
}