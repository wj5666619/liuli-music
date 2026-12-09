using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

namespace LiuliLauncher
{
    // 内嵌的本地静态服务（与 serve.mjs / serve.ps1 同一套行为：Range、MIME、防目录穿越）
    class MiniServer
    {
        private string root;
        private int port;
        private TcpListener listener;
        private volatile bool running;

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

        public MiniServer(string rootDir, int p)
        {
            root = Path.GetFullPath(rootDir);
            port = p;
        }

        public void Start()
        {
            listener = new TcpListener(IPAddress.Loopback, port);
            listener.Start();
            running = true;
            Thread t = new Thread(AcceptLoop);
            t.IsBackground = true;
            t.Start();
        }

        public void Stop()
        {
            running = false;
            try { listener.Stop(); } catch { }
        }

        private void AcceptLoop()
        {
            while (running)
            {
                try
                {
                    TcpClient client = listener.AcceptTcpClient();
                    ThreadPool.QueueUserWorkItem(Handle, client);
                }
                catch
                {
                    if (!running) break;
                }
            }
        }

        private static void WriteText(NetworkStream ns, string text)
        {
            byte[] b = Encoding.ASCII.GetBytes(text);
            ns.Write(b, 0, b.Length);
            ns.Flush();
        }

        private void Handle(object state)
        {
            TcpClient client = (TcpClient)state;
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
                    try { urlPath = Uri.UnescapeDataString(urlPath); }
                    catch { }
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
                        while (left > 0 && running)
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
                // 单个请求失败不影响整体服务
            }
        }
    }

    class LauncherForm : Form
    {
        [DllImport("dwmapi.dll")]
        private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int value, int size);

        private string rootDir;
        private string url;
        private MiniServer server;
        private NotifyIcon tray;
        private bool quitting;
        private Label statusLabel;

        private static readonly Color Bg = Color.FromArgb(18, 20, 28);
        private static readonly Color Card = Color.FromArgb(30, 33, 45);
        private static readonly Color Accent = Color.FromArgb(139, 92, 246);
        private static readonly Color Accent2 = Color.FromArgb(236, 72, 153);
        private static readonly Color Muted = Color.FromArgb(154, 163, 181);

        public LauncherForm(string rootDir, string url, MiniServer server, bool autoOpen)
        {
            this.rootDir = rootDir;
            this.url = url;
            this.server = server;

            Text = "琉璃音乐 · 启动器";
            ClientSize = new Size(430, 252);
            StartPosition = FormStartPosition.CenterScreen;
            FormBorderStyle = FormBorderStyle.FixedSingle;
            MaximizeBox = false;
            BackColor = Bg;
            ForeColor = Color.White;
            Font = new Font("Microsoft YaHei UI", 9f);

            try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); }
            catch { }

            Label title = new Label();
            title.Text = "琉璃音乐";
            title.Font = new Font("Microsoft YaHei UI", 20f, FontStyle.Bold);
            title.ForeColor = Color.White;
            title.Bounds = new Rectangle(24, 20, 200, 40);
            Controls.Add(title);

            Label sub = new Label();
            sub.Text = "Liquid Music · 本地音乐播放器";
            sub.Font = new Font("Microsoft YaHei UI", 8.5f);
            sub.ForeColor = Muted;
            sub.Bounds = new Rectangle(26, 60, 300, 20);
            Controls.Add(sub);

            statusLabel = new Label();
            statusLabel.Text = "服务运行中";
            statusLabel.Font = new Font("Microsoft YaHei UI", 9f);
            statusLabel.ForeColor = Color.FromArgb(196, 181, 253);
            statusLabel.Bounds = new Rectangle(26, 92, 380, 20);
            Controls.Add(statusLabel);

            Label addr = new Label();
            addr.Text = url;
            addr.Font = new Font("Consolas", 9f);
            addr.ForeColor = Muted;
            addr.Bounds = new Rectangle(26, 114, 380, 18);
            Controls.Add(addr);

            Button open = new Button();
            open.Text = "打开琉璃音乐";
            open.Bounds = new Rectangle(26, 158, 168, 40);
            StylePrimary(open);
            open.Click += delegate { OpenApp(); };
            Controls.Add(open);

            Button folder = new Button();
            folder.Text = "打开所在文件夹";
            folder.Bounds = new Rectangle(202, 158, 148, 40);
            StyleSecondary(folder);
            folder.Click += delegate { Process.Start("explorer.exe", rootDir); };
            Controls.Add(folder);

            Button quit = new Button();
            quit.Text = "退出";
            quit.Bounds = new Rectangle(358, 158, 56, 40);
            quit.FlatStyle = FlatStyle.Flat;
            quit.FlatAppearance.BorderSize = 0;
            quit.BackColor = Bg;
            quit.ForeColor = Muted;
            quit.Cursor = Cursors.Hand;
            quit.Click += delegate { Quit(); };
            Controls.Add(quit);

            Label hint = new Label();
            hint.Text = "关闭窗口会收进托盘继续播放；要停止服务请点「退出」。";
            hint.Font = new Font("Microsoft YaHei UI", 7.8f);
            hint.ForeColor = Color.FromArgb(110, 118, 135);
            hint.Bounds = new Rectangle(26, 210, 390, 20);
            Controls.Add(hint);

            tray = new NotifyIcon();
            try { tray.Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); }
            catch { tray.Icon = SystemIcons.Application; }
            tray.Text = "琉璃音乐";
            tray.Visible = true;

            ContextMenuStrip menu = new ContextMenuStrip();
            menu.Items.Add("打开琉璃音乐", null, delegate { OpenApp(); });
            menu.Items.Add("打开所在文件夹", null, delegate { Process.Start("explorer.exe", rootDir); });
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("退出", null, delegate { Quit(); });
            tray.ContextMenuStrip = menu;
            tray.DoubleClick += delegate { ShowWindow(); };

            Resize += delegate
            {
                if (WindowState == FormWindowState.Minimized) HideToTray();
            };

            if (autoOpen)
            {
                System.Windows.Forms.Timer t = new System.Windows.Forms.Timer();
                t.Interval = 1200;
                t.Tick += delegate
                {
                    t.Stop();
                    OpenApp();
                };
                t.Start();
            }

            tray.ShowBalloonTip(2500, "琉璃音乐已启动", "服务运行在 " + url + "，双击托盘图标可重新打开。", ToolTipIcon.Info);
        }

        private static void StylePrimary(Button b)
        {
            b.FlatStyle = FlatStyle.Flat;
            b.FlatAppearance.BorderSize = 0;
            b.BackColor = Accent;
            b.ForeColor = Color.White;
            b.Font = new Font("Microsoft YaHei UI", 9.5f, FontStyle.Bold);
            b.Cursor = Cursors.Hand;
        }

        private static void StyleSecondary(Button b)
        {
            b.FlatStyle = FlatStyle.Flat;
            b.FlatAppearance.BorderSize = 0;
            b.BackColor = Card;
            b.ForeColor = Color.FromArgb(226, 232, 240);
            b.Font = new Font("Microsoft YaHei UI", 9.5f);
            b.Cursor = Cursors.Hand;
        }

        private void OpenApp()
        {
            try { Process.Start(url); }
            catch { MessageBox.Show("打开浏览器失败，请手动访问：" + url, "琉璃音乐"); }
        }

        private void ShowWindow()
        {
            Show();
            WindowState = FormWindowState.Normal;
            Activate();
        }

        private void HideToTray()
        {
            Hide();
            tray.ShowBalloonTip(1500, "琉璃音乐仍在运行", "服务没有停止，拖到托盘了。", ToolTipIcon.Info);
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            // Win10/11：把标题栏切成深色，和窗口主体一致
            try
            {
                int dark = 1;
                DwmSetWindowAttribute(Handle, 20, ref dark, 4);
                DwmSetWindowAttribute(Handle, 19, ref dark, 4);
            }
            catch { }
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            if (!quitting && e.CloseReason == CloseReason.UserClosing)
            {
                e.Cancel = true;
                HideToTray();
                return;
            }
            base.OnFormClosing(e);
        }

        private void Quit()
        {
            quitting = true;
            if (server != null) server.Stop();
            if (tray != null) tray.Visible = false;
            Close();
            Application.Exit();
        }
    }

    static class Program
    {
        [STAThread]
        static void Main(string[] args)
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            // 单实例：重复双击只把已有窗口的页面叫出来，不再起第二个托盘
            bool createdNew;
            Mutex single = new Mutex(true, "Local\\LiuliMusicLauncher", out createdNew);
            if (!createdNew)
            {
                try { Process.Start("http://127.0.0.1:5173/index.html"); } catch { }
                return;
            }
            GC.KeepAlive(single);

            string root = Path.GetDirectoryName(Application.ExecutablePath);
            if (!File.Exists(Path.Combine(root, "index.html")))
            {
                string web = Path.Combine(root, "web");
                if (File.Exists(Path.Combine(web, "index.html"))) root = web;
            }

            if (!File.Exists(Path.Combine(root, "index.html")))
            {
                MessageBox.Show("没有找到 index.html。\n请把本程序放在琉璃音乐文件夹里再运行。", "琉璃音乐");
                return;
            }

            int port = 5173;
            string url = "http://127.0.0.1:" + port + "/index.html";
            bool noOpen = Array.IndexOf(args, "-NoOpen") > -1;
            bool headless = Array.IndexOf(args, "-Headless") > -1;

            MiniServer server = new MiniServer(root, port);
            try
            {
                server.Start();
            }
            catch (SocketException)
            {
                if (!noOpen) { try { Process.Start(url); } catch { } }
                if (!headless) MessageBox.Show("检测到 5173 端口已有琉璃音乐在运行，已直接打开浏览器。", "琉璃音乐");
                return;
            }

            if (headless)
            {
                Console.WriteLine("Liquid Music running at " + url);
                Thread.Sleep(Timeout.Infinite);
                return;
            }

            Application.Run(new LauncherForm(root, url, server, !noOpen));
        }
    }
}
