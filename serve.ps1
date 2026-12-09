param(
  [int]$Port = 5173,
  [switch]$NoOpen
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Definition

$code = @'
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading;
using System.Diagnostics;

public class MiniServer
{
    private string root;
    private int port;
    private string openUrl;
    private TcpListener listener;

    private static readonly Dictionary<string, string> Mime =
        new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
    {
        { ".html", "text/html; charset=utf-8" },
        { ".css", "text/css; charset=utf-8" },
        { ".js", "text/javascript; charset=utf-8" },
        { ".mjs", "text/javascript; charset=utf-8" },
        { ".json", "application/json; charset=utf-8" },
        { ".webmanifest", "application/manifest+json; charset=utf-8" },
        { ".svg", "image/svg+xml" },
        { ".png", "image/png" },
        { ".jpg", "image/jpeg" },
        { ".jpeg", "image/jpeg" },
        { ".webp", "image/webp" },
        { ".ico", "image/x-icon" },
        { ".wav", "audio/wav" },
        { ".mp3", "audio/mpeg" },
        { ".flac", "audio/flac" },
        { ".m4a", "audio/mp4" },
        { ".ogg", "audio/ogg" },
        { ".mp4", "video/mp4" },
        { ".txt", "text/plain; charset=utf-8" },
        { ".md", "text/markdown; charset=utf-8" }
    };

    public MiniServer(string rootDir, int p, string url)
    {
        root = Path.GetFullPath(rootDir);
        port = p;
        openUrl = url;
    }

    public void Start()
    {
        listener = new TcpListener(IPAddress.Loopback, port);
        listener.Start();

        Console.WriteLine("");
        Console.WriteLine("  Liquid Music is running");
        Console.WriteLine("  http://127.0.0.1:" + port + "/index.html");
        Console.WriteLine("");
        Console.WriteLine("  Keep this window open. Press Ctrl+C to stop.");
        Console.WriteLine("");

        if (openUrl != null)
        {
            Thread t = new Thread(delegate()
            {
                Thread.Sleep(1200);
                try { Process.Start(openUrl); } catch { }
            });
            t.IsBackground = true;
            t.Start();
        }

        while (true)
        {
            TcpClient client = listener.AcceptTcpClient();
            ThreadPool.QueueUserWorkItem(delegate(object state) { Handle((TcpClient)state); }, client);
        }
    }

    private static void WriteText(NetworkStream ns, string text)
    {
        byte[] b = Encoding.ASCII.GetBytes(text);
        ns.Write(b, 0, b.Length);
        ns.Flush();
    }

    private void Handle(TcpClient client)
    {
        try
        {
            using (client)
            {
                client.NoDelay = true;
                NetworkStream ns = client.GetStream();
                StreamReader reader = new StreamReader(ns, Encoding.ASCII, false);

                string requestLine = reader.ReadLine();
                if (requestLine == null) return;

                string[] parts = requestLine.Split(' ');
                if (parts.Length < 2) return;

                string method = parts[0];
                string target = parts[1];
                string range = null;
                string line;

                while ((line = reader.ReadLine()) != null && line.Length > 0)
                {
                    if (line.StartsWith("Range:", StringComparison.OrdinalIgnoreCase))
                        range = line.Substring(6).Trim();
                }

                if (method != "GET" && method != "HEAD")
                {
                    WriteText(ns, "HTTP/1.1 405 Method Not Allowed\r\nAllow: GET, HEAD\r\nConnection: close\r\n\r\n");
                    return;
                }

                string urlPath = target.Split('?')[0];
                try { urlPath = Uri.UnescapeDataString(urlPath); } catch { }
                if (urlPath == "/" || urlPath == "") urlPath = "/index.html";

                string full = Path.GetFullPath(Path.Combine(root, urlPath.TrimStart('/').Replace('/', Path.DirectorySeparatorChar)));
                string rootPrefix = root.EndsWith(Path.DirectorySeparatorChar.ToString()) ? root : root + Path.DirectorySeparatorChar;

                if (!(full == root || full.StartsWith(rootPrefix)))
                {
                    WriteText(ns, "HTTP/1.1 403 Forbidden\r\nContent-Length: 9\r\nConnection: close\r\n\r\nForbidden");
                    return;
                }

                if (!File.Exists(full))
                {
                    WriteText(ns, "HTTP/1.1 404 Not Found\r\nContent-Type: text/plain\r\nContent-Length: 9\r\nConnection: close\r\n\r\nNot found");
                    return;
                }

                FileInfo fi = new FileInfo(full);
                string ext = Path.GetExtension(full);
                string contentType = Mime.ContainsKey(ext) ? Mime[ext] : "application/octet-stream";

                long start = 0;
                long end = fi.Length - 1;
                bool partial = false;
                int status = 200;

                if (range != null && range.StartsWith("bytes="))
                {
                    string spec = range.Substring(6);
                    string[] bounds = spec.Split('-');
                    if (bounds.Length == 2)
                    {
                        try
                        {
                            if (bounds[0] == "")
                            {
                                long suffix = long.Parse(bounds[1], CultureInfo.InvariantCulture);
                                start = Math.Max(0, fi.Length - suffix);
                            }
                            else
                            {
                                start = long.Parse(bounds[0], CultureInfo.InvariantCulture);
                                if (bounds[1] != "") end = long.Parse(bounds[1], CultureInfo.InvariantCulture);
                            }

                            if (start < 0) start = 0;
                            if (end >= fi.Length) end = fi.Length - 1;

                            if (start > end || fi.Length == 0)
                            {
                                WriteText(ns, "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */" + fi.Length + "\r\nConnection: close\r\n\r\n");
                                return;
                            }

                            partial = true;
                            status = 206;
                        }
                        catch
                        {
                            partial = false;
                            status = 200;
                            start = 0;
                            end = fi.Length - 1;
                        }
                    }
                }

                long length = end - start + 1;

                StringBuilder sb = new StringBuilder();
                sb.Append("HTTP/1.1 ").Append(status).Append(partial ? " Partial Content" : " OK").Append("\r\n");
                sb.Append("Content-Type: ").Append(contentType).Append("\r\n");
                sb.Append("Content-Length: ").Append(length).Append("\r\n");
                sb.Append("Accept-Ranges: bytes\r\n");
                sb.Append("Cache-Control: no-cache\r\n");
                sb.Append("Last-Modified: ").Append(fi.LastWriteTimeUtc.ToString("R", CultureInfo.InvariantCulture)).Append("\r\n");
                if (partial)
                    sb.Append("Content-Range: bytes ").Append(start).Append("-").Append(end).Append("/").Append(fi.Length).Append("\r\n");
                sb.Append("Connection: close\r\n\r\n");

                byte[] head = Encoding.ASCII.GetBytes(sb.ToString());
                ns.Write(head, 0, head.Length);
                ns.Flush();

                if (method == "HEAD") return;

                FileStream fs = new FileStream(full, FileMode.Open, FileAccess.Read, FileShare.Read);
                try
                {
                    fs.Seek(start, SeekOrigin.Begin);
                    byte[] buffer = new byte[16384];
                    long left = length;
                    while (left > 0)
                    {
                        int n = fs.Read(buffer, 0, (int)Math.Min(buffer.Length, left));
                        if (n <= 0) break;
                        ns.Write(buffer, 0, n);
                        left -= n;
                    }
                    ns.Flush();
                }
                finally
                {
                    fs.Close();
                }
            }
        }
        catch
        {
            // ignore per-request errors, keep serving
        }
    }
}
'@

Write-Host "Preparing local server (first run compiles a tiny helper, may take a few seconds) ..."

Add-Type -TypeDefinition $code

$url = $null
if (-not $NoOpen) { $url = "http://127.0.0.1:$Port/index.html" }

$server = New-Object MiniServer -ArgumentList @($root, $Port, $url)
$server.Start()
