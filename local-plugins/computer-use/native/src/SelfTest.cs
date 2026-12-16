using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;

namespace Crw.Cua
{
    // Pure-logic checks run by `CuaHelper.exe --self-test` so the build script
    // and the TS integration test can validate the binary without a desktop.
    internal static class SelfTest
    {
        private static int _passed;

        public static int Run()
        {
            try
            {
                JsonRoundTrips();
                JsonRejectsInvalid();
                FramesRoundTripAcrossChunks();
                FrameLimitsEnforced();
                ParsesRequestAndCancelFrames();
                WindowIdsParseAndFormat();
                WindowRegistryKeepsStableIdentities();
                SnapshotStoreBehaves();
                ImageBudgetScales();
                InputPrimitives();
                NativeLayoutIsSane();
                Console.Out.WriteLine("SELFTEST OK " + _passed);
                return 0;
            }
            catch (Exception error)
            {
                Console.Error.WriteLine("SELFTEST FAILED: " + error.GetType().Name + ": " + error.Message);
                return 1;
            }
        }

        private static void Check(bool condition, string message)
        {
            if (!condition) throw new Exception(message);
            _passed++;
        }

        private static void ExpectFailure(string code, Action action)
        {
            try
            {
                action();
            }
            catch (NativeFailure failure)
            {
                Check(failure.Code == code, "expected " + code + ", got " + failure.Code);
                return;
            }
            throw new Exception("expected NativeFailure " + code);
        }

        private static void JsonRoundTrips()
        {
            var value = Json.Map(
                "a", 1,
                "b", "line\n\"quote\"\\\u2713",
                "c", Json.List(true, false, null),
                "d", 4.5,
                "e", Json.Map("nested", Json.List(1, 2, 3)));
            string text = Json.Stringify(value);
            var parsed = (Dictionary<string, object>)Json.Parse(text);
            Check(Arg.Long(parsed, "a") == 1, "integer roundtrip");
            Check((string)parsed["b"] == "line\n\"quote\"\\\u2713", "string roundtrip");
            var list = (List<object>)parsed["c"];
            Check(list.Count == 3 && (bool)list[0] && !(bool)list[1] && list[2] == null, "array roundtrip");
            Check(Math.Abs((double)parsed["d"] - 4.5) < 0.0001, "double roundtrip");
            var nested = (Dictionary<string, object>)parsed["e"];
            Check(((List<object>)nested["nested"]).Count == 3, "nested roundtrip");

            string loneJson = Json.Stringify(Json.Map("s", "a\uD800b"));
            Check(loneJson.Contains("\\ud800"), "lone surrogate is escaped");
            Check(Protocol.StrictUtf8.GetBytes(loneJson).Length > 0, "lone surrogate output is valid UTF-8");
        }

        private static void JsonRejectsInvalid()
        {
            ExpectFormatError("{");
            ExpectFormatError("{\"a\":}");
            ExpectFormatError("[1,]");
            ExpectFormatError("\"unterminated");
            ExpectFormatError("01");
        }

        private static void ExpectFormatError(string text)
        {
            try
            {
                Json.Parse(text);
            }
            catch (FormatException)
            {
                _passed++;
                return;
            }
            throw new Exception("expected FormatException for " + text);
        }

        private static void FramesRoundTripAcrossChunks()
        {
            var buffer = new MemoryStream();
            FrameCodec.WriteFrame(buffer, Json.Stringify(Json.Map("id", 1, "ok", true)), 1024);
            FrameCodec.WriteFrame(buffer, Json.Stringify(Json.Map("id", 2, "ok", false)), 1024);
            var stream = new ChunkedStream(buffer.ToArray(), 3);
            string first = FrameCodec.ReadFrame(stream, 1024);
            string second = FrameCodec.ReadFrame(stream, 1024);
            Check(first != null && first.Contains("\"id\":1"), "first frame");
            Check(second != null && second.Contains("\"id\":2"), "second frame");
            Check(FrameCodec.ReadFrame(stream, 1024) == null, "clean EOF");
        }

