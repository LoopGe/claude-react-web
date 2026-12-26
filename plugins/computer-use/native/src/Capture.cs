using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.WindowsRuntime;
using System.Threading;
using System.Threading.Tasks;
using Windows.Graphics;
using Windows.Graphics.Capture;
using Windows.Graphics.DirectX;
using Windows.Graphics.DirectX.Direct3D11;
using Windows.Graphics.Imaging;
using Windows.Storage.Streams;
using DrawingEncoder = System.Drawing.Imaging.Encoder;
using WinBitmapEncoder = Windows.Graphics.Imaging.BitmapEncoder;

namespace Crw.Cua
{
    internal sealed class CaptureRecord
    {
        public string Id;
        public string WindowId;
        public NativeMethods.RECT Bounds;
        public int WindowWidth;
        public int WindowHeight;
        public int PixelWidth;
        public int PixelHeight;
        public double Scale;
        public uint Dpi;
        public MonitorInfo Monitor;
        public long CapturedAt;

        public WindowGeometry ToGeometry()
        {
            return new WindowGeometry
            {
                Bounds = Bounds,
                Width = WindowWidth,
                Height = WindowHeight,
                Dpi = Dpi,
                Monitor = Monitor
            };
        }
    }

    internal sealed class CaptureStore
    {
        private const int MaxCaptures = 32;
        private readonly Dictionary<string, CaptureRecord> _records = new Dictionary<string, CaptureRecord>(StringComparer.Ordinal);
        private readonly List<string> _order = new List<string>();
        private long _nextId;

        public CaptureRecord Create(string windowId)
        {
            string id = "c" + (++_nextId).ToString(CultureInfo.InvariantCulture);
            return new CaptureRecord { Id = id, WindowId = windowId };
        }

        public void Add(CaptureRecord record)
        {
            _records[record.Id] = record;
            _order.Add(record.Id);
            while (_order.Count > MaxCaptures)
            {
                string oldest = _order[0];
                _order.RemoveAt(0);
                _records.Remove(oldest);
            }
        }

        public CaptureRecord Require(string captureId)
        {
            CaptureRecord record;
            if (!_records.TryGetValue(captureId, out record))
                throw new NativeFailure("STALE_SNAPSHOT", "The capture is unknown or expired; take a new screenshot");
            if (_order.Remove(captureId)) _order.Add(captureId);
            return record;
        }
    }

    internal sealed class EncodedImage
    {
        public byte[] Bytes;
        public string MimeType;
        public int Width;
        public int Height;
        public double Scale;
    }

    internal sealed class PreviewImage
    {
        public byte[] Bytes;
        public int Width;
        public int Height;
    }

    internal static class CaptureService
    {
        private const int WgcTimeoutMs = 3_000;

        public static string PrimaryBackendName()
        {
            try { return GraphicsCaptureSession.IsSupported() ? "wgc" : "printWindow"; }
            catch (Exception) { return "printWindow"; }
        }

        public static bool WgcSupported()
        {
            try { return GraphicsCaptureSession.IsSupported(); }
            catch (Exception) { return false; }
        }

