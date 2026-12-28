using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Text;
using System.Threading;

namespace Crw.Cua
{
    internal sealed class HelperLimits
    {
        public int MaxRequestBytes = Protocol.MaxRequestBytes;
        public int MaxResponseBytes = Protocol.MaxResponseBytes;
        public long MaxScreenshotBytes = Protocol.DefaultMaxScreenshotBytes;
        public int MaxImageSide = Protocol.DefaultMaxImageSide;
    }

    internal sealed class ActiveRequest
    {
        public long Id;
        public CancellationTokenSource Cts;
    }

    internal sealed class HelperServer
    {
        private readonly Stream _input;
        private readonly Stream _output;
        private readonly object _writeLock = new object();
        private readonly object _stateLock = new object();
        private readonly BlockingCollection<RequestFrame> _queue = new BlockingCollection<RequestFrame>();
        private readonly HashSet<long> _queuedCancelled = new HashSet<long>();
        private readonly ManualResetEventSlim _stop = new ManualResetEventSlim(false);
        private readonly HelperLimits _limits = new HelperLimits();
        private readonly WindowRegistry _windows = new WindowRegistry();
        private readonly SnapshotStore _snapshots = new SnapshotStore();
        private readonly CaptureStore _captures = new CaptureStore();
        private readonly StreamService _streams = new StreamService();
        private readonly OverlayService _overlays = new OverlayService();
        private ActiveRequest _active;
        private volatile bool _hardStop;
        private int _parentPid;
        private bool _handshaken;

        public HelperServer(Stream input, Stream output)
        {
            _input = input;
            _output = output;
        }

        public static Dictionary<string, object> BuildCapabilities()
        {
            bool wgc = CaptureService.WgcSupported();
            return Json.Map(
                "interactiveDesktop", DesktopSession.IsInteractive(),
                "uia", true,
                "capture", wgc ? "wgc" : "printWindow",
                "input", "sendInput",
                "inputModes", Json.List("unicode"),
                "windowMetadata", true,
                "captureBackends", Json.Map("wgc", wgc, "printWindow", true),
                "uiaPatterns", Json.List("Invoke", "Toggle", "SelectionItem", "ExpandCollapse", "Value", "RangeValue", "ScrollItem"),
                "inputForegroundOnly", true,
                "metadata", Json.Map("aumid", true, "packageFamily", true, "ownerWindow", true),
                "dpiAwareness", "perMonitorV2",
                "stream", StreamService.CapabilitiesJson(),
                "overlay", OverlayService.CapabilitiesJson(),
                "inputExtras", Json.Map(
                    "mouseMove", true,
                    "toggleMouse", true,
                    "keyEvent", true,
                    "holdMs", true,
                    "relative", true,
                    "show", true),
                "uiaExtras", Json.Map("diff", true, "actions", true));
        }

        internal static Dictionary<string, object> BuildEnvironment()
        {
            int? rid = Integrity.HelperIntegrityRid();
            // Enumerate once so the summary counts and the per-display entries
            // describe the same monitor snapshot.
            List<MonitorInfo> monitors = DisplayService.EnumerateMonitors();
            Dictionary<string, object> display = DisplayService.Summarize(monitors);
            var displays = new List<object>();
            foreach (MonitorInfo monitor in monitors) displays.Add(monitor.ToJson());
            return Json.Map(
                "sessionId", Process.GetCurrentProcess().SessionId,
                "integrity", Integrity.Label(rid),
                "elevated", rid.HasValue && rid.Value >= 0x3000,
                "interactiveDesktop", DesktopSession.IsInteractive(),
                "monitors", display["monitors"],
                "primaryDpi", display["primaryDpi"],
                "mixedDpi", display["mixedDpi"],
                "monitorScales", display["monitorScales"],
                "displays", displays);
        }

