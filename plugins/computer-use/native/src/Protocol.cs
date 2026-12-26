using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text;
using System.Threading;

namespace Crw.Cua
{
    internal sealed class NativeFailure : Exception
    {
        public string Code { get; private set; }
        // Optional machine-readable error payload (e.g. OWNED_MODAL_OPEN
        // carries { popupWindowId }). Emitted only when non-null/non-empty.
        public Dictionary<string, object> Details { get; private set; }

        public NativeFailure(string code, string message) : base(message)
        {
            Code = code;
        }

        public NativeFailure(string code, string message, Dictionary<string, object> details) : base(message)
        {
            Code = code;
            Details = details;
        }
    }

    internal sealed class RequestFrame
    {
        public long Id;
        public string Method;
        public Dictionary<string, object> Params;
    }

    internal sealed class ParsedFrame
    {
        public RequestFrame Request;
        public long? CancelId;
    }

    internal static class Protocol
    {
        public const int Version = 1;
        public const string HelperVersion = "0.4.0";
        public const string HelperName = "crw-cua-helper";
        public const int MaxRequestBytes = 1024 * 1024;
        public const int MaxResponseBytes = 16 * 1024 * 1024;
        public const int MaxHelloResponseBytes = 64 * 1024;
        public const long DefaultMaxScreenshotBytes = 4718592; // 4.5 MiB, below the host's 5 MiB decoded limit
        public const int DefaultMaxImageSide = 2000;
        public const int HardMaxImageSide = 8000;
        private static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);

        public static string Ok(long id, object result)
        {
            return Json.Stringify(Json.Map(
                "id", id,
                "ok", true,
                "result", result ?? Json.Map()));
        }

        public static string Fail(object id, string code, string message, Dictionary<string, object> details = null)
        {
            Dictionary<string, object> error = Json.Map("code", code, "message", message);
            if (details != null && details.Count > 0) error["details"] = details;
            return Json.Stringify(Json.Map(
                "id", id,
                "ok", false,
                "error", error));
        }

        public static ParsedFrame ParseIncoming(string json)
        {
            object parsed;
            try
            {
                parsed = Json.Parse(json);
            }
            catch (FormatException error)
            {
                throw new NativeFailure("INVALID_ARGUMENT", error.Message);
            }
            var obj = parsed as Dictionary<string, object>;
            if (obj == null) throw new NativeFailure("INVALID_ARGUMENT", "Frame must be a JSON object");

            object kindValue;
            if (obj.TryGetValue("kind", out kindValue) && kindValue != null)
            {
                string kind = kindValue as string;
                if (kind != "cancel") throw new NativeFailure("INVALID_ARGUMENT", "Unknown frame kind");
                long cancelId = Arg.Long(obj, "id");
                return new ParsedFrame { CancelId = cancelId };
            }

            long id = Arg.Long(obj, "id");
            string method = Arg.String(obj, "method");
            if (method.Length == 0) throw new NativeFailure("INVALID_ARGUMENT", "method must not be empty");
            Dictionary<string, object> parameters;
            object paramsValue;
            if (obj.TryGetValue("params", out paramsValue) && paramsValue != null)
            {
                parameters = paramsValue as Dictionary<string, object>;
                if (parameters == null) throw new NativeFailure("INVALID_ARGUMENT", "params must be an object");
            }
            else
            {
                parameters = new Dictionary<string, object>(StringComparer.Ordinal);
            }
            return new ParsedFrame { Request = new RequestFrame { Id = id, Method = method, Params = parameters } };
        }

        public static bool TryExtractId(string json, out long id)
        {
            id = 0;
            try
            {
                var obj = Json.Parse(json) as Dictionary<string, object>;
                if (obj == null) return false;
                object value;
                if (!obj.TryGetValue("id", out value)) return false;
                return Arg.TryLong(value, out id);
            }
            catch (FormatException)
            {
                return false;
            }
        }

