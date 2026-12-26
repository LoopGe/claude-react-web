using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.WindowsRuntime;
using System.Threading;
using Windows.Graphics;
using Windows.Graphics.Capture;
using Windows.Graphics.DirectX;
using Windows.Graphics.DirectX.Direct3D11;
using Windows.Graphics.Imaging;
using Windows.Storage.Streams;

namespace Crw.Cua
{
    // Validated streamStart parameters. Ranges and defaults are part of the
    // helper protocol: fps 1-8 (4), maxSide 160-960 (480), quality 40-80 (60),
    // maxFrameBytes 8 KiB-128 KiB (128 KiB).
    internal sealed class StreamConfig
    {
        public const int MinFps = 1;
        public const int MaxFps = 8;
        public const int DefaultFps = 4;
        public const int MinMaxSide = 160;
        public const int MaxMaxSide = 960;
        public const int DefaultMaxSide = 480;
        public const int MinQuality = 40;
        public const int MaxQuality = 80;
        public const int DefaultQuality = 60;
        public const int MinMaxFrameBytes = 8192;
        public const int MaxMaxFrameBytes = 131072;
        public const int DefaultMaxFrameBytes = 131072;
        public const int MaxActiveStreams = 2;

        public string Target;
        public string MonitorId;
        public int Fps;
        public int MaxSide;
        public int Quality;
        public int MaxFrameBytes;

        public bool IsDesktop { get { return Target == "desktop"; } }
        public bool IsMonitor { get { return Target == "monitor"; } }

        public static StreamConfig Parse(Dictionary<string, object> parameters)
        {
            if (parameters == null) parameters = new Dictionary<string, object>(StringComparer.Ordinal);
            string target = Arg.OptString(parameters, "target", null);
            if (target == null) throw new NativeFailure("INVALID_ARGUMENT", "target is required");
            if (target != "desktop" && target != "monitor")
                throw new NativeFailure("INVALID_ARGUMENT", "target must be \"desktop\" or \"monitor\"");
            string monitorId = Arg.OptString(parameters, "monitorId", null);
            if (target == "monitor")
            {
                if (string.IsNullOrEmpty(monitorId))
                    throw new NativeFailure("INVALID_ARGUMENT", "monitorId is required when target is \"monitor\"");
            }
            else
            {
                monitorId = null;
            }
            int fps = RangeInt(parameters, "fps", DefaultFps, MinFps, MaxFps);
            int maxSide = RangeInt(parameters, "maxSide", DefaultMaxSide, MinMaxSide, MaxMaxSide);
            int quality = RangeInt(parameters, "quality", DefaultQuality, MinQuality, MaxQuality);
            int maxFrameBytes = RangeInt(parameters, "maxFrameBytes", DefaultMaxFrameBytes, MinMaxFrameBytes, MaxMaxFrameBytes);
            return new StreamConfig
            {
                Target = target,
                MonitorId = monitorId,
                Fps = fps,
                MaxSide = maxSide,
                Quality = quality,
                MaxFrameBytes = maxFrameBytes
            };
        }

        private static int RangeInt(Dictionary<string, object> parameters, string key, int fallback, int min, int max)
        {
            int value = Arg.OptInt(parameters, key, fallback);
            if (value < min || value > max)
                throw new NativeFailure("INVALID_ARGUMENT",
                    key + " must be between " + min.ToString(CultureInfo.InvariantCulture) +
                    " and " + max.ToString(CultureInfo.InvariantCulture));
            return value;
        }
    }

    // One captured monitor: physical rect, DPI and its offset inside the
    // composed stream canvas (relative to the canvas origin).
    internal sealed class StreamSource
    {
        public string MonitorId;
        public NativeMethods.RECT Bounds;
        public uint Dpi;
        public double Scale;
        public int OffsetX;
        public int OffsetY;
        public IntPtr Handle;

        public int Width { get { return Bounds.Right - Bounds.Left; } }
        public int Height { get { return Bounds.Bottom - Bounds.Top; } }

        public Dictionary<string, object> ToJson()
        {
            return Json.Map(
                "monitorId", MonitorId,
                "bounds", Json.Map("x", Bounds.Left, "y", Bounds.Top, "width", Width, "height", Height),
                "dpi", Dpi,
                "scale", Scale);
        }

