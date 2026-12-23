using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.IO.Pipes;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

namespace CsepVirtualDesktop
{
    internal static class InSessionWorker
    {
        private const int INPUT_MOUSE = 0;
        private const int INPUT_KEYBOARD = 1;
        private const uint MOUSEEVENTF_MOVE = 0x0001;
        private const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
        private const uint MOUSEEVENTF_LEFTUP = 0x0004;
        private const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
        private const uint MOUSEEVENTF_RIGHTUP = 0x0010;
        private const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
        private const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
        private const uint MOUSEEVENTF_WHEEL = 0x0800;
        private const uint MOUSEEVENTF_HWHEEL = 0x01000;
        private const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;
        private const uint MOUSEEVENTF_ABSOLUTE = 0x8000;
        private const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
        private const uint KEYEVENTF_KEYUP = 0x0002;
        private const uint KEYEVENTF_UNICODE = 0x0004;
        private const int CURSOR_SHOWING = 0x00000001;
        private const uint DI_NORMAL = 0x0003;

        [StructLayout(LayoutKind.Sequential)]
        private struct INPUT
        {
            public int type;
            public INPUTUNION u;
        }

        [StructLayout(LayoutKind.Explicit)]
        private struct INPUTUNION
        {
            [FieldOffset(0)] public MOUSEINPUT mi;
            [FieldOffset(0)] public KEYBDINPUT ki;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct MOUSEINPUT
        {
            public int dx;
            public int dy;
            public int mouseData;
            public uint dwFlags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct KEYBDINPUT
        {
            public ushort wVk;
            public ushort wScan;
            public uint dwFlags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct POINT
        {
            public int x;
            public int y;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct CURSORINFO
        {
            public int cbSize;
            public int flags;
            public IntPtr hCursor;
            public POINT ptScreenPos;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct ICONINFO
        {
            public bool fIcon;
            public int xHotspot;
            public int yHotspot;
            public IntPtr hbmMask;
            public IntPtr hbmColor;
        }

        [DllImport("user32.dll", SetLastError = true)]
        private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

        [DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool GetCursorInfo(ref CURSORINFO pci);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool GetIconInfo(IntPtr hIcon, out ICONINFO piconinfo);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool DrawIconEx(
            IntPtr hdc, int xLeft, int yTop, IntPtr hIcon,
            int cxWidth, int cyWidth, uint istepIfAniCur, IntPtr hbrFlickerFreeDraw, uint diFlags);

        [DllImport("gdi32.dll", SetLastError = true)]
        private static extern bool DeleteObject(IntPtr hObject);

        [DllImport("user32.dll")]
        private static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll")]
        private static extern bool IsIconic(IntPtr hWnd);

        private const int SW_RESTORE = 9;

        private sealed class CaptureScratch : IDisposable
        {
            public Bitmap CaptureBitmap;
            public Bitmap ResizeBitmap;
            public readonly MemoryStream JpegStream = new MemoryStream(256 * 1024);
            public byte[] HashRowBuffer;

            public Bitmap EnsureCapture(int w, int h)
            {
                if (CaptureBitmap == null || CaptureBitmap.Width != w || CaptureBitmap.Height != h)
                {
                    if (CaptureBitmap != null) CaptureBitmap.Dispose();
                    CaptureBitmap = new Bitmap(w, h, PixelFormat.Format24bppRgb);
                }
                return CaptureBitmap;
            }

            public Bitmap EnsureResize(int w, int h)
            {
                if (ResizeBitmap == null || ResizeBitmap.Width != w || ResizeBitmap.Height != h)
                {
                    if (ResizeBitmap != null) ResizeBitmap.Dispose();
                    ResizeBitmap = new Bitmap(w, h, PixelFormat.Format24bppRgb);
                }
                return ResizeBitmap;
            }

            public byte[] EnsureRowBuffer(int stride)
            {
                if (HashRowBuffer == null || HashRowBuffer.Length < stride)
                {
                    HashRowBuffer = new byte[stride];
                }
                return HashRowBuffer;
            }

            public void Dispose()
            {
                if (CaptureBitmap != null) { CaptureBitmap.Dispose(); CaptureBitmap = null; }
                if (ResizeBitmap != null) { ResizeBitmap.Dispose(); ResizeBitmap = null; }
                JpegStream.Dispose();
            }
        }

        private static readonly ImageCodecInfo CachedJpegCodec = FindJpegCodec();
        private static readonly object InputExecLock = new object();
        private static readonly object StreamControlLock = new object();
        private static readonly AutoResetEvent StreamWakeEvent = new AutoResetEvent(false);

        private static volatile bool _shuttingDown;
        private static volatile int _streamGeneration;
        private static Thread _streamThread;
        private static TcpClient _streamTcp;

        private static volatile int _lastCursorX = 640;
        private static volatile int _lastCursorY = 400;

        private static ImageCodecInfo FindJpegCodec()
        {
            foreach (var codec in ImageCodecInfo.GetImageEncoders())
            {
                if (codec.MimeType == "image/jpeg") return codec;
            }
            return null;
        }

        public static int Run(string pipeName, string token)
        {
            try { SetProcessDPIAware(); } catch { }
            _shuttingDown = false;

            // Dedicated high-priority input & stream-control pipe thread so mouse/keyboard never wait on screenshots.
            var inputThread = new Thread(() => RunFastInputPipe(pipeName + "-in", token))
            {
                IsBackground = true,
                Priority = ThreadPriority.AboveNormal
            };
            inputThread.Start();

            try
            {
                using (var rpcScratch = new CaptureScratch())
                using (var client = new NamedPipeClientStream(".", pipeName, PipeDirection.InOut, PipeOptions.None))
                {
                    client.Connect(8000);
                    var utf8 = new UTF8Encoding(false);
                    using (var reader = new StreamReader(client, utf8, false, 65536, true))
                    using (var writer = new StreamWriter(client, utf8, 65536, true) { AutoFlush = true })
                    {
                        var bounds = GetPrimaryBounds();
                        writer.WriteLine(JsonWire.Serialize(new Dictionary<string, object>
                        {
                            { "type", "hello" },
                            { "token", token },
                            { "width", bounds.Width },
                            { "height", bounds.Height },
                            { "sessionId", Process.GetCurrentProcess().SessionId }
                        }));

                        string line;
                        while ((line = reader.ReadLine()) != null)
                        {
                            var req = JsonWire.ParseObject(line);
                            if (req == null) continue;
                            string id = JsonWire.GetString(req, "id");
                            string cmd = JsonWire.GetString(req, "cmd");
                            if (cmd == "shutdown")
                            {
                                writer.WriteLine("{\"id\":\"" + EscapeJson(id) + "\",\"ok\":true}");
                                break;
                            }

                            try
                            {
                                if (cmd == "screenshot")
                                {
                                    var screenBounds = GetPrimaryBounds();
                                    int targetW = JsonWire.GetInt(req, "width", screenBounds.Width);
                                    int targetH = JsonWire.GetInt(req, "height", screenBounds.Height);
                                    long quality = Clamp(JsonWire.GetInt(req, "quality", 78), 35, 95);
                                    string knownHash = JsonWire.GetString(req, "knownHash", "");
                                    writer.WriteLine(CaptureScreenJson(rpcScratch, id, screenBounds, targetW, targetH, quality, knownHash));
                                }
                                else if (cmd == "action")
                                {
                                    var screenBounds = GetPrimaryBounds();
                                    var actionObj = req.ContainsKey("action") ? req["action"] as Dictionary<string, object> : null;
                                    if (actionObj == null) throw new InvalidOperationException("Missing action payload.");
                                    lock (InputExecLock)
                                    {
                                        ExecuteAction(actionObj, screenBounds);
                                    }
                                    StreamWakeEvent.Set();
                                    writer.WriteLine("{\"id\":\"" + EscapeJson(id) + "\",\"ok\":true,\"data\":{\"cursorX\":" + _lastCursorX + ",\"cursorY\":" + _lastCursorY + "}}");
                                }
                                else
                                {
                                    throw new InvalidOperationException("Unknown worker command: " + cmd);
                                }
                            }
                            catch (Exception ex)
                            {
                                writer.WriteLine(JsonWire.Serialize(new Dictionary<string, object>
                                {
                                    { "id", id },
                                    { "ok", false },
                                    { "error", ex.Message }
                                }));
                            }
                        }
                    }
                }
            }
            catch (TimeoutException)
            {
                // Host pipe already claimed or closed.
            }
            catch (IOException)
            {
                // Host closed the pipe during shutdown.
            }
            catch (ObjectDisposedException)
            {
                // Pipe disposed during shutdown.
            }

            _shuttingDown = true;
            StopFrameStream();
            return 0;
        }

        private static void RunFastInputPipe(string inputPipeName, string token)
        {
            try
            {
                using (var client = new NamedPipeClientStream(".", inputPipeName, PipeDirection.InOut, PipeOptions.None))
                {
                    client.Connect(15000);
                    var utf8 = new UTF8Encoding(false);
                    using (var reader = new StreamReader(client, utf8, false, 16384, true))
                    using (var writer = new StreamWriter(client, utf8, 4096, true) { AutoFlush = true })
                    {
                        writer.WriteLine(JsonWire.Serialize(new Dictionary<string, object>
                        {
                            { "type", "hello_in" },
                            { "token", token }
                        }));

                        string line;
                        while (!_shuttingDown && (line = reader.ReadLine()) != null)
                        {
                            var req = JsonWire.ParseObject(line);
                            if (req == null) continue;
                            string cmd = JsonWire.GetString(req, "cmd");
                            if (cmd == "fast_input")
                            {
                                var actionObj = req.ContainsKey("action") ? req["action"] as Dictionary<string, object> : null;
                                if (actionObj == null) continue;
                                try
                                {
                                    var bounds = GetPrimaryBounds();
                                    lock (InputExecLock)
                                    {
                                        ExecuteAction(actionObj, bounds);
                                    }
                                    StreamWakeEvent.Set();
                                }
                                catch { }
                            }
                            else if (cmd == "stream_start")
                            {
                                int port = JsonWire.GetInt(req, "port", 0);
                                string streamToken = JsonWire.GetString(req, "token", "");
                                int fps = Clamp(JsonWire.GetInt(req, "fps", 30), 5, 60);
                                long quality = Clamp(JsonWire.GetInt(req, "quality", 62), 35, 92);
                                int targetW = JsonWire.GetInt(req, "width", 1280);
                                int targetH = JsonWire.GetInt(req, "height", 800);
                                if (port > 0 && !string.IsNullOrEmpty(streamToken))
                                {
                                    StartFrameStream(port, streamToken, fps, quality, targetW, targetH);
                                }
                            }
                            else if (cmd == "stream_stop")
                            {
                                StopFrameStream();
                            }
                            else if (cmd == "shutdown")
                            {
                                break;
                            }
                        }
                    }
                }
            }
            catch { }
        }

        private static void StartFrameStream(int port, string streamToken, int fps, long quality, int targetW, int targetH)
        {
            lock (StreamControlLock)
            {
                int gen = ++_streamGeneration;
                CloseStreamSocketLocked();
                _streamThread = new Thread(() => RunFrameStreamLoop(gen, port, streamToken, fps, quality, targetW, targetH))
                {
                    IsBackground = true
                };
                _streamThread.Start();
            }
        }

        private static void StopFrameStream()
        {
            lock (StreamControlLock)
            {
                _streamGeneration++;
                CloseStreamSocketLocked();
            }
            StreamWakeEvent.Set();
        }

        private static void CloseStreamSocketLocked()
        {
            var tcp = _streamTcp;
            _streamTcp = null;
            if (tcp != null)
            {
                try { tcp.Close(); } catch { }
            }
        }

        private static void RunFrameStreamLoop(int generation, int port, string streamToken, int fps, long quality, int targetW, int targetH)
        {
            int intervalMs = Math.Max(16, 1000 / Math.Max(1, fps));
            var header = new byte[8];
            var sw = new Stopwatch();

            using (var scratch = new CaptureScratch())
            {
                for (int connectAttempt = 0; connectAttempt < 4 && !_shuttingDown && generation == _streamGeneration; connectAttempt++)
                {
                    TcpClient tcp = null;
                    string lastHash = null;
                    try
                    {
                        tcp = new TcpClient();
                        tcp.NoDelay = true;
                        tcp.SendBufferSize = 256 * 1024;
                        tcp.Connect("127.0.0.1", port);
                        lock (StreamControlLock)
                        {
                            if (_shuttingDown || generation != _streamGeneration)
                            {
                                tcp.Close();
                                return;
                            }
                            _streamTcp = tcp;
                        }

                        NetworkStream net = tcp.GetStream();
                        byte[] authBytes = Encoding.UTF8.GetBytes(streamToken + "\n");
                        net.Write(authBytes, 0, authBytes.Length);
                        net.Flush();

                        while (!_shuttingDown && generation == _streamGeneration)
                        {
                            sw.Restart();
                            int jpegLen = 0;
                            int fw = 0;
                            int fh = 0;
                            try
                            {
                                var bounds = GetPrimaryBounds();
                                Bitmap frame = CaptureToBitmap(scratch, bounds, targetW, targetH);
                                string hash = ComputeFastBitmapHash(frame, scratch);
                                if (!string.Equals(hash, lastHash, StringComparison.Ordinal))
                                {
                                    lastHash = hash;
                                    jpegLen = EncodeJpegIntoStream(frame, quality, scratch.JpegStream);
                                    fw = frame.Width;
                                    fh = frame.Height;
                                }
                            }
                            catch
                            {
                                // Transient GDI/desktop-switch error (e.g. Winlogon -> Default desktop or UAC): retry cleanly.
                                Thread.Sleep(120);
                                continue;
                            }

                            if (jpegLen > 0)
                            {
                                header[0] = (byte)((jpegLen >> 24) & 0xff);
                                header[1] = (byte)((jpegLen >> 16) & 0xff);
                                header[2] = (byte)((jpegLen >> 8) & 0xff);
                                header[3] = (byte)(jpegLen & 0xff);
                                header[4] = (byte)((fw >> 8) & 0xff);
                                header[5] = (byte)(fw & 0xff);
                                header[6] = (byte)((fh >> 8) & 0xff);
                                header[7] = (byte)(fh & 0xff);
                                net.Write(header, 0, 8);
                                net.Write(scratch.JpegStream.GetBuffer(), 0, jpegLen);
                            }

                            int elapsed = (int)sw.ElapsedMilliseconds;
                            int waitMs = intervalMs - elapsed;
                            if (waitMs > 2)
                            {
                                if (StreamWakeEvent.WaitOne(waitMs))
                                {
                                    // Brief coalesce after input wake-up so the UI app inside the session paints the click/move.
                                    Thread.Sleep(4);
                                }
                            }
                        }
                        return;
                    }
                    catch
                    {
                        // Retry briefly if the loopback ingest server closed transiently; exit once stream stops.
                        if (!_shuttingDown && generation == _streamGeneration && connectAttempt < 3)
                        {
                            Thread.Sleep(250);
                        }
                    }
                    finally
                    {
                        lock (StreamControlLock)
                        {
                            if (_streamTcp == tcp) _streamTcp = null;
                        }
                        if (tcp != null)
                        {
                            try { tcp.Close(); } catch { }
                        }
                    }
                }
            }
        }

        private static Rectangle GetPrimaryBounds()
        {
            return Screen.PrimaryScreen != null ? Screen.PrimaryScreen.Bounds : new Rectangle(0, 0, 1280, 800);
        }

        private static string EscapeJson(string s)
        {
            if (string.IsNullOrEmpty(s)) return "";
            return s.Replace("\\", "\\\\").Replace("\"", "\\\"");
        }

        private static Bitmap CaptureToBitmap(CaptureScratch scratch, Rectangle bounds, int targetW, int targetH)
        {
            int w = Math.Max(1, bounds.Width);
            int h = Math.Max(1, bounds.Height);
            var raw = scratch.EnsureCapture(w, h);
            using (var g = Graphics.FromImage(raw))
            {
                g.CopyFromScreen(bounds.Left, bounds.Top, 0, 0, new Size(w, h), CopyPixelOperation.SourceCopy);
                DrawNativeOrFallbackCursor(g, bounds);
            }

            if (targetW > 0 && targetH > 0 && (targetW != w || targetH != h))
            {
                var resized = scratch.EnsureResize(targetW, targetH);
                using (var rg = Graphics.FromImage(resized))
                {
                    rg.InterpolationMode = InterpolationMode.Bilinear;
                    rg.CompositingQuality = CompositingQuality.HighSpeed;
                    rg.DrawImage(raw, 0, 0, targetW, targetH);
                }
                return resized;
            }
            return raw;
        }

        private static void DrawNativeOrFallbackCursor(Graphics g, Rectangle bounds)
        {
            try
            {
                var ci = new CURSORINFO { cbSize = Marshal.SizeOf(typeof(CURSORINFO)) };
                if (GetCursorInfo(ref ci) && (ci.flags & CURSOR_SHOWING) != 0 && ci.hCursor != IntPtr.Zero)
                {
                    int cx = ci.ptScreenPos.x - bounds.Left;
                    int cy = ci.ptScreenPos.y - bounds.Top;
                    int hotX = 0;
                    int hotY = 0;
                    ICONINFO ii;
                    if (GetIconInfo(ci.hCursor, out ii))
                    {
                        hotX = ii.xHotspot;
                        hotY = ii.yHotspot;
                        if (ii.hbmMask != IntPtr.Zero) DeleteObject(ii.hbmMask);
                        if (ii.hbmColor != IntPtr.Zero) DeleteObject(ii.hbmColor);
                    }
                    IntPtr hdc = g.GetHdc();
                    try
                    {
                        if (DrawIconEx(hdc, cx - hotX, cy - hotY, ci.hCursor, 0, 0, 0, IntPtr.Zero, DI_NORMAL))
                        {
                            return;
                        }
                    }
                    finally
                    {
                        g.ReleaseHdc(hdc);
                    }
                }
            }
            catch { }

            DrawCursor(g, _lastCursorX, _lastCursorY);
        }

        private static string CaptureScreenJson(CaptureScratch scratch, string id, Rectangle bounds, int targetW, int targetH, long quality, string knownHash)
        {
            Bitmap output = null;
            Exception lastEx = null;
            for (int attempt = 0; attempt < 5; attempt++)
            {
                try
                {
                    output = CaptureToBitmap(scratch, bounds, targetW, targetH);
                    break;
                }
                catch (Exception ex)
                {
                    lastEx = ex;
                    Thread.Sleep(150);
                }
            }
            if (output == null) throw lastEx ?? new InvalidOperationException("无法截取虚拟桌面画面。");

            string frameHash = ComputeFastBitmapHash(output, scratch);
            long capturedAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            if (!string.IsNullOrEmpty(knownHash) && string.Equals(frameHash, knownHash, StringComparison.Ordinal))
            {
                return "{\"id\":\"" + EscapeJson(id) + "\",\"ok\":true,\"data\":{\"unchanged\":true,\"hash\":\"" + frameHash + "\",\"width\":" + output.Width + ",\"height\":" + output.Height + ",\"capturedAt\":" + capturedAt + "}}";
            }

            int jpegLen = EncodeJpegIntoStream(output, quality, scratch.JpegStream);
            string base64 = Convert.ToBase64String(scratch.JpegStream.GetBuffer(), 0, jpegLen);
            var sb = new StringBuilder(base64.Length + 200);
            sb.Append("{\"id\":\"").Append(EscapeJson(id))
              .Append("\",\"ok\":true,\"data\":{\"unchanged\":false,\"hash\":\"").Append(frameHash)
              .Append("\",\"width\":").Append(output.Width)
              .Append(",\"height\":").Append(output.Height)
              .Append(",\"mimeType\":\"image/jpeg\",\"data\":\"").Append(base64)
              .Append("\",\"capturedAt\":").Append(capturedAt)
              .Append("}}");
            return sb.ToString();
        }

        private static string ComputeFastBitmapHash(Bitmap bitmap, CaptureScratch scratch)
        {
            var rect = new Rectangle(0, 0, bitmap.Width, bitmap.Height);
            var data = bitmap.LockBits(rect, ImageLockMode.ReadOnly, bitmap.PixelFormat);
            try
            {
                int stride = Math.Abs(data.Stride);
                int totalBytes = stride * data.Height;
                byte[] rowBuf = scratch.EnsureRowBuffer(stride);
                ulong hash = 14695981039346656037UL;
                int rowStep = Math.Max(1, data.Height / 120);
                for (int y = 0; y < data.Height; y += rowStep)
                {
                    Marshal.Copy(IntPtr.Add(data.Scan0, y * stride), rowBuf, 0, stride);
                    for (int x = 0; x < stride; x += 6)
                    {
                        hash ^= rowBuf[x];
                        hash *= 1099511628211UL;
                    }
                }
                hash ^= (ulong)_lastCursorX;
                hash *= 1099511628211UL;
                hash ^= (ulong)_lastCursorY;
                hash *= 1099511628211UL;
                hash ^= (ulong)totalBytes;
                return hash.ToString("x16");
            }
            finally
            {
                bitmap.UnlockBits(data);
            }
        }

        private static int EncodeJpegIntoStream(Bitmap bitmap, long quality, MemoryStream stream)
        {
            stream.SetLength(0);
            if (CachedJpegCodec != null)
            {
                using (var ep = new EncoderParameters(1))
                {
                    ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, quality);
                    bitmap.Save(stream, CachedJpegCodec, ep);
                }
            }
            else
            {
                bitmap.Save(stream, ImageFormat.Jpeg);
            }
            return (int)stream.Length;
        }

        internal static byte[] EncodeJpeg(Bitmap bitmap, long quality)
        {
            using (var ms = new MemoryStream(128 * 1024))
            {
                EncodeJpegIntoStream(bitmap, quality, ms);
                return ms.ToArray();
            }
        }

        internal static void DrawCursor(Graphics g, int x, int y)
        {
            var points = new Point[]
            {
                new Point(x, y),
                new Point(x, y + 16),
                new Point(x + 4, y + 12),
                new Point(x + 8, y + 19),
                new Point(x + 10, y + 18),
                new Point(x + 6, y + 11),
                new Point(x + 12, y + 11)
            };
            g.SmoothingMode = SmoothingMode.AntiAlias;
            using (var fill = new SolidBrush(Color.White))
            using (var pen = new Pen(Color.Black, 1.5f))
            {
                g.FillPolygon(fill, points);
                g.DrawPolygon(pen, points);
            }
        }

        private static void ExecuteAction(Dictionary<string, object> action, Rectangle bounds)
        {
            string kind = JsonWire.GetString(action, "action");
            switch (kind)
            {
                case "move":
                {
                    int x = Clamp(JsonWire.GetInt(action, "x"), 0, bounds.Width - 1);
                    int y = Clamp(JsonWire.GetInt(action, "y"), 0, bounds.Height - 1);
                    MoveMouse(x, y, bounds);
                    break;
                }
                case "mouse_down":
                {
                    int x = Clamp(JsonWire.GetInt(action, "x"), 0, bounds.Width - 1);
                    int y = Clamp(JsonWire.GetInt(action, "y"), 0, bounds.Height - 1);
                    string button = JsonWire.GetString(action, "button", "left");
                    MoveMouse(x, y, bounds);
                    SendMouseButton(button, true);
                    break;
                }
                case "mouse_up":
                {
                    int x = Clamp(JsonWire.GetInt(action, "x"), 0, bounds.Width - 1);
                    int y = Clamp(JsonWire.GetInt(action, "y"), 0, bounds.Height - 1);
                    string button = JsonWire.GetString(action, "button", "left");
                    MoveMouse(x, y, bounds);
                    SendMouseButton(button, false);
                    break;
                }
                case "click":
                {
                    int x = Clamp(JsonWire.GetInt(action, "x"), 0, bounds.Width - 1);
                    int y = Clamp(JsonWire.GetInt(action, "y"), 0, bounds.Height - 1);
                    string button = JsonWire.GetString(action, "button", "left");
                    MoveMouse(x, y, bounds);
                    ClickMouse(button);
                    break;
                }
                case "double_click":
                {
                    int x = Clamp(JsonWire.GetInt(action, "x"), 0, bounds.Width - 1);
                    int y = Clamp(JsonWire.GetInt(action, "y"), 0, bounds.Height - 1);
                    MoveMouse(x, y, bounds);
                    ClickMouse("left");
                    Thread.Sleep(35);
                    ClickMouse("left");
                    break;
                }
                case "right_click":
                {
                    int x = Clamp(JsonWire.GetInt(action, "x"), 0, bounds.Width - 1);
                    int y = Clamp(JsonWire.GetInt(action, "y"), 0, bounds.Height - 1);
                    MoveMouse(x, y, bounds);
                    ClickMouse("right");
                    break;
                }
                case "drag":
                {
                    int fx = Clamp(JsonWire.GetInt(action, "fromX"), 0, bounds.Width - 1);
                    int fy = Clamp(JsonWire.GetInt(action, "fromY"), 0, bounds.Height - 1);
                    int tx = Clamp(JsonWire.GetInt(action, "toX"), 0, bounds.Width - 1);
                    int ty = Clamp(JsonWire.GetInt(action, "toY"), 0, bounds.Height - 1);
                    MoveMouse(fx, fy, bounds);
                    SendMouseFlag(MOUSEEVENTF_LEFTDOWN, 0);
                    Thread.Sleep(20);
                    const int steps = 8;
                    for (int i = 1; i <= steps; i++)
                    {
                        int ix = fx + ((tx - fx) * i) / steps;
                        int iy = fy + ((ty - fy) * i) / steps;
                        MoveMouse(ix, iy, bounds);
                        Thread.Sleep(10);
                    }
                    SendMouseFlag(MOUSEEVENTF_LEFTUP, 0);
                    break;
                }
                case "scroll":
                {
                    int x = Clamp(JsonWire.GetInt(action, "x"), 0, bounds.Width - 1);
                    int y = Clamp(JsonWire.GetInt(action, "y"), 0, bounds.Height - 1);
                    int deltaY = JsonWire.GetInt(action, "deltaY", 0);
                    int deltaX = JsonWire.GetInt(action, "deltaX", 0);
                    MoveMouse(x, y, bounds);
                    if (deltaY != 0)
                    {
                        // Map DOM wheel delta (~100/notch) to Win32 WHEEL_DELTA (120/notch).
                        int scaledY = -(int)Math.Round(deltaY * 1.2);
                        if (scaledY == 0) scaledY = deltaY > 0 ? -30 : 30;
                        SendMouseFlag(MOUSEEVENTF_WHEEL, scaledY);
                    }
                    if (deltaX != 0)
                    {
                        int scaledX = (int)Math.Round(deltaX * 1.2);
                        if (scaledX == 0) scaledX = deltaX > 0 ? 30 : -30;
                        SendMouseFlag(MOUSEEVENTF_HWHEEL, scaledX);
                    }
                    break;
                }
                case "type_text":
                {
                    string text = JsonWire.GetString(action, "text");
                    TypeUnicodeText(text);
                    break;
                }
                case "press_key":
                {
                    string key = JsonWire.GetString(action, "key");
                    PressHotkey(new List<string> { key });
                    break;
                }
                case "hotkey":
                {
                    var keys = JsonWire.GetStringList(action, "keys");
                    if (keys.Count == 0) throw new InvalidOperationException("Hotkey list is empty.");
                    PressHotkey(keys);
                    break;
                }
                case "launch_app":
                {
                    string target = JsonWire.GetString(action, "target");
                    var args = JsonWire.GetStringList(action, "args");
                    LaunchApp(target, args);
                    break;
                }
                case "wait":
                {
                    int ms = Clamp(JsonWire.GetInt(action, "ms", 500), 50, 10000);
                    Thread.Sleep(ms);
                    break;
                }
                default:
                    throw new InvalidOperationException("Unsupported action: " + kind);
            }
        }

        private static void MoveMouse(int x, int y, Rectangle bounds)
        {
            _lastCursorX = x;
            _lastCursorY = y;
            int w = Math.Max(1, bounds.Width - 1);
            int h = Math.Max(1, bounds.Height - 1);
            int absX = (int)Math.Round((double)x * 65535.0 / w);
            int absY = (int)Math.Round((double)y * 65535.0 / h);
            var inputs = new INPUT[1];
            inputs[0].type = INPUT_MOUSE;
            inputs[0].u.mi.dx = absX;
            inputs[0].u.mi.dy = absY;
            inputs[0].u.mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
            SendInput(1, inputs, Marshal.SizeOf(typeof(INPUT)));
        }

        private static void SendMouseButton(string button, bool down)
        {
            uint flag;
            if (button == "right") flag = down ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_RIGHTUP;
            else if (button == "middle") flag = down ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_MIDDLEUP;
            else flag = down ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP;
            SendMouseFlag(flag, 0);
        }

        private static void ClickMouse(string button)
        {
            uint down = MOUSEEVENTF_LEFTDOWN;
            uint up = MOUSEEVENTF_LEFTUP;
            if (button == "right") { down = MOUSEEVENTF_RIGHTDOWN; up = MOUSEEVENTF_RIGHTUP; }
            else if (button == "middle") { down = MOUSEEVENTF_MIDDLEDOWN; up = MOUSEEVENTF_MIDDLEUP; }
            var inputs = new INPUT[2];
            inputs[0].type = INPUT_MOUSE;
            inputs[0].u.mi.dwFlags = down;
            inputs[1].type = INPUT_MOUSE;
            inputs[1].u.mi.dwFlags = up;
            SendInput(2, inputs, Marshal.SizeOf(typeof(INPUT)));
        }

        private static void SendMouseFlag(uint flag, int mouseData)
        {
            var inputs = new INPUT[1];
            inputs[0].type = INPUT_MOUSE;
            inputs[0].u.mi.mouseData = mouseData;
            inputs[0].u.mi.dwFlags = flag;
            SendInput(1, inputs, Marshal.SizeOf(typeof(INPUT)));
        }

        private static void TypeUnicodeText(string text)
        {
            if (string.IsNullOrEmpty(text)) return;
            var list = new List<INPUT>(text.Length * 2);
            foreach (char ch in text)
            {
                if (ch == '\r') continue;
                if (ch == '\n')
                {
                    AddVk(list, 0x0D, false);
                    AddVk(list, 0x0D, true);
                    continue;
                }
                var down = new INPUT { type = INPUT_KEYBOARD };
                down.u.ki.wScan = ch;
                down.u.ki.dwFlags = KEYEVENTF_UNICODE;
                var up = new INPUT { type = INPUT_KEYBOARD };
                up.u.ki.wScan = ch;
                up.u.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
                list.Add(down);
                list.Add(up);
            }
            if (list.Count > 0)
            {
                SendInput((uint)list.Count, list.ToArray(), Marshal.SizeOf(typeof(INPUT)));
            }
        }

        private static void PressHotkey(List<string> keys)
        {
            var vks = new List<ushort>(keys.Count);
            foreach (string raw in keys)
            {
                ushort vk = ResolveVirtualKey(raw);
                if (vk == 0) throw new InvalidOperationException("Unsupported key: " + raw);
                vks.Add(vk);
            }
            var list = new List<INPUT>(vks.Count * 2);
            foreach (ushort vk in vks) AddVk(list, vk, false);
            for (int i = vks.Count - 1; i >= 0; i--) AddVk(list, vks[i], true);
            SendInput((uint)list.Count, list.ToArray(), Marshal.SizeOf(typeof(INPUT)));
        }

        private static void AddVk(List<INPUT> list, ushort vk, bool keyUp)
        {
            uint flags = keyUp ? KEYEVENTF_KEYUP : 0;
            if (IsExtendedVk(vk)) flags |= KEYEVENTF_EXTENDEDKEY;
            var input = new INPUT { type = INPUT_KEYBOARD };
            input.u.ki.wVk = vk;
            input.u.ki.dwFlags = flags;
            list.Add(input);
        }

        private static bool IsExtendedVk(ushort vk)
        {
            return vk == 0x21 || vk == 0x22 || vk == 0x23 || vk == 0x24 ||
                   vk == 0x25 || vk == 0x26 || vk == 0x27 || vk == 0x28 ||
                   vk == 0x2D || vk == 0x2E || vk == 0x5B || vk == 0x5C;
        }

        internal static ushort ResolveVirtualKey(string raw)
        {
            if (string.IsNullOrWhiteSpace(raw)) return 0;
            string k = raw.Trim().ToLowerInvariant();
            if (k.Length == 1)
            {
                char c = k[0];
                if (c >= 'a' && c <= 'z') return (ushort)(0x41 + (c - 'a'));
                if (c >= '0' && c <= '9') return (ushort)(0x30 + (c - '0'));
                if (c == ' ') return 0x20;
            }
            switch (k)
            {
                case "enter": case "return": return 0x0D;
                case "tab": return 0x09;
                case "escape": case "esc": return 0x1B;
                case "backspace": return 0x08;
                case "delete": case "del": return 0x2E;
                case "insert": return 0x2D;
                case "space": return 0x20;
                case "home": return 0x24;
                case "end": return 0x23;
                case "pageup": case "page_up": return 0x21;
                case "pagedown": case "page_down": return 0x22;
                case "up": case "arrowup": return 0x26;
                case "down": case "arrowdown": return 0x28;
                case "left": case "arrowleft": return 0x25;
                case "right": case "arrowright": return 0x27;
                case "ctrl": case "control": return 0x11;
                case "alt": case "option": return 0x12;
                case "shift": return 0x10;
                case "win": case "meta": case "cmd": case "command": case "super": return 0x5B;
                case "f1": return 0x70;
                case "f2": return 0x71;
                case "f3": return 0x72;
                case "f4": return 0x73;
                case "f5": return 0x74;
                case "f6": return 0x75;
                case "f7": return 0x76;
                case "f8": return 0x77;
                case "f9": return 0x78;
                case "f10": return 0x79;
                case "f11": return 0x7A;
                case "f12": return 0x7B;
                default: return 0;
            }
        }

        private static string GetIsolatedProfilesRoot()
        {
            string root = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "CSEP-VirtualDesktop",
                "profiles");
            Directory.CreateDirectory(root);
            return root;
        }

        private static string EnsureProfileDir(string name)
        {
            string safe = SanitizeProfileName(name);
            string dir = Path.Combine(GetIsolatedProfilesRoot(), safe);
            Directory.CreateDirectory(dir);
            return dir;
        }

        private static string SanitizeProfileName(string raw)
        {
            if (string.IsNullOrWhiteSpace(raw)) return "app";
            var sb = new StringBuilder(raw.Length);
            foreach (char ch in raw.ToLowerInvariant())
            {
                if ((ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9') || ch == '-' || ch == '_') sb.Append(ch);
                else sb.Append('_');
            }
            string result = sb.ToString().Trim('_');
            return string.IsNullOrEmpty(result) ? "app" : result;
        }

        private static bool HasArgPrefix(List<string> argList, string prefix)
        {
            return argList.Exists(a => !string.IsNullOrEmpty(a) && a.StartsWith(prefix, StringComparison.OrdinalIgnoreCase));
        }

        private static bool HasArgExact(List<string> argList, string value)
        {
            return argList.Exists(a => string.Equals(a, value, StringComparison.OrdinalIgnoreCase));
        }

        private static void InjectChromiumIsolationArgs(List<string> argList, string profileName)
        {
            if (!HasArgPrefix(argList, "--user-data-dir"))
            {
                string profileDir = EnsureProfileDir(profileName);
                argList.Insert(0, "--user-data-dir=" + profileDir);
            }
            if (!HasArgExact(argList, "--no-first-run")) argList.Insert(1, "--no-first-run");
            if (!HasArgExact(argList, "--no-default-browser-check")) argList.Insert(2, "--no-default-browser-check");
            if (!HasArgExact(argList, "--disable-background-mode")) argList.Insert(3, "--disable-background-mode");
            if (!HasArgExact(argList, "--new-window")) argList.Insert(4, "--new-window");
        }

        private static bool IsChromiumOrElectronExe(string exePath)
        {
            if (string.IsNullOrEmpty(exePath) || !File.Exists(exePath)) return false;
            try
            {
                string dir = Path.GetDirectoryName(exePath);
                if (string.IsNullOrEmpty(dir)) return false;
                if (File.Exists(Path.Combine(dir, "chrome_elf.dll"))) return true;
                if (File.Exists(Path.Combine(dir, "libcef.dll"))) return true;
                if (File.Exists(Path.Combine(dir, "resources", "app.asar"))) return true;
                if (File.Exists(Path.Combine(dir, "resources", "electron.asar"))) return true;
            }
            catch { }
            return false;
        }

        private static string ResolveShortcutTarget(string lnkPath, out string shortcutArgs)
        {
            shortcutArgs = "";
            try
            {
                Type shellType = Type.GetTypeFromProgID("WScript.Shell");
                if (shellType == null) return lnkPath;
                dynamic shell = Activator.CreateInstance(shellType);
                try
                {
                    dynamic sc = shell.CreateShortcut(lnkPath);
                    string targetPath = sc.TargetPath as string;
                    shortcutArgs = sc.Arguments as string ?? "";
                    if (!string.IsNullOrEmpty(targetPath) && File.Exists(targetPath))
                    {
                        return targetPath;
                    }
                }
                finally
                {
                    try { Marshal.ReleaseComObject(shell); } catch { }
                }
            }
            catch { }
            return lnkPath;
        }

        private static string FindShortcutByName(string query)
        {
            if (string.IsNullOrWhiteSpace(query) || query.IndexOfAny(new[] { '\\', '/', ':' }) >= 0) return null;
            string needle = query.Trim();
            if (needle.EndsWith(".lnk", StringComparison.OrdinalIgnoreCase))
            {
                needle = needle.Substring(0, needle.Length - 4);
            }
            if (needle.EndsWith(".exe", StringComparison.OrdinalIgnoreCase))
            {
                needle = needle.Substring(0, needle.Length - 4);
            }
            if (string.IsNullOrEmpty(needle)) return null;

            string[] roots =
            {
                Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory),
                Environment.GetFolderPath(Environment.SpecialFolder.CommonDesktopDirectory),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.StartMenu), "Programs"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonStartMenu), "Programs")
            };

            string partialMatch = null;
            foreach (string root in roots)
            {
                if (string.IsNullOrEmpty(root) || !Directory.Exists(root)) continue;
                try
                {
                    foreach (string lnk in Directory.EnumerateFiles(root, "*.lnk", SearchOption.AllDirectories))
                    {
                        string name = Path.GetFileNameWithoutExtension(lnk);
                        if (string.Equals(name, needle, StringComparison.OrdinalIgnoreCase))
                        {
                            return lnk;
                        }
                        if (partialMatch == null && name.IndexOf(needle, StringComparison.OrdinalIgnoreCase) >= 0)
                        {
                            partialMatch = lnk;
                        }
                    }
                }
                catch { }
            }
            return partialMatch;
        }

        private static string LookupAppPathRegistry(string exeName)
        {
            string subKey = @"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\" + exeName;
            RegistryKey[] roots = { Registry.CurrentUser, Registry.LocalMachine };
            foreach (var root in roots)
            {
                try
                {
                    using (var key = root.OpenSubKey(subKey))
                    {
                        if (key == null) continue;
                        string val = key.GetValue("") as string;
                        if (string.IsNullOrWhiteSpace(val)) continue;
                        val = val.Trim().Trim('"');
                        if (File.Exists(val)) return val;
                    }
                }
                catch { }
            }
            return null;
        }

        private static string LookupOnPath(string exeName)
        {
            try
            {
                string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
                foreach (string entry in pathEnv.Split(';'))
                {
                    string dir = entry.Trim().Trim('"');
                    if (string.IsNullOrEmpty(dir)) continue;
                    string candidate = Path.Combine(dir, exeName);
                    if (File.Exists(candidate)) return candidate;
                }
            }
            catch { }
            return null;
        }

        private static int CountProcessesInSession(string procName, int sessionId)
        {
            if (string.IsNullOrEmpty(procName)) return 0;
            int count = 0;
            try
            {
                foreach (var p in Process.GetProcessesByName(procName))
                {
                    try
                    {
                        if (p.SessionId == sessionId) count++;
                    }
                    catch { }
                    finally { try { p.Dispose(); } catch { } }
                }
            }
            catch { }
            return count;
        }

        private static bool HasProcessInOtherSession(string procName, int currentSessionId)
        {
            if (string.IsNullOrEmpty(procName)) return false;
            try
            {
                foreach (var p in Process.GetProcessesByName(procName))
                {
                    try
                    {
                        if (p.SessionId != currentSessionId && p.SessionId > 0) return true;
                    }
                    catch { }
                    finally { try { p.Dispose(); } catch { } }
                }
            }
            catch { }
            return false;
        }

        private static void TryFocusSessionProcessWindow(string procName, int currentSessionId, Process startedProc)
        {
            try
            {
                if (startedProc != null && !startedProc.HasExited)
                {
                    startedProc.Refresh();
                    IntPtr h = startedProc.MainWindowHandle;
                    if (h != IntPtr.Zero)
                    {
                        if (IsIconic(h)) ShowWindow(h, SW_RESTORE);
                        SetForegroundWindow(h);
                        return;
                    }
                }
                if (string.IsNullOrEmpty(procName)) return;
                foreach (var p in Process.GetProcessesByName(procName))
                {
                    try
                    {
                        if (p.SessionId == currentSessionId && p.MainWindowHandle != IntPtr.Zero)
                        {
                            IntPtr h = p.MainWindowHandle;
                            if (IsIconic(h)) ShowWindow(h, SW_RESTORE);
                            SetForegroundWindow(h);
                            return;
                        }
                    }
                    catch { }
                    finally { try { p.Dispose(); } catch { } }
                }
            }
            catch { }
        }

        private static void LaunchApp(string target, List<string> args)
        {
            string normalized = (target ?? "").Trim().Trim('"');
            if (string.IsNullOrEmpty(normalized)) throw new InvalidOperationException("请指定要打开的应用名称或网址。");
            string lower = normalized.ToLowerInvariant();
            string fileName = normalized;
            var argList = new List<string>(args ?? new List<string>());

            // 1. Route URLs into an isolated browser profile instead of ShellExecute (which collides with Session 5's default browser).
            if (lower.StartsWith("http://", StringComparison.Ordinal) || lower.StartsWith("https://", StringComparison.Ordinal))
            {
                argList.Add(normalized);
                string browser = FindChromeExecutable() ?? FindEdgeExecutable();
                if (browser == null) throw new InvalidOperationException("本机未找到 Chrome 或 Edge 浏览器。");
                fileName = browser;
                string profileName = Path.GetFileNameWithoutExtension(browser).ToLowerInvariant();
                InjectChromiumIsolationArgs(argList, profileName);
            }
            else
            {
                // Resolve .lnk shortcuts so we can detect the underlying executable and apply isolation flags.
                if (lower.EndsWith(".lnk", StringComparison.Ordinal) && File.Exists(fileName))
                {
                    string scArgs;
                    fileName = ResolveShortcutTarget(fileName, out scArgs);
                    if (!string.IsNullOrEmpty(scArgs) && argList.Count == 0)
                    {
                        argList.Add(scArgs);
                    }
                    lower = fileName.ToLowerInvariant();
                }

                string baseName = Path.GetFileName(lower);
                if (lower == "chrome" || lower == "google chrome" || lower == "browser" || lower == "浏览器" || baseName == "chrome.exe")
                {
                    string chrome = File.Exists(fileName) ? fileName : (FindChromeExecutable() ?? FindEdgeExecutable());
                    if (chrome == null) throw new InvalidOperationException("本机未找到 Chrome 或 Edge 浏览器。");
                    fileName = chrome;
                    string profileName = Path.GetFileNameWithoutExtension(chrome).ToLowerInvariant();
                    InjectChromiumIsolationArgs(argList, profileName);
                }
                else if (lower == "edge" || lower == "msedge" || lower == "microsoft edge" || baseName == "msedge.exe")
                {
                    string edge = File.Exists(fileName) ? fileName : FindEdgeExecutable();
                    if (edge == null) throw new InvalidOperationException("本机未找到 Microsoft Edge 浏览器。");
                    fileName = edge;
                    InjectChromiumIsolationArgs(argList, "msedge");
                }
                else if (lower == "firefox" || lower == "mozilla firefox" || baseName == "firefox.exe")
                {
                    string ff = File.Exists(fileName) ? fileName : FindFirefoxExecutable();
                    if (ff != null)
                    {
                        fileName = ff;
                        if (!HasArgExact(argList, "-no-remote")) argList.Insert(0, "-no-remote");
                        if (!HasArgExact(argList, "-profile"))
                        {
                            argList.Insert(1, "-profile");
                            argList.Insert(2, EnsureProfileDir("firefox"));
                        }
                    }
                }
                else if (lower == "code" || lower == "vscode" || lower == "visual studio code" || baseName == "code.exe")
                {
                    string code = File.Exists(fileName) ? fileName : FindVsCodeExecutable();
                    if (code != null)
                    {
                        fileName = code;
                        if (!HasArgPrefix(argList, "--user-data-dir"))
                        {
                            argList.Insert(0, "--user-data-dir=" + EnsureProfileDir("vscode"));
                        }
                        if (!HasArgExact(argList, "--new-window")) argList.Add("--new-window");
                    }
                }
                else if (lower == "explorer" || lower == "文件管理器" || lower == "资源管理器" || baseName == "explorer.exe")
                {
                    fileName = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), "explorer.exe");
                }
                else if (lower == "notepad" || lower == "记事本" || baseName == "notepad.exe")
                {
                    fileName = Path.Combine(Environment.SystemDirectory, "notepad.exe");
                }
                else if (lower == "excel" || baseName == "excel.exe")
                {
                    string excel = File.Exists(fileName) ? fileName : LookupAppPathRegistry("excel.exe");
                    if (excel != null)
                    {
                        fileName = excel;
                        if (!HasArgExact(argList, "/x")) argList.Insert(0, "/x");
                    }
                }
                else if (lower == "word" || lower == "winword" || baseName == "winword.exe")
                {
                    string word = File.Exists(fileName) ? fileName : LookupAppPathRegistry("winword.exe");
                    if (word != null)
                    {
                        fileName = word;
                        if (!HasArgExact(argList, "/w")) argList.Insert(0, "/w");
                    }
                }
                else
                {
                    // Try App Paths registry, PATH, and Desktop/Start Menu shortcuts for arbitrary app names.
                    if (!File.Exists(fileName))
                    {
                        string withExe = lower.EndsWith(".exe", StringComparison.Ordinal) ? normalized : (normalized + ".exe");
                        string found = LookupAppPathRegistry(withExe) ?? LookupOnPath(withExe);
                        if (found != null)
                        {
                            fileName = found;
                        }
                        else
                        {
                            string lnk = FindShortcutByName(normalized);
                            if (lnk != null)
                            {
                                string scArgs;
                                fileName = ResolveShortcutTarget(lnk, out scArgs);
                                if (!string.IsNullOrEmpty(scArgs) && argList.Count == 0)
                                {
                                    argList.Add(scArgs);
                                }
                            }
                        }
                    }
                    // Automatically isolate any Electron / CEF / Chromium desktop app so it bypasses Session 5's SingletonLock.
                    if (File.Exists(fileName) && IsChromiumOrElectronExe(fileName) && !HasArgPrefix(argList, "--user-data-dir"))
                    {
                        string appProfile = Path.GetFileNameWithoutExtension(fileName);
                        argList.Insert(0, "--user-data-dir=" + EnsureProfileDir(appProfile));
                    }
                }
            }