        public static Dictionary<string, object> Screenshot(
            WindowRegistry registry,
            CaptureStore captures,
            HelperLimits limits,
            Dictionary<string, object> parameters,
            RequestContext context)
        {
            string windowId = Arg.String(parameters, "windowId");
            int maxSide = Arg.OptInt(parameters, "maxSide", limits.MaxImageSide);
            if (maxSide < 64) maxSide = 64;
            if (maxSide > limits.MaxImageSide) maxSide = limits.MaxImageSide;
            if (maxSide > Protocol.HardMaxImageSide) maxSide = Protocol.HardMaxImageSide;
            bool wantPreview = Arg.OptBool(parameters, "preview", false);

            ResolvedWindow window = registry.Resolve(windowId);
            DesktopSession.RequireInteractive();
            if (NativeMethods.IsIconic(window.Hwnd))
                throw new NativeFailure("WINDOW_MINIMIZED", "The window is minimized; restore it before taking a screenshot");

            WindowGeometry before = WindowGeometry.Capture(window.Hwnd);
            byte[] rawPng = CaptureWindowBytes(window.Hwnd, before, context);
            WindowGeometry after = WindowGeometry.Capture(window.Hwnd);
            WindowGeometry.RequireUnchanged(before, after, GeometryContext.Captured);

            long rawBudget = ((long)limits.MaxResponseBytes - 2048L) / 4L * 3L;
            if (rawBudget < 0) rawBudget = 0;
            long previewBudget = wantPreview ? Math.Min(ImageBudget.MaxPreviewBytes, rawBudget / 3L) : 0;
            if (previewBudget < 4096L) previewBudget = 0;
            long maxBytes = Math.Min(limits.MaxScreenshotBytes, rawBudget - previewBudget);
            if (maxBytes < 1024L) maxBytes = 1024L;

            EncodedImage fitted = ImageBudget.Fit(rawPng, before.Width, before.Height, maxSide, maxBytes, context);
            PreviewImage preview = previewBudget > 0
                ? ImageBudget.MakePreview(rawPng, before.Width, before.Height, previewBudget, context)
                : null;

            string windowKey = WindowIds.Format(window.Entry.Id);
            CaptureRecord record = captures.Create(windowKey);
            record.Bounds = before.Bounds;
            record.WindowWidth = before.Width;
            record.WindowHeight = before.Height;
            record.PixelWidth = fitted.Width;
            record.PixelHeight = fitted.Height;
            record.Scale = fitted.Scale;
            record.Dpi = before.Dpi;
            record.Monitor = before.Monitor;
            record.CapturedAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            captures.Add(record);

            var result = Json.Map(
                "captureId", record.Id,
                "windowId", windowKey,
                "mimeType", fitted.MimeType,
                "data", Convert.ToBase64String(fitted.Bytes),
                "pixelWidth", fitted.Width,
                "pixelHeight", fitted.Height,
                "windowWidth", before.Width,
                "windowHeight", before.Height,
                "scale", fitted.Scale,
                "bounds", Json.Map("x", before.Bounds.Left, "y", before.Bounds.Top, "width", before.Width, "height", before.Height),
                "dpi", before.Dpi,
                "monitor", before.Monitor != null ? before.Monitor.ToJson() : null,
                "capturedAt", record.CapturedAt);
            if (preview != null)
            {
                result["preview"] = Json.Map(
                    "mimeType", "image/jpeg",
                    "data", Convert.ToBase64String(preview.Bytes),
                    "width", preview.Width,
                    "height", preview.Height);
            }
            return result;
        }

        private static byte[] CaptureWindowBytes(IntPtr hwnd, WindowGeometry geometry, RequestContext context)
        {
            string wgcFailure = null;
            try
            {
                if (GraphicsCaptureSession.IsSupported())
                    return CaptureWithWgc(hwnd, geometry, context).GetAwaiter().GetResult();
            }
            catch (NativeFailure failure)
            {
                if (failure.Code == "WINDOW_MINIMIZED" || failure.Code == "WINDOW_CHANGED" || failure.Code == "DISPLAY_CHANGED") throw;
                wgcFailure = failure.Message;
            }
            catch (Exception error)
            {
                wgcFailure = error.GetType().Name + ": " + error.Message;
            }
            string screenFailure = null;
            try
            {
                if (IsForeground(hwnd)) return CaptureFromScreen(geometry, context);
            }
            catch (NativeFailure failure)
            {
                // A window outside the virtual desktop must not silently fall
                // through to a different backend: report the display change.
                if (failure.Code == "DISPLAY_CHANGED") throw;
                screenFailure = failure.Message;
            }
            catch (Exception error)
            {
                screenFailure = error.GetType().Name + ": " + error.Message;
            }
            try
            {
                return CaptureWithPrintWindow(hwnd, geometry, context);
            }
            catch (NativeFailure failure)
            {
                if (wgcFailure == null && screenFailure == null) throw;
                string detail = " (Graphics Capture: " + (wgcFailure ?? "unavailable") +
                                (screenFailure != null ? "; screen capture: " + screenFailure : "") + ")";
                throw new NativeFailure(failure.Code, failure.Message + detail);
            }
        }

        private static bool IsForeground(IntPtr hwnd)
        {
            return NativeMethods.GetForegroundWindow() == hwnd;
        }