        public bool SameGeometry(MonitorInfo monitor)
        {
            return monitor != null &&
                   string.Equals(monitor.Id, MonitorId, StringComparison.OrdinalIgnoreCase) &&
                   monitor.Bounds.Left == Bounds.Left && monitor.Bounds.Top == Bounds.Top &&
                   monitor.Bounds.Right == Bounds.Right && monitor.Bounds.Bottom == Bounds.Bottom &&
                   monitor.Dpi == Dpi;
        }
    }

    internal sealed class StreamCanvas
    {
        public int Left;
        public int Top;
        public int Width;
        public int Height;
        public List<StreamSource> Sources = new List<StreamSource>();
    }

    // Pure stream geometry: source selection, virtual-desktop composition
    // layout, maxSide scaling and monitor-change detection.
    internal static class StreamLayout
    {
        public static StreamCanvas Compose(StreamConfig config, List<MonitorInfo> monitors, out string monitorId)
        {
            monitorId = null;
            if (monitors == null) monitors = new List<MonitorInfo>();
            var sources = new List<StreamSource>();
            if (config.IsMonitor)
            {
                MonitorInfo match = null;
                foreach (MonitorInfo monitor in monitors)
                {
                    if (string.Equals(monitor.Id, config.MonitorId, StringComparison.OrdinalIgnoreCase))
                    {
                        match = monitor;
                        break;
                    }
                }
                if (match == null)
                    throw new NativeFailure("INVALID_ARGUMENT", "unknown monitor: " + config.MonitorId);
                monitorId = match.Id;
                sources.Add(FromMonitor(match));
                return new StreamCanvas
                {
                    Left = match.Bounds.Left,
                    Top = match.Bounds.Top,
                    Width = match.Width,
                    Height = match.Height,
                    Sources = sources
                };
            }

            int left = int.MaxValue;
            int top = int.MaxValue;
            int right = int.MinValue;
            int bottom = int.MinValue;
            foreach (MonitorInfo monitor in monitors)
            {
                if (monitor.Width <= 0 || monitor.Height <= 0) continue;
                if (monitor.Bounds.Left < left) left = monitor.Bounds.Left;
                if (monitor.Bounds.Top < top) top = monitor.Bounds.Top;
                if (monitor.Bounds.Right > right) right = monitor.Bounds.Right;
                if (monitor.Bounds.Bottom > bottom) bottom = monitor.Bounds.Bottom;
                sources.Add(FromMonitor(monitor));
            }
            if (sources.Count == 0)
                throw new NativeFailure("INVALID_ARGUMENT", "no monitors are available to capture");
            foreach (StreamSource source in sources)
            {
                source.OffsetX = source.Bounds.Left - left;
                source.OffsetY = source.Bounds.Top - top;
            }
            return new StreamCanvas
            {
                Left = left,
                Top = top,
                Width = right - left,
                Height = bottom - top,
                Sources = sources
            };
        }

        private static StreamSource FromMonitor(MonitorInfo monitor)
        {
            return new StreamSource
            {
                MonitorId = monitor.Id,
                Bounds = monitor.Bounds,
                Dpi = monitor.Dpi,
                Scale = monitor.Scale,
                Handle = monitor.Handle
            };
        }

        // Scales the composed canvas so its longest side is at most maxSide.
        // Small canvases are never upscaled.
        public static void OutputSize(int canvasWidth, int canvasHeight, int maxSide, out int width, out int height)
        {
            int sourceWidth = Math.Max(1, canvasWidth);
            int sourceHeight = Math.Max(1, canvasHeight);
            int longest = Math.Max(sourceWidth, sourceHeight);
            double scale = longest > maxSide ? (double)maxSide / longest : 1.0;
            width = Math.Max(1, (int)Math.Round(sourceWidth * scale));
            height = Math.Max(1, (int)Math.Round(sourceHeight * scale));
        }

