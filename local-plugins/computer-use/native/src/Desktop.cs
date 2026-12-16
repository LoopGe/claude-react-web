using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

namespace Crw.Cua
{
    internal static class WindowsInfo
    {
        public const uint MinimumSupportedBuild = 19041;
        private static uint? _build;

        public static uint Build
        {
            get
            {
                if (_build.HasValue) return _build.Value;
                uint build = 0;
                // RTL_OSVERSIONINFOEXW is 284 bytes; read dwBuildNumber at offset 12.
                IntPtr buffer = Marshal.AllocHGlobal(284);
                try
                {
                    for (int i = 0; i < 284; i++) Marshal.WriteByte(buffer, i, 0);
                    Marshal.WriteInt32(buffer, 284);
                    int status = NativeMethods.RtlGetVersion(buffer);
                    if (status == 0) build = (uint)Marshal.ReadInt32(buffer, 12);
                }
                catch (DllNotFoundException) { }
                catch (EntryPointNotFoundException) { }
                finally
                {
                    Marshal.FreeHGlobal(buffer);
                }
                if (build == 0) build = (uint)Environment.OSVersion.Version.Build;
                _build = build;
                return build;
            }
        }

        public static bool IsSupported
        {
            get { return Build >= MinimumSupportedBuild; }
        }
    }

    internal static class DesktopSession
    {
        public static bool IsInteractive()
        {
            IntPtr inputDesktop = NativeMethods.OpenInputDesktop(0, false, NativeMethods.DESKTOP_READOBJECTS);
            if (inputDesktop == IntPtr.Zero) return false;
            try
            {
                IntPtr threadDesktop = NativeMethods.GetThreadDesktop(NativeMethods.GetCurrentThreadId());
                if (threadDesktop == IntPtr.Zero) return false;
                string inputName = DesktopName(inputDesktop);
                string threadName = DesktopName(threadDesktop);
                return inputName != null && threadName != null &&
                       string.Equals(inputName, threadName, StringComparison.OrdinalIgnoreCase);
            }
            finally
            {
                NativeMethods.CloseDesktop(inputDesktop);
            }
        }

        public static void RequireInteractive()
        {
            if (!IsInteractive())
                throw new NativeFailure("NO_INTERACTIVE_DESKTOP",
                    "The helper is not attached to the active interactive desktop (the session may be locked, disconnected, or non-interactive)");
        }

        private static string DesktopName(IntPtr desktop)
        {
            var buffer = new StringBuilder(256);
            uint needed;
            if (!NativeMethods.GetUserObjectInformationW(desktop, (int)NativeMethods.UOI_NAME, buffer,
                    (uint)(buffer.Capacity * 2), out needed))
                return null;
            return buffer.ToString();
        }
    }

    internal static class Integrity
    {
        private static readonly object CacheLock = new object();
        private static bool _helperRidLoaded;
        private static int? _helperRid;

        public static int? TokenIntegrityRid(IntPtr token)
        {
            int length = 0;
            NativeMethods.GetTokenInformation(token, NativeMethods.TokenIntegrityLevel, IntPtr.Zero, 0, out length);
            if (length <= 0) return null;
            IntPtr buffer = Marshal.AllocHGlobal(length);
            try
            {
                if (!NativeMethods.GetTokenInformation(token, NativeMethods.TokenIntegrityLevel, buffer, length, out length))
                    return null;
                var label = (NativeMethods.SID_AND_ATTRIBUTES)Marshal.PtrToStructure(buffer, typeof(NativeMethods.SID_AND_ATTRIBUTES));
                if (label.Sid == IntPtr.Zero) return null;
                IntPtr countPointer = NativeMethods.GetSidSubAuthorityCount(label.Sid);
                if (countPointer == IntPtr.Zero) return null;
                byte count = Marshal.ReadByte(countPointer);
                if (count == 0) return null;
                IntPtr ridPointer = NativeMethods.GetSidSubAuthority(label.Sid, (uint)(count - 1));
                if (ridPointer == IntPtr.Zero) return null;
                return Marshal.ReadInt32(ridPointer);
            }
            finally
            {
                Marshal.FreeHGlobal(buffer);
            }
        }

        public static int? HelperIntegrityRid()
        {
            lock (CacheLock)
            {
                if (_helperRidLoaded) return _helperRid;
                _helperRidLoaded = true;
                IntPtr token;
                if (NativeMethods.OpenProcessToken(NativeMethods.GetCurrentProcess(), NativeMethods.TOKEN_QUERY, out token))
                {
                    try { _helperRid = TokenIntegrityRid(token); }
                    finally { NativeMethods.CloseHandle(token); }
                }
                return _helperRid;
            }
        }

        public static string Label(int? rid)
        {
            if (!rid.HasValue) return "unknown";
            int value = rid.Value;
            if (value >= 0x4000) return "system";
            if (value >= 0x3000) return "high";
            if (value >= 0x2000) return "medium";
            if (value >= 0x1000) return "low";
            return "untrusted";
        }
    }

    internal sealed class ProcessInfo
    {
        public uint Pid;
        public string ProcessName;
        public string ExecutablePath;
        public long? StartTicks;
        public int? IntegrityRid;

        public bool? Elevated
        {
            get
            {
                if (!IntegrityRid.HasValue) return null;
                return IntegrityRid.Value >= 0x3000;
            }
        }
    }

    internal static class ProcessQuery
    {
        public static ProcessInfo Query(uint pid)
        {
            var info = new ProcessInfo { Pid = pid };
            if (pid == 0) return info;
            IntPtr handle = NativeMethods.OpenProcess(NativeMethods.PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
            if (handle == IntPtr.Zero) return info;
            try
            {
                var path = new StringBuilder(32768);
                uint size = (uint)path.Capacity;
                if (NativeMethods.QueryFullProcessImageNameW(handle, 0, path, ref size))
                {
                    info.ExecutablePath = path.ToString();
                    try { info.ProcessName = Path.GetFileName(info.ExecutablePath); }
                    catch (ArgumentException) { }
                }
                long creation, exit, kernel, user;
                if (NativeMethods.GetProcessTimes(handle, out creation, out exit, out kernel, out user))
                    info.StartTicks = creation;
                IntPtr token;
                if (NativeMethods.OpenProcessToken(handle, NativeMethods.TOKEN_QUERY, out token))
                {
                    try { info.IntegrityRid = Integrity.TokenIntegrityRid(token); }
                    finally { NativeMethods.CloseHandle(token); }
                }
            }
            finally
            {
                NativeMethods.CloseHandle(handle);
            }
            return info;
        }
    }
}