        // Physical-pixel capture of the window rect from the virtual desktop.
        // Graphics.CopyFromScreen applies the calling thread's DPI context and
        // can silently misalign or crop under mixed DPI, so we BitBlt straight
        // from the physical screen DC instead. The helper manifest is
        // PerMonitorV2, so the screen DC and the window bounds share the
        // physical virtual-screen coordinate space (negative origins included).
        private static byte[] CaptureFromScreen(WindowGeometry geometry, RequestContext context)
        {
            context.Check();
            int width = geometry.Width;
            int height = geometry.Height;
            if (width <= 0 || height <= 0)
                throw new NativeFailure("SCREENSHOT_FAILED", "The window has no usable capture bounds");
            NativeMethods.RECT desktop = DisplayService.VirtualDesktopRect();
            if (!DisplayService.IsRectInsideDesktop(geometry.Bounds, desktop))
                throw new NativeFailure("DISPLAY_CHANGED", "The window is not fully inside the virtual desktop; move it on-screen or capture again");

            using (var bitmap = new Bitmap(width, height, PixelFormat.Format32bppArgb))
            {
                using (Graphics graphics = Graphics.FromImage(bitmap))
                {
                    IntPtr destDc = graphics.GetHdc();
                    IntPtr screenDc = IntPtr.Zero;
                    IntPtr memDc = IntPtr.Zero;
                    IntPtr hBitmap = IntPtr.Zero;
                    IntPtr oldObject = IntPtr.Zero;
                    try
                    {
                        context.Check();
                        screenDc = NativeMethods.GetDC(IntPtr.Zero);
                        if (screenDc == IntPtr.Zero)
                            throw new NativeFailure("SCREENSHOT_FAILED", "Could not open the screen device context for capture");
                        memDc = NativeMethods.CreateCompatibleDC(screenDc);
                        if (memDc == IntPtr.Zero)
                            throw new NativeFailure("SCREENSHOT_FAILED", "Could not create a capture device context");
                        hBitmap = NativeMethods.CreateCompatibleBitmap(screenDc, width, height);
                        if (hBitmap == IntPtr.Zero)
                            throw new NativeFailure("SCREENSHOT_FAILED", "Could not allocate a capture bitmap");
                        oldObject = NativeMethods.SelectObject(memDc, hBitmap);
                        if (oldObject == IntPtr.Zero)
                            throw new NativeFailure("SCREENSHOT_FAILED", "Could not select the capture bitmap");
                        bool copied = NativeMethods.BitBlt(memDc, 0, 0, width, height, screenDc,
                            geometry.Bounds.Left, geometry.Bounds.Top, NativeMethods.SRCCOPY | NativeMethods.CAPTUREBLT);
                        if (!copied)
                            copied = NativeMethods.BitBlt(memDc, 0, 0, width, height, screenDc,
                                geometry.Bounds.Left, geometry.Bounds.Top, NativeMethods.SRCCOPY);
                        if (!copied)
                            throw new NativeFailure("SCREENSHOT_FAILED", "BitBlt could not read the desktop region (error " +
                                Marshal.GetLastWin32Error().ToString(CultureInfo.InvariantCulture) + ")");
                        context.Check();
                        if (!NativeMethods.BitBlt(destDc, 0, 0, width, height, memDc, 0, 0, NativeMethods.SRCCOPY))
                            throw new NativeFailure("SCREENSHOT_FAILED", "Could not copy the captured pixels into the output image");
                    }
                    finally
                    {
                        if (oldObject != IntPtr.Zero && memDc != IntPtr.Zero) NativeMethods.SelectObject(memDc, oldObject);
                        if (hBitmap != IntPtr.Zero) NativeMethods.DeleteObject(hBitmap);
                        if (memDc != IntPtr.Zero) NativeMethods.DeleteDC(memDc);
                        if (screenDc != IntPtr.Zero) NativeMethods.ReleaseDC(IntPtr.Zero, screenDc);
                        graphics.ReleaseHdc(destDc);
                    }
                }
                context.Check();
                MakeOpaque(bitmap);
                return ImageBudget.EncodePng(bitmap);
            }
        }

        // GDI BitBlt leaves the alpha byte untouched (usually 0); force it
        // opaque so the encoded PNG does not decode as transparent.
        private static void MakeOpaque(Bitmap bitmap)
        {
            BitmapData data = bitmap.LockBits(new Rectangle(0, 0, bitmap.Width, bitmap.Height),
                ImageLockMode.ReadWrite, PixelFormat.Format32bppArgb);
            try
            {
                int stride = data.Stride;
                if (stride <= 0) return;
                var bytes = new byte[stride * bitmap.Height];
                Marshal.Copy(data.Scan0, bytes, 0, bytes.Length);
                for (int y = 0; y < bitmap.Height; y++)
                {
                    int row = y * stride;
                    for (int x = 0; x < bitmap.Width; x++)
                        bytes[row + x * 4 + 3] = 255;
                }
                Marshal.Copy(bytes, 0, data.Scan0, bytes.Length);
            }
            finally
            {
                bitmap.UnlockBits(data);
            }
        }

