using System;
using System.Collections.Generic;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows;
using System.Windows.Automation;

namespace Crw.Cua
{
    internal sealed class SnapshotElement
    {
        public string ElementId;
        public string ParentId;
        public AutomationElement Element;
        public string Role;
        public string Name;
        public string Value;
        public string AutomationId;
        public string ClassName;
        public bool Password;
        public bool Enabled;
        public bool Focused;
        public bool Offscreen;
        public bool HasBounds;
        public int BoundsX;
        public int BoundsY;
        public int BoundsWidth;
        public int BoundsHeight;
        public double CenterX;
        public double CenterY;
        public bool CanInvoke;
        public bool CanToggle;
        public bool CanSelect;
        public bool CanExpand;
        public bool CanValue;
        public bool CanRangeValue;
        public bool CanScrollItem;
        public List<string> PatternNames;
    }

    internal sealed class SnapshotRecord
    {
        public string Id;
        public string WindowId;
        public int WindowLeft;
        public int WindowTop;
        public int WindowWidth;
        public int WindowHeight;
        public uint Dpi;
        public Dictionary<string, SnapshotElement> Elements = new Dictionary<string, SnapshotElement>(StringComparer.Ordinal);
    }

    internal sealed class SnapshotStore
    {
        private const int MaxSnapshots = 16;
        private readonly Dictionary<string, SnapshotRecord> _records = new Dictionary<string, SnapshotRecord>(StringComparer.Ordinal);
        private readonly List<string> _order = new List<string>();
        private long _nextId;

        public SnapshotRecord Create(string windowId, int width, int height, uint dpi)
        {
            string id = "s" + (++_nextId).ToString(CultureInfo.InvariantCulture);
            return new SnapshotRecord { Id = id, WindowId = windowId, WindowWidth = width, WindowHeight = height, Dpi = dpi };
        }

        public void Add(SnapshotRecord record)
        {
            _records[record.Id] = record;
            _order.Add(record.Id);
            while (_order.Count > MaxSnapshots)
            {
                string oldest = _order[0];
                _order.RemoveAt(0);
                _records.Remove(oldest);
            }
        }

        public SnapshotRecord Require(string snapshotId)
        {
            SnapshotRecord record;
            if (!_records.TryGetValue(snapshotId, out record))
                throw new NativeFailure("STALE_SNAPSHOT", "The snapshot is unknown or expired; observe the window again");
            Touch(snapshotId);
            return record;
        }

        private void Touch(string id)
        {
            if (_order.Remove(id)) _order.Add(id);
        }

        public SnapshotElement RequireElement(string snapshotId, string elementId, out SnapshotRecord record)
        {
            record = Require(snapshotId);
            SnapshotElement element;
            if (!record.Elements.TryGetValue(elementId, out element))
                throw new NativeFailure("ELEMENT_NOT_FOUND", "Use an elementId from the referenced snapshot");
            return element;
        }
    }

    internal sealed class TraversalState
    {
        public SnapshotRecord Record;
        public NativeMethods.RECT WindowBounds;
        public List<SnapshotElement> Nodes = new List<SnapshotElement>();
        public List<object> Serialized = new List<object>();
        public int MaxNodes;
        public int MaxDepth;
        public int ByteBudget;
        public int EstimatedBytes;
        public bool Truncated;
        public bool Unreadable;
        public bool Stopped;
    }

    internal static class AccessibilityService
    {
        private const int DefaultSnapshotByteBudget = 384 * 1024;
        private const int MaxNameChars = 300;
        private const int MaxValueChars = 2000;

