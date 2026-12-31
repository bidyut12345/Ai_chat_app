# High-speed persistent Windows 11 Remote Desktop & Screenshot worker for RiSriGPT.
# Compiles C# once, then executes the entire stdin/stdout loop inside compiled C# (`RunLoop`)
# using zero-copy CreateDIBSection + StretchBlt/BitBlt and cached GDI resources.
# Strictly enforces unlocked-desktop gating inside C# before & after every capture and before every input.
# Never attempts to bypass the Windows Secure Desktop (Winlogon / LogonUI) or accept credentials.

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

public static class RdNative {
  [StructLayout(LayoutKind.Sequential)]
  public struct POINT { public int X; public int Y; }

  [StructLayout(LayoutKind.Sequential)]
  public struct CURSORINFO {
    public int cbSize;
    public int flags;
    public IntPtr hCursor;
    public POINT ptScreenPos;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct ICONINFO {
    public bool fIcon;
    public int xHotspot;
    public int yHotspot;
    public IntPtr hbmMask;
    public IntPtr hbmColor;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct BITMAPINFOHEADER {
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
  public struct BITMAPINFO {
    public BITMAPINFOHEADER bmiHeader;
    public uint bmiColors;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct MOUSEINPUT {
    public int dx;
    public int dy;
    public uint mouseData;
    public uint dwFlags;
    public uint time;
    public IntPtr dwExtraInfo;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct KEYBDINPUT {
    public ushort wVk;
    public ushort wScan;
    public uint dwFlags;
    public uint time;
    public IntPtr dwExtraInfo;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct HARDWAREINPUT {
    public uint uMsg;
    public ushort wParamL;
    public ushort wParamH;
  }

  [StructLayout(LayoutKind.Explicit)]
  public struct InputUnion {
    [FieldOffset(0)] public MOUSEINPUT mi;
    [FieldOffset(0)] public KEYBDINPUT ki;
    [FieldOffset(0)] public HARDWAREINPUT hi;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct INPUT {
    public uint type;
    public InputUnion U;
  }

  const uint SRCCOPY = 0x00CC0020;
  const int COLORONCOLOR = 3;
  const int HALFTONE = 4;

  const uint INPUT_MOUSE = 0;
  const uint INPUT_KEYBOARD = 1;

  const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
  const uint MOUSEEVENTF_LEFTUP = 0x0004;
  const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
  const uint MOUSEEVENTF_RIGHTUP = 0x0010;
  const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
  const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
  const uint MOUSEEVENTF_WHEEL = 0x0800;
  const uint MOUSEEVENTF_HWHEEL = 0x01000;

  const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
  const uint KEYEVENTF_KEYUP = 0x0002;
  const uint KEYEVENTF_UNICODE = 0x0004;

  const int CURSOR_SHOWING = 0x00000001;
  const uint DI_NORMAL = 0x0003;
  const int UOI_NAME = 2;
  const uint DESKTOP_READOBJECTS = 0x0001;
  const int WTSConnectState = 8;
  const int WTSDisconnected = 4;

  [DllImport("user32.dll", SetLastError = true)] public static extern IntPtr SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll", SetLastError = true)] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll", SetLastError = true)] public static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);
  [DllImport("user32.dll", SetLastError = true)] public static extern bool CloseDesktop(IntPtr hDesktop);
  [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)] public static extern bool GetUserObjectInformation(IntPtr hObj, int nIndex, StringBuilder pvInfo, uint nLength, out uint lpnLengthNeeded);
  [DllImport("wtsapi32.dll", SetLastError = true)] public static extern bool WTSQuerySessionInformation(IntPtr hServer, int sessionId, int wtsInfoClass, out IntPtr ppBuffer, out int pBytesReturned);
  [DllImport("wtsapi32.dll")] public static extern void WTSFreeMemory(IntPtr memory);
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

  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out int pvAttribute, int cbAttribute);

  const int GWL_EXSTYLE = -20;
  const int WS_EX_TOOLWINDOW = 0x00000080;
  const int DWMWA_CLOAKED = 14;
  const int SW_RESTORE = 9;

  private sealed class WinItem {
    public long handle;
    public int pid;
    public string process;
    public string title;
    public bool minimized;
    public bool foreground;
  }

  private static ImageCodecInfo _jpegCodec;
  private static int _sessionId;
  private static long _lastSlowLockCheckTicks;
  private static bool _cachedLogonUi;
  private static int _cachedConnectState = -1;

  // Cached DIBSection capture surface for fast zero-allocation streaming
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

  private sealed class LockInfo {
    public bool unlocked;
    public bool locked;
    public string reason;
    public string desktop;
    public bool logonUi;
    public int sessionId;
    public int connectState;
  }

  private static void Init() {
    try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { try { SetProcessDPIAware(); } catch {} }
    _sessionId = Process.GetCurrentProcess().SessionId;
    foreach (ImageCodecInfo codec in ImageCodecInfo.GetImageEncoders()) {
      if (codec.MimeType == "image/jpeg") { _jpegCodec = codec; break; }
    }
    _encParams = new EncoderParameters(1);
    _encParams.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, 65L);
    _encQuality = 65L;
  }

