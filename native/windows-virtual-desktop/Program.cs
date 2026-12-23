using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Web.Script.Serialization;

namespace CsepVirtualDesktop
{
    internal static class JsonWire
    {
        private static readonly JavaScriptSerializer Serializer = new JavaScriptSerializer
        {
            MaxJsonLength = 32 * 1024 * 1024
        };

        public static string Serialize(object value)
        {
            return Serializer.Serialize(value);
        }

        public static Dictionary<string, object> ParseObject(string line)
        {
            if (string.IsNullOrWhiteSpace(line)) return null;
            string cleaned = line.Trim().TrimStart('\uFEFF');
            if (string.IsNullOrEmpty(cleaned)) return null;
            try
            {
                return Serializer.Deserialize<Dictionary<string, object>>(cleaned);
            }
            catch
            {
                return null;
            }
        }

        public static string GetString(Dictionary<string, object> map, string key, string fallback = "")
        {
            object val;
            if (map == null || !map.TryGetValue(key, out val) || val == null) return fallback;
            return Convert.ToString(val) ?? fallback;
        }

        public static int GetInt(Dictionary<string, object> map, string key, int fallback = 0)
        {
            object val;
            if (map == null || !map.TryGetValue(key, out val) || val == null) return fallback;
            try { return Convert.ToInt32(val); } catch { return fallback; }
        }

        public static bool GetBool(Dictionary<string, object> map, string key, bool fallback = false)
        {
            object val;
            if (map == null || !map.TryGetValue(key, out val) || val == null) return fallback;
            try { return Convert.ToBoolean(val); } catch { return fallback; }
        }

        public static List<string> GetStringList(Dictionary<string, object> map, string key)
        {
            var result = new List<string>();
            object val;
            if (map == null || !map.TryGetValue(key, out val) || val == null) return result;
            var enumerable = val as System.Collections.IEnumerable;
            if (enumerable == null || val is string) return result;
            foreach (var item in enumerable)
            {
                if (item != null) result.Add(Convert.ToString(item));
            }
            return result;
        }
    }

    internal static class WtsNative
    {
        [StructLayout(LayoutKind.Sequential)]
        public struct WTS_SESSION_INFO
        {
            public int SessionId;
            [MarshalAs(UnmanagedType.LPStr)]
            public string pWinStationName;
            public int State;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct USER_INFO_24
        {
            public int usri24_internet_identity;
            public uint usri24_flags;
            public string usri24_internet_provider_name;
            public string usri24_internet_principal_name;
            public IntPtr usri24_user_sid;
        }

        [DllImport("netapi32.dll", CharSet = CharSet.Unicode)]
        private static extern int NetUserGetInfo(string servername, string username, int level, out IntPtr bufptr);

        [DllImport("netapi32.dll")]
        private static extern int NetApiBufferFree(IntPtr buffer);

        public static void DetectCurrentAccount(out string domain, out string username, out string displayAccount, out bool isMicrosoftAccount)
        {
            domain = Environment.UserDomainName ?? "";
            username = Environment.UserName ?? "";
            isMicrosoftAccount = false;
            try
            {
                IntPtr ptr;
                if (NetUserGetInfo(null, username, 24, out ptr) == 0 && ptr != IntPtr.Zero)
                {
                    try
                    {
                        var info = (USER_INFO_24)Marshal.PtrToStructure(ptr, typeof(USER_INFO_24));
                        if (info.usri24_internet_identity != 0 && !string.IsNullOrEmpty(info.usri24_internet_principal_name))
                        {
                            string provider = string.IsNullOrEmpty(info.usri24_internet_provider_name)
                                ? "MicrosoftAccount"
                                : info.usri24_internet_provider_name;
                            domain = provider;
                            username = info.usri24_internet_principal_name;
                            isMicrosoftAccount = string.Equals(provider, "MicrosoftAccount", StringComparison.OrdinalIgnoreCase);
                        }
                    }
                    finally
                    {
                        NetApiBufferFree(ptr);
                    }
                }
            }
            catch { }
            displayAccount = string.IsNullOrEmpty(domain) ? username : (domain + "\\" + username);
        }