        internal static async Task<byte[]> CaptureWithWgc(IntPtr hwnd, WindowGeometry geometry, RequestContext context)
        {
            if (!GraphicsCaptureSession.IsSupported())
                throw new NativeFailure("SCREENSHOT_FAILED", "Windows Graphics Capture is not supported on this system");
            context.Check();
            GraphicsCaptureItem item = CreateItemForWindow(hwnd);
            using (IDirect3DDevice device = CreateCaptureDevice())
            {
                SizeInt32 size = item.Size;
                if (size.Width <= 0 || size.Height <= 0)
                    throw new NativeFailure("WINDOW_CHANGED", "The window has no usable capture size");
                if (size.Width != geometry.Width || size.Height != geometry.Height)
                    throw new NativeFailure("WINDOW_CHANGED", "The capture size does not match the window bounds; capture again");
                using (Direct3D11CaptureFramePool pool = Direct3D11CaptureFramePool.CreateFreeThreaded(
                    device, DirectXPixelFormat.B8G8R8A8UIntNormalized, 2, size))
                using (GraphicsCaptureSession session = pool.CreateCaptureSession(item))
                {
                    session.IsCursorCaptureEnabled = false;
                    context.Check();
                    session.StartCapture();
                    var timer = Stopwatch.StartNew();
                    while (timer.ElapsedMilliseconds < WgcTimeoutMs)
                    {
                        context.Check();
                        if (NativeMethods.IsIconic(hwnd))
                            throw new NativeFailure("WINDOW_MINIMIZED", "The window was minimized during capture");
                        using (Direct3D11CaptureFrame frame = pool.TryGetNextFrame())
                        {
                            if (frame != null)
                            {
                                SizeInt32 content = frame.ContentSize;
                                if (content.Width != size.Width || content.Height != size.Height)
                                    throw new NativeFailure("WINDOW_CHANGED", "The captured frame size does not match the window; capture again");
                                using (SoftwareBitmap bitmap = await SoftwareBitmap.CreateCopyFromSurfaceAsync(frame.Surface))
                                {
                                    context.Check();
                                    return await EncodeSoftwareBitmapPng(bitmap);
                                }
                            }
                        }
                        await Task.Delay(15).ConfigureAwait(false);
                    }
                    throw new NativeFailure("SCREENSHOT_TIMEOUT", "No capture frame arrived before the deadline; the window may be minimized or unavailable for capture");
                }
            }
        }

        private static async Task<byte[]> EncodeSoftwareBitmapPng(SoftwareBitmap bitmap)
        {
            using (var stream = new InMemoryRandomAccessStream())
            {
                WinBitmapEncoder encoder = await WinBitmapEncoder.CreateAsync(WinBitmapEncoder.PngEncoderId, stream);
                encoder.SetSoftwareBitmap(bitmap);
                await encoder.FlushAsync();
                ulong size = stream.Size;
                if (size == 0 || size > int.MaxValue)
                    throw new NativeFailure("SCREENSHOT_FAILED", "The captured image could not be encoded");
                var bytes = new byte[(int)size];
                using (var reader = new DataReader(stream.GetInputStreamAt(0)))
                {
                    uint loaded = await reader.LoadAsync((uint)bytes.Length);
                    if (loaded != (uint)bytes.Length)
                        throw new NativeFailure("SCREENSHOT_FAILED", "The encoded screenshot could not be read completely");
                    reader.ReadBytes(bytes);
                }
                return bytes;
            }
        }

        private static IDirect3DDevice CreateCaptureDevice()
        {
            IntPtr d3dDevice = IntPtr.Zero;
            IntPtr immediateContext = IntPtr.Zero;
            IntPtr dxgiDevice = IntPtr.Zero;
            IntPtr winrtDevice = IntPtr.Zero;
            try
            {
                uint featureLevel;
                int hr = D3D11CreateDevice(IntPtr.Zero, D3D_DRIVER_TYPE_HARDWARE, IntPtr.Zero, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                    IntPtr.Zero, 0, D3D11_SDK_VERSION, out d3dDevice, out featureLevel, out immediateContext);
                Marshal.ThrowExceptionForHR(hr);
                var dxgiIid = new Guid("54EC77FA-1377-44E6-8C32-88FD5F44C84C");
                Marshal.ThrowExceptionForHR(Marshal.QueryInterface(d3dDevice, ref dxgiIid, out dxgiDevice));
                Marshal.ThrowExceptionForHR(CreateDirect3D11DeviceFromDXGIDevice(dxgiDevice, out winrtDevice));
                return (IDirect3DDevice)Marshal.GetObjectForIUnknown(winrtDevice);
            }
            finally
            {
                if (winrtDevice != IntPtr.Zero) Marshal.Release(winrtDevice);
                if (dxgiDevice != IntPtr.Zero) Marshal.Release(dxgiDevice);
                if (immediateContext != IntPtr.Zero) Marshal.Release(immediateContext);
                if (d3dDevice != IntPtr.Zero) Marshal.Release(d3dDevice);
            }
        }