  private static void EnsureCaptureSurface(IntPtr srcDc, int w, int h) {
    if (_capDc != IntPtr.Zero && _capW == w && _capH == h && _capBmp != null) return;
    ReleaseCaptureSurface();
    _capDc = CreateCompatibleDC(srcDc);
    BITMAPINFO bmi = new BITMAPINFO();
    bmi.bmiHeader.biSize = (uint)Marshal.SizeOf(typeof(BITMAPINFOHEADER));
    bmi.bmiHeader.biWidth = w;
    bmi.bmiHeader.biHeight = -h; // top-down DIB
    bmi.bmiHeader.biPlanes = 1;
    bmi.bmiHeader.biBitCount = 32;
    bmi.bmiHeader.biCompression = 0;
    _capDib = CreateDIBSection(srcDc, ref bmi, 0, out _capBits, IntPtr.Zero, 0);
    _capOldObj = SelectObject(_capDc, _capDib);
    _capBmp = new Bitmap(w, h, w * 4, PixelFormat.Format32bppRgb, _capBits);
    _capW = w;
    _capH = h;
  }

  private static void ReleaseCaptureSurface() {
    if (_capBmp != null) { try { _capBmp.Dispose(); } catch {} _capBmp = null; }
    if (_capDc != IntPtr.Zero) {
      if (_capOldObj != IntPtr.Zero) { SelectObject(_capDc, _capOldObj); _capOldObj = IntPtr.Zero; }
      if (_capDib != IntPtr.Zero) { DeleteObject(_capDib); _capDib = IntPtr.Zero; }
      DeleteDC(_capDc);
      _capDc = IntPtr.Zero;
    }
    _capBits = IntPtr.Zero;
    _capW = 0;
    _capH = 0;
  }