        // True while every captured source still exists with the same id,
        // physical bounds and DPI. A desktop stream also requires the monitor
        // count to be unchanged (a newly added monitor changes the canvas);
        // a single-monitor stream keeps running as long as its own monitor is
        // unchanged, even if an unrelated monitor appears or disappears.
        public static bool MonitorsMatch(bool desktop, List<StreamSource> sources, List<MonitorInfo> current)
        {
            if (sources == null || sources.Count == 0) return false;
            if (current == null || current.Count == 0) return false;
            if (desktop && current.Count != sources.Count) return false;
            foreach (StreamSource source in sources)
            {
                MonitorInfo match = null;
                foreach (MonitorInfo monitor in current)
                {
                    if (string.Equals(monitor.Id, source.MonitorId, StringComparison.OrdinalIgnoreCase))
                    {
                        match = monitor;
                        break;
                    }
                }
                if (!source.SameGeometry(match)) return false;
            }
            return true;
        }
    }

    internal enum StreamState
    {
        Starting,
        Active,
        Stopped,
        Error
    }

    internal sealed class StreamFrameData
    {
        public long Seq;
        public byte[] Bytes;
        public int Width;
        public int Height;
        public long CapturedAt;
    }

    // Latest-frame slot shared between the capture thread (writer) and the
    // serial worker (reader). Only the newest frame is kept: a slow consumer
    // drops older frames instead of queueing them. State and seq are guarded
    // by one lock; base64 conversion happens after the lock is released.
    internal sealed class StreamSlot
    {
        private readonly object _lock = new object();
        private StreamState _state = StreamState.Starting;
        private string _reason;
        private string _errorCode;
        private string _errorMessage;
        private StreamFrameData _latest;

        public StreamState State
        {
            get { lock (_lock) return _state; }
        }

        public bool Active
        {
            get
            {
                lock (_lock) return _state == StreamState.Starting || _state == StreamState.Active;
            }
        }

        public long LatestSeq
        {
            get { lock (_lock) return _latest != null ? _latest.Seq : 0; }
        }

        public static string StateName(StreamState state)
        {
            switch (state)
            {
                case StreamState.Starting: return "starting";
                case StreamState.Active: return "active";
                case StreamState.Stopped: return "stopped";
                default: return "error";
            }
        }

        // Returns the new seq, or 0 when the slot no longer accepts frames.
        public long Publish(byte[] bytes, int width, int height, long capturedAt)
        {
            lock (_lock)
            {
                if (_state != StreamState.Starting && _state != StreamState.Active) return 0;
                long seq = (_latest != null ? _latest.Seq : 0) + 1;
                _latest = new StreamFrameData
                {
                    Seq = seq,
                    Bytes = bytes,
                    Width = width,
                    Height = height,
                    CapturedAt = capturedAt
                };
                if (_state == StreamState.Starting) _state = StreamState.Active;
                return seq;
            }
        }

        // First terminal state wins; later finish attempts are ignored.
        public bool Finish(StreamState state, string reason, string errorCode, string errorMessage)
        {
            lock (_lock)
            {
                if (_state == StreamState.Stopped || _state == StreamState.Error) return false;
                _state = state == StreamState.Error ? StreamState.Error : StreamState.Stopped;
                _reason = reason;
                _errorCode = errorCode;
                _errorMessage = errorMessage;
                return true;
            }
        }

        public Dictionary<string, object> FrameJson(string streamId, long sinceSeq)
        {
            StreamFrameData latest;
            StreamState state;
            string reason;
            string errorCode;
            string errorMessage;
            lock (_lock)
            {
                latest = _latest;
                state = _state;
                reason = _reason;
                errorCode = _errorCode;
                errorMessage = _errorMessage;
            }
            bool active = state == StreamState.Starting || state == StreamState.Active;
            var result = Json.Map(
                "streamId", streamId,
                "active", active,
                "state", StateName(state),
                "seq", latest != null ? latest.Seq : 0);
            if (!string.IsNullOrEmpty(reason)) result["reason"] = reason;
            if (state == StreamState.Error)
            {
                result["error"] = Json.Map(
                    "code", !string.IsNullOrEmpty(errorCode) ? errorCode : "capture_failed",
                    "message", !string.IsNullOrEmpty(errorMessage) ? errorMessage : "The stream failed");
            }
            if (latest != null)
            {
                result["width"] = latest.Width;
                result["height"] = latest.Height;
                result["mimeType"] = "image/jpeg";
                result["capturedAt"] = latest.CapturedAt;
                // Never resend the latest frame: data is only attached while
                // the stream is live and the client has not seen this seq yet.
                if (active && latest.Seq > sinceSeq)
                    result["data"] = Convert.ToBase64String(latest.Bytes);
            }
            return result;
        }
    }