        [DllImport("wtsapi32.dll", SetLastError = true)]
        public static extern bool WTSIsChildSessionsEnabled(out bool enabled);

        [DllImport("wtsapi32.dll", SetLastError = true)]
        public static extern bool WTSEnableChildSessions(bool enable);

        [DllImport("wtsapi32.dll", SetLastError = true)]
        public static extern bool WTSGetChildSessionId(out uint sessionId);

        [DllImport("wtsapi32.dll", SetLastError = true)]
        public static extern bool WTSEnumerateSessions(
            IntPtr hServer,
            int reserved,
            int version,
            out IntPtr ppSessionInfo,
            out int pCount);

        [DllImport("wtsapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool WTSQuerySessionInformation(
            IntPtr hServer,
            int sessionId,
            int wtsInfoClass,
            out IntPtr ppBuffer,
            out int pBytesReturned);

        [DllImport("wtsapi32.dll")]
        public static extern void WTSFreeMemory(IntPtr pMemory);

        public static string GetSessionUserName(int targetSessionId)
        {
            if (targetSessionId <= 0) return "";
            IntPtr ptr;
            int bytes;
            if (!WTSQuerySessionInformation(IntPtr.Zero, targetSessionId, 5 /* WTSUserName */, out ptr, out bytes) || ptr == IntPtr.Zero)
            {
                return "";
            }
            try
            {
                return Marshal.PtrToStringUni(ptr) ?? "";
            }
            finally
            {
                WTSFreeMemory(ptr);
            }
        }

        public static bool IsSessionLoggedOn(int targetSessionId)
        {
            return targetSessionId > 0 && GetSessionState(targetSessionId) == 0 && !string.IsNullOrEmpty(GetSessionUserName(targetSessionId));
        }

        public static bool HasSessionShellProcess(int targetSessionId)
        {
            if (targetSessionId <= 0) return false;
            try
            {
                foreach (var proc in System.Diagnostics.Process.GetProcessesByName("explorer"))
                {
                    try
                    {
                        if (proc.SessionId == targetSessionId) return true;
                    }
                    catch { }
                    finally
                    {
                        try { proc.Dispose(); } catch { }
                    }
                }
            }
            catch { }
            return false;
        }

        public static Dictionary<string, object> Probe()
        {
            bool childEnabled = false;
            bool checkOk = false;
            int checkErr = 0;
            try
            {
                checkOk = WTSIsChildSessionsEnabled(out childEnabled);
                checkErr = Marshal.GetLastWin32Error();
            }
            catch
            {
                checkOk = false;
            }

            uint childSessionId = uint.MaxValue;
            bool hasChild = false;
            int childState = -1;
            try
            {
                if (WTSGetChildSessionId(out childSessionId) && childSessionId != uint.MaxValue && childSessionId > 0)
                {
                    hasChild = true;
                    childState = GetSessionState((int)childSessionId);
                }
            }
            catch
            {
                hasChild = false;
            }

            string mstscPath = Path.Combine(Environment.SystemDirectory, "mstscax.dll");
            bool rdpAvailable = File.Exists(mstscPath);
            bool activeConflict = hasChild && childState == 0; // WTSActive == 0

            string summary;
            bool ready = checkOk && childEnabled && rdpAvailable;
            if (!rdpAvailable)
            {
                summary = "当前系统缺少远程桌面控件 (mstscax.dll)，无法建立本地虚拟桌面。";
            }
            else if (!checkOk || !childEnabled)
            {
                summary = "尚未开启 Windows 本地子会话功能，请点击下方按钮完成一次系统启用。";
            }
            else if (activeConflict)
            {
                summary = "Windows 本地子会话已就绪，但当前检测到其他程序正占用子会话（Session " + childSessionId + "），请先关闭占用程序后再启动。";
            }
            else
            {
                summary = "Windows 本地子会话已就绪，可通过本机环回连接独立 1280×800 虚拟桌面。";
            }

            string detectedDomain;
            string detectedUser;
            string detectedAccount;
            bool isMsAccount;
            DetectCurrentAccount(out detectedDomain, out detectedUser, out detectedAccount, out isMsAccount);

            return new Dictionary<string, object>
            {
                { "ready", ready },
                { "summary", summary },
                { "childSessionsEnabled", checkOk && childEnabled },
                { "activeChildSessionId", hasChild ? (object)(int)childSessionId : null },
                { "activeChildSessionState", childState },
                { "rdpControlAvailable", rdpAvailable },
                { "helperCompiled", true },
                { "accountName", detectedAccount },
                { "isMicrosoftAccount", isMsAccount },
                { "checkError", checkErr }
            };
        }

        public static int GetSessionState(int targetSessionId)
        {
            IntPtr ptr;
            int count;
            if (!WTSEnumerateSessions(IntPtr.Zero, 0, 1, out ptr, out count)) return -1;
            try
            {
                int sz = Marshal.SizeOf(typeof(WTS_SESSION_INFO));
                for (int i = 0; i < count; i++)
                {
                    var info = (WTS_SESSION_INFO)Marshal.PtrToStructure(IntPtr.Add(ptr, i * sz), typeof(WTS_SESSION_INFO));
                    if (info.SessionId == targetSessionId) return info.State;
                }
                return -1;
            }
            finally
            {
                WTSFreeMemory(ptr);
            }
        }
    }

