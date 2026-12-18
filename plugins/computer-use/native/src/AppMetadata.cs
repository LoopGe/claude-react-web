using System;
using System.Runtime.InteropServices;
using System.Text;

namespace Crw.Cua
{
    // Identity metadata beyond the executable path: packaged/UWP AUMIDs,
    // package family names, and window ownership. Every lookup is best-effort
    // and returns null rather than failing window enumeration.
    internal static class AppMetadata
    {
        private static readonly Guid PropertyStoreIid = new Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99");
        private const ushort VT_LPWSTR = 31;
        private const uint ERROR_INSUFFICIENT_BUFFER = 122;
        private const int MaxMetadataChars = 4096;

        private static readonly PropertyKey AppUserModelIdKey = new PropertyKey
        {
            FormatId = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"),
            PropertyId = 5
        };

        public static string ReadWindowAumid(IntPtr hwnd)
        {
            if (hwnd == IntPtr.Zero) return null;
            try
            {
                IPropertyStore store;
                Guid iid = PropertyStoreIid;
                int hr = SHGetPropertyStoreForWindow(hwnd, ref iid, out store);
                if (hr != 0 || store == null) return null;
                try
                {
                    PropertyKey key = AppUserModelIdKey;
                    PropVariant value;
                    hr = store.GetValue(ref key, out value);
                    if (hr != 0) return null;
                    try
                    {
                        if (value.Vt != VT_LPWSTR || value.Pointer == IntPtr.Zero) return null;
                        string text = Marshal.PtrToStringUni(value.Pointer);
                        return Normalize(text);
                    }
                    finally
                    {
                        PropVariantClear(ref value);
                    }
                }
                finally
                {
                    Marshal.ReleaseComObject(store);
                }
            }
            catch (COMException) { return null; }
            catch (ArgumentException) { return null; }
            catch (InvalidCastException) { return null; }
            catch (InvalidOperationException) { return null; }
            catch (DllNotFoundException) { return null; }
            catch (EntryPointNotFoundException) { return null; }
        }

        public static void PopulateProcessIdentity(IntPtr handle, ProcessInfo info)
        {
            if (handle == IntPtr.Zero || info == null) return;
            info.Aumid = QueryProcessString(handle, true);
            info.PackageFamilyName = QueryProcessString(handle, false);
        }

        private static string QueryProcessString(IntPtr handle, bool appUserModelId)
        {
            try
            {
                uint length = 0;
                uint result = appUserModelId
                    ? GetApplicationUserModelId(handle, ref length, null)
                    : GetPackageFamilyName(handle, ref length, null);
                if (result != ERROR_INSUFFICIENT_BUFFER || length == 0 || length > MaxMetadataChars) return null;
                var buffer = new StringBuilder((int)length);
                result = appUserModelId
                    ? GetApplicationUserModelId(handle, ref length, buffer)
                    : GetPackageFamilyName(handle, ref length, buffer);
                if (result != 0) return null;
                return Normalize(buffer.ToString());
            }
            catch (EntryPointNotFoundException) { return null; }
            catch (DllNotFoundException) { return null; }
            catch (ArgumentException) { return null; }
        }

        private static string Normalize(string value)
        {
            if (string.IsNullOrEmpty(value)) return null;
            string trimmed = value.Trim().TrimEnd('\0').Trim();
            if (trimmed.Length == 0 || trimmed.Length > MaxMetadataChars) return null;
            return trimmed;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct PropertyKey
        {
            public Guid FormatId;
            public uint PropertyId;
        }

        // x64 PROPVARIANT: 2-byte vt, reserved padding, then the union at offset 8.
        [StructLayout(LayoutKind.Explicit, Size = 24)]
        private struct PropVariant
        {
            [FieldOffset(0)] public ushort Vt;
            [FieldOffset(8)] public IntPtr Pointer;
        }

        [ComImport]
        [Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99")]
        [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IPropertyStore
        {
            [PreserveSig] int GetCount(out uint cProps);
            [PreserveSig] int GetAt(uint iProp, out PropertyKey pkey);
            [PreserveSig] int GetValue(ref PropertyKey key, out PropVariant pv);
            [PreserveSig] int SetValue(ref PropertyKey key, ref PropVariant pv);
            [PreserveSig] int Commit();
        }

        [DllImport("shell32.dll")]
        private static extern int SHGetPropertyStoreForWindow(
            IntPtr hwnd,
            ref Guid iid,
            [MarshalAs(UnmanagedType.Interface)] out IPropertyStore propertyStore);

        [DllImport("ole32.dll")]
        private static extern int PropVariantClear(ref PropVariant pvar);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        private static extern uint GetApplicationUserModelId(
            IntPtr hProcess,
            ref uint applicationUserModelIdLength,
            StringBuilder applicationUserModelId);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        private static extern uint GetPackageFamilyName(
            IntPtr hProcess,
            ref uint packageFamilyNameLength,
            StringBuilder packageFamilyName);
    }
}
