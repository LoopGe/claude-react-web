// Minimal JSON reader/writer shared by the helper's framed protocol and its
// self-test. Kept dependency-free so the helper only needs the .NET Framework
// assemblies that ship with Windows.
using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;
using System.Text;

namespace Crw.Cua
{
    internal static class Json
    {
        private const int MaxDepth = 64;

        public static Dictionary<string, object> Map(params object[] items)
        {
            if (items.Length % 2 != 0) throw new ArgumentException("Map requires key/value pairs");
            var map = new Dictionary<string, object>(StringComparer.Ordinal);
            for (int i = 0; i < items.Length; i += 2)
            {
                var key = items[i] as string;
                if (key == null) throw new ArgumentException("Map keys must be strings");
                map[key] = items[i + 1];
            }
            return map;
        }

        public static List<object> List(params object[] items)
        {
            return new List<object>(items);
        }

        public static string Stringify(object value)
        {
            var sb = new StringBuilder();
            Write(sb, value, 0);
            return sb.ToString();
        }

        public static object Parse(string text)
        {
            if (text == null) throw new ArgumentNullException("text");
            var parser = new Parser(text);
            return parser.ParseDocument();
        }

        private static void Write(StringBuilder sb, object value, int depth)
        {
            if (depth > MaxDepth) throw new FormatException("JSON nesting is too deep");
            if (value == null) { sb.Append("null"); return; }
            if (value is bool) { sb.Append((bool)value ? "true" : "false"); return; }
            if (value is string) { WriteString(sb, (string)value); return; }
            if (value is int) { sb.Append(((int)value).ToString(CultureInfo.InvariantCulture)); return; }
            if (value is long) { sb.Append(((long)value).ToString(CultureInfo.InvariantCulture)); return; }
            if (value is uint) { sb.Append(((uint)value).ToString(CultureInfo.InvariantCulture)); return; }
            if (value is short) { sb.Append(((short)value).ToString(CultureInfo.InvariantCulture)); return; }
            if (value is byte) { sb.Append(((byte)value).ToString(CultureInfo.InvariantCulture)); return; }
            if (value is double) { WriteDouble(sb, (double)value); return; }
            if (value is float) { WriteDouble(sb, (double)(float)value); return; }
            if (value is decimal) { sb.Append(((decimal)value).ToString(CultureInfo.InvariantCulture)); return; }

            var stringDictionary = value as IDictionary<string, object>;
            if (stringDictionary != null)
            {
                sb.Append('{');
                bool first = true;
                foreach (var pair in stringDictionary)
                {
                    if (!first) sb.Append(',');
                    first = false;
                    WriteString(sb, pair.Key);
                    sb.Append(':');
                    Write(sb, pair.Value, depth + 1);
                }
                sb.Append('}');
                return;
            }

            var dictionary = value as IDictionary;
            if (dictionary != null)
            {
                sb.Append('{');
                bool first = true;
                foreach (DictionaryEntry entry in dictionary)
                {
                    if (!first) sb.Append(',');
                    first = false;
                    WriteString(sb, Convert.ToString(entry.Key, CultureInfo.InvariantCulture));
                    sb.Append(':');
                    Write(sb, entry.Value, depth + 1);
                }
                sb.Append('}');
                return;
            }

            var enumerable = value as IEnumerable;
            if (enumerable != null)
            {
                sb.Append('[');
                bool first = true;
                foreach (var item in enumerable)
                {
                    if (!first) sb.Append(',');
                    first = false;
                    Write(sb, item, depth + 1);
                }
                sb.Append(']');
                return;
            }

            throw new FormatException("Unsupported JSON value type: " + value.GetType().Name);
        }

        private static void WriteDouble(StringBuilder sb, double value)
        {
            if (double.IsNaN(value) || double.IsInfinity(value))
                throw new FormatException("Non-finite numbers cannot be serialized to JSON");
            if (value == Math.Floor(value) && Math.Abs(value) <= 9007199254740991d)
            {
                sb.Append(((long)value).ToString(CultureInfo.InvariantCulture));
                return;
            }
            sb.Append(value.ToString("R", CultureInfo.InvariantCulture));
        }

