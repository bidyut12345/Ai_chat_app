// RiSriGPT Remote Desktop Windows Service & Console Session Agent.
// Pure C# 5 — compiles with stock .NET Framework 4.x csc.exe (zero external dependencies).
//
// Security design:
// - Service runs in Session 0 under NT AUTHORITY\SYSTEM via SCM (`--service`).
// - Never opens, inspects, or duplicates tokens from winlogon.exe or any other user process.
//   To launch the console session agent, duplicates its OWN SYSTEM token, sets TokenSessionId
//   to WTSGetActiveConsoleSessionId(), and calls CreateProcessAsUser into WinSta0\Default.
// - Never stores, caches, or logs any keyboard input, passwords, or PINs.
// - Strictly refuses lock-screen capture/input/SAS whenever ANY active RDP session is connected
//   (WTSActive && WTSClientProtocolType == WTS_PROTOCOL_TYPE_RDP).
// - Control pipe DACL restricts access strictly to SYSTEM, BUILTIN\Administrators, and the
//   single explicitly configured AllowedSid (HKLM\SOFTWARE\RiSriGPT\RemoteDesktop\AllowedSid).
//   Private agent pipe DACL restricts access strictly to SYSTEM and BUILTIN\Administrators.

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.ServiceProcess;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

namespace RiSriGPT.RemoteService
{
    internal static class Program
    {
        public const string ServiceName = "RiSriGPTRemoteDesktop";
        public const string ServiceVersion = "1.0.0";
        public const string DefaultPipeName = "RiSriGPT.RemoteDesktop";
        public const string RegistryKeyPath = @"SOFTWARE\RiSriGPT\RemoteDesktop";