        public static Dictionary<string, object> Observe(
            WindowRegistry registry,
            SnapshotStore snapshots,
            HelperLimits limits,
            Dictionary<string, object> parameters,
            RequestContext context)
        {
            string requestedWindowId = Arg.String(parameters, "windowId");
            int maxNodes = Arg.OptInt(parameters, "maxNodes", 500);
            if (maxNodes < 1) maxNodes = 1;
            if (maxNodes > 2000) maxNodes = 2000;
            int maxDepth = Arg.OptInt(parameters, "maxDepth", 12);
            if (maxDepth < 1) maxDepth = 1;
            if (maxDepth > 32) maxDepth = 32;

            ResolvedWindow window = registry.Resolve(requestedWindowId);
            DesktopSession.RequireInteractive();
            if (NativeMethods.IsIconic(window.Hwnd))
                throw new NativeFailure("WINDOW_MINIMIZED", "The window is minimized; restore it before observing");
            WindowGeometry before = WindowGeometry.Capture(window.Hwnd);
            string title = WindowService.Title(window.Hwnd);
            string windowId = WindowIds.Format(window.Entry.Id);

            var cache = CreateCacheRequest();
            AutomationElement root;
            try
            {
                root = AutomationElement.FromHandle(window.Hwnd).GetUpdatedCache(cache);
            }
            catch (ElementNotAvailableException)
            {
                throw new NativeFailure("STALE_SNAPSHOT", "The window's accessibility root disappeared; observe again");
            }
            catch (InvalidOperationException)
            {
                throw new NativeFailure("STALE_SNAPSHOT", "The window's accessibility root disappeared; observe again");
            }
            catch (COMException error)
            {
                throw new NativeFailure("UIA_FAILED", "UI Automation could not read the window (0x" + error.HResult.ToString("x8", CultureInfo.InvariantCulture) + ")");
            }

            long responseBudget = Math.Max(1024L, (long)limits.MaxResponseBytes - 8192L);
            int byteBudget = (int)Math.Min((long)DefaultSnapshotByteBudget, responseBudget);
            SnapshotRecord record = snapshots.Create(windowId, before.Width, before.Height, before.Dpi);
            record.WindowLeft = before.Bounds.Left;
            record.WindowTop = before.Bounds.Top;
            var state = new TraversalState
            {
                Record = record,
                WindowBounds = before.Bounds,
                MaxNodes = maxNodes,
                MaxDepth = maxDepth,
                ByteBudget = byteBudget
            };
            Walk(root, null, 0, cache, state, context);

            WindowGeometry after = WindowGeometry.Capture(window.Hwnd);
            if (!before.SameGeometry(after))
                throw new NativeFailure("WINDOW_CHANGED", "The window changed bounds or display scale while it was observed; observe again");
            snapshots.Add(state.Record);

            return Json.Map(
                "snapshotId", state.Record.Id,
                "windowId", windowId,
                "title", title,
                "bounds", Json.Map("x", before.Bounds.Left, "y", before.Bounds.Top, "width", before.Width, "height", before.Height),
                "width", before.Width,
                "height", before.Height,
                "truncated", state.Truncated,
                "hasUnreadableElements", state.Unreadable,
                "nodeCount", state.Nodes.Count,
                "elements", state.Serialized);
        }

        public static SnapshotElement RequireElementForWindow(
            SnapshotStore snapshots,
            string snapshotId,
            string elementId,
            string windowId,
            out SnapshotRecord record)
        {
            SnapshotElement element = snapshots.RequireElement(snapshotId, elementId, out record);
            if (record.WindowId != windowId)
                throw new NativeFailure("STALE_SNAPSHOT", "The element belongs to another window; observe again");
            return element;
        }

        public static void RequireGeometryUnchanged(SnapshotRecord record, ResolvedWindow window)
        {
            WindowGeometry geometry = WindowGeometry.Capture(window.Hwnd);
            if (geometry.Bounds.Left != record.WindowLeft || geometry.Bounds.Top != record.WindowTop ||
                geometry.Width != record.WindowWidth || geometry.Height != record.WindowHeight || geometry.Dpi != record.Dpi)
                throw new NativeFailure("WINDOW_CHANGED", "The window changed bounds or display scale since the snapshot; observe again");
        }

        private static CacheRequest CreateCacheRequest()
        {
            var cache = new CacheRequest { AutomationElementMode = AutomationElementMode.Full, TreeScope = TreeScope.Element };
            cache.Add(AutomationElement.ControlTypeProperty);
            cache.Add(AutomationElement.NameProperty);
            cache.Add(AutomationElement.AutomationIdProperty);
            cache.Add(AutomationElement.ClassNameProperty);
            cache.Add(AutomationElement.IsPasswordProperty);
            cache.Add(AutomationElement.IsEnabledProperty);
            cache.Add(AutomationElement.HasKeyboardFocusProperty);
            cache.Add(AutomationElement.IsOffscreenProperty);
            cache.Add(AutomationElement.BoundingRectangleProperty);
            cache.Add(AutomationElement.IsInvokePatternAvailableProperty);
            cache.Add(AutomationElement.IsTogglePatternAvailableProperty);
            cache.Add(AutomationElement.IsSelectionItemPatternAvailableProperty);
            cache.Add(AutomationElement.IsExpandCollapsePatternAvailableProperty);
            cache.Add(AutomationElement.IsValuePatternAvailableProperty);
            cache.Add(AutomationElement.IsRangeValuePatternAvailableProperty);
            cache.Add(AutomationElement.IsScrollItemPatternAvailableProperty);
            cache.Add(ValuePattern.ValueProperty);
            cache.Add(RangeValuePattern.ValueProperty);
            cache.Add(TogglePattern.ToggleStateProperty);
            return cache;
        }