  private static void JsonEsc(StringBuilder sb, string s) {
    if (s == null) return;
    for (int i = 0; i < s.Length; i++) {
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

  private static void AppendLockJson(StringBuilder sb, LockInfo st) {
    sb.Append("{\"unlocked\":").Append(st.unlocked ? "true" : "false")
      .Append(",\"locked\":").Append(st.locked ? "true" : "false")
      .Append(",\"reason\":\""); JsonEsc(sb, st.reason);
    sb.Append("\",\"desktop\":\""); JsonEsc(sb, st.desktop);
    sb.Append("\",\"logon_ui\":").Append(st.logonUi ? "true" : "false")
      .Append(",\"session_id\":").Append(st.sessionId)
      .Append(",\"connect_state\":").Append(st.connectState).Append('}');
  }

  private static LockInfo CheckLockState(bool forceSlow) {
    LockInfo st = new LockInfo();
    st.sessionId = _sessionId;
    st.desktop = "";

    // Fast path (~0.1 ms): always check the live input desktop on every single frame and input.
    IntPtr hDesk = OpenInputDesktop(0, false, DESKTOP_READOBJECTS);
    int deskErr = Marshal.GetLastWin32Error();
    if (hDesk != IntPtr.Zero) {
      try {
        StringBuilder nameSb = new StringBuilder(128);
        uint needed = 0;
        if (GetUserObjectInformation(hDesk, UOI_NAME, nameSb, (uint)(nameSb.Capacity * 2), out needed)) {
          st.desktop = nameSb.ToString();
        }
      } finally {
        CloseDesktop(hDesk);
      }
    }

    // Slow OS queries (LogonUI process scan + WTS connect state) cached for 500 ms during streaming
    // to eliminate ~43 ms/frame and ~21 ms/mouse-move overhead; forced on status, PNG shots, or desk mismatch.
    long nowTicks = Stopwatch.GetTimestamp();
    bool needSlow = forceSlow || hDesk == IntPtr.Zero ||
      !string.Equals(st.desktop, "Default", StringComparison.OrdinalIgnoreCase) ||
      _lastSlowLockCheckTicks == 0 ||
      ((nowTicks - _lastSlowLockCheckTicks) * 1000L / Stopwatch.Frequency) >= 500L;

    if (needSlow) {
      _lastSlowLockCheckTicks = nowTicks;
      int cs = -1;
      try {
        IntPtr buf = IntPtr.Zero;
        int bytes = 0;
        if (WTSQuerySessionInformation(IntPtr.Zero, _sessionId, WTSConnectState, out buf, out bytes) && buf != IntPtr.Zero) {
          try { if (bytes >= 4) cs = Marshal.ReadInt32(buf); } finally { WTSFreeMemory(buf); }
        }
      } catch {}
      _cachedConnectState = cs;

      bool logonUi = false;
      try {
        Process[] procs = Process.GetProcessesByName("LogonUI");
        for (int i = 0; i < procs.Length; i++) {
          try { if (procs[i].SessionId == _sessionId) logonUi = true; } catch {}
          try { procs[i].Dispose(); } catch {}
        }
      } catch {}
      _cachedLogonUi = logonUi;
    }

    st.connectState = _cachedConnectState;
    st.logonUi = _cachedLogonUi;

    if (st.connectState == WTSDisconnected) {
      st.unlocked = false; st.locked = true;
      st.reason = "Windows session is disconnected (desktop is not active).";
      return st;
    }
    if (st.logonUi) {
      st.unlocked = false; st.locked = true;
      st.reason = "Windows lock screen (LogonUI) is active.";
      return st;
    }
    if (hDesk == IntPtr.Zero) {
      st.unlocked = false; st.locked = true;
      st.reason = (deskErr == 5)
        ? "Windows Secure Desktop (lock screen or UAC prompt) is active."
        : "No interactive input desktop is accessible (err " + deskErr + ").";
      return st;
    }
    if (!string.Equals(st.desktop, "Default", StringComparison.OrdinalIgnoreCase)) {
      st.unlocked = false; st.locked = true;
      if (string.Equals(st.desktop, "Screen-saver", StringComparison.OrdinalIgnoreCase)) st.reason = "Screen saver is active.";
      else if (string.Equals(st.desktop, "Winlogon", StringComparison.OrdinalIgnoreCase)) st.reason = "Windows Secure Desktop (Winlogon) is active.";
      else st.reason = "Input desktop is '" + st.desktop + "', not the unlocked user desktop.";
      return st;
    }

    st.unlocked = true; st.locked = false;
    st.reason = "Desktop is unlocked and interactive.";
    return st;
  }

  private static Rectangle ResolveBounds(string monitor, out string resolvedName) {
    Screen[] all = Screen.AllScreens;
    if (all.Length == 0) { resolvedName = "primary"; return Rectangle.Empty; }
    string m = (monitor ?? "primary").Trim().ToLowerInvariant();
    if (m == "all" || m == "virtual") { resolvedName = "all"; return SystemInformation.VirtualScreen; }
    int idx;
    if (int.TryParse(m, out idx) && idx >= 0 && idx < all.Length) {
      resolvedName = idx.ToString();
      return all[idx].Bounds;
    }
    resolvedName = "primary";
    return (Screen.PrimaryScreen ?? all[0]).Bounds;
  }

  private static void DrawCursorOnDc(IntPtr hdc, int originX, int originY, double scaleX, double scaleY) {
    try {
      CURSORINFO ci = new CURSORINFO();
      ci.cbSize = Marshal.SizeOf(typeof(CURSORINFO));
      if (!GetCursorInfo(ref ci) || (ci.flags & CURSOR_SHOWING) == 0 || ci.hCursor == IntPtr.Zero) return;
      int hotX = 0, hotY = 0;
      ICONINFO ii;
      if (GetIconInfo(ci.hCursor, out ii)) {
        hotX = ii.xHotspot;
        hotY = ii.yHotspot;
        if (ii.hbmMask != IntPtr.Zero) DeleteObject(ii.hbmMask);
        if (ii.hbmColor != IntPtr.Zero) DeleteObject(ii.hbmColor);
      }
      int drawX = (int)Math.Round((ci.ptScreenPos.X - hotX - originX) * scaleX);
      int drawY = (int)Math.Round((ci.ptScreenPos.Y - hotY - originY) * scaleY);
      int curW = Math.Max(10, (int)Math.Round(32 * scaleX));
      int curH = Math.Max(10, (int)Math.Round(32 * scaleY));
      DrawIconEx(hdc, drawX, drawY, ci.hCursor, scaleX < 0.99 ? curW : 0, scaleY < 0.99 ? curH : 0, 0, IntPtr.Zero, DI_NORMAL);
    } catch {}
  }

  private static void SendMouseFlag(uint flag, uint mouseData) {
    INPUT[] inputs = new INPUT[1];
    inputs[0].type = INPUT_MOUSE;
    inputs[0].U.mi.dwFlags = flag;
    inputs[0].U.mi.mouseData = mouseData;
    SendInput(1, inputs, Marshal.SizeOf(typeof(INPUT)));
  }

  private static void SendVk(ushort vk, bool keyUp, bool extended) {
    INPUT[] inputs = new INPUT[1];
    inputs[0].type = INPUT_KEYBOARD;
    inputs[0].U.ki.wVk = vk;
    uint flags = 0;
    if (extended) flags |= KEYEVENTF_EXTENDEDKEY;
    if (keyUp) flags |= KEYEVENTF_KEYUP;
    inputs[0].U.ki.dwFlags = flags;
    SendInput(1, inputs, Marshal.SizeOf(typeof(INPUT)));
  }

  private static bool IsExtendedVk(ushort vk) {
    return vk == 0x21 || vk == 0x22 || vk == 0x23 || vk == 0x24 ||
           vk == 0x25 || vk == 0x26 || vk == 0x27 || vk == 0x28 ||
           vk == 0x2D || vk == 0x2E || vk == 0x5B || vk == 0x5C ||
           vk == 0xA3 || vk == 0xA5;
  }

  private static void ClampCursor(int x, int y) {
    Rectangle vs = SystemInformation.VirtualScreen;
    SetCursorPos(Math.Max(vs.Left, Math.Min(vs.Right - 1, x)), Math.Max(vs.Top, Math.Min(vs.Bottom - 1, y)));
  }

  private static uint ButtonFlags(string button, bool down) {
    if (button == "right") return down ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_RIGHTUP;
    if (button == "middle") return down ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_MIDDLEUP;
    return down ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP;
  }

  private static void SendCombo(string modCsv, ushort mainVk) {
    List<ushort> pressed = new List<ushort>();
    try {
      if (!string.IsNullOrEmpty(modCsv)) {
        string[] parts = modCsv.Split(',');
        for (int i = 0; i < parts.Length; i++) {
          ushort mv;
          if (ushort.TryParse(parts[i], out mv) && mv != 0) {
            SendVk(mv, false, IsExtendedVk(mv));
            pressed.Add(mv);
          }
        }
      }
      if (mainVk != 0) {
        SendVk(mainVk, false, IsExtendedVk(mainVk));
        SendVk(mainVk, true, IsExtendedVk(mainVk));
      }
    } finally {
      for (int i = pressed.Count - 1; i >= 0; i--) SendVk(pressed[i], true, IsExtendedVk(pressed[i]));
    }
  }

  private static void TypeUnicode(string text) {
    if (string.IsNullOrEmpty(text)) return;
    string norm = text.Replace("\r\n", "\n").Replace("\r", "\n");
    for (int i = 0; i < norm.Length; i++) {
      char ch = norm[i];
      if (ch == '\n') {
        SendVk(0x0D, false, false); SendVk(0x0D, true, false);
      } else if (ch == '\t') {
        SendVk(0x09, false, false); SendVk(0x09, true, false);
      } else {
        INPUT[] inputs = new INPUT[2];
        inputs[0].type = INPUT_KEYBOARD; inputs[0].U.ki.wScan = ch; inputs[0].U.ki.dwFlags = KEYEVENTF_UNICODE;
        inputs[1].type = INPUT_KEYBOARD; inputs[1].U.ki.wScan = ch; inputs[1].U.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
        SendInput(2, inputs, Marshal.SizeOf(typeof(INPUT)));
      }
    }
  }

  private static void Reply(string json) {
    Console.Out.WriteLine(json);
    Console.Out.Flush();
  }

  private static void ReplyError(string id, string code, string message, LockInfo st) {
    _sb.Length = 0;
    _sb.Append("{\"id\":").Append(id).Append(",\"ok\":false,\"code\":\""); JsonEsc(_sb, code);
    _sb.Append("\",\"error\":\""); JsonEsc(_sb, message); _sb.Append('"');
    if (st != null) { _sb.Append(",\"status\":"); AppendLockJson(_sb, st); }
    _sb.Append('}');
    Reply(_sb.ToString());
  }

  private static void HandleStatus(string id) {
    LockInfo st = CheckLockState(true);
    Screen[] all = Screen.AllScreens;
    _sb.Length = 0;
    _sb.Append("{\"id\":").Append(id).Append(",\"ok\":true,\"status\":");
    AppendLockJson(_sb, st);
    _sb.Append(",\"screens\":[");
    for (int i = 0; i < all.Length; i++) {
      if (i > 0) _sb.Append(',');
      Screen s = all[i];
      _sb.Append("{\"id\":").Append(i)
         .Append(",\"device\":\""); JsonEsc(_sb, s.DeviceName);
      _sb.Append("\",\"primary\":").Append(s.Primary ? "true" : "false")
         .Append(",\"x\":").Append(s.Bounds.X)
         .Append(",\"y\":").Append(s.Bounds.Y)
         .Append(",\"width\":").Append(s.Bounds.Width)
         .Append(",\"height\":").Append(s.Bounds.Height).Append('}');
    }
    _sb.Append("]}");
    Reply(_sb.ToString());
  }

  private static void HandleCapture(string id, string[] parts) {
    Stopwatch sw = Stopwatch.StartNew();
    string monitor = parts.Length > 2 ? parts[2] : "primary";
    string format = parts.Length > 3 ? parts[3] : "jpeg";
    int quality = parts.Length > 4 ? int.Parse(parts[4]) : 65;
    int maxWidth = parts.Length > 5 ? int.Parse(parts[5]) : 1280;
    bool includeCursor = parts.Length > 6 && parts[6] == "1";
    bool isPng = string.Equals(format, "png", StringComparison.OrdinalIgnoreCase);

    LockInfo lockBefore = CheckLockState(isPng);
    if (!lockBefore.unlocked) {
      ReplyError(id, "desktop_locked", lockBefore.reason, lockBefore);
      return;
    }

    string resolvedMon;
    Rectangle src = ResolveBounds(monitor, out resolvedMon);
    if (src.Width <= 0 || src.Height <= 0) {
      ReplyError(id, "no_screen", "No active display bounds available.", lockBefore);
      return;
    }

    int outW = src.Width;
    int outH = src.Height;
    if (maxWidth > 0 && maxWidth < src.Width) {
      outW = Math.Max(320, maxWidth);
      outH = Math.Max(180, (int)Math.Round((double)src.Height * outW / src.Width));
    }

    IntPtr srcDc = GetDC(IntPtr.Zero);
    if (srcDc == IntPtr.Zero) {
      LockInfo afterFail = CheckLockState(true);
      ReplyError(id, afterFail.locked ? "desktop_locked" : "capture_failed",
        afterFail.locked ? afterFail.reason : "Could not acquire desktop DC.", afterFail);
      return;
    }

    bool bltOk = false;
    try {
      EnsureCaptureSurface(srcDc, outW, outH);
      if (outW == src.Width && outH == src.Height) {
        bltOk = BitBlt(_capDc, 0, 0, outW, outH, srcDc, src.X, src.Y, SRCCOPY);
      } else {
        bool useHalftone = isPng || quality > 50;
        SetStretchBltMode(_capDc, useHalftone ? HALFTONE : COLORONCOLOR);
        if (useHalftone) SetBrushOrgEx(_capDc, 0, 0, IntPtr.Zero);
        bltOk = StretchBlt(_capDc, 0, 0, outW, outH, srcDc, src.X, src.Y, src.Width, src.Height, SRCCOPY);
      }
      if (bltOk && includeCursor) {
        DrawCursorOnDc(_capDc, src.X, src.Y, (double)outW / src.Width, (double)outH / src.Height);
      }
    } finally {
      ReleaseDC(IntPtr.Zero, srcDc);
    }

    if (!bltOk) {
      LockInfo afterFail = CheckLockState(true);
      ReplyError(id, afterFail.locked ? "desktop_locked" : "capture_failed",
        afterFail.locked ? afterFail.reason : "Screen capture BitBlt/StretchBlt failed.", afterFail);
      return;
    }

    // Re-check lock state immediately after capture so frames taken during a lock transition never leak.
    LockInfo lockAfter = CheckLockState(false);
    if (!lockAfter.unlocked) {
      ReplyError(id, "desktop_locked", lockAfter.reason, lockAfter);
      return;
    }

    _memStream.SetLength(0);
    string outFmt;
    string outMime;
    if (isPng || _jpegCodec == null) {
      _capBmp.Save(_memStream, ImageFormat.Png);
      outFmt = "png";
      outMime = "image/png";
    } else {
      long q = Math.Max(20, Math.Min(95, quality <= 0 ? 65 : quality));
      if (_encQuality != q) {
        _encParams.Param[0].Dispose();
        _encParams.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, q);
        _encQuality = q;
      }
      _capBmp.Save(_memStream, _jpegCodec, _encParams);
      outFmt = "jpeg";
      outMime = "image/jpeg";
    }

    long len = _memStream.Length;
    string b64 = Convert.ToBase64String(_memStream.GetBuffer(), 0, (int)len);
    long ts = (long)(DateTime.UtcNow - new DateTime(1970, 1, 1)).TotalMilliseconds;
    long fgHandle = GetForegroundWindow().ToInt64();
    sw.Stop();

    _sb.Length = 0;
    _sb.Append("{\"id\":").Append(id)
       .Append(",\"ok\":true,\"status\":");
    AppendLockJson(_sb, lockAfter);
    _sb.Append(",\"width\":").Append(outW)
       .Append(",\"height\":").Append(outH)
       .Append(",\"srcX\":").Append(src.X)
       .Append(",\"srcY\":").Append(src.Y)
       .Append(",\"srcWidth\":").Append(src.Width)
       .Append(",\"srcHeight\":").Append(src.Height)
       .Append(",\"monitor\":\""); JsonEsc(_sb, resolvedMon);
    _sb.Append("\",\"format\":\"").Append(outFmt)
       .Append("\",\"mime\":\"").Append(outMime)
       .Append("\",\"bytes\":").Append((int)len)
       .Append(",\"captureMs\":").Append(sw.ElapsedMilliseconds)
       .Append(",\"activeHandle\":").Append(fgHandle)
       .Append(",\"ts\":").Append(ts)
       .Append(",\"dataBase64\":\"").Append(b64).Append("\"}");
    Reply(_sb.ToString());
  }

  private static string TitleOf(IntPtr h) {
    int len = GetWindowTextLength(h);
    if (len <= 0) return "";
    StringBuilder sb = new StringBuilder(len + 2);
    GetWindowText(h, sb, sb.Capacity);
    return sb.ToString();
  }

  private static readonly Dictionary<int, string> _procNameCache = new Dictionary<int, string>();
  private static long _procCacheClearTicks;

  private static string ProcNameOf(int pid) {
    long now = Stopwatch.GetTimestamp();
    if (_procCacheClearTicks == 0 || ((now - _procCacheClearTicks) * 1000L / Stopwatch.Frequency) >= 10000L) {
      _procNameCache.Clear();
      _procCacheClearTicks = now;
    }
    string cached;
    if (_procNameCache.TryGetValue(pid, out cached)) return cached;
    string name = "";
    try {
      using (Process p = Process.GetProcessById(pid)) { name = p.ProcessName; }
    } catch {}
    _procNameCache[pid] = name;
    return name;
  }

  private static void HandleLockCheck(string id) {
    LockInfo st = CheckLockState(false);
    _sb.Length = 0;
    _sb.Append("{\"id\":").Append(id).Append(",\"ok\":true,\"status\":");
    AppendLockJson(_sb, st);
    _sb.Append('}');
    Reply(_sb.ToString());
  }

  private static void HandleWindows(string id) {
    LockInfo st = CheckLockState(false);
    if (!st.unlocked) {
      ReplyError(id, "desktop_locked", st.reason, st);
      return;
    }
    long fg = GetForegroundWindow().ToInt64();
    List<WinItem> list = new List<WinItem>();
    EnumWindows(delegate(IntPtr h, IntPtr l) {
      if (!IsWindow(h) || !IsWindowVisible(h)) return true;
      if ((GetWindowLong(h, GWL_EXSTYLE) & WS_EX_TOOLWINDOW) != 0) return true;
      int cloaked = 0;
      try { if (DwmGetWindowAttribute(h, DWMWA_CLOAKED, out cloaked, 4) == 0 && cloaked != 0) return true; } catch {}
      string title = TitleOf(h);
      if (string.IsNullOrWhiteSpace(title)) return true;
      StringBuilder clsSb = new StringBuilder(128);
      GetClassName(h, clsSb, clsSb.Capacity);
      string cls = clsSb.ToString();
      if (cls == "Microsoft.UI.Content.PopupWindowSiteBridge" || title == "PopupHost" || cls == "Progman" || cls == "WorkerW") return true;
      uint pid = 0;
      GetWindowThreadProcessId(h, out pid);
      string procName = ProcNameOf((int)pid);
      WinItem item = new WinItem();
      item.handle = h.ToInt64();
      item.pid = (int)pid;
      item.process = procName;
      item.title = title;
      item.minimized = IsIconic(h);
      item.foreground = (item.handle == fg);
      list.Add(item);
      return true;
    }, IntPtr.Zero);

    list.Sort((a, b) => string.Compare(a.title, b.title, StringComparison.OrdinalIgnoreCase));

    _sb.Length = 0;
    _sb.Append("{\"id\":").Append(id).Append(",\"ok\":true,\"status\":");
    AppendLockJson(_sb, st);
    _sb.Append(",\"activeHandle\":").Append(fg).Append(",\"windows\":[");
    for (int i = 0; i < list.Count; i++) {
      if (i > 0) _sb.Append(',');
      WinItem w = list[i];
      _sb.Append("{\"handle\":").Append(w.handle)
         .Append(",\"pid\":").Append(w.pid)
         .Append(",\"process\":\""); JsonEsc(_sb, w.process);
      _sb.Append("\",\"title\":\""); JsonEsc(_sb, w.title);
      _sb.Append("\",\"minimized\":").Append(w.minimized ? "true" : "false")
         .Append(",\"foreground\":").Append(w.foreground ? "true" : "false").Append('}');
    }
    _sb.Append("]}");
    Reply(_sb.ToString());
  }

  private static void HandleFocus(string id, string[] parts) {
    LockInfo st = CheckLockState(false);
    if (!st.unlocked) {
      ReplyError(id, "desktop_locked", st.reason, st);
      return;
    }
    long handleVal;
    if (parts.Length < 3 || !long.TryParse(parts[2], out handleVal) || handleVal <= 0) {
      ReplyError(id, "invalid_handle", "Valid window handle is required.", st);
      return;
    }
    IntPtr h = new IntPtr(handleVal);
    if (!IsWindow(h)) {
      ReplyError(id, "stale_handle", "That window is no longer open.", st);
      return;
    }
    if (IsIconic(h)) ShowWindow(h, SW_RESTORE);
    if (GetForegroundWindow() != h) {
      keybd_event(0x12, 0, 0, UIntPtr.Zero);
      keybd_event(0x12, 0, 2, UIntPtr.Zero);
      IntPtr fg = GetForegroundWindow();
      uint fgPid, tgtPid;
      uint fgThread = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out fgPid) : 0;
      uint tgtThread = GetWindowThreadProcessId(h, out tgtPid);
      uint curThread = GetCurrentThreadId();
      bool attachedFg = false, attachedTgt = false;
      try {
        if (fgThread != 0 && fgThread != curThread) attachedFg = AttachThreadInput(curThread, fgThread, true);
        if (tgtThread != 0 && tgtThread != curThread) attachedTgt = AttachThreadInput(curThread, tgtThread, true);
        BringWindowToTop(h);
        SetForegroundWindow(h);
      } finally {
        if (attachedTgt) AttachThreadInput(curThread, tgtThread, false);
        if (attachedFg) AttachThreadInput(curThread, fgThread, false);
      }
    }
    long nowFg = GetForegroundWindow().ToInt64();
    string title = TitleOf(h);
    _sb.Length = 0;
    _sb.Append("{\"id\":").Append(id).Append(",\"ok\":true,\"status\":");
    AppendLockJson(_sb, st);
    _sb.Append(",\"handle\":").Append(handleVal)
       .Append(",\"activeHandle\":").Append(nowFg)
       .Append(",\"focused\":").Append(nowFg == handleVal ? "true" : "false")
       .Append(",\"title\":\""); JsonEsc(_sb, title);
    _sb.Append("\"}");
    Reply(_sb.ToString());
  }

