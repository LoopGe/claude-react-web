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
                ErrorDetailsPlumbThrough();
                OwnerChainAndModalClassification();
                SnapshotStoreBehaves();
                ImageBudgetScales();
                InputPrimitives();
                UnicodeChunkingIsSurrogateSafe();
                ImeContextHelpers();
                CapabilitiesAdvertiseInputModes();
                NativeLayoutIsSane();
                DisplayGeometryClassification();
                DisplayMonitorInfo();
                PointerMappingRoundTrips();
                UiaCoordinateConversion();
                VirtualizedContentDpi();
                StreamArgumentValidation();
                StreamLayoutComposition();
                StreamOutputDimensions();
                StreamEncodeBudgetLadder();
                StreamJpegBudget();
                StreamSlotSemantics();
                CapabilitiesAdvertiseStream();
                OverlayArgumentValidation();
                CapabilitiesAdvertiseOverlay();
                SnapshotDiffMatching();
                HeldInputTracking();
                PatternActionTable();
                RelativeCoordinates();
                CapabilitiesAdvertiseInputExtras();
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
            Check(!registry.FindByHwnd(IntPtr.Zero).HasValue, "no window id for a null handle");
            Check(!registry.FindByHwnd(new IntPtr(0x100)).HasValue, "stale or invalid handle is not looked up");
        }

        private static void ErrorDetailsPlumbThrough()
        {
            var details = new Dictionary<string, object> { { "popupWindowId", "w7" } };
            var failure = new NativeFailure("OWNED_MODAL_OPEN", "blocked by w7", details);
            Check(failure.Code == "OWNED_MODAL_OPEN", "failure code");
            Check(failure.Message == "blocked by w7", "failure message");
            Check(failure.Details != null && (string)failure.Details["popupWindowId"] == "w7", "failure carries details");
            Check(new NativeFailure("WINDOW_NOT_FOUND", "gone").Details == null, "details are optional");

            string withDetails = Protocol.Fail(5, "OWNED_MODAL_OPEN", "blocked by w7", details);
            var frame = (Dictionary<string, object>)Json.Parse(withDetails);
            Check(!(bool)frame["ok"] && Arg.Long(frame, "id") == 5, "error frame shape");
            var error = (Dictionary<string, object>)frame["error"];
            Check((string)error["code"] == "OWNED_MODAL_OPEN", "error code");
            Check((string)error["message"] == "blocked by w7", "error message");
            var parsedDetails = (Dictionary<string, object>)error["details"];
            Check(parsedDetails != null && (string)parsedDetails["popupWindowId"] == "w7", "error details round-trip");

            string withoutDetails = Protocol.Fail(6, "WINDOW_NOT_FOUND", "gone");
            var plain = (Dictionary<string, object>)Json.Parse(withoutDetails);
            Check(!((Dictionary<string, object>)plain["error"]).ContainsKey("details"), "details omitted when null");
            Check(!withoutDetails.Contains("details"), "no details field on the wire");
            string emptyDetails = Protocol.Fail(7, "WINDOW_NOT_FOUND", "gone", new Dictionary<string, object>());
            Check(!emptyDetails.Contains("details"), "empty details omitted");
            string nullDetails = Protocol.Fail(8, "WINDOW_NOT_FOUND", "gone", null);
            Check(!nullDetails.Contains("details"), "explicit null details omitted");
        }

        private static void OwnerChainAndModalClassification()
        {
            // 1 -> 2 -> 3 -> 0
            var linear = new Dictionary<long, long> { { 1, 2 }, { 2, 3 } };
            Func<IntPtr, IntPtr> next = hwnd =>
            {
                long value;
                return new IntPtr(linear.TryGetValue(hwnd.ToInt64(), out value) ? value : 0);
            };
            var chain = ModalWindows.OwnerChain(new IntPtr(1), next);
            Check(chain.Count == 2 && chain[0] == new IntPtr(2) && chain[1] == new IntPtr(3), "owner chain walks to root");
            Check(ModalWindows.OwnerChain(IntPtr.Zero, next).Count == 0, "zero handle has no owner chain");

            // Cycle: 1 -> 2 -> 1
            var cycle = new Dictionary<long, long> { { 1, 2 }, { 2, 1 } };
            Func<IntPtr, IntPtr> nextCycle = hwnd =>
            {
                long value;
                return new IntPtr(cycle.TryGetValue(hwnd.ToInt64(), out value) ? value : 0);
            };
            var cycleChain = ModalWindows.OwnerChain(new IntPtr(1), nextCycle);
            Check(cycleChain.Count == 1 && cycleChain[0] == new IntPtr(2), "owner chain stops on a cycle");

            Func<IntPtr, IntPtr> nextSelf = hwnd => hwnd;
            Check(ModalWindows.OwnerChain(new IntPtr(1), nextSelf).Count == 0, "owner chain stops on self-owner");

            Func<IntPtr, IntPtr> nextDeep = hwnd => new IntPtr(hwnd.ToInt64() + 1);
            var deep = ModalWindows.OwnerChain(new IntPtr(1), nextDeep);
            Check(deep.Count == ModalWindows.MaxOwnerDepth &&
                  deep[deep.Count - 1] == new IntPtr(1 + ModalWindows.MaxOwnerDepth), "owner chain depth cap");

            // Modal classification: owned + visible + owner disabled.
            Check(ModalWindows.IsModalOwnedPopup(new IntPtr(20), new IntPtr(10), true, true, false), "owned popup with disabled owner is modal");
            Check(!ModalWindows.IsModalOwnedPopup(new IntPtr(20), new IntPtr(10), true, true, true), "enabled owner is not modal");
            Check(!ModalWindows.IsModalOwnedPopup(new IntPtr(20), IntPtr.Zero, true, true, false), "unowned window is not modal");
            Check(!ModalWindows.IsModalOwnedPopup(new IntPtr(20), new IntPtr(10), true, false, false), "hidden popup is not modal");
            Check(!ModalWindows.IsModalOwnedPopup(new IntPtr(20), new IntPtr(10), false, true, false), "dead owner is not modal");
            Check(!ModalWindows.IsModalOwnedPopup(new IntPtr(20), new IntPtr(20), true, true, false), "self-owned window is not modal");

            var modal = new ModalPopup { Hwnd = new IntPtr(20), OwnerHwnd = new IntPtr(10), Visible = true, OwnerIsWindow = true, OwnerEnabled = false };
            var nonModal = new ModalPopup { Hwnd = new IntPtr(21), OwnerHwnd = new IntPtr(10), Visible = true, OwnerIsWindow = true, OwnerEnabled = true };
            var unrelated = new ModalPopup { Hwnd = new IntPtr(22), OwnerHwnd = new IntPtr(99), Visible = true, OwnerIsWindow = true, OwnerEnabled = false };
            var hidden = new ModalPopup { Hwnd = new IntPtr(23), OwnerHwnd = new IntPtr(10), Visible = false, OwnerIsWindow = true, OwnerEnabled = false };
            var candidates = new List<ModalPopup> { nonModal, unrelated, hidden, modal };
            var emptyChain = new List<IntPtr>();

            ModalPopup blocking = ModalWindows.FindBlockingModal(new IntPtr(10), false, emptyChain, candidates);
            Check(blocking != null && blocking.Hwnd == new IntPtr(20), "unowned target blocked by its modal popup");
            Check(ModalWindows.FindBlockingModal(new IntPtr(20), true, new List<IntPtr> { new IntPtr(10) }, candidates) == null,
                "modal popup is not blocked by its own modal state");
            Check(ModalWindows.FindBlockingModal(new IntPtr(30), false, emptyChain, candidates) == null, "unrelated target is not blocked");

            var modalChild = new ModalPopup { Hwnd = new IntPtr(30), OwnerHwnd = new IntPtr(20), Visible = true, OwnerIsWindow = true, OwnerEnabled = false };
            Check(ModalWindows.FindBlockingModal(new IntPtr(20), true, new List<IntPtr> { new IntPtr(10) },
                new List<ModalPopup> { modalChild }) != null, "modal child blocks its owned dialog");

            var chained = new ModalPopup { Hwnd = new IntPtr(24), OwnerHwnd = new IntPtr(11), Visible = true, OwnerIsWindow = true, OwnerEnabled = false };
            Check(ModalWindows.FindBlockingModal(new IntPtr(10), false, new List<IntPtr> { new IntPtr(11) },
                new List<ModalPopup> { chained }) != null, "unowned target is blocked by a popup owned by its owner chain");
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

        private static void UnicodeChunkingIsSurrogateSafe()
        {
            Check(InputService.MaxChunkUnits == 64, "typeText chunk size is 64 units");

            // ASCII: short text stays in one chunk, long text splits into 64-unit chunks.
            List<string> ascii = InputService.SplitUnicodeChunks("hello world", 64);
            Check(ascii.Count == 1 && ascii[0] == "hello world", "ascii short text is one chunk");
            string asciiLong = new string('a', 200);
            List<string> asciiChunks = InputService.SplitUnicodeChunks(asciiLong, 64);
            Check(asciiChunks.Count == 4 && asciiChunks[0].Length == 64 && asciiChunks[3].Length == 8, "ascii long text chunk sizes");
            VerifyChunks(asciiLong, 64);

            // CJK: every code unit is BMP and chunks stay within the limit.
            string cjk = Repeat("你好世界", 40);
            Check(cjk.Length == 160, "cjk fixture length");
            List<string> cjkChunks = InputService.SplitUnicodeChunks(cjk, 64);
            Check(cjkChunks.Count == 3 && cjkChunks[0].Length == 64 && cjkChunks[1].Length == 64 && cjkChunks[2].Length == 32, "cjk chunk sizes");
            VerifyChunks(cjk, 64);

            // Emoji placed so its surrogate pair straddles every boundary offset.
            for (int prefix = 61; prefix <= 67; prefix++)
            {
                string text = new string('a', prefix) + "😀" + new string('b', 70);
                VerifyChunks(text, 64);
            }
            string emoji = Repeat("😀🚀👍", 50);
            Check(emoji.Length == 300, "emoji fixture length");
            VerifyChunks(emoji, 64);
            List<string> emojiChunks = InputService.SplitUnicodeChunks(emoji, 64);
            for (int i = 0; i < emojiChunks.Count; i++)
                Check(emojiChunks[i].Length % 2 == 0, "emoji chunk keeps surrogate pairs intact");

            // A pair that would be split at a 2-unit boundary shrinks the chunk to 1 unit.
            List<string> tight = InputService.SplitUnicodeChunks("a😀b", 2);
            Check(tight.Count == 3 && tight[0] == "a" && tight[1] == "😀" && tight[2] == "b", "tight boundary shrinks chunk");
            VerifyChunks("a😀b", 2);
            VerifyChunks("😀😀😀😀😀", 2);

            // Combining marks: BMP sequences survive chunking unchanged.
            string combining = Repeat("e\u0301", 80);
            VerifyChunks(combining, 64);
            VerifyChunks("a" + new string('x', 62) + "e\u0301" + new string('y', 70), 64);

            // Lone surrogates must not stall or throw.
            VerifyChunks(new string('x', 63) + "\uD800" + "tail", 64);
            VerifyChunks(new string('x', 64) + "\uDC00" + "more", 64);
            VerifyChunks(new string('\uD800', 100), 64);
            VerifyChunks(new string('\uDC00', 100), 64);
            VerifyChunks("\uD800\uDC00\uD800tail\uDC00\uDC00\uD800", 4);
            List<string> lone = InputService.SplitUnicodeChunks(new string('\uD800', 130), 64);
            Check(lone.Count == 3 && lone[0].Length == 64 && lone[2].Length == 2, "lone surrogates make progress");

            // 8000-unit mixed text (the per-call limit) reconstructs exactly.
            string longText = BuildMixedText(8000);
            Check(longText.Length == 8000, "long fixture length");
            List<string> longChunks = InputService.SplitUnicodeChunks(longText, 64);
            Check(longChunks.Count >= 125, "8000 units split into 125 or more chunks");
            VerifyChunks(longText, 64);

            Check(InputService.SplitUnicodeChunks("", 64).Count == 0, "empty text has no chunks");
            try
            {
                InputService.SplitUnicodeChunks("abc", 1);
                throw new Exception("maxUnits < 2 must be rejected");
            }
            catch (ArgumentOutOfRangeException)
            {
                _passed++;
            }
        }

        private static string Repeat(string value, int count)
        {
            var builder = new System.Text.StringBuilder(value.Length * count);
            for (int i = 0; i < count; i++) builder.Append(value);
            return builder.ToString();
        }

        // Builds exactly unitCount UTF-16 code units mixing ASCII, CJK, emoji
        // pairs and combining marks without splitting a pair at the end.
        private static string BuildMixedText(int unitCount)
        {
            string[] pieces = { "a", "你", "😀", "e\u0301", "🚀", "b" };
            var builder = new System.Text.StringBuilder(unitCount);
            int index = 0;
            while (builder.Length < unitCount)
            {
                string piece = pieces[index % pieces.Length];
                if (builder.Length + piece.Length > unitCount) piece = "z";
                builder.Append(piece);
                index++;
            }
            return builder.ToString();
        }

        private static void VerifyChunks(string text, int maxUnits)
        {
            List<string> chunks = InputService.SplitUnicodeChunks(text, maxUnits);
            Check(chunks.Count > 0, "chunks produced");
            Check(string.Concat(chunks.ToArray()) == text, "chunks reconstruct original");
            int total = 0;
            for (int i = 0; i < chunks.Count; i++)
            {
                string chunk = chunks[i];
                Check(chunk.Length > 0 && chunk.Length <= maxUnits, "chunk length within bound");
                total += chunk.Length;
                if (i > 0)
                {
                    char previous = chunks[i - 1][chunks[i - 1].Length - 1];
                    Check(!(char.IsHighSurrogate(previous) && char.IsLowSurrogate(chunk[0])), "chunk boundary split a surrogate pair");
                }
            }
            Check(total == text.Length, "chunk lengths sum to text length");
        }

        private static void ImeContextHelpers()
        {
            Check(InputService.FormatKeyboardLayout(new IntPtr(0x04090409)) == "0x04090409", "layout formats lowercase hex");
            Check(InputService.FormatKeyboardLayout(IntPtr.Zero) == "0x00000000", "zero layout formats");
            Check(InputService.FormatKeyboardLayout(new IntPtr(unchecked((int)0xF0010409))) == "0xf0010409", "layout masks to 32 bits");
            Check(InputService.FormatKeyboardLayout(new IntPtr(-1)) == "0xffffffff", "negative layout masks to 32 bits");

            Check(InputService.IsCjkLanguageId(0x0804), "zh-CN is CJK");
            Check(InputService.IsCjkLanguageId(0x0404), "zh-TW is CJK");
            Check(InputService.IsCjkLanguageId(0x0411), "ja-JP is CJK");
            Check(InputService.IsCjkLanguageId(0x0412), "ko-KR is CJK");
            Check(!InputService.IsCjkLanguageId(0x0409), "en-US is not CJK");
            Check(!InputService.IsCjkLanguageId(0x0407), "de-DE is not CJK");
            Check(!InputService.IsCjkLanguageId(0x040C), "fr-FR is not CJK");
            Check(!InputService.IsCjkLanguageId(0), "zero language is not CJK");

            Check(InputService.IsImeLikely(true, null), "open IME is likely even without layout");
            Check(InputService.IsImeLikely(true, 0x0409), "open IME overrides en-US layout");
            Check(InputService.IsImeLikely(false, 0x0804), "CJK layout is likely with closed IME");
            Check(InputService.IsImeLikely(null, 0x0411), "ja layout is likely with unknown IME");
            Check(InputService.IsImeLikely(null, 0x0412), "ko layout is likely with unknown IME");
            Check(!InputService.IsImeLikely(false, 0x0409), "en-US with closed IME is not likely");
            Check(!InputService.IsImeLikely(null, null), "unknown context is not likely");

            var plain = InputService.BuildTypeTextResult(5, "0x04090409", false, false);
            Check((int)plain["typed"] == 5, "typeText result keeps typed");
            Check((string)plain["inputMode"] == "unicode", "typeText result reports unicode input mode");
            Check((string)plain["keyboardLayout"] == "0x04090409", "typeText result reports keyboard layout");
            Check(plain["imeOpen"] is bool && !(bool)plain["imeOpen"], "typeText result reports closed IME");
            Check(plain["imeLikely"] is bool && !(bool)plain["imeLikely"], "typeText result reports imeLikely false");
            Check(!plain.ContainsKey("hint"), "no hint when IME is not likely");

            var unknown = InputService.BuildTypeTextResult(1, null, null, false);
            Check(unknown.ContainsKey("keyboardLayout") && unknown["keyboardLayout"] == null, "null keyboard layout serializes");
            Check(unknown.ContainsKey("imeOpen") && unknown["imeOpen"] == null, "null imeOpen serializes");
            Check(!unknown.ContainsKey("hint"), "no hint when probe is unavailable");

            var hinted = InputService.BuildTypeTextResult(3, "0x08040804", false, true);
            Check(hinted["imeLikely"] is bool && (bool)hinted["imeLikely"], "typeText result reports imeLikely true");
            Check(hinted.ContainsKey("hint") && (string)hinted["hint"] == InputService.ImeHint, "hint present when IME is likely");
            Check(InputService.ImeHint.Contains("cua_set_value") && InputService.ImeHint.Contains("clipboard paste is not available"), "hint explains fallback");

            string json = Json.Stringify(hinted);
            var parsed = (Dictionary<string, object>)Json.Parse(json);
            Check((string)parsed["inputMode"] == "unicode" && ((string)parsed["hint"]).Contains("cua_set_value"), "typeText result round-trips");
        }

        private static void CapabilitiesAdvertiseInputModes()
        {
            Dictionary<string, object> capabilities = HelperServer.BuildCapabilities();
            Check(capabilities.ContainsKey("inputModes"), "capabilities expose inputModes");
            var modes = capabilities["inputModes"] as List<object>;
            Check(modes != null && modes.Count == 1 && (string)modes[0] == "unicode", "capabilities inputModes is unicode");
            Check((string)capabilities["input"] == "sendInput", "capabilities input unchanged");
        }

        private static void NativeLayoutIsSane()
        {
            Check(Marshal.SizeOf(typeof(NativeMethods.RECT)) == 16, "RECT size");
            Check(WindowsInfo.Build > 0, "windows build");
            Check(IntPtr.Size == 8, "helper must run as 64-bit");
            int? rid = Integrity.HelperIntegrityRid();
            Check(!rid.HasValue || (rid.Value >= 0x1000 && rid.Value <= 0x5000), "helper integrity rid is readable");
        }

        private static MonitorInfo TestMonitor(string id, int left, int top, int width, int height, uint dpi, bool primary)
        {
            return new MonitorInfo
            {
                Id = id,
                DeviceName = id,
                Bounds = new NativeMethods.RECT { Left = left, Top = top, Right = left + width, Bottom = top + height },
                Dpi = dpi,
                Scale = DisplayService.ScaleForDpi(dpi),
                Primary = primary
            };
        }

        private static WindowGeometry TestGeometry(NativeMethods.RECT bounds, uint dpi, MonitorInfo monitor)
        {
            return new WindowGeometry
            {
                Bounds = bounds,
                Width = bounds.Right - bounds.Left,
                Height = bounds.Bottom - bounds.Top,
                Dpi = dpi,
                Monitor = monitor
            };
        }

        private static void DisplayGeometryClassification()
        {
            MonitorInfo primary = TestMonitor("\\\\.\\DISPLAY1", 0, 0, 1920, 1080, 96, true);
            MonitorInfo secondary = TestMonitor("\\\\.\\DISPLAY2", 1920, 0, 2560, 1440, 144, false);
            NativeMethods.RECT rect = new NativeMethods.RECT { Left = 100, Top = 100, Right = 900, Bottom = 700 };
            WindowGeometry baseline = TestGeometry(rect, 96, primary);

            Check(WindowGeometry.ClassifyChange(baseline, TestGeometry(rect, 96, primary)) == null, "same geometry classifies as unchanged");
            Check(WindowGeometry.ClassifyChange(baseline, TestGeometry(new NativeMethods.RECT { Left = 120, Top = 100, Right = 920, Bottom = 700 }, 96, primary)) == WindowGeometry.ChangeWindow, "move is WINDOW_CHANGED");
            Check(WindowGeometry.ClassifyChange(baseline, TestGeometry(new NativeMethods.RECT { Left = 100, Top = 100, Right = 1000, Bottom = 700 }, 96, primary)) == WindowGeometry.ChangeWindow, "resize is WINDOW_CHANGED");
            Check(WindowGeometry.ClassifyChange(baseline, TestGeometry(rect, 144, primary)) == WindowGeometry.ChangeDisplay, "dpi change is DISPLAY_CHANGED");
            Check(WindowGeometry.ClassifyChange(baseline, TestGeometry(rect, 96, TestMonitor("\\\\.\\DISPLAY3", 0, 0, 1920, 1080, 96, true))) == WindowGeometry.ChangeDisplay, "monitor id change is DISPLAY_CHANGED");
            Check(WindowGeometry.ClassifyChange(baseline, TestGeometry(rect, 96, TestMonitor("\\\\.\\DISPLAY1", 0, 0, 2560, 1440, 96, true))) == WindowGeometry.ChangeDisplay, "monitor bounds change is DISPLAY_CHANGED");
            Check(WindowGeometry.ClassifyChange(baseline, TestGeometry(rect, 144, TestMonitor("\\\\.\\DISPLAY1", 0, 0, 2048, 1152, 120, true))) == WindowGeometry.ChangeDisplay, "dpi change wins over bounds change");
            Check(WindowGeometry.ClassifyChange(baseline, TestGeometry(new NativeMethods.RECT { Left = 500, Top = 100, Right = 1300, Bottom = 700 }, 96, secondary)) == WindowGeometry.ChangeDisplay, "cross-monitor move is DISPLAY_CHANGED");

            ExpectChangeFailure(WindowGeometry.ChangeDisplay, "display or DPI changed while it was observed; observe again",
                delegate { WindowGeometry.RequireUnchanged(baseline, TestGeometry(rect, 144, primary), GeometryContext.Observed); });
            ExpectChangeFailure(WindowGeometry.ChangeDisplay, "display or DPI changed while it was captured; capture again",
                delegate { WindowGeometry.RequireUnchanged(baseline, TestGeometry(rect, 144, primary), GeometryContext.Captured); });
            ExpectChangeFailure(WindowGeometry.ChangeDisplay, "display or DPI changed since the observation; observe again",
                delegate { WindowGeometry.RequireUnchanged(baseline, TestGeometry(rect, 144, primary), GeometryContext.Observation); });
            ExpectChangeFailure(WindowGeometry.ChangeDisplay, "display or DPI changed since the screenshot; take a new screenshot",
                delegate { WindowGeometry.RequireUnchanged(baseline, TestGeometry(rect, 144, primary), GeometryContext.Screenshot); });
            ExpectChangeFailure(WindowGeometry.ChangeWindow, "moved or resized since the observation; observe again",
                delegate { WindowGeometry.RequireUnchanged(baseline, TestGeometry(new NativeMethods.RECT { Left = 101, Top = 100, Right = 901, Bottom = 700 }, 96, primary), GeometryContext.Observation); });
            ExpectChangeFailure(WindowGeometry.ChangeWindow, "moved or resized since the screenshot; take a new screenshot",
                delegate { WindowGeometry.RequireUnchanged(baseline, TestGeometry(new NativeMethods.RECT { Left = 101, Top = 100, Right = 901, Bottom = 700 }, 96, primary), GeometryContext.Screenshot); });
            WindowGeometry.RequireUnchanged(baseline, TestGeometry(rect, 96, primary), GeometryContext.Observation);
            _passed++;
        }

        private static void ExpectChangeFailure(string code, string messageFragment, Action action)
        {
            try
            {
                action();
            }
            catch (NativeFailure failure)
            {
                Check(failure.Code == code, "expected " + code + ", got " + failure.Code);
                Check(failure.Message.IndexOf(messageFragment, StringComparison.Ordinal) >= 0,
                    "unexpected message: " + failure.Message);
                return;
            }
            throw new Exception("expected NativeFailure " + code);
        }

        private static void DisplayMonitorInfo()
        {
            Check(Marshal.SizeOf(typeof(NativeMethods.MONITORINFOEX)) == 104, "MONITORINFOEX size");
            List<MonitorInfo> monitors = DisplayService.EnumerateMonitors();
            Check(monitors.Count >= 1, "at least one monitor enumerated");
            bool hasPrimary = false;
            bool monitorsValid = true;
            foreach (MonitorInfo monitor in monitors)
            {
                if (string.IsNullOrEmpty(monitor.Id) || monitor.DeviceName != monitor.Id) monitorsValid = false;
                if (monitor.Dpi < 96) monitorsValid = false;
                if (Math.Abs(monitor.Scale - Math.Round(monitor.Dpi / 96.0, 3)) > 0.0001) monitorsValid = false;
                if (monitor.Width <= 0 || monitor.Height <= 0) monitorsValid = false;
                if (monitor.Primary) hasPrimary = true;
            }
            Check(monitorsValid, "monitor metadata is sane");
            Check(hasPrimary, "a primary monitor is reported");

            MonitorInfo fallback = DisplayService.MonitorForWindow(IntPtr.Zero);
            Check(fallback != null && fallback.Dpi >= 96 && fallback.Width > 0 && fallback.Height > 0, "monitor fallback is sane");

            NativeMethods.RECT desktop = DisplayService.VirtualDesktopRect();
            Check(desktop.Right > desktop.Left && desktop.Bottom > desktop.Top, "virtual desktop rect is valid");
            Check(DisplayService.IsRectInsideDesktop(new NativeMethods.RECT { Left = desktop.Left, Top = desktop.Top, Right = desktop.Right, Bottom = desktop.Bottom }, desktop), "virtual desktop contains itself");
            Check(!DisplayService.IsRectInsideDesktop(new NativeMethods.RECT { Left = desktop.Left - 1, Top = desktop.Top, Right = desktop.Right, Bottom = desktop.Bottom }, desktop), "rect outside virtual desktop rejected");

            NativeMethods.RECT negativeDesktop = new NativeMethods.RECT { Left = -1920, Top = -1080, Right = 3840, Bottom = 2160 };
            Check(DisplayService.IsRectInsideDesktop(new NativeMethods.RECT { Left = -100, Top = -50, Right = 100, Bottom = 50 }, negativeDesktop), "negative-origin window inside desktop");
            Check(!DisplayService.IsRectInsideDesktop(new NativeMethods.RECT { Left = -1930, Top = 0, Right = 100, Bottom = 100 }, negativeDesktop), "negative-origin overflow rejected");
            Check(!DisplayService.IsRectInsideDesktop(new NativeMethods.RECT { Left = 0, Top = 2100, Right = 100, Bottom = 2200 }, negativeDesktop), "bottom overflow rejected");

            int awareness = DisplayService.WindowDpiAwareness(IntPtr.Zero);
            Check(awareness >= DisplayService.DpiAwarenessUnknown && awareness <= DisplayService.DpiAwarenessPerMonitor, "dpi awareness query degrades safely");

            Dictionary<string, object> environment = HelperServer.BuildEnvironment();
            Check(environment.ContainsKey("monitors") && environment.ContainsKey("primaryDpi") &&
                  environment.ContainsKey("mixedDpi") && environment.ContainsKey("monitorScales"), "environment has display fields");
            int monitorCount = Convert.ToInt32(environment["monitors"]);
            Check(monitorCount >= 1, "environment monitor count");
            uint primaryDpi = Convert.ToUInt32(environment["primaryDpi"]);
            Check(primaryDpi >= 96, "environment primary dpi");
            Check(environment["mixedDpi"] is bool, "environment mixed dpi is boolean");
            var scales = environment["monitorScales"] as List<object>;
            Check(scales != null && scales.Count >= 1, "environment monitor scales present");
            double previousScale = 0;
            foreach (object item in scales)
            {
                double scale = Convert.ToDouble(item);
                Check(scale >= previousScale, "monitor scales are ascending");
                previousScale = scale;
            }
            bool mixedFromScales = false;
            foreach (MonitorInfo monitor in monitors)
                if (monitor.Dpi != monitors[0].Dpi) mixedFromScales = true;
            Check((bool)environment["mixedDpi"] == mixedFromScales, "mixed dpi flag matches monitor list");

            Dictionary<string, object> capabilities = HelperServer.BuildCapabilities();
            Check(object.Equals(capabilities["dpiAwareness"], "perMonitorV2"), "capabilities report perMonitorV2 dpi awareness");
        }

        private static void PointerMappingRoundTrips()
        {
            int[] widths = { 1920, 1921, 2560, 3840, 5760, 7680 };
            int[] origins = { 0, -1920, -3840, -7680 };
            foreach (int origin in origins)
            {
                foreach (int width in widths)
                {
                    bool roundTrips = true;
                    bool inRange = true;
                    int previous = -1;
                    int stride = width > 4096 ? 7 : 1;
                    for (int offset = 0; offset < width; offset += stride)
                    {
                        int x = origin + offset;
                        int normalized = InputService.NormalizeAbsolute(x, origin, width);
                        if (normalized < 0 || normalized > 65535) inRange = false;
                        if (normalized < previous) roundTrips = false;
                        previous = normalized;
                        int mapped = InputService.MapAbsoluteToPixel(normalized, origin, width);
                        if (mapped != x) roundTrips = false;
                    }
                    // Always include the far right pixel and the pixel just before it.
                    foreach (int offset in new int[] { width - 2, width - 1 })
                    {
                        int x = origin + offset;
                        int normalized = InputService.NormalizeAbsolute(x, origin, width);
                        if (normalized < 0 || normalized > 65535) inRange = false;
                        if (InputService.MapAbsoluteToPixel(normalized, origin, width) != x) roundTrips = false;
                    }
                    Check(inRange, "normalized range for origin " + origin + " width " + width);
                    Check(roundTrips, "pixel round-trip for origin " + origin + " width " + width);
                }
            }
            Check(InputService.MapAbsoluteToPixel(0, -1920, 3840) == -1920, "normalized 0 maps to negative-origin left edge");
            Check(InputService.MapAbsoluteToPixel(65535, -1920, 3840) == 1919, "normalized 65535 maps to far right pixel");
            Check(InputService.NormalizeAbsolute(-1921, -1920, 3840) == 0, "left clamp");
            Check(InputService.NormalizeAbsolute(99999, -1920, 3840) == 65535, "right clamp");
            Check(InputService.NormalizeAbsolute(0, 0, 0) == 0, "zero-size virtual screen");
            Check(InputService.NormalizeAbsolute(-2000, -1920, 3840) == 0, "negative overflow clamps to 0");

            Check(InputService.IsPointInVirtualDesktop(-1920, -1080, -1920, -1080, 5760, 3240), "negative-origin point accepted");
            Check(InputService.IsPointInVirtualDesktop(3839, 2159, -1920, -1080, 5760, 3240), "far corner point accepted");
            Check(!InputService.IsPointInVirtualDesktop(-1921, 0, -1920, -1080, 5760, 3240), "left-of-desktop point rejected");
            Check(!InputService.IsPointInVirtualDesktop(3840, 0, -1920, -1080, 5760, 3240), "right-of-desktop point rejected");
            Check(!InputService.IsPointInVirtualDesktop(0, 0, 0, 0, 0, 0), "empty desktop rejects points");
        }

        private static void UiaCoordinateConversion()
        {
            Check(UiaCoordinates.LogicalToPhysicalScale(DisplayService.DpiAwarenessPerMonitor, 144, 96) == 1.0, "per-monitor UIA stays physical");
            Check(UiaCoordinates.LogicalToPhysicalScale(DisplayService.DpiAwarenessUnknown, 144, 96) == 1.0, "unknown awareness stays physical");
            Check(Math.Abs(UiaCoordinates.LogicalToPhysicalScale(DisplayService.DpiAwarenessUnaware, 120, 96) - 1.25) < 0.0001, "unaware 125% scale");
            Check(Math.Abs(UiaCoordinates.LogicalToPhysicalScale(DisplayService.DpiAwarenessUnaware, 144, 96) - 1.5) < 0.0001, "unaware 150% scale");
            Check(UiaCoordinates.LogicalToPhysicalScale(DisplayService.DpiAwarenessUnaware, 96, 96) == 1.0, "unaware 100% scale");
            Check(Math.Abs(UiaCoordinates.LogicalToPhysicalScale(DisplayService.DpiAwarenessSystemAware, 144, 96) - 1.5) < 0.0001, "system-aware on higher-dpi monitor");
            Check(UiaCoordinates.LogicalToPhysicalScale(DisplayService.DpiAwarenessSystemAware, 144, 144) == 1.0, "system-aware on system-dpi monitor");

            NativeMethods.RECT physicalWindow = new NativeMethods.RECT { Left = 0, Top = 0, Right = 480, Bottom = 360 };
            double virtualized = UiaCoordinates.ResolveScale(physicalWindow, true, 0, 0, 320, 240,
                DisplayService.DpiAwarenessUnaware, 144, 96);
            Check(Math.Abs(virtualized - 1.5) < 0.0001, "virtualized unaware root resolves to 1.5");
            double alreadyPhysical = UiaCoordinates.ResolveScale(physicalWindow, true, 0, 0, 480, 360,
                DisplayService.DpiAwarenessUnaware, 144, 96);
            Check(alreadyPhysical == 1.0, "physical unaware root keeps scale 1");
            double perMonitor = UiaCoordinates.ResolveScale(physicalWindow, true, 0, 0, 320, 240,
                DisplayService.DpiAwarenessPerMonitor, 144, 96);
            Check(perMonitor == 1.0, "per-monitor target keeps physical coordinates");
            double noRoot = UiaCoordinates.ResolveScale(physicalWindow, false, 0, 0, 0, 0,
                DisplayService.DpiAwarenessUnaware, 144, 96);
            Check(noRoot == 1.0, "missing root bounds keeps physical coordinates");
            double chromeRoot = UiaCoordinates.ResolveScale(new NativeMethods.RECT { Left = 100, Top = 100, Right = 580, Bottom = 460 },
                true, 100, 100, 484, 364, DisplayService.DpiAwarenessUnaware, 144, 96);
            Check(chromeRoot == 1.0, "slightly larger physical root stays physical");
            double chromeVirtualized = UiaCoordinates.ResolveScale(new NativeMethods.RECT { Left = 100, Top = 100, Right = 580, Bottom = 460 },
                true, 100, 100, 323, 243, DisplayService.DpiAwarenessUnaware, 144, 96);
            Check(Math.Abs(chromeVirtualized - 1.5) < 0.0001, "virtualized root with chrome resolves to 1.5");

            NativeMethods.POINT physicalPoint = UiaCoordinates.CenterPoint(100, 100, 40, 20, 1.0);
            Check(physicalPoint.X == 120 && physicalPoint.Y == 110, "physical element center");
            NativeMethods.POINT scaledPoint = UiaCoordinates.CenterPoint(100, 100, 40, 20, 1.5);
            Check(scaledPoint.X == 180 && scaledPoint.Y == 165, "virtualized element center scaled to physical");
            double px, py, pw, ph;
            UiaCoordinates.ToPhysical(10, 20, 30, 40, 1.25, out px, out py, out pw, out ph);
            Check(px == 12.5 && py == 25 && pw == 37.5 && ph == 50, "rect scale conversion");
            UiaCoordinates.ToPhysical(10, 20, 30, 40, 0, out px, out py, out pw, out ph);
            Check(px == 10 && py == 20 && pw == 30 && ph == 40, "invalid scale defaults to physical");
        }

        private static void VirtualizedContentDpi()
        {
            var context = new RequestContext(default(System.Threading.CancellationToken));
            Check(Math.Abs(CaptureService.VirtualizedContentScale(DisplayService.DpiAwarenessUnaware, 120, 96) - 0.8) < 0.0001, "125% unaware content scale");
            Check(Math.Abs(CaptureService.VirtualizedContentScale(DisplayService.DpiAwarenessUnaware, 144, 96) - (96.0 / 144.0)) < 0.0001, "150% unaware content scale");
            Check(CaptureService.VirtualizedContentScale(DisplayService.DpiAwarenessUnaware, 96, 96) == 1.0, "100% unaware content scale");
            Check(CaptureService.VirtualizedContentScale(DisplayService.DpiAwarenessPerMonitor, 144, 96) == 1.0, "per-monitor content scale");
            Check(Math.Abs(CaptureService.VirtualizedContentScale(DisplayService.DpiAwarenessSystemAware, 144, 96) - (96.0 / 144.0)) < 0.0001, "system-aware content scale");

            // 125% (120 dpi) DPI-unaware target paints an 80x40 logical rect in a 100x50 physical bitmap.
            using (var raw = new Bitmap(100, 50, System.Drawing.Imaging.PixelFormat.Format32bppArgb))
            {
                using (Graphics graphics = Graphics.FromImage(raw))
                using (var brush = new SolidBrush(Color.Red))
                {
                    graphics.Clear(Color.Transparent);
                    graphics.FillRectangle(brush, 0, 0, 80, 40);
                }
                using (Bitmap normalized = CaptureService.NormalizeVirtualizedContent(raw, DisplayService.DpiAwarenessUnaware, 120, context))
                {
                    Check(normalized != null && normalized.Width == 100 && normalized.Height == 50, "125% unaware content normalized");
                    if (normalized != null) Check(normalized.GetPixel(90, 40).A > 0 && normalized.GetPixel(95, 45).A > 0, "125% normalized content fills physical bounds");
                }
            }
            // 150% (144 dpi) DPI-unaware target paints a 67x33 logical rect in a 100x50 physical bitmap.
            using (var raw = new Bitmap(100, 50, System.Drawing.Imaging.PixelFormat.Format32bppArgb))
            {
                using (Graphics graphics = Graphics.FromImage(raw))
                using (var brush = new SolidBrush(Color.Red))
                {
                    graphics.Clear(Color.Transparent);
                    graphics.FillRectangle(brush, 0, 0, 67, 33);
                }
                using (Bitmap normalized = CaptureService.NormalizeVirtualizedContent(raw, DisplayService.DpiAwarenessUnaware, 144, context))
                {
                    Check(normalized != null && normalized.Width == 100 && normalized.Height == 50, "150% unaware content normalized");
                    if (normalized != null) Check(normalized.GetPixel(90, 40).A > 0 && normalized.GetPixel(95, 45).A > 0, "150% normalized content fills physical bounds");
                }
            }
            // A target that actually painted physical-size content must not be scaled or cropped.
            using (var raw = new Bitmap(100, 50, System.Drawing.Imaging.PixelFormat.Format32bppArgb))
            using (Graphics graphics = Graphics.FromImage(raw))
            {
                graphics.Clear(Color.Blue);
                Check(CaptureService.NormalizeVirtualizedContent(raw, DisplayService.DpiAwarenessUnaware, 144, context) == null,
                    "physical full-size content stays unchanged for unaware target");
            }
            // Mismatched expectation falls back to the zero-border heuristic.
            using (var raw = new Bitmap(100, 50, System.Drawing.Imaging.PixelFormat.Format32bppArgb))
            {
                using (Graphics graphics = Graphics.FromImage(raw))
                using (var brush = new SolidBrush(Color.Red))
                {
                    graphics.Clear(Color.Transparent);
                    graphics.FillRectangle(brush, 0, 0, 60, 30);
                }
                using (Bitmap normalized = CaptureService.NormalizeVirtualizedContent(raw, DisplayService.DpiAwarenessUnaware, 120, context))
                {
                    Check(normalized != null && normalized.Width == 100 && normalized.Height == 50, "mismatched unaware content falls back to heuristic");
                    if (normalized != null) Check(normalized.GetPixel(90, 40).A > 0, "heuristic fallback fills physical bounds");
                }
            }
            // Per-monitor target: explicit scale is 1, heuristic still handles a virtualized-looking image.
            using (var raw = new Bitmap(100, 50, System.Drawing.Imaging.PixelFormat.Format32bppArgb))
            {
                using (Graphics graphics = Graphics.FromImage(raw))
                using (var brush = new SolidBrush(Color.Red))
                {
                    graphics.Clear(Color.Transparent);
                    graphics.FillRectangle(brush, 0, 0, 60, 30);
                }
                using (Bitmap normalized = CaptureService.NormalizeVirtualizedContent(raw, DisplayService.DpiAwarenessPerMonitor, 144, context))
                {
                    Check(normalized != null && normalized.Width == 100 && normalized.Height == 50, "per-monitor content normalizes through heuristic");
                }
            }
        }

        private static void StreamArgumentValidation()
        {
            StreamConfig defaults = StreamConfig.Parse(Json.Map("target", "desktop"));
            Check(defaults.IsDesktop && !defaults.IsMonitor && defaults.MonitorId == null, "desktop target parsed");
            Check(defaults.Fps == 4 && defaults.MaxSide == 480 && defaults.Quality == 60 && defaults.MaxFrameBytes == 131072, "stream defaults");

            StreamConfig upper = StreamConfig.Parse(Json.Map("target", "monitor", "monitorId", "\\\\.\\DISPLAY1",
                "fps", 8, "maxSide", 960, "quality", 80, "maxFrameBytes", 131072));
            Check(upper.IsMonitor && upper.MonitorId == "\\\\.\\DISPLAY1", "monitor target parsed");
            Check(upper.Fps == 8 && upper.MaxSide == 960 && upper.Quality == 80 && upper.MaxFrameBytes == 131072, "stream upper bounds accepted");

            StreamConfig lower = StreamConfig.Parse(Json.Map("target", "desktop", "fps", 1, "maxSide", 160, "quality", 40, "maxFrameBytes", 8192));
            Check(lower.Fps == 1 && lower.MaxSide == 160 && lower.Quality == 40 && lower.MaxFrameBytes == 8192, "stream lower bounds accepted");

            StreamConfig ignored = StreamConfig.Parse(Json.Map("target", "desktop", "monitorId", "\\\\.\\DISPLAY2"));
            Check(ignored.MonitorId == null, "desktop target ignores monitorId");

            ExpectFailure("INVALID_ARGUMENT", delegate { StreamConfig.Parse(Json.Map()); });
            ExpectFailure("INVALID_ARGUMENT", delegate { StreamConfig.Parse(Json.Map("target", "window")); });
            ExpectFailure("INVALID_ARGUMENT", delegate { StreamConfig.Parse(Json.Map("target", 4)); });
            ExpectFailure("INVALID_ARGUMENT", delegate { StreamConfig.Parse(Json.Map("target", "monitor")); });
            ExpectFailure("INVALID_ARGUMENT", delegate { StreamConfig.Parse(Json.Map("target", "monitor", "monitorId", "")); });
            ExpectFailure("INVALID_ARGUMENT", delegate { StreamConfig.Parse(Json.Map("target", "monitor", "monitorId", 7)); });
            ExpectFailure("INVALID_ARGUMENT", delegate { StreamConfig.Parse(Json.Map("target", "desktop", "fps", 0)); });
            ExpectFailure("INVALID_ARGUMENT", delegate { StreamConfig.Parse(Json.Map("target", "desktop", "fps", 9)); });
            ExpectFailure("INVALID_ARGUMENT", delegate { StreamConfig.Parse(Json.Map("target", "desktop", "fps", 2.5)); });
            ExpectFailure("INVALID_ARGUMENT", delegate { StreamConfig.Parse(Json.Map("target", "desktop", "fps", "4")); });
            ExpectFailure("INVALID_ARGUMENT", delegate { StreamConfig.Parse(Json.Map("target", "desktop", "maxSide", 159)); });
            ExpectFailure("INVALID_ARGUMENT", delegate { StreamConfig.Parse(Json.Map("target", "desktop", "maxSide", 961)); });
            ExpectFailure("INVALID_ARGUMENT", delegate { StreamConfig.Parse(Json.Map("target", "desktop", "maxSide", 480.5)); });
            ExpectFailure("INVALID_ARGUMENT", delegate { StreamConfig.Parse(Json.Map("target", "desktop", "quality", 39)); });
            ExpectFailure("INVALID_ARGUMENT", delegate { StreamConfig.Parse(Json.Map("target", "desktop", "quality", 81)); });
            ExpectFailure("INVALID_ARGUMENT", delegate { StreamConfig.Parse(Json.Map("target", "desktop", "maxFrameBytes", 8191)); });
            ExpectFailure("INVALID_ARGUMENT", delegate { StreamConfig.Parse(Json.Map("target", "desktop", "maxFrameBytes", 131073)); });
            ExpectFailure("INVALID_ARGUMENT", delegate { StreamConfig.Parse(Json.Map("target", "desktop", "maxFrameBytes", 8192.5)); });
        }

        private static void StreamLayoutComposition()
        {
            MonitorInfo first = TestMonitor("\\\\.\\DISPLAY1", 0, 0, 1920, 1080, 96, true);
            MonitorInfo second = TestMonitor("\\\\.\\DISPLAY2", -2560, -360, 2560, 1440, 144, false);
            var monitors = new List<MonitorInfo> { first, second };

            string monitorId;
            StreamCanvas single = StreamLayout.Compose(
                StreamConfig.Parse(Json.Map("target", "monitor", "monitorId", "\\\\.\\DISPLAY2")), monitors, out monitorId);
            Check(monitorId == "\\\\.\\DISPLAY2", "monitor target resolves its id");
            Check(single.Left == -2560 && single.Top == -360 && single.Width == 2560 && single.Height == 1440, "monitor canvas is the monitor rect");
            Check(single.Sources.Count == 1 && single.Sources[0].MonitorId == "\\\\.\\DISPLAY2", "monitor target captures one source");
            Check(single.Sources[0].OffsetX == 0 && single.Sources[0].OffsetY == 0, "monitor source sits at canvas origin");
            Check(single.Sources[0].Dpi == 144 && Math.Abs(single.Sources[0].Scale - 1.5) < 0.0001, "monitor source keeps dpi/scale");
            Check(single.Sources[0].Width == 2560 && single.Sources[0].Height == 1440, "monitor source keeps physical size");
            ExpectFailure("INVALID_ARGUMENT", delegate
            {
                string ignoredId;
                StreamLayout.Compose(StreamConfig.Parse(Json.Map("target", "monitor", "monitorId", "\\\\.\\DISPLAY9")), monitors, out ignoredId);
            });
            ExpectFailure("INVALID_ARGUMENT", delegate
            {
                string ignoredId;
                StreamLayout.Compose(StreamConfig.Parse(Json.Map("target", "desktop")), new List<MonitorInfo>(), out ignoredId);
            });

            StreamCanvas desktop = StreamLayout.Compose(StreamConfig.Parse(Json.Map("target", "desktop")), monitors, out monitorId);
            Check(monitorId == null, "desktop target has no monitorId");
            Check(desktop.Left == -2560 && desktop.Top == -360 && desktop.Width == 4480 && desktop.Height == 1440, "virtual desktop canvas is the monitor union");
            Check(desktop.Sources.Count == 2, "desktop target captures every monitor");
            Check(desktop.Sources[0].MonitorId == "\\\\.\\DISPLAY1" && desktop.Sources[0].OffsetX == 2560 && desktop.Sources[0].OffsetY == 360, "primary monitor offset in canvas");
            Check(desktop.Sources[1].MonitorId == "\\\\.\\DISPLAY2" && desktop.Sources[1].OffsetX == 0 && desktop.Sources[1].OffsetY == 0, "secondary monitor offset in canvas");
            Check(desktop.Sources[0].Width == 1920 && desktop.Sources[0].Height == 1080 &&
                  desktop.Sources[1].Width == 2560 && desktop.Sources[1].Height == 1440, "mixed-dpi sources keep physical sizes");
            Check(desktop.Sources[0].OffsetX + desktop.Sources[0].Width <= desktop.Width &&
                  desktop.Sources[1].OffsetY + desktop.Sources[1].Height <= desktop.Height, "sources fit inside canvas");

            StreamCanvas singleFirst = StreamLayout.Compose(
                StreamConfig.Parse(Json.Map("target", "monitor", "monitorId", "\\\\.\\DISPLAY1")), monitors, out monitorId);
            Check(StreamLayout.MonitorsMatch(true, desktop.Sources, monitors), "unchanged desktop matches");
            Check(!StreamLayout.MonitorsMatch(true, desktop.Sources, new List<MonitorInfo> { first }), "removed monitor detected");
            Check(!StreamLayout.MonitorsMatch(true, desktop.Sources, new List<MonitorInfo>
            {
                first, second, TestMonitor("\\\\.\\DISPLAY3", 1920, -360, 1920, 1080, 96, false)
            }), "added monitor detected");
            Check(!StreamLayout.MonitorsMatch(true, desktop.Sources, new List<MonitorInfo>
            {
                first, TestMonitor("\\\\.\\DISPLAY2", -1280, -360, 1280, 1440, 144, false)
            }), "moved or resized monitor detected");
            Check(!StreamLayout.MonitorsMatch(true, desktop.Sources, new List<MonitorInfo>
            {
                first, TestMonitor("\\\\.\\DISPLAY2", -2560, -360, 2560, 1440, 120, false)
            }), "changed monitor dpi detected");
            Check(!StreamLayout.MonitorsMatch(true, desktop.Sources, new List<MonitorInfo>()), "empty monitor list detected");
            Check(StreamLayout.MonitorsMatch(false, singleFirst.Sources, new List<MonitorInfo> { first, second }), "monitor stream matches alongside other monitors");
            Check(StreamLayout.MonitorsMatch(false, singleFirst.Sources, new List<MonitorInfo> { first }), "monitor stream matches alone");
            Check(!StreamLayout.MonitorsMatch(false, singleFirst.Sources, new List<MonitorInfo> { second }), "missing captured monitor detected");
            Check(!StreamLayout.MonitorsMatch(false, singleFirst.Sources, new List<MonitorInfo>
            {
                TestMonitor("\\\\.\\DISPLAY1", 0, 0, 1920, 1080, 120, true)
            }), "captured monitor dpi change detected");
            Check(StreamLayout.MonitorsMatch(false, singleFirst.Sources, new List<MonitorInfo>
            {
                first, TestMonitor("\\\\.\\DISPLAY2", -1280, -360, 1280, 1440, 144, false)
            }), "unrelated monitor change keeps single-monitor stream alive");
        }

        private static void StreamOutputDimensions()
        {
            int width;
            int height;
            StreamLayout.OutputSize(1920, 1080, 480, out width, out height);
            Check(width == 480 && height == 270, "1080p scaled to 480");
            StreamLayout.OutputSize(1920, 1080, 960, out width, out height);
            Check(width == 960 && height == 540, "1080p scaled to 960");
            StreamLayout.OutputSize(3840, 1080, 480, out width, out height);
            Check(width == 480 && height == 135, "ultrawide scaled to 480");
            StreamLayout.OutputSize(1080, 1920, 480, out width, out height);
            Check(width == 270 && height == 480, "portrait scaled to 480");
            StreamLayout.OutputSize(3440, 1440, 480, out width, out height);
            Check(width == 480 && height == 201, "3440x1440 scaled to 480");
            StreamLayout.OutputSize(4480, 1440, 480, out width, out height);
            Check(width == 480 && height == 154, "dual mixed-dpi canvas scaled to 480");
            StreamLayout.OutputSize(640, 480, 960, out width, out height);
            Check(width == 640 && height == 480, "small canvas is not upscaled");
            StreamLayout.OutputSize(100, 50, 160, out width, out height);
            Check(width == 100 && height == 50, "canvas below min maxSide stays unchanged");
            StreamLayout.OutputSize(2560, 1440, 160, out width, out height);
            Check(width == 160 && height == 90, "min maxSide scales longest side");
            StreamLayout.OutputSize(0, 0, 480, out width, out height);
            Check(width == 1 && height == 1, "degenerate canvas stays at least 1x1");
        }

        private static void StreamEncodeBudgetLadder()
        {
            List<JpegStep> steps = StreamEncodeBudget.Steps(480, 270, 60);
            Check(steps[0].Width == 480 && steps[0].Height == 270 && steps[0].Quality == 60, "first attempt uses nominal size and quality");
            int nominalCount = 0;
            while (nominalCount < steps.Count && steps[nominalCount].Width == 480 && steps[nominalCount].Height == 270) nominalCount++;
            Check(nominalCount == 4, "60 quality ladder has 4 steps (60/50/40/30)");
            Check(steps[1].Quality == 50 && steps[2].Quality == 40 && steps[3].Quality == 30, "quality steps descend by 10");
            Check(nominalCount < steps.Count && steps[nominalCount].Width == 408 && steps[nominalCount].Height == 229 &&
                  steps[nominalCount].Quality == 30, "scale steps follow quality steps");
            Check(steps.Count == nominalCount + StreamEncodeBudget.ScaleSteps, "scale steps are bounded");
            Check(steps[steps.Count - 1].Width < 480 && steps[steps.Count - 1].Height < 270, "scale steps shrink the frame");

            int previousWidth = steps[0].Width;
            int previousHeight = steps[0].Height;
            bool valid = true;
            foreach (JpegStep step in steps)
            {
                if (step.Width < 1 || step.Height < 1) valid = false;
                if (step.Quality < StreamEncodeBudget.BudgetMinQuality || step.Quality > 80) valid = false;
                if (step.Width > previousWidth || step.Height > previousHeight) valid = false;
                previousWidth = step.Width;
                previousHeight = step.Height;
            }
            Check(valid, "attempts stay in bounds and never grow");

            List<JpegStep> high = StreamEncodeBudget.Steps(960, 540, 80);
            Check(high[0].Quality == 80 && high[1].Quality == 70 && high[2].Quality == 60 &&
                  high[3].Quality == 50 && high[4].Quality == 40 && high[5].Quality == 30, "80 quality ladder");
            Check(high.Count == 6 + StreamEncodeBudget.ScaleSteps, "80 ladder plus bounded scale steps");

            List<JpegStep> low = StreamEncodeBudget.Steps(160, 90, 40);
            Check(low[0].Width == 160 && low[0].Height == 90 && low[0].Quality == 40, "minimum quality keeps nominal first attempt");
            Check(low[1].Quality == 30 && low[2].Width < 160 && low[2].Height < 90, "minimum quality scales after one quality step");

            List<JpegStep> tiny = StreamEncodeBudget.Steps(1, 1, 40);
            bool tinyValid = tiny.Count >= 1;
            foreach (JpegStep step in tiny) if (step.Width < 1 || step.Height < 1) tinyValid = false;
            Check(tinyValid, "tiny canvases never produce zero dimensions");

            List<JpegStep> huge = StreamEncodeBudget.Steps(960, 540, 80);
            Check(huge.Count <= 16, "budget attempts are bounded");
        }

        private static void StreamJpegBudget()
        {
            using (var canvas = new Bitmap(320, 180, System.Drawing.Imaging.PixelFormat.Format32bppArgb))
            {
                using (Graphics graphics = Graphics.FromImage(canvas))
                {
                    graphics.Clear(Color.Black);
                }
                System.Drawing.Imaging.BitmapData data = canvas.LockBits(
                    new Rectangle(0, 0, 320, 180), System.Drawing.Imaging.ImageLockMode.WriteOnly,
                    System.Drawing.Imaging.PixelFormat.Format32bppArgb);
                try
                {
                    var row = new byte[320 * 4];
                    uint state = 0x12345678u;
                    for (int y = 0; y < 180; y++)
                    {
                        for (int x = 0; x < 320; x++)
                        {
                            state = state * 1664525u + 1013904223u;
                            row[x * 4] = (byte)(state >> 24);
                            row[x * 4 + 1] = (byte)(state >> 16);
                            row[x * 4 + 2] = (byte)(state >> 8);
                            row[x * 4 + 3] = 255;
                        }
                        Marshal.Copy(row, 0, IntPtr.Add(data.Scan0, y * data.Stride), row.Length);
                    }
                }
                finally
                {
                    canvas.UnlockBits(data);
                }

                byte[] jpeg;
                int width;
                int height;
                int attempts;
                bool ok = StreamJpeg.TryEncode(canvas, 320, 180, 60, 131072, out jpeg, out width, out height, out attempts);
                Check(ok && jpeg != null && jpeg.Length <= 131072, "generous budget encodes");
                Check(ok && jpeg[0] == 0xFF && jpeg[1] == 0xD8 && jpeg[jpeg.Length - 2] == 0xFF && jpeg[jpeg.Length - 1] == 0xD9, "generous budget emits a complete jpeg");
                Check(width == 320 && height == 180 && attempts == 1, "generous budget keeps nominal dimensions on the first attempt");

                ok = StreamJpeg.TryEncode(canvas, 320, 180, 60, 8192, out jpeg, out width, out height, out attempts);
                Check(ok && jpeg != null && jpeg.Length <= 8192, "tight budget is respected");
                Check(ok && jpeg[0] == 0xFF && jpeg[1] == 0xD8 && jpeg[jpeg.Length - 2] == 0xFF && jpeg[jpeg.Length - 1] == 0xD9, "budgeted frame is a complete jpeg");
                Check(width > 0 && width <= 320 && height > 0 && height <= 180, "budgeted dimensions fit the nominal frame");
                Check(attempts >= 1 && attempts <= StreamEncodeBudget.Steps(320, 180, 60).Count, "budgeted attempt count is bounded");

                ok = StreamJpeg.TryEncode(canvas, 320, 180, 60, 64, out jpeg, out width, out height, out attempts);
                Check(!ok && jpeg == null && width == 0 && height == 0, "impossible budget fails without emitting an oversize frame");
            }
        }

        private static void StreamSlotSemantics()
        {
            var slot = new StreamSlot();
            Check(slot.State == StreamState.Starting && slot.Active && slot.LatestSeq == 0, "new slot starts at starting/seq 0");
            Dictionary<string, object> initial = slot.FrameJson("st1", 0);
            Check((string)initial["state"] == "starting" && (bool)initial["active"] && (string)initial["streamId"] == "st1", "starting response flags");
            Check(Convert.ToInt64(initial["seq"]) == 0 && !initial.ContainsKey("data") && !initial.ContainsKey("width"), "no frame yet omits data and dimensions");

            long seq = slot.Publish(new byte[] { 0xFF, 0xD8, 1, 2 }, 320, 180, 1234L);
            Check(seq == 1 && slot.State == StreamState.Active && slot.Active, "first publish activates the stream");
            Dictionary<string, object> first = slot.FrameJson("st1", 0);
            Check((string)first["state"] == "active" && (bool)first["active"] && Convert.ToInt64(first["seq"]) == 1, "active response seq/state");
            Check(Convert.ToInt32(first["width"]) == 320 && Convert.ToInt32(first["height"]) == 180, "frame dimensions reported");
            Check((string)first["mimeType"] == "image/jpeg" && Convert.ToInt64(first["capturedAt"]) == 1234L, "frame mime and capturedAt reported");
            Check(first.ContainsKey("data") && (string)first["data"] == Convert.ToBase64String(new byte[] { 0xFF, 0xD8, 1, 2 }), "new frame carries base64 data");
            Check(!first.ContainsKey("reason") && !first.ContainsKey("error"), "active frame has no reason/error");

            Dictionary<string, object> same = slot.FrameJson("st1", 1);
            Check(!same.ContainsKey("data"), "matching sinceSeq omits data");
            Check(Convert.ToInt64(same["seq"]) == 1 && same.ContainsKey("width") && same.ContainsKey("mimeType"), "matching sinceSeq still reports seq and last frame metadata");
            Check(!slot.FrameJson("st1", 5).ContainsKey("data"), "future sinceSeq omits data");
            Check(slot.FrameJson("st1", 0).ContainsKey("data"), "older sinceSeq still receives the latest frame");

            long nextSeq = slot.Publish(new byte[] { 0xFF, 0xD8, 9 }, 160, 90, 2345L);
            Check(nextSeq == 2, "seq increments per published frame");
            Dictionary<string, object> delta = slot.FrameJson("st1", 1);
            Check(delta.ContainsKey("data") && (string)delta["data"] == Convert.ToBase64String(new byte[] { 0xFF, 0xD8, 9 }), "newer frame sends data");
            Check(Convert.ToInt64(delta["seq"]) == 2 && Convert.ToInt32(delta["width"]) == 160 && Convert.ToInt32(delta["height"]) == 90, "latest frame wins the slot");

            Check(slot.Finish(StreamState.Stopped, "desktop_locked", null, null), "finish transitions to stopped");
            Check(slot.State == StreamState.Stopped && !slot.Active, "stopped slot is inactive");
            Dictionary<string, object> stopped = slot.FrameJson("st1", 0);
            Check(!(bool)stopped["active"] && (string)stopped["state"] == "stopped" && (string)stopped["reason"] == "desktop_locked", "stopped response carries reason");
            Check(Convert.ToInt64(stopped["seq"]) == 2 && !stopped.ContainsKey("data") && !stopped.ContainsKey("error"), "stopped response keeps last seq and omits data");
            Check(slot.Publish(new byte[] { 1 }, 1, 1, 1L) == 0 && slot.LatestSeq == 2, "publish after stop is ignored");
            Check(!slot.Finish(StreamState.Error, "capture_failed", "capture_failed", "late"), "first terminal state wins");

            var failing = new StreamSlot();
            failing.Publish(new byte[] { 0xFF, 0xD8 }, 100, 50, 10L);
            Check(failing.Finish(StreamState.Error, "capture_failed", "capture_failed", "boom"), "finish transitions to error");
            Dictionary<string, object> errored = failing.FrameJson("st1", 0);
            Check(!(bool)errored["active"] && (string)errored["state"] == "error" && (string)errored["reason"] == "capture_failed", "error response flags");
            var error = errored["error"] as Dictionary<string, object>;
            Check(error != null && (string)error["code"] == "capture_failed" && (string)error["message"] == "boom", "error payload carried");
            Check(!errored.ContainsKey("data") && Convert.ToInt64(errored["seq"]) == 1, "error response omits data and keeps last seq");

            var monitorChanged = new StreamSlot();
            monitorChanged.Publish(new byte[] { 0xFF, 0xD8 }, 100, 50, 10L);
            Check(monitorChanged.Finish(StreamState.Stopped, "monitor_changed", null, null), "monitor change stops");
            Check((string)monitorChanged.FrameJson("st1", 0)["reason"] == "monitor_changed", "monitor_changed reason reported");

            var explicitStop = new StreamSlot();
            explicitStop.Publish(new byte[] { 0xFF, 0xD8 }, 100, 50, 10L);
            Check(explicitStop.Finish(StreamState.Stopped, "stopped", null, null), "explicit stop");
            Dictionary<string, object> explicitJson = explicitStop.FrameJson("st1", 0);
            Check((string)explicitJson["state"] == "stopped" && (string)explicitJson["reason"] == "stopped" && !explicitJson.ContainsKey("data"), "explicit stop response");

            Check(StreamSlot.StateName(StreamState.Starting) == "starting" && StreamSlot.StateName(StreamState.Active) == "active" &&
                  StreamSlot.StateName(StreamState.Stopped) == "stopped" && StreamSlot.StateName(StreamState.Error) == "error", "state names match protocol");
        }

        private static void CapabilitiesAdvertiseStream()
        {
            Dictionary<string, object> capabilities = HelperServer.BuildCapabilities();
            var stream = capabilities["stream"] as Dictionary<string, object>;
            Check(stream != null, "capabilities expose stream");
            if (stream != null)
            {
                Check(stream["supported"] is bool, "stream supported is boolean");
                Check((bool)stream["supported"] == CaptureService.WgcSupported(), "stream supported tracks WGC availability");
                Check(Convert.ToInt32(stream["maxFps"]) == 8, "stream maxFps is 8");
                Check(Convert.ToInt32(stream["maxSide"]) == 960, "stream maxSide is 960");
                Check(Convert.ToInt32(stream["maxFrameBytes"]) == 131072, "stream maxFrameBytes is 131072");
                var formats = stream["formats"] as List<object>;
                Check(formats != null && formats.Count == 1 && (string)formats[0] == "image/jpeg", "stream formats advertise jpeg");
                var targets = stream["targets"] as List<object>;
                Check(targets != null && targets.Count == 2 && (string)targets[0] == "monitor" && (string)targets[1] == "desktop", "stream targets advertise monitor and desktop");
            }

            Dictionary<string, object> environment = HelperServer.BuildEnvironment();
            var displays = environment["displays"] as List<object>;
            Check(displays != null && displays.Count >= 1, "environment exposes displays");
            if (displays != null)
            {
                int monitorCount = Convert.ToInt32(environment["monitors"]);
                Check(displays.Count == monitorCount, "displays match the monitor count");
                foreach (object item in displays)
                {
                    var display = item as Dictionary<string, object>;
                    Check(display != null && display.ContainsKey("id") && display.ContainsKey("deviceName") &&
                          display.ContainsKey("bounds") && display.ContainsKey("dpi") && display.ContainsKey("scale") &&
                          display.ContainsKey("primary"), "display entries carry monitor fields");
                    if (display == null) continue;
                    Check((string)display["deviceName"] == (string)display["id"], "display id is the device name");
                    Check(Convert.ToUInt32(display["dpi"]) >= 96, "display dpi is at least 96");
                    var bounds = display["bounds"] as Dictionary<string, object>;
                    Check(bounds != null && Convert.ToInt32(bounds["width"]) > 0 && Convert.ToInt32(bounds["height"]) > 0, "display bounds are positive");
                    Check(display["primary"] is bool, "display primary is boolean");
                }
            }

            Check(StreamService.MaxActiveStreams == 2, "stream limit is 2");
            Check(StreamService.CanStartStream(0) && StreamService.CanStartStream(1) && !StreamService.CanStartStream(2), "stream limit helper");
            Check(StreamService.FormatStreamId(3) == "st3", "stream id format");
        }

        private static void OverlayArgumentValidation()
        {
            long expires = 5000;
            List<OverlayElement> parsed = OverlayProtocol.ParseElements(Json.List(
                Json.Map("kind", "rect", "x", 10, "y", 20, "width", 100, "height", 50),
                Json.Map("kind", "ellipse", "x", 0, "y", 0, "width", 40, "height", 40, "fill", true, "color", "#00ff00", "strokeWidth", 5),
                Json.Map("kind", "line", "x1", 1, "y1", 2, "x2", 30, "y2", 40),
                Json.Map("kind", "arrow", "x1", 0, "y1", 0, "x2", 50, "y2", 10, "id", "arrow_1"),
                Json.Map("kind", "text", "x", 5, "y", 6, "text", "shown", "fontSize", 20, "color", "#ffffff")), expires);
            Check(parsed.Count == 5, "overlay parses five element kinds");
            Check(parsed[0].X1 == 10 && parsed[0].Y1 == 20 && parsed[0].X2 == 110 && parsed[0].Y2 == 70, "overlay rect corners");
            Check(parsed[0].ColorRgb == OverlayProtocol.DefaultShapeColorRgb && parsed[0].StrokeWidth == 3 && !parsed[0].Fill, "overlay rect defaults");
            Check(parsed[1].Fill && parsed[1].ColorRgb == 0x00FF00 && parsed[1].StrokeWidth == 5, "overlay ellipse style");
            Check(parsed[2].Kind == "line" && parsed[2].X2 == 30 && parsed[2].Y2 == 40, "overlay line endpoints");
            Check(parsed[3].Id == "arrow_1", "overlay explicit id");
            Check(parsed[4].Text == "shown" && parsed[4].FontSize == 20 && parsed[4].ColorRgb == 0xFFFFFF, "overlay text fields");
            Check(parsed[0].ExpiresAt == expires, "overlay expiry assigned");

            Check(OverlayProtocol.ParseTtl(Json.Map()) == OverlayProtocol.DefaultTtlMs, "overlay default ttl");
            Check(OverlayProtocol.ParseTtl(Json.Map("ttlMs", OverlayProtocol.MinTtlMs)) == OverlayProtocol.MinTtlMs, "overlay min ttl");
            Check(OverlayProtocol.ParseTtl(Json.Map("ttlMs", OverlayProtocol.MaxTtlMs)) == OverlayProtocol.MaxTtlMs, "overlay max ttl");

            var desktop = new NativeMethods.RECT { Left = -1920, Top = 0, Right = 2880, Bottom = 1800 };
            List<OverlayElement> clamped = OverlayProtocol.ParseElements(Json.List(
                Json.Map("kind", "rect", "x", -5000, "y", -50, "width", 100, "height", 100),
                Json.Map("kind", "rect", "x", 2800, "y", 1700, "width", 400, "height", 400),
                Json.Map("kind", "text", "x", 99999, "y", -99999, "text", "edge")), expires);
            OverlayProtocol.ClampToDesktop(clamped, desktop);
            Check(clamped[0].X1 == -1920 && clamped[0].Y1 == 0, "overlay clamps to the desktop origin");
            Check(clamped[0].X2 > clamped[0].X1 && clamped[0].Y2 > clamped[0].Y1, "overlay clamp keeps shapes non-empty");
            Check(clamped[1].X2 <= 2880 && clamped[1].Y2 <= 1800, "overlay clamps to the desktop far edge");
            Check(clamped[2].X1 == 2879 && clamped[2].Y1 == 0, "overlay clamps text anchors");

            ExpectFailure("INVALID_ARGUMENT", delegate { OverlayProtocol.ParseElements(null, expires); });
            ExpectFailure("INVALID_ARGUMENT", delegate { OverlayProtocol.ParseElements(Json.List(), expires); });
            ExpectFailure("INVALID_ARGUMENT", delegate { OverlayProtocol.ParseElements(Json.List("not-an-object"), expires); });
            ExpectFailure("INVALID_ARGUMENT", delegate { OverlayProtocol.ParseElements(Json.List(Json.Map("kind", "circle", "x", 0, "y", 0, "width", 1, "height", 1)), expires); });
            ExpectFailure("INVALID_ARGUMENT", delegate { OverlayProtocol.ParseElements(Json.List(Json.Map("kind", "rect", "x", 0, "y", 0, "width", 0, "height", 1)), expires); });
            ExpectFailure("INVALID_ARGUMENT", delegate { OverlayProtocol.ParseElements(Json.List(Json.Map("kind", "rect", "x", 0, "y", 0, "width", 1, "height", 1, "color", "red")), expires); });
            ExpectFailure("INVALID_ARGUMENT", delegate { OverlayProtocol.ParseElements(Json.List(Json.Map("kind", "rect", "x", 0, "y", 0, "width", 1, "height", 1, "strokeWidth", 17)), expires); });
            ExpectFailure("INVALID_ARGUMENT", delegate { OverlayProtocol.ParseElements(Json.List(Json.Map("kind", "line", "x1", 5, "y1", 5, "x2", 5, "y2", 5)), expires); });
            ExpectFailure("INVALID_ARGUMENT", delegate { OverlayProtocol.ParseElements(Json.List(Json.Map("kind", "text", "x", 0, "y", 0, "text", new string('a', OverlayProtocol.MaxTextLength + 1))), expires); });
            ExpectFailure("INVALID_ARGUMENT", delegate { OverlayProtocol.ParseElements(Json.List(Json.Map("kind", "text", "x", 0, "y", 0, "text", "hi", "fontSize", 9)), expires); });
            ExpectFailure("INVALID_ARGUMENT", delegate { OverlayProtocol.ParseElements(Json.List(Json.Map("kind", "text", "x", 0, "y", 0, "text", "hi", "id", "bad id!")), expires); });
            ExpectFailure("INVALID_ARGUMENT", delegate { OverlayProtocol.ParseElements(Json.List(Json.Map("kind", "text", "x", 0, "y", 0, "text", "a\nb")), expires); });
            ExpectFailure("INVALID_ARGUMENT", delegate { OverlayProtocol.ParseElements(Json.List(Json.Map("kind", "rect", "x", 0, "y", 0, "width", 1, "height", 1, "id", "fb-pulse")), expires); });
            ExpectFailure("INVALID_ARGUMENT", delegate { OverlayProtocol.ParseElements(Json.List(Json.Map("kind", "rect", "x", 0, "y", 0, "width", 20001, "height", 1)), expires); });
            ExpectFailure("INVALID_ARGUMENT", delegate { OverlayProtocol.ParseElements(Json.List(Json.Map("kind", "rect", "x", 0, "y", 0, "width", 20000, "height", 20000)), expires); });
            ExpectFailure("INVALID_ARGUMENT", delegate { OverlayProtocol.ParseTtl(Json.Map("ttlMs", 100)); });
            ExpectFailure("INVALID_ARGUMENT", delegate { OverlayProtocol.ParseTtl(Json.Map("ttlMs", 60001)); });
            var tooMany = new List<object>();
            for (int i = 0; i < OverlayProtocol.MaxElements + 1; i++)
                tooMany.Add(Json.Map("kind", "rect", "x", 0, "y", 0, "width", 1, "height", 1));
            ExpectFailure("INVALID_ARGUMENT", delegate { OverlayProtocol.ParseElements(tooMany, expires); });
        }

        private static void CapabilitiesAdvertiseOverlay()
        {
            Dictionary<string, object> capabilities = HelperServer.BuildCapabilities();
            var overlay = capabilities["overlay"] as Dictionary<string, object>;
            Check(overlay != null, "capabilities expose overlay");
            if (overlay != null)
            {
                Check(overlay["supported"] is bool, "overlay supported is boolean");
                Check((bool)overlay["supported"] == WindowsInfo.IsSupported, "overlay supported tracks the OS build");
                Check(Convert.ToInt32(overlay["maxElements"]) == OverlayProtocol.MaxElements, "overlay maxElements");
                Check(Convert.ToInt32(overlay["maxTextLength"]) == OverlayProtocol.MaxTextLength, "overlay maxTextLength");
                Check(Convert.ToInt32(overlay["maxTtlMs"]) == OverlayProtocol.MaxTtlMs, "overlay maxTtlMs");
                Check(overlay["captureExcluded"] is bool, "overlay captureExcluded is boolean");
                var kinds = overlay["kinds"] as List<object>;
                Check(kinds != null && kinds.Count == 5 && (string)kinds[0] == "rect" && (string)kinds[4] == "text", "overlay kinds advertised");
            }
        }

        private static void SnapshotDiffMatching()
        {
            var baseline = new SnapshotRecord { Id = "s1", WindowId = "w1", MaxNodes = 500, MaxDepth = 12 };
            SnapshotElement Base(string id, string parent, string role, string name, string runtime, string value)
            {
                var element = new SnapshotElement
                {
                    ElementId = id, ParentId = parent, Role = role, Name = name, AutomationId = "",
                    ClassName = "", RuntimeId = runtime, Value = value, Enabled = true,
                    PatternNames = new List<string>()
                };
                baseline.Elements[id] = element;
                baseline.Order.Add(element);
                return element;
            }
            Base("e1", null, "Window", "Editor", "1/100", null);
            Base("e2", "e1", "Button", "Save", "1/101", null);
            Base("e3", "e1", "Text", "Old", "1/102", "old");

            var current = new SnapshotRecord { Id = "s2", WindowId = "w1", MaxNodes = 500, MaxDepth = 12 };
            var nodes = new List<SnapshotElement>();
            SnapshotElement Cur(string traversalId, string parent, string role, string name, string runtime, string value)
            {
                var element = new SnapshotElement
                {
                    ElementId = traversalId, ParentId = parent, Role = role, Name = name, AutomationId = "",
                    ClassName = "", RuntimeId = runtime, Value = value, Enabled = true,
                    PatternNames = new List<string>()
                };
                nodes.Add(element);
                current.Elements[traversalId] = element;
                current.Order.Add(element);
                return element;
            }
            Cur("e1", null, "Window", "Editor", "1/100", null);
            Cur("e2", "e1", "Button", "Save as", "1/101", null);
            Cur("e3", "e1", "Edit", "New", "1/103", "hello");
            var state = new TraversalState { Record = current, MaxNodes = 500, MaxDepth = 12 };
            state.Nodes.AddRange(nodes);
            SnapshotDiffResult diff = SnapshotDiff.Compute(baseline, state);
            Check(diff.Added.Count == 1 && diff.Added[0] == "e4", "diff added gets next id");
            Check(diff.Removed.Count == 1 && diff.Removed[0] == "e3", "diff removed lists old id");
            Check(diff.Updated.Count == 1 && diff.Updated[0].ElementId == "e2", "diff updated keeps id");
            bool nameChange = false;
            foreach (SnapshotDiffChange change in diff.Updated[0].Changes)
            {
                if (change.Field == "name" && (string)change.From == "Save" && (string)change.To == "Save as")
                    nameChange = true;
            }
            Check(nameChange, "diff name change reported");
            Check(diff.Serialized.Count == 2, "diff serializes added and updated only");
            Check(nodes[2].ElementId == "e4", "added node remapped");
            Check(current.Elements.ContainsKey("e4") && !current.Elements.ContainsKey("e3"), "record rebuilt under remapped ids");

            // Runtime-less fallback: same structure matches by fingerprint.
            var fpBaseline = new SnapshotRecord { Id = "s3", WindowId = "w2", MaxNodes = 500, MaxDepth = 12 };
            var root = new SnapshotElement { ElementId = "e1", ParentId = null, Role = "Window", Name = "App", AutomationId = "", ClassName = "", Enabled = true, PatternNames = new List<string>() };
            var button = new SnapshotElement { ElementId = "e2", ParentId = "e1", Role = "Button", Name = "OK", AutomationId = "", ClassName = "", Enabled = true, PatternNames = new List<string>() };
            fpBaseline.Elements["e1"] = root; fpBaseline.Elements["e2"] = button;
            fpBaseline.Order.Add(root); fpBaseline.Order.Add(button);
            var fpCurrent = new SnapshotRecord { Id = "s4", WindowId = "w2", MaxNodes = 500, MaxDepth = 12 };
            var fpRoot = new SnapshotElement { ElementId = "e1", ParentId = null, Role = "Window", Name = "App", AutomationId = "", ClassName = "", Enabled = true, PatternNames = new List<string>() };
            var fpButton = new SnapshotElement { ElementId = "e2", ParentId = "e1", Role = "Button", Name = "OK", AutomationId = "", ClassName = "", Enabled = true, PatternNames = new List<string>() };
            fpCurrent.Order.Add(fpRoot); fpCurrent.Order.Add(fpButton);
            var fpState = new TraversalState { Record = fpCurrent, MaxNodes = 500, MaxDepth = 12 };
            fpState.Nodes.Add(fpRoot); fpState.Nodes.Add(fpButton);
            SnapshotDiffResult fpDiff = SnapshotDiff.Compute(fpBaseline, fpState);
            Check(fpDiff.Added.Count == 0 && fpDiff.Removed.Count == 0 && fpDiff.Updated.Count == 0, "fingerprint fallback matches unchanged tree");
            Check(fpDiff.UnchangedCount == 2, "fingerprint fallback counts unchanged");

            // Runtime match reports a parent move.
            var moveBaseline = new SnapshotRecord { Id = "s5", WindowId = "w3", MaxNodes = 500, MaxDepth = 12 };
            var mRoot = new SnapshotElement { ElementId = "e1", ParentId = null, Role = "Window", Name = "App", AutomationId = "", ClassName = "", RuntimeId = "2/1", Enabled = true, PatternNames = new List<string>() };
            var mA = new SnapshotElement { ElementId = "e2", ParentId = "e1", Role = "Pane", Name = "A", AutomationId = "", ClassName = "", RuntimeId = "2/2", Enabled = true, PatternNames = new List<string>() };
            var mB = new SnapshotElement { ElementId = "e3", ParentId = "e1", Role = "Pane", Name = "B", AutomationId = "", ClassName = "", RuntimeId = "2/3", Enabled = true, PatternNames = new List<string>() };
            var mChild = new SnapshotElement { ElementId = "e4", ParentId = "e2", Role = "Button", Name = "Go", AutomationId = "", ClassName = "", RuntimeId = "2/4", Enabled = true, PatternNames = new List<string>() };
            moveBaseline.Elements["e1"] = mRoot; moveBaseline.Elements["e2"] = mA; moveBaseline.Elements["e3"] = mB; moveBaseline.Elements["e4"] = mChild;
            moveBaseline.Order.Add(mRoot); moveBaseline.Order.Add(mA); moveBaseline.Order.Add(mB); moveBaseline.Order.Add(mChild);
            var moveCurrent = new SnapshotRecord { Id = "s6", WindowId = "w3", MaxNodes = 500, MaxDepth = 12 };
            var cRoot = new SnapshotElement { ElementId = "e1", ParentId = null, Role = "Window", Name = "App", AutomationId = "", ClassName = "", RuntimeId = "2/1", Enabled = true, PatternNames = new List<string>() };
            var cA = new SnapshotElement { ElementId = "e2", ParentId = "e1", Role = "Pane", Name = "A", AutomationId = "", ClassName = "", RuntimeId = "2/2", Enabled = true, PatternNames = new List<string>() };
            var cB = new SnapshotElement { ElementId = "e3", ParentId = "e1", Role = "Pane", Name = "B", AutomationId = "", ClassName = "", RuntimeId = "2/3", Enabled = true, PatternNames = new List<string>() };
            var cChild = new SnapshotElement { ElementId = "e4", ParentId = "e3", Role = "Button", Name = "Go", AutomationId = "", ClassName = "", RuntimeId = "2/4", Enabled = true, PatternNames = new List<string>() };
            moveCurrent.Order.Add(cRoot); moveCurrent.Order.Add(cA); moveCurrent.Order.Add(cB); moveCurrent.Order.Add(cChild);
            var moveState = new TraversalState { Record = moveCurrent, MaxNodes = 500, MaxDepth = 12 };
            moveState.Nodes.Add(cRoot); moveState.Nodes.Add(cA); moveState.Nodes.Add(cB); moveState.Nodes.Add(cChild);
            SnapshotDiffResult moveDiff = SnapshotDiff.Compute(moveBaseline, moveState);
            bool moved = false;
            foreach (SnapshotDiffMoved move in moveDiff.Moved)
            {
                if (move.ElementId == "e4" && move.FromParentId == "e2" && move.ToParentId == "e3") moved = true;
            }
            Check(moved, "runtime match reports moved element");
        }

        private static void HeldInputTracking()
        {
            HeldInputStore.AddKey("owner-a", KeyChord.VkShift, false, "shift");
            HeldInputStore.AddButton("owner-a", "left");
            List<string> list = HeldInputStore.List("owner-a");
            Check(list.Count == 2 && list[0] == "shift" && list[1] == "left button", "held list order and labels");
            ExpectFailure("INPUT_BUSY", delegate { HeldInputStore.RequireKeyAvailable("owner-a", KeyChord.VkShift); });
            ExpectFailure("INPUT_BUSY", delegate { HeldInputStore.RequireButtonAvailable("owner-a", "left"); });
            HeldInputStore.RequireKeyAvailable("owner-a", KeyChord.VkControl);
            HeldInputStore.RequireButtonAvailable("owner-b", "left");
            HeldInputStore.RemoveKey("owner-a", KeyChord.VkShift);
            Check(HeldInputStore.List("owner-a").Count == 1, "remove key");
            List<HeldInputRecord> taken = HeldInputStore.Take("owner-a");
            Check(taken.Count == 1 && taken[0].Kind == "button" && taken[0].Name == "left", "take clears owner");
            Check(HeldInputStore.Count("owner-a") == 0, "owner cleared");
        }

        private static void PatternActionTable()
        {
            var names = new HashSet<string>(StringComparer.Ordinal);
            foreach (PatternActionSpec spec in PatternActions.Specs)
            {
                Check(!string.IsNullOrEmpty(spec.Name) && spec.Pattern != null && spec.Bind != null, "action spec complete");
                Check(names.Add(spec.Name), "action name unique: " + spec.Name);
            }
            Check(PatternActions.Find("ExpandCollapse.Expand") != null, "find expand");
            Check(PatternActions.Find("Missing.Action") == null, "unknown action null");
            PatternActionSpec value = PatternActions.Find("Value.SetValue");
            ExpectFailure("INVALID_ARGUMENT", delegate { value.Bind(null); });
            ExpectFailure("INVALID_ARGUMENT", delegate { value.Bind(new Dictionary<string, object>()); });
            Check(value.Bind(new Dictionary<string, object> { { "value", "hello" } }) != null, "value bind");
            PatternActionSpec scroll = PatternActions.Find("Scroll.SetScrollPercent");
            ExpectFailure("INVALID_ARGUMENT", delegate
            {
                scroll.Bind(new Dictionary<string, object> { { "horizontalPercent", 150L }, { "verticalPercent", -1L } });
            });
            Check(scroll.Bind(new Dictionary<string, object> { { "horizontalPercent", -1L }, { "verticalPercent", 50L } }) != null, "scroll bind");
            Check(PatternActions.Find("Invoke.Invoke").Bind(null) != null, "no-arg bind");
            ExpectFailure("INVALID_ARGUMENT", delegate
            {
                PatternActions.Find("Invoke.Invoke").Bind(new Dictionary<string, object> { { "x", 1L } });
            });
        }

        private static void RelativeCoordinates()
        {
            Check(InputService.RelativeToLocal(0, 300) == 0, "relative min");
            Check(InputService.RelativeToLocal(999, 300) == 299, "relative max");
            Check(InputService.RelativeToLocal(500, 301) == 150, "relative middle");
            Check(InputService.RelativeToLocal(999, 1) == 0, "relative degenerate");
        }

        private static void CapabilitiesAdvertiseInputExtras()
        {
            Dictionary<string, object> capabilities = HelperServer.BuildCapabilities();
            var inputExtras = capabilities["inputExtras"] as Dictionary<string, object>;
            Check(inputExtras != null, "capabilities expose inputExtras");
            foreach (string key in new string[] { "mouseMove", "toggleMouse", "keyEvent", "holdMs", "relative", "show" })
                Check(inputExtras.ContainsKey(key) && (bool)inputExtras[key], "inputExtras." + key);
            var uiaExtras = capabilities["uiaExtras"] as Dictionary<string, object>;
            Check(uiaExtras != null && (bool)uiaExtras["diff"] && (bool)uiaExtras["actions"], "capabilities expose uiaExtras");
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