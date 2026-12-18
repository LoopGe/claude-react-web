using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;

namespace Crw.Cua
{
    /// <summary>
    /// Optional application artwork for the consent card. Failure to read an
    /// icon is not an error: the host falls back to a generic glyph.
    /// </summary>
    internal static class AppIcons
    {
        private const int MaxIconBytes = 64 * 1024;

        public static Dictionary<string, object> Get(Dictionary<string, object> parameters, RequestContext context)
        {
            context.Check();
            string path = Arg.OptString(parameters, "path", string.Empty);
            if (string.IsNullOrWhiteSpace(path) || !File.Exists(path))
                return Json.Map("icon", null);
            try
            {
                using (Icon icon = Icon.ExtractAssociatedIcon(path))
                {
                    if (icon == null) return Json.Map("icon", null);
                    using (Bitmap bitmap = icon.ToBitmap())
                    using (MemoryStream stream = new MemoryStream())
                    {
                        bitmap.Save(stream, ImageFormat.Png);
                        byte[] bytes = stream.ToArray();
                        if (bytes.Length == 0 || bytes.Length > MaxIconBytes) return Json.Map("icon", null);
                        return Json.Map("icon", "data:image/png;base64," + Convert.ToBase64String(bytes));
                    }
                }
            }
            catch (Exception error) when (
                error is ArgumentException ||
                error is IOException ||
                error is ExternalException ||
                error is UnauthorizedAccessException ||
                error is NotSupportedException ||
                error is OutOfMemoryException ||
                error is System.ComponentModel.Win32Exception)
            {
                return Json.Map("icon", null);
            }
        }
    }
}