  private static void HandleInput(string id, string[] parts) {
    LockInfo st = CheckLockState(false);
    if (!st.unlocked) {
      ReplyError(id, "desktop_locked", st.reason, st);
      return;
    }
    string action = parts.Length > 2 ? parts[2] : "";
    if (action == "move") {
      ClampCursor(int.Parse(parts[3]), int.Parse(parts[4]));
    } else if (action == "mousedown") {
      ClampCursor(int.Parse(parts[3]), int.Parse(parts[4]));
      SendMouseFlag(ButtonFlags(parts.Length > 5 ? parts[5] : "left", true), 0);
    } else if (action == "mouseup") {
      ClampCursor(int.Parse(parts[3]), int.Parse(parts[4]));
      SendMouseFlag(ButtonFlags(parts.Length > 5 ? parts[5] : "left", false), 0);
    } else if (action == "click") {
      ClampCursor(int.Parse(parts[3]), int.Parse(parts[4]));
      string b = parts.Length > 5 ? parts[5] : "left";
      SendMouseFlag(ButtonFlags(b, true), 0);
      SendMouseFlag(ButtonFlags(b, false), 0);
    } else if (action == "dblclick") {
      ClampCursor(int.Parse(parts[3]), int.Parse(parts[4]));
      string b = parts.Length > 5 ? parts[5] : "left";
      uint dn = ButtonFlags(b, true), up = ButtonFlags(b, false);
      SendMouseFlag(dn, 0); SendMouseFlag(up, 0);
      SendMouseFlag(dn, 0); SendMouseFlag(up, 0);
    } else if (action == "wheel") {
      ClampCursor(int.Parse(parts[3]), int.Parse(parts[4]));
      int dy = int.Parse(parts[5]);
      int dx = int.Parse(parts[6]);
      if (dy != 0) SendMouseFlag(MOUSEEVENTF_WHEEL, unchecked((uint)dy));
      if (dx != 0) SendMouseFlag(MOUSEEVENTF_HWHEEL, unchecked((uint)dx));
    } else if (action == "key") {
      string modCsv = parts.Length > 3 ? parts[3] : "";
      ushort vk = (parts.Length > 4 && parts[4].Length > 0) ? ushort.Parse(parts[4]) : (ushort)0;
      SendCombo(modCsv, vk);
    } else if (action == "type") {
      string b64 = parts.Length > 3 ? parts[3] : "";
      string text = Encoding.UTF8.GetString(Convert.FromBase64String(b64));
      TypeUnicode(text);
    } else {
      ReplyError(id, "bad_action", "Unknown input action: " + action, st);
      return;
    }
    _sb.Length = 0;
    _sb.Append("{\"id\":").Append(id).Append(",\"ok\":true,\"status\":");
    AppendLockJson(_sb, st);
    _sb.Append('}');
    Reply(_sb.ToString());
  }