    internal struct JpegStep
    {
        public int Width;
        public int Height;
        public int Quality;
    }

    // Pure decision ladder for the JPEG frame budget: first lower the encoder
    // quality at the nominal output size, then shrink both dimensions in
    // bounded 15% steps. The encoder stops at the first attempt whose byte
    // length fits maxFrameBytes; if none fits the stream reports capture_failed.
    internal static class StreamEncodeBudget
    {
        public const int BudgetMinQuality = 30;
        public const int QualityStep = 10;
        public const double ScaleStep = 0.85;
        public const int ScaleSteps = 8;

        public static List<JpegStep> Steps(int width, int height, int quality)
        {
            int w = Math.Max(1, width);
            int h = Math.Max(1, height);
            int q = Math.Max(BudgetMinQuality, Math.Min(StreamConfig.MaxQuality, quality));
            var steps = new List<JpegStep>();
            for (int attempt = 0; attempt < 16; attempt++)
            {
                steps.Add(new JpegStep { Width = w, Height = h, Quality = q });
                if (q <= BudgetMinQuality) break;
                q = Math.Max(BudgetMinQuality, q - QualityStep);
            }
            for (int attempt = 0; attempt < ScaleSteps; attempt++)
            {
                int nextWidth = Math.Max(1, (int)Math.Floor(w * ScaleStep));
                int nextHeight = Math.Max(1, (int)Math.Floor(h * ScaleStep));
                if (nextWidth == w && nextHeight == h) break;
                w = nextWidth;
                h = nextHeight;
                steps.Add(new JpegStep { Width = w, Height = h, Quality = BudgetMinQuality });
            }
            return steps;
        }
    }

    internal static class StreamJpeg
    {
        public static bool TryEncode(
            Bitmap canvas,
            int nominalWidth,
            int nominalHeight,
            int quality,
            int maxFrameBytes,
            out byte[] bytes,
            out int width,
            out int height,
            out int attempts)
        {
            bytes = null;
            width = 0;
            height = 0;
            attempts = 0;
            List<JpegStep> steps = StreamEncodeBudget.Steps(nominalWidth, nominalHeight, quality);
            foreach (JpegStep step in steps)
            {
                attempts++;
                byte[] encoded = ImageBudget.ResizeAndEncodeJpeg(canvas, step.Width, step.Height, step.Quality);
                if (encoded.Length <= maxFrameBytes)
                {
                    bytes = encoded;
                    width = step.Width;
                    height = step.Height;
                    return true;
                }
            }
            return false;
        }
    }

    // Raised on the capture thread for expected stop conditions that carry a
    // protocol reason (desktop_locked, monitor_changed, stopped).
    internal sealed class StreamStopException : Exception
    {
        public readonly string Reason;

        public StreamStopException(string reason) : base(reason)
        {
            Reason = reason;
        }
    }

    // One capture stream: immutable configuration plus a background capture
    // thread that owns the D3D device, per-monitor WGC items/frame pools and
    // the composition canvas. The serial worker only touches the slot, the
    // stop signal and the thread handle.
    internal sealed class StreamRecord
    {
        private const long MonitorCheckMs = 500;
        private const long InteractiveCheckMs = 500;
        private const long FirstFrameTimeoutMs = 5_000;

        public readonly string Id;
        public readonly StreamConfig Config;
        public readonly string MonitorId;
        public readonly StreamCanvas Canvas;
        public readonly int NominalWidth;
        public readonly int NominalHeight;

        private readonly StreamSlot _slot = new StreamSlot();
        private readonly ManualResetEventSlim _stopSignal = new ManualResetEventSlim(false);
        private volatile bool _itemClosed;
        private Thread _thread;

        public StreamRecord(string id, StreamConfig config, string monitorId, StreamCanvas canvas)
        {
            Id = id;
            Config = config;
            MonitorId = monitorId;
            Canvas = canvas;
            int width;
            int height;
            StreamLayout.OutputSize(canvas.Width, canvas.Height, config.MaxSide, out width, out height);
            NominalWidth = width;
            NominalHeight = height;
        }

        public bool Active { get { return _slot.Active; } }

