using System;
using System.Collections.Generic;
using System.Globalization;
using System.Windows.Automation;

namespace Crw.Cua
{
    internal sealed class PatternActionSpec
    {
        public string Name;
        public AutomationPattern Pattern;
        public Dictionary<string, object> Schema;
        public Func<Dictionary<string, object>, Action<BasePattern>> Bind;
    }

    // Named UI Automation actions exposed through listActions / performAction.
    // cua_invoke remains the default-action shortcut; this table covers the
    // explicit pattern methods (selection, expand/collapse, range, scroll).
    internal static class PatternActions
    {
        public static readonly PatternActionSpec[] Specs = new PatternActionSpec[]
        {
            NoArg("Invoke.Invoke", InvokePattern.Pattern, delegate(BasePattern p) { ((InvokePattern)p).Invoke(); }),
            NoArg("Toggle.Toggle", TogglePattern.Pattern, delegate(BasePattern p) { ((TogglePattern)p).Toggle(); }),
            NoArg("SelectionItem.Select", SelectionItemPattern.Pattern, delegate(BasePattern p) { ((SelectionItemPattern)p).Select(); }),
            NoArg("SelectionItem.AddToSelection", SelectionItemPattern.Pattern, delegate(BasePattern p) { ((SelectionItemPattern)p).AddToSelection(); }),
            NoArg("SelectionItem.RemoveFromSelection", SelectionItemPattern.Pattern, delegate(BasePattern p) { ((SelectionItemPattern)p).RemoveFromSelection(); }),
            NoArg("ExpandCollapse.Expand", ExpandCollapsePattern.Pattern, delegate(BasePattern p) { ((ExpandCollapsePattern)p).Expand(); }),
            NoArg("ExpandCollapse.Collapse", ExpandCollapsePattern.Pattern, delegate(BasePattern p) { ((ExpandCollapsePattern)p).Collapse(); }),
            NoArg("ScrollItem.ScrollIntoView", ScrollItemPattern.Pattern, delegate(BasePattern p) { ((ScrollItemPattern)p).ScrollIntoView(); }),
            new PatternActionSpec
            {
                Name = "Value.SetValue",
                Pattern = ValuePattern.Pattern,
                Schema = RequiredSchema(Json.Map("value", Json.Map("type", Json.List("string", "number"))), "value"),
                Bind = delegate(Dictionary<string, object> argument)
                {
                    string text = ValueText(RequireArgument(argument, "Value.SetValue", "value"));
                    if (text.Length > 10000)
                        throw new NativeFailure("INVALID_ARGUMENT", "argument.value exceeds 10000 characters");
                    return delegate(BasePattern p)
                    {
                        var valuePattern = (ValuePattern)p;
                        if (valuePattern.Current.IsReadOnly)
                            throw new NativeFailure("UNSUPPORTED", "The control value is read-only");
                        valuePattern.SetValue(text);
                    };
                }
            },
            new PatternActionSpec
            {
                Name = "RangeValue.SetValue",
                Pattern = RangeValuePattern.Pattern,
                Schema = RequiredSchema(Json.Map("value", Json.Map("type", "number")), "value"),
                Bind = delegate(Dictionary<string, object> argument)
                {
                    double number = ValueNumber(RequireArgument(argument, "RangeValue.SetValue", "value"));
                    return delegate(BasePattern p)
                    {
                        var range = (RangeValuePattern)p;
                        var current = range.Current;
                        if (current.IsReadOnly || number < current.Minimum || number > current.Maximum)
                            throw new NativeFailure("UNSUPPORTED", "The control cannot accept this value");
                        range.SetValue(number);
                    };
                }
            },
            new PatternActionSpec
            {
                Name = "Scroll.SetScrollPercent",
                Pattern = ScrollPattern.Pattern,
                Schema = RequiredSchema(
                    Json.Map(
                        "horizontalPercent", Json.Map("type", "number"),
                        "verticalPercent", Json.Map("type", "number")),
                    "horizontalPercent", "verticalPercent"),
                Bind = delegate(Dictionary<string, object> argument)
                {
                    double horizontal = ScrollPercent(RequireArgument(argument, "Scroll.SetScrollPercent", "horizontalPercent"));
                    double vertical = ScrollPercent(RequireArgument(argument, "Scroll.SetScrollPercent", "verticalPercent"));
                    return delegate(BasePattern p)
                    {
                        ((ScrollPattern)p).SetScrollPercent(horizontal, vertical);
                    };
                }
            },
            new PatternActionSpec
            {
                Name = "Scroll.Scroll",
                Pattern = ScrollPattern.Pattern,
                Schema = RequiredSchema(
                    Json.Map(
                        "horizontalAmount", Json.Map("type", "string", "enum", Json.List("NoAmount", "SmallIncrement", "LargeIncrement", "SmallDecrement", "LargeDecrement")),
                        "verticalAmount", Json.Map("type", "string", "enum", Json.List("NoAmount", "SmallIncrement", "LargeIncrement", "SmallDecrement", "LargeDecrement"))),
                    "horizontalAmount", "verticalAmount"),
                Bind = delegate(Dictionary<string, object> argument)
                {
                    ScrollAmount horizontal = ScrollAmountOf(RequireArgument(argument, "Scroll.Scroll", "horizontalAmount"), "horizontalAmount");
                    ScrollAmount vertical = ScrollAmountOf(RequireArgument(argument, "Scroll.Scroll", "verticalAmount"), "verticalAmount");
                    return delegate(BasePattern p)
                    {
                        ((ScrollPattern)p).Scroll(horizontal, vertical);
                    };
                }
            }
        };