  public static void RunLoop() {
    Init();
    try {
      string line;
      while ((line = Console.In.ReadLine()) != null) {
        if (line.Length == 0) continue;
        string[] parts = line.Split('\t');
        string id = parts[0];
        string op = parts.Length > 1 ? parts[1] : "";
        try {
          if (op == "status") HandleStatus(id);
          else if (op == "lockcheck") HandleLockCheck(id);
          else if (op == "capture") HandleCapture(id, parts);
          else if (op == "input") HandleInput(id, parts);
          else if (op == "windows") HandleWindows(id);
          else if (op == "focus") HandleFocus(id, parts);
          else if (op == "ping") Reply("{\"id\":" + id + ",\"ok\":true}");
          else if (op == "quit") { Reply("{\"id\":" + id + ",\"ok\":true}"); break; }
          else ReplyError(id, "bad_op", "Unknown op: " + op, null);
        } catch (Exception ex) {
          ReplyError(id, "worker_error", ex.Message, null);
        }
      }
    } finally {
      ReleaseCaptureSurface();
      if (_encParams != null) { try { _encParams.Dispose(); } catch {} _encParams = null; }
      if (_memStream != null) { try { _memStream.Dispose(); } catch {} _memStream = null; }
    }
  }
}
'@ -ReferencedAssemblies "System.Drawing", "System.Windows.Forms"

[RdNative]::RunLoop()