        private static void FrameLimitsEnforced()
        {
            var buffer = new MemoryStream();
            ExpectFailure("RESPONSE_TOO_LARGE", delegate { FrameCodec.WriteFrame(buffer, new string('x', 100), 10); });

            var stream = new MemoryStream();
            stream.WriteByte(100); stream.WriteByte(0); stream.WriteByte(0); stream.WriteByte(0);
            stream.Position = 0;
            ExpectFailure("FRAME_TOO_LARGE", delegate { FrameCodec.ReadFrame(stream, 10); });

            var empty = new MemoryStream(new byte[] { 0, 0, 0, 0 });
            ExpectFailure("INVALID_FRAME", delegate { FrameCodec.ReadFrame(empty, 10); });

            var truncated = new MemoryStream(new byte[] { 5, 0, 0, 0, 65 });
            ExpectFailure("INVALID_FRAME", delegate { FrameCodec.ReadFrame(truncated, 10); });
        }

        private static void ParsesRequestAndCancelFrames()
        {
            var request = Protocol.ParseIncoming("{\"id\":7,\"method\":\"ping\",\"params\":{}}");
            Check(request.Request != null && request.Request.Id == 7 && request.Request.Method == "ping", "request parse");
            var cancel = Protocol.ParseIncoming("{\"kind\":\"cancel\",\"id\":7}");
            Check(cancel.CancelId.HasValue && cancel.CancelId.Value == 7, "cancel parse");
            long extracted;
            Check(Protocol.TryExtractId("{\"id\":9,\"method\":\"x\"}", out extracted) && extracted == 9, "extract id");
            ExpectFailure("INVALID_ARGUMENT", delegate { Protocol.ParseIncoming("{\"method\":\"ping\"}"); });
            ExpectFailure("INVALID_ARGUMENT", delegate { Protocol.ParseIncoming("[]"); });
        }

        private static void WindowIdsParseAndFormat()
        {
            Check(WindowIds.Format(12) == "w12", "format window id");
            Check(WindowIds.Parse("w12") == 12, "parse window id");
            ExpectFailure("INVALID_ARGUMENT", delegate { WindowIds.Parse("12"); });
            ExpectFailure("INVALID_ARGUMENT", delegate { WindowIds.Parse("w0"); });
            ExpectFailure("INVALID_ARGUMENT", delegate { WindowIds.Parse("w-1"); });
        }

        private static void WindowRegistryKeepsStableIdentities()
        {
            var registry = new WindowRegistry();
            long first = registry.Intern(new IntPtr(0x100), 42, 1000, "Test");
            long same = registry.Intern(new IntPtr(0x100), 42, 1000, "Test");
            long otherProcess = registry.Intern(new IntPtr(0x100), 43, 1000, "Test");
            long otherStart = registry.Intern(new IntPtr(0x100), 42, 2000, "Test");
            Check(first == same, "stable id");
            Check(first != otherProcess, "pid splits identity");
            Check(first != otherStart, "start time splits identity");
        }

        private static void SnapshotStoreBehaves()
        {
            var store = new SnapshotStore();
            SnapshotRecord record = store.Create("w1", 800, 600, 96);
            record.Elements["e1"] = new SnapshotElement
            {
                ElementId = "e1",
                Role = "Button",
                Name = "OK",
                PatternNames = new List<string> { "Invoke" }
            };
            store.Add(record);
            Check(store.Require(record.Id) == record, "snapshot stored");
            SnapshotRecord resolvedRecord;
            SnapshotElement element = store.RequireElement(record.Id, "e1", out resolvedRecord);
            Check(resolvedRecord == record && element.Role == "Button", "snapshot element resolved");
            ExpectFailure("STALE_SNAPSHOT", delegate { store.Require("s999"); });
            ExpectFailure("ELEMENT_NOT_FOUND", delegate
            {
                SnapshotRecord ignored;
                store.RequireElement(record.Id, "e99", out ignored);
            });
            for (int i = 0; i < 16; i++)
            {
                SnapshotRecord next = store.Create("w2", 800, 600, 96);
                store.Add(next);
            }
            ExpectFailure("STALE_SNAPSHOT", delegate { store.Require(record.Id); });

            var lru = new SnapshotStore();
            SnapshotRecord kept = lru.Create("w1", 10, 10, 96);
            lru.Add(kept);
            for (int i = 0; i < 15; i++) lru.Add(lru.Create("w1", 10, 10, 96));
            lru.Require(kept.Id);
            lru.Add(lru.Create("w1", 10, 10, 96));
            Check(lru.Require(kept.Id) == kept, "snapshot store is LRU");
        }