        private static void Walk(
            AutomationElement element,
            string parentId,
            int depth,
            CacheRequest cache,
            TraversalState state,
            RequestContext context)
        {
            if (element == null || state.Stopped) return;
            context.Check();
            if (state.Nodes.Count >= state.MaxNodes)
            {
                state.Truncated = true;
                state.Stopped = true;
                return;
            }
            SnapshotElement node = ReadElement(element, state, context);
            if (node == null) return;
            int estimated = EstimateNodeBytes(node, parentId);
            if (state.EstimatedBytes + estimated > state.ByteBudget)
            {
                state.Truncated = true;
                state.Stopped = true;
                return;
            }
            string elementId = "e" + (state.Nodes.Count + 1).ToString(CultureInfo.InvariantCulture);
            node.ElementId = elementId;
            node.ParentId = parentId;
            state.Nodes.Add(node);
            state.Record.Elements[elementId] = node;
            state.Serialized.Add(SerializeNode(node));
            state.EstimatedBytes += estimated;

            if (depth >= state.MaxDepth)
            {
                if (SafeFirstChild(element, cache, state) != null) state.Truncated = true;
                return;
            }
            AutomationElement child = SafeFirstChild(element, cache, state);
            while (child != null)
            {
                Walk(child, elementId, depth + 1, cache, state, context);
                if (state.Stopped) return;
                child = SafeNextSibling(child, cache, state);
            }
        }

        private static SnapshotElement ReadElement(AutomationElement element, TraversalState state, RequestContext context)
        {
            try
            {
                context.Check();
                var type = Property(element, AutomationElement.ControlTypeProperty) as ControlType;
                string role = ControlTypeName(type);
                bool password = Flag(element, AutomationElement.IsPasswordProperty);
                bool canInvoke = Flag(element, AutomationElement.IsInvokePatternAvailableProperty);
                bool canToggle = Flag(element, AutomationElement.IsTogglePatternAvailableProperty);
                bool canSelect = Flag(element, AutomationElement.IsSelectionItemPatternAvailableProperty);
                bool canExpand = Flag(element, AutomationElement.IsExpandCollapsePatternAvailableProperty);
                bool canValue = Flag(element, AutomationElement.IsValuePatternAvailableProperty);
                bool canRangeValue = Flag(element, AutomationElement.IsRangeValuePatternAvailableProperty);
                bool canScrollItem = Flag(element, AutomationElement.IsScrollItemPatternAvailableProperty);
                var patterns = new List<string>();
                if (canInvoke) patterns.Add("Invoke");
                if (canToggle) patterns.Add("Toggle");
                if (canSelect) patterns.Add("SelectionItem");
                if (canExpand) patterns.Add("ExpandCollapse");
                if (canValue) patterns.Add("Value");
                if (canRangeValue) patterns.Add("RangeValue");
                if (canScrollItem) patterns.Add("ScrollItem");

                var node = new SnapshotElement
                {
                    Element = element,
                    Role = role,
                    Name = Truncate(Text(element, AutomationElement.NameProperty), MaxNameChars),
                    AutomationId = Truncate(Text(element, AutomationElement.AutomationIdProperty), 128),
                    ClassName = Truncate(Text(element, AutomationElement.ClassNameProperty), 128),
                    Password = password,
                    Enabled = Flag(element, AutomationElement.IsEnabledProperty),
                    Focused = Flag(element, AutomationElement.HasKeyboardFocusProperty),
                    Offscreen = Flag(element, AutomationElement.IsOffscreenProperty),
                    CanInvoke = canInvoke,
                    CanToggle = canToggle,
                    CanSelect = canSelect,
                    CanExpand = canExpand,
                    CanValue = canValue,
                    CanRangeValue = canRangeValue,
                    CanScrollItem = canScrollItem,
                    PatternNames = patterns
                };

                if (!password)
                {
                    string value = null;
                    if (canValue)
                    {
                        value = Property(element, ValuePattern.ValueProperty) as string;
                    }
                    else if (canRangeValue)
                    {
                        object raw = Property(element, RangeValuePattern.ValueProperty);
                        if (raw is double) value = ((double)raw).ToString("G", CultureInfo.InvariantCulture);
                    }
                    else if (canToggle)
                    {
                        object raw = Property(element, TogglePattern.ToggleStateProperty);
                        if (raw is ToggleState) value = raw.ToString();
                    }
                    if (!string.IsNullOrEmpty(value)) node.Value = Truncate(value, MaxValueChars);
                }

                object boundsValue = Property(element, AutomationElement.BoundingRectangleProperty);
                if (boundsValue is Rect)
                {
                    Rect rect = (Rect)boundsValue;
                    if (!rect.IsEmpty && rect.Width > 0 && rect.Height > 0 &&
                        !double.IsNaN(rect.X) && !double.IsNaN(rect.Y) &&
                        !double.IsInfinity(rect.X) && !double.IsInfinity(rect.Y) &&
                        !double.IsInfinity(rect.Width) && !double.IsInfinity(rect.Height))
                    {
                        node.HasBounds = true;
                        node.BoundsX = (int)Math.Round(rect.X - state.WindowBounds.Left);
                        node.BoundsY = (int)Math.Round(rect.Y - state.WindowBounds.Top);
                        node.BoundsWidth = (int)Math.Round(rect.Width);
                        node.BoundsHeight = (int)Math.Round(rect.Height);
                        node.CenterX = rect.X + rect.Width / 2 - state.WindowBounds.Left;
                        node.CenterY = rect.Y + rect.Height / 2 - state.WindowBounds.Top;
                    }
                }
                return node;
            }
            catch (ElementNotAvailableException) { state.Unreadable = true; return null; }
            catch (COMException) { state.Unreadable = true; return null; }
            catch (InvalidOperationException) { state.Unreadable = true; return null; }
        }

