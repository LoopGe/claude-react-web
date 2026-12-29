using System;
using System.Collections.Generic;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Automation;
using System.Windows.Automation.Text;

namespace Crw.Cua
{
    internal static class AccessibilityActions
    {
        private static SnapshotElement ResolveElement(
            WindowRegistry registry,
            SnapshotStore snapshots,
            Dictionary<string, object> parameters,
            out ResolvedWindow window,
            out SnapshotRecord record,
            bool requireInputPermission)
        {
            string windowId = Arg.String(parameters, "windowId");
            string snapshotId = Arg.String(parameters, "snapshotId");
            string elementId = Arg.String(parameters, "elementId");
            window = registry.Resolve(windowId);
            if (requireInputPermission) InputService.RequireInputAllowed(window);
            SnapshotElement element = AccessibilityService.RequireElementForWindow(
                snapshots, snapshotId, elementId, windowId, out record);
            AccessibilityService.RequireGeometryUnchanged(record, window);
            return element;
        }

        public static Dictionary<string, object> InvokeElement(
            WindowRegistry registry,
            SnapshotStore snapshots,
            Dictionary<string, object> parameters,
            RequestContext context)
        {
            string windowId = Arg.String(parameters, "windowId");
            string snapshotId = Arg.String(parameters, "snapshotId");
            string elementId = Arg.String(parameters, "elementId");
            ResolvedWindow window = registry.Resolve(windowId);
            InputService.RequireInputAllowed(window);
            InputService.RequireNoBlockingModal(window);
            SnapshotRecord record;
            SnapshotElement element = AccessibilityService.RequireElementForWindow(
                snapshots, snapshotId, elementId, windowId, out record);
            AccessibilityService.RequireGeometryUnchanged(record, window);
            context.Check();
            try
            {
                object pattern;
                if (element.Element.TryGetCurrentPattern(InvokePattern.Pattern, out pattern))
                {
                    context.Check();
                    ((InvokePattern)pattern).Invoke();
                    return Json.Map("performed", "Invoke");
                }
                if (element.Element.TryGetCurrentPattern(TogglePattern.Pattern, out pattern))
                {
                    context.Check();
                    ((TogglePattern)pattern).Toggle();
                    return Json.Map("performed", "Toggle");
                }
                if (element.Element.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pattern))
                {
                    context.Check();
                    ((SelectionItemPattern)pattern).Select();
                    return Json.Map("performed", "SelectionItem");
                }
                if (element.Element.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out pattern))
                {
                    context.Check();
                    var expand = (ExpandCollapsePattern)pattern;
                    if (expand.Current.ExpandCollapseState == ExpandCollapseState.Expanded) expand.Collapse();
                    else expand.Expand();
                    return Json.Map("performed", "ExpandCollapse");
                }
                throw new NativeFailure("ELEMENT_NOT_INVOKABLE", "The control does not expose a default action");
            }
            catch (ElementNotAvailableException)
            {
                throw new NativeFailure("STALE_SNAPSHOT", "The element is no longer available; observe again");
            }
            catch (InvalidOperationException)
            {
                throw new NativeFailure("ELEMENT_NOT_INVOKABLE", "The control cannot perform that action in its current state; observe again");
            }
            catch (COMException error)
            {
                throw new NativeFailure("UIA_FAILED", "UI Automation could not complete the action (0x" + error.HResult.ToString("x8", CultureInfo.InvariantCulture) + ")");
            }
        }

        public static Dictionary<string, object> ListActions(
            WindowRegistry registry,
            SnapshotStore snapshots,
            Dictionary<string, object> parameters,
            RequestContext context)
        {
            ResolvedWindow window;
            SnapshotRecord record;
            SnapshotElement element = ResolveElement(registry, snapshots, parameters, out window, out record, false);
            context.Check();
            AutomationPattern[] supported;
            try
            {
                supported = element.Element.GetSupportedPatterns();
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
                throw new NativeFailure("UIA_FAILED", "UI Automation could not read the element actions (0x" + error.HResult.ToString("x8", CultureInfo.InvariantCulture) + ")");
            }
            var names = new HashSet<string>(StringComparer.Ordinal);
            if (supported != null)
            {
                foreach (AutomationPattern pattern in supported)
                {
                    if (pattern != null && pattern.ProgrammaticName != null) names.Add(pattern.ProgrammaticName);
                }
            }
            var actions = new List<object>();
            foreach (PatternActionSpec spec in PatternActions.Specs)
            {
                if (!names.Contains(spec.Pattern.ProgrammaticName)) continue;
                Dictionary<string, object> entry = Json.Map("name", spec.Name);
                if (spec.Schema != null) entry["schema"] = spec.Schema;
                actions.Add(entry);
            }
            return Json.Map("actions", actions);
        }

        public static Dictionary<string, object> PerformAction(
            WindowRegistry registry,
            SnapshotStore snapshots,
            Dictionary<string, object> parameters,
            RequestContext context)
        {
            ResolvedWindow window;
            SnapshotRecord record;
            SnapshotElement element = ResolveElement(registry, snapshots, parameters, out window, out record, true);
            InputService.RequireNoBlockingModal(window);
            string action = Arg.String(parameters, "action");
            PatternActionSpec spec = PatternActions.Find(action);
            if (spec == null)
                throw new NativeFailure(
                    "INVALID_ARGUMENT",
                    "Unknown action '" + action + "'; call cua_list_actions for the supported action names");
            Dictionary<string, object> argument = Arg.OptObject(parameters, "argument");
            Action<BasePattern> invoke = spec.Bind(argument);
            if (element.Password && spec.Name == "Value.SetValue")
                throw new NativeFailure("PERMISSION_DENIED", "Password fields cannot be set programmatically");
            context.Check();
            try
            {
                object patternValue;
                if (!element.Element.TryGetCurrentPattern(spec.Pattern, out patternValue))
                    throw new NativeFailure("UNSUPPORTED", "The control does not expose action " + action);
                context.Check();
                invoke((BasePattern)patternValue);
                return Json.Map("performed", action);
            }
            catch (ElementNotAvailableException)
            {
                throw new NativeFailure("STALE_SNAPSHOT", "The element is no longer available; observe again");
            }
            catch (InvalidOperationException)
            {
                throw new NativeFailure(
                    "UNSUPPORTED",
                    "The control could not complete " + action + " in its current state; read fresh state before further input");
            }
            catch (ArgumentException)
            {
                throw new NativeFailure(
                    "INVALID_ARGUMENT",
                    "The control rejected the argument for " + action + "; check its accepted values and read fresh state");
            }
            catch (COMException error)
            {
                throw new NativeFailure("UIA_FAILED", "UI Automation could not complete the action (0x" + error.HResult.ToString("x8", CultureInfo.InvariantCulture) + ")");
            }
        }

        public static Dictionary<string, object> SelectText(
            WindowRegistry registry,
            SnapshotStore snapshots,
            Dictionary<string, object> parameters,
            RequestContext context)
        {
            ResolvedWindow window;
            SnapshotRecord record;
            SnapshotElement element = ResolveElement(registry, snapshots, parameters, out window, out record, true);
            InputService.RequireNoBlockingModal(window);
            if (element.Password)
                throw new NativeFailure("PERMISSION_DENIED", "Password fields cannot be read or selected");
            string text = Arg.String(parameters, "text");
            if (text.Length == 0)
                throw new NativeFailure("INVALID_ARGUMENT", "text must not be empty");
            if (text.Length > 2000)
                throw new NativeFailure("INVALID_ARGUMENT", "text exceeds 2000 characters");
            string prefix = Arg.OptString(parameters, "prefix", null);
            string suffix = Arg.OptString(parameters, "suffix", null);
            if (prefix != null && prefix.Length > 500)
                throw new NativeFailure("INVALID_ARGUMENT", "prefix exceeds 500 characters");
            if (suffix != null && suffix.Length > 500)
                throw new NativeFailure("INVALID_ARGUMENT", "suffix exceeds 500 characters");
            string selectionType = Arg.OptString(parameters, "selectionType", "text");
            if (selectionType != "text" && selectionType != "cursor_before" && selectionType != "cursor_after")
                throw new NativeFailure("INVALID_ARGUMENT", "selectionType must be text, cursor_before or cursor_after");
            context.Check();
            try
            {
                object patternValue;
                if (!element.Element.TryGetCurrentPattern(TextPattern.Pattern, out patternValue))
                    throw new NativeFailure("UNSUPPORTED", "The control does not expose a text pattern");
                var pattern = (TextPattern)patternValue;
                if (pattern.SupportedTextSelection == SupportedTextSelection.None)
                    throw new NativeFailure("UNSUPPORTED", "The control does not support text selection");
                TextPatternRange document = pattern.DocumentRange;
                string documentText = document.GetText(MaxTextChars);
                int expectedStart = FindOccurrence(documentText, text, prefix, suffix);
                TextPatternRange selected = null;
                TextPatternRange search = document.Clone();
                while (true)
                {
                    context.Check();
                    TextPatternRange found = search.FindText(text, false, false);
                    if (found == null) break;
                    TextPatternRange before = document.Clone();
                    before.MoveEndpointByRange(TextPatternRangeEndpoint.End, found, TextPatternRangeEndpoint.Start);
                    if (before.GetText(MaxTextChars).Length == expectedStart)
                    {
                        selected = found;
                        break;
                    }
                    TextPatternRange oldStart = search.Clone();
                    search.MoveEndpointByRange(TextPatternRangeEndpoint.Start, found, TextPatternRangeEndpoint.Start);
                    search.MoveEndpointByUnit(TextPatternRangeEndpoint.Start, TextUnit.Character, 1);
                    if (search.CompareEndpoints(TextPatternRangeEndpoint.Start, oldStart, TextPatternRangeEndpoint.Start) <= 0) break;
                }
                if (selected == null || selected.GetText(MaxTextChars) != text)
                    throw new NativeFailure("SELECTION_CHANGED", "The control text changed; read fresh state before selecting");
                if (selectionType == "cursor_before")
                    selected.MoveEndpointByRange(TextPatternRangeEndpoint.End, selected, TextPatternRangeEndpoint.Start);
                else if (selectionType == "cursor_after")
                    selected.MoveEndpointByRange(TextPatternRangeEndpoint.Start, selected, TextPatternRangeEndpoint.End);
                context.Check();
                selected.Select();
                // TextPatternRange.Select() is asynchronous in some providers
                // (Chromium commits it to the renderer after returning, so the
                // first GetSelection still reports the previous selection).
                // Poll briefly before treating the mismatch as a lost selection.
                bool textSelection = selectionType == "text";
                bool retained = SelectionRetained(pattern, selected, text, textSelection);
                for (int attempt = 0; !retained && attempt < SelectionSettleAttempts; attempt++)
                {
                    context.Check();
                    Thread.Sleep(SelectionSettleIntervalMs);
                    retained = SelectionRetained(pattern, selected, text, textSelection);
                }
                if (!retained)
                    throw new NativeFailure("SELECTION_CHANGED", "The control did not retain the requested selection; read fresh state");
                return Json.Map("selected", true, "selectionType", selectionType);
            }
            catch (ElementNotAvailableException)
            {
                throw new NativeFailure("STALE_SNAPSHOT", "The element is no longer available; observe again");
            }
            catch (InvalidOperationException)
            {
                throw new NativeFailure("UNSUPPORTED", "The control cannot complete the selection in its current state; observe again");
            }
            catch (COMException error)
            {
                throw new NativeFailure("UIA_FAILED", "UI Automation could not select text (0x" + error.HResult.ToString("x8", CultureInfo.InvariantCulture) + ")");
            }
        }

        private const int SelectionSettleAttempts = 24;
        private const int SelectionSettleIntervalMs = 25;
        private const int MaxTextChars = 400000;

        // GetSelection() can briefly report the previous selection after
        // Select(), so callers poll this. Start endpoints compare reliably
        // across providers; Chromium's end endpoint can differ by one unit at
        // a paragraph boundary even for the range just selected, so text
        // selections are verified by content instead of by end endpoint.
        private static bool SelectionRetained(
            TextPattern pattern,
            TextPatternRange expected,
            string text,
            bool textSelection)
        {
            TextPatternRange[] actual = pattern.GetSelection();
            if (actual.Length != 1) return false;
            if (actual[0].CompareEndpoints(TextPatternRangeEndpoint.Start, expected, TextPatternRangeEndpoint.Start) != 0) return false;
            string actualText = actual[0].GetText(MaxTextChars);
            return textSelection ? actualText == text : actualText.Length == 0;
        }

        private static int FindOccurrence(string document, string text, string prefix, string suffix)
        {
            var matches = new List<int>();
            int index = 0;
            while (index <= document.Length - text.Length)
            {
                int found = document.IndexOf(text, index, StringComparison.Ordinal);
                if (found < 0) break;
                bool prefixOk = prefix == null || (found >= prefix.Length &&
                    string.CompareOrdinal(document, found - prefix.Length, prefix, 0, prefix.Length) == 0);
                bool suffixOk = suffix == null || (found + text.Length + suffix.Length <= document.Length &&
                    string.CompareOrdinal(document, found + text.Length, suffix, 0, suffix.Length) == 0);
                if (prefixOk && suffixOk) matches.Add(found);
                index = found + 1;
            }
            if (matches.Count == 1) return matches[0];
            if (matches.Count == 0)
                throw new NativeFailure(
                    "TEXT_NOT_FOUND",
                    "The text was not found in the control; read the accessibility tree again for the current text");
            throw new NativeFailure(
                "TEXT_NOT_FOUND",
                "The text occurs " + matches.Count.ToString(CultureInfo.InvariantCulture) +
                " times; pass prefix or suffix to disambiguate");
        }

        public static Dictionary<string, object> SetValue(
            WindowRegistry registry,
            SnapshotStore snapshots,
            Dictionary<string, object> parameters,
            RequestContext context)
        {
            string windowId = Arg.String(parameters, "windowId");
            string snapshotId = Arg.String(parameters, "snapshotId");
            string elementId = Arg.String(parameters, "elementId");
            object rawValue;
            if (!parameters.TryGetValue("value", out rawValue) || rawValue == null)
                throw new NativeFailure("INVALID_ARGUMENT", "value is required");
            string text;
            double? numeric = null;
            if (rawValue is string)
            {
                text = (string)rawValue;
                double parsed;
                if (double.TryParse(text, NumberStyles.Float, CultureInfo.InvariantCulture, out parsed) &&
                    !double.IsNaN(parsed) && !double.IsInfinity(parsed))
                    numeric = parsed;
            }
            else if (rawValue is long)
            {
                text = ((long)rawValue).ToString(CultureInfo.InvariantCulture);
                numeric = (long)rawValue;
            }
            else if (rawValue is double)
            {
                double number = (double)rawValue;
                if (double.IsNaN(number) || double.IsInfinity(number))
                    throw new NativeFailure("INVALID_ARGUMENT", "value must be a finite number");
                text = number.ToString(CultureInfo.InvariantCulture);
                numeric = number;
            }
            else
            {
                throw new NativeFailure("INVALID_ARGUMENT", "value must be a string or number");
            }
            if (text.Length > 10000)
                throw new NativeFailure("INVALID_ARGUMENT", "value exceeds 10000 characters");
            ResolvedWindow window = registry.Resolve(windowId);
            InputService.RequireInputAllowed(window);
            InputService.RequireNoBlockingModal(window);
            SnapshotRecord record;
            SnapshotElement element = AccessibilityService.RequireElementForWindow(
                snapshots, snapshotId, elementId, windowId, out record);
            AccessibilityService.RequireGeometryUnchanged(record, window);
            if (element.Password)
                throw new NativeFailure("PERMISSION_DENIED", "Password fields cannot be set programmatically");
            context.Check();
            try
            {
                object pattern;
                if (element.Element.TryGetCurrentPattern(ValuePattern.Pattern, out pattern))
                {
                    var valuePattern = (ValuePattern)pattern;
                    if (valuePattern.Current.IsReadOnly)
                        throw new NativeFailure("ELEMENT_NOT_INVOKABLE", "The control value is read-only");
                    context.Check();
                    valuePattern.SetValue(text);
                    return Json.Map("valueSet", true);
                }
                if (element.Element.TryGetCurrentPattern(RangeValuePattern.Pattern, out pattern))
                {
                    var range = (RangeValuePattern)pattern;
                    var current = range.Current;
                    if (current.IsReadOnly || !numeric.HasValue ||
                        numeric.Value < current.Minimum || numeric.Value > current.Maximum)
                        throw new NativeFailure("UNSUPPORTED", "The control cannot accept this value");
                    context.Check();
                    range.SetValue(numeric.Value);
                    return Json.Map("valueSet", true);
                }
                throw new NativeFailure("ELEMENT_NOT_INVOKABLE", "The control does not expose a settable value");
            }
            catch (ElementNotAvailableException)
            {
                throw new NativeFailure("STALE_SNAPSHOT", "The element is no longer available; observe again");
            }
            catch (InvalidOperationException)
            {
                throw new NativeFailure("ELEMENT_NOT_INVOKABLE", "The control cannot set a value in its current state; observe again");
            }
            catch (ArgumentException error)
            {
                throw new NativeFailure("INVALID_ARGUMENT", "The control rejected the value: " + error.Message);
            }
            catch (COMException error)
            {
                throw new NativeFailure("UIA_FAILED", "UI Automation could not set the value (0x" + error.HResult.ToString("x8", CultureInfo.InvariantCulture) + ")");
            }
        }
    }
}