        public void StartThread()
        {
            var thread = new Thread(ThreadMain);
            thread.IsBackground = true;
            thread.Name = "cua-stream-" + Id;
            thread.SetApartmentState(ApartmentState.MTA);
            _thread = thread;
            thread.Start();
        }

        public void RequestStop()
        {
            _stopSignal.Set();
        }

        public void Join(int timeoutMs)
        {
            Thread thread = _thread;
            if (thread == null || thread == Thread.CurrentThread) return;
            try { thread.Join(timeoutMs); }
            catch (ThreadStateException) { }
        }

        // True when the stream was still starting/active when stopped.
        public bool Stop(int joinTimeoutMs)
        {
            bool wasActive = _slot.Active;
            RequestStop();
            Join(joinTimeoutMs);
            _slot.Finish(StreamState.Stopped, "stopped", null, null);
            return wasActive;
        }

        public void FinishStopped()
        {
            _slot.Finish(StreamState.Stopped, "stopped", null, null);
        }

        public Dictionary<string, object> FrameJson(long sinceSeq)
        {
            return _slot.FrameJson(Id, sinceSeq);
        }

        private void ThreadMain()
        {
            bool comInitialized = false;
            IDirect3DDevice device = null;
            var captures = new List<MonitorCapture>();
            try
            {
                comInitialized = CaptureService.InitializeCaptureCom();
                device = CaptureService.CreateStreamDevice();
                foreach (StreamSource source in Canvas.Sources)
                {
                    if (_stopSignal.IsSet) break;
                    captures.Add(CreateMonitorCapture(device, source));
                }
                if (captures.Count == Canvas.Sources.Count)
                    RunCaptureLoop(captures);
                _slot.Finish(StreamState.Stopped, "stopped", null, null);
            }
            catch (StreamStopException stop)
            {
                _slot.Finish(StreamState.Stopped, stop.Reason, null, null);
            }
            catch (NativeFailure failure)
            {
                if (failure.Code == "monitor_changed")
                    _slot.Finish(StreamState.Stopped, "monitor_changed", null, null);
                else
                    _slot.Finish(StreamState.Error, "capture_failed", "capture_failed", failure.Message);
            }
            catch (Exception error)
            {
                if (_itemClosed)
                    _slot.Finish(StreamState.Stopped, "monitor_changed", null, null);
                else
                    _slot.Finish(StreamState.Error, "capture_failed", "capture_failed",
                        error.GetType().Name + ": " + error.Message);
            }
            finally
            {
                foreach (MonitorCapture capture in captures)
                {
                    try { capture.Dispose(); }
                    catch (Exception) { }
                }
                if (device != null)
                {
                    try { device.Dispose(); }
                    catch (Exception) { }
                }
                if (comInitialized)
                {
                    try { CaptureService.UninitializeCaptureCom(); }
                    catch (Exception) { }
                }
            }
        }

        private MonitorCapture CreateMonitorCapture(IDirect3DDevice device, StreamSource source)
        {
            IntPtr hMonitor = source.Handle;
            if (hMonitor == IntPtr.Zero)
            {
                NativeMethods.RECT rect = source.Bounds;
                hMonitor = NativeMethods.MonitorFromRect(ref rect, NativeMethods.MONITOR_DEFAULTTONEAREST);
            }
            if (hMonitor == IntPtr.Zero)
                throw new NativeFailure("capture_failed", "The monitor could not be resolved for capture: " + source.MonitorId);

            GraphicsCaptureItem item = null;
            Direct3D11CaptureFramePool pool = null;
            GraphicsCaptureSession session = null;
            try
            {
                item = CaptureService.CreateItemForMonitor(hMonitor);
                SizeInt32 itemSize = item.Size;
                if (itemSize.Width != source.Width || itemSize.Height != source.Height)
                    throw new StreamStopException("monitor_changed");
                item.Closed += delegate { _itemClosed = true; };
                pool = Direct3D11CaptureFramePool.CreateFreeThreaded(
                    device, DirectXPixelFormat.B8G8R8A8UIntNormalized, 2, itemSize);
                session = pool.CreateCaptureSession(item);
                session.IsCursorCaptureEnabled = false;
                session.StartCapture();
                int length = source.Width * source.Height * 4;
                if (length <= 0)
                    throw new NativeFailure("capture_failed", "The monitor has no usable capture size: " + source.MonitorId);
                var pixels = new byte[length];
                IBuffer pixelBuffer = pixels.AsBuffer();
                return new MonitorCapture(source, item, pool, session, pixels, pixelBuffer);
            }
            catch (Exception)
            {
                try { if (session != null) session.Dispose(); }
                catch (Exception) { }
                try { if (pool != null) pool.Dispose(); }
                catch (Exception) { }
                CloseItem(item);
                throw;
            }
        }