        public static PatternActionSpec Find(string action)
        {
            foreach (PatternActionSpec spec in Specs)
            {
                if (spec.Name == action) return spec;
            }
            return null;
        }

        private static PatternActionSpec NoArg(string name, AutomationPattern pattern, Action<BasePattern> invoke)
        {
            return new PatternActionSpec
            {
                Name = name,
                Pattern = pattern,
                Schema = null,
                Bind = delegate(Dictionary<string, object> argument)
                {
                    if (argument != null && argument.Count > 0)
                        throw new NativeFailure("INVALID_ARGUMENT", name + " takes no argument");
                    return invoke;
                }
            };
        }

        private static Dictionary<string, object> RequiredSchema(Dictionary<string, object> properties, params string[] required)
        {
            var requiredList = new List<object>();
            foreach (string name in required) requiredList.Add(name);
            return Json.Map(
                "type", "object",
                "properties", properties,
                "required", requiredList,
                "additionalProperties", false);
        }

        private static object RequireArgument(Dictionary<string, object> argument, string action, string field)
        {
            if (argument == null)
                throw new NativeFailure("INVALID_ARGUMENT", action + " requires argument." + field);
            object value;
            if (!argument.TryGetValue(field, out value) || value == null)
                throw new NativeFailure("INVALID_ARGUMENT", action + " requires argument." + field);
            return value;
        }

        private static string ValueText(object value)
        {
            if (value is string) return (string)value;
            long integer;
            if (Arg.TryLong(value, out integer)) return integer.ToString(CultureInfo.InvariantCulture);
            double number;
            if (Arg.TryNumber(value, out number)) return number.ToString("G", CultureInfo.InvariantCulture);
            throw new NativeFailure("INVALID_ARGUMENT", "argument.value must be a string or a finite number");
        }

        private static double ValueNumber(object value)
        {
            if (value is string)
            {
                double parsed;
                if (double.TryParse((string)value, NumberStyles.Float, CultureInfo.InvariantCulture, out parsed) &&
                    !double.IsNaN(parsed) && !double.IsInfinity(parsed))
                    return parsed;
                throw new NativeFailure("INVALID_ARGUMENT", "argument.value must be a finite number");
            }
            double number;
            if (Arg.TryNumber(value, out number)) return number;
            throw new NativeFailure("INVALID_ARGUMENT", "argument.value must be a finite number");
        }

        private static double ScrollPercent(object value)
        {
            double number;
            if (!Arg.TryNumber(value, out number))
                throw new NativeFailure("INVALID_ARGUMENT", "Scroll.SetScrollPercent percentages must be numbers");
            if (number != ScrollPattern.NoScroll && (number < 0 || number > 100))
                throw new NativeFailure("INVALID_ARGUMENT", "Scroll percent must be 0 to 100, or -1 to leave that axis unchanged");
            return number;
        }

        private static ScrollAmount ScrollAmountOf(object value, string field)
        {
            string text = value as string;
            if (text == null)
                throw new NativeFailure("INVALID_ARGUMENT", "Scroll.Scroll." + field + " must be a string");
            switch (text)
            {
                case "NoAmount": return ScrollAmount.NoAmount;
                case "SmallIncrement": return ScrollAmount.SmallIncrement;
                case "LargeIncrement": return ScrollAmount.LargeIncrement;
                case "SmallDecrement": return ScrollAmount.SmallDecrement;
                case "LargeDecrement": return ScrollAmount.LargeDecrement;
                default:
                    throw new NativeFailure(
                        "INVALID_ARGUMENT",
                        field + " must be NoAmount, SmallIncrement, LargeIncrement, SmallDecrement or LargeDecrement");
            }
        }
    }
}