        private static void ImageBudgetScales()
        {
            byte[] png;
            using (var bitmap = new Bitmap(100, 50))
            using (Graphics graphics = Graphics.FromImage(bitmap))
            {
                graphics.Clear(Color.CornflowerBlue);
                png = ImageBudget.EncodePng(bitmap);
            }
            Check(png.Length > 0, "png encoded");
            var context = new RequestContext(default(System.Threading.CancellationToken));

            EncodedImage full = ImageBudget.Fit(png, 100, 50, 200, 1024 * 1024, context);
            Check(full.Width == 100 && full.Height == 50 && Math.Abs(full.Scale - 1.0) < 0.0001, "no upscale");
            EncodedImage fitted = ImageBudget.Fit(png, 100, 50, 40, 1024 * 1024, context);
            Check(fitted.Width == 40 && fitted.Height == 20, "max side applied");
            Check(Math.Abs(fitted.Scale - 0.4) < 0.0001, "scale reported");
            Check(fitted.Bytes.Length <= 1024 * 1024, "size budget respected");
            PreviewImage preview = ImageBudget.MakePreview(png, 100, 50, 1024 * 1024, context);
            Check(preview.Width == 100 && preview.Height == 50 && preview.Bytes.Length > 0, "preview encoded");
            ExpectFailure("WINDOW_CHANGED", delegate { ImageBudget.Fit(png, 99, 50, 200, 1024 * 1024, context); });

            using (var raw = new Bitmap(100, 50, System.Drawing.Imaging.PixelFormat.Format32bppArgb))
            {
                using (Graphics graphics = Graphics.FromImage(raw))
                using (var brush = new SolidBrush(Color.Red))
                {
                    graphics.Clear(Color.Transparent);
                    graphics.FillRectangle(brush, 0, 0, 60, 30);
                }
                using (Bitmap normalized = CaptureService.NormalizeVirtualizedContent(raw, context))
                {
                    Check(normalized != null && normalized.Width == 100 && normalized.Height == 50, "virtualized content normalized");
                    if (normalized != null) Check(normalized.GetPixel(90, 40).A > 0, "normalized content fills physical bounds");
                }
                using (var highDpi = new Bitmap(100, 50, System.Drawing.Imaging.PixelFormat.Format32bppArgb))
                {
                    using (Graphics graphics = Graphics.FromImage(highDpi))
                    using (var brush = new SolidBrush(Color.Red))
                    {
                        graphics.Clear(Color.Transparent);
                        graphics.FillRectangle(brush, 0, 0, 33, 17);
                    }
                    using (Bitmap normalized = CaptureService.NormalizeVirtualizedContent(highDpi, context))
                    {
                        Check(normalized != null && normalized.Width == 100 && normalized.Height == 50, "300% scaled content normalized");
                        if (normalized != null) Check(normalized.GetPixel(90, 40).A > 0, "300% normalized content fills bounds");
                    }
                }
                using (var opaque = new Bitmap(100, 50, System.Drawing.Imaging.PixelFormat.Format32bppArgb))
                using (Graphics graphics = Graphics.FromImage(opaque))
                {
                    graphics.Clear(Color.Blue);
                    Check(CaptureService.NormalizeVirtualizedContent(opaque, context) == null, "full-size capture unchanged");
                }
            }
        }