        private void RunCaptureLoop(List<MonitorCapture> captures)
        {
            long tickIntervalMs = Math.Max(1L, 1000L / Config.Fps);
            bool producedAny = false;
            var interactiveTimer = Stopwatch.StartNew();
            var monitorTimer = Stopwatch.StartNew();
            var sinceStart = Stopwatch.StartNew();
            using (var canvas = new Bitmap(Canvas.Width, Canvas.Height, PixelFormat.Format32bppArgb))
            {
                using (Graphics graphics = Graphics.FromImage(canvas))
                {
                    graphics.Clear(Color.Black);
                }
                while (!_stopSignal.IsSet)
                {
                    long tickStart = Stopwatch.GetTimestamp();
                    if (interactiveTimer.ElapsedMilliseconds >= InteractiveCheckMs)
                    {
                        interactiveTimer.Restart();
                        if (!DesktopSession.IsInteractive()) throw new StreamStopException("desktop_locked");
                    }
                    if (_itemClosed) throw new StreamStopException("monitor_changed");
                    if (monitorTimer.ElapsedMilliseconds >= MonitorCheckMs)
                    {
                        monitorTimer.Restart();
                        if (!StreamLayout.MonitorsMatch(Config.IsDesktop, Canvas.Sources, DisplayService.EnumerateMonitors()))
                            throw new StreamStopException("monitor_changed");
                    }

                    bool updated = false;
                    foreach (MonitorCapture capture in captures)
                    {
                        if (DrainFrames(capture)) updated = true;
                    }

                    if (updated)
                    {
                        producedAny = true;
                        Compose(canvas, captures);
                        byte[] jpeg;
                        int frameWidth;
                        int frameHeight;
                        int attempts;
                        if (!StreamJpeg.TryEncode(canvas, NominalWidth, NominalHeight, Config.Quality,
                                Config.MaxFrameBytes, out jpeg, out frameWidth, out frameHeight, out attempts))
                        {
                            _slot.Finish(StreamState.Error, "capture_failed", "capture_failed",
                                "The captured frame could not be encoded within the " +
                                Config.MaxFrameBytes.ToString(CultureInfo.InvariantCulture) + "-byte frame budget");
                            return;
                        }
                        long capturedAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                        _slot.Publish(jpeg, frameWidth, frameHeight, capturedAt);
                    }
                    else if (!producedAny && sinceStart.ElapsedMilliseconds >= FirstFrameTimeoutMs)
                    {
                        _slot.Finish(StreamState.Error, "capture_failed", "capture_failed",
                            "No capture frames arrived from Windows Graphics Capture");
                        return;
                    }

                    long elapsedMs = (Stopwatch.GetTimestamp() - tickStart) * 1000L / Stopwatch.Frequency;
                    int wait = (int)Math.Max(1L, tickIntervalMs - elapsedMs);
                    _stopSignal.Wait(wait);
                }
            }
        }

        private bool DrainFrames(MonitorCapture capture)
        {
            Direct3D11CaptureFrame latest = null;
            try
            {
                // Keep only the newest queued frame for this monitor.
                while (true)
                {
                    Direct3D11CaptureFrame frame = capture.TryGetNextFrame();
                    if (frame == null) break;
                    if (latest != null) latest.Dispose();
                    latest = frame;
                }
                if (latest == null) return false;
                SizeInt32 content = latest.ContentSize;
                if (content.Width != capture.Source.Width || content.Height != capture.Source.Height)
                    throw new StreamStopException("monitor_changed");
                using (SoftwareBitmap bitmap = SoftwareBitmap.CreateCopyFromSurfaceAsync(latest.Surface).GetAwaiter().GetResult())
                {
                    if (bitmap.BitmapPixelFormat != BitmapPixelFormat.Bgra8)
                        throw new NativeFailure("capture_failed",
                            "Windows Graphics Capture returned an unexpected pixel format: " + bitmap.BitmapPixelFormat);
                    bitmap.CopyToBuffer(capture.PixelBuffer);
                }
                capture.Updated = true;
                return true;
            }
            finally
            {
                if (latest != null) latest.Dispose();
            }
        }