        // Initializes the COM apartment on a caller-owned capture thread. The
        // return value tells the caller whether it must pair the call with
        // UninitializeCaptureCom (S_FALSE / RPC_E_CHANGED_MODE do not).
        internal static bool InitializeCaptureCom()
        {
            const uint RO_INIT_MULTITHREADED = 1;
            const int RPC_E_CHANGED_MODE = unchecked((int)0x80010106);
            int initHr = RoInitialize(RO_INIT_MULTITHREADED);
            if (initHr < 0 && initHr != RPC_E_CHANGED_MODE)
                Marshal.ThrowExceptionForHR(initHr);
            return initHr >= 0;
        }

        internal static void UninitializeCaptureCom()
        {
            RoUninitialize();
        }

        // D3D device for a long-lived capture thread; the caller owns and
        // disposes the returned device.
        internal static IDirect3DDevice CreateStreamDevice()
        {
            return CreateCaptureDevice();
        }

        private static GraphicsCaptureItem CreateItemForWindow(IntPtr hwnd)
        {
            bool initialized = InitializeCaptureCom();
            try
            {
                return CreateItem(hwnd, false);
            }
            finally
            {
                if (initialized) UninitializeCaptureCom();
            }
        }

        // Monitor capture item for an already COM-initialized capture thread.
        internal static GraphicsCaptureItem CreateItemForMonitor(IntPtr hmonitor)
        {
            return CreateItem(hmonitor, true);
        }

        private static GraphicsCaptureItem CreateItem(IntPtr handle, bool forMonitor)
        {
            IntPtr classId = IntPtr.Zero;
            IntPtr itemPointer = IntPtr.Zero;
            IGraphicsCaptureItemInterop factory = null;
            try
            {
                classId = CreateHString("Windows.Graphics.Capture.GraphicsCaptureItem");
                var interopIid = typeof(IGraphicsCaptureItemInterop).GUID;
                Marshal.ThrowExceptionForHR(RoGetActivationFactory(classId, ref interopIid, out factory));
                var itemIid = new Guid("79C3F95B-31F7-4EC2-A464-632EF5D30760");
                int hr = forMonitor
                    ? factory.CreateForMonitor(handle, ref itemIid, out itemPointer)
                    : factory.CreateForWindow(handle, ref itemIid, out itemPointer);
                Marshal.ThrowExceptionForHR(hr);
                return (GraphicsCaptureItem)Marshal.GetObjectForIUnknown(itemPointer);
            }
            finally
            {
                if (itemPointer != IntPtr.Zero) Marshal.Release(itemPointer);
                if (factory != null) Marshal.ReleaseComObject(factory);
                if (classId != IntPtr.Zero) WindowsDeleteString(classId);
            }
        }

        private static IntPtr CreateHString(string value)
        {
            IntPtr handle;
            int hr = WindowsCreateString(value, (uint)value.Length, out handle);
            Marshal.ThrowExceptionForHR(hr);
            return handle;
        }

        internal static byte[] CaptureWithPrintWindow(IntPtr hwnd, WindowGeometry geometry, RequestContext context)
        {
            context.Check();
            using (Bitmap raw = new Bitmap(geometry.Width, geometry.Height, PixelFormat.Format32bppArgb))
            {
                using (Graphics graphics = Graphics.FromImage(raw))
                {
                    IntPtr hdc = graphics.GetHdc();
                    try
                    {
                        context.Check();
                        if (!PrintWindow(hwnd, hdc, 2 /* PW_RENDERFULLCONTENT */))
                            throw new NativeFailure("SCREENSHOT_FAILED", "PrintWindow could not capture the window");
                    }
                    finally
                    {
                        graphics.ReleaseHdc(hdc);
                    }
                }
                context.Check();
                int awareness = DisplayService.WindowDpiAwareness(hwnd);
                Bitmap normalized = NormalizeVirtualizedContent(raw, awareness, geometry.Dpi, DisplayService.SystemDpi(), context);
                if (normalized != null)
                {
                    using (normalized) return ImageBudget.EncodePng(normalized);
                }
                return ImageBudget.EncodePng(raw);
            }
        }