        private static Dictionary<string, object> SerializeNode(SnapshotElement node)
        {
            var map = Json.Map(
                "elementId", node.ElementId,
                "role", node.Role,
                "enabled", node.Enabled);
            if (node.ParentId != null) map["parentId"] = node.ParentId;
            if (node.Name.Length > 0) map["name"] = node.Name;
            if (node.AutomationId.Length > 0) map["automationId"] = node.AutomationId;
            if (node.ClassName.Length > 0) map["className"] = node.ClassName;
            if (node.Value != null) map["value"] = node.Value;
            if (node.Password) map["password"] = true;
            if (node.Focused) map["focused"] = true;
            if (node.Offscreen) map["offscreen"] = true;
            if (node.PatternNames.Count > 0) map["patterns"] = node.PatternNames;
            if (node.HasBounds)
            {
                map["bounds"] = Json.Map(
                    "x", node.BoundsX,
                    "y", node.BoundsY,
                    "width", node.BoundsWidth,
                    "height", node.BoundsHeight);
            }
            return map;
        }

        private static int EstimateNodeBytes(SnapshotElement node, string parentId)
        {
            int bytes = 160;
            bytes += Encoding.UTF8.GetByteCount(node.Role ?? string.Empty);
            bytes += Encoding.UTF8.GetByteCount(node.Name ?? string.Empty);
            bytes += Encoding.UTF8.GetByteCount(node.Value ?? string.Empty);
            bytes += Encoding.UTF8.GetByteCount(node.AutomationId ?? string.Empty);
            bytes += Encoding.UTF8.GetByteCount(node.ClassName ?? string.Empty);
            if (parentId != null) bytes += parentId.Length;
            return bytes;
        }

        private static AutomationElement SafeFirstChild(AutomationElement element, CacheRequest cache, TraversalState state)
        {
            try { return TreeWalker.ControlViewWalker.GetFirstChild(element, cache); }
            catch (ElementNotAvailableException) { state.Unreadable = true; return null; }
            catch (COMException) { state.Unreadable = true; return null; }
            catch (InvalidOperationException) { state.Unreadable = true; return null; }
        }

        private static AutomationElement SafeNextSibling(AutomationElement element, CacheRequest cache, TraversalState state)
        {
            try { return TreeWalker.ControlViewWalker.GetNextSibling(element, cache); }
            catch (ElementNotAvailableException) { state.Unreadable = true; return null; }
            catch (COMException) { state.Unreadable = true; return null; }
            catch (InvalidOperationException) { state.Unreadable = true; return null; }
        }

        private static object Property(AutomationElement element, AutomationProperty property)
        {
            return element.GetCachedPropertyValue(property, true);
        }

        private static bool Flag(AutomationElement element, AutomationProperty property)
        {
            object value = Property(element, property);
            return value is bool && (bool)value;
        }

        private static string Text(AutomationElement element, AutomationProperty property)
        {
            return Property(element, property) as string ?? string.Empty;
        }

        private static string ControlTypeName(ControlType type)
        {
            if (type == null) return "Unknown";
            string name = type.ProgrammaticName;
            const string prefix = "ControlType.";
            if (name != null && name.StartsWith(prefix, StringComparison.Ordinal))
                return name.Substring(prefix.Length);
            return name ?? "Unknown";
        }

        private static string Truncate(string value, int max)
        {
            if (value == null) return string.Empty;
            if (value.Length <= max) return value;
            int cut = max;
            if (cut > 0 && char.IsHighSurrogate(value[cut - 1])) cut--;
            return value.Substring(0, cut) + "...";
        }
    }
}