        // Copies every updated monitor frame into the persistent canvas at its
        // physical offset; monitors that did not produce a frame keep their
        // previous pixels. Alpha is forced opaque before the JPEG encode.
        private void Compose(Bitmap canvas, List<MonitorCapture> captures)
        {
            BitmapData data = canvas.LockBits(new Rectangle(0, 0, canvas.Width, canvas.Height),
                ImageLockMode.WriteOnly, PixelFormat.Format32bppArgb);
            try
            {
                foreach (MonitorCapture capture in captures)
                {
                    if (!capture.Updated) continue;
                    capture.Updated = false;
                    int width = capture.Source.Width;
                    int height = capture.Source.Height;
                    byte[] pixels = capture.Pixels;
                    for (int i = 3; i < pixels.Length; i += 4) pixels[i] = 255;
                    int rowBytes = width * 4;
                    for (int y = 0; y < height; y++)
                    {
                        IntPtr destination = IntPtr.Add(data.Scan0,
                            (capture.Source.OffsetY + y) * data.Stride + capture.Source.OffsetX * 4);
                        Marshal.Copy(pixels, y * rowBytes, destination, rowBytes);
                    }
                }
            }
            finally
            {
                canvas.UnlockBits(data);
            }
        }

        private sealed class MonitorCapture : IDisposable
        {
            public readonly StreamSource Source;
            public readonly byte[] Pixels;
            public readonly IBuffer PixelBuffer;
            public bool Updated;
            private readonly GraphicsCaptureItem _item;
            private readonly Direct3D11CaptureFramePool _pool;
            private readonly GraphicsCaptureSession _session;

            public MonitorCapture(
                StreamSource source,
                GraphicsCaptureItem item,
                Direct3D11CaptureFramePool pool,
                GraphicsCaptureSession session,
                byte[] pixels,
                IBuffer pixelBuffer)
            {
                Source = source;
                _item = item;
                _pool = pool;
                _session = session;
                Pixels = pixels;
                PixelBuffer = pixelBuffer;
            }

            public Direct3D11CaptureFrame TryGetNextFrame()
            {
                return _pool.TryGetNextFrame();
            }

            public void Dispose()
            {
                try { _session.Dispose(); }
                catch (Exception) { }
                try { _pool.Dispose(); }
                catch (Exception) { }
                CloseItem(_item);
            }
        }

        // GraphicsCaptureItem has no public Dispose in the .NET Framework WinRT
        // projection; release our RCW once the pool/session are disposed so the
        // capture item and its Closed handler do not stay rooted.
        private static void CloseItem(GraphicsCaptureItem item)
        {
            if (item == null) return;
            try { Marshal.ReleaseComObject(item); }
            catch (Exception) { }
        }
    }

    // Stream registry and protocol handlers for streamStart / streamFrame /
    // streamStop. Requests stay fast on the serial worker: capture and JPEG
    // encoding run on each stream's own background thread.
    internal sealed class StreamService
    {
        private const int MaxRetainedStopped = 16;
        private const int StopJoinTimeoutMs = 1_500;
        private const int ShutdownJoinTimeoutMs = 750;

        public const int MaxActiveStreams = StreamConfig.MaxActiveStreams;

        private readonly object _lock = new object();
        private readonly Dictionary<string, StreamRecord> _streams = new Dictionary<string, StreamRecord>(StringComparer.Ordinal);
        private readonly List<string> _order = new List<string>();
        private long _nextId;

        public static Dictionary<string, object> CapabilitiesJson()
        {
            bool supported = false;
            try
            {
                supported = CaptureService.WgcSupported() && DisplayService.EnumerateMonitors().Count > 0;
            }
            catch (Exception)
            {
                supported = false;
            }
            return Json.Map(
                "supported", supported,
                "maxFps", StreamConfig.MaxFps,
                "maxSide", StreamConfig.MaxMaxSide,
                "maxFrameBytes", StreamConfig.MaxMaxFrameBytes,
                "formats", Json.List("image/jpeg"),
                "targets", Json.List("monitor", "desktop"));
        }

