using System;
using System.Diagnostics;
using System.IO;
using System.Text;

// Minimal Edge native messaging host:
// - starts whisper-service/start.ps1 once
// - never stays resident, never touches the network
// - exits immediately after launching the service
internal static class Program
{
    private static int Main(string[] args)
    {
        try
        {
            string baseDir = AppDomain.CurrentDomain.BaseDirectory;
            string serviceDir = Path.GetFullPath(Path.Combine(baseDir, ".."));
            string script = Path.Combine(serviceDir, "start.ps1");

            if (!File.Exists(script))
            {
                Reply("{\"ok\":false,\"error\":\"start.ps1 not found\"}");
                return 1;
            }

            var info = new ProcessStartInfo
            {
                FileName = "powershell.exe",
                Arguments = "-NoProfile -ExecutionPolicy Bypass -File \"" + script + "\"",
                WorkingDirectory = serviceDir,
                UseShellExecute = true,
                WindowStyle = ProcessWindowStyle.Minimized
            };

            Process.Start(info);
            Reply("{\"ok\":true,\"started\":true}");
            return 0;
        }
        catch (Exception ex)
        {
            Reply("{\"ok\":false,\"error\":\"" + Escape(ex.Message) + "\"}");
            return 1;
        }
    }

    private static string Escape(string value)
    {
        if (string.IsNullOrEmpty(value))
        {
            return "";
        }
        return value
            .Replace("\\", "\\\\")
            .Replace("\"", "\\\"")
            .Replace("\r", " ")
            .Replace("\n", " ");
    }

    // Native messaging protocol: 4-byte little-endian length + UTF-8 JSON.
    private static void Reply(string json)
    {
        try
        {
            byte[] body = Encoding.UTF8.GetBytes(json);
            byte[] length = BitConverter.GetBytes((UInt32)body.Length);
            Stream output = Console.OpenStandardOutput();
            output.Write(length, 0, length.Length);
            output.Write(body, 0, body.Length);
            output.Flush();
        }
        catch
        {
            // The browser may have closed the pipe; nothing else to do.
        }
    }
}
