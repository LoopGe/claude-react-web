using System;
using System.Collections.Generic;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Windows.Automation;

namespace Crw.Cua
{
    internal static class AccessibilityActions
    {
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
            if (rawValue is string) text = (string)rawValue;
            else if (rawValue is long) text = ((long)rawValue).ToString(CultureInfo.InvariantCulture);
            else if (rawValue is double)
            {
                double number = (double)rawValue;
                if (double.IsNaN(number) || double.IsInfinity(number))
                    throw new NativeFailure("INVALID_ARGUMENT", "value must be a finite number");
                text = number.ToString(CultureInfo.InvariantCulture);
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
                if (!element.Element.TryGetCurrentPattern(ValuePattern.Pattern, out pattern))
                    throw new NativeFailure("ELEMENT_NOT_INVOKABLE", "The control does not expose a settable value");
                var valuePattern = (ValuePattern)pattern;
                if (valuePattern.Current.IsReadOnly)
                    throw new NativeFailure("ELEMENT_NOT_INVOKABLE", "The control value is read-only");
                context.Check();
                valuePattern.SetValue(text);
                return Json.Map("valueSet", true);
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