        public int Run()
        {
            var reader = new Thread(ReaderLoop);
            reader.IsBackground = true;
            reader.Name = "helper-reader";
            reader.Start();

            var worker = new Thread(WorkerLoop);
            worker.IsBackground = true;
            worker.Name = "helper-worker";
            worker.SetApartmentState(ApartmentState.MTA);
            worker.Start();

            _stop.Wait();
            _hardStop = true;
            _streams.StopAll();
            _overlays.StopAll();
            lock (_stateLock)
            {
                if (_active != null)
                {
                    try { _active.Cts.Cancel(); }
                    catch (ObjectDisposedException) { }
                }
            }
            try { _queue.CompleteAdding(); }
            catch (ObjectDisposedException) { }
            worker.Join(2000);
            InputService.ReleaseAllHeld();
            return 0;
        }

        private void ReaderLoop()
        {
            try
            {
                while (true)
                {
                    string json = FrameCodec.ReadFrame(_input, _limits.MaxRequestBytes);
                    if (json == null) { BeginExit(); return; }
                    ParsedFrame parsed;
                    try
                    {
                        parsed = Protocol.ParseIncoming(json);
                    }
                    catch (NativeFailure failure)
                    {
                        long id;
                        if (Protocol.TryExtractId(json, out id))
                            SendError(id, failure.Code, failure.Message, failure.Details);
                        else
                            SendError(null, failure.Code, failure.Message, failure.Details);
                        continue;
                    }
                    if (parsed.CancelId.HasValue)
                    {
                        HandleCancel(parsed.CancelId.Value);
                        continue;
                    }
                    if (_hardStop) return;
                    try { _queue.Add(parsed.Request); }
                    catch (InvalidOperationException) { return; }
                }
            }
            catch (NativeFailure failure)
            {
                // A bad length prefix desynchronizes the stream; report and stop.
                SendError(null, failure.Code, failure.Message, failure.Details);
                BeginExit();
            }
            catch (IOException) { BeginExit(); }
            catch (ObjectDisposedException) { BeginExit(); }
            catch (Exception error)
            {
                Report("READER", error);
                BeginExit();
            }
        }

        private void HandleCancel(long id)
        {
            lock (_stateLock)
            {
                if (_active != null && _active.Id == id)
                {
                    try { _active.Cts.Cancel(); }
                    catch (ObjectDisposedException) { }
                    return;
                }
                if (_queuedCancelled.Count >= 256) _queuedCancelled.Clear();
                _queuedCancelled.Add(id);
            }
        }

        private void WorkerLoop()
        {
            try
            {
                foreach (var request in _queue.GetConsumingEnumerable())
                {
                    if (_hardStop) break;
                    if (request.Method == "shutdown")
                    {
                        SendResult(request.Id, Json.Map("closing", true));
                        BeginExit();
                        break;
                    }
                    ProcessRequest(request);
                    if (_hardStop) break;
                }
            }
            catch (Exception error)
            {
                Report("WORKER", error);
                BeginExit();
            }
        }

        private void ProcessRequest(RequestFrame request)
        {
            var cts = new CancellationTokenSource();
            var active = new ActiveRequest { Id = request.Id, Cts = cts };
            bool preCancelled;
            lock (_stateLock)
            {
                preCancelled = _hardStop || _queuedCancelled.Remove(request.Id);
                if (!preCancelled) _active = active;
            }
            if (preCancelled)
            {
                cts.Dispose();
                if (!_hardStop) SendError(request.Id, "CANCELLED", "Request cancelled before it started");
                return;
            }
            try
            {
                var context = new RequestContext(cts.Token);
                context.Check();
                object result = Dispatch(request, context);
                SendResult(request.Id, result);
            }
            catch (OperationCanceledException)
            {
                SendError(request.Id, "CANCELLED", "Request cancelled");
            }
            catch (NativeFailure failure)
            {
                SendError(request.Id, failure.Code, failure.Message, failure.Details);
            }
            catch (Exception error)
            {
                Report("DISPATCH", error);
                SendError(request.Id, "INTERNAL", "The helper encountered an internal error");
            }
            finally
            {
                lock (_stateLock)
                {
                    if (_active == active) _active = null;
                }
                cts.Dispose();
            }
        }

