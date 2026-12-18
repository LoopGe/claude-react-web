using System;
using System.Runtime.InteropServices;

namespace Crw.Cua
{
    internal sealed class WindowGeometry
    {
        public NativeMethods.RECT Bounds;
        public int Width;
        public int Height;
        public uint Dpi;

        public static WindowGeometry Capture(IntPtr hwnd)
        {
            NativeMethods.RECT rect = WindowService.Bounds(hwnd);
            var geometry = new WindowGeometry();
            geometry.Bounds = rect;
            geometry.Width = rect.Right - rect.Left;
            geometry.Height = rect.Bottom - rect.Top;
            geometry.Dpi = DpiForWindow(hwnd);
            return geometry;
        }

        public bool SameGeometry(WindowGeometry other)
        {
            return Bounds.Left == other.Bounds.Left && Bounds.Top == other.Bounds.Top &&
                   Width == other.Width && Height == other.Height && Dpi == other.Dpi;
        }

        public bool SameSize(WindowGeometry other)
        {
            return Width == other.Width && Height == other.Height;
        }

        public static uint DpiForWindow(IntPtr hwnd)
        {
            try { return (uint)GetDpiForWindow(hwnd); }
            catch (EntryPointNotFoundException) { return 96; }
            catch (DllNotFoundException) { return 96; }
        }

        [DllImport("user32.dll")]
        private static extern int GetDpiForWindow(IntPtr hwnd);
    }
}