        private static int Main(string[] args)
        {
            bool runService = false;
            bool runAgent = false;
            bool runSelfTest = false;
            string pipeName = DefaultPipeName;
            string allowedSid = null;
            int parentPid = 0;

            for (int i = 0; i < args.Length; i++)
            {
                string a = args[i];
                if (string.Equals(a, "--service", StringComparison.OrdinalIgnoreCase)) runService = true;
                else if (string.Equals(a, "--agent", StringComparison.OrdinalIgnoreCase)) runAgent = true;
                else if (string.Equals(a, "--self-test", StringComparison.OrdinalIgnoreCase)) runSelfTest = true;
                else if (string.Equals(a, "--pipe", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length) pipeName = args[++i];
                else if (string.Equals(a, "--allowed-sid", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length) allowedSid = args[++i];
                else if (string.Equals(a, "--parent-pid", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length) int.TryParse(args[++i], out parentPid);
            }

            if (runSelfTest)
            {
                return SelfTest.Run();
            }

            if (runAgent)
            {
                return SessionAgent.Run(pipeName, parentPid);
            }

            if (runService || !Environment.UserInteractive)
            {
                ServiceBase.Run(new RemoteDesktopServiceHost(pipeName, allowedSid));
                return 0;
            }

            Console.WriteLine("RiSriGPT Remote Desktop Service v" + ServiceVersion);
            Console.WriteLine("Usage:");
            Console.WriteLine("  --service [--pipe NAME] [--allowed-sid SID]");
            Console.WriteLine("  --agent --pipe NAME --parent-pid PID");
            Console.WriteLine("  --self-test");
            return 0;
        }
    }

    internal static class JsonUtil
    {
        public static void Esc(StringBuilder sb, string s)
        {
            if (s == null) return;
            for (int i = 0; i < s.Length; i++)
            {
                char c = s[i];
                if (c == '\\') sb.Append("\\\\");
                else if (c == '"') sb.Append("\\\"");
                else if (c == '\r') sb.Append("\\r");
                else if (c == '\n') sb.Append("\\n");
                else if (c == '\t') sb.Append("\\t");
                else if (c < 32) sb.Append("\\u").Append(((int)c).ToString("x4"));
                else sb.Append(c);
            }
        }

        public static string Error(string id, string code, string message, string extraJson)
        {
            StringBuilder sb = new StringBuilder(256);
            sb.Append("{\"id\":").Append(string.IsNullOrEmpty(id) ? "0" : id)
              .Append(",\"ok\":false,\"code\":\""); Esc(sb, code);
            sb.Append("\",\"error\":\""); Esc(sb, message);
            sb.Append('"');
            if (!string.IsNullOrEmpty(extraJson)) sb.Append(',').Append(extraJson);
            sb.Append('}');
            return sb.ToString();
        }
    }

    internal sealed class SessionSnapshot
    {
        public bool rdpConnected;
        public int rdpSessionId = -1;
        public string rdpUser = "";
        public int consoleSessionId = -1;
        public int consoleConnectState = -1;
        public bool consoleActive;
        public string consoleUser = "";
        public bool sasAvailable;
        public int sasPolicyValue;
    }

    internal static class Native
    {
        public const uint SRCCOPY = 0x00CC0020;
        public const int COLORONCOLOR = 3;
        public const int HALFTONE = 4;

        public const uint INPUT_MOUSE = 0;
        public const uint INPUT_KEYBOARD = 1;
        public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
        public const uint MOUSEEVENTF_LEFTUP = 0x0004;
        public const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
        public const uint MOUSEEVENTF_RIGHTUP = 0x0010;
        public const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
        public const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
        public const uint MOUSEEVENTF_WHEEL = 0x0800;
        public const uint MOUSEEVENTF_HWHEEL = 0x01000;
        public const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
        public const uint KEYEVENTF_KEYUP = 0x0002;
        public const uint KEYEVENTF_UNICODE = 0x0004;

        public const int CURSOR_SHOWING = 0x00000001;
        public const uint DI_NORMAL = 0x0003;
        public const int UOI_NAME = 2;

        public const uint DESKTOP_READOBJECTS = 0x0001;
        public const uint DESKTOP_CREATEWINDOW = 0x0002;
        public const uint DESKTOP_ENUMERATE = 0x0040;
        public const uint DESKTOP_WRITEOBJECTS = 0x0080;
        public const uint DESKTOP_SWITCHDESKTOP = 0x0100;
        public const uint DESKTOP_GENERIC_ALL = 0x01FF;

        public const int WTSActive = 0;
        public const int WTSConnected = 1;
        public const int WTSDisconnected = 4;
        public const int WTSUserName = 5;
        public const int WTSClientProtocolType = 16;
        public const ushort WTS_PROTOCOL_TYPE_RDP = 2;

        public const uint TOKEN_ASSIGN_PRIMARY = 0x0001;
        public const uint TOKEN_DUPLICATE = 0x0002;
        public const uint TOKEN_QUERY = 0x0008;
        public const uint TOKEN_ADJUST_DEFAULT = 0x0080;
        public const uint TOKEN_ADJUST_SESSIONID = 0x0100;
        public const uint TOKEN_ALL_ACCESS = 0x000F01FF;
        public const uint MAXIMUM_ALLOWED = 0x02000000;
        public const int TokenSessionId = 12;
        public const int SecurityImpersonation = 2;
        public const int TokenPrimary = 1;
        public const uint CREATE_NO_WINDOW = 0x08000000;
        public const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;

        [StructLayout(LayoutKind.Sequential)]
        public struct WTS_SESSION_INFO
        {
            public int SessionId;
            [MarshalAs(UnmanagedType.LPTStr)]
            public string pWinStationName;
            public int State;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct STARTUPINFO
        {
            public int cb;
            public string lpReserved;
            public string lpDesktop;
            public string lpTitle;
            public int dwX;
            public int dwY;
            public int dwXSize;
            public int dwYSize;
            public int dwXCountChars;
            public int dwYCountChars;
            public int dwFillAttribute;
            public int dwFlags;
            public short wShowWindow;
            public short cbReserved2;
            public IntPtr lpReserved2;
            public IntPtr hStdInput;
            public IntPtr hStdOutput;
            public IntPtr hStdError;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct PROCESS_INFORMATION
        {
            public IntPtr hProcess;
            public IntPtr hThread;
            public int dwProcessId;
            public int dwThreadId;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct POINT { public int X; public int Y; }

        [StructLayout(LayoutKind.Sequential)]
        public struct CURSORINFO
        {
            public int cbSize;
            public int flags;
            public IntPtr hCursor;
            public POINT ptScreenPos;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct ICONINFO
        {
            public bool fIcon;
            public int xHotspot;
            public int yHotspot;
            public IntPtr hbmMask;
            public IntPtr hbmColor;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct BITMAPINFOHEADER
        {
            public uint biSize;
            public int biWidth;
            public int biHeight;
            public ushort biPlanes;
            public ushort biBitCount;
            public uint biCompression;
            public uint biSizeImage;
            public int biXPelsPerMeter;
            public int biYPelsPerMeter;
            public uint biClrUsed;
            public uint biClrImportant;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct BITMAPINFO { public BITMAPINFOHEADER bmiHeader; public uint bmiColors; }

        [StructLayout(LayoutKind.Sequential)]
        public struct MOUSEINPUT
        {
            public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct KEYBDINPUT
        {
            public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct HARDWAREINPUT { public uint uMsg; public ushort wParamL; public ushort wParamH; }

        [StructLayout(LayoutKind.Explicit)]
        public struct InputUnion
        {
            [FieldOffset(0)] public MOUSEINPUT mi;
            [FieldOffset(0)] public KEYBDINPUT ki;
            [FieldOffset(0)] public HARDWAREINPUT hi;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct INPUT { public uint type; public InputUnion U; }

        [DllImport("kernel32.dll")] public static extern uint WTSGetActiveConsoleSessionId();
        [DllImport("kernel32.dll")] public static extern IntPtr GetCurrentProcess();
        [DllImport("kernel32.dll", SetLastError = true)] public static extern bool CloseHandle(IntPtr hObject);
        [DllImport("advapi32.dll", SetLastError = true)] public static extern bool OpenProcessToken(IntPtr ProcessHandle, uint DesiredAccess, out IntPtr TokenHandle);
        [DllImport("advapi32.dll", SetLastError = true)] public static extern bool DuplicateTokenEx(IntPtr hExistingToken, uint dwDesiredAccess, IntPtr lpTokenAttributes, int ImpersonationLevel, int TokenType, out IntPtr phNewToken);
        [DllImport("advapi32.dll", SetLastError = true)] public static extern bool SetTokenInformation(IntPtr TokenHandle, int TokenInformationClass, ref uint TokenInformation, uint TokenInformationLength);
        [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern bool CreateProcessAsUser(
            IntPtr hToken, string lpApplicationName, string lpCommandLine,
            IntPtr lpProcessAttributes, IntPtr lpThreadAttributes, bool bInheritHandles,
            uint dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory,
            ref STARTUPINFO lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);
        [DllImport("userenv.dll", SetLastError = true)] public static extern bool CreateEnvironmentBlock(out IntPtr lpEnvironment, IntPtr hToken, bool bInherit);
        [DllImport("userenv.dll", SetLastError = true)] public static extern bool DestroyEnvironmentBlock(IntPtr lpEnvironment);

        [DllImport("wtsapi32.dll", SetLastError = true)] public static extern bool WTSEnumerateSessions(IntPtr hServer, int Reserved, int Version, out IntPtr ppSessionInfo, out int pCount);
        [DllImport("wtsapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] public static extern bool WTSQuerySessionInformation(IntPtr hServer, int sessionId, int wtsInfoClass, out IntPtr ppBuffer, out int pBytesReturned);
        [DllImport("wtsapi32.dll")] public static extern void WTSFreeMemory(IntPtr memory);

        [DllImport("user32.dll", SetLastError = true)] public static extern IntPtr SetProcessDpiAwarenessContext(IntPtr value);
        [DllImport("user32.dll", SetLastError = true)] public static extern bool SetProcessDPIAware();
        [DllImport("user32.dll", SetLastError = true)] public static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);
        [DllImport("user32.dll", SetLastError = true)] public static extern bool SetThreadDesktop(IntPtr hDesktop);
        [DllImport("user32.dll", SetLastError = true)] public static extern bool CloseDesktop(IntPtr hDesktop);
        [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)] public static extern bool GetUserObjectInformation(IntPtr hObj, int nIndex, StringBuilder pvInfo, uint nLength, out uint lpnLengthNeeded);

        [DllImport("user32.dll")] public static extern IntPtr GetDC(IntPtr hWnd);
        [DllImport("user32.dll")] public static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);
        [DllImport("gdi32.dll")] public static extern IntPtr CreateCompatibleDC(IntPtr hdc);
        [DllImport("gdi32.dll")] public static extern bool DeleteDC(IntPtr hdc);
        [DllImport("gdi32.dll")] public static extern IntPtr CreateDIBSection(IntPtr hdc, ref BITMAPINFO bmi, uint usage, out IntPtr bits, IntPtr hSection, uint offset);
        [DllImport("gdi32.dll")] public static extern IntPtr SelectObject(IntPtr hdc, IntPtr hObject);
        [DllImport("gdi32.dll")] public static extern bool DeleteObject(IntPtr hObject);
        [DllImport("gdi32.dll")] public static extern bool BitBlt(IntPtr hdcDest, int xDest, int yDest, int w, int h, IntPtr hdcSrc, int xSrc, int ySrc, uint rop);
        [DllImport("gdi32.dll")] public static extern bool StretchBlt(IntPtr hdcDest, int xDest, int yDest, int wDest, int hDest, IntPtr hdcSrc, int xSrc, int ySrc, int wSrc, int hSrc, uint rop);
        [DllImport("gdi32.dll")] public static extern int SetStretchBltMode(IntPtr hdc, int mode);
        [DllImport("gdi32.dll")] public static extern bool SetBrushOrgEx(IntPtr hdc, int x, int y, IntPtr lppt);
        [DllImport("user32.dll")] public static extern bool GetCursorInfo(ref CURSORINFO pci);
        [DllImport("user32.dll")] public static extern bool GetIconInfo(IntPtr hIcon, out ICONINFO piconinfo);
        [DllImport("user32.dll")] public static extern bool DrawIconEx(IntPtr hdc, int xLeft, int yTop, IntPtr hIcon, int cxWidth, int cyWidth, uint istepIfAniCur, IntPtr hbrFlickerFreeDraw, uint diFlags);
        [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
        [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

        [DllImport("sas.dll", SetLastError = true)] public static extern void SendSAS(bool AsUser);

        public static void InitDpi()
        {
            try { SetProcessDpiAwarenessContext(new IntPtr(-4)); }
            catch { try { SetProcessDPIAware(); } catch { } }
        }

        public static int ReadSasPolicy()
        {
            try
            {
                using (RegistryKey key = Registry.LocalMachine.OpenSubKey(@"SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System", false))
                {
                    if (key == null) return 0;
                    object val = key.GetValue("SoftwareSASGeneration", 0);
                    return Convert.ToInt32(val);
                }
            }
            catch { return 0; }
        }

        private static string QueryWtsString(int sessionId, int infoClass)
        {
            IntPtr buf = IntPtr.Zero;
            int bytes = 0;
            if (!WTSQuerySessionInformation(IntPtr.Zero, sessionId, infoClass, out buf, out bytes) || buf == IntPtr.Zero)
                return "";
            try { return Marshal.PtrToStringUni(buf) ?? ""; }
            finally { WTSFreeMemory(buf); }
        }

        private static ushort QueryWtsProtocol(int sessionId)
        {
            IntPtr buf = IntPtr.Zero;
            int bytes = 0;
            if (!WTSQuerySessionInformation(IntPtr.Zero, sessionId, WTSClientProtocolType, out buf, out bytes) || buf == IntPtr.Zero)
                return 0;
            try { return bytes >= 2 ? (ushort)Marshal.ReadInt16(buf) : (ushort)0; }
            finally { WTSFreeMemory(buf); }
        }

        public static SessionSnapshot InspectSessions()
        {
            SessionSnapshot snap = new SessionSnapshot();
            snap.sasPolicyValue = ReadSasPolicy();
            snap.sasAvailable = (snap.sasPolicyValue == 1 || snap.sasPolicyValue == 3);
            uint conRaw = WTSGetActiveConsoleSessionId();
            snap.consoleSessionId = (conRaw == 0xFFFFFFFFu) ? -1 : (int)conRaw;

            IntPtr ptr = IntPtr.Zero;
            int count = 0;
            if (WTSEnumerateSessions(IntPtr.Zero, 0, 1, out ptr, out count) && ptr != IntPtr.Zero)
            {
                try
                {
                    int sz = Marshal.SizeOf(typeof(WTS_SESSION_INFO));
                    for (int i = 0; i < count; i++)
                    {
                        IntPtr itemPtr = new IntPtr(ptr.ToInt64() + i * sz);
                        WTS_SESSION_INFO si = (WTS_SESSION_INFO)Marshal.PtrToStructure(itemPtr, typeof(WTS_SESSION_INFO));
                        if (si.SessionId == snap.consoleSessionId)
                        {
                            snap.consoleConnectState = si.State;
                            snap.consoleActive = (si.State == WTSActive || si.State == WTSConnected);
                            snap.consoleUser = QueryWtsString(si.SessionId, WTSUserName);
                        }
                        if (si.State == WTSActive)
                        {
                            ushort proto = QueryWtsProtocol(si.SessionId);
                            if (proto == WTS_PROTOCOL_TYPE_RDP)
                            {
                                snap.rdpConnected = true;
                                snap.rdpSessionId = si.SessionId;
                                snap.rdpUser = QueryWtsString(si.SessionId, WTSUserName);
                            }
                        }
                    }
                }
                finally
                {
                    WTSFreeMemory(ptr);
                }
            }
            return snap;
        }

        public static string ReadInputDesktopName(out int win32Err)
        {
            IntPtr hDesk = OpenInputDesktop(0, false, DESKTOP_READOBJECTS);
            win32Err = Marshal.GetLastWin32Error();
            if (hDesk == IntPtr.Zero) return "";
            try
            {
                StringBuilder sb = new StringBuilder(128);
                uint needed = 0;
                if (GetUserObjectInformation(hDesk, UOI_NAME, sb, (uint)(sb.Capacity * 2), out needed))
                    return sb.ToString();
                return "";
            }
            finally
            {
                CloseDesktop(hDesk);
            }
        }

        public static PipeSecurity BuildPipeSecurity(string allowedUserSid)
        {
            PipeSecurity ps = new PipeSecurity();
            ps.SetAccessRuleProtection(true, false);
            ps.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null), PipeAccessRights.FullControl, AccessControlType.Allow));
            ps.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null), PipeAccessRights.FullControl, AccessControlType.Allow));
            if (!string.IsNullOrEmpty(allowedUserSid))
            {
                try
                {
                    SecurityIdentifier sid = new SecurityIdentifier(allowedUserSid.Trim());
                    ps.AddAccessRule(new PipeAccessRule(sid, PipeAccessRights.ReadWrite, AccessControlType.Allow));
                }
                catch { }
            }
            return ps;
        }

        public static string ReadAllowedSidFromRegistry()
        {
            try
            {
                using (RegistryKey key = Registry.LocalMachine.OpenSubKey(Program.RegistryKeyPath, false))
                {
                    if (key == null) return "";
                    return Convert.ToString(key.GetValue("AllowedSid", "") ?? "").Trim();
                }
            }
            catch { return ""; }
        }
    }

    // ───────────────────────── Windows Service Host (Session 0, SYSTEM) ─────────────────────────
    internal sealed class RemoteDesktopServiceHost : ServiceBase
    {
        private readonly string _pipeName;
        private readonly string _cliAllowedSid;
        private readonly object _agentLock = new object();
        private volatile bool _stopping;
        private Thread _listenThread;
        private Thread _idleThread;

        private Process _agentProc;
        private int _agentSessionId = -1;
        private NamedPipeClientStream _agentClient;
        private StreamReader _agentReader;
        private StreamWriter _agentWriter;
        private long _lastAgentUseTicks;

        public RemoteDesktopServiceHost(string pipeName, string allowedSid)
        {
            ServiceName = Program.ServiceName;
            CanStop = true;
            CanShutdown = true;
            _pipeName = string.IsNullOrEmpty(pipeName) ? Program.DefaultPipeName : pipeName;
            _cliAllowedSid = allowedSid;
        }

        protected override void OnStart(string[] args)
        {
            _stopping = false;
            _listenThread = new Thread(ListenLoop);
            _listenThread.IsBackground = true;
            _listenThread.Start();

            _idleThread = new Thread(IdleWatchLoop);
            _idleThread.IsBackground = true;
            _idleThread.Start();
        }

        protected override void OnStop()
        {
            _stopping = true;
            StopAgent();
            try
            {
                using (NamedPipeClientStream wake = new NamedPipeClientStream(".", _pipeName, PipeDirection.InOut))
                {
                    wake.Connect(500);
                }
            }
            catch { }
            if (_listenThread != null) _listenThread.Join(2000);
        }

        protected override void OnShutdown()
        {
            OnStop();
        }

        private void IdleWatchLoop()
        {
            while (!_stopping)
            {
                Thread.Sleep(5000);
                if (_stopping) break;
                lock (_agentLock)
                {
                    if (_agentProc != null)
                    {
                        SessionSnapshot snap = Native.InspectSessions();
                        long idleMs = (Stopwatch.GetTimestamp() - _lastAgentUseTicks) * 1000L / Stopwatch.Frequency;
                        if (snap.rdpConnected || snap.consoleSessionId != _agentSessionId || idleMs > 60000L)
                        {
                            StopAgentLocked();
                        }
                    }
                }
            }
        }

        private void StopAgent()
        {
            lock (_agentLock) { StopAgentLocked(); }
        }

        private void StopAgentLocked()
        {
            if (_agentWriter != null)
            {
                try { _agentWriter.WriteLine("0\tquit"); _agentWriter.Flush(); } catch { }
                try { _agentWriter.Dispose(); } catch { }
                _agentWriter = null;
            }
            if (_agentReader != null) { try { _agentReader.Dispose(); } catch { } _agentReader = null; }
            if (_agentClient != null) { try { _agentClient.Dispose(); } catch { } _agentClient = null; }
            if (_agentProc != null)
            {
                try { if (!_agentProc.HasExited) _agentProc.Kill(); } catch { }
                try { _agentProc.Dispose(); } catch { }
                _agentProc = null;
            }
            _agentSessionId = -1;
        }

        private bool EnsureAgentLocked(int targetSessionId, out string error)
        {
            error = null;
            if (targetSessionId < 0)
            {
                error = "No active console session is available.";
                return false;
            }
            if (_agentProc != null && !_agentProc.HasExited && _agentSessionId == targetSessionId && _agentClient != null && _agentClient.IsConnected)
            {
                _lastAgentUseTicks = Stopwatch.GetTimestamp();
                return true;
            }

            StopAgentLocked();

            string agentPipe = "RiSriGPT.RdAgent." + Guid.NewGuid().ToString("N");
            string exePath = Process.GetCurrentProcess().MainModule.FileName;
            string cmdLine = "\"" + exePath + "\" --agent --pipe " + agentPipe + " --parent-pid " + Process.GetCurrentProcess().Id;

            IntPtr selfToken = IntPtr.Zero;
            IntPtr primaryToken = IntPtr.Zero;
            IntPtr envBlock = IntPtr.Zero;
            try
            {
                // Duplicate this service's OWN SYSTEM token (never touches winlogon.exe).
                if (!Native.OpenProcessToken(Native.GetCurrentProcess(), Native.TOKEN_ALL_ACCESS, out selfToken))
                {
                    error = "OpenProcessToken failed (err " + Marshal.GetLastWin32Error() + ").";
                    return false;
                }
                if (!Native.DuplicateTokenEx(selfToken, Native.MAXIMUM_ALLOWED, IntPtr.Zero, Native.SecurityImpersonation, Native.TokenPrimary, out primaryToken))
                {
                    error = "DuplicateTokenEx failed (err " + Marshal.GetLastWin32Error() + ").";
                    return false;
                }
                uint sidVal = (uint)targetSessionId;
                if (!Native.SetTokenInformation(primaryToken, Native.TokenSessionId, ref sidVal, 4))
                {
                    error = "SetTokenInformation(TokenSessionId) failed (err " + Marshal.GetLastWin32Error() + ").";
                    return false;
                }

                Native.CreateEnvironmentBlock(out envBlock, primaryToken, false);

                Native.STARTUPINFO si = new Native.STARTUPINFO();
                si.cb = Marshal.SizeOf(typeof(Native.STARTUPINFO));
                si.lpDesktop = @"WinSta0\Default";
                Native.PROCESS_INFORMATION pi;
                uint flags = Native.CREATE_NO_WINDOW | (envBlock != IntPtr.Zero ? Native.CREATE_UNICODE_ENVIRONMENT : 0u);

                bool ok = Native.CreateProcessAsUser(
                    primaryToken, exePath, cmdLine,
                    IntPtr.Zero, IntPtr.Zero, false,
                    flags, envBlock, Path.GetDirectoryName(exePath),
                    ref si, out pi);
                if (!ok)
                {
                    error = "CreateProcessAsUser failed (err " + Marshal.GetLastWin32Error() + ").";
                    return false;
                }
                Native.CloseHandle(pi.hThread);
                Native.CloseHandle(pi.hProcess);

                _agentProc = Process.GetProcessById(pi.dwProcessId);
                _agentSessionId = targetSessionId;

                NamedPipeClientStream client = new NamedPipeClientStream(".", agentPipe, PipeDirection.InOut, PipeOptions.None);
                client.Connect(5000);
                _agentClient = client;
                _agentReader = new StreamReader(client, Encoding.UTF8, false, 65536, true);
                _agentWriter = new StreamWriter(client, new UTF8Encoding(false), 4096, true);
                _agentWriter.NewLine = "\n";
                _agentWriter.AutoFlush = true;
                _lastAgentUseTicks = Stopwatch.GetTimestamp();
                return true;
            }
            catch (Exception ex)
            {
                StopAgentLocked();
                error = "Failed to start session agent: " + ex.Message;
                return false;
            }
            finally
            {
                if (envBlock != IntPtr.Zero) Native.DestroyEnvironmentBlock(envBlock);
                if (primaryToken != IntPtr.Zero) Native.CloseHandle(primaryToken);
                if (selfToken != IntPtr.Zero) Native.CloseHandle(selfToken);
            }
        }

        private string ForwardToAgent(int targetSessionId, string id, string line)
        {
            lock (_agentLock)
            {
                string err;
                if (!EnsureAgentLocked(targetSessionId, out err))
                {
                    return JsonUtil.Error(id, "agent_start_failed", err ?? "Agent unavailable.", null);
                }
                try
                {
                    _agentWriter.WriteLine(line);
                    string reply = _agentReader.ReadLine();
                    _lastAgentUseTicks = Stopwatch.GetTimestamp();
                    if (string.IsNullOrEmpty(reply))
                    {
                        StopAgentLocked();
                        return JsonUtil.Error(id, "agent_closed", "Session agent closed connection.", null);
                    }
                    return reply;
                }
                catch (Exception ex)
                {
                    StopAgentLocked();
                    return JsonUtil.Error(id, "agent_io_failed", ex.Message, null);
                }
            }
        }

        private string HandleRequest(string line)
        {
            string[] parts = line.Split('\t');
            string id = parts[0];
            string op = parts.Length > 1 ? parts[1] : "";

            if (op == "ping")
            {
                return "{\"id\":" + id + ",\"ok\":true,\"version\":\"" + Program.ServiceVersion + "\"}";
            }

            if (op == "stop")
            {
                StopAgent();
                return "{\"id\":" + id + ",\"ok\":true}";
            }

            SessionSnapshot snap = Native.InspectSessions();
            bool lockScreenAvailable = !snap.rdpConnected && snap.consoleSessionId >= 0;

            if (op == "status")
            {
                string desk = "";
                string screensJson = "[]";
                if (lockScreenAvailable)
                {
                    // Probe the console session agent to read active desktop name & monitor layout.
                    string probe = ForwardToAgent(snap.consoleSessionId, id, id + "\tstatus");
                    if (probe.Contains("\"ok\":true"))
                    {
                        // Append service metadata right before final closing brace.
                        StringBuilder sb = new StringBuilder(probe.Length + 256);
                        sb.Append(probe, 0, probe.Length - 1);
                        sb.Append(",\"service\":true,\"version\":\"").Append(Program.ServiceVersion)
                          .Append("\",\"rdpConnected\":false")
                          .Append(",\"rdpSessionId\":-1")
                          .Append(",\"consoleSessionId\":").Append(snap.consoleSessionId)
                          .Append(",\"consoleActive\":").Append(snap.consoleActive ? "true" : "false")
                          .Append(",\"lockScreenAvailable\":true")
                          .Append(",\"sasAvailable\":").Append(snap.sasAvailable ? "true" : "false")
                          .Append('}');
                        return sb.ToString();
                    }
                    desk = "";
                }

                StringBuilder statusSb = new StringBuilder(384);
                statusSb.Append("{\"id\":").Append(id)
                    .Append(",\"ok\":true,\"service\":true,\"version\":\"").Append(Program.ServiceVersion)
                    .Append("\",\"rdpConnected\":").Append(snap.rdpConnected ? "true" : "false")
                    .Append(",\"rdpSessionId\":").Append(snap.rdpSessionId)
                    .Append(",\"consoleSessionId\":").Append(snap.consoleSessionId)
                    .Append(",\"consoleActive\":").Append(snap.consoleActive ? "true" : "false")
                    .Append(",\"desktop\":\"").Append(desk)
                    .Append("\",\"lockScreenAvailable\":").Append(lockScreenAvailable ? "true" : "false")
                    .Append(",\"sasAvailable\":").Append(snap.sasAvailable ? "true" : "false")
                    .Append(",\"screens\":").Append(screensJson)
                    .Append(",\"reason\":\"");
                JsonUtil.Esc(statusSb, snap.rdpConnected
                    ? "RDP session is connected; lock-screen remote desktop via Windows Service is disabled while RDP is active."
                    : (snap.consoleSessionId < 0 ? "No active console session found." : "Ready for console session."));
                statusSb.Append("\"}");
                return statusSb.ToString();
            }

            // Strictly enforce user rule: if RDP is connected, do NOT remote-desktop to the lock screen via the service.
            if (snap.rdpConnected)
            {
                StopAgent();
                return JsonUtil.Error(
                    id,
                    "rdp_connected",
                    "RDP session is currently connected (session " + snap.rdpSessionId + "). Disconnect RDP to access the console lock screen through the Windows Service.",
                    "\"rdpConnected\":true,\"rdpSessionId\":" + snap.rdpSessionId
                );
            }

            if (snap.consoleSessionId < 0)
            {
                return JsonUtil.Error(id, "no_console", "No active console session is available.", null);
            }

            if (op == "sas")
            {
                if (!snap.sasAvailable)
                {
                    return JsonUtil.Error(
                        id,
                        "sas_disabled",
                        "SoftwareSASGeneration policy is not enabled. Re-run install-remote-service.ps1 with -EnableSas to allow Ctrl+Alt+Del.",
                        null
                    );
                }
                try
                {
                    Native.SendSAS(false);
                    return "{\"id\":" + id + ",\"ok\":true}";
                }
                catch (Exception ex)
                {
                    return JsonUtil.Error(id, "sas_failed", "SendSAS failed: " + ex.Message, null);
                }
            }

            if (op == "capture" || op == "input" || op == "windows" || op == "focus")
            {
                return ForwardToAgent(snap.consoleSessionId, id, line);
            }

            return JsonUtil.Error(id, "bad_op", "Unknown op: " + op, null);
        }

        private void ListenLoop()
        {
            string allowedSid = !string.IsNullOrEmpty(_cliAllowedSid)
                ? _cliAllowedSid
                : Native.ReadAllowedSidFromRegistry();
            PipeSecurity ps = Native.BuildPipeSecurity(allowedSid);

            while (!_stopping)
            {
                NamedPipeServerStream server = null;
                try
                {
                    server = new NamedPipeServerStream(
                        _pipeName,
                        PipeDirection.InOut,
                        4,
                        PipeTransmissionMode.Byte,
                        PipeOptions.Asynchronous,
                        65536,
                        65536,
                        ps);
                    server.WaitForConnection();
                    if (_stopping) break;

                    NamedPipeServerStream active = server;
                    server = null;
                    ThreadPool.QueueUserWorkItem(_ => HandleClient(active));
                }
                catch
                {
                    if (server != null) { try { server.Dispose(); } catch { } }
                    if (!_stopping) Thread.Sleep(150);
                }
            }
        }

        private void HandleClient(NamedPipeServerStream pipe)
        {
            StreamReader reader = null;
            StreamWriter writer = null;
            try
            {
                reader = new StreamReader(pipe, Encoding.UTF8, false, 65536, true);
                writer = new StreamWriter(pipe, new UTF8Encoding(false), 65536, true);
                writer.NewLine = "\n";
                writer.AutoFlush = true;
                while (!_stopping && pipe.IsConnected)
                {
                    string line;
                    try { line = reader.ReadLine(); }
                    catch { break; }
                    if (line == null) break;
                    if (line.Length == 0) continue;
                    string reply;
                    try { reply = HandleRequest(line); }
                    catch (Exception ex) { reply = JsonUtil.Error("0", "service_error", ex.Message, null); }
                    try { writer.WriteLine(reply); }
                    catch { break; }
                }
            }
            catch
            {
                // Never let a dropped or broken client pipe crash the Windows Service.
            }
            finally
            {
                if (writer != null) { try { writer.Dispose(); } catch { } }
                if (reader != null) { try { reader.Dispose(); } catch { } }
                if (pipe != null) { try { pipe.Dispose(); } catch { } }
            }
        }
    }

    // ───────────────────────── Console Session Agent (SYSTEM in Console Session) ─────────────────────────
    internal static class SessionAgent
    {
        private static readonly object _workLock = new object();
        private static AutoResetEvent _reqEvt = new AutoResetEvent(false);
        private static AutoResetEvent _doneEvt = new AutoResetEvent(false);
        private static string _pendingLine;
        private static string _pendingReply;
        private static string _boundDesktop = "";
        private static Thread _deskThread;
        private static volatile bool _deskStop;
        private static volatile bool _agentExit;

        private static ImageCodecInfo _jpegCodec;
        private static IntPtr _capDc = IntPtr.Zero;
        private static IntPtr _capDib = IntPtr.Zero;
        private static IntPtr _capOldObj = IntPtr.Zero;
        private static IntPtr _capBits = IntPtr.Zero;
        private static Bitmap _capBmp;
        private static int _capW;
        private static int _capH;
        private static MemoryStream _memStream = new MemoryStream(131072);
        private static EncoderParameters _encParams;
        private static long _encQuality = -1;
        private static readonly StringBuilder _sb = new StringBuilder(131072);

        public static int Run(string pipeName, int parentPid)
        {
            Native.InitDpi();
            foreach (ImageCodecInfo c in ImageCodecInfo.GetImageEncoders())
            {
                if (c.MimeType == "image/jpeg") { _jpegCodec = c; break; }
            }
            _encParams = new EncoderParameters(1);
            _encParams.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, 65L);
            _encQuality = 65L;

            if (parentPid > 0)
            {
                Thread watch = new Thread(() =>
                {
                    try
                    {
                        Process p = Process.GetProcessById(parentPid);
                        p.WaitForExit();
                    }
                    catch { }
                    _agentExit = true;
                    StopDesktopThread();
                    Environment.Exit(0);
                });
                watch.IsBackground = true;
                watch.Start();
            }

            PipeSecurity ps = Native.BuildPipeSecurity(null); // SYSTEM + Administrators only!
            try
            {
                using (NamedPipeServerStream server = new NamedPipeServerStream(
                    pipeName,
                    PipeDirection.InOut,
                    1,
                    PipeTransmissionMode.Byte,
                    PipeOptions.None,
                    65536,
                    65536,
                    ps))
                {
                    server.WaitForConnection();
                    StreamReader reader = null;
                    StreamWriter writer = null;
                    try
                    {
                        reader = new StreamReader(server, Encoding.UTF8, false, 65536, true);
                        writer = new StreamWriter(server, new UTF8Encoding(false), 65536, true);
                        writer.NewLine = "\n";
                        writer.AutoFlush = true;
                        while (!_agentExit && server.IsConnected)
                        {
                            string line;
                            try { line = reader.ReadLine(); }
                            catch { break; }
                            if (line == null) break;
                            if (line.Length == 0) continue;
                            string[] parts = line.Split('\t');
                            if (parts.Length > 1 && parts[1] == "quit")
                            {
                                try { writer.WriteLine("{\"id\":" + parts[0] + ",\"ok\":true}"); } catch { }
                                break;
                            }
                            string reply = DispatchToInputDesktop(line);
                            try { writer.WriteLine(reply); }
                            catch { break; }
                        }
                    }
                    catch
                    {
                        // Broken pipe on disconnect must not throw unhandled IOException.
                    }
                    finally
                    {
                        if (writer != null) { try { writer.Dispose(); } catch { } }
                        if (reader != null) { try { reader.Dispose(); } catch { } }
                    }
                }
            }
            finally
            {
                StopDesktopThread();
                if (_encParams != null) { try { _encParams.Dispose(); } catch { } }
                if (_memStream != null) { try { _memStream.Dispose(); } catch { } }
            }
            return 0;
        }

        private static void StopDesktopThread()
        {
            Thread t = _deskThread;
            _deskThread = null;
            if (t != null)
            {
                _deskStop = true;
                _reqEvt.Set();
                t.Join(1500);
            }
            _boundDesktop = "";
        }

        private static string DispatchToInputDesktop(string line)
        {
            lock (_workLock)
            {
                int err;
                string liveDesk = Native.ReadInputDesktopName(out err);
                string id = line.Split('\t')[0];
                if (string.IsNullOrEmpty(liveDesk))
                {
                    return JsonUtil.Error(id, "no_desktop", "Could not open active input desktop (err " + err + ").", null);
                }
                if (_deskThread == null || !_deskThread.IsAlive || !string.Equals(_boundDesktop, liveDesk, StringComparison.OrdinalIgnoreCase))
                {
                    StopDesktopThread();
                    _deskStop = false;
                    _boundDesktop = liveDesk;
                    string targetDesk = liveDesk;
                    _deskThread = new Thread(() => DesktopWorkerLoop(targetDesk));
                    _deskThread.SetApartmentState(ApartmentState.STA);
                    _deskThread.IsBackground = true;
                    _deskThread.Start();
                }
                _pendingLine = line;
                _pendingReply = null;
                _doneEvt.Reset();
                _reqEvt.Set();
                if (!_doneEvt.WaitOne(15000))
                {
                    StopDesktopThread();
                    return JsonUtil.Error(id, "agent_timeout", "Desktop agent operation timed out.", null);
                }
                return _pendingReply ?? JsonUtil.Error(id, "agent_empty", "Empty desktop agent reply.", null);
            }
        }

        private static void DesktopWorkerLoop(string desktopName)
        {
            IntPtr hDesk = Native.OpenInputDesktop(0, false, Native.DESKTOP_GENERIC_ALL);
            if (hDesk == IntPtr.Zero) hDesk = Native.OpenInputDesktop(0, false, Native.DESKTOP_READOBJECTS | Native.DESKTOP_WRITEOBJECTS | Native.DESKTOP_ENUMERATE | Native.DESKTOP_SWITCHDESKTOP | Native.DESKTOP_CREATEWINDOW);
            if (hDesk != IntPtr.Zero)
            {
                Native.SetThreadDesktop(hDesk);
            }
            try
            {
                while (!_deskStop)
                {
                    _reqEvt.WaitOne();
                    if (_deskStop) break;
                    string line = _pendingLine;
                    _pendingLine = null;
                    if (string.IsNullOrEmpty(line)) { _doneEvt.Set(); continue; }
                    try
                    {
                        _pendingReply = ExecuteOnDesktop(line, desktopName);
                    }
                    catch (Exception ex)
                    {
                        _pendingReply = JsonUtil.Error(line.Split('\t')[0], "agent_error", ex.Message, null);
                    }
                    _doneEvt.Set();
                }
            }
            finally
            {
                ReleaseSurface();
                if (hDesk != IntPtr.Zero) Native.CloseDesktop(hDesk);
            }
        }

        private static void EnsureSurface(IntPtr srcDc, int w, int h)
        {
            if (_capDc != IntPtr.Zero && _capW == w && _capH == h && _capBmp != null) return;
            ReleaseSurface();
            _capDc = Native.CreateCompatibleDC(srcDc);
            Native.BITMAPINFO bmi = new Native.BITMAPINFO();
            bmi.bmiHeader.biSize = (uint)Marshal.SizeOf(typeof(Native.BITMAPINFOHEADER));
            bmi.bmiHeader.biWidth = w;
            bmi.bmiHeader.biHeight = -h;
            bmi.bmiHeader.biPlanes = 1;
            bmi.bmiHeader.biBitCount = 32;
            bmi.bmiHeader.biCompression = 0;
            _capDib = Native.CreateDIBSection(srcDc, ref bmi, 0, out _capBits, IntPtr.Zero, 0);
            _capOldObj = Native.SelectObject(_capDc, _capDib);
            _capBmp = new Bitmap(w, h, w * 4, PixelFormat.Format32bppRgb, _capBits);
            _capW = w;
            _capH = h;
        }

        private static void ReleaseSurface()
        {
            if (_capBmp != null) { try { _capBmp.Dispose(); } catch { } _capBmp = null; }
            if (_capDc != IntPtr.Zero)
            {
                if (_capOldObj != IntPtr.Zero) { Native.SelectObject(_capDc, _capOldObj); _capOldObj = IntPtr.Zero; }
                if (_capDib != IntPtr.Zero) { Native.DeleteObject(_capDib); _capDib = IntPtr.Zero; }
                Native.DeleteDC(_capDc);
                _capDc = IntPtr.Zero;
            }
            _capBits = IntPtr.Zero;
            _capW = 0;
            _capH = 0;
        }

        private static Rectangle ResolveBounds(string monitor, out string resolvedName)
        {
            Screen[] all = Screen.AllScreens;
            if (all.Length == 0) { resolvedName = "primary"; return Rectangle.Empty; }
            string m = (monitor ?? "primary").Trim().ToLowerInvariant();
            if (m == "all" || m == "virtual") { resolvedName = "all"; return SystemInformation.VirtualScreen; }
            int idx;
            if (int.TryParse(m, out idx) && idx >= 0 && idx < all.Length)
            {
                resolvedName = idx.ToString();
                return all[idx].Bounds;
            }
            resolvedName = "primary";
            return (Screen.PrimaryScreen ?? all[0]).Bounds;
        }

        private static void DrawCursorOnDc(IntPtr hdc, int originX, int originY, double scaleX, double scaleY)
        {
            try
            {
                Native.CURSORINFO ci = new Native.CURSORINFO();
                ci.cbSize = Marshal.SizeOf(typeof(Native.CURSORINFO));
                if (!Native.GetCursorInfo(ref ci) || (ci.flags & Native.CURSOR_SHOWING) == 0 || ci.hCursor == IntPtr.Zero) return;
                int hotX = 0, hotY = 0;
                Native.ICONINFO ii;
                if (Native.GetIconInfo(ci.hCursor, out ii))
                {
                    hotX = ii.xHotspot;
                    hotY = ii.yHotspot;
                    if (ii.hbmMask != IntPtr.Zero) Native.DeleteObject(ii.hbmMask);
                    if (ii.hbmColor != IntPtr.Zero) Native.DeleteObject(ii.hbmColor);
                }
                int drawX = (int)Math.Round((ci.ptScreenPos.X - hotX - originX) * scaleX);
                int drawY = (int)Math.Round((ci.ptScreenPos.Y - hotY - originY) * scaleY);
                int curW = Math.Max(10, (int)Math.Round(32 * scaleX));
                int curH = Math.Max(10, (int)Math.Round(32 * scaleY));
                Native.DrawIconEx(hdc, drawX, drawY, ci.hCursor, scaleX < 0.99 ? curW : 0, scaleY < 0.99 ? curH : 0, 0, IntPtr.Zero, Native.DI_NORMAL);
            }
            catch { }
        }

        private static string ExecuteOnDesktop(string line, string desktopName)
        {
            string[] parts = line.Split('\t');
            string id = parts[0];
            string op = parts.Length > 1 ? parts[1] : "";

            if (op == "status")
            {
                Screen[] all = Screen.AllScreens;
                _sb.Length = 0;
                _sb.Append("{\"id\":").Append(id)
                   .Append(",\"ok\":true,\"desktop\":\""); JsonUtil.Esc(_sb, desktopName);
                _sb.Append("\",\"screens\":[");
                for (int i = 0; i < all.Length; i++)
                {
                    if (i > 0) _sb.Append(',');
                    Screen s = all[i];
                    _sb.Append("{\"id\":").Append(i)
                       .Append(",\"device\":\""); JsonUtil.Esc(_sb, s.DeviceName);
                    _sb.Append("\",\"primary\":").Append(s.Primary ? "true" : "false")
                       .Append(",\"x\":").Append(s.Bounds.X)
                       .Append(",\"y\":").Append(s.Bounds.Y)
                       .Append(",\"width\":").Append(s.Bounds.Width)
                       .Append(",\"height\":").Append(s.Bounds.Height).Append('}');
                }
                _sb.Append("]}");
                return _sb.ToString();
            }

            if (op == "capture")
            {
                Stopwatch sw = Stopwatch.StartNew();
                string monitor = parts.Length > 2 ? parts[2] : "primary";
                string format = parts.Length > 3 ? parts[3] : "jpeg";
                int quality = parts.Length > 4 ? int.Parse(parts[4]) : 65;
                int maxWidth = parts.Length > 5 ? int.Parse(parts[5]) : 1280;
                bool includeCursor = parts.Length > 6 && parts[6] == "1";
                bool isPng = string.Equals(format, "png", StringComparison.OrdinalIgnoreCase);

                string resolvedMon;
                Rectangle src = ResolveBounds(monitor, out resolvedMon);
                if (src.Width <= 0 || src.Height <= 0)
                    return JsonUtil.Error(id, "no_screen", "No active display bounds available.", null);

                int outW = src.Width, outH = src.Height;
                if (maxWidth > 0 && maxWidth < src.Width)
                {
                    outW = Math.Max(320, maxWidth);
                    outH = Math.Max(180, (int)Math.Round((double)src.Height * outW / src.Width));
                }

                IntPtr srcDc = Native.GetDC(IntPtr.Zero);
                if (srcDc == IntPtr.Zero)
                    return JsonUtil.Error(id, "capture_failed", "Could not acquire desktop DC.", null);

                bool bltOk = false;
                try
                {
                    EnsureSurface(srcDc, outW, outH);
                    if (outW == src.Width && outH == src.Height)
                    {
                        bltOk = Native.BitBlt(_capDc, 0, 0, outW, outH, srcDc, src.X, src.Y, Native.SRCCOPY);
                    }
                    else
                    {
                        bool useHalftone = isPng || quality > 50;
                        Native.SetStretchBltMode(_capDc, useHalftone ? Native.HALFTONE : Native.COLORONCOLOR);
                        if (useHalftone) Native.SetBrushOrgEx(_capDc, 0, 0, IntPtr.Zero);
                        bltOk = Native.StretchBlt(_capDc, 0, 0, outW, outH, srcDc, src.X, src.Y, src.Width, src.Height, Native.SRCCOPY);
                    }
                    if (bltOk && includeCursor)
                    {
                        DrawCursorOnDc(_capDc, src.X, src.Y, (double)outW / src.Width, (double)outH / src.Height);
                    }
                }
                finally
                {
                    Native.ReleaseDC(IntPtr.Zero, srcDc);
                }

                if (!bltOk)
                    return JsonUtil.Error(id, "capture_failed", "BitBlt/StretchBlt failed on " + desktopName + ".", null);

                _memStream.SetLength(0);
                string outFmt, outMime;
                if (isPng || _jpegCodec == null)
                {
                    _capBmp.Save(_memStream, ImageFormat.Png);
                    outFmt = "png"; outMime = "image/png";
                }
                else
                {
                    long q = Math.Max(20, Math.Min(95, quality <= 0 ? 65 : quality));
                    if (_encQuality != q)
                    {
                        _encParams.Param[0].Dispose();
                        _encParams.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, q);
                        _encQuality = q;
                    }
                    _capBmp.Save(_memStream, _jpegCodec, _encParams);
                    outFmt = "jpeg"; outMime = "image/jpeg";
                }

                int len = (int)_memStream.Length;
                string b64 = Convert.ToBase64String(_memStream.GetBuffer(), 0, len);
                long ts = (long)(DateTime.UtcNow - new DateTime(1970, 1, 1)).TotalMilliseconds;
                sw.Stop();

                _sb.Length = 0;
                _sb.Append("{\"id\":").Append(id)
                   .Append(",\"ok\":true,\"viaService\":true,\"desktop\":\""); JsonUtil.Esc(_sb, desktopName);
                _sb.Append("\",\"width\":").Append(outW)
                   .Append(",\"height\":").Append(outH)
                   .Append(",\"srcX\":").Append(src.X)
                   .Append(",\"srcY\":").Append(src.Y)
                   .Append(",\"srcWidth\":").Append(src.Width)
                   .Append(",\"srcHeight\":").Append(src.Height)
                   .Append(",\"monitor\":\""); JsonUtil.Esc(_sb, resolvedMon);
                _sb.Append("\",\"format\":\"").Append(outFmt)
                   .Append("\",\"mime\":\"").Append(outMime)
                   .Append("\",\"bytes\":").Append(len)
                   .Append(",\"captureMs\":").Append(sw.ElapsedMilliseconds)
                   .Append(",\"ts\":").Append(ts)
                   .Append(",\"dataBase64\":\"").Append(b64).Append("\"}");
                return _sb.ToString();
            }

            if (op == "input")
            {
                string action = parts.Length > 2 ? parts[2] : "";
                if (action == "move") ClampCursor(int.Parse(parts[3]), int.Parse(parts[4]));
                else if (action == "mousedown") { ClampCursor(int.Parse(parts[3]), int.Parse(parts[4])); SendMouseFlag(BtnFlag(parts[5], true), 0); }
                else if (action == "mouseup") { ClampCursor(int.Parse(parts[3]), int.Parse(parts[4])); SendMouseFlag(BtnFlag(parts[5], false), 0); }
                else if (action == "click")
                {
                    ClampCursor(int.Parse(parts[3]), int.Parse(parts[4]));
                    SendMouseFlag(BtnFlag(parts[5], true), 0);
                    SendMouseFlag(BtnFlag(parts[5], false), 0);
                }
                else if (action == "dblclick")
                {
                    ClampCursor(int.Parse(parts[3]), int.Parse(parts[4]));
                    uint dn = BtnFlag(parts[5], true), up = BtnFlag(parts[5], false);
                    SendMouseFlag(dn, 0); SendMouseFlag(up, 0);
                    SendMouseFlag(dn, 0); SendMouseFlag(up, 0);
                }
                else if (action == "wheel")
                {
                    ClampCursor(int.Parse(parts[3]), int.Parse(parts[4]));
                    int dy = int.Parse(parts[5]), dx = int.Parse(parts[6]);
                    if (dy != 0) SendMouseFlag(Native.MOUSEEVENTF_WHEEL, unchecked((uint)dy));
                    if (dx != 0) SendMouseFlag(Native.MOUSEEVENTF_HWHEEL, unchecked((uint)dx));
                }
                else if (action == "key")
                {
                    string modCsv = parts.Length > 3 ? parts[3] : "";
                    ushort vk = (parts.Length > 4 && parts[4].Length > 0) ? ushort.Parse(parts[4]) : (ushort)0;
                    SendCombo(modCsv, vk);
                }
                else if (action == "type")
                {
                    string text = Encoding.UTF8.GetString(Convert.FromBase64String(parts.Length > 3 ? parts[3] : ""));
                    TypeUnicode(text);
                }
                else
                {
                    return JsonUtil.Error(id, "bad_action", "Unknown input action: " + action, null);
                }
                return "{\"id\":" + id + ",\"ok\":true,\"viaService\":true,\"desktop\":\"" + desktopName + "\"}";
            }

            return JsonUtil.Error(id, "bad_op", "Unsupported agent op: " + op, null);
        }

        private static void ClampCursor(int x, int y)
        {
            Rectangle vs = SystemInformation.VirtualScreen;
            Native.SetCursorPos(Math.Max(vs.Left, Math.Min(vs.Right - 1, x)), Math.Max(vs.Top, Math.Min(vs.Bottom - 1, y)));
        }

        private static uint BtnFlag(string btn, bool down)
        {
            if (btn == "right") return down ? Native.MOUSEEVENTF_RIGHTDOWN : Native.MOUSEEVENTF_RIGHTUP;
            if (btn == "middle") return down ? Native.MOUSEEVENTF_MIDDLEDOWN : Native.MOUSEEVENTF_MIDDLEUP;
            return down ? Native.MOUSEEVENTF_LEFTDOWN : Native.MOUSEEVENTF_LEFTUP;
        }

        private static void SendMouseFlag(uint flag, uint mouseData)
        {
            Native.INPUT[] inputs = new Native.INPUT[1];
            inputs[0].type = Native.INPUT_MOUSE;
            inputs[0].U.mi.dwFlags = flag;
            inputs[0].U.mi.mouseData = mouseData;
            Native.SendInput(1, inputs, Marshal.SizeOf(typeof(Native.INPUT)));
        }

        private static void SendVk(ushort vk, bool keyUp, bool extended)
        {
            Native.INPUT[] inputs = new Native.INPUT[1];
            inputs[0].type = Native.INPUT_KEYBOARD;
            inputs[0].U.ki.wVk = vk;
            uint flags = 0;
            if (extended) flags |= Native.KEYEVENTF_EXTENDEDKEY;
            if (keyUp) flags |= Native.KEYEVENTF_KEYUP;
            inputs[0].U.ki.dwFlags = flags;
            Native.SendInput(1, inputs, Marshal.SizeOf(typeof(Native.INPUT)));
        }

        private static bool IsExtended(ushort vk)
        {
            return vk == 0x21 || vk == 0x22 || vk == 0x23 || vk == 0x24 ||
                   vk == 0x25 || vk == 0x26 || vk == 0x27 || vk == 0x28 ||
                   vk == 0x2D || vk == 0x2E || vk == 0x5B || vk == 0x5C ||
                   vk == 0xA3 || vk == 0xA5;
        }

        private static void SendCombo(string modCsv, ushort mainVk)
        {
            List<ushort> pressed = new List<ushort>();
            try
            {
                if (!string.IsNullOrEmpty(modCsv))
                {
                    foreach (string p in modCsv.Split(','))
                    {
                        ushort mv;
                        if (ushort.TryParse(p, out mv) && mv != 0)
                        {
                            SendVk(mv, false, IsExtended(mv));
                            pressed.Add(mv);
                        }
                    }
                }
                if (mainVk != 0)
                {
                    SendVk(mainVk, false, IsExtended(mainVk));
                    SendVk(mainVk, true, IsExtended(mainVk));
                }
            }
            finally
            {
                for (int i = pressed.Count - 1; i >= 0; i--) SendVk(pressed[i], true, IsExtended(pressed[i]));
            }
        }

        private static void TypeUnicode(string text)
        {
            if (string.IsNullOrEmpty(text)) return;
            string norm = text.Replace("\r\n", "\n").Replace("\r", "\n");
            for (int i = 0; i < norm.Length; i++)
            {
                char ch = norm[i];
                if (ch == '\n') { SendVk(0x0D, false, false); SendVk(0x0D, true, false); }
                else if (ch == '\t') { SendVk(0x09, false, false); SendVk(0x09, true, false); }
                else
                {
                    Native.INPUT[] inputs = new Native.INPUT[2];
                    inputs[0].type = Native.INPUT_KEYBOARD; inputs[0].U.ki.wScan = ch; inputs[0].U.ki.dwFlags = Native.KEYEVENTF_UNICODE;
                    inputs[1].type = Native.INPUT_KEYBOARD; inputs[1].U.ki.wScan = ch; inputs[1].U.ki.dwFlags = Native.KEYEVENTF_UNICODE | Native.KEYEVENTF_KEYUP;
                    Native.SendInput(2, inputs, Marshal.SizeOf(typeof(Native.INPUT)));
                }
            }
        }
    }

    internal static class SelfTest
    {
        public static int Run()
        {
            Native.InitDpi();
            SessionSnapshot snap = Native.InspectSessions();
            int err;
            string desk = Native.ReadInputDesktopName(out err);
            StringBuilder sb = new StringBuilder(512);
            sb.Append("{\"ok\":true,\"version\":\"").Append(Program.ServiceVersion)
              .Append("\",\"rdpConnected\":").Append(snap.rdpConnected ? "true" : "false")
              .Append(",\"rdpSessionId\":").Append(snap.rdpSessionId)
              .Append(",\"consoleSessionId\":").Append(snap.consoleSessionId)
              .Append(",\"consoleActive\":").Append(snap.consoleActive ? "true" : "false")
              .Append(",\"desktop\":\""); JsonUtil.Esc(sb, desk);
            sb.Append("\",\"desktopErr\":").Append(err)
              .Append(",\"sasPolicyValue\":").Append(snap.sasPolicyValue)
              .Append(",\"sasAvailable\":").Append(snap.sasAvailable ? "true" : "false")
              .Append(",\"screens\":").Append(Screen.AllScreens.Length)
              .Append('}');
            Console.WriteLine(sb.ToString());
            return 0;
        }
    }
}