        // Logical content scale for PrintWindow output: a DPI-unaware target
        // renders at 96/dpi of the physical bitmap; a system-DPI-aware target
        // moved onto a monitor with a different DPI renders at system/dpi.
        internal static double VirtualizedContentScale(int awareness, uint monitorDpi, uint systemDpi)
        {
            uint monitor = monitorDpi >= DisplayService.DefaultDpi ? monitorDpi : DisplayService.DefaultDpi;
            uint system = systemDpi >= DisplayService.DefaultDpi ? systemDpi : DisplayService.DefaultDpi;
            if (awareness == DisplayService.DpiAwarenessUnaware)
                return monitor > DisplayService.DefaultDpi ? DisplayService.DefaultDpi / (double)monitor : 1.0;
            if (awareness == DisplayService.DpiAwarenessSystemAware)
                return monitor > system ? system / (double)monitor : 1.0;
            return 1.0;
        }

        // DPI-unaware targets make PrintWindow paint at their virtualized logical
        // size in the top-left corner of a physical-size bitmap. With the target's
        // DPI awareness and monitor DPI we can compute the expected logical rect
        // (physical * 96 / monitorDpi) and scale it to physical pixels. When the
        // expectation is unavailable or does not match what was painted, fall
        // back to detecting the zero-filled border.
        internal static Bitmap NormalizeVirtualizedContent(Bitmap raw, RequestContext context)
        {
            return NormalizeVirtualizedContent(raw, DisplayService.DpiAwarenessUnknown,
                DisplayService.DefaultDpi, DisplayService.DefaultDpi, context);
        }

        internal static Bitmap NormalizeVirtualizedContent(Bitmap raw, int awareness, uint monitorDpi, RequestContext context)
        {
            return NormalizeVirtualizedContent(raw, awareness, monitorDpi, DisplayService.SystemDpi(), context);
        }

        internal static Bitmap NormalizeVirtualizedContent(Bitmap raw, int awareness, uint monitorDpi, uint systemDpi, RequestContext context)
        {
            int width = raw.Width;
            int height = raw.Height;
            int minX = width;
            int minY = height;
            int maxX = -1;
            int maxY = -1;
            BitmapData data = raw.LockBits(new Rectangle(0, 0, width, height), ImageLockMode.ReadWrite, PixelFormat.Format32bppArgb);
            try
            {
                int stride = data.Stride;
                if (stride <= 0) return null;
                var bytes = new byte[stride * height];
                Marshal.Copy(data.Scan0, bytes, 0, bytes.Length);
                for (int y = 0; y < height; y++)
                {
                    context.Check();
                    int row = y * stride;
                    for (int x = 0; x < width; x++)
                    {
                        int index = row + x * 4;
                        byte b = bytes[index];
                        byte g = bytes[index + 1];
                        byte r = bytes[index + 2];
                        byte a = bytes[index + 3];
                        if (a == 0 && r == 0 && g == 0 && b == 0) continue;
                        if (x < minX) minX = x;
                        if (x > maxX) maxX = x;
                        if (y < minY) minY = y;
                        if (y > maxY) maxY = y;
                        if (a == 0) bytes[index + 3] = 255;
                    }
                }
                if (maxX >= 0) Marshal.Copy(bytes, 0, data.Scan0, bytes.Length);
            }
            finally
            {
                raw.UnlockBits(data);
            }
            if (maxX < 0) return null;
            int contentWidth = maxX - minX + 1;
            int contentHeight = maxY - minY + 1;
            if (minX == 0 && minY == 0 && contentWidth == width && contentHeight == height) return null;
            if (minX != 0 || minY != 0) return null;

            double expectedScale = VirtualizedContentScale(awareness, monitorDpi, systemDpi);
            if (expectedScale < 0.999)
            {
                int expectedWidth = Math.Max(1, (int)Math.Round(width * expectedScale));
                int expectedHeight = Math.Max(1, (int)Math.Round(height * expectedScale));
                if (MatchesExpectedContent(contentWidth, contentHeight, expectedWidth, expectedHeight))
                    return ScaleRegion(raw, width, height, 0, 0, expectedWidth, expectedHeight, context);
            }

            if (contentWidth < width * 0.15 || contentHeight < height * 0.15) return null;
            double rawRatio = (double)width / height;
            double contentRatio = (double)contentWidth / contentHeight;
            if (Math.Abs(rawRatio - contentRatio) / rawRatio > 0.2) return null;
            return ScaleRegion(raw, width, height, minX, minY, contentWidth, contentHeight, context);
        }