        private object Dispatch(RequestFrame request, RequestContext context)
        {
            if (request.Method == "hello") return HandleHello(request.Params, context);
            if (!_handshaken) throw new NativeFailure("HANDSHAKE_REQUIRED", "Send hello before other requests");
            switch (request.Method)
            {
                case "ping": return HandlePing(context);
                case "listWindows": return WindowService.ListWindows(_windows, context);
                case "appIcon": return AppIcons.Get(request.Params, context);
                case "observe": return AccessibilityService.Observe(_windows, _snapshots, _limits, request.Params, context);
                case "screenshot": return CaptureService.Screenshot(_windows, _captures, _limits, request.Params, context);
                case "streamStart": return _streams.Start(request.Params, context);
                case "streamFrame": return _streams.Frame(request.Params);
                case "streamStop": return _streams.Stop(request.Params);
                case "overlayShow": return _overlays.Show(request.Params, context);
                case "overlayClear": return _overlays.Clear(request.Params, context);
                case "activateWindow": return InputService.ActivateWindow(_windows, request.Params, context);
                case "showWindow": return InputService.ShowWindow(_windows, request.Params, context);
                case "launchApp": return InputService.LaunchApp(request.Params, context);
                case "mouseMove": return InputService.MouseMove(_overlays, _windows, _snapshots, _captures, request.Params, context);
                case "toggleMouse": return InputService.ToggleMouse(_overlays, _windows, request.Params, context);
                case "sendKeyEvent": return InputService.SendKeyEvent(_overlays, _windows, request.Params, context);
                case "releaseHeld": return InputService.ReleaseHeld(request.Params);
                case "click": return InputService.Click(_overlays, _windows, _snapshots, _captures, request.Params, context);
                case "drag": return InputService.Drag(_overlays, _windows, _snapshots, _captures, request.Params, context);
                case "scroll": return InputService.Scroll(_overlays, _windows, _snapshots, _captures, request.Params, context);
                case "typeText": return InputService.TypeText(_overlays, _windows, request.Params, context);
                case "pressKey": return InputService.PressKey(_overlays, _windows, request.Params, context);
                case "invokeElement": return AccessibilityActions.InvokeElement(_windows, _snapshots, request.Params, context);
                case "setValue": return AccessibilityActions.SetValue(_windows, _snapshots, request.Params, context);
                case "listActions": return AccessibilityActions.ListActions(_windows, _snapshots, request.Params, context);
                case "performAction": return AccessibilityActions.PerformAction(_windows, _snapshots, request.Params, context);
                case "selectText": return AccessibilityActions.SelectText(_windows, _snapshots, request.Params, context);
                default: throw new NativeFailure("UNKNOWN_METHOD", "Unknown method: " + request.Method);
            }
        }

        private object HandleHello(Dictionary<string, object> parameters, RequestContext context)
        {
            context.Check();
            if (!WindowsInfo.IsSupported)
                throw new NativeFailure("UNSUPPORTED", "Windows 10 build 19041 or later is required (found build " + WindowsInfo.Build.ToString(CultureInfo.InvariantCulture) + ")");
            int protocol = Arg.Int(parameters, "protocol");
            if (protocol != Protocol.Version)
                throw new NativeFailure("PROTOCOL_MISMATCH", "Helper protocol " + Protocol.Version + " is required; received " + protocol);

            int maxResponse = Arg.OptInt(parameters, "maxResponseBytes", Protocol.MaxResponseBytes);
            if (maxResponse < 64 * 1024) maxResponse = 64 * 1024;
            if (maxResponse > Protocol.MaxResponseBytes) maxResponse = Protocol.MaxResponseBytes;
            _limits.MaxResponseBytes = maxResponse;

            long maxScreenshot = Arg.OptLong(parameters, "maxScreenshotBytes", Protocol.DefaultMaxScreenshotBytes);
            if (maxScreenshot < 64 * 1024) maxScreenshot = 64 * 1024;
            if (maxScreenshot > maxResponse) maxScreenshot = maxResponse;
            _limits.MaxScreenshotBytes = maxScreenshot;

            int maxSide = Arg.OptInt(parameters, "maxImageSide", Protocol.DefaultMaxImageSide);
            if (maxSide < 64) maxSide = 64;
            if (maxSide > Protocol.HardMaxImageSide) maxSide = Protocol.HardMaxImageSide;
            _limits.MaxImageSide = maxSide;