        private static void WriteString(StringBuilder sb, string value)
        {
            sb.Append('"');
            for (int i = 0; i < value.Length; i++)
            {
                char c = value[i];
                switch (c)
                {
                    case '"': sb.Append("\\\""); break;
                    case '\\': sb.Append("\\\\"); break;
                    case '\b': sb.Append("\\b"); break;
                    case '\f': sb.Append("\\f"); break;
                    case '\n': sb.Append("\\n"); break;
                    case '\r': sb.Append("\\r"); break;
                    case '\t': sb.Append("\\t"); break;
                    default:
                        if (c < 0x20 || char.IsSurrogate(c))
                        {
                            if (char.IsHighSurrogate(c) && i + 1 < value.Length && char.IsLowSurrogate(value[i + 1]))
                            {
                                sb.Append(c);
                                sb.Append(value[++i]);
                            }
                            else
                            {
                                // Escape lone surrogates so the serialized frame stays valid UTF-8.
                                sb.Append("\\u");
                                sb.Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
                            }
                        }
                        else
                        {
                            sb.Append(c);
                        }
                        break;
                }
            }
            sb.Append('"');
        }

        private sealed class Parser
        {
            private readonly string _text;
            private int _pos;
            private int _depth;

            public Parser(string text) { _text = text; }

            public object ParseDocument()
            {
                SkipWhitespace();
                object value = ParseValue();
                SkipWhitespace();
                if (_pos != _text.Length) throw Error("Unexpected trailing characters");
                return value;
            }

            private FormatException Error(string message)
            {
                return new FormatException("Invalid JSON at offset " + _pos.ToString(CultureInfo.InvariantCulture) + ": " + message);
            }

            private void SkipWhitespace()
            {
                while (_pos < _text.Length)
                {
                    char c = _text[_pos];
                    if (c == ' ' || c == '\t' || c == '\r' || c == '\n') _pos++;
                    else break;
                }
            }

            private object ParseValue()
            {
                if (_pos >= _text.Length) throw Error("Unexpected end of input");
                char c = _text[_pos];
                switch (c)
                {
                    case '{': return ParseObject();
                    case '[': return ParseArray();
                    case '"': return ParseString();
                    case 't': ExpectLiteral("true"); return true;
                    case 'f': ExpectLiteral("false"); return false;
                    case 'n': ExpectLiteral("null"); return null;
                    default:
                        if (c == '-' || (c >= '0' && c <= '9')) return ParseNumber();
                        throw Error("Unexpected character");
                }
            }

            private void ExpectLiteral(string literal)
            {
                if (_pos + literal.Length > _text.Length || string.CompareOrdinal(_text, _pos, literal, 0, literal.Length) != 0)
                    throw Error("Invalid literal");
                _pos += literal.Length;
            }

            private void Enter()
            {
                _depth++;
                if (_depth > MaxDepth) throw Error("Nesting is too deep");
            }

            private void Leave() { _depth--; }

            private object ParseObject()
            {
                Enter();
                _pos++; // {
                var map = new Dictionary<string, object>(StringComparer.Ordinal);
                SkipWhitespace();
                if (_pos < _text.Length && _text[_pos] == '}') { _pos++; Leave(); return map; }
                while (true)
                {
                    SkipWhitespace();
                    if (_pos >= _text.Length || _text[_pos] != '"') throw Error("Expected object key");
                    string key = ParseString();
                    SkipWhitespace();
                    if (_pos >= _text.Length || _text[_pos] != ':') throw Error("Expected ':'");
                    _pos++;
                    SkipWhitespace();
                    map[key] = ParseValue();
                    SkipWhitespace();
                    if (_pos >= _text.Length) throw Error("Unterminated object");
                    char next = _text[_pos++];
                    if (next == '}') break;
                    if (next != ',') throw Error("Expected ',' or '}'");
                }
                Leave();
                return map;
            }