        private static bool MatchesExpectedContent(int observedWidth, int observedHeight, int expectedWidth, int expectedHeight)
        {
            int toleranceWidth = Math.Max(3, expectedWidth / 10);
            int toleranceHeight = Math.Max(3, expectedHeight / 10);
            return Math.Abs(observedWidth - expectedWidth) <= toleranceWidth &&
                   Math.Abs(observedHeight - expectedHeight) <= toleranceHeight;
        }

        private static Bitmap ScaleRegion(Bitmap raw, int width, int height, int sourceX, int sourceY, int sourceWidth, int sourceHeight, RequestContext context)
        {
            context.Check();
            var scaled = new Bitmap(width, height, PixelFormat.Format32bppArgb);
            using (Graphics graphics = Graphics.FromImage(scaled))
            {
                graphics.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBicubic;
                graphics.PixelOffsetMode = System.Drawing.Drawing2D.PixelOffsetMode.HighQuality;
                graphics.DrawImage(raw, new Rectangle(0, 0, width, height),
                    new Rectangle(sourceX, sourceY, sourceWidth, sourceHeight), GraphicsUnit.Pixel);
            }
            return scaled;
        }

        private const uint D3D_DRIVER_TYPE_HARDWARE = 1;
        private const uint D3D11_CREATE_DEVICE_BGRA_SUPPORT = 0x20;
        private const uint D3D11_SDK_VERSION = 7;

        [ComImport]
        [Guid("3628E81B-3CAC-4C60-B7F4-23CE0E0C3356")]
        [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IGraphicsCaptureItemInterop
        {
            [PreserveSig]
            int CreateForWindow(IntPtr window, ref Guid iid, out IntPtr result);

            [PreserveSig]
            int CreateForMonitor(IntPtr monitor, ref Guid iid, out IntPtr result);
        }

        [DllImport("combase.dll", ExactSpelling = true)]
        private static extern int RoInitialize(uint initType);

        [DllImport("combase.dll", ExactSpelling = true)]
        private static extern void RoUninitialize();

        [DllImport("combase.dll", ExactSpelling = true)]
        private static extern int RoGetActivationFactory(IntPtr activatableClassId, ref Guid iid,
            [MarshalAs(UnmanagedType.Interface)] out IGraphicsCaptureItemInterop factory);

        [DllImport("combase.dll", ExactSpelling = true, CharSet = CharSet.Unicode)]
        private static extern int WindowsCreateString(string sourceString, uint length, out IntPtr hstring);

        [DllImport("combase.dll", ExactSpelling = true)]
        private static extern int WindowsDeleteString(IntPtr hstring);

        [DllImport("d3d11.dll", ExactSpelling = true)]
        private static extern int D3D11CreateDevice(IntPtr pAdapter, uint driverType, IntPtr software, uint flags,
            IntPtr pFeatureLevels, uint featureLevels, uint sdkVersion,
            out IntPtr ppDevice, out uint pFeatureLevel, out IntPtr ppImmediateContext);

        [DllImport("d3d11.dll", ExactSpelling = true)]
        private static extern int CreateDirect3D11DeviceFromDXGIDevice(IntPtr dxgiDevice, out IntPtr graphicsDevice);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool PrintWindow(IntPtr hwnd, IntPtr hdc, uint flags);
    }

    internal static class ImageBudget
    {
        private const int PreviewMaxSide = 480;
        internal const int MaxPreviewBytes = 180 * 1024;

        public static byte[] EncodePng(Bitmap bitmap)
        {
            using (var stream = new MemoryStream())
            {
                bitmap.Save(stream, ImageFormat.Png);
                return stream.ToArray();
            }
        }