        internal static UTF8Encoding StrictUtf8 { get { return Utf8; } }
    }

    internal static class FrameCodec
    {
        // Returns null on a clean EOF at a frame boundary.
        public static string ReadFrame(Stream stream, int maxBytes)
        {
            var header = new byte[4];
            int headerRead = ReadExact(stream, header, 4);
            if (headerRead == 0) return null;
            if (headerRead < 4) throw new NativeFailure("INVALID_FRAME", "Truncated frame header");
            uint length = (uint)header[0] | ((uint)header[1] << 8) | ((uint)header[2] << 16) | ((uint)header[3] << 24);
            if (length == 0) throw new NativeFailure("INVALID_FRAME", "Empty frame");
            if (length > (uint)maxBytes)
                throw new NativeFailure("FRAME_TOO_LARGE", "Frame length " + length.ToString(CultureInfo.InvariantCulture) + " exceeds the " + maxBytes.ToString(CultureInfo.InvariantCulture) + "-byte limit");
            var payload = new byte[(int)length];
            if (ReadExact(stream, payload, payload.Length) != payload.Length)
                throw new NativeFailure("INVALID_FRAME", "Truncated frame payload");
            try
            {
                return Protocol.StrictUtf8.GetString(payload);
            }
            catch (DecoderFallbackException)
            {
                throw new NativeFailure("INVALID_FRAME", "Frame payload is not valid UTF-8");
            }
        }

        public static void WriteFrame(Stream stream, string json, int maxBytes)
        {
            byte[] payload = Protocol.StrictUtf8.GetBytes(json);
            if (payload.Length == 0) throw new NativeFailure("INVALID_FRAME", "Empty frame");
            if (payload.Length > maxBytes)
                throw new NativeFailure("RESPONSE_TOO_LARGE", "Response exceeds the configured response size limit");
            var header = new byte[4];
            uint length = (uint)payload.Length;
            header[0] = (byte)(length & 0xFF);
            header[1] = (byte)((length >> 8) & 0xFF);
            header[2] = (byte)((length >> 16) & 0xFF);
            header[3] = (byte)((length >> 24) & 0xFF);
            stream.Write(header, 0, 4);
            stream.Write(payload, 0, payload.Length);
            stream.Flush();
        }

        private static int ReadExact(Stream stream, byte[] buffer, int count)
        {
            int total = 0;
            while (total < count)
            {
                int read = stream.Read(buffer, total, count - total);
                if (read <= 0) break;
                total += read;
            }
            return total;
        }
    }

    internal sealed class RequestContext
    {
        private readonly CancellationToken _token;

        public RequestContext(CancellationToken token)
        {
            _token = token;
        }

        public CancellationToken Token { get { return _token; } }

        public void Check()
        {
            if (_token.IsCancellationRequested) throw new OperationCanceledException(_token);
        }
    }

    internal static class Arg
    {
        public static string String(Dictionary<string, object> obj, string key)
        {
            object value;
            if (!obj.TryGetValue(key, out value) || value == null)
                throw new NativeFailure("INVALID_ARGUMENT", key + " is required");
            var text = value as string;
            if (text == null) throw new NativeFailure("INVALID_ARGUMENT", key + " must be a string");
            return text;
        }

        public static string OptString(Dictionary<string, object> obj, string key, string fallback)
        {
            object value;
            if (!obj.TryGetValue(key, out value) || value == null) return fallback;
            var text = value as string;
            if (text == null) throw new NativeFailure("INVALID_ARGUMENT", key + " must be a string");
            return text;
        }

        public static long Long(Dictionary<string, object> obj, string key)
        {
            object value;
            if (!obj.TryGetValue(key, out value) || value == null)
                throw new NativeFailure("INVALID_ARGUMENT", key + " is required");
            long result;
            if (!TryLong(value, out result))
                throw new NativeFailure("INVALID_ARGUMENT", key + " must be an integer");
            return result;
        }

        public static long OptLong(Dictionary<string, object> obj, string key, long fallback)
        {
            object value;
            if (!obj.TryGetValue(key, out value) || value == null) return fallback;
            long result;
            if (!TryLong(value, out result))
                throw new NativeFailure("INVALID_ARGUMENT", key + " must be an integer");
            return result;
        }

        public static int Int(Dictionary<string, object> obj, string key)
        {
            long value = Long(obj, key);
            if (value < int.MinValue || value > int.MaxValue)
                throw new NativeFailure("INVALID_ARGUMENT", key + " is out of range");
            return (int)value;
        }

        public static int OptInt(Dictionary<string, object> obj, string key, int fallback)
        {
            long value = OptLong(obj, key, fallback);
            if (value < int.MinValue || value > int.MaxValue)
                throw new NativeFailure("INVALID_ARGUMENT", key + " is out of range");
            return (int)value;
        }

        public static bool TryLong(object value, out long result)
        {
            result = 0;
            if (value is long) { result = (long)value; return true; }
            if (value is int) { result = (int)value; return true; }
            if (value is uint) { result = (uint)value; return true; }
            if (value is double)
            {
                double d = (double)value;
                if (d == Math.Floor(d) && d >= long.MinValue && d <= long.MaxValue)
                {
                    result = (long)d;
                    return true;
                }
            }
            return false;
        }

        public static bool OptBool(Dictionary<string, object> obj, string key, bool fallback)
        {
            object value;
            if (!obj.TryGetValue(key, out value) || value == null) return fallback;
            if (!(value is bool)) throw new NativeFailure("INVALID_ARGUMENT", key + " must be a boolean");
            return (bool)value;
        }

        public static double Number(Dictionary<string, object> obj, string key)
        {
            object value;
            if (!obj.TryGetValue(key, out value) || value == null)
                throw new NativeFailure("INVALID_ARGUMENT", key + " is required");
            double result;
            if (!TryNumber(value, out result))
                throw new NativeFailure("INVALID_ARGUMENT", key + " must be a finite number");
            return result;
        }

        public static double OptNumber(Dictionary<string, object> obj, string key, double fallback)
        {
            object value;
            if (!obj.TryGetValue(key, out value) || value == null) return fallback;
            double result;
            if (!TryNumber(value, out result))
                throw new NativeFailure("INVALID_ARGUMENT", key + " must be a finite number");
            return result;
        }

        public static bool TryNumber(object value, out double result)
        {
            result = 0;
            if (value is long) { result = (long)value; return true; }
            if (value is int) { result = (int)value; return true; }
            if (value is double)
            {
                double d = (double)value;
                if (double.IsNaN(d) || double.IsInfinity(d)) return false;
                result = d;
                return true;
            }
            return false;
        }

        public static Dictionary<string, object> Object(Dictionary<string, object> obj, string key)
        {
            object value;
            if (!obj.TryGetValue(key, out value) || value == null)
                throw new NativeFailure("INVALID_ARGUMENT", key + " is required");
            var result = value as Dictionary<string, object>;
            if (result == null) throw new NativeFailure("INVALID_ARGUMENT", key + " must be an object");
            return result;
        }

        public static Dictionary<string, object> OptObject(Dictionary<string, object> obj, string key)
        {
            object value;
            if (!obj.TryGetValue(key, out value) || value == null) return null;
            var result = value as Dictionary<string, object>;
            if (result == null) throw new NativeFailure("INVALID_ARGUMENT", key + " must be an object");
            return result;
        }

        public static List<string> OptStringList(Dictionary<string, object> obj, string key)
        {
            var result = new List<string>();
            object value;
            if (!obj.TryGetValue(key, out value) || value == null) return result;
            var list = value as List<object>;
            if (list == null) throw new NativeFailure("INVALID_ARGUMENT", key + " must be an array of strings");
            foreach (var item in list)
            {
                var text = item as string;
                if (text == null) throw new NativeFailure("INVALID_ARGUMENT", key + " must be an array of strings");
                result.Add(text);
            }
            return result;
        }
    }
}