        internal static string FormatStreamId(long id)
        {
            return "st" + id.ToString(CultureInfo.InvariantCulture);
        }

        internal static bool CanStartStream(int activeCount)
        {
            return activeCount < StreamConfig.MaxActiveStreams;
        }

        public Dictionary<string, object> Start(Dictionary<string, object> parameters, RequestContext context)
        {
            context.Check();
            StreamConfig config = StreamConfig.Parse(parameters);
            List<MonitorInfo> monitors = DisplayService.EnumerateMonitors();
            string monitorId;
            StreamCanvas canvas = StreamLayout.Compose(config, monitors, out monitorId);
            if (!CaptureService.WgcSupported())
                throw new NativeFailure("STREAM_UNSUPPORTED", "Windows Graphics Capture is not supported on this system");
            DesktopSession.RequireInteractive();

            StreamRecord record;
            lock (_lock)
            {
                PruneLocked();
                if (!CanStartStream(CountActiveLocked()))
                    throw new NativeFailure("STREAM_LIMIT",
                        "At most " + StreamConfig.MaxActiveStreams.ToString(CultureInfo.InvariantCulture) +
                        " screen streams can run at once; stop an existing stream first");
                string id = FormatStreamId(++_nextId);
                record = new StreamRecord(id, config, monitorId, canvas);
                _streams[id] = record;
                _order.Add(id);
            }
            try
            {
                record.StartThread();
            }
            catch (Exception)
            {
                lock (_lock)
                {
                    _streams.Remove(record.Id);
                    _order.Remove(record.Id);
                }
                record.FinishStopped();
                throw;
            }

            var result = Json.Map(
                "streamId", record.Id,
                "target", config.Target,
                "fps", config.Fps,
                "maxSide", config.MaxSide,
                "maxFrameBytes", config.MaxFrameBytes,
                "width", record.NominalWidth,
                "height", record.NominalHeight);
            if (monitorId != null) result["monitorId"] = monitorId;
            var sources = new List<object>();
            foreach (StreamSource source in canvas.Sources) sources.Add(source.ToJson());
            result["sources"] = sources;
            return result;
        }

        public Dictionary<string, object> Frame(Dictionary<string, object> parameters)
        {
            string streamId = Arg.String(parameters, "streamId");
            long sinceSeq = Arg.OptLong(parameters, "sinceSeq", 0);
            StreamRecord record = Find(streamId);
            if (record == null)
                throw new NativeFailure("STREAM_NOT_FOUND", "Unknown stream: " + streamId);
            return record.FrameJson(sinceSeq);
        }

        public Dictionary<string, object> Stop(Dictionary<string, object> parameters)
        {
            string streamId = Arg.String(parameters, "streamId");
            StreamRecord record = Find(streamId);
            if (record == null) return Json.Map("stopped", false);
            bool wasActive = record.Stop(StopJoinTimeoutMs);
            return Json.Map("stopped", wasActive);
        }

        // Best-effort shutdown: signal every stream, then join briefly so the
        // capture threads dispose their WGC pools before the process exits.
        public void StopAll()
        {
            List<StreamRecord> records;
            lock (_lock)
            {
                records = new List<StreamRecord>(_streams.Values);
            }
            foreach (StreamRecord record in records) record.RequestStop();
            foreach (StreamRecord record in records) record.Join(ShutdownJoinTimeoutMs);
            foreach (StreamRecord record in records) record.FinishStopped();
        }

        private StreamRecord Find(string streamId)
        {
            lock (_lock)
            {
                StreamRecord record;
                _streams.TryGetValue(streamId, out record);
                return record;
            }
        }

        private int CountActiveLocked()
        {
            int active = 0;
            foreach (StreamRecord record in _streams.Values)
            {
                if (record.Active) active++;
            }
            return active;
        }

        private void PruneLocked()
        {
            if (_streams.Count <= MaxRetainedStopped) return;
            var stopped = new List<string>();
            foreach (string id in _order)
            {
                StreamRecord record;
                if (_streams.TryGetValue(id, out record) && !record.Active) stopped.Add(id);
            }
            int index = 0;
            while (_streams.Count > MaxRetainedStopped && index < stopped.Count)
            {
                string id = stopped[index++];
                _streams.Remove(id);
                _order.Remove(id);
            }
        }
    }
}