            int currentSessionId = Process.GetCurrentProcess().SessionId;
            string procName = fileName.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)
                ? Path.GetFileNameWithoutExtension(fileName)
                : "";
            bool runningInOtherSession = !string.IsNullOrEmpty(procName) && HasProcessInOtherSession(procName, currentSessionId);
            int beforeInThisSession = !string.IsNullOrEmpty(procName) ? CountProcessesInSession(procName, currentSessionId) : 0;

            bool directExe = File.Exists(fileName) && fileName.EndsWith(".exe", StringComparison.OrdinalIgnoreCase);
            var psi = new ProcessStartInfo
            {
                FileName = fileName,
                Arguments = JoinArguments(argList),
                UseShellExecute = !directExe
            };
            if (directExe)
            {
                string workDir = Path.GetDirectoryName(fileName);
                if (!string.IsNullOrEmpty(workDir) && Directory.Exists(workDir))
                {
                    psi.WorkingDirectory = workDir;
                }
                // Isolate WebView2 data folder too so Tauri / WebView2 apps do not collide with main session locks.
                psi.EnvironmentVariables["WEBVIEW2_USER_DATA_FOLDER"] = EnsureProfileDir("webview2-" + (procName ?? "app"));
            }

            Process started = Process.Start(psi);
            if (started != null)
            {
                try
                {
                    try { started.WaitForInputIdle(1200); } catch { }
                    if (started.HasExited)
                    {
                        Thread.Sleep(250);
                        int afterInThisSession = !string.IsNullOrEmpty(procName) ? CountProcessesInSession(procName, currentSessionId) : 0;
                        if (runningInOtherSession && beforeInThisSession == 0 && afterInThisSession == 0)
                        {
                            throw new InvalidOperationException(
                                "应用「" + (procName ?? target) + "」已在主桌面运行且限制单实例，无法在同账号虚拟桌面中重复打开。请先关闭主桌面的该应用，或在虚拟桌面隔离浏览器中使用网页版。");
                        }
                    }
                    TryFocusSessionProcessWindow(procName, currentSessionId, started);
                }
                finally
                {
                    try { started.Dispose(); } catch { }
                }
            }
        }