            int parentPid = Arg.OptInt(parameters, "parentPid", 0);
            if (parentPid > 0) StartParentWatch(parentPid);
            _handshaken = true;

            return Json.Map(
                "protocol", Protocol.Version,
                "name", Protocol.HelperName,
                "helperVersion", Protocol.HelperVersion,
                "pid", Process.GetCurrentProcess().Id,
                "arch", Environment.Is64BitProcess ? "x64" : "x86",
                "osBuild", WindowsInfo.Build,
                "capabilities", BuildCapabilities(),
                "environment", BuildEnvironment(),
                "limits", Json.Map(
                    "maxRequestBytes", _limits.MaxRequestBytes,
                    "maxResponseBytes", _limits.MaxResponseBytes,
                    "maxScreenshotBytes", _limits.MaxScreenshotBytes,
                    "maxImageSide", _limits.MaxImageSide));
        }

        private object HandlePing(RequestContext context)
        {
            context.Check();
            return Json.Map("pong", true, "pid", Process.GetCurrentProcess().Id);
        }

        private void StartParentWatch(int parentPid)
        {
            if (_parentPid == parentPid) return;
            _parentPid = parentPid;
            var watcher = new Thread(delegate() { ParentWatchLoop(parentPid); });
            watcher.IsBackground = true;
            watcher.Name = "helper-parent-watch";
            watcher.Start();
        }

        private void ParentWatchLoop(int parentPid)
        {
            while (!_stop.IsSet)
            {
                if (_stop.Wait(1000)) return;
                try
                {
                    using (var parent = Process.GetProcessById(parentPid))
                    {
                        if (parent.HasExited) { BeginExit(); return; }
                    }
                }
                catch (ArgumentException) { BeginExit(); return; }
                catch (InvalidOperationException) { BeginExit(); return; }
                catch (Exception error) { Report("PARENT_WATCH", error); }
            }
        }

        private void SendResult(long id, object result)
        {
            string json = Protocol.Ok(id, result);
            if (Encoding.UTF8.GetByteCount(json) > _limits.MaxResponseBytes)
                json = Protocol.Fail(id, "RESPONSE_TOO_LARGE", "Response exceeds the configured size limit; request fewer elements or a smaller screenshot");
            WritePayload(json);
        }

        private void SendError(long? id, string code, string message, Dictionary<string, object> details = null)
        {
            WritePayload(Protocol.Fail(id, code, message, details));
        }

        private void WritePayload(string json)
        {
            lock (_writeLock)
            {
                try
                {
                    FrameCodec.WriteFrame(_output, json, _limits.MaxResponseBytes);
                }
                catch (NativeFailure)
                {
                    // The only expected failure is a response that grew past the
                    // limit after serialization; every caller already guards size.
                    try
                    {
                        FrameCodec.WriteFrame(_output, Protocol.Fail(null, "RESPONSE_TOO_LARGE", "Response exceeds the configured size limit"), _limits.MaxResponseBytes);
                    }
                    catch (Exception) { BeginExit(); }
                }
                catch (EncoderFallbackException)
                {
                    try
                    {
                        FrameCodec.WriteFrame(_output, Protocol.Fail(null, "INVALID_FRAME", "Response could not be encoded as UTF-8"), _limits.MaxResponseBytes);
                    }
                    catch (Exception) { BeginExit(); }
                }
                catch (IOException) { BeginExit(); }
                catch (ObjectDisposedException) { BeginExit(); }
            }
        }

        private void BeginExit()
        {
            _hardStop = true;
            _streams.StopAll();
            _overlays.StopAll();
            lock (_stateLock)
            {
                if (_active != null)
                {
                    try { _active.Cts.Cancel(); }
                    catch (ObjectDisposedException) { }
                }
            }
            try { _queue.CompleteAdding(); }
            catch (ObjectDisposedException) { }
            _stop.Set();
        }

        private static void Report(string code, Exception error)
        {
            try { Console.Error.WriteLine(code + ": " + error.GetType().Name + ": " + error.Message); }
            catch (Exception) { }
        }
    }
}