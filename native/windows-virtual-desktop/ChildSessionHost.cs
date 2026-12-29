using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.IO.Pipes;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Windows.Forms;

namespace CsepVirtualDesktop
{
    [ComImport, Guid("302D8188-0052-4807-806A-362B628F9AC5"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IMsRdpExtendedSettings
    {
        void set_Property([MarshalAs(UnmanagedType.BStr)] string bstrPropertyName, [In] ref object pValue);
        void get_Property([MarshalAs(UnmanagedType.BStr)] string bstrPropertyName, out object pValue);
    }

    [ComImport, Guid("336D5562-EFA8-482E-8CB3-C5C0FC7A7DB6"), InterfaceType(ComInterfaceType.InterfaceIsIDispatch)]
    internal interface IMsTscAxEvents
    {
        [DispId(1)] void OnConnecting();
        [DispId(2)] void OnConnected();
        [DispId(3)] void OnLoginComplete();
        [DispId(4)] void OnDisconnected(int discReason);
        [DispId(10)] void OnFatalError(int errorCode);
        [DispId(11)] void OnWarning(int warningCode);
        [DispId(18)] void OnLogonError(int lError);
    }

    [ClassInterface(ClassInterfaceType.None)]
    internal sealed class HostRdpEventSink : IMsTscAxEvents
    {
        public Action Connected;
        public Action LoginComplete;
        public Action<int> Disconnected;
        public Action<int> FatalError;
        public Action<int> LogonError;

        public void OnConnecting() { }
        public void OnConnected() { if (Connected != null) Connected(); }
        public void OnLoginComplete() { if (LoginComplete != null) LoginComplete(); }
        public void OnDisconnected(int discReason) { if (Disconnected != null) Disconnected(discReason); }
        public void OnFatalError(int errorCode) { if (FatalError != null) FatalError(errorCode); }
        public void OnWarning(int warningCode) { }
        public void OnLogonError(int lError) { if (LogonError != null) LogonError(lError); }
    }

    internal sealed class RdpActiveXHost : AxHost
    {
        public RdpActiveXHost(string clsid) : base(clsid) { }
        public object Ocx { get { return GetOcx(); } }
    }

    internal sealed class HiddenRdpHostForm : Form
    {
        private const int WS_EX_TRANSPARENT = 0x00000020;
        private const int WS_EX_TOOLWINDOW = 0x00000080;
        private const int WS_EX_LAYERED = 0x00080000;
        private const int WS_EX_NOACTIVATE = 0x08000000;
        private const int WM_MOUSEACTIVATE = 0x0021;
        private const int MA_NOACTIVATE = 3;
        private const int WM_WINDOWPOSCHANGING = 0x0046;
        private const int SWP_NOSIZE = 0x0001;
        private const int SWP_NOMOVE = 0x0002;
        private const int SWP_NOZORDER = 0x0004;
        private const int SWP_NOACTIVATE = 0x0010;
        private const int LWA_ALPHA = 0x00000002;
        private static readonly IntPtr HWND_BOTTOM = new IntPtr(1);

        [StructLayout(LayoutKind.Sequential)]
        private struct WINDOWPOS
        {
            public IntPtr hwnd;
            public IntPtr hwndInsertAfter;
            public int x;
            public int y;
            public int cx;
            public int cy;
            public uint flags;
        }

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool SetLayeredWindowAttributes(IntPtr hwnd, uint crKey, byte bAlpha, uint dwFlags);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

        public HiddenRdpHostForm()
        {
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            StartPosition = FormStartPosition.Manual;
            Location = new Point(-20000, -20000);
            ClientSize = new Size(1, 1);
            Opacity = 0.0;
        }

        protected override bool ShowWithoutActivation
        {
            get { return true; }
        }

        protected override CreateParams CreateParams
        {
            get
            {
                var cp = base.CreateParams;
                cp.ExStyle |= WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_TRANSPARENT | WS_EX_LAYERED;
                return cp;
            }
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            try
            {
                SetLayeredWindowAttributes(Handle, 0, 0, LWA_ALPHA);
                SetWindowPos(Handle, HWND_BOTTOM, -20000, -20000, 1, 1, SWP_NOACTIVATE);
            }
            catch { }
        }

        protected override void OnShown(EventArgs e)
        {
            base.OnShown(e);
            try
            {
                SetLayeredWindowAttributes(Handle, 0, 0, LWA_ALPHA);
                SetWindowPos(Handle, HWND_BOTTOM, -20000, -20000, 1, 1, SWP_NOACTIVATE);
            }
            catch { }
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == WM_MOUSEACTIVATE)
            {
                m.Result = new IntPtr(MA_NOACTIVATE);
                return;
            }
            if (m.Msg == WM_WINDOWPOSCHANGING)
            {
                var pos = (WINDOWPOS)Marshal.PtrToStructure(m.LParam, typeof(WINDOWPOS));
                pos.x = -20000;
                pos.y = -20000;
                pos.cx = 1;
                pos.cy = 1;
                pos.hwndInsertAfter = HWND_BOTTOM;
                pos.flags |= SWP_NOACTIVATE;
                pos.flags &= ~((uint)(SWP_NOZORDER | SWP_NOMOVE | SWP_NOSIZE));
                Marshal.StructureToPtr(pos, m.LParam, false);
            }
            base.WndProc(ref m);
        }
    }

    internal static class ChildSessionHost
    {
        // Verified non-scriptable COM interface IIDs & vtable slot indices from C:\Windows\System32\mstscax.dll TypeLib.
        private static readonly Guid IID_IMsTscNonScriptable = new Guid("c1e6743a-41c1-4a74-832a-0dd06c1c7a0e");
        private static readonly Guid IID_IMsRdpClientNonScriptable3 = new Guid("b3378d90-0728-45c7-8ed7-b6159fb92219");
        private static readonly Guid IID_IMsRdpClientNonScriptable4 = new Guid("f50fa8aa-1c7d-4f59-b15c-a90cacae1fcb");
        private static readonly Guid IID_IMsRdpClientNonScriptable5 = new Guid("4f6996d5-d7b1-412c-b0ff-063718566907");

        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        private delegate int PutBstrDelegate(IntPtr self, [MarshalAs(UnmanagedType.BStr)] string value);

        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        private delegate int PutVariantBoolDelegate(IntPtr self, short value);

        private static bool InvokeComPutBstr(object comObj, Guid iid, int vtableSlot, string value)
        {
            IntPtr pUnk = IntPtr.Zero;
            IntPtr pIface = IntPtr.Zero;
            try
            {
                pUnk = Marshal.GetIUnknownForObject(comObj);
                Guid g = iid;
                if (Marshal.QueryInterface(pUnk, ref g, out pIface) != 0 || pIface == IntPtr.Zero) return false;
                IntPtr vtable = Marshal.ReadIntPtr(pIface);
                IntPtr fnPtr = Marshal.ReadIntPtr(vtable, vtableSlot * IntPtr.Size);
                var fn = (PutBstrDelegate)Marshal.GetDelegateForFunctionPointer(fnPtr, typeof(PutBstrDelegate));
                return fn(pIface, value) == 0;
            }
            catch
            {
                return false;
            }
            finally
            {
                if (pIface != IntPtr.Zero) Marshal.Release(pIface);
                if (pUnk != IntPtr.Zero) Marshal.Release(pUnk);
            }
        }

        private static bool InvokeComPutBool(object comObj, Guid iid, int vtableSlot, bool value)
        {
            IntPtr pUnk = IntPtr.Zero;
            IntPtr pIface = IntPtr.Zero;
            try
            {
                pUnk = Marshal.GetIUnknownForObject(comObj);
                Guid g = iid;
                if (Marshal.QueryInterface(pUnk, ref g, out pIface) != 0 || pIface == IntPtr.Zero) return false;
                IntPtr vtable = Marshal.ReadIntPtr(pIface);
                IntPtr fnPtr = Marshal.ReadIntPtr(vtable, vtableSlot * IntPtr.Size);
                var fn = (PutVariantBoolDelegate)Marshal.GetDelegateForFunctionPointer(fnPtr, typeof(PutVariantBoolDelegate));
                // COM VARIANT_BOOL: VARIANT_TRUE = -1, VARIANT_FALSE = 0
                return fn(pIface, value ? (short)-1 : (short)0) == 0;
            }
            catch
            {
                return false;
            }
            finally
            {
                if (pIface != IntPtr.Zero) Marshal.Release(pIface);
                if (pUnk != IntPtr.Zero) Marshal.Release(pUnk);
            }
        }

        private static bool IsCredentialDisconnectReason(int reason, bool sawLogonError)
        {
            if (sawLogonError) return true;
            // Common mstscax disconnect reasons when CredSSP / logon credentials are missing or rejected without CredUI:
            // 2055=LogonFailed, 2056=NoCredentials, 2311/2567/2823/3079/3080/3335/3847/5639=Account/Password/CredSSP auth errors
            return reason == 2055 || reason == 2056 || reason == 2311 || reason == 2567 ||
                   reason == 2823 || reason == 3079 || reason == 3080 || reason == 3335 ||
                   reason == 3847 || reason == 5639 || reason == 6919;
        }

        private static void SplitAccount(string rawAccount, string fallbackDomain, string fallbackUser, out string domain, out string user)
        {
            string trimmed = (rawAccount ?? "").Trim();
            if (string.IsNullOrEmpty(trimmed))
            {
                domain = fallbackDomain ?? "";
                user = fallbackUser ?? "";
                return;
            }
            int slash = trimmed.IndexOf('\\');
            if (slash > 0 && slash < trimmed.Length - 1)
            {
                domain = trimmed.Substring(0, slash);
                user = trimmed.Substring(slash + 1);
                return;
            }
            if (trimmed.Contains("@"))
            {
                domain = "MicrosoftAccount";
                user = trimmed;
                return;
            }
            domain = fallbackDomain ?? "";
            user = trimmed;
        }

        private static readonly string[] RdpClsids =
        {
            "8B918B82-7985-4C24-89DF-C33AD2BBFBCD", // MsTscAx.MsTscAx.10 / MsRdpClient9
            "A0C63C30-F08D-4AB4-907C-34905D770C7D", // MsTscAx.MsTscAx.11
            "A3BC03A0-041D-42E3-AD22-882B7865C9C5"  // MsTscAx.MsTscAx.9
        };

        private static readonly object StdoutLock = new object();

        private static void WriteRawStdout(string rawJsonLine)
        {
            lock (StdoutLock)
            {
                Console.WriteLine(rawJsonLine);
                Console.Out.Flush();
            }
        }

        private static void WriteStdout(object payload)
        {
            WriteRawStdout(JsonWire.Serialize(payload));
        }

        public static int Run(int width, int height, string pipeName, string token)
        {
            // Read initial handshake message from parent (may carry local password in memory only).
            string initLine = Console.ReadLine();
            var initReq = JsonWire.ParseObject(initLine);
            if (initReq == null || JsonWire.GetString(initReq, "cmd") != "init")
            {
                WriteStdout(new Dictionary<string, object>
                {
                    { "type", "error" },
                    { "code", "INVALID_INIT" },
                    { "message", "虚拟桌面宿主进程缺少初始化握手。" }
                });
                return 2;
            }

            string password = JsonWire.GetString(initReq, "password", "");
            string requestedAccount = JsonWire.GetString(initReq, "username", "");
            var initBlockedApps = JsonWire.GetStringList(initReq, "blockedApps");
            string detectedDomain;
            string detectedUser;
            string detectedAccount;
            bool isMicrosoftAccount;
            WtsNative.DetectCurrentAccount(out detectedDomain, out detectedUser, out detectedAccount, out isMicrosoftAccount);

            string authDomain;
            string authUser;
            SplitAccount(requestedAccount, detectedDomain, detectedUser, out authDomain, out authUser);
            string displayAccount = string.IsNullOrEmpty(authDomain) ? authUser : (authDomain + "\\" + authUser);
            bool usingMicrosoftAccount = isMicrosoftAccount || string.Equals(authDomain, "MicrosoftAccount", StringComparison.OrdinalIgnoreCase);

            bool childEnabled;
            if (!WtsNative.WTSIsChildSessionsEnabled(out childEnabled) || !childEnabled)
            {
                WriteStdout(new Dictionary<string, object>
                {
                    { "type", "error" },
                    { "code", "CHILD_SESSIONS_DISABLED" },
                    { "message", "Windows 本地子会话尚未启用，请先在设置中启用后再启动虚拟桌面。" }
                });
                return 1;
            }

            uint existingChild;
            if (WtsNative.WTSGetChildSessionId(out existingChild) && existingChild != uint.MaxValue && existingChild > 0)
            {
                int state = WtsNative.GetSessionState((int)existingChild);
                if (state == 0)
                {
                    WriteStdout(new Dictionary<string, object>
                    {
                        { "type", "error" },
                        { "code", "CHILD_SESSION_IN_USE" },
                        { "message", "当前 Windows 子会话正被其他应用占用（Session " + existingChild + "），请先关闭占用程序后再重试。" }
                    });
                    return 1;
                }
            }

            Application.EnableVisualStyles();
            var form = new HiddenRdpHostForm();

            RdpActiveXHost rdpHost = null;
            foreach (string clsid in RdpClsids)
            {
                try
                {
                    rdpHost = new RdpActiveXHost(clsid) { Dock = DockStyle.Fill };
                    form.Controls.Add(rdpHost);
                    break;
                }
                catch
                {
                    rdpHost = null;
                }
            }

            if (rdpHost == null)
            {
                WriteStdout(new Dictionary<string, object>
                {
                    { "type", "error" },
                    { "code", "RDP_UNAVAILABLE" },
                    { "message", "无法初始化本机 RDP 虚拟桌面控件。" }
                });
                return 1;
            }

            NamedPipeServerStream pipeServer = null;
            StreamReader pipeReader = null;
            StreamWriter pipeWriter = null;
            object pipeLock = new object();
            NamedPipeServerStream inputPipeServer = null;
            StreamReader inputPipeReader = null;
            StreamWriter inputPipeWriter = null;
            object inputPipeLock = new object();
            string pendingStreamStartLine = null;
            bool workerConnected = false;
            bool inputPipeConnected = false;
            bool readyEmitted = false;
            int bootstrapStarted = 0;
            bool sawLogonError = false;
            bool shuttingDown = false;
            int workerShutdownSent = 0;
            string transport = "rdp-host-fallback";
            IConnectionPoint cp = null;
            int eventCookie = 0;
            var rpcQueue = new Queue<string>();
            var rpcQueueLock = new object();
            var rpcQueueEvent = new AutoResetEvent(false);
            var loginCompleteEvent = new ManualResetEventSlim(false);

            Action<bool> notifyWorkerShutdown = preserveApps =>
            {
                if (Interlocked.CompareExchange(ref workerShutdownSent, 1, 0) != 0) return;
                shuttingDown = true;
                rpcQueueEvent.Set();
                try
                {
                    lock (inputPipeLock)
                    {
                        if (inputPipeConnected && inputPipeWriter != null)
                        {
                            inputPipeWriter.WriteLine("{\"cmd\":\"shutdown\"}");
                        }
                    }
                }
                catch { }
                bool lockTaken = false;
                try
                {
                    Monitor.TryEnter(pipeLock, 1500, ref lockTaken);
                    if (lockTaken && workerConnected && pipeWriter != null)
                    {
                        pipeWriter.WriteLine(JsonWire.Serialize(new Dictionary<string, object>
                        {
                            { "id", "shutdown" },
                            { "cmd", "shutdown" },
                            { "preserveApps", preserveApps }
                        }));
                        if (pipeReader != null)
                        {
                            var replyDone = new ManualResetEventSlim(false);
                            var readerRef = pipeReader;
                            ThreadPool.QueueUserWorkItem(_ =>
                            {
                                try { readerRef.ReadLine(); } catch { }
                                finally { replyDone.Set(); }
                            });
                            replyDone.Wait(preserveApps ? 1500 : 3200);
                        }
                    }
                }
                catch { }
                finally
                {
                    if (lockTaken) Monitor.Exit(pipeLock);
                }
            };

            int uiCleanupDone = 0;
            Action cleanup = () =>
            {
                notifyWorkerShutdown(true);
                if (Interlocked.CompareExchange(ref uiCleanupDone, 1, 0) != 0) return;
                try { if (inputPipeWriter != null) inputPipeWriter.Dispose(); } catch { }
                try { if (inputPipeReader != null) inputPipeReader.Dispose(); } catch { }
                try { if (inputPipeServer != null) inputPipeServer.Dispose(); } catch { }
                try { if (pipeWriter != null) pipeWriter.Dispose(); } catch { }
                try { if (pipeReader != null) pipeReader.Dispose(); } catch { }
                try { if (pipeServer != null) pipeServer.Dispose(); } catch { }
                try
                {
                    if (rdpHost.Ocx != null)
                    {
                        rdpHost.Ocx.GetType().InvokeMember("Disconnect", BindingFlags.InvokeMethod, null, rdpHost.Ocx, null);
                    }
                }
                catch { }
                try { if (cp != null && eventCookie != 0) cp.Unadvise(eventCookie); } catch { }
            };

            // Prepare same-user ACL Named Pipes for RPC and dedicated fast input/stream control.
            var pipeSecurity = new PipeSecurity();
            var currentIdentity = WindowsIdentity.GetCurrent();
            if (currentIdentity != null && currentIdentity.User != null)
            {
                pipeSecurity.AddAccessRule(new PipeAccessRule(currentIdentity.User, PipeAccessRights.FullControl, AccessControlType.Allow));
            }
            pipeServer = new NamedPipeServerStream(
                pipeName,
                PipeDirection.InOut,
                1,
                PipeTransmissionMode.Byte,
                PipeOptions.Asynchronous,
                65536,
                65536,
                pipeSecurity);
            inputPipeServer = new NamedPipeServerStream(
                pipeName + "-in",
                PipeDirection.InOut,
                1,
                PipeTransmissionMode.Byte,
                PipeOptions.Asynchronous,
                16384,
                16384,
                pipeSecurity);

            var workerReadyEvent = new ManualResetEventSlim(false);
            var inputReadyEvent = new ManualResetEventSlim(false);
            var pipeAcceptThread = new Thread(() =>
            {
                try
                {
                    pipeServer.WaitForConnection();
                    var utf8 = new UTF8Encoding(false);
                    pipeReader = new StreamReader(pipeServer, utf8, false, 65536, true);
                    pipeWriter = new StreamWriter(pipeServer, utf8, 65536, true) { AutoFlush = true };
                    string helloLine = pipeReader.ReadLine();
                    var hello = JsonWire.ParseObject(helloLine);
                    if (hello != null && JsonWire.GetString(hello, "type") == "hello" &&
                        string.Equals(JsonWire.GetString(hello, "token"), token, StringComparison.Ordinal))
                    {
                        if (initBlockedApps.Count > 0)
                        {
                            try
                            {
                                pipeWriter.WriteLine(JsonWire.Serialize(new Dictionary<string, object>
                                {
                                    { "id", "init-policy" },
                                    { "cmd", "set_policy" },
                                    { "blockedApps", initBlockedApps }
                                }));
                                pipeReader.ReadLine();
                            }
                            catch { }
                        }
                        workerConnected = true;
                        transport = "in-session-pipe";
                        workerReadyEvent.Set();
                    }
                }
                catch { }
            }) { IsBackground = true };
            pipeAcceptThread.Start();

            var inputAcceptThread = new Thread(() =>
            {
                try
                {
                    inputPipeServer.WaitForConnection();
                    var utf8 = new UTF8Encoding(false);
                    inputPipeReader = new StreamReader(inputPipeServer, utf8, false, 4096, true);
                    inputPipeWriter = new StreamWriter(inputPipeServer, utf8, 16384, true) { AutoFlush = true };
                    string helloLine = inputPipeReader.ReadLine();
                    var hello = JsonWire.ParseObject(helloLine);
                    if (hello != null && JsonWire.GetString(hello, "type") == "hello_in" &&
                        string.Equals(JsonWire.GetString(hello, "token"), token, StringComparison.Ordinal))
                    {
                        lock (inputPipeLock)
                        {
                            inputPipeConnected = true;
                            if (!string.IsNullOrEmpty(pendingStreamStartLine) && inputPipeWriter != null)
                            {
                                try { inputPipeWriter.WriteLine(pendingStreamStartLine); } catch { }
                            }
                        }
                        inputReadyEvent.Set();
                    }
                }
                catch { }
            }) { IsBackground = true };
            inputAcceptThread.Start();

            var connectTimeout = new System.Windows.Forms.Timer { Interval = 32000 };

            Action bootstrapWorkerAndEmitReady = () =>
            {
                if (shuttingDown || Interlocked.CompareExchange(ref bootstrapStarted, 1, 0) != 0) return;

                uint childId = 0;
                string workerError = null;
                var deadline = Stopwatch.StartNew();

                // 1. Wait until Windows finishes creating and logging the user into the child session.
                // On cold boots, OnConnected fires 2-8s BEFORE winlogon/explorer finishes creating the user token.
                while (!shuttingDown && deadline.ElapsedMilliseconds < 15000)
                {
                    if (WtsNative.WTSGetChildSessionId(out childId) && childId != uint.MaxValue && childId > 0)
                    {
                        if (WtsNative.IsSessionLoggedOn((int)childId))
                        {
                            break;
                        }
                    }
                    if (loginCompleteEvent.IsSet)
                    {
                        Thread.Sleep(200);
                    }
                    else
                    {
                        loginCompleteEvent.Wait(250);
                    }
                }

                // 2. Give explorer.exe a short window to initialize the desktop shell so the first frame is not blank.
                if (!shuttingDown && childId != uint.MaxValue && childId > 0)
                {
                    var shellWait = Stopwatch.StartNew();
                    while (!shuttingDown && shellWait.ElapsedMilliseconds < 2500 && !WtsNative.HasSessionShellProcess((int)childId))
                    {
                        Thread.Sleep(200);
                    }
                }

                // 3. Launch the in-session worker with retries until both RPC and fast-input pipes connect.
                if (!shuttingDown && childId != uint.MaxValue && childId > 0)
                {
                    workerError = TryLaunchInSessionWorkerWithRetry((int)childId, pipeName, token, workerReadyEvent, () => shuttingDown);
                    if (workerConnected && !inputPipeConnected)
                    {
                        inputReadyEvent.Wait(3500);
                    }
                }
                else
                {
                    workerError = "Child session did not finish interactive logon within timeout";
                }

                if (shuttingDown) return;

                try { form.BeginInvoke((Action)(() => connectTimeout.Stop())); } catch { }

                // Never emit a fake ready state that falls back to a 1x1 transparent PrintWindow (black screen).
                if (!workerConnected)
                {
                    readyEmitted = true;
                    WriteStdout(new Dictionary<string, object>
                    {
                        { "type", "error" },
                        { "code", "WORKER_START_FAILED" },
                        { "sessionId", (int)childId },
                        { "workerError", workerError ?? "unknown" },
                        { "message", "虚拟桌面子会话已建立，但内部画面采集进程未能就绪（" + (workerError ?? "连接超时") + "）。请重新点击启动重试。" }
                    });
                    try { form.BeginInvoke((Action)(() => { cleanup(); form.Close(); })); } catch { }
                    return;
                }

                readyEmitted = true;
                WriteStdout(new Dictionary<string, object>
                {
                    { "type", "ready" },
                    { "width", width },
                    { "height", height },
                    { "transport", transport },
                    { "sessionId", (int)childId },
                    { "workerConnected", workerConnected },
                    { "inputPipeConnected", inputPipeConnected },
                    { "workerError", workerError ?? "" }
                });
            };

            connectTimeout.Tick += (s, e) =>
            {
                connectTimeout.Stop();
                if (!readyEmitted && !shuttingDown)
                {
                    bool needsCred = string.IsNullOrEmpty(password) || sawLogonError;
                    WriteStdout(new Dictionary<string, object>
                    {
                        { "type", "error" },
                        { "code", needsCred ? "CREDENTIAL_REQUIRED" : "CONNECT_TIMEOUT" },
                        { "accountName", displayAccount },
                        { "isMicrosoftAccount", usingMicrosoftAccount },
                        { "message", needsCred
                            ? (usingMicrosoftAccount
                                ? "需要输入 Microsoft 账户密码以启动本地虚拟桌面（非开机 PIN 码）。"
                                : "需要输入当前 Windows 账户密码以启动本地虚拟桌面。")
                            : "连接本地 Windows 子会话超时，请重试。" }
                    });
                    cleanup();
                    form.Close();
                }
            };

            form.Load += (s, e) =>
            {
                try
                {
                    object ocx = rdpHost.Ocx;
                    var cpc = ocx as IConnectionPointContainer;
                    if (cpc != null)
                    {
                        Guid iid = typeof(IMsTscAxEvents).GUID;
                        cpc.FindConnectionPoint(ref iid, out cp);
                        var sink = new HostRdpEventSink
                        {
                            LoginComplete = () =>
                            {
                                loginCompleteEvent.Set();
                                ThreadPool.QueueUserWorkItem(_ => bootstrapWorkerAndEmitReady());
                            },
                            Connected = () =>
                            {
                                // Fallback if OnLoginComplete is delayed or suppressed in headless mode.
                                // bootstrapWorkerAndEmitReady still waits for WTS interactive logon before launching the worker.
                                var fallbackTimer = new System.Windows.Forms.Timer { Interval = 3000 };
                                fallbackTimer.Tick += (ts, te) =>
                                {
                                    fallbackTimer.Stop();
                                    fallbackTimer.Dispose();
                                    if (!readyEmitted && !shuttingDown)
                                    {
                                        ThreadPool.QueueUserWorkItem(_ => bootstrapWorkerAndEmitReady());
                                    }
                                };
                                fallbackTimer.Start();
                            },
                            LogonError = errCode =>
                            {
                                sawLogonError = true;
                            },
                            Disconnected = reason =>
                            {
                                connectTimeout.Stop();
                                if (!shuttingDown)
                                {
                                    bool credFailure = !readyEmitted && IsCredentialDisconnectReason(reason, sawLogonError);
                                    string errMsg = credFailure
                                        ? (!string.IsNullOrEmpty(password)
                                            ? (usingMicrosoftAccount
                                                ? "Windows 账户密码验证未通过，请确认填写的是 Microsoft 账户密码（不是开机 PIN 码）。"
                                                : "Windows 账户密码验证未通过，请重新输入正确的本机登录密码。")
                                            : (usingMicrosoftAccount
                                                ? "当前账户启用了 Windows Hello / Microsoft 账户登录，请输入 Microsoft 账户密码（非 PIN 码）以启动虚拟桌面。"
                                                : "需要输入当前 Windows 账户密码以启动本地虚拟桌面。"))
                                        : ("本地虚拟桌面连接已断开（原因码：" + reason + "）。");
                                    WriteStdout(new Dictionary<string, object>
                                    {
                                        { "type", readyEmitted ? "disconnected" : "error" },
                                        { "code", credFailure ? "CREDENTIAL_REQUIRED" : "RDP_DISCONNECTED" },
                                        { "reason", reason },
                                        { "accountName", displayAccount },
                                        { "isMicrosoftAccount", usingMicrosoftAccount },
                                        { "message", errMsg }
                                    });
                                    cleanup();
                                    form.Close();
                                }
                            },
                            FatalError = errCode =>
                            {
                                connectTimeout.Stop();
                                if (!shuttingDown)
                                {
                                    WriteStdout(new Dictionary<string, object>
                                    {
                                        { "type", "error" },
                                        { "code", "RDP_FATAL" },
                                        { "message", "本地虚拟桌面出现严重错误（错误码：" + errCode + "）。" }
                                    });
                                    cleanup();
                                    form.Close();
                                }
                            }
                        };
                        cp.Advise(sink, out eventCookie);
                    }

                    SetProperty(ocx, "Server", "localhost");
                    SetProperty(ocx, "DesktopWidth", width);
                    SetProperty(ocx, "DesktopHeight", height);
                    SetProperty(ocx, "ColorDepth", 32);

                    // Suppress all native Windows Security Center / CredUI popups via non-scriptable COM interfaces
                    // so credential prompts are always handled cleanly inside CSEP's conversation UI.
                    InvokeComPutBool(ocx, IID_IMsRdpClientNonScriptable3, 19, false); // PromptForCredentials = false
                    InvokeComPutBool(ocx, IID_IMsRdpClientNonScriptable3, 21, true);  // NegotiateSecurityLayer = true
                    InvokeComPutBool(ocx, IID_IMsRdpClientNonScriptable3, 23, true);  // EnableCredSspSupport = true
                    InvokeComPutBool(ocx, IID_IMsRdpClientNonScriptable4, 47, false); // PromptForCredsOnClient = false
                    InvokeComPutBool(ocx, IID_IMsRdpClientNonScriptable5, 58, true);  // DisableConnectionBar = true
                    InvokeComPutBool(ocx, IID_IMsRdpClientNonScriptable5, 63, false); // AllowPromptingForCredentials = false

                    if (!string.IsNullOrEmpty(password))
                    {
                        if (!string.IsNullOrEmpty(authDomain)) SetProperty(ocx, "Domain", authDomain);
                        if (!string.IsNullOrEmpty(authUser)) SetProperty(ocx, "UserName", authUser);
                        // IMsTscNonScriptable::put_ClearTextPassword (vtable slot 3) — IDispatch cannot set this property!
                        InvokeComPutBstr(ocx, IID_IMsTscNonScriptable, 3, password);
                    }

                    object adv = GetProperty(ocx, "AdvancedSettings9") ?? GetProperty(ocx, "AdvancedSettings8") ?? GetProperty(ocx, "AdvancedSettings7");
                    if (adv != null)
                    {
                        SetProperty(adv, "EnableCredSspSupport", true);
                        SetProperty(adv, "AuthenticationLevel", 0u);
                        SetProperty(adv, "NegotiateSecurityLayer", true);
                        SetProperty(adv, "DisplayConnectionBar", false);
                        SetProperty(adv, "PinConnectionBar", false);
                        SetProperty(adv, "GrabFocusOnConnect", false);
                        SetProperty(adv, "EnableWindowsKey", 0);
                        SetProperty(adv, "SmartSizing", false);
                        SetProperty(adv, "AudioRedirectionMode", 2u);
                    }

                    var ext = ocx as IMsRdpExtendedSettings;
                    if (ext != null)
                    {
                        object childFlag = true;
                        ext.set_Property("ConnectToChildSession", ref childFlag);
                    }

                    connectTimeout.Start();
                    ocx.GetType().InvokeMember("Connect", BindingFlags.InvokeMethod, null, ocx, null);
                }
                catch (Exception ex)
                {
                    WriteStdout(new Dictionary<string, object>
                    {
                        { "type", "error" },
                        { "code", "CONNECT_EXCEPTION" },
                        { "message", "启动本地虚拟桌面失败：" + ex.Message }
                    });
                    cleanup();
                    form.Close();
                }
            };

            // Dedicated RPC worker thread so synchronous screenshots never block fast_input forwarding on stdin.
            var rpcWorkerThread = new Thread(() =>
            {
                while (!shuttingDown)
                {
                    string line = null;
                    lock (rpcQueueLock)
                    {
                        if (rpcQueue.Count > 0) line = rpcQueue.Dequeue();
                    }
                    if (line == null)
                    {
                        rpcQueueEvent.WaitOne(200);
                        continue;
                    }

                    var req = JsonWire.ParseObject(line);
                    if (req == null) continue;
                    string id = JsonWire.GetString(req, "id");
                    string cmd = JsonWire.GetString(req, "cmd");

                    try
                    {
                        if (workerConnected)
                        {
                            string rawReply;
                            lock (pipeLock)
                            {
                                pipeWriter.WriteLine(line);
                                rawReply = pipeReader.ReadLine();
                            }
                            if (string.IsNullOrEmpty(rawReply)) throw new IOException("虚拟桌面内部工作进程已断开。");
                            WriteRawStdout(rawReply);
                        }
                        else
                        {
                            WriteStdout(new Dictionary<string, object>
                            {
                                { "id", id },
                                { "ok", false },
                                { "error", "子会话内画面与交互工作进程未就绪，请重新启动虚拟桌面。" }
                            });
                        }
                    }
                    catch (Exception ex)
                    {
                        WriteStdout(new Dictionary<string, object>
                        {
                            { "id", id },
                            { "ok", false },
                            { "error", ex.Message }
                        });
                    }
                }
            }) { IsBackground = true };
            rpcWorkerThread.Start();

            // Stdin JSON-RPC + fast-input dispatcher on dedicated high-priority reader thread.
            var commandThread = new Thread(() =>
            {
                try
                {
                    string line;
                    while ((line = Console.ReadLine()) != null)
                    {
                        // Fast path: forward high-frequency human input & stream control directly over inputPipe without waiting on RPCs.
                        if (line.StartsWith("{\"cmd\":\"fast_input\"", StringComparison.Ordinal) ||
                            line.StartsWith("{\"cmd\":\"stream_", StringComparison.Ordinal))
                        {
                            try
                            {
                                lock (inputPipeLock)
                                {
                                    if (line.StartsWith("{\"cmd\":\"stream_start\"", StringComparison.Ordinal))
                                    {
                                        pendingStreamStartLine = line;
                                    }
                                    else if (line.StartsWith("{\"cmd\":\"stream_stop\"", StringComparison.Ordinal))
                                    {
                                        pendingStreamStartLine = null;
                                    }
                                    if (inputPipeConnected && inputPipeWriter != null)
                                    {
                                        inputPipeWriter.WriteLine(line);
                                    }
                                }
                            }
                            catch { }
                            continue;
                        }

                        var req = JsonWire.ParseObject(line);
                        if (req == null) continue;
                        string id = JsonWire.GetString(req, "id");
                        string cmd = JsonWire.GetString(req, "cmd");

                        if (cmd == "shutdown")
                        {
                            bool preserveApps = JsonWire.GetBool(req, "preserveApps", true);
                            notifyWorkerShutdown(preserveApps);
                            WriteStdout(new Dictionary<string, object> { { "id", id }, { "ok", true } });
                            try { form.BeginInvoke((Action)(() => { cleanup(); form.Close(); })); } catch { }
                            break;
                        }

                        lock (rpcQueueLock)
                        {
                            rpcQueue.Enqueue(line);
                        }
                        rpcQueueEvent.Set();
                    }
                }
                catch { }
                finally
                {
                    if (!shuttingDown)
                    {
                        notifyWorkerShutdown(true);
                        try { form.BeginInvoke((Action)(() => { cleanup(); form.Close(); })); } catch { }
                    }
                }
            }) { IsBackground = true, Priority = ThreadPriority.AboveNormal };
            commandThread.Start();

            Application.Run(form);
            cleanup();
            return 0;
        }

        private static string TryLaunchInSessionWorkerWithRetry(
            int childSessionId,
            string pipeName,
            string token,
            ManualResetEventSlim workerReadyEvent,
            Func<bool> isShuttingDown)
        {
            string lastError = "In-session worker did not connect";
            for (int attempt = 1; attempt <= 6; attempt++)
            {
                if (isShuttingDown() || workerReadyEvent.IsSet) return null;
                lastError = TryLaunchInSessionWorkerOnce(childSessionId, pipeName, token, workerReadyEvent, attempt == 1 ? 3500 : 2800);
                if (workerReadyEvent.IsSet) return null;
                if (attempt < 6 && !isShuttingDown())
                {
                    Thread.Sleep(500);
                }
            }
            return workerReadyEvent.IsSet ? null : lastError;
        }

        private static string TryLaunchInSessionWorkerOnce(
            int childSessionId,
            string pipeName,
            string token,
            ManualResetEventSlim workerReadyEvent,
            int waitMs)
        {
            const int TASK_CREATE_OR_UPDATE = 6;
            const int TASK_LOGON_INTERACTIVE_TOKEN = 3;
            const int TASK_ACTION_EXEC = 0;
            const int TASK_RUN_IGNORE_CONSTRAINTS = 2;
            const int TASK_RUN_USE_SESSION_ID = 4;

            string taskName = "CSEP-VirtualDesktopWorker-" + Guid.NewGuid().ToString("N").Substring(0, 12);
            dynamic service = null;
            dynamic folder = null;
            try
            {
                Type schedType = Type.GetTypeFromProgID("Schedule.Service");
                if (schedType == null) return "Schedule.Service ProgID unavailable";
                service = Activator.CreateInstance(schedType);
                service.Connect();
                folder = service.GetFolder("\\");

                dynamic taskDef = service.NewTask(0);
                taskDef.RegistrationInfo.Description = "CSEP Local Virtual Desktop In-Session Worker";
                taskDef.Settings.Enabled = true;
                taskDef.Settings.Hidden = true;
                taskDef.Settings.DisallowStartIfOnBatteries = false;
                taskDef.Settings.StopIfGoingOnBatteries = false;
                taskDef.Settings.ExecutionTimeLimit = "PT0S";

                string selfPath = Assembly.GetExecutingAssembly().Location;
                string workerPath = Path.Combine(Path.GetDirectoryName(selfPath) ?? "", "Computer-Use-worker.exe");
                dynamic execAction = taskDef.Actions.Create(TASK_ACTION_EXEC);
                // Prefer the /target:winexe binary so no Windows Terminal / console window opens inside the child session.
                execAction.Path = File.Exists(workerPath) ? workerPath : selfPath;
                execAction.Arguments = "--worker --pipe " + pipeName + " --token " + token;

                dynamic registered = folder.RegisterTaskDefinition(
                    taskName,
                    taskDef,
                    TASK_CREATE_OR_UPDATE,
                    null,
                    null,
                    TASK_LOGON_INTERACTIVE_TOKEN,
                    null);

                registered.RunEx(null, TASK_RUN_USE_SESSION_ID | TASK_RUN_IGNORE_CONSTRAINTS, childSessionId, null);
                if (!workerReadyEvent.Wait(waitMs))
                {
                    int lastResult = 0;
                    try { lastResult = (int)registered.LastTaskResult; } catch { }
                    return "worker did not connect within " + waitMs + "ms (taskResult=0x" + lastResult.ToString("X") + ")";
                }
                return null;
            }
            catch (Exception ex)
            {
                return ex.Message;
            }
            finally
            {
                try { if (folder != null) folder.DeleteTask(taskName, 0); } catch { }
                try { if (folder != null) Marshal.ReleaseComObject(folder); } catch { }
                try { if (service != null) Marshal.ReleaseComObject(service); } catch { }
            }
        }

        private static void SetProperty(object obj, string name, object value)
        {
            try
            {
                obj.GetType().InvokeMember(name, BindingFlags.SetProperty, null, obj, new object[] { value });
            }
            catch { }
        }

        private static object GetProperty(object obj, string name)
        {
            try
            {
                return obj.GetType().InvokeMember(name, BindingFlags.GetProperty, null, obj, null);
            }
            catch
            {
                return null;
            }
        }
    }
}