            private object ParseArray()
            {
                Enter();
                _pos++; // [
                var list = new List<object>();
                SkipWhitespace();
                if (_pos < _text.Length && _text[_pos] == ']') { _pos++; Leave(); return list; }
                while (true)
                {
                    SkipWhitespace();
                    list.Add(ParseValue());
                    SkipWhitespace();
                    if (_pos >= _text.Length) throw Error("Unterminated array");
                    char next = _text[_pos++];
                    if (next == ']') break;
                    if (next != ',') throw Error("Expected ',' or ']'");
                }
                Leave();
                return list;
            }

            private string ParseString()
            {
                _pos++; // opening quote
                var sb = new StringBuilder();
                while (_pos < _text.Length)
                {
                    char c = _text[_pos++];
                    if (c == '"') return sb.ToString();
                    if (c == '\\')
                    {
                        if (_pos >= _text.Length) throw Error("Unterminated escape");
                        char escaped = _text[_pos++];
                        switch (escaped)
                        {
                            case '"': sb.Append('"'); break;
                            case '\\': sb.Append('\\'); break;
                            case '/': sb.Append('/'); break;
                            case 'b': sb.Append('\b'); break;
                            case 'f': sb.Append('\f'); break;
                            case 'n': sb.Append('\n'); break;
                            case 'r': sb.Append('\r'); break;
                            case 't': sb.Append('\t'); break;
                            case 'u': sb.Append(ParseHexChar()); break;
                            default: throw Error("Invalid escape");
                        }
                    }
                    else if (c < 0x20)
                    {
                        throw Error("Unescaped control character in string");
                    }
                    else
                    {
                        sb.Append(c);
                    }
                }
                throw Error("Unterminated string");
            }

            private char ParseHexChar()
            {
                if (_pos + 4 > _text.Length) throw Error("Truncated unicode escape");
                int code = 0;
                for (int i = 0; i < 4; i++)
                {
                    char c = _text[_pos++];
                    int digit;
                    if (c >= '0' && c <= '9') digit = c - '0';
                    else if (c >= 'a' && c <= 'f') digit = c - 'a' + 10;
                    else if (c >= 'A' && c <= 'F') digit = c - 'A' + 10;
                    else throw Error("Invalid unicode escape");
                    code = (code << 4) | digit;
                }
                return (char)code;
            }

            private object ParseNumber()
            {
                int start = _pos;
                if (_text[_pos] == '-') _pos++;
                if (_pos >= _text.Length) throw Error("Invalid number");
                if (_text[_pos] == '0') _pos++;
                else if (_text[_pos] >= '1' && _text[_pos] <= '9')
                {
                    while (_pos < _text.Length && _text[_pos] >= '0' && _text[_pos] <= '9') _pos++;
                }
                else throw Error("Invalid number");

                bool floating = false;
                if (_pos < _text.Length && _text[_pos] == '.')
                {
                    floating = true;
                    _pos++;
                    if (_pos >= _text.Length || _text[_pos] < '0' || _text[_pos] > '9') throw Error("Invalid number fraction");
                    while (_pos < _text.Length && _text[_pos] >= '0' && _text[_pos] <= '9') _pos++;
                }
                if (_pos < _text.Length && (_text[_pos] == 'e' || _text[_pos] == 'E'))
                {
                    floating = true;
                    _pos++;
                    if (_pos < _text.Length && (_text[_pos] == '+' || _text[_pos] == '-')) _pos++;
                    if (_pos >= _text.Length || _text[_pos] < '0' || _text[_pos] > '9') throw Error("Invalid number exponent");
                    while (_pos < _text.Length && _text[_pos] >= '0' && _text[_pos] <= '9') _pos++;
                }

                string token = _text.Substring(start, _pos - start);
                if (!floating)
                {
                    long integer;
                    if (long.TryParse(token, NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out integer))
                        return integer;
                }
                double value;
                if (!double.TryParse(token, NumberStyles.Float, CultureInfo.InvariantCulture, out value))
                    throw Error("Invalid number");
                if (double.IsNaN(value) || double.IsInfinity(value)) throw Error("Number out of range");
                return value;
            }
        }
    }
}