        private static void InputPrimitives()
        {
            Check(Marshal.SizeOf(typeof(NativeMethods.INPUT)) == 40, "INPUT size");
            Check(Marshal.SizeOf(typeof(NativeMethods.MOUSEINPUT)) == 32, "MOUSEINPUT size");
            Check(Marshal.SizeOf(typeof(NativeMethods.KEYBDINPUT)) == 24, "KEYBDINPUT size");

            KeyChord chord = KeyChord.Parse("ctrl+shift+t");
            Check(chord.ModifierVks.Count == 2 && chord.ModifierVks.Contains(KeyChord.VkControl) &&
                  chord.ModifierVks.Contains(KeyChord.VkShift), "chord modifiers");
            Check(chord.KeyVk == 0x54 && !chord.KeyExtended, "chord key");
            KeyChord altF4 = KeyChord.Parse("Alt+F4");
            Check(altF4.KeyVk == 0x73 && altF4.ModifierVks.Count == 1 && altF4.ModifierVks[0] == KeyChord.VkMenu, "f-key chord");
            KeyChord plus = KeyChord.Parse("ctrl+plus");
            Check(plus.ModifierVks.Contains(KeyChord.VkControl) &&
                  plus.KeyVk == (ushort)(NativeMethods.VkKeyScanW('+') & 0xFF), "plus resolves through the current layout");
            KeyChord delete = KeyChord.Parse("delete");
            Check(delete.KeyVk == 0x2E && delete.KeyExtended, "extended key");
            ExpectFailure("INVALID_ARGUMENT", delegate { KeyChord.Parse("ctrl"); });
            ExpectFailure("INVALID_ARGUMENT", delegate { KeyChord.Parse("a+b"); });

            Check(InputService.NormalizeAbsolute(-1920, -1920, 3840) == 0, "absolute left");
            Check(InputService.NormalizeAbsolute(1919, -1920, 3840) == 65535, "absolute right");
            Check(InputService.NormalizeAbsolute(50, 0, 101) == 32768, "absolute center");
            Check(InputService.NormalizeAbsolute(500, 0, 1) == 0, "degenerate virtual screen");

            Check(InputService.IsFullyQualifiedWindowsPath("C:\\Tools\\app.exe"), "drive path is absolute");
            Check(InputService.IsFullyQualifiedWindowsPath("\\\\server\\share\\app.exe"), "UNC path is absolute");
            Check(!InputService.IsFullyQualifiedWindowsPath("C:app.exe"), "drive-relative path rejected");
            Check(!InputService.IsFullyQualifiedWindowsPath("\\app.exe"), "root-relative path rejected");
            Check(!InputService.IsFullyQualifiedWindowsPath("app.exe"), "relative path rejected");
            ExpectFailure("INVALID_ARGUMENT", delegate
            {
                InputService.NormalizePathArgument("\\\\server", "path", "a fully qualified path");
            });
        }

        private static void NativeLayoutIsSane()
        {
            Check(Marshal.SizeOf(typeof(NativeMethods.RECT)) == 16, "RECT size");
            Check(WindowsInfo.Build > 0, "windows build");
            Check(IntPtr.Size == 8, "helper must run as 64-bit");
            int? rid = Integrity.HelperIntegrityRid();
            Check(!rid.HasValue || (rid.Value >= 0x1000 && rid.Value <= 0x5000), "helper integrity rid is readable");
        }

        private sealed class ChunkedStream : Stream
        {
            private readonly byte[] _data;
            private readonly int _chunk;
            private int _position;

            public ChunkedStream(byte[] data, int chunk)
            {
                _data = data;
                _chunk = chunk;
            }

            public override bool CanRead { get { return true; } }
            public override bool CanSeek { get { return false; } }
            public override bool CanWrite { get { return false; } }
            public override long Length { get { return _data.Length; } }
            public override long Position { get { return _position; } set { throw new NotSupportedException(); } }

            public override int Read(byte[] buffer, int offset, int count)
            {
                int remaining = _data.Length - _position;
                if (remaining <= 0) return 0;
                int take = Math.Min(Math.Min(count, _chunk), remaining);
                Buffer.BlockCopy(_data, _position, buffer, offset, take);
                _position += take;
                return take;
            }

            public override void Flush() { }
            public override long Seek(long offset, SeekOrigin origin) { throw new NotSupportedException(); }
            public override void SetLength(long value) { throw new NotSupportedException(); }
            public override void Write(byte[] buffer, int offset, int count) { throw new NotSupportedException(); }
        }
    }
}