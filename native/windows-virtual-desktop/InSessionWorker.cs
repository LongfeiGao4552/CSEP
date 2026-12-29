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
using System.Windows.Automation;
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

        [DllImport("user32.dll")]
        private static extern bool IsZoomed(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern bool IsWindow(IntPtr hWnd);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern int GetWindowLong(IntPtr hWnd, int nIndex);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool SetWindowPos(
            IntPtr hWnd,
            IntPtr hWndInsertAfter,
            int X,
            int Y,
            int cx,
            int cy,
            uint uFlags);

        [DllImport("user32.dll")]
        private static extern short GetAsyncKeyState(int vKey);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool GetLayeredWindowAttributes(
            IntPtr hwnd,
            out uint pcrKey,
            out byte pbAlpha,
            out uint pdwFlags);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool SystemParametersInfo(uint uiAction, uint uiParam, out RECT pvParam, uint fWinIni);

        [DllImport("dwmapi.dll")]
        private static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out int pvAttribute, int cbAttribute);

        [StructLayout(LayoutKind.Sequential)]
        private struct RECT
        {
            public int Left;
            public int Top;
            public int Right;
            public int Bottom;
        }

        private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern IntPtr WindowFromPoint(POINT point);

        [DllImport("user32.dll")]
        private static extern IntPtr GetAncestor(IntPtr hWnd, uint gaFlags);

        [StructLayout(LayoutKind.Sequential)]
        private struct WINDOWPLACEMENT
        {
            public int length;
            public int flags;
            public int showCmd;
            public POINT ptMinPosition;
            public POINT ptMaxPosition;
            public RECT rcNormalPosition;
        }

        [DllImport("user32.dll")]
        private static extern IntPtr GetParent(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool GetWindowPlacement(IntPtr hWnd, ref WINDOWPLACEMENT lpwndpl);

        [DllImport("user32.dll")]
        private static extern IntPtr GetForegroundWindow();

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

        [DllImport("user32.dll")]
        private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern IntPtr FindWindowEx(IntPtr hwndParent, IntPtr hwndChildAfter, string lpszClass, string lpszWindow);

        [DllImport("user32.dll")]
        private static extern IntPtr SendMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern int GetSystemMetrics(int nIndex);

        [DllImport("kernel32.dll")]
        private static extern uint WTSGetActiveConsoleSessionId();

        [DllImport("user32.dll")]
        private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern bool IsWindowVisible(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

        [DllImport("oleacc.dll")]
        private static extern int AccessibleObjectFromWindow(
            IntPtr hwnd,
            uint dwId,
            ref Guid riid,
            [MarshalAs(UnmanagedType.IUnknown)] out object ppvObject);

        private const int SW_SHOWNORMAL = 1;
        private const int SW_SHOW = 5;
        private const int SW_MINIMIZE = 6;
        private const int SW_RESTORE = 9;
        private const uint GW_OWNER = 4;
        private const uint GA_ROOT = 2;
        private const uint WM_CLOSE = 0x0010;
        private const int SM_REMOTESESSION = 0x1000;
        private const int GWL_STYLE = -16;
        private const int GWL_EXSTYLE = -20;
        private const uint WS_CHILD = 0x40000000u;
        private const uint WS_CAPTION = 0x00C00000u;
        private const uint WS_SYSMENU = 0x00080000u;
        private const uint WS_THICKFRAME = 0x00040000u;
        private const uint WS_MINIMIZEBOX = 0x00020000u;
        private const uint WS_MAXIMIZEBOX = 0x00010000u;
        private const uint WS_EX_TOOLWINDOW = 0x00000080u;
        private const uint WS_EX_TRANSPARENT = 0x00000020u;
        private const uint WS_EX_LAYERED = 0x00080000u;
        private const uint WS_EX_NOACTIVATE = 0x08000000u;
        private const uint LWA_ALPHA = 0x00000002u;
        private const uint SWP_NOSIZE = 0x0001u;
        private const uint SWP_NOZORDER = 0x0004u;
        private const uint SWP_NOACTIVATE = 0x0010u;
        private const uint SWP_ASYNCWINDOWPOS = 0x4000u;
        private const uint SPI_GETWORKAREA = 0x0030u;
        private const int DWMWA_CLOAKED = 14;
        private const int VK_LBUTTON = 0x01;
        private const int VK_RBUTTON = 0x02;
        private const int VK_MBUTTON = 0x04;
        private const uint OBJID_CLIENT = 0xFFFFFFFCu;
        private const uint LVM_GETNEXTITEM = 0x100C;
        private const int LVNI_SELECTED = 2;
        private static readonly Guid IID_IAccessible = new Guid("618736e0-3c3d-11cf-810c-00aa00389b71");

        private static readonly object LaunchedAppsLock = new object();
        private static readonly HashSet<int> LaunchedProcessIds = new HashSet<int>();
        private static readonly HashSet<string> LaunchedProcessNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        private static readonly object SessionBlockedAppsLock = new object();
        private static List<string> _sessionBlockedApps = new List<string>();
        private static int _cleanupExecuted;

        private static void SetSessionBlockedApps(List<string> apps)
        {
            lock (SessionBlockedAppsLock)
            {
                _sessionBlockedApps = apps != null ? new List<string>(apps) : new List<string>();
            }
        }

        private static List<string> GetEffectiveBlockedApps(List<string> overrideApps)
        {
            var merged = new List<string>();
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            lock (SessionBlockedAppsLock)
            {
                foreach (string item in _sessionBlockedApps)
                {
                    if (!string.IsNullOrWhiteSpace(item) && seen.Add(item)) merged.Add(item);
                }
            }
            if (overrideApps != null)
            {
                foreach (string item in overrideApps)
                {
                    if (!string.IsNullOrWhiteSpace(item) && seen.Add(item)) merged.Add(item);
                }
            }
            return merged;
        }

        // Windows session shell, desktop compositor, and IME infrastructure kept alive so
        // the next virtual desktop task reconnects rapidly without a cold logon.
        private static readonly HashSet<string> ProtectedSessionProcesses = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "explorer", "dwm", "csrss", "winlogon", "sihost", "ctfmon", "fontdrvhost", "conhost",
            "rdpclip", "rdpinput", "rdpsa", "rdpsaproxy", "logonui", "userinit",
            "taskhostw", "runtimebroker", "backgroundtaskhost", "applicationframehost",
            "shellexperiencehost", "startmenuexperiencehost", "searchhost", "searchapp",
            "searchui", "textinputhost", "shellhost", "lockapp", "widgets", "widgetservice",
            "systemsettings", "smartscreen", "pickerhost", "credentialuibroker", "consent",
            "svchost", "dllhost", "wmiprvse", "audiodg", "spoolsv", "dashost", "wudfhost",
            "securityhealthsystray", "securityhealthservice", "msmpeng", "tabtip", "inputapp",
            "chsime", "chxhap", "imjpuex",
            "computer-use", "computer-use-worker",
            "csep-virtual-desktop", "csep-virtual-desktop-worker"
        };

        private static readonly HashSet<string> IgnoredHelperWindowClasses = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "tooltips_class32", "ime", "msctfime ui", "cicloaderwndclass",
            "progman", "workerw", "shell_traywnd", "shell_secondarytraywnd", "traynotifywnd"
        };

        private static readonly string[] AlwaysCloseConsoleProcesses =
        {
            "cmd", "powershell", "pwsh", "windowsterminal", "openconsole"
        };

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
        private static volatile bool _preserveSessionApps = true;
        private static volatile int _streamGeneration;
        private static Thread _streamThread;
        private static TcpClient _streamTcp;

        private static volatile int _lastCursorX = 640;
        private static volatile int _lastCursorY = 400;

        private enum ShellSurfaceKind
        {
            None = 0,
            Taskbar = 1,
            Desktop = 2,
            StartOrSearch = 3
        }

        private sealed class ShellLaunchCandidate
        {
            public long Seq;
            public string Target;
            public string ProcName;
            public int BeforeWindowCount;
            public IntPtr BeforeFgHwnd;
        }

        private static readonly object ShellQueueLock = new object();
        private static readonly Queue<Action> ShellWorkQueue = new Queue<Action>();
        private static readonly AutoResetEvent ShellWorkWakeEvent = new AutoResetEvent(false);
        private static readonly object AutoLaunchDebounceLock = new object();
        private static readonly Dictionary<string, long> LastAutoLaunchTickByProc = new Dictionary<string, long>(StringComparer.OrdinalIgnoreCase);

        private static long _shellClickSeq;
        private static long _lastLeftDownSeq;
        private static int _lastLeftDownX;
        private static int _lastLeftDownY;
        private static ShellSurfaceKind _lastLeftDownShellKind;
        private static int _prevLeftUpX;
        private static int _prevLeftUpY;
        private static long _prevLeftUpTick;
        private static ShellLaunchCandidate _probedCandidate;

        private sealed class WindowRescueState
        {
            public int Attempts;
            public long LastTick;
        }

        private static readonly object WindowRescueLock = new object();
        private static readonly Dictionary<IntPtr, WindowRescueState> RescuedWindows = new Dictionary<IntPtr, WindowRescueState>();
        private static readonly AutoResetEvent WindowRescueWakeEvent = new AutoResetEvent(false);
        private static volatile bool _pointerDragActive;

        private static void StartWindowRescueWatchdogThread()
        {
            var thread = new Thread(RunWindowRescueLoop)
            {
                IsBackground = true,
                Name = "CsepWindowRescueWatchdog"
            };
            thread.Start();
        }

        private static void RunWindowRescueLoop()
        {
            while (!_shuttingDown)
            {
                WindowRescueWakeEvent.WaitOne(350);
                if (_shuttingDown) break;
                try
                {
                    RescueOffscreenSessionWindows();
                }
                catch { }
            }
        }

        private static bool IsInIsolatedChildSession()
        {
            try
            {
                int currentSessionId = Process.GetCurrentProcess().SessionId;
                uint consoleSessionId = WTSGetActiveConsoleSessionId();
                bool isRemoteSession = GetSystemMetrics(SM_REMOTESESSION) != 0;
                return currentSessionId > 0 && (uint)currentSessionId != consoleSessionId && isRemoteSession;
            }
            catch
            {
                return false;
            }
        }

        private static bool IsAnyMouseButtonDown()
        {
            if (_pointerDragActive) return true;
            try
            {
                return (GetAsyncKeyState(VK_LBUTTON) & 0x8000) != 0 ||
                       (GetAsyncKeyState(VK_RBUTTON) & 0x8000) != 0 ||
                       (GetAsyncKeyState(VK_MBUTTON) & 0x8000) != 0;
            }
            catch
            {
                return false;
            }
        }

        private static Rectangle GetPrimaryWorkingArea()
        {
            try
            {
                RECT rc;
                if (SystemParametersInfo(SPI_GETWORKAREA, 0, out rc, 0) &&
                    rc.Right > rc.Left &&
                    rc.Bottom > rc.Top)
                {
                    return Rectangle.FromLTRB(rc.Left, rc.Top, rc.Right, rc.Bottom);
                }
            }
            catch { }
            try
            {
                if (Screen.PrimaryScreen != null)
                {
                    Rectangle wa = Screen.PrimaryScreen.WorkingArea;
                    if (wa.Width > 0 && wa.Height > 0) return wa;
                }
            }
            catch { }
            return GetPrimaryBounds();
        }

        private static bool IsWindowCloaked(IntPtr hWnd)
        {
            try
            {
                int cloaked;
                return DwmGetWindowAttribute(hWnd, DWMWA_CLOAKED, out cloaked, sizeof(int)) == 0 && cloaked != 0;
            }
            catch
            {
                return false;
            }
        }

        internal static bool ComputeOffscreenRescueRect(
            Rectangle windowRect,
            Rectangle workArea,
            bool resizable,
            out Rectangle targetRect)
        {
            targetRect = windowRect;
            if (workArea.Width <= 0 || workArea.Height <= 0) return false;
            int w = windowRect.Width;
            int h = windowRect.Height;
            // Ignore degenerate or tiny utility/tooltip windows.
            if (w < 120 || h < 80) return false;
            // Ignore sentinel hidden-parking coordinates used by apps to hide windows off-screen (e.g. -32000, -20000).
            if (Math.Abs(windowRect.Left) >= 15000 || Math.Abs(windowRect.Top) >= 15000) return false;

            Rectangle inter = Rectangle.Intersect(windowRect, workArea);
            int minVisibleW = Math.Min(100, Math.Max(40, w / 2));
            int minVisibleH = Math.Min(80, Math.Max(40, h / 2));
            bool horizontallyLost = inter.Width < minVisibleW;
            bool verticallyLost = inter.Height < minVisibleH;
            // Also rescue non-maximized windows whose title bar is unreachable above or below the work area.
            bool titleBarAbove = windowRect.Top < workArea.Top - 24 && (workArea.Top - windowRect.Top) > Math.Max(32, h / 3);
            bool titleBarBelow = windowRect.Top > workArea.Bottom - 32;

            if (!horizontallyLost && !verticallyLost && !titleBarAbove && !titleBarBelow)
            {
                return false;
            }

            int targetW = resizable ? Math.Min(w, workArea.Width) : w;
            int targetH = resizable ? Math.Min(h, workArea.Height) : h;

            int targetX;
            int targetY;
            if (horizontallyLost || verticallyLost)
            {
                // Window opened on a remembered host secondary monitor / off-screen area: center cleanly inside workArea.
                targetX = workArea.Left + Math.Max(0, (workArea.Width - targetW) / 2);
                targetY = workArea.Top + Math.Max(0, (workArea.Height - targetH) / 2);
            }
            else
            {
                int maxX = Math.Max(workArea.Left, workArea.Right - targetW);
                int maxY = Math.Max(workArea.Top, workArea.Bottom - targetH);
                targetX = Clamp(windowRect.Left, workArea.Left, maxX);
                targetY = Clamp(windowRect.Top, workArea.Top, maxY);
            }

            targetRect = new Rectangle(targetX, targetY, targetW, targetH);
            return targetRect != windowRect;
        }

        private static bool TryReserveWindowRescueSlot(IntPtr hWnd)
        {
            long now = Environment.TickCount & 0x7FFFFFFF;
            lock (WindowRescueLock)
            {
                if (RescuedWindows.Count > 64)
                {
                    var stale = new List<IntPtr>();
                    foreach (var kv in RescuedWindows)
                    {
                        if (!IsWindow(kv.Key)) stale.Add(kv.Key);
                    }
                    foreach (IntPtr dead in stale) RescuedWindows.Remove(dead);
                }
                WindowRescueState state;
                if (RescuedWindows.TryGetValue(hWnd, out state))
                {
                    if (state.Attempts >= 4) return false;
                    long elapsed = (now - state.LastTick) & 0x7FFFFFFF;
                    if (elapsed < 600) return false;
                    state.Attempts++;
                    state.LastTick = now;
                    return true;
                }
                RescuedWindows[hWnd] = new WindowRescueState { Attempts = 1, LastTick = now };
                return true;
            }
        }

        private static bool TryRescueOffscreenWindow(IntPtr hWnd, Rectangle workArea, int currentSessionId, int selfPid)
        {
            if (hWnd == IntPtr.Zero || !IsWindowVisible(hWnd) || IsIconic(hWnd) || IsZoomed(hWnd)) return false;

            RECT rc;
            if (!GetWindowRect(hWnd, out rc)) return false;
            var winRect = Rectangle.FromLTRB(rc.Left, rc.Top, rc.Right, rc.Bottom);
            Rectangle previewRect;
            if (!ComputeOffscreenRescueRect(winRect, workArea, true, out previewRect))
            {
                return false;
            }

            uint style = unchecked((uint)GetWindowLong(hWnd, GWL_STYLE));
            uint exStyle = unchecked((uint)GetWindowLong(hWnd, GWL_EXSTYLE));
            if ((style & WS_CHILD) != 0) return false;
            if ((exStyle & (WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_TRANSPARENT)) != 0) return false;
            if ((exStyle & WS_EX_LAYERED) != 0)
            {
                uint crKey;
                byte alpha;
                uint lwaFlags;
                if (GetLayeredWindowAttributes(hWnd, out crKey, out alpha, out lwaFlags) &&
                    (lwaFlags & LWA_ALPHA) != 0 &&
                    alpha == 0)
                {
                    return false;
                }
            }
            if (IsWindowCloaked(hWnd)) return false;

            string cls = GetWindowClassNameSafe(hWnd);
            if (IgnoredHelperWindowClasses.Contains(cls)) return false;

            uint pidU;
            GetWindowThreadProcessId(hWnd, out pidU);
            int pid = (int)pidU;
            if (pid <= 0 || pid == selfPid) return false;

            string procName = "";
            int procSession = -1;
            try
            {
                using (var p = Process.GetProcessById(pid))
                {
                    procSession = p.SessionId;
                    procName = p.ProcessName ?? "";
                }
            }
            catch
            {
                return false;
            }
            if (procSession != currentSessionId) return false;

            if (ProtectedSessionProcesses.Contains(procName))
            {
                bool allowedShellAppWindow =
                    (string.Equals(procName, "explorer", StringComparison.OrdinalIgnoreCase) &&
                        (string.Equals(cls, "CabinetWClass", StringComparison.OrdinalIgnoreCase) ||
                         string.Equals(cls, "ExploreWClass", StringComparison.OrdinalIgnoreCase))) ||
                    (string.Equals(procName, "ApplicationFrameHost", StringComparison.OrdinalIgnoreCase) &&
                        string.Equals(cls, "ApplicationFrameWindow", StringComparison.OrdinalIgnoreCase));
                if (!allowedShellAppWindow) return false;
            }

            bool hasAppFrameStyle = (style & (WS_CAPTION | WS_SYSMENU | WS_THICKFRAME | WS_MINIMIZEBOX | WS_MAXIMIZEBOX)) != 0;
            if (!hasAppFrameStyle && string.IsNullOrEmpty(GetWindowTitleSafe(hWnd))) return false;

            bool resizable = (style & WS_THICKFRAME) != 0;
            Rectangle targetRect;
            if (!ComputeOffscreenRescueRect(winRect, workArea, resizable, out targetRect)) return false;
            if (!TryReserveWindowRescueSlot(hWnd)) return false;

            bool sameSize = targetRect.Width == winRect.Width && targetRect.Height == winRect.Height;
            uint flags = SWP_NOZORDER | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS | (sameSize ? SWP_NOSIZE : 0u);
            return SetWindowPos(hWnd, IntPtr.Zero, targetRect.Left, targetRect.Top, targetRect.Width, targetRect.Height, flags);
        }

        private static void RescueOffscreenSessionWindows()
        {
            if (_shuttingDown || !IsInIsolatedChildSession() || IsAnyMouseButtonDown()) return;
            Rectangle workArea = GetPrimaryWorkingArea();
            if (workArea.Width <= 0 || workArea.Height <= 0) return;
            int currentSessionId = Process.GetCurrentProcess().SessionId;
            int selfPid = Process.GetCurrentProcess().Id;
            bool movedAny = false;
            try
            {
                EnumWindows((hWnd, lParam) =>
                {
                    try
                    {
                        if (TryRescueOffscreenWindow(hWnd, workArea, currentSessionId, selfPid))
                        {
                            movedAny = true;
                        }
                    }
                    catch { }
                    return true;
                }, IntPtr.Zero);
            }
            catch { }
            if (movedAny)
            {
                StreamWakeEvent.Set();
            }
        }

        private static void StartShellInterceptorThread()
        {
            var thread = new Thread(RunShellInterceptorLoop)
            {
                IsBackground = true,
                Name = "CsepShellInterceptor"
            };
            try { thread.SetApartmentState(ApartmentState.STA); } catch { }
            thread.Start();
        }

        private static void EnqueueShellWork(Action work)
        {
            if (_shuttingDown || work == null) return;
            lock (ShellQueueLock)
            {
                if (ShellWorkQueue.Count >= 32)
                {
                    ShellWorkQueue.Dequeue();
                }
                ShellWorkQueue.Enqueue(work);
            }
            ShellWorkWakeEvent.Set();
        }

        private static void RunShellInterceptorLoop()
        {
            while (!_shuttingDown)
            {
                Action next = null;
                lock (ShellQueueLock)
                {
                    if (ShellWorkQueue.Count > 0) next = ShellWorkQueue.Dequeue();
                }
                if (next == null)
                {
                    ShellWorkWakeEvent.WaitOne(500);
                    continue;
                }
                try { next(); } catch { }
            }
        }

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
            _preserveSessionApps = true;
            _cleanupExecuted = 0;
            lock (WindowRescueLock) { RescuedWindows.Clear(); }
            bool connectedToHost = false;

            // Dedicated STA thread that detects clicks on locked browsers in Taskbar/Desktop/Start Menu
            // and seamlessly relaunches them in an isolated profile without blocking mouse/keyboard input.
            StartShellInterceptorThread();

            // Lightweight watchdog that pulls visible top-level windows opened at remembered host multi-monitor
            // off-screen coordinates back into the virtual desktop's working area.
            StartWindowRescueWatchdogThread();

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
                        connectedToHost = true;

                        string line;
                        while ((line = reader.ReadLine()) != null)
                        {
                            var req = JsonWire.ParseObject(line);
                            if (req == null) continue;
                            string id = JsonWire.GetString(req, "id");
                            string cmd = JsonWire.GetString(req, "cmd");
                            if (cmd == "shutdown")
                            {
                                _preserveSessionApps = JsonWire.GetBool(req, "preserveApps", true);
                                _shuttingDown = true;
                                ShellWorkWakeEvent.Set();
                                WindowRescueWakeEvent.Set();
                                StopFrameStream();
                                CleanupSessionApps(!_preserveSessionApps);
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
                                    var cropObj = req.ContainsKey("crop") ? req["crop"] as Dictionary<string, object> : null;
                                    writer.WriteLine(CaptureScreenJson(rpcScratch, id, screenBounds, targetW, targetH, quality, knownHash, cropObj));
                                }
                                else if (cmd == "ui_tree")
                                {
                                    var screenBounds = GetPrimaryBounds();
                                    var snapshot = InspectForegroundUiTreeTimed(screenBounds, 450);
                                    writer.WriteLine(JsonWire.Serialize(new Dictionary<string, object>
                                    {
                                        { "id", id },
                                        { "ok", true },
                                        { "data", snapshot }
                                    }));
                                }
                                else if (cmd == "set_policy")
                                {
                                    SetSessionBlockedApps(JsonWire.GetStringList(req, "blockedApps"));
                                    writer.WriteLine("{\"id\":\"" + EscapeJson(id) + "\",\"ok\":true}");
                                }
                                else if (cmd == "action")
                                {
                                    var screenBounds = GetPrimaryBounds();
                                    var actionObj = req.ContainsKey("action") ? req["action"] as Dictionary<string, object> : null;
                                    if (actionObj == null) throw new InvalidOperationException("Missing action payload.");
                                    var blockedApps = GetEffectiveBlockedApps(JsonWire.GetStringList(req, "blockedApps"));
                                    lock (InputExecLock)
                                    {
                                        ExecuteAction(actionObj, screenBounds, blockedApps);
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
            ShellWorkWakeEvent.Set();
            WindowRescueWakeEvent.Set();
            StopFrameStream();
            if (connectedToHost)
            {
                CleanupSessionApps(!_preserveSessionApps);
            }
            return 0;
        }

        private static void TrackLaunchedProcess(int pid, string procName)
        {
            lock (LaunchedAppsLock)
            {
                if (pid > 0) LaunchedProcessIds.Add(pid);
                if (!string.IsNullOrEmpty(procName) && !ProtectedSessionProcesses.Contains(procName))
                {
                    LaunchedProcessNames.Add(procName);
                }
            }
        }

        private static void CleanupSessionApps(bool terminateProcesses)
        {
            if (Interlocked.CompareExchange(ref _cleanupExecuted, 1, 0) != 0) return;
            try
            {
                int currentSessionId = Process.GetCurrentProcess().SessionId;
                int selfPid = Process.GetCurrentProcess().Id;
                uint consoleSessionId = WTSGetActiveConsoleSessionId();
                bool isRemoteSession = GetSystemMetrics(SM_REMOTESESSION) != 0;
                // Strict session isolation guard: never touch processes on the physical console desktop.
                if (currentSessionId <= 0 || (uint)currentSessionId == consoleSessionId || !isRemoteSession)
                {
                    return;
                }

                var windowsToClose = new List<IntPtr>();
                var targetPids = new HashSet<int>();
                var targetProcNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

                if (terminateProcesses)
                {
                    lock (LaunchedAppsLock)
                    {
                        foreach (int pid in LaunchedProcessIds) targetPids.Add(pid);
                        foreach (string name in LaunchedProcessNames) targetProcNames.Add(name);
                    }
                }

                // 1. Collect all visible / minimized top-level application windows inside this child session.
                EnumWindows((hWnd, lParam) =>
                {
                    try
                    {
                        if (!IsWindowVisible(hWnd)) return true;
                        uint pidU;
                        GetWindowThreadProcessId(hWnd, out pidU);
                        int pid = (int)pidU;
                        if (pid <= 0 || pid == selfPid) return true;

                        string cls = GetWindowClassNameSafe(hWnd);
                        if (IgnoredHelperWindowClasses.Contains(cls)) return true;

                        string procName = "";
                        int procSession = -1;
                        using (var p = Process.GetProcessById(pid))
                        {
                            procSession = p.SessionId;
                            procName = p.ProcessName ?? "";
                        }
                        if (procSession != currentSessionId) return true;

                        // Close File Explorer folder windows and UWP app frames without killing their shell hosts.
                        if (string.Equals(procName, "explorer", StringComparison.OrdinalIgnoreCase))
                        {
                            if (string.Equals(cls, "CabinetWClass", StringComparison.OrdinalIgnoreCase) ||
                                string.Equals(cls, "ExploreWClass", StringComparison.OrdinalIgnoreCase))
                            {
                                windowsToClose.Add(hWnd);
                            }
                            return true;
                        }
                        if (string.Equals(procName, "ApplicationFrameHost", StringComparison.OrdinalIgnoreCase))
                        {
                            if (string.Equals(cls, "ApplicationFrameWindow", StringComparison.OrdinalIgnoreCase))
                            {
                                windowsToClose.Add(hWnd);
                            }
                            return true;
                        }
                        if (ProtectedSessionProcesses.Contains(procName)) return true;

                        RECT rc;
                        if (!IsIconic(hWnd) && GetWindowRect(hWnd, out rc))
                        {
                            if ((rc.Right - rc.Left) <= 1 && (rc.Bottom - rc.Top) <= 1) return true;
                        }

                        windowsToClose.Add(hWnd);
                        targetPids.Add(pid);
                        if (!string.IsNullOrEmpty(procName)) targetProcNames.Add(procName);
                    }
                    catch { }
                    return true;
                }, IntPtr.Zero);

                // 2. When full termination is requested, also include user console shells and tray-minimized processes.
                if (terminateProcesses)
                {
                    foreach (string consoleName in AlwaysCloseConsoleProcesses)
                    {
                        targetProcNames.Add(consoleName);
                    }
                    foreach (string procName in new List<string>(targetProcNames))
                    {
                        if (string.IsNullOrEmpty(procName) || ProtectedSessionProcesses.Contains(procName)) continue;
                        try
                        {
                            foreach (var p in Process.GetProcessesByName(procName))
                            {
                                try
                                {
                                    if (p.SessionId == currentSessionId && p.Id != selfPid)
                                    {
                                        targetPids.Add(p.Id);
                                        if (p.MainWindowHandle != IntPtr.Zero && !windowsToClose.Contains(p.MainWindowHandle))
                                        {
                                            windowsToClose.Add(p.MainWindowHandle);
                                        }
                                    }
                                }
                                catch { }
                                finally { try { p.Dispose(); } catch { } }
                            }
                        }
                        catch { }
                    }
                }

                if (windowsToClose.Count == 0 && (!terminateProcesses || targetPids.Count == 0)) return;

                // 3. In preserve-apps mode:
                //    - Minimize single-account IM windows (WeChat 4.0 / WeCom / DingTalk / Feishu / QQ) instead of
                //      sending WM_CLOSE to tray, so the desktop stays clean AND next launch_app restores the
                //      existing window directly (preventing WeChat 4.0 from opening a duplicate login dialog).
                //    - Gracefully WM_CLOSE other apps (browsers flush cookies/sessions cleanly to isolated profiles).
                if (!terminateProcesses)
                {
                    var closeTargets = new List<IntPtr>();
                    foreach (IntPtr hWnd in windowsToClose)
                    {
                        try
                        {
                            string procName = GetProcessNameForHwnd(hWnd);
                            if (IsSingleAccountImApp(procName))
                            {
                                if (IsWindow(hWnd) && IsWindowVisible(hWnd) && !IsIconic(hWnd))
                                {
                                    ShowWindow(hWnd, SW_MINIMIZE);
                                }
                                continue;
                            }
                            closeTargets.Add(hWnd);
                            PostMessage(hWnd, WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
                        }
                        catch { }
                    }

                    if (closeTargets.Count == 0) return;
                    var tidySw = Stopwatch.StartNew();
                    while (tidySw.ElapsedMilliseconds < 650)
                    {
                        bool anyVisible = false;
                        foreach (IntPtr hWnd in closeTargets)
                        {
                            if (IsWindow(hWnd) && IsWindowVisible(hWnd) && !IsIconic(hWnd))
                            {
                                anyVisible = true;
                                break;
                            }
                        }
                        if (!anyVisible) return;
                        Thread.Sleep(60);
                    }
                    foreach (IntPtr hWnd in closeTargets)
                    {
                        try
                        {
                            if (IsWindow(hWnd) && IsWindowVisible(hWnd) && !IsIconic(hWnd))
                            {
                                ShowWindow(hWnd, SW_MINIMIZE);
                            }
                        }
                        catch { }
                    }
                    return;
                }

                // Full cleanup mode (terminateProcesses == true): send WM_CLOSE to all windows then terminate stragglers.
                foreach (IntPtr hWnd in windowsToClose)
                {
                    try { PostMessage(hWnd, WM_CLOSE, IntPtr.Zero, IntPtr.Zero); } catch { }
                }

                // 4. Wait briefly for graceful exit (finishes early once all target apps exit).
                var sw = Stopwatch.StartNew();
                while (sw.ElapsedMilliseconds < 2000)
                {
                    if (!HasRemainingSessionTargets(targetPids, targetProcNames, currentSessionId, selfPid))
                    {
                        return;
                    }
                    Thread.Sleep(80);
                }

                // 5. Force-terminate any stragglers strictly inside currentSessionId (e.g. tray-minimized IM apps or unsaved dialogs).
                bool killedAny = false;
                var killIds = new HashSet<int>();
                foreach (int pid in targetPids)
                {
                    if (pid > 0 && pid != selfPid) killIds.Add(pid);
                }
                foreach (string procName in targetProcNames)
                {
                    if (string.IsNullOrEmpty(procName) || ProtectedSessionProcesses.Contains(procName)) continue;
                    try
                    {
                        foreach (var p in Process.GetProcessesByName(procName))
                        {
                            try
                            {
                                if (p.SessionId == currentSessionId && p.Id != selfPid) killIds.Add(p.Id);
                            }
                            catch { }
                            finally { try { p.Dispose(); } catch { } }
                        }
                    }
                    catch { }
                }

                foreach (int pid in killIds)
                {
                    try
                    {
                        using (var p = Process.GetProcessById(pid))
                        {
                            if (p.HasExited || p.SessionId != currentSessionId) continue;
                            if (ProtectedSessionProcesses.Contains(p.ProcessName ?? "")) continue;
                            p.Kill();
                            killedAny = true;
                        }
                    }
                    catch { }
                }

                if (killedAny)
                {
                    Thread.Sleep(120);
                }
            }
            catch { }
        }

        private static bool HasRemainingSessionTargets(
            HashSet<int> targetPids,
            HashSet<string> targetProcNames,
            int currentSessionId,
            int selfPid)
        {
            foreach (int pid in targetPids)
            {
                if (pid <= 0 || pid == selfPid) continue;
                try
                {
                    using (var p = Process.GetProcessById(pid))
                    {
                        if (!p.HasExited && p.SessionId == currentSessionId && !ProtectedSessionProcesses.Contains(p.ProcessName ?? ""))
                        {
                            return true;
                        }
                    }
                }
                catch { }
            }
            foreach (string procName in targetProcNames)
            {
                if (string.IsNullOrEmpty(procName) || ProtectedSessionProcesses.Contains(procName)) continue;
                try
                {
                    foreach (var p in Process.GetProcessesByName(procName))
                    {
                        try
                        {
                            if (!p.HasExited && p.SessionId == currentSessionId && p.Id != selfPid)
                            {
                                return true;
                            }
                        }
                        catch { }
                        finally { try { p.Dispose(); } catch { } }
                    }
                }
                catch { }
            }
            return false;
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
                                // Never accept launch_app on the fire-and-forget fast-input pipe.
                                if (string.Equals(JsonWire.GetString(actionObj, "action"), "launch_app", StringComparison.OrdinalIgnoreCase)) continue;
                                try
                                {
                                    var bounds = GetPrimaryBounds();
                                    var blockedApps = GetEffectiveBlockedApps(null);
                                    lock (InputExecLock)
                                    {
                                        ExecuteAction(actionObj, bounds, blockedApps);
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
            const int keyframeIntervalMs = 1500;
            var header = new byte[8];
            var sw = new Stopwatch();
            var keyframeSw = new Stopwatch();

            using (var scratch = new CaptureScratch())
            {
                int connectAttempt = 0;
                while (!_shuttingDown && generation == _streamGeneration)
                {
                    TcpClient tcp = null;
                    string lastHash = null;
                    try
                    {
                        tcp = new TcpClient();
                        tcp.NoDelay = true;
                        tcp.SendBufferSize = 256 * 1024;
                        tcp.Connect("127.0.0.1", port);
                        connectAttempt = 0;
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
                        keyframeSw.Restart();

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
                                bool keyframeDue = lastHash == null || keyframeSw.ElapsedMilliseconds >= keyframeIntervalMs;
                                if (keyframeDue || !string.Equals(hash, lastHash, StringComparison.Ordinal))
                                {
                                    lastHash = hash;
                                    jpegLen = EncodeJpegIntoStream(frame, quality, scratch.JpegStream);
                                    fw = frame.Width;
                                    fh = frame.Height;
                                    keyframeSw.Restart();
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
                        // Retry with bounded backoff if the loopback ingest server closed transiently; exit once stream stops.
                        connectAttempt++;
                        if (!_shuttingDown && generation == _streamGeneration)
                        {
                            Thread.Sleep(Math.Min(1000, 200 * connectAttempt));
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

        private static Bitmap CaptureToBitmap(CaptureScratch scratch, Rectangle bounds, int targetW, int targetH, bool highQualityResize = false)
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
                    rg.InterpolationMode = highQualityResize ? InterpolationMode.HighQualityBilinear : InterpolationMode.Bilinear;
                    rg.CompositingQuality = highQualityResize ? CompositingQuality.HighQuality : CompositingQuality.HighSpeed;
                    rg.DrawImage(raw, 0, 0, targetW, targetH);
                }
                return resized;
            }
            return raw;
        }

        private static Bitmap CaptureCroppedBitmap(Rectangle bounds, Dictionary<string, object> cropObj)
        {
            int cx = Clamp(JsonWire.GetInt(cropObj, "x", 0), 0, Math.Max(0, bounds.Width - 32));
            int cy = Clamp(JsonWire.GetInt(cropObj, "y", 0), 0, Math.Max(0, bounds.Height - 32));
            int cw = Clamp(JsonWire.GetInt(cropObj, "width", 320), 32, Math.Max(32, bounds.Width - cx));
            int ch = Clamp(JsonWire.GetInt(cropObj, "height", 240), 32, Math.Max(32, bounds.Height - cy));
            var region = new Rectangle(bounds.Left + cx, bounds.Top + cy, cw, ch);
            var bmp = new Bitmap(cw, ch, PixelFormat.Format24bppRgb);
            try
            {
                using (var g = Graphics.FromImage(bmp))
                {
                    g.CopyFromScreen(region.Left, region.Top, 0, 0, new Size(cw, ch), CopyPixelOperation.SourceCopy);
                    DrawNativeOrFallbackCursor(g, region);
                }
                return bmp;
            }
            catch
            {
                bmp.Dispose();
                throw;
            }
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

            int fallbackX = _lastCursorX - bounds.Left;
            int fallbackY = _lastCursorY - bounds.Top;
            if (fallbackX >= 0 && fallbackX < bounds.Width && fallbackY >= 0 && fallbackY < bounds.Height)
            {
                DrawCursor(g, fallbackX, fallbackY);
            }
        }

        private static string CaptureScreenJson(
            CaptureScratch scratch,
            string id,
            Rectangle bounds,
            int targetW,
            int targetH,
            long quality,
            string knownHash,
            Dictionary<string, object> cropObj = null)
        {
            if (cropObj != null)
            {
                Bitmap cropped = null;
                Exception cropEx = null;
                for (int attempt = 0; attempt < 3; attempt++)
                {
                    try
                    {
                        cropped = CaptureCroppedBitmap(bounds, cropObj);
                        break;
                    }
                    catch (Exception ex)
                    {
                        cropEx = ex;
                        Thread.Sleep(100);
                    }
                }
                if (cropped == null) throw cropEx ?? new InvalidOperationException("无法截取指定区域画面。");
                try
                {
                    long cropCapturedAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                    int cropJpegLen = EncodeJpegIntoStream(cropped, quality, scratch.JpegStream);
                    string cropBase64 = Convert.ToBase64String(scratch.JpegStream.GetBuffer(), 0, cropJpegLen);
                    var csb = new StringBuilder(cropBase64.Length + 180);
                    csb.Append("{\"id\":\"").Append(EscapeJson(id))
                       .Append("\",\"ok\":true,\"data\":{\"unchanged\":false,\"width\":").Append(cropped.Width)
                       .Append(",\"height\":").Append(cropped.Height)
                       .Append(",\"mimeType\":\"image/jpeg\",\"data\":\"").Append(cropBase64)
                       .Append("\",\"capturedAt\":").Append(cropCapturedAt)
                       .Append("}}");
                    return csb.ToString();
                }
                finally
                {
                    cropped.Dispose();
                }
            }

            Bitmap output = null;
            Exception lastEx = null;
            for (int attempt = 0; attempt < 5; attempt++)
            {
                try
                {
                    output = CaptureToBitmap(scratch, bounds, targetW, targetH, true);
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

        private static string GetWindowTitleSafe(IntPtr hWnd)
        {
            if (hWnd == IntPtr.Zero) return "";
            try
            {
                var sb = new StringBuilder(256);
                int len = GetWindowText(hWnd, sb, sb.Capacity);
                return len > 0 ? sb.ToString().Trim() : "";
            }
            catch
            {
                return "";
            }
        }

        private static string NormalizeUiaRole(ControlType ct)
        {
            if (ct == null) return "";
            if (ct == ControlType.Button) return "button";
            if (ct == ControlType.Edit) return "edit";
            if (ct == ControlType.ComboBox) return "combobox";
            if (ct == ControlType.CheckBox) return "checkbox";
            if (ct == ControlType.RadioButton) return "radio";
            if (ct == ControlType.MenuItem) return "menuitem";
            if (ct == ControlType.TabItem) return "tab";
            if (ct == ControlType.Hyperlink) return "link";
            if (ct == ControlType.ListItem) return "listitem";
            if (ct == ControlType.TreeItem) return "treeitem";
            if (ct == ControlType.DataItem) return "cell";
            if (ct == ControlType.Document) return "document";
            return "";
        }

        private static Dictionary<string, object> InspectForegroundUiTreeTimed(Rectangle screenBounds, int timeoutMs)
        {
            Dictionary<string, object> result = null;
            var done = new ManualResetEventSlim(false);
            var thread = new Thread(() =>
            {
                try
                {
                    result = InspectForegroundUiTree(screenBounds, Math.Max(150, timeoutMs - 80));
                }
                catch
                {
                    result = null;
                }
                finally
                {
                    done.Set();
                }
            })
            {
                IsBackground = true,
                Name = "CsepUiTreeInspector"
            };
            try { thread.SetApartmentState(ApartmentState.STA); } catch { }
            thread.Start();
            if (done.Wait(timeoutMs) && result != null) return result;
            return new Dictionary<string, object>
            {
                { "elements", new List<object>() },
                { "truncated", false }
            };
        }

        private static Dictionary<string, object> InspectForegroundUiTree(Rectangle screenBounds, int budgetMs)
        {
            var elements = new List<object>();
            bool truncated = false;
            IntPtr fg = GetForegroundWindow();
            if (fg == IntPtr.Zero)
            {
                return new Dictionary<string, object>
                {
                    { "elements", elements },
                    { "truncated", false }
                };
            }

            string windowTitle = GetWindowTitleSafe(fg);
            string processName = GetProcessNameForHwnd(fg);
            var sw = Stopwatch.StartNew();
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

            try
            {
                AutomationElement root = AutomationElement.FromHandle(fg);
                if (root != null)
                {
                    var walker = TreeWalker.ControlViewWalker;
                    var queue = new Queue<KeyValuePair<AutomationElement, int>>();
                    queue.Enqueue(new KeyValuePair<AutomationElement, int>(root, 0));
                    int visited = 0;
                    const int maxVisited = 550;
                    const int maxDepth = 10;
                    const int maxElements = 50;

                    while (queue.Count > 0)
                    {
                        if (sw.ElapsedMilliseconds >= budgetMs || visited >= maxVisited || elements.Count >= maxElements)
                        {
                            truncated = true;
                            break;
                        }

                        var pair = queue.Dequeue();
                        AutomationElement node = pair.Key;
                        int depth = pair.Value;
                        visited++;

                        try
                        {
                            if (depth > 0)
                            {
                                ControlType ct = node.Current.ControlType;
                                string role = NormalizeUiaRole(ct);
                                if (!string.IsNullOrEmpty(role))
                                {
                                    bool isOffscreen = node.Current.IsOffscreen;
                                    if (!isOffscreen)
                                    {
                                        var rect = node.Current.BoundingRectangle;
                                        if (!rect.IsEmpty && !double.IsInfinity(rect.Width) && !double.IsInfinity(rect.Height) &&
                                            rect.Width >= 8 && rect.Height >= 8)
                                        {
                                            int left = Clamp((int)Math.Round(rect.Left) - screenBounds.Left, 0, screenBounds.Width);
                                            int top = Clamp((int)Math.Round(rect.Top) - screenBounds.Top, 0, screenBounds.Height);
                                            int right = Clamp((int)Math.Round(rect.Right) - screenBounds.Left, 0, screenBounds.Width);
                                            int bottom = Clamp((int)Math.Round(rect.Bottom) - screenBounds.Top, 0, screenBounds.Height);
                                            int w = right - left;
                                            int h = bottom - top;
                                            if (w >= 8 && h >= 8 && !(role == "document" && w > screenBounds.Width * 0.85 && h > screenBounds.Height * 0.75))
                                            {
                                                string name = (node.Current.Name ?? "").Trim();
                                                if (name.Length > 100) name = name.Substring(0, 100);
                                                bool isInput = role == "edit" || role == "combobox";
                                                if (!string.IsNullOrEmpty(name) || isInput)
                                                {
                                                    int cx = Clamp(left + w / 2, 0, Math.Max(0, screenBounds.Width - 1));
                                                    int cy = Clamp(top + h / 2, 0, Math.Max(0, screenBounds.Height - 1));
                                                    string dedupeKey = role + "|" + name + "|" + (cx / 8) + "|" + (cy / 8);
                                                    if (seen.Add(dedupeKey))
                                                    {
                                                        var item = new Dictionary<string, object>
                                                        {
                                                            { "role", role },
                                                            { "name", name },
                                                            { "x", cx },
                                                            { "y", cy },
                                                            { "width", w },
                                                            { "height", h },
                                                            { "enabled", node.Current.IsEnabled }
                                                        };
                                                        // Never extract values from password fields.
                                                        if (isInput && !node.Current.IsPassword)
                                                        {
                                                            object patObj;
                                                            if (node.TryGetCurrentPattern(ValuePattern.Pattern, out patObj))
                                                            {
                                                                var vp = patObj as ValuePattern;
                                                                if (vp != null)
                                                                {
                                                                    string val = (vp.Current.Value ?? "").Trim();
                                                                    if (val.Length > 100) val = val.Substring(0, 100);
                                                                    if (!string.IsNullOrEmpty(val)) item["value"] = val;
                                                                }
                                                            }
                                                        }
                                                        elements.Add(item);
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }

                            if (depth < maxDepth && sw.ElapsedMilliseconds < budgetMs)
                            {
                                AutomationElement child = walker.GetFirstChild(node);
                                int siblingCount = 0;
                                while (child != null && siblingCount < 45 && sw.ElapsedMilliseconds < budgetMs)
                                {
                                    queue.Enqueue(new KeyValuePair<AutomationElement, int>(child, depth + 1));
                                    siblingCount++;
                                    child = walker.GetNextSibling(child);
                                }
                            }
                        }
                        catch { }
                    }
                }
            }
            catch { }

            var payload = new Dictionary<string, object>
            {
                { "elements", elements },
                { "truncated", truncated }
            };
            if (!string.IsNullOrEmpty(windowTitle)) payload["windowTitle"] = windowTitle;
            if (!string.IsNullOrEmpty(processName)) payload["processName"] = processName;
            return payload;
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

        private static void ExecuteAction(Dictionary<string, object> action, Rectangle bounds, List<string> blockedApps)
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
                    if (string.Equals(button, "left", StringComparison.OrdinalIgnoreCase))
                    {
                        OnLeftMouseDownForShell(x, y);
                    }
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
                    if (string.Equals(button, "left", StringComparison.OrdinalIgnoreCase))
                    {
                        OnLeftMouseUpForShell(x, y);
                    }
                    break;
                }
                case "click":
                {
                    int x = Clamp(JsonWire.GetInt(action, "x"), 0, bounds.Width - 1);
                    int y = Clamp(JsonWire.GetInt(action, "y"), 0, bounds.Height - 1);
                    string button = JsonWire.GetString(action, "button", "left");
                    MoveMouse(x, y, bounds);
                    if (string.Equals(button, "left", StringComparison.OrdinalIgnoreCase))
                    {
                        if (TryInterceptRunningImShellClick(x, y, false, blockedApps))
                        {
                            WindowRescueWakeEvent.Set();
                            break;
                        }
                        long seq = PrepareLeftClickForShell(x, y, false);
                        ClickMouse(button);
                        CompleteLeftClickForShell(seq, x, y, false);
                    }
                    else
                    {
                        ClickMouse(button);
                    }
                    break;
                }
                case "double_click":
                {
                    int x = Clamp(JsonWire.GetInt(action, "x"), 0, bounds.Width - 1);
                    int y = Clamp(JsonWire.GetInt(action, "y"), 0, bounds.Height - 1);
                    MoveMouse(x, y, bounds);
                    if (TryInterceptRunningImShellClick(x, y, true, blockedApps))
                    {
                        WindowRescueWakeEvent.Set();
                        break;
                    }
                    long seq = PrepareLeftClickForShell(x, y, true);
                    ClickMouse("left");
                    Thread.Sleep(35);
                    ClickMouse("left");
                    CompleteLeftClickForShell(seq, x, y, true);
                    WindowRescueWakeEvent.Set();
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
                    _pointerDragActive = true;
                    try
                    {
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
                    }
                    finally
                    {
                        _pointerDragActive = false;
                    }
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
                    bool isEnter = string.Equals(key, "enter", StringComparison.OrdinalIgnoreCase)
                        || string.Equals(key, "return", StringComparison.OrdinalIgnoreCase);
                    if (isEnter && TryInterceptRunningImShellEnter(blockedApps))
                    {
                        WindowRescueWakeEvent.Set();
                        break;
                    }
                    long enterSeq = isEnter ? PrepareEnterKeyForShell() : 0;
                    PressHotkey(new List<string> { key });
                    if (enterSeq > 0)
                    {
                        ArmShellFallbackVerification(enterSeq);
                    }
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
                    LaunchApp(target, args, blockedApps);
                    WindowRescueWakeEvent.Set();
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
            // Strip shortcut-baked profile/source flags that conflict with an isolated --user-data-dir.
            argList.RemoveAll(a =>
                !string.IsNullOrEmpty(a) && (
                    a.StartsWith("--profile-directory", StringComparison.OrdinalIgnoreCase) ||
                    a.StartsWith("--source-shortcut-location", StringComparison.OrdinalIgnoreCase)));
            if (!HasArgPrefix(argList, "--user-data-dir"))
            {
                string profileDir = EnsureProfileDir(profileName);
                argList.Insert(0, "--user-data-dir=" + profileDir);
            }
            if (!HasArgExact(argList, "--no-first-run")) argList.Insert(1, "--no-first-run");
            if (!HasArgExact(argList, "--no-default-browser-check")) argList.Insert(2, "--no-default-browser-check");
            if (!HasArgExact(argList, "--disable-background-mode")) argList.Insert(3, "--disable-background-mode");
            if (!HasArgExact(argList, "--disable-session-crashed-bubble")) argList.Insert(4, "--disable-session-crashed-bubble");
            if (!HasArgExact(argList, "--new-window")) argList.Insert(5, "--new-window");
        }

        private static List<string> SplitCommandLineArgs(string raw)
        {
            var result = new List<string>();
            if (string.IsNullOrWhiteSpace(raw)) return result;
            var current = new StringBuilder();
            bool inQuotes = false;
            for (int i = 0; i < raw.Length; i++)
            {
                char c = raw[i];
                if (c == '"')
                {
                    inQuotes = !inQuotes;
                }
                else if (char.IsWhiteSpace(c) && !inQuotes)
                {
                    if (current.Length > 0)
                    {
                        result.Add(current.ToString());
                        current.Length = 0;
                    }
                }
                else
                {
                    current.Append(c);
                }
            }
            if (current.Length > 0) result.Add(current.ToString());
            return result;
        }

        private static bool DirectoryHasChromiumMarkers(string dir)
        {
            if (string.IsNullOrEmpty(dir) || !Directory.Exists(dir)) return false;
            if (File.Exists(Path.Combine(dir, "chrome_elf.dll"))) return true;
            if (File.Exists(Path.Combine(dir, "msedge_elf.dll"))) return true;
            if (File.Exists(Path.Combine(dir, "libcef.dll"))) return true;
            if (File.Exists(Path.Combine(dir, "v8_context_snapshot.bin"))) return true;
            if (File.Exists(Path.Combine(dir, "resources", "app.asar"))) return true;
            if (File.Exists(Path.Combine(dir, "resources", "electron.asar"))) return true;
            try
            {
                foreach (string dll in Directory.EnumerateFiles(dir, "*_elf.dll", SearchOption.TopDirectoryOnly))
                {
                    if (!string.IsNullOrEmpty(dll)) return true;
                }
            }
            catch { }
            return false;
        }

        private static bool IsChromiumOrElectronExe(string exePath)
        {
            if (string.IsNullOrEmpty(exePath) || !File.Exists(exePath)) return false;
            try
            {
                string dir = Path.GetDirectoryName(exePath);
                if (string.IsNullOrEmpty(dir)) return false;
                if (DirectoryHasChromiumMarkers(dir)) return true;
                // Check immediate versioned subfolders (e.g. Chrome\Application\151.x\, Quark\7.6.x\).
                int checkedSubdirs = 0;
                foreach (string sub in Directory.EnumerateDirectories(dir))
                {
                    if (DirectoryHasChromiumMarkers(sub)) return true;
                    if (++checkedSubdirs >= 12) break;
                }
            }
            catch { }
            return false;
        }

        private static bool IsChromiumBrowserExe(string exePath)
        {
            if (string.IsNullOrEmpty(exePath)) return false;
            string name = Path.GetFileName(exePath).ToLowerInvariant();
            if (name == "chrome.exe" || name == "msedge.exe" || name == "quark.exe" ||
                name == "brave.exe" || name == "vivaldi.exe" || name == "opera.exe" ||
                name == "360chrome.exe" || name == "360chromex.exe" || name == "chromium.exe" ||
                name == "centbrowser.exe" || name == "arc.exe" || name == "qqbrowser.exe" ||
                name == "sogouexplorer.exe" || name == "ucbrowser.exe")
            {
                return true;
            }
            return false;
        }

        private sealed class ImAppAliasGroup
        {
            public string[] Aliases;
            public string[] ProcessNames;
            public string[] ShortcutNames;
        }

        private static readonly ImAppAliasGroup[] SingleAccountImAliasGroups =
        {
            new ImAppAliasGroup
            {
                Aliases = new[] { "weixin", "wechat", "微信" },
                ProcessNames = new[] { "Weixin", "WeChat" },
                ShortcutNames = new[] { "微信", "Weixin", "WeChat" }
            },
            new ImAppAliasGroup
            {
                Aliases = new[] { "wxwork", "wecom", "企业微信", "企微" },
                ProcessNames = new[] { "WXWork" },
                ShortcutNames = new[] { "企业微信", "WXWork", "WeCom" }
            },
            new ImAppAliasGroup
            {
                Aliases = new[] { "dingtalk", "dingtalklauncher", "钉钉" },
                ProcessNames = new[] { "DingTalk", "DingTalkLauncher" },
                ShortcutNames = new[] { "钉钉", "DingTalk" }
            },
            new ImAppAliasGroup
            {
                Aliases = new[] { "feishu", "lark", "飞书" },
                ProcessNames = new[] { "Feishu", "Lark" },
                ShortcutNames = new[] { "飞书", "Feishu", "Lark" }
            },
            new ImAppAliasGroup
            {
                Aliases = new[] { "qq" },
                ProcessNames = new[] { "QQ" },
                ShortcutNames = new[] { "QQ" }
            },
            new ImAppAliasGroup
            {
                Aliases = new[] { "tim" },
                ProcessNames = new[] { "TIM" },
                ShortcutNames = new[] { "TIM" }
            }
        };

        private static string NormalizeAppBaseName(string value)
        {
            if (string.IsNullOrWhiteSpace(value)) return "";
            string lower = value.Trim().Trim('"', '\'').ToLowerInvariant();
            string baseName = lower;
            try
            {
                if (lower.IndexOf('\\') >= 0 || lower.IndexOf('/') >= 0)
                {
                    baseName = Path.GetFileNameWithoutExtension(lower);
                }
                else if (lower.EndsWith(".exe", StringComparison.Ordinal) || lower.EndsWith(".lnk", StringComparison.Ordinal))
                {
                    baseName = lower.Substring(0, lower.Length - 4);
                }
            }
            catch { }
            return baseName;
        }

        private static ImAppAliasGroup FindSingleAccountImGroup(string value)
        {
            string baseName = NormalizeAppBaseName(value);
            if (string.IsNullOrEmpty(baseName)) return null;
            foreach (ImAppAliasGroup group in SingleAccountImAliasGroups)
            {
                foreach (string alias in group.Aliases)
                {
                    if (string.Equals(baseName, alias, StringComparison.OrdinalIgnoreCase))
                    {
                        return group;
                    }
                }
            }
            return null;
        }

        private static bool IsSingleAccountImApp(string value)
        {
            return FindSingleAccountImGroup(value) != null;
        }

        private static bool IsImGroupBlocked(ImAppAliasGroup group, List<string> blockedApps)
        {
            if (group == null || blockedApps == null || blockedApps.Count == 0) return false;
            foreach (string alias in group.Aliases)
            {
                if (IsBlockedAppMatch(alias, blockedApps)) return true;
            }
            foreach (string proc in group.ProcessNames)
            {
                if (IsBlockedAppMatch(proc, blockedApps)) return true;
            }
            return false;
        }

        private static bool TryFocusRunningImGroup(ImAppAliasGroup group, int currentSessionId)
        {
            if (group == null) return false;
            foreach (string proc in group.ProcessNames)
            {
                if (CountProcessesInSession(proc, currentSessionId) > 0)
                {
                    if (TryFocusSessionProcessWindow(proc, currentSessionId, null, true))
                    {
                        return true;
                    }
                }
            }
            return false;
        }

        private static string ResolveImGroupExecutable(ImAppAliasGroup group, List<string> argList)
        {
            if (group == null) return null;
            foreach (string proc in group.ProcessNames)
            {
                string exeName = proc + ".exe";
                string found = LookupAppPathRegistry(exeName) ?? LookupOnPath(exeName);
                if (!string.IsNullOrEmpty(found) && File.Exists(found))
                {
                    return found;
                }
            }
            foreach (string shortcut in group.ShortcutNames)
            {
                string lnk = FindShortcutByName(shortcut, true);
                if (lnk == null) continue;
                string scArgs;
                string resolved = ResolveShortcutTarget(lnk, out scArgs);
                if (!string.IsNullOrEmpty(resolved) &&
                    resolved.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) &&
                    File.Exists(resolved))
                {
                    if (!string.IsNullOrEmpty(scArgs) && argList != null && argList.Count == 0)
                    {
                        argList.AddRange(SplitCommandLineArgs(scArgs));
                    }
                    return resolved;
                }
            }
            return null;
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

        private static string FindShortcutByName(string query, bool exactOnly = false)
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
                        if (!exactOnly && partialMatch == null && name.IndexOf(needle, StringComparison.OrdinalIgnoreCase) >= 0)
                        {
                            partialMatch = lnk;
                        }
                    }
                }
                catch { }
            }
            return exactOnly ? null : partialMatch;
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

        private static bool TryGetWindowNormalSize(IntPtr hWnd, out int width, out int height)
        {
            width = 0;
            height = 0;
            try
            {
                if (IsIconic(hWnd) || !IsWindowVisible(hWnd))
                {
                    var wp = new WINDOWPLACEMENT();
                    wp.length = Marshal.SizeOf(typeof(WINDOWPLACEMENT));
                    if (GetWindowPlacement(hWnd, ref wp))
                    {
                        width = wp.rcNormalPosition.Right - wp.rcNormalPosition.Left;
                        height = wp.rcNormalPosition.Bottom - wp.rcNormalPosition.Top;
                        if (width > 0 && height > 0) return true;
                    }
                }
                RECT rc;
                if (GetWindowRect(hWnd, out rc))
                {
                    width = rc.Right - rc.Left;
                    height = rc.Bottom - rc.Top;
                    return width > 0 && height > 0;
                }
            }
            catch { }
            return false;
        }

        private static bool ActivateAndFocusWindow(IntPtr hWnd, bool wasHidden, bool isolated, Rectangle workArea, int currentSessionId, int selfPid)
        {
            if (hWnd == IntPtr.Zero || !IsWindow(hWnd)) return false;
            if (wasHidden)
            {
                ShowWindow(hWnd, SW_SHOWNORMAL);
                if (!IsWindowVisible(hWnd)) ShowWindow(hWnd, SW_SHOW);
            }
            if (IsIconic(hWnd)) ShowWindow(hWnd, SW_RESTORE);
            if (isolated) TryRescueOffscreenWindow(hWnd, workArea, currentSessionId, selfPid);
            SetForegroundWindow(hWnd);
            if (wasHidden)
            {
                Thread.Sleep(80);
                return IsWindowVisible(hWnd);
            }
            return true;
        }

        private static bool TryFocusSessionProcessWindow(string procName, int currentSessionId, Process startedProc, bool allowHidden = false)
        {
            try
            {
                bool isolated = IsInIsolatedChildSession();
                Rectangle workArea = isolated ? GetPrimaryWorkingArea() : Rectangle.Empty;
                int selfPid = Process.GetCurrentProcess().Id;
                var sessionPids = new HashSet<uint>();
                IntPtr fallbackMainHwnd = IntPtr.Zero;

                if (startedProc != null && !startedProc.HasExited)
                {
                    try
                    {
                        startedProc.Refresh();
                        sessionPids.Add((uint)startedProc.Id);
                        if (startedProc.MainWindowHandle != IntPtr.Zero)
                        {
                            fallbackMainHwnd = startedProc.MainWindowHandle;
                        }
                    }
                    catch { }
                }
                if (!string.IsNullOrEmpty(procName))
                {
                    foreach (var p in Process.GetProcessesByName(procName))
                    {
                        try
                        {
                            if (p.SessionId == currentSessionId)
                            {
                                sessionPids.Add((uint)p.Id);
                                if (fallbackMainHwnd == IntPtr.Zero && p.MainWindowHandle != IntPtr.Zero)
                                {
                                    fallbackMainHwnd = p.MainWindowHandle;
                                }
                            }
                        }
                        catch { }
                        finally { try { p.Dispose(); } catch { } }
                    }
                }
                if (sessionPids.Count == 0) return false;

                // Pass 1: Prefer the largest unowned, titled, visible/minimized top-level window
                // (so a logged-in main IM chat window always wins over a smaller secondary dialog).
                IntPtr bestVisibleTitled = IntPtr.Zero;
                long bestVisibleTitledArea = -1;
                IntPtr bestVisibleAny = IntPtr.Zero;
                long bestVisibleAnyArea = -1;

                // Pass 2 candidate (used only when allowHidden == true and Pass 1 finds nothing,
                // e.g. WeChat 4.0 closed to the system tray via SW_HIDE).
                IntPtr bestHiddenTitled = IntPtr.Zero;
                long bestHiddenTitledArea = -1;

                EnumWindows((hWnd, lParam) =>
                {
                    try
                    {
                        uint pid;
                        GetWindowThreadProcessId(hWnd, out pid);
                        if (!sessionPids.Contains(pid)) return true;

                        uint style = unchecked((uint)GetWindowLong(hWnd, GWL_STYLE));
                        if ((style & WS_CHILD) != 0) return true;
                        uint exStyle = unchecked((uint)GetWindowLong(hWnd, GWL_EXSTYLE));
                        if ((exStyle & WS_EX_TOOLWINDOW) != 0) return true;

                        string cls = GetWindowClassNameSafe(hWnd);
                        if (IgnoredHelperWindowClasses.Contains(cls)) return true;

                        bool visible = IsWindowVisible(hWnd);
                        bool iconic = visible && IsIconic(hWnd);
                        int w;
                        int h;
                        bool hasSize = TryGetWindowNormalSize(hWnd, out w, out h);
                        long area = hasSize ? ((long)w * (long)h) : 0;
                        bool unowned = GetWindow(hWnd, GW_OWNER) == IntPtr.Zero;
                        string title = GetWindowTitleSafe(hWnd);

                        if (visible)
                        {
                            if (!iconic && (!hasSize || w <= 80 || h <= 60)) return true;
                            if (unowned && !string.IsNullOrEmpty(title))
                            {
                                if (area > bestVisibleTitledArea)
                                {
                                    bestVisibleTitledArea = area;
                                    bestVisibleTitled = hWnd;
                                }
                            }
                            else if (area > bestVisibleAnyArea)
                            {
                                bestVisibleAnyArea = area;
                                bestVisibleAny = hWnd;
                            }
                        }
                        else if (allowHidden && unowned && (exStyle & WS_EX_NOACTIVATE) == 0 &&
                                 !string.IsNullOrEmpty(title) && hasSize && w >= 240 && h >= 200)
                        {
                            if (area > bestHiddenTitledArea)
                            {
                                bestHiddenTitledArea = area;
                                bestHiddenTitled = hWnd;
                            }
                        }
                    }
                    catch { }
                    return true;
                }, IntPtr.Zero);

                IntPtr visibleTarget = bestVisibleTitled != IntPtr.Zero ? bestVisibleTitled : bestVisibleAny;
                if (visibleTarget != IntPtr.Zero)
                {
                    return ActivateAndFocusWindow(visibleTarget, false, isolated, workArea, currentSessionId, selfPid);
                }
                if (allowHidden && bestHiddenTitled != IntPtr.Zero)
                {
                    if (ActivateAndFocusWindow(bestHiddenTitled, true, isolated, workArea, currentSessionId, selfPid))
                    {
                        return true;
                    }
                }
                if (fallbackMainHwnd != IntPtr.Zero && (allowHidden || IsWindowVisible(fallbackMainHwnd)))
                {
                    bool wasHidden = !IsWindowVisible(fallbackMainHwnd);
                    return ActivateAndFocusWindow(fallbackMainHwnd, wasHidden, isolated, workArea, currentSessionId, selfPid);
                }
            }
            catch { }
            return false;
        }

        private static string GetWindowClassNameSafe(IntPtr hWnd)
        {
            if (hWnd == IntPtr.Zero) return "";
            try
            {
                var sb = new StringBuilder(128);
                int len = GetClassName(hWnd, sb, sb.Capacity);
                return len > 0 ? sb.ToString() : "";
            }
            catch
            {
                return "";
            }
        }

        private static string GetProcessNameForHwnd(IntPtr hWnd)
        {
            if (hWnd == IntPtr.Zero) return "";
            try
            {
                uint pid;
                GetWindowThreadProcessId(hWnd, out pid);
                if (pid == 0) return "";
                using (var p = Process.GetProcessById((int)pid))
                {
                    return p.ProcessName ?? "";
                }
            }
            catch
            {
                return "";
            }
        }

        private static int CountVisibleWindowsInSession(string procName, int sessionId)
        {
            if (string.IsNullOrEmpty(procName)) return 0;
            var pids = new HashSet<uint>();
            try
            {
                foreach (var p in Process.GetProcessesByName(procName))
                {
                    try
                    {
                        if (p.SessionId == sessionId) pids.Add((uint)p.Id);
                    }
                    catch { }
                    finally { try { p.Dispose(); } catch { } }
                }
            }
            catch { }
            if (pids.Count == 0) return 0;

            int visibleCount = 0;
            try
            {
                EnumWindows((hWnd, lParam) =>
                {
                    if (!IsWindowVisible(hWnd)) return true;
                    uint pid;
                    GetWindowThreadProcessId(hWnd, out pid);
                    if (!pids.Contains(pid)) return true;
                    RECT rc;
                    if (IsIconic(hWnd) || (GetWindowRect(hWnd, out rc) && (rc.Right - rc.Left) > 80 && (rc.Bottom - rc.Top) > 60))
                    {
                        visibleCount++;
                    }
                    return true;
                }, IntPtr.Zero);
            }
            catch { }
            return visibleCount;
        }

        private static bool IsHwndOfProcessInSession(IntPtr hWnd, string procName, int sessionId)
        {
            if (hWnd == IntPtr.Zero || string.IsNullOrEmpty(procName)) return false;
            try
            {
                uint pid;
                GetWindowThreadProcessId(hWnd, out pid);
                if (pid == 0) return false;
                using (var p = Process.GetProcessById((int)pid))
                {
                    return p.SessionId == sessionId &&
                           string.Equals(p.ProcessName, procName, StringComparison.OrdinalIgnoreCase);
                }
            }
            catch
            {
                return false;
            }
        }

        private static ShellSurfaceKind ClassifyShellPoint(int x, int y, out IntPtr hwnd, out IntPtr rootHwnd)
        {
            hwnd = IntPtr.Zero;
            rootHwnd = IntPtr.Zero;
            try
            {
                hwnd = WindowFromPoint(new POINT { x = x, y = y });
                if (hwnd == IntPtr.Zero) return ShellSurfaceKind.None;

                string cls = GetWindowClassNameSafe(hwnd);
                if (string.Equals(cls, "SysListView32", StringComparison.Ordinal))
                {
                    string parentCls = GetWindowClassNameSafe(GetParent(hwnd));
                    if (string.Equals(parentCls, "SHELLDLL_DefView", StringComparison.Ordinal))
                    {
                        rootHwnd = GetAncestor(hwnd, GA_ROOT);
                        return ShellSurfaceKind.Desktop;
                    }
                }

                rootHwnd = GetAncestor(hwnd, GA_ROOT);
                if (rootHwnd == IntPtr.Zero) rootHwnd = hwnd;
                string rootCls = GetWindowClassNameSafe(rootHwnd);
                if (string.Equals(rootCls, "Shell_TrayWnd", StringComparison.Ordinal) ||
                    string.Equals(rootCls, "Shell_SecondaryTrayWnd", StringComparison.Ordinal))
                {
                    return ShellSurfaceKind.Taskbar;
                }

                if (string.Equals(rootCls, "Windows.UI.Core.CoreWindow", StringComparison.Ordinal) ||
                    string.Equals(rootCls, "ApplicationFrameWindow", StringComparison.Ordinal) ||
                    string.Equals(rootCls, "Xaml_WindowedPopupClass", StringComparison.Ordinal))
                {
                    string proc = GetProcessNameForHwnd(rootHwnd);
                    if (string.Equals(proc, "StartMenuExperienceHost", StringComparison.OrdinalIgnoreCase) ||
                        string.Equals(proc, "SearchHost", StringComparison.OrdinalIgnoreCase) ||
                        string.Equals(proc, "SearchApp", StringComparison.OrdinalIgnoreCase))
                    {
                        return ShellSurfaceKind.StartOrSearch;
                    }
                }
            }
            catch { }
            return ShellSurfaceKind.None;
        }

        private static void OnLeftMouseDownForShell(int x, int y)
        {
            IntPtr hwnd;
            IntPtr rootHwnd;
            ShellSurfaceKind kind = ClassifyShellPoint(x, y, out hwnd, out rootHwnd);
            long seq = Interlocked.Increment(ref _shellClickSeq);
            _lastLeftDownSeq = seq;
            _lastLeftDownX = x;
            _lastLeftDownY = y;
            _lastLeftDownShellKind = kind;

            if (kind == ShellSurfaceKind.Taskbar || kind == ShellSurfaceKind.StartOrSearch)
            {
                EnqueueShellWork(() => _probedCandidate = ProbeShellSurface(seq, kind, hwnd, rootHwnd, x, y));
            }
            else if (kind == ShellSurfaceKind.Desktop)
            {
                long now = Environment.TickCount & 0x7FFFFFFF;
                long elapsed = (now - _prevLeftUpTick) & 0x7FFFFFFF;
                if (_prevLeftUpTick != 0 && elapsed <= 600 &&
                    Math.Abs(x - _prevLeftUpX) <= 10 && Math.Abs(y - _prevLeftUpY) <= 10)
                {
                    EnqueueShellWork(() => _probedCandidate = ProbeShellSurface(seq, kind, hwnd, rootHwnd, x, y));
                }
            }
        }

        private static void OnLeftMouseUpForShell(int x, int y)
        {
            bool dragged = Math.Abs(x - _lastLeftDownX) > 10 || Math.Abs(y - _lastLeftDownY) > 10;
            long now = Environment.TickCount & 0x7FFFFFFF;
            long elapsed = (now - _prevLeftUpTick) & 0x7FFFFFFF;
            bool isDoubleClick = !dragged && _prevLeftUpTick != 0 && elapsed <= 600 &&
                                 Math.Abs(x - _prevLeftUpX) <= 10 && Math.Abs(y - _prevLeftUpY) <= 10;

            if (isDoubleClick)
            {
                _prevLeftUpTick = 0;
            }
            else if (!dragged)
            {
                _prevLeftUpX = x;
                _prevLeftUpY = y;
                _prevLeftUpTick = now == 0 ? 1 : now;
            }

            if (dragged) return;

            ShellSurfaceKind kind = _lastLeftDownShellKind;
            long seq = _lastLeftDownSeq;
            if (kind == ShellSurfaceKind.Taskbar || kind == ShellSurfaceKind.StartOrSearch)
            {
                ArmShellFallbackVerification(seq);
                WindowRescueWakeEvent.Set();
            }
            else if (kind == ShellSurfaceKind.Desktop && isDoubleClick)
            {
                ArmShellFallbackVerification(seq);
                WindowRescueWakeEvent.Set();
            }
        }

        private static long PrepareLeftClickForShell(int x, int y, bool isDoubleClick)
        {
            IntPtr hwnd;
            IntPtr rootHwnd;
            ShellSurfaceKind kind = ClassifyShellPoint(x, y, out hwnd, out rootHwnd);
            if (kind == ShellSurfaceKind.None) return 0;

            long now = Environment.TickCount & 0x7FFFFFFF;
            long elapsed = (now - _prevLeftUpTick) & 0x7FFFFFFF;
            bool effectiveDouble = isDoubleClick || (
                kind == ShellSurfaceKind.Desktop && _prevLeftUpTick != 0 && elapsed <= 600 &&
                Math.Abs(x - _prevLeftUpX) <= 10 && Math.Abs(y - _prevLeftUpY) <= 10);

            if (kind == ShellSurfaceKind.Desktop && !effectiveDouble)
            {
                _prevLeftUpX = x;
                _prevLeftUpY = y;
                _prevLeftUpTick = now == 0 ? 1 : now;
                return 0;
            }
            if (effectiveDouble) _prevLeftUpTick = 0;

            long seq = Interlocked.Increment(ref _shellClickSeq);
            if (kind == ShellSurfaceKind.StartOrSearch)
            {
                // Start Menu closes immediately on mouse-up, so probe briefly before sending the click.
                using (var done = new ManualResetEventSlim(false))
                {
                    EnqueueShellWork(() =>
                    {
                        try { _probedCandidate = ProbeShellSurface(seq, kind, hwnd, rootHwnd, x, y); }
                        finally { done.Set(); }
                    });
                    done.Wait(120);
                }
            }
            else
            {
                EnqueueShellWork(() => _probedCandidate = ProbeShellSurface(seq, kind, hwnd, rootHwnd, x, y));
            }
            return seq;
        }

        private static void CompleteLeftClickForShell(long seq, int x, int y, bool isDoubleClick)
        {
            if (seq <= 0) return;
            ArmShellFallbackVerification(seq);
        }

        private static long PrepareEnterKeyForShell()
        {
            IntPtr fg = GetForegroundWindow();
            if (fg == IntPtr.Zero) return 0;
            string cls = GetWindowClassNameSafe(fg);
            bool isDesktop = string.Equals(cls, "Progman", StringComparison.Ordinal) ||
                             string.Equals(cls, "WorkerW", StringComparison.Ordinal);
            bool isStartOrSearch = false;
            if (!isDesktop && (string.Equals(cls, "Windows.UI.Core.CoreWindow", StringComparison.Ordinal) ||
                               string.Equals(cls, "ApplicationFrameWindow", StringComparison.Ordinal)))
            {
                string proc = GetProcessNameForHwnd(fg);
                isStartOrSearch = string.Equals(proc, "StartMenuExperienceHost", StringComparison.OrdinalIgnoreCase) ||
                                  string.Equals(proc, "SearchHost", StringComparison.OrdinalIgnoreCase) ||
                                  string.Equals(proc, "SearchApp", StringComparison.OrdinalIgnoreCase);
            }
            if (!isDesktop && !isStartOrSearch) return 0;

            long seq = Interlocked.Increment(ref _shellClickSeq);
            using (var done = new ManualResetEventSlim(false))
            {
                EnqueueShellWork(() =>
                {
                    try
                    {
                        _probedCandidate = isDesktop
                            ? ProbeFocusedDesktopItem(seq, fg)
                            : ProbeFocusedStartOrSearchItem(seq);
                    }
                    finally { done.Set(); }
                });
                done.Wait(100);
            }
            return seq;
        }

        private static void ArmShellFallbackVerification(long seq)
        {
            if (seq <= 0) return;
            EnqueueShellWork(() =>
            {
                ShellLaunchCandidate candidate = _probedCandidate;
                if (candidate == null || candidate.Seq != seq) return;
                _probedCandidate = null;
                ScheduleBlockedLaunchFallback(candidate);
            });
        }

        private static ShellLaunchCandidate ProbeShellSurface(
            long seq,
            ShellSurfaceKind kind,
            IntPtr hwnd,
            IntPtr rootHwnd,
            int x,
            int y)
        {
            try
            {
                if (kind == ShellSurfaceKind.Taskbar)
                {
                    return ProbeTaskbarButtonAt(seq, rootHwnd, x, y);
                }
                if (kind == ShellSurfaceKind.Desktop)
                {
                    return ProbeDesktopIconAt(seq, hwnd, x, y, false);
                }
                if (kind == ShellSurfaceKind.StartOrSearch)
                {
                    return ProbeStartOrSearchAt(seq, rootHwnd, x, y);
                }
            }
            catch { }
            return null;
        }

        private static bool IsRunningTaskbarButtonName(string name)
        {
            if (string.IsNullOrEmpty(name)) return false;
            return name.IndexOf("运行窗口", StringComparison.Ordinal) >= 0 ||
                   name.IndexOf("running window", StringComparison.OrdinalIgnoreCase) >= 0 ||
                   name.IndexOf("執行中的視窗", StringComparison.Ordinal) >= 0 ||
                   name.IndexOf("執行中視窗", StringComparison.Ordinal) >= 0;
        }

        private static ShellLaunchCandidate ProbeTaskbarButtonAt(long seq, IntPtr taskbarHwnd, int x, int y)
        {
            if (taskbarHwnd == IntPtr.Zero) return null;
            AutomationElement tb = AutomationElement.FromHandle(taskbarHwnd);
            if (tb == null) return null;

            var cr = new CacheRequest
            {
                TreeScope = TreeScope.Element,
                AutomationElementMode = AutomationElementMode.None
            };
            cr.Add(AutomationElement.NameProperty);
            cr.Add(AutomationElement.AutomationIdProperty);
            cr.Add(AutomationElement.BoundingRectangleProperty);

            string hitName = null;
            string hitAid = null;
            double bestArea = double.MaxValue;
            using (cr.Activate())
            {
                var btns = tb.FindAll(
                    TreeScope.Descendants,
                    new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button));
                for (int i = 0; i < btns.Count; i++)
                {
                    try
                    {
                        var b = btns[i];
                        var rect = b.Cached.BoundingRectangle;
                        if (rect.IsEmpty || !rect.Contains(x, y)) continue;
                        double area = rect.Width * rect.Height;
                        if (area <= 0 || area >= bestArea) continue;
                        bestArea = area;
                        hitName = b.Cached.Name;
                        hitAid = b.Cached.AutomationId;
                    }
                    catch { }
                }
            }

            if (IsRunningTaskbarButtonName(hitName)) return null;
            return ResolveCandidateFromShellLabel(seq, hitName, hitAid);
        }

        private static ShellLaunchCandidate ProbeDesktopIconAt(long seq, IntPtr lvHwnd, int x, int y, bool selectedOnly)
        {
            if (lvHwnd == IntPtr.Zero) return null;
            Guid iid = IID_IAccessible;
            object obj;
            int hr = AccessibleObjectFromWindow(lvHwnd, OBJID_CLIENT, ref iid, out obj);
            if (hr != 0 || obj == null) return null;
            try
            {
                dynamic acc = obj;
                string itemName = null;
                if (!selectedOnly)
                {
                    try
                    {
                        object hit = acc.accHitTest(x, y);
                        if (hit is int && (int)hit > 0)
                        {
                            itemName = acc.accName((int)hit) as string;
                        }
                    }
                    catch { }
                }
                if (string.IsNullOrWhiteSpace(itemName))
                {
                    int sel = (int)SendMessage(lvHwnd, LVM_GETNEXTITEM, (IntPtr)(-1), (IntPtr)LVNI_SELECTED);
                    if (sel >= 0)
                    {
                        try { itemName = acc.accName(sel + 1) as string; } catch { }
                    }
                }
                return ResolveCandidateFromShellLabel(seq, itemName, null);
            }
            finally
            {
                try { Marshal.ReleaseComObject(obj); } catch { }
            }
        }

        private static string ProbeDesktopIconLabelAt(IntPtr lvHwnd, int x, int y, bool selectedOnly)
        {
            if (lvHwnd == IntPtr.Zero) return null;
            string itemName = null;
            Guid iid = IID_IAccessible;
            object obj;
            int hr = AccessibleObjectFromWindow(lvHwnd, OBJID_CLIENT, ref iid, out obj);
            if (hr == 0 && obj != null)
            {
                try
                {
                    dynamic acc = obj;
                    if (!selectedOnly)
                    {
                        try
                        {
                            object hit = acc.accHitTest(x, y);
                            if (hit is int && (int)hit > 0)
                            {
                                itemName = acc.accName((int)hit) as string;
                            }
                        }
                        catch { }
                    }
                    else
                    {
                        int sel = (int)SendMessage(lvHwnd, LVM_GETNEXTITEM, (IntPtr)(-1), (IntPtr)LVNI_SELECTED);
                        if (sel >= 0)
                        {
                            try { itemName = acc.accName(sel + 1) as string; } catch { }
                        }
                    }
                }
                finally
                {
                    try { Marshal.ReleaseComObject(obj); } catch { }
                }
            }
            if (!selectedOnly && string.IsNullOrWhiteSpace(itemName))
            {
                try
                {
                    AutomationElement el = AutomationElement.FromPoint(new System.Windows.Point(x, y));
                    var walker = TreeWalker.ControlViewWalker;
                    for (int depth = 0; el != null && depth < 3; depth++)
                    {
                        if (el.Current.ControlType == ControlType.ListItem)
                        {
                            string n = el.Current.Name;
                            if (!string.IsNullOrWhiteSpace(n))
                            {
                                itemName = n;
                                break;
                            }
                        }
                        el = walker.GetParent(el);
                    }
                }
                catch { }
            }
            return itemName;
        }

        private static string ProbeStartOrSearchLabelAt(IntPtr rootHwnd, int x, int y)
        {
            string hitName = null;
            try
            {
                AutomationElement el = AutomationElement.FromPoint(new System.Windows.Point(x, y));
                var walker = TreeWalker.ControlViewWalker;
                for (int depth = 0; el != null && depth < 3; depth++)
                {
                    string n = el.Current.Name;
                    if (!string.IsNullOrWhiteSpace(n))
                    {
                        hitName = n;
                        break;
                    }
                    el = walker.GetParent(el);
                }
            }
            catch { }

            if (string.IsNullOrWhiteSpace(hitName) && rootHwnd != IntPtr.Zero)
            {
                try
                {
                    AutomationElement root = AutomationElement.FromHandle(rootHwnd);
                    if (root != null)
                    {
                        var cr = new CacheRequest
                        {
                            TreeScope = TreeScope.Element,
                            AutomationElementMode = AutomationElementMode.None
                        };
                        cr.Add(AutomationElement.NameProperty);
                        cr.Add(AutomationElement.BoundingRectangleProperty);
                        double bestArea = double.MaxValue;
                        using (cr.Activate())
                        {
                            var cond = new OrCondition(
                                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button),
                                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.ListItem));
                            var items = root.FindAll(TreeScope.Descendants, cond);
                            for (int i = 0; i < items.Count; i++)
                            {
                                try
                                {
                                    var item = items[i];
                                    var rect = item.Cached.BoundingRectangle;
                                    if (rect.IsEmpty || !rect.Contains(x, y)) continue;
                                    double area = rect.Width * rect.Height;
                                    if (area <= 0 || area >= bestArea) continue;
                                    string n = item.Cached.Name;
                                    if (!string.IsNullOrWhiteSpace(n))
                                    {
                                        bestArea = area;
                                        hitName = n;
                                    }
                                }
                                catch { }
                            }
                        }
                    }
                }
                catch { }
            }
            return hitName;
        }

        private static ImAppAliasGroup ResolveImGroupFromShellLabel(string rawLabel)
        {
            string clean = CleanShellDisplayName(rawLabel);
            if (string.IsNullOrEmpty(clean)) return null;
            ImAppAliasGroup direct = FindSingleAccountImGroup(clean);
            if (direct != null) return direct;
            string lnk = FindShortcutByName(clean, true);
            if (lnk != null)
            {
                string scArgs;
                string exePath = ResolveShortcutTarget(lnk, out scArgs);
                if (!string.IsNullOrEmpty(exePath))
                {
                    return FindSingleAccountImGroup(exePath);
                }
            }
            return null;
        }

        private static bool TryInterceptRunningImShellClick(int x, int y, bool isDoubleClick, List<string> blockedApps)
        {
            try
            {
                IntPtr hwnd;
                IntPtr rootHwnd;
                ShellSurfaceKind kind = ClassifyShellPoint(x, y, out hwnd, out rootHwnd);
                if (kind != ShellSurfaceKind.Desktop && kind != ShellSurfaceKind.StartOrSearch) return false;

                if (kind == ShellSurfaceKind.Desktop)
                {
                    long now = Environment.TickCount & 0x7FFFFFFF;
                    long elapsed = (now - _prevLeftUpTick) & 0x7FFFFFFF;
                    bool effectiveDouble = isDoubleClick || (
                        _prevLeftUpTick != 0 && elapsed <= 600 &&
                        Math.Abs(x - _prevLeftUpX) <= 10 && Math.Abs(y - _prevLeftUpY) <= 10);
                    if (!effectiveDouble) return false;
                }

                string label = null;
                using (var done = new ManualResetEventSlim(false))
                {
                    EnqueueShellWork(() =>
                    {
                        try
                        {
                            label = kind == ShellSurfaceKind.Desktop
                                ? ProbeDesktopIconLabelAt(hwnd, x, y, false)
                                : ProbeStartOrSearchLabelAt(rootHwnd, x, y);
                        }
                        finally { done.Set(); }
                    });
                    done.Wait(150);
                }

                ImAppAliasGroup group = ResolveImGroupFromShellLabel(label);
                if (group == null) return false;
                var effectiveBlocked = GetEffectiveBlockedApps(blockedApps);
                if (IsImGroupBlocked(group, effectiveBlocked)) return false;

                int currentSessionId = Process.GetCurrentProcess().SessionId;
                if (TryFocusRunningImGroup(group, currentSessionId))
                {
                    _prevLeftUpTick = 0;
                    return true;
                }
            }
            catch { }
            return false;
        }

        private static bool TryInterceptRunningImShellEnter(List<string> blockedApps)
        {
            try
            {
                IntPtr fg = GetForegroundWindow();
                if (fg == IntPtr.Zero) return false;
                string cls = GetWindowClassNameSafe(fg);
                bool isDesktop = string.Equals(cls, "Progman", StringComparison.Ordinal) ||
                                 string.Equals(cls, "WorkerW", StringComparison.Ordinal);
                bool isStartOrSearch = false;
                if (!isDesktop && (string.Equals(cls, "Windows.UI.Core.CoreWindow", StringComparison.Ordinal) ||
                                   string.Equals(cls, "ApplicationFrameWindow", StringComparison.Ordinal)))
                {
                    string proc = GetProcessNameForHwnd(fg);
                    isStartOrSearch = string.Equals(proc, "StartMenuExperienceHost", StringComparison.OrdinalIgnoreCase) ||
                                      string.Equals(proc, "SearchHost", StringComparison.OrdinalIgnoreCase) ||
                                      string.Equals(proc, "SearchApp", StringComparison.OrdinalIgnoreCase);
                }
                if (!isDesktop && !isStartOrSearch) return false;

                string label = null;
                using (var done = new ManualResetEventSlim(false))
                {
                    EnqueueShellWork(() =>
                    {
                        try
                        {
                            if (isDesktop)
                            {
                                IntPtr defView = FindWindowEx(fg, IntPtr.Zero, "SHELLDLL_DefView", null);
                                IntPtr lv = defView != IntPtr.Zero ? FindWindowEx(defView, IntPtr.Zero, "SysListView32", null) : IntPtr.Zero;
                                label = ProbeDesktopIconLabelAt(lv, 0, 0, true);
                            }
                            else
                            {
                                AutomationElement focused = AutomationElement.FocusedElement;
                                if (focused != null) label = focused.Current.Name;
                            }
                        }
                        finally { done.Set(); }
                    });
                    done.Wait(150);
                }

                ImAppAliasGroup group = ResolveImGroupFromShellLabel(label);
                if (group == null) return false;
                var effectiveBlocked = GetEffectiveBlockedApps(blockedApps);
                if (IsImGroupBlocked(group, effectiveBlocked)) return false;

                int currentSessionId = Process.GetCurrentProcess().SessionId;
                return TryFocusRunningImGroup(group, currentSessionId);
            }
            catch { }
            return false;
        }

        private static ShellLaunchCandidate ProbeFocusedDesktopItem(long seq, IntPtr desktopRootHwnd)
        {
            IntPtr defView = FindWindowEx(desktopRootHwnd, IntPtr.Zero, "SHELLDLL_DefView", null);
            if (defView == IntPtr.Zero) return null;
            IntPtr lv = FindWindowEx(defView, IntPtr.Zero, "SysListView32", null);
            if (lv == IntPtr.Zero) return null;
            return ProbeDesktopIconAt(seq, lv, 0, 0, true);
        }

        private static ShellLaunchCandidate ProbeStartOrSearchAt(long seq, IntPtr rootHwnd, int x, int y)
        {
            string hitName = null;
            try
            {
                AutomationElement el = AutomationElement.FromPoint(new System.Windows.Point(x, y));
                var walker = TreeWalker.ControlViewWalker;
                for (int depth = 0; el != null && depth < 3; depth++)
                {
                    string n = el.Current.Name;
                    if (!string.IsNullOrWhiteSpace(n))
                    {
                        hitName = n;
                        break;
                    }
                    el = walker.GetParent(el);
                }
            }
            catch { }

            if (string.IsNullOrWhiteSpace(hitName) && rootHwnd != IntPtr.Zero)
            {
                try
                {
                    AutomationElement root = AutomationElement.FromHandle(rootHwnd);
                    if (root != null)
                    {
                        var cr = new CacheRequest
                        {
                            TreeScope = TreeScope.Element,
                            AutomationElementMode = AutomationElementMode.None
                        };
                        cr.Add(AutomationElement.NameProperty);
                        cr.Add(AutomationElement.BoundingRectangleProperty);
                        double bestArea = double.MaxValue;
                        using (cr.Activate())
                        {
                            var cond = new OrCondition(
                                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button),
                                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.ListItem));
                            var items = root.FindAll(TreeScope.Descendants, cond);
                            for (int i = 0; i < items.Count; i++)
                            {
                                try
                                {
                                    var item = items[i];
                                    var rect = item.Cached.BoundingRectangle;
                                    if (rect.IsEmpty || !rect.Contains(x, y)) continue;
                                    double area = rect.Width * rect.Height;
                                    if (area <= 0 || area >= bestArea) continue;
                                    string n = item.Cached.Name;
                                    if (!string.IsNullOrWhiteSpace(n))
                                    {
                                        bestArea = area;
                                        hitName = n;
                                    }
                                }
                                catch { }
                            }
                        }
                    }
                }
                catch { }
            }

            return ResolveCandidateFromShellLabel(seq, hitName, null);
        }

        private static ShellLaunchCandidate ProbeFocusedStartOrSearchItem(long seq)
        {
            try
            {
                AutomationElement focused = AutomationElement.FocusedElement;
                if (focused == null) return null;
                return ResolveCandidateFromShellLabel(seq, focused.Current.Name, focused.Current.AutomationId);
            }
            catch
            {
                return null;
            }
        }

        private static string CleanShellDisplayName(string raw)
        {
            if (string.IsNullOrWhiteSpace(raw)) return "";
            string s = raw.Trim();
            string[] suffixes =
            {
                " - 已固定", " (已固定)", " 已固定", " 已钉选",
                " - Pinned", " (Pinned)", " Pinned",
                "，应用", ", App", " 应用"
            };
            bool changed = true;
            while (changed)
            {
                changed = false;
                foreach (string suffix in suffixes)
                {
                    if (s.EndsWith(suffix, StringComparison.OrdinalIgnoreCase))
                    {
                        s = s.Substring(0, s.Length - suffix.Length).Trim();
                        changed = true;
                    }
                }
            }
            return s;
        }

        private static ShellLaunchCandidate BuildShellCandidate(long seq, string target, string procName)
        {
            if (string.IsNullOrEmpty(target) || string.IsNullOrEmpty(procName)) return null;
            int currentSessionId = Process.GetCurrentProcess().SessionId;
            return new ShellLaunchCandidate
            {
                Seq = seq,
                Target = target,
                ProcName = procName,
                BeforeWindowCount = CountVisibleWindowsInSession(procName, currentSessionId),
                BeforeFgHwnd = GetForegroundWindow()
            };
        }

        private static ShellLaunchCandidate ResolveCandidateFromShellLabel(long seq, string rawName, string rawAutomationId)
        {
            // 1. Check Taskbar Appid (e.g. "Appid: Chrome", "Appid: MSEdge", "Appid: D:\Quark\quark.exe").
            if (!string.IsNullOrWhiteSpace(rawAutomationId))
            {
                string aid = rawAutomationId.Trim();
                if (aid.StartsWith("Appid:", StringComparison.OrdinalIgnoreCase))
                {
                    string appId = aid.Substring(6).Trim();
                    string appIdLower = appId.ToLowerInvariant();
                    if (appIdLower == "chrome" || appIdLower.StartsWith("chrome.", StringComparison.Ordinal))
                    {
                        return BuildShellCandidate(seq, "chrome", "chrome");
                    }
                    if (appIdLower == "msedge" || appIdLower.StartsWith("msedge.", StringComparison.Ordinal))
                    {
                        return BuildShellCandidate(seq, "edge", "msedge");
                    }
                    if (appIdLower.IndexOf("firefox", StringComparison.Ordinal) >= 0)
                    {
                        return BuildShellCandidate(seq, "firefox", "firefox");
                    }
                    if (appIdLower.IndexOf("visualstudiocode", StringComparison.Ordinal) >= 0 ||
                        appIdLower.EndsWith("\\code.exe", StringComparison.Ordinal))
                    {
                        return BuildShellCandidate(seq, "code", "Code");
                    }
                    if (appIdLower.EndsWith(".exe", StringComparison.Ordinal) && File.Exists(appId) &&
                        !IsSingleAccountImApp(appId) && IsChromiumOrElectronExe(appId))
                    {
                        return BuildShellCandidate(seq, appId, Path.GetFileNameWithoutExtension(appId));
                    }
                }
            }

            // 2. Check cleaned display name (Desktop icon, Taskbar tooltip, Start Menu tile).
            string clean = CleanShellDisplayName(rawName);
            if (string.IsNullOrEmpty(clean) || IsSingleAccountImApp(clean)) return null;
            string lower = clean.ToLowerInvariant();

            if (lower == "google chrome" || lower == "chrome" ||
                lower.EndsWith(" - chrome", StringComparison.Ordinal) ||
                lower.StartsWith("google chrome ", StringComparison.Ordinal))
            {
                return BuildShellCandidate(seq, "chrome", "chrome");
            }
            if (lower == "microsoft edge" || lower == "edge" ||
                lower.EndsWith(" - edge", StringComparison.Ordinal) ||
                lower.StartsWith("microsoft edge ", StringComparison.Ordinal))
            {
                return BuildShellCandidate(seq, "edge", "msedge");
            }
            if (lower == "mozilla firefox" || lower == "firefox" ||
                lower.StartsWith("mozilla firefox ", StringComparison.Ordinal))
            {
                return BuildShellCandidate(seq, "firefox", "firefox");
            }
            if (lower == "visual studio code" || lower == "vs code")
            {
                return BuildShellCandidate(seq, "code", "Code");
            }

            // 3. Exact Desktop / Start Menu .lnk lookup for other Chromium/Electron browsers & apps (e.g. Quark, Brave, Cursor).
            string lnk = FindShortcutByName(clean, true);
            if (lnk != null)
            {
                string scArgs;
                string exePath = ResolveShortcutTarget(lnk, out scArgs);
                if (!string.IsNullOrEmpty(exePath) &&
                    exePath.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) &&
                    File.Exists(exePath) &&
                    !IsSingleAccountImApp(exePath))
                {
                    string baseName = Path.GetFileName(exePath).ToLowerInvariant();
                    if (baseName == "chrome.exe") return BuildShellCandidate(seq, "chrome", "chrome");
                    if (baseName == "msedge.exe") return BuildShellCandidate(seq, "edge", "msedge");
                    if (baseName == "firefox.exe") return BuildShellCandidate(seq, "firefox", "firefox");
                    if (baseName == "code.exe") return BuildShellCandidate(seq, "code", "Code");
                    if (IsChromiumOrElectronExe(exePath))
                    {
                        return BuildShellCandidate(seq, exePath, Path.GetFileNameWithoutExtension(exePath));
                    }
                }
            }
            return null;
        }

        private static bool TryAcquireAutoLaunchSlot(string procName, int debounceMs)
        {
            long now = Environment.TickCount & 0x7FFFFFFF;
            lock (AutoLaunchDebounceLock)
            {
                long prev;
                if (LastAutoLaunchTickByProc.TryGetValue(procName, out prev))
                {
                    long elapsed = (now - prev) & 0x7FFFFFFF;
                    if (elapsed < debounceMs) return false;
                }
                LastAutoLaunchTickByProc[procName] = now;
                return true;
            }
        }

        private static void ScheduleBlockedLaunchFallback(ShellLaunchCandidate candidate)
        {
            if (candidate == null || _shuttingDown) return;
            int currentSessionId = Process.GetCurrentProcess().SessionId;
            if (!HasProcessInOtherSession(candidate.ProcName, currentSessionId)) return;

            System.Threading.Timer timer = null;
            timer = new System.Threading.Timer(_ =>
            {
                try
                {
                    if (_shuttingDown) return;
                    int afterWindowCount = CountVisibleWindowsInSession(candidate.ProcName, currentSessionId);
                    IntPtr afterFg = GetForegroundWindow();
                    bool fgBecameTarget = afterFg != IntPtr.Zero &&
                                          afterFg != candidate.BeforeFgHwnd &&
                                          IsHwndOfProcessInSession(afterFg, candidate.ProcName, currentSessionId);
                    if (afterWindowCount > candidate.BeforeWindowCount || fgBecameTarget)
                    {
                        // Windows natively opened or focused a window in this session; no fallback needed.
                        return;
                    }
                    if (!HasProcessInOtherSession(candidate.ProcName, currentSessionId)) return;
                    if (!TryAcquireAutoLaunchSlot(candidate.ProcName, 2500)) return;
                    LaunchApp(candidate.Target, new List<string>(), GetEffectiveBlockedApps(null));
                    StreamWakeEvent.Set();
                }
                catch { }
                finally
                {
                    try { if (timer != null) timer.Dispose(); } catch { }
                }
            }, null, 380, Timeout.Infinite);
        }

        private static readonly HashSet<string> DangerousShellTargets = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "cmd", "command", "powershell", "pwsh", "windowsterminal", "wt", "conhost", "openconsole",
            "wscript", "cscript", "mshta", "rundll32", "regsvr32", "certutil", "bitsadmin",
            "msiexec", "schtasks", "reg", "net", "net1", "sc", "wmic",
            "bash", "sh", "zsh", "dash", "fish", "csh", "tcsh", "ksh",
            "terminal", "iterm", "iterm2", "osascript", "script editor",
            "脚本编辑器", "终端", "命令提示符"
        };

        private static readonly string[] DangerousLaunchExts =
        {
            ".hta", ".vbs", ".vbe", ".js", ".jse", ".wsf", ".wsh", ".scr", ".pif", ".cpl", ".msc", ".reg", ".msi",
            ".bat", ".cmd", ".ps1", ".psm1", ".psd1", ".sh", ".bash", ".zsh", ".command", ".csh", ".ksh", ".scpt", ".applescript"
        };

        private static readonly string[] DangerousLaunchArgPrefixes =
        {
            "--user-data-dir", "--profile-directory", "--no-sandbox", "--disable-web-security",
            "--remote-debugging-port", "--remote-debugging-pipe", "--gpu-launcher",
            "--renderer-cmd-prefix", "--utility-cmd-prefix", "--ppapi-plugin-launcher",
            "--load-extension", "--disable-extensions-except", "--proxy-server", "--proxy-pac-url"
        };

        private static bool HasDangerousScheme(string lower)
        {
            int colon = lower.IndexOf(':');
            if (colon <= 1) return false;
            if (lower.StartsWith("http://", StringComparison.Ordinal) || lower.StartsWith("https://", StringComparison.Ordinal))
            {
                return false;
            }
            for (int i = 0; i < colon; i++)
            {
                char c = lower[i];
                if (!((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '+' || c == '-' || c == '.'))
                {
                    return false;
                }
            }
            return true;
        }

        private static bool HasDangerousExtension(string lower)
        {
            foreach (string ext in DangerousLaunchExts)
            {
                if (lower.EndsWith(ext, StringComparison.Ordinal)) return true;
            }
            return false;
        }

        private static bool IsDangerousShellIdentifier(string value)
        {
            string norm = (value ?? "").Trim().Trim('"', '\'').ToLowerInvariant();
            if (string.IsNullOrEmpty(norm)) return false;
            string baseName = norm;
            int sep = Math.Max(norm.LastIndexOf('\\'), norm.LastIndexOf('/'));
            if (sep >= 0 && sep + 1 < norm.Length) baseName = norm.Substring(sep + 1);
            string[] stripExts = { ".exe", ".app", ".lnk", ".bat", ".cmd", ".com" };
            foreach (string ext in stripExts)
            {
                if (norm.EndsWith(ext, StringComparison.Ordinal)) norm = norm.Substring(0, norm.Length - ext.Length);
                if (baseName.EndsWith(ext, StringComparison.Ordinal)) baseName = baseName.Substring(0, baseName.Length - ext.Length);
            }
            return DangerousShellTargets.Contains(norm) || DangerousShellTargets.Contains(baseName);
        }

        private static bool IsBlockedAppMatch(string candidate, List<string> blockedApps)
        {
            if (string.IsNullOrWhiteSpace(candidate) || blockedApps == null || blockedApps.Count == 0) return false;
            string norm = candidate.Trim().Trim('"', '\'').ToLowerInvariant();
            string baseName = norm;
            int sep = Math.Max(norm.LastIndexOf('\\'), norm.LastIndexOf('/'));
            if (sep >= 0 && sep + 1 < norm.Length) baseName = norm.Substring(sep + 1);
            string[] exts = { ".exe", ".app", ".lnk", ".bat", ".cmd", ".com" };
            foreach (string ext in exts)
            {
                if (norm.EndsWith(ext, StringComparison.Ordinal)) norm = norm.Substring(0, norm.Length - ext.Length);
                if (baseName.EndsWith(ext, StringComparison.Ordinal)) baseName = baseName.Substring(0, baseName.Length - ext.Length);
            }
            foreach (string rawEntry in blockedApps)
            {
                if (string.IsNullOrWhiteSpace(rawEntry)) continue;
                string blocked = rawEntry.Trim().ToLowerInvariant();
                foreach (string ext in exts)
                {
                    if (blocked.EndsWith(ext, StringComparison.Ordinal)) blocked = blocked.Substring(0, blocked.Length - ext.Length);
                }
                if (string.IsNullOrEmpty(blocked)) continue;
                if (norm == blocked || baseName == blocked || baseName.IndexOf(blocked, StringComparison.Ordinal) >= 0)
                {
                    return true;
                }
            }
            return false;
        }

        private static bool IsDangerousArgValue(string rawValue)
        {
            string cleaned = (rawValue ?? "").Trim().Trim('"', '\'');
            if (string.IsNullOrEmpty(cleaned)) return false;
            if (cleaned.StartsWith("\\\\", StringComparison.Ordinal) || cleaned.StartsWith("//", StringComparison.Ordinal)) return true;
            string lower = cleaned.ToLowerInvariant();
            if (HasDangerousScheme(lower)) return true;
            if (HasDangerousExtension(lower)) return true;
            return false;
        }

        private static bool IsDangerousLaunchArg(string rawArg)
        {
            if (rawArg == null) return false;
            if (rawArg.IndexOf('\0') >= 0 || rawArg.IndexOf('\r') >= 0 || rawArg.IndexOf('\n') >= 0) return true;
            string trimmed = rawArg.Trim();
            string lower = trimmed.ToLowerInvariant();
            string cleanedLower = trimmed.Trim('"', '\'').ToLowerInvariant();
            foreach (string prefix in DangerousLaunchArgPrefixes)
            {
                if (lower == prefix || lower.StartsWith(prefix + "=", StringComparison.Ordinal) ||
                    cleanedLower == prefix || cleanedLower.StartsWith(prefix + "=", StringComparison.Ordinal))
                {
                    return true;
                }
            }
            if (IsDangerousArgValue(trimmed)) return true;
            if (trimmed.StartsWith("-", StringComparison.Ordinal))
            {
                int eq = trimmed.IndexOf('=');
                if (eq > 0 && IsDangerousArgValue(trimmed.Substring(eq + 1))) return true;
            }
            return false;
        }

        private static bool HasBlockedLaunchArg(List<string> args, List<string> blockedApps)
        {
            if (args == null || args.Count == 0 || blockedApps == null || blockedApps.Count == 0) return false;
            char[] splitChars = { ' ', '\t', ';', '&', '|' };
            foreach (string rawArg in args)
            {
                if (string.IsNullOrWhiteSpace(rawArg)) continue;
                foreach (string token in rawArg.Split(splitChars, StringSplitOptions.RemoveEmptyEntries))
                {
                    if (IsBlockedAppMatch(token, blockedApps)) return true;
                }
            }
            return false;
        }

        private static bool IsDangerousLaunchTarget(string value)
        {
            if (string.IsNullOrWhiteSpace(value)) return true;
            if (value.IndexOf('\0') >= 0 || value.IndexOf('\r') >= 0 || value.IndexOf('\n') >= 0) return true;
            if (value.StartsWith("-", StringComparison.Ordinal)) return true;
            if (value.StartsWith("\\\\", StringComparison.Ordinal) || value.StartsWith("//", StringComparison.Ordinal)) return true;
            string lower = value.ToLowerInvariant();
            if (HasDangerousScheme(lower)) return true;
            if (!lower.StartsWith("http://", StringComparison.Ordinal) && !lower.StartsWith("https://", StringComparison.Ordinal))
            {
                if (HasDangerousExtension(lower)) return true;
                if (IsDangerousShellIdentifier(value)) return true;
            }
            return false;
        }

        private static void LaunchApp(string target, List<string> args, List<string> blockedApps = null)
        {
            var effectiveBlockedApps = GetEffectiveBlockedApps(blockedApps);
            string normalized = (target ?? "").Trim().Trim('"');
            if (string.IsNullOrEmpty(normalized)) throw new InvalidOperationException("请指定要打开的应用名称或网址。");
            if (IsDangerousLaunchTarget(normalized))
            {
                throw new InvalidOperationException("为保障安全，已阻止启动命令行、高风险协议、网络共享路径或脚本文件。");
            }
            if (IsBlockedAppMatch(normalized, effectiveBlockedApps))
            {
                throw new InvalidOperationException("目标应用位于虚拟桌面禁止操作名单中，已阻止启动。");
            }
            var callerArgs = args ?? new List<string>();
            foreach (string rawArg in callerArgs)
            {
                if (IsDangerousLaunchArg(rawArg))
                {
                    throw new InvalidOperationException("启动参数包含受限制选项、高风险协议或脚本文件，已阻止启动。");
                }
            }
            if (HasBlockedLaunchArg(callerArgs, effectiveBlockedApps))
            {
                throw new InvalidOperationException("启动参数包含虚拟桌面禁止操作名单中的应用，已阻止启动。");
            }
            string lower = normalized.ToLowerInvariant();
            string fileName = normalized;
            var argList = new List<string>(callerArgs);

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
                        argList.AddRange(SplitCommandLineArgs(scArgs));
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
                    // Single-account IM apps (WeChat/Weixin/WeCom/DingTalk/Feishu/QQ/TIM):
                    // support Chinese & English aliases (e.g. "WeChat" -> Weixin.exe / 微信.lnk) and
                    // immediately focus/restore an already-running instance in this child session
                    // instead of spawning a second process that pops up a duplicate QR login screen.
                    ImAppAliasGroup imGroup = FindSingleAccountImGroup(fileName);
                    if (imGroup != null)
                    {
                        if (IsImGroupBlocked(imGroup, effectiveBlockedApps))
                        {
                            throw new InvalidOperationException("目标应用位于虚拟桌面禁止操作名单中，已阻止启动。");
                        }
                        int imSessionId = Process.GetCurrentProcess().SessionId;
                        if (TryFocusRunningImGroup(imGroup, imSessionId))
                        {
                            return;
                        }
                        if (!File.Exists(fileName))
                        {
                            string resolvedIm = ResolveImGroupExecutable(imGroup, argList);
                            if (!string.IsNullOrEmpty(resolvedIm))
                            {
                                fileName = resolvedIm;
                            }
                        }
                    }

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
                                    argList.AddRange(SplitCommandLineArgs(scArgs));
                                }
                            }
                        }
                    }
                    // Automatically isolate any Chromium browser or Electron / CEF desktop app so it bypasses Session 5's SingletonLock.
                    // Never inject --user-data-dir into single-account IM clients (WeChat/WeCom/DingTalk/Feishu/QQ),
                    // which would bypass their single-instance guard and spawn a duplicate login window.
                    if (File.Exists(fileName) && !IsSingleAccountImApp(fileName) && IsChromiumOrElectronExe(fileName) && !HasArgPrefix(argList, "--user-data-dir"))
                    {
                        string appProfile = Path.GetFileNameWithoutExtension(fileName);
                        if (IsChromiumBrowserExe(fileName))
                        {
                            InjectChromiumIsolationArgs(argList, appProfile);
                        }
                        else
                        {
                            argList.Insert(0, "--user-data-dir=" + EnsureProfileDir(appProfile));
                        }
                    }
                }
            }

            // Defense-in-depth: re-verify resolved executable (e.g. after .lnk or App Paths lookup) against blockedApps and safety rules.
            if (IsDangerousLaunchTarget(fileName))
            {
                throw new InvalidOperationException("解析后的启动目标为命令行、高风险路径或脚本文件，已阻止启动。");
            }
            if (IsBlockedAppMatch(fileName, effectiveBlockedApps))
            {
                throw new InvalidOperationException("解析后的应用位于虚拟桌面禁止操作名单中，已阻止启动。");
            }
            ImAppAliasGroup resolvedImGroup = FindSingleAccountImGroup(fileName);
            if (resolvedImGroup != null && IsImGroupBlocked(resolvedImGroup, effectiveBlockedApps))
            {
                throw new InvalidOperationException("解析后的应用位于虚拟桌面禁止操作名单中，已阻止启动。");
            }

            int currentSessionId = Process.GetCurrentProcess().SessionId;
            string procName = fileName.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)
                ? Path.GetFileNameWithoutExtension(fileName)
                : "";
            bool runningInOtherSession = !string.IsNullOrEmpty(procName) && HasProcessInOtherSession(procName, currentSessionId);
            int beforeInThisSession = !string.IsNullOrEmpty(procName) ? CountProcessesInSession(procName, currentSessionId) : 0;

            bool directExe = File.Exists(fileName) && fileName.EndsWith(".exe", StringComparison.OrdinalIgnoreCase);
            if (!directExe)
            {
                throw new InvalidOperationException("未找到对应的本机可执行程序，为保障安全已禁止通过系统外壳直接执行未解析目标。");
            }
            // For single-account IM clients already running in this child session (visible, minimized,
            // or hidden in the system tray), restore/focus the existing window instead of launching a
            // second instance (which in WeChat 4.0 spawns a duplicate login window and "账号已登录" prompt).
            if (resolvedImGroup != null && TryFocusRunningImGroup(resolvedImGroup, currentSessionId))
            {
                return;
            }
            if (IsSingleAccountImApp(fileName) && !string.IsNullOrEmpty(procName) &&
                CountProcessesInSession(procName, currentSessionId) > 0)
            {
                if (TryFocusSessionProcessWindow(procName, currentSessionId, null, true))
                {
                    return;
                }
            }
            var psi = new ProcessStartInfo
            {
                FileName = fileName,
                Arguments = JoinArguments(argList),
                UseShellExecute = false
            };
            string workDir = Path.GetDirectoryName(fileName);
            if (!string.IsNullOrEmpty(workDir) && Directory.Exists(workDir))
            {
                psi.WorkingDirectory = workDir;
            }
            if (!IsSingleAccountImApp(fileName))
            {
                // Isolate WebView2 data folder too so Tauri / WebView2 apps do not collide with main session locks.
                psi.EnvironmentVariables["WEBVIEW2_USER_DATA_FOLDER"] = EnsureProfileDir("webview2-" + (procName ?? "app"));
            }

            Process started = Process.Start(psi);
            if (started != null)
            {
                try
                {
                    TrackLaunchedProcess(started.Id, procName);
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

        internal static string JoinArguments(List<string> args)
        {
            if (args == null || args.Count == 0) return "";
            var sb = new StringBuilder();
            for (int i = 0; i < args.Count; i++)
            {
                if (i > 0) sb.Append(' ');
                string a = args[i] ?? "";
                if (a.Length > 0 && a.IndexOfAny(new[] { ' ', '\t', '"', '\n', '\v' }) < 0)
                {
                    sb.Append(a);
                    continue;
                }
                // Follow Microsoft CommandLineToArgvW / MSVCRT quoting rules strictly so
                // backslashes before quotes or at the end of an argument can never break out of quotes.
                sb.Append('"');
                int backslashes = 0;
                for (int j = 0; j < a.Length; j++)
                {
                    char c = a[j];
                    if (c == '\\')
                    {
                        backslashes++;
                    }
                    else if (c == '"')
                    {
                        sb.Append('\\', backslashes * 2 + 1);
                        sb.Append('"');
                        backslashes = 0;
                    }
                    else
                    {
                        if (backslashes > 0)
                        {
                            sb.Append('\\', backslashes);
                            backslashes = 0;
                        }
                        sb.Append(c);
                    }
                }
                if (backslashes > 0)
                {
                    sb.Append('\\', backslashes * 2);
                }
                sb.Append('"');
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