        private static string FindChromeExecutable()
        {
            string[] candidates =
            {
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"Google\Chrome\Application\chrome.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), @"Google\Chrome\Application\chrome.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), @"Google\Chrome\Application\chrome.exe")
            };
            foreach (string path in candidates)
            {
                if (File.Exists(path)) return path;
            }
            return LookupAppPathRegistry("chrome.exe") ?? LookupOnPath("chrome.exe");
        }

        private static string FindEdgeExecutable()
        {
            string[] candidates =
            {
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), @"Microsoft\Edge\Application\msedge.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"Microsoft\Edge\Application\msedge.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), @"Microsoft\Edge\Application\msedge.exe")
            };
            foreach (string path in candidates)
            {
                if (File.Exists(path)) return path;
            }
            return LookupAppPathRegistry("msedge.exe") ?? LookupOnPath("msedge.exe");
        }

        private static string FindFirefoxExecutable()
        {
            string[] candidates =
            {
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"Mozilla Firefox\firefox.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), @"Mozilla Firefox\firefox.exe")
            };
            foreach (string path in candidates)
            {
                if (File.Exists(path)) return path;
            }
            return LookupAppPathRegistry("firefox.exe") ?? LookupOnPath("firefox.exe");
        }

        private static string FindVsCodeExecutable()
        {
            string[] candidates =
            {
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), @"Programs\Microsoft VS Code\Code.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"Microsoft VS Code\Code.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), @"Microsoft VS Code\Code.exe")
            };
            foreach (string path in candidates)
            {
                if (File.Exists(path)) return path;
            }
            return LookupAppPathRegistry("Code.exe") ?? LookupOnPath("Code.exe");
        }

        private static string JoinArguments(List<string> args)
        {
            if (args == null || args.Count == 0) return "";
            var sb = new StringBuilder();
            for (int i = 0; i < args.Count; i++)
            {
                if (i > 0) sb.Append(' ');
                string a = args[i] ?? "";
                if (a.Length == 0 || a.IndexOfAny(new[] { ' ', '\t', '"' }) >= 0)
                {
                    sb.Append('"').Append(a.Replace("\"", "\\\"")).Append('"');
                }
                else
                {
                    sb.Append(a);
                }
            }
            return sb.ToString();
        }

        private static int Clamp(int value, int min, int max)
        {
            if (value < min) return min;
            if (value > max) return max;
            return value;
        }
    }
}