        public static EncodedImage Fit(byte[] sourcePng, int windowWidth, int windowHeight, int maxSide, long maxBytes, RequestContext context)
        {
            using (var stream = new MemoryStream(sourcePng))
            using (var source = new Bitmap(stream))
            {
                int sourceWidth = source.Width;
                int sourceHeight = source.Height;
                if (sourceWidth != windowWidth || sourceHeight != windowHeight)
                    throw new NativeFailure("WINDOW_CHANGED", "The captured image size does not match the window bounds; capture again");

                double scale = 1.0;
                int longest = Math.Max(sourceWidth, sourceHeight);
                if (longest > maxSide) scale = (double)maxSide / longest;

                byte[] output = sourcePng;
                string mimeType = "image/png";
                int outWidth = sourceWidth;
                int outHeight = sourceHeight;
                for (int attempt = 0; attempt < 40; attempt++)
                {
                    context.Check();
                    outWidth = Math.Max(1, (int)Math.Round(sourceWidth * scale));
                    outHeight = Math.Max(1, (int)Math.Round(sourceHeight * scale));
                    output = outWidth == sourceWidth && outHeight == sourceHeight
                        ? sourcePng
                        : ResizeAndEncodePng(source, outWidth, outHeight);
                    if (output.Length <= maxBytes) break;
                    scale *= 0.85;
                }
                if (output.Length > maxBytes)
                {
                    mimeType = "image/jpeg";
                    int jpegWidth = outWidth;
                    int jpegHeight = outHeight;
                    for (int attempt = 0; attempt < 16 && output.Length > maxBytes; attempt++)
                    {
                        context.Check();
                        int quality = Math.Max(35, 80 - attempt * 4);
                        output = ResizeAndEncodeJpeg(source, jpegWidth, jpegHeight, quality);
                        outWidth = jpegWidth;
                        outHeight = jpegHeight;
                        if (output.Length > maxBytes)
                        {
                            jpegWidth = Math.Max(1, (int)Math.Floor(jpegWidth * 0.75));
                            jpegHeight = Math.Max(1, (int)Math.Floor(jpegHeight * 0.75));
                        }
                    }
                }
                return new EncodedImage
                {
                    Bytes = output,
                    MimeType = mimeType,
                    Width = outWidth,
                    Height = outHeight,
                    Scale = (double)outWidth / sourceWidth
                };
            }
        }

        public static PreviewImage MakePreview(byte[] sourcePng, int windowWidth, int windowHeight, long maxBytes, RequestContext context)
        {
            if (maxBytes < 1024L) return null;
            using (var stream = new MemoryStream(sourcePng))
            using (var source = new Bitmap(stream))
            {
                if (source.Width != windowWidth || source.Height != windowHeight)
                    throw new NativeFailure("WINDOW_CHANGED", "The captured image size does not match the window bounds; capture again");
                double scale = Math.Min(1.0, (double)PreviewMaxSide / Math.Max(source.Width, source.Height));
                int width = Math.Max(1, (int)Math.Round(source.Width * scale));
                int height = Math.Max(1, (int)Math.Round(source.Height * scale));
                int quality = 70;
                byte[] bytes = ResizeAndEncodeJpeg(source, width, height, quality);
                for (int attempt = 0; attempt < 24 && bytes.Length > maxBytes; attempt++)
                {
                    context.Check();
                    if (attempt % 2 == 0 && quality > 40)
                    {
                        quality -= 10;
                    }
                    else
                    {
                        width = Math.Max(1, (int)Math.Floor(width * 0.8));
                        height = Math.Max(1, (int)Math.Floor(height * 0.8));
                    }
                    bytes = ResizeAndEncodeJpeg(source, width, height, quality);
                }
                if (bytes.Length > maxBytes) return null;
                return new PreviewImage { Bytes = bytes, Width = width, Height = height };
            }
        }

        private static Bitmap Resize(Bitmap source, int width, int height)
        {
            var target = new Bitmap(width, height, PixelFormat.Format32bppArgb);
            using (Graphics graphics = Graphics.FromImage(target))
            {
                graphics.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBicubic;
                graphics.PixelOffsetMode = System.Drawing.Drawing2D.PixelOffsetMode.HighQuality;
                graphics.CompositingQuality = System.Drawing.Drawing2D.CompositingQuality.HighQuality;
                graphics.DrawImage(source, 0, 0, width, height);
            }
            return target;
        }

        private static byte[] ResizeAndEncodePng(Bitmap source, int width, int height)
        {
            using (Bitmap target = Resize(source, width, height))
            using (var stream = new MemoryStream())
            {
                target.Save(stream, ImageFormat.Png);
                return stream.ToArray();
            }
        }

        internal static byte[] ResizeAndEncodeJpeg(Bitmap source, int width, int height, long quality)
        {
            using (Bitmap target = Resize(source, width, height))
            using (var stream = new MemoryStream())
            {
                ImageCodecInfo codec = FindJpegCodec();
                if (codec == null)
                {
                    target.Save(stream, ImageFormat.Jpeg);
                }
                else
                {
                    using (var parameters = new EncoderParameters(1))
                    {
                        parameters.Param[0] = new EncoderParameter(DrawingEncoder.Quality, quality);
                        target.Save(stream, codec, parameters);
                    }
                }
                return stream.ToArray();
            }
        }

        private static ImageCodecInfo FindJpegCodec()
        {
            ImageCodecInfo[] codecs = ImageCodecInfo.GetImageEncoders();
            for (int i = 0; i < codecs.Length; i++)
            {
                if (codecs[i].FormatID == ImageFormat.Jpeg.Guid) return codecs[i];
            }
            return null;
        }
    }
}