    internal static class Program
    {
        [STAThread]
        public static int Main(string[] args)
        {
            if (args.Length == 0)
            {
                try { Console.Error.WriteLine("Usage: csep-virtual-desktop.exe --probe | --enable-child-sessions | --host ... | --worker ..."); } catch { }
                return 2;
            }

            string mode = args[0];
            if (mode != "--worker")
            {
                // /target:winexe has no attached console; guard encoding calls so GUI/non-console invocations never crash.
                try { Console.InputEncoding = new UTF8Encoding(false); } catch { }
                try { Console.OutputEncoding = new UTF8Encoding(false); } catch { }
            }

            if (mode == "--probe")
            {
                Console.WriteLine(JsonWire.Serialize(WtsNative.Probe()));
                return 0;
            }

            if (mode == "--enable-child-sessions")
            {
                bool ok = WtsNative.WTSEnableChildSessions(true);
                int err = Marshal.GetLastWin32Error();
                var result = WtsNative.Probe();
                result["enableOk"] = ok;
                result["enableError"] = err;
                Console.WriteLine(JsonWire.Serialize(result));
                return ok ? 0 : 1;
            }

            if (mode == "--host")
            {
                int width = ParseIntArg(args, "--width", 1280);
                int height = ParseIntArg(args, "--height", 800);
                string pipeName = ParseStringArg(args, "--pipe", "csep-vdesktop-" + Guid.NewGuid().ToString("N"));
                string token = ParseStringArg(args, "--token", Guid.NewGuid().ToString("N"));
                return ChildSessionHost.Run(width, height, pipeName, token);
            }

            if (mode == "--worker")
            {
                string pipeName = ParseStringArg(args, "--pipe", "");
                string token = ParseStringArg(args, "--token", "");
                if (string.IsNullOrEmpty(pipeName) || string.IsNullOrEmpty(token)) return 2;
                return InSessionWorker.Run(pipeName, token);
            }

            Console.Error.WriteLine("Unknown mode: " + mode);
            return 2;
        }

        private static string ParseStringArg(string[] args, string flag, string fallback)
        {
            for (int i = 1; i < args.Length - 1; i++)
            {
                if (string.Equals(args[i], flag, StringComparison.OrdinalIgnoreCase)) return args[i + 1];
            }
            return fallback;
        }

        private static int ParseIntArg(string[] args, string flag, int fallback)
        {
            string raw = ParseStringArg(args, flag, null);
            int parsed;
            return raw != null && int.TryParse(raw, out parsed) ? parsed : fallback;
        }
    }
}
