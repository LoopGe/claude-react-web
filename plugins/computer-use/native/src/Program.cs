using System;
using System.Collections.Generic;
using System.Diagnostics;

namespace Crw.Cua
{
    internal static class Program
    {
        internal static int Main(string[] args)
        {
            try
            {
                if (args.Length > 0)
                {
                    if (args[0] == "--version")
                    {
                        Console.Out.WriteLine(Json.Stringify(Json.Map(
                            "name", Protocol.HelperName,
                            "version", Protocol.HelperVersion,
                            "protocol", Protocol.Version)));
                        return 0;
                    }
                    if (args[0] == "--probe")
                    {
                        Console.Out.WriteLine(Json.Stringify(Probe()));
                        return 0;
                    }
                    if (args[0] == "--self-test")
                    {
                        return SelfTest.Run();
                    }
                    Console.Error.WriteLine("INVALID_ARGUMENT: unknown argument");
                    return 2;
                }
                var server = new HelperServer(Console.OpenStandardInput(), Console.OpenStandardOutput());
                return server.Run();
            }
            catch (Exception error)
            {
                try { Console.Error.WriteLine("FATAL: " + error.GetType().Name + ": " + error.Message); }
                catch (Exception) { }
                return -1;
            }
        }

        internal static Dictionary<string, object> Probe()
        {
            return Json.Map(
                "protocol", Protocol.Version,
                "name", Protocol.HelperName,
                "helperVersion", Protocol.HelperVersion,
                "pid", Process.GetCurrentProcess().Id,
                "arch", Environment.Is64BitProcess ? "x64" : "x86",
                "osBuild", WindowsInfo.Build,
                "supported", WindowsInfo.IsSupported,
                "capabilities", HelperServer.BuildCapabilities(),
                "limits", Json.Map(
                    "maxRequestBytes", Protocol.MaxRequestBytes,
                    "maxResponseBytes", Protocol.MaxResponseBytes,
                    "maxScreenshotBytes", Protocol.DefaultMaxScreenshotBytes,
                    "maxImageSide", Protocol.DefaultMaxImageSide));
        }
    }
}