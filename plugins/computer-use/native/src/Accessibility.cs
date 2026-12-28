using System;
using System.Collections.Generic;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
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
        /** UIA RuntimeId joined with '/', used to match elements across
         *  observations for show_diff. Null when the provider reports none. */
        public string RuntimeId;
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
        public MonitorInfo Monitor;
        public double UiaScale = 1.0;
        public int MaxNodes;
        public int MaxDepth;
        public bool Truncated;
        public bool Unreadable;
        public List<SnapshotElement> Order = new List<SnapshotElement>();
        public Dictionary<string, SnapshotElement> Elements = new Dictionary<string, SnapshotElement>(StringComparer.Ordinal);

        public WindowGeometry ToGeometry()
        {
            return new WindowGeometry
            {
                Bounds = new NativeMethods.RECT
                {
                    Left = WindowLeft,
                    Top = WindowTop,
                    Right = WindowLeft + WindowWidth,
                    Bottom = WindowTop + WindowHeight
                },
                Width = WindowWidth,
                Height = WindowHeight,
                Dpi = Dpi,
                Monitor = Monitor
            };
        }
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

        public SnapshotRecord Create(string windowId, WindowGeometry geometry)
        {
            SnapshotRecord record = Create(windowId, geometry.Width, geometry.Height, geometry.Dpi);
            record.WindowLeft = geometry.Bounds.Left;
            record.WindowTop = geometry.Bounds.Top;
            record.Monitor = geometry.Monitor;
            return record;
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

        /** Look up a retained snapshot without throwing (diff baselines). */
        public SnapshotRecord Find(string snapshotId)
        {
            if (string.IsNullOrEmpty(snapshotId)) return null;
            SnapshotRecord record;
            return _records.TryGetValue(snapshotId, out record) ? record : null;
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
        public double UiaScale = 1.0;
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
            bool showDiff = Arg.OptBool(parameters, "showDiff", false);
            string baselineId = Arg.OptString(parameters, "baselineSnapshotId", null);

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
            SnapshotRecord record = snapshots.Create(windowId, before);
            record.WindowLeft = before.Bounds.Left;
            record.WindowTop = before.Bounds.Top;
            double uiaScale = ResolveUiaScale(root, before, window.Hwnd);
            record.UiaScale = uiaScale;
            var state = new TraversalState
            {
                Record = record,
                WindowBounds = before.Bounds,
                MaxNodes = maxNodes,
                MaxDepth = maxDepth,
                ByteBudget = byteBudget,
                UiaScale = uiaScale
            };
            Walk(root, null, 0, cache, state, context);

            WindowGeometry after = WindowGeometry.Capture(window.Hwnd);
            WindowGeometry.RequireUnchanged(before, after, GeometryContext.Observed);
            record.MaxNodes = maxNodes;
            record.MaxDepth = maxDepth;
            record.Truncated = state.Truncated;
            record.Unreadable = state.Unreadable;
            Dictionary<string, object> diffInfo = null;
            List<object> outputElements = state.Serialized;
            if (showDiff)
            {
                SnapshotRecord baseline = snapshots.Find(baselineId);
                string unavailable = DiffUnavailable(baseline, record, windowId, maxNodes, maxDepth, state);
                if (unavailable != null)
                {
                    diffInfo = Json.Map("full", true, "reason", unavailable);
                }
                else
                {
                    SnapshotDiffResult diff = SnapshotDiff.Compute(baseline, state);
                    diffInfo = diff.ToJson(baseline.Id);
                    outputElements = diff.Serialized;
                }
            }
            snapshots.Add(state.Record);
            List<object> projected;
            int matchedCount;
            try
            {
                projected = ApplyQuery(outputElements, parameters, out matchedCount);
            }
            catch (NativeFailure) { throw; }
            catch (Exception)
            {
                throw new NativeFailure("INVALID_ARGUMENT", "query is invalid");
            }

            Dictionary<string, object> response = Json.Map(
                "snapshotId", state.Record.Id,
                "windowId", windowId,
                "title", title,
                "bounds", Json.Map("x", before.Bounds.Left, "y", before.Bounds.Top, "width", before.Width, "height", before.Height),
                "width", before.Width,
                "height", before.Height,
                "dpi", before.Dpi,
                "monitor", before.Monitor != null ? before.Monitor.ToJson() : null,
                "truncated", state.Truncated,
                "hasUnreadableElements", state.Unreadable,
                "nodeCount", state.Nodes.Count,
                "matchedCount", matchedCount,
                "elements", projected);
            if (diffInfo != null) response["diff"] = diffInfo;
            return response;
        }

        private static string DiffUnavailable(
            SnapshotRecord baseline,
            SnapshotRecord current,
            string windowId,
            int maxNodes,
            int maxDepth,
            TraversalState state)
        {
            if (baseline == null) return "NO_BASELINE";
            if (baseline.WindowId != windowId) return "WINDOW_CHANGED";
            if (baseline.WindowLeft != current.WindowLeft || baseline.WindowTop != current.WindowTop ||
                baseline.WindowWidth != current.WindowWidth || baseline.WindowHeight != current.WindowHeight ||
                baseline.Dpi != current.Dpi)
                return "WINDOW_CHANGED";
            if (baseline.MaxNodes != maxNodes || baseline.MaxDepth != maxDepth) return "OPTIONS_CHANGED";
            if (baseline.Truncated || state.Truncated) return "TRUNCATED";
            if (baseline.Unreadable || state.Unreadable) return "UNREADABLE";
            return null;
        }

        // UIA normally reports physical screen pixels to a PerMonitorV2 client.
        // If the target's DPI awareness indicates virtualized coordinates and
        // the window's root bounds confirm it, elements are scaled back to
        // physical pixels before bounds are computed or clicks are resolved.
        private static double ResolveUiaScale(AutomationElement root, WindowGeometry geometry, IntPtr hwnd)
        {
            try
            {
                int awareness = DisplayService.WindowDpiAwareness(hwnd);
                if (awareness != DisplayService.DpiAwarenessUnaware &&
                    awareness != DisplayService.DpiAwarenessSystemAware)
                    return 1.0;
                object rootBounds = root.GetCachedPropertyValue(AutomationElement.BoundingRectangleProperty, true);
                if (!(rootBounds is Rect)) return 1.0;
                Rect rect = (Rect)rootBounds;
                if (rect.IsEmpty || rect.Width <= 0 || rect.Height <= 0 ||
                    double.IsNaN(rect.X) || double.IsNaN(rect.Y) ||
                    double.IsNaN(rect.Width) || double.IsNaN(rect.Height) ||
                    double.IsInfinity(rect.X) || double.IsInfinity(rect.Y) ||
                    double.IsInfinity(rect.Width) || double.IsInfinity(rect.Height))
                    return 1.0;
                return UiaCoordinates.ResolveScale(geometry.Bounds, true, rect.X, rect.Y, rect.Width, rect.Height,
                    awareness, geometry.Dpi, DisplayService.SystemDpi());
            }
            catch (ElementNotAvailableException)
            {
                return 1.0;
            }
            catch (InvalidOperationException)
            {
                return 1.0;
            }
            catch (COMException)
            {
                return 1.0;
            }
        }

        private static List<object> ApplyQuery(List<object> elements, Dictionary<string, object> parameters, out int matchedCount)
        {
            matchedCount = 0;
            var result = new List<object>();
            object rawQuery;
            Dictionary<string, object> query = null;
            if (parameters.TryGetValue("query", out rawQuery) && rawQuery != null)
            {
                query = rawQuery as Dictionary<string, object>;
                if (query == null) throw new NativeFailure("INVALID_ARGUMENT", "query must be an object");
            }
            List<object> where = null;
            if (query != null && query.ContainsKey("where") && query["where"] != null)
            {
                where = query["where"] as List<object>;
                if (where == null) throw new NativeFailure("INVALID_ARGUMENT", "query.where must be an array");
            }
            foreach (object item in elements)
            {
                var map = item as Dictionary<string, object>;
                if (map == null) continue;
                if (where != null && !MatchesAll(map, where)) continue;
                result.Add(map);
            }
            if (query != null && query.ContainsKey("orderBy") && query["orderBy"] != null)
            {
                var order = query["orderBy"] as Dictionary<string, object>;
                if (order == null) throw new NativeFailure("INVALID_ARGUMENT", "query.orderBy must be an object");
                string field = Arg.String(order, "field");
                bool desc = Arg.OptBool(order, "desc", false);
                var indexed = new List<KeyValuePair<int, Dictionary<string, object>>>();
                for (int i = 0; i < result.Count; i++)
                    indexed.Add(new KeyValuePair<int, Dictionary<string, object>>(i, (Dictionary<string, object>)result[i]));
                indexed.Sort(delegate(KeyValuePair<int, Dictionary<string, object>> a, KeyValuePair<int, Dictionary<string, object>> b)
                {
                    int cmp = CompareValues(FieldValue(a.Value, field), FieldValue(b.Value, field));
                    if (cmp == 0) return a.Key - b.Key;
                    return desc ? -cmp : cmp;
                });
                result.Clear();
                foreach (var pair in indexed) result.Add(pair.Value);
            }
            matchedCount = result.Count;
            int offset = query == null ? 0 : Arg.OptInt(query, "offset", 0);
            int limit = query == null ? -1 : Arg.OptInt(query, "limit", -1);
            if (offset < 0) offset = 0;
            var sliced = new List<object>();
            for (int i = offset; i < result.Count && (limit < 0 || sliced.Count < limit); i++) sliced.Add(result[i]);
            return ApplyProjection(sliced, parameters);
        }

        private static List<object> ApplyProjection(List<object> elements, Dictionary<string, object> parameters)
        {
            List<object> fields = null;
            object rawFields;
            if (parameters.TryGetValue("fields", out rawFields) && rawFields != null)
            {
                fields = rawFields as List<object>;
                if (fields == null) throw new NativeFailure("INVALID_ARGUMENT", "fields must be an array");
            }
            string detail = Arg.OptString(parameters, "detail", "default");
            if (detail != "default" && detail != "full" && detail != "minimal")
                throw new NativeFailure("INVALID_ARGUMENT", "detail must be minimal, default or full");
            if (fields == null && detail == "default") return elements;
            var fieldSet = new HashSet<string>(StringComparer.Ordinal);
            fieldSet.Add("elementId");
            if (fields != null)
            {
                foreach (object item in fields)
                {
                    var field = item as string;
                    if (string.IsNullOrEmpty(field)) throw new NativeFailure("INVALID_ARGUMENT", "fields must contain strings");
                    int dot = field.IndexOf('.');
                    fieldSet.Add(dot > 0 ? field.Substring(0, dot) : field);
                }
            }
            else if (detail == "minimal")
            {
                fieldSet.Add("parentId"); fieldSet.Add("role"); fieldSet.Add("name"); fieldSet.Add("password");
            }
            else
            {
                return elements;
            }
            var projected = new List<object>();
            foreach (object item in elements)
            {
                var map = item as Dictionary<string, object>;
                if (map == null) continue;
                var output = new Dictionary<string, object>(StringComparer.Ordinal);
                foreach (string field in fieldSet)
                {
                    object value;
                    if (map.TryGetValue(field, out value)) output[field] = value;
                }
                projected.Add(output);
            }
            return projected;
        }

        private static bool MatchesAll(Dictionary<string, object> map, List<object> where)
        {
            foreach (object item in where)
            {
                var condition = item as Dictionary<string, object>;
                if (condition == null) throw new NativeFailure("INVALID_ARGUMENT", "where conditions must be objects");
                string field = Arg.String(condition, "field");
                string op = Arg.String(condition, "op");
                object expected;
                condition.TryGetValue("value", out expected);
                if (!MatchesCondition(FieldValue(map, field), op, expected))
                    return false;
            }
            return true;
        }

        private static bool MatchesCondition(object actual, string op, object expected)
        {
            var list = actual as List<object>;
            switch (op)
            {
                case "eq": return ContainsValue(actual, expected);
                case "ne": return !ContainsValue(actual, expected);
                case "in":
                {
                    var wanted = expected as List<object>;
                    if (wanted == null) return false;
                    var values = list ?? new List<object> { actual };
                    foreach (object value in values)
                        foreach (object candidate in wanted)
                            if (ScalarEquals(value, candidate)) return true;
                    return false;
                }
                case "contains":
                {
                    var text = actual as string;
                    var needle = expected as string;
                    if (text != null && needle != null) return text.IndexOf(needle, StringComparison.Ordinal) >= 0;
                    if (list != null) return ContainsValue(list, expected);
                    return false;
                }
                case "startsWith":
                {
                    var text = actual as string;
                    var prefix = expected as string;
                    return text != null && prefix != null && text.StartsWith(prefix, StringComparison.Ordinal);
                }
                case "matches":
                {
                    var text = actual as string;
                    var pattern = expected as string;
                    return text != null && pattern != null && Regex.IsMatch(text, pattern, RegexOptions.IgnoreCase);
                }
                default: throw new NativeFailure("INVALID_ARGUMENT", "unknown query operator");
            }
        }

        private static bool ContainsValue(object actual, object expected)
        {
            var list = actual as List<object>;
            if (list != null)
            {
                foreach (object item in list) if (ScalarEquals(item, expected)) return true;
                return false;
            }
            return ScalarEquals(actual, expected);
        }

        private static bool ScalarEquals(object a, object b)
        {
            if (a == null || b == null) return a == null && b == null;
            double left, right;
            if (Arg.TryNumber(a, out left) && Arg.TryNumber(b, out right)) return left == right;
            return object.Equals(a, b);
        }

        private static int CompareValues(object a, object b)
        {
            if (object.Equals(a, b)) return 0;
            if (a == null) return 1;
            if (b == null) return -1;
            double left, right;
            if (Arg.TryNumber(a, out left) && Arg.TryNumber(b, out right)) return left.CompareTo(right);
            return string.CompareOrdinal(Convert.ToString(a, CultureInfo.InvariantCulture), Convert.ToString(b, CultureInfo.InvariantCulture));
        }

        private static object FieldValue(Dictionary<string, object> map, string field)
        {
            object current = map;
            string[] parts = field.Split('.');
            foreach (string part in parts)
            {
                var dict = current as Dictionary<string, object>;
                if (dict == null || !dict.TryGetValue(part, out current)) return null;
            }
            return current;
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
            WindowGeometry.RequireUnchanged(record.ToGeometry(), geometry, GeometryContext.Observation);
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
            cache.Add(AutomationElement.RuntimeIdProperty);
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
            state.Record.Order.Add(node);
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

                try
                {
                    object runtimeValue = Property(element, AutomationElement.RuntimeIdProperty);
                    int[] runtimeParts = runtimeValue as int[];
                    if (runtimeParts != null && runtimeParts.Length > 0)
                    {
                        var runtimeText = new StringBuilder();
                        for (int i = 0; i < runtimeParts.Length; i++)
                        {
                            if (i > 0) runtimeText.Append('/');
                            runtimeText.Append(runtimeParts[i].ToString(CultureInfo.InvariantCulture));
                        }
                        node.RuntimeId = runtimeText.ToString();
                    }
                }
                catch (ElementNotAvailableException) { }
                catch (InvalidOperationException) { }
                catch (COMException) { }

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
                        double physicalX, physicalY, physicalWidth, physicalHeight;
                        UiaCoordinates.ToPhysical(rect.X, rect.Y, rect.Width, rect.Height, state.UiaScale,
                            out physicalX, out physicalY, out physicalWidth, out physicalHeight);
                        node.HasBounds = true;
                        node.BoundsX = (int)Math.Round(physicalX - state.WindowBounds.Left);
                        node.BoundsY = (int)Math.Round(physicalY - state.WindowBounds.Top);
                        node.BoundsWidth = (int)Math.Round(physicalWidth);
                        node.BoundsHeight = (int)Math.Round(physicalHeight);
                        node.CenterX = physicalX + physicalWidth / 2 - state.WindowBounds.Left;
                        node.CenterY = physicalY + physicalHeight / 2 - state.WindowBounds.Top;
                    }
                }
                return node;
            }
            catch (ElementNotAvailableException) { state.Unreadable = true; return null; }
            catch (COMException) { state.Unreadable = true; return null; }
            catch (InvalidOperationException) { state.Unreadable = true; return null; }
        }

        internal static Dictionary<string, object> SerializeNode(SnapshotElement node)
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