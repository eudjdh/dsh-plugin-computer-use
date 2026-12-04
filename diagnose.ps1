#requires -Version 5.1
<#
.SYNOPSIS
    DSH Computer Use - Windows 端环境自检（M0.5）。

.DESCRIPTION
    独立脚本：不依赖 DSH 插件，不修改任何配置。
    测量 Windows 上决定 computer-use 可用性的关键数字：
      1. 显示器、分辨率、每屏缩放率
      2. 声明 DPI 感知前后的 CopyFromScreen 位图尺寸差异
      3. 光标落点精度（移到已知点 -> 截图 -> 量误差）与点击注入
      4. 前台窗口 / 任务栏的 UIA 树规模与枚举耗时、InvokePattern 可用性
      5. 中文 + emoji 经 SendInput 的输入回读
      6. 是否提权、UIPI 是否会拦截向高完整性窗口的消息
      7. 后台动作（MSAA 默认动作，不移动指针）是否可行

    注意：默认会短暂显示一个置顶的"探针窗口"，并把鼠标移到 5 个点、输入一段文字。
    只会点击/输入到探针窗口自身，不会碰你的其他窗口。约 5 秒完成。
    用 -NoInput 可跳过所有输入测试。

    输出：
      diagnose-report.txt   人读报告（UTF-8，可直接贴回）
      diagnose-report.json  机器可读结果
      diagnose-shots\*.png  仅含探针窗口的截图（不含你的桌面内容）

.PARAMETER OutDir
    报告输出目录，默认脚本所在目录。

.PARAMETER NoInput
    只读模式：不移动鼠标、不注入键盘、不创建探针窗口。

.PARAMETER NoUia
    跳过 UIA 测试。

.PARAMETER NoShots
    不保存探针截图。

.PARAMETER NoCountdown
    跳过开始前的 3 秒倒计时。

.PARAMETER UiaTimeoutMs
    UIA 属性读取的软超时（毫秒），默认 15000。

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File .\diagnose.ps1

.EXAMPLE
    .\diagnose.ps1 -NoInput
#>
[CmdletBinding()]
param(
    [string]$OutDir = '',
    [switch]$NoInput,
    [switch]$NoUia,
    [switch]$NoShots,
    [switch]$NoCountdown,
    [int]$UiaTimeoutMs = 15000
)

$ErrorActionPreference = 'Stop'
$script:Version = '0.1.0'
$script:Lines = New-Object System.Collections.Generic.List[string]
$script:Results = New-Object System.Collections.ArrayList
$script:Json = [ordered]@{
    schema        = 'dsh-cu-diagnose/1'
    scriptVersion = $script:Version
    generatedAt   = (Get-Date).ToString('o')
}
$script:Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$script:Utf8Bom = New-Object System.Text.UTF8Encoding($true)
[Console]::OutputEncoding = $script:Utf8NoBom

# --------------------------------------------------------------------------
# 内联 C# 助手（P/Invoke）。用 Add-Type 编译；在低完整性/受限环境里 Add-Type 的
# CodeDom 临时目录会失败，此时回落到 csc.exe 直接编译 + 从字节加载。
# --------------------------------------------------------------------------
$script:CsSource = @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text;

namespace DshCuDiag
{
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left, Top, Right, Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    public struct POINT { public int X, Y; }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct MONITORINFOEX
    {
        public int cbSize;
        public RECT rcMonitor;
        public RECT rcWork;
        public int dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string szDevice;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct DEVMODE
    {
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmDeviceName;
        public short dmSpecVersion, dmDriverVersion, dmSize, dmDriverExtra;
        public int dmFields;
        public int dmPositionX, dmPositionY, dmDisplayOrientation, dmDisplayFixedOutput;
        public short dmColor, dmDuplex, dmYResolution, dmTTOption, dmCollate;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmFormName;
        public short dmLogPixels;
        public int dmBitsPerPel, dmPelsWidth, dmPelsHeight;
        public int dmDisplayFlags, dmDisplayFrequency, dmICMMethod, dmICMIntent, dmMediaType, dmDitherType;
        public int dmReserved1, dmReserved2, dmPanningWidth, dmPanningHeight;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct CURSORINFO
    {
        public int cbSize;
        public int flags;
        public IntPtr hCursor;
        public POINT ptScreenPos;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct MOUSEINPUT { public int dx, dy, mouseData, dwFlags, time; public IntPtr dwExtraInfo; }

    [StructLayout(LayoutKind.Sequential)]
    public struct KEYBDINPUT { public short wVk, wScan; public int dwFlags, time; public IntPtr dwExtraInfo; }

    [StructLayout(LayoutKind.Sequential)]
    public struct HARDWAREINPUT { public int uMsg; public short wParamL, wParamH; }

    [StructLayout(LayoutKind.Explicit)]
    public struct InputUnion
    {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
        [FieldOffset(0)] public HARDWAREINPUT hi;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct INPUT { public int type; public InputUnion U; }

    [StructLayout(LayoutKind.Sequential)]
    public struct LASTINPUTINFO { public int cbSize; public int dwTime; }

    [StructLayout(LayoutKind.Sequential)]
    public struct SID_AND_ATTRIBUTES { public IntPtr Sid; public int Attributes; }

    [StructLayout(LayoutKind.Sequential)]
    public struct TOKEN_MANDATORY_LABEL { public SID_AND_ATTRIBUTES Label; }

    public class MonitorRecord
    {
        public string Device;
        public int X, Y, W, H;
        public int WorkX, WorkY, WorkW, WorkH;
        public bool Primary;
        public int DpiX, DpiY;
        public string Mode;
        public int Frequency;
        public string DpiError;
    }

    public class WindowRecord
    {
        public IntPtr Handle;
        public string Title;
        public string ClassName;
        public int Pid;
        public string Integrity;
        public int X, Y, W, H;
        public bool Visible;
    }

    public static class Native
    {
        // ---------- user32 ----------
        [DllImport("user32.dll", SetLastError = true)] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
        [DllImport("user32.dll")] static extern IntPtr GetThreadDpiAwarenessContext();
        [DllImport("user32.dll", SetLastError = true)] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr value);
        [DllImport("user32.dll")] static extern int GetAwarenessFromDpiAwarenessContext(IntPtr value);
        [DllImport("user32.dll")] static extern bool AreDpiAwarenessContextsEqual(IntPtr a, IntPtr b);

        [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
        [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll", SetLastError = true)] static extern bool SetForegroundWindow(IntPtr hWnd);
        [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr hWnd);
        [DllImport("user32.dll")] static extern int GetWindowThreadProcessId(IntPtr hWnd, out int pid);
        [DllImport("user32.dll")] static extern bool AttachThreadInput(int idAttach, int idAttachTo, bool attach);
        [DllImport("kernel32.dll")] static extern int GetCurrentThreadId();
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int maxCount);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr hWnd, StringBuilder text, int maxCount);
        [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hWnd);
        [DllImport("user32.dll")] static extern bool IsWindow(IntPtr hWnd);
        [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
        [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT pt);
        [DllImport("user32.dll", SetLastError = true)] static extern bool SetCursorPos(int x, int y);
        [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT pt);
        [DllImport("user32.dll")] static extern bool GetCursorInfo(ref CURSORINFO info);
        [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint count, INPUT[] inputs, int size);
        [DllImport("user32.dll", SetLastError = true)] static extern bool PostMessage(IntPtr hWnd, int msg, IntPtr wParam, IntPtr lParam);
        [DllImport("user32.dll")] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
        [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr hDesktop);
        [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LASTINPUTINFO info);
        [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc cb, IntPtr data);
        delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr data);
        [DllImport("user32.dll")] static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr clip, MonitorEnumProc cb, IntPtr data);
        delegate bool MonitorEnumProc(IntPtr hMonitor, IntPtr hdc, ref RECT rect, IntPtr data);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool GetMonitorInfo(IntPtr hMonitor, ref MONITORINFOEX info);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool EnumDisplaySettings(string device, int mode, ref DEVMODE devmode);
        [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hWnd, int cmd);

        // ---------- shcore / kernel32 / advapi32 / oleacc ----------
        [DllImport("shcore.dll")] static extern int GetDpiForMonitor(IntPtr hmonitor, int dpiType, out uint dpiX, out uint dpiY);
        [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
        [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr handle);
        [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
        [DllImport("advapi32.dll", SetLastError = true)] static extern bool GetTokenInformation(IntPtr token, int infoClass, IntPtr info, int infoLength, out int returnLength);
        [DllImport("advapi32.dll")] static extern IntPtr GetSidSubAuthority(IntPtr sid, int index);
        [DllImport("advapi32.dll")] static extern IntPtr GetSidSubAuthorityCount(IntPtr sid);
        [DllImport("oleacc.dll")] static extern int AccessibleObjectFromWindow(IntPtr hwnd, uint id, ref Guid iid, [MarshalAs(UnmanagedType.Interface)] out object acc);

        const int SM_CXSCREEN = 0, SM_CYSCREEN = 1;
        const int SM_XVIRTUALSCREEN = 76, SM_YVIRTUALSCREEN = 77;
        const int SM_CXVIRTUALSCREEN = 78, SM_CYVIRTUALSCREEN = 79, SM_REMOTESESSION = 0x1000;

        public static readonly IntPtr DPI_UNAWARE = new IntPtr(-1);
        public static readonly IntPtr DPI_SYSTEM = new IntPtr(-2);
        public static readonly IntPtr DPI_PER_MONITOR = new IntPtr(-3);
        public static readonly IntPtr DPI_PER_MONITOR_V2 = new IntPtr(-4);

        // ---------- DPI ----------
        public static string SetPerMonitorV2()
        {
            try
            {
                if (SetProcessDpiAwarenessContext(DPI_PER_MONITOR_V2)) return "";
                int err = Marshal.GetLastWin32Error();
                return "win32=" + err + " (" + new Win32Exception(err).Message + ")";
            }
            catch (EntryPointNotFoundException)
            {
                return "not available (Windows < 10 1703)";
            }
        }

        public static string AwarenessOf(IntPtr context)
        {
            if (AreDpiAwarenessContextsEqual(context, DPI_PER_MONITOR_V2)) return "per-monitor-v2";
            if (AreDpiAwarenessContextsEqual(context, DPI_PER_MONITOR)) return "per-monitor";
            if (AreDpiAwarenessContextsEqual(context, DPI_SYSTEM)) return "system";
            if (AreDpiAwarenessContextsEqual(context, DPI_UNAWARE)) return "unaware";
            return "code" + GetAwarenessFromDpiAwarenessContext(context);
        }

        public static string ThreadAwareness() { return AwarenessOf(GetThreadDpiAwarenessContext()); }
        public static IntPtr PushThreadAwareness(IntPtr context) { return SetThreadDpiAwarenessContext(context); }
        public static void PopThreadAwareness(IntPtr previous) { if (previous != IntPtr.Zero) SetThreadDpiAwarenessContext(previous); }

        // ---------- metrics ----------
        public static int[] Metrics()
        {
            return new int[] {
                GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN),
                GetSystemMetrics(SM_CXVIRTUALSCREEN), GetSystemMetrics(SM_CYVIRTUALSCREEN),
                GetSystemMetrics(SM_XVIRTUALSCREEN), GetSystemMetrics(SM_YVIRTUALSCREEN),
                GetSystemMetrics(SM_REMOTESESSION)
            };
        }

        // ---------- displays ----------
        public static MonitorRecord[] Monitors()
        {
            List<MonitorRecord> list = new List<MonitorRecord>();
            MonitorEnumProc cb = delegate (IntPtr hMon, IntPtr hdc, ref RECT rect, IntPtr data)
            {
                MONITORINFOEX mi = new MONITORINFOEX();
                mi.cbSize = Marshal.SizeOf(typeof(MONITORINFOEX));
                if (!GetMonitorInfo(hMon, ref mi)) return true;
                MonitorRecord m = new MonitorRecord();
                m.Device = mi.szDevice;
                m.X = mi.rcMonitor.Left; m.Y = mi.rcMonitor.Top;
                m.W = mi.rcMonitor.Right - mi.rcMonitor.Left;
                m.H = mi.rcMonitor.Bottom - mi.rcMonitor.Top;
                m.WorkX = mi.rcWork.Left; m.WorkY = mi.rcWork.Top;
                m.WorkW = mi.rcWork.Right - mi.rcWork.Left;
                m.WorkH = mi.rcWork.Bottom - mi.rcWork.Top;
                m.Primary = (mi.dwFlags & 1) != 0;
                uint dx, dy;
                int hr = GetDpiForMonitor(hMon, 0, out dx, out dy);
                if (hr == 0) { m.DpiX = (int)dx; m.DpiY = (int)dy; }
                else { m.DpiX = -1; m.DpiY = -1; m.DpiError = "hr=0x" + hr.ToString("X8"); }
                DEVMODE dm = new DEVMODE();
                dm.dmSize = (short)Marshal.SizeOf(typeof(DEVMODE));
                if (EnumDisplaySettings(mi.szDevice, -1, ref dm))
                {
                    m.Mode = dm.dmPelsWidth + "x" + dm.dmPelsHeight;
                    m.Frequency = dm.dmDisplayFrequency;
                }
                list.Add(m);
                return true;
            };
            EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, cb, IntPtr.Zero);
            return list.ToArray();
        }

        // ---------- capture ----------
        public static Bitmap Capture(int x, int y, int w, int h)
        {
            if (w <= 0 || h <= 0) throw new ArgumentOutOfRangeException("Capture", "empty rectangle");
            Bitmap bmp = new Bitmap(w, h, PixelFormat.Format32bppArgb);
            using (Graphics g = Graphics.FromImage(bmp))
            {
                g.CopyFromScreen(x, y, 0, 0, new Size(w, h), CopyPixelOperation.SourceCopy);
            }
            return bmp;
        }

        /// <summary>十字线交点：取匹配像素最多的列/行。返回 [x,y,count,maxCol,maxRow]。</summary>
        public static int[] FindCrosshair(Bitmap bmp, int r, int g, int b, int tol)
        {
            int[] cols = new int[bmp.Width];
            int[] rows = new int[bmp.Height];
            int count = 0;
            Rectangle rect = new Rectangle(0, 0, bmp.Width, bmp.Height);
            BitmapData data = bmp.LockBits(rect, ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
            try
            {
                int stride = data.Stride;
                byte[] row = new byte[Math.Abs(stride)];
                for (int y = 0; y < bmp.Height; y++)
                {
                    IntPtr line = new IntPtr(data.Scan0.ToInt64() + (long)y * stride);
                    Marshal.Copy(line, row, 0, row.Length);
                    for (int x = 0; x < bmp.Width; x++)
                    {
                        int i = x * 4;
                        if (Math.Abs(row[i + 2] - r) <= tol && Math.Abs(row[i + 1] - g) <= tol && Math.Abs(row[i] - b) <= tol)
                        {
                            count++; cols[x]++; rows[y]++;
                        }
                    }
                }
            }
            finally { bmp.UnlockBits(data); }
            int bestX = -1, bestY = -1, maxCol = 0, maxRow = 0;
            for (int x = 0; x < cols.Length; x++) if (cols[x] > maxCol) { maxCol = cols[x]; bestX = x; }
            for (int y = 0; y < rows.Length; y++) if (rows[y] > maxRow) { maxRow = rows[y]; bestY = y; }
            return new int[] { bestX, bestY, count, maxCol, maxRow };
        }

        // ---------- input ----------
        public static int[] CursorPos()
        {
            POINT p;
            if (!GetCursorPos(out p)) return new int[] { -1, -1 };
            return new int[] { p.X, p.Y };
        }

        public static bool MoveTo(int x, int y) { return SetCursorPos(x, y); }

        public static bool ClickLeft()
        {
            INPUT[] inputs = new INPUT[2];
            inputs[0].type = 0;
            inputs[0].U.mi.dwFlags = 0x0002; // LEFTDOWN
            inputs[1].type = 0;
            inputs[1].U.mi.dwFlags = 0x0004; // LEFTUP
            uint sent = SendInput(2, inputs, Marshal.SizeOf(typeof(INPUT)));
            return sent == 2;
        }

        public static int TypeUnicode(string text)
        {
            if (string.IsNullOrEmpty(text)) return 0;
            INPUT[] inputs = new INPUT[text.Length * 2];
            for (int i = 0; i < text.Length; i++)
            {
                inputs[i * 2].type = 1;
                inputs[i * 2].U.ki.wVk = 0;
                inputs[i * 2].U.ki.wScan = (short)text[i];
                inputs[i * 2].U.ki.dwFlags = 0x0004; // KEYEVENTF_UNICODE
                inputs[i * 2 + 1].type = 1;
                inputs[i * 2 + 1].U.ki.wVk = 0;
                inputs[i * 2 + 1].U.ki.wScan = (short)text[i];
                inputs[i * 2 + 1].U.ki.dwFlags = 0x0004 | 0x0002; // UNICODE | KEYUP
            }
            uint sent = SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
            return (int)sent;
        }

        // ---------- windows ----------
        public static IntPtr Foreground() { return GetForegroundWindow(); }

        public static bool ForceForeground(IntPtr hwnd)
        {
            if (hwnd == IntPtr.Zero) return false;
            IntPtr fg = GetForegroundWindow();
            int fgPid;
            int fgThread = GetWindowThreadProcessId(fg, out fgPid);
            int cur = GetCurrentThreadId();
            bool attached = false;
            if (fgThread != 0 && fgThread != cur) attached = AttachThreadInput(cur, fgThread, true);
            try
            {
                ShowWindow(hwnd, 5); // SW_SHOW
                BringWindowToTop(hwnd);
                return SetForegroundWindow(hwnd);
            }
            finally
            {
                if (attached) AttachThreadInput(cur, fgThread, false);
            }
        }

        public static string WindowTitle(IntPtr hwnd)
        {
            if (hwnd == IntPtr.Zero) return "";
            StringBuilder sb = new StringBuilder(512);
            GetWindowText(hwnd, sb, sb.Capacity);
            return sb.ToString();
        }

        public static string ClassName(IntPtr hwnd)
        {
            if (hwnd == IntPtr.Zero) return "";
            StringBuilder sb = new StringBuilder(256);
            GetClassName(hwnd, sb, sb.Capacity);
            return sb.ToString();
        }

        public static int WindowPid(IntPtr hwnd)
        {
            int pid;
            GetWindowThreadProcessId(hwnd, out pid);
            return pid;
        }

        public static bool WindowRect(IntPtr hwnd, out int x, out int y, out int w, out int h)
        {
            RECT r;
            if (!GetWindowRect(hwnd, out r)) { x = y = w = h = 0; return false; }
            x = r.Left; y = r.Top; w = r.Right - r.Left; h = r.Bottom - r.Top;
            return true;
        }

        public static int WindowPidAtPoint(int x, int y)
        {
            POINT p; p.X = x; p.Y = y;
            IntPtr h = WindowFromPoint(p);
            if (h == IntPtr.Zero) return 0;
            return WindowPid(h);
        }

        public static bool IsWindowAlive(IntPtr h) { return h != IntPtr.Zero && IsWindow(h); }

        public static int LastInputTick()
        {
            LASTINPUTINFO li = new LASTINPUTINFO();
            li.cbSize = Marshal.SizeOf(typeof(LASTINPUTINFO));
            if (!GetLastInputInfo(ref li)) return -1;
            return li.dwTime;
        }

        public static bool InputDesktopAccessible()
        {
            IntPtr h = OpenInputDesktop(0, false, 0x0001 | 0x0100); // READOBJECTS | SWITCHDESKTOP
            if (h == IntPtr.Zero) return false;
            CloseDesktop(h);
            return true;
        }

        // ---------- integrity / elevation ----------
        public static string IntegrityLevel() { return IntegrityOfProcess(System.Diagnostics.Process.GetCurrentProcess().Id); }

        public static string IntegrityOfProcess(int pid)
        {
            int level = IntegrityValueOfProcess(pid);
            switch (level)
            {
                case 0x1000: return "Low";
                case 0x2000: return "Medium";
                case 0x3000: return "High";
                case 0x4000: return "System";
                case 0x5000: return "Protected";
                case -1: return "unknown";
                default: return "0x" + level.ToString("X");
            }
        }

        public static int IntegrityValueOfProcess(int pid)
        {
            IntPtr proc = OpenProcess(0x1000, false, pid); // PROCESS_QUERY_LIMITED_INFORMATION
            if (proc == IntPtr.Zero) return -1;
            IntPtr token = IntPtr.Zero;
            try
            {
                if (!OpenProcessToken(proc, 0x0008, out token)) return -1; // TOKEN_QUERY
                int len;
                GetTokenInformation(token, 25, IntPtr.Zero, 0, out len); // TokenIntegrityLevel
                if (len <= 0) return -1;
                IntPtr buf = Marshal.AllocHGlobal(len);
                try
                {
                    if (!GetTokenInformation(token, 25, buf, len, out len)) return -1;
                    TOKEN_MANDATORY_LABEL label = (TOKEN_MANDATORY_LABEL)Marshal.PtrToStructure(buf, typeof(TOKEN_MANDATORY_LABEL));
                    IntPtr countPtr = GetSidSubAuthorityCount(label.Label.Sid);
                    int count = Marshal.ReadByte(countPtr);
                    IntPtr sub = GetSidSubAuthority(label.Label.Sid, count - 1);
                    return Marshal.ReadInt32(sub);
                }
                finally { Marshal.FreeHGlobal(buf); }
            }
            finally
            {
                if (token != IntPtr.Zero) CloseHandle(token);
                CloseHandle(proc);
            }
        }

        public static bool IsElevated()
        {
            try
            {
                using (System.Security.Principal.WindowsIdentity id = System.Security.Principal.WindowsIdentity.GetCurrent())
                {
                    return new System.Security.Principal.WindowsPrincipal(id).IsInRole(System.Security.Principal.WindowsBuiltInRole.Administrator);
                }
            }
            catch { return false; }
        }

        // ---------- MSAA (legacy IAccessible) ----------
        public static object GetAccessible(IntPtr hwnd)
        {
            Guid iid = new Guid("618736E0-3C3D-11CF-810C-00AA00389B71"); // IID_IAccessible
            object acc;
            int hr = AccessibleObjectFromWindow(hwnd, 0xFFFFFFFC, ref iid, out acc); // OBJID_CLIENT
            if (hr != 0) throw new COMException("AccessibleObjectFromWindow hr=0x" + hr.ToString("X8"), hr);
            return acc;
        }

        // ---------- UIPI probe ----------
        public static int PostUipiProbe(IntPtr hwnd)
        {
            // WM_USER+1 属于被 UIPI 检查的用户消息；目标完整性更高时会返回 5 (拒绝访问)。
            bool ok = PostMessage(hwnd, 0x0401, IntPtr.Zero, IntPtr.Zero);
            return ok ? 0 : Marshal.GetLastWin32Error();
        }

        public static WindowRecord[] TopLevelWindows(bool onlyTitled)
        {
            List<WindowRecord> list = new List<WindowRecord>();
            EnumWindowsProc cb = delegate (IntPtr hWnd, IntPtr data)
            {
                string title = WindowTitle(hWnd);
                string className = ClassName(hWnd);
                bool vis = IsWindowVisible(hWnd);
                if (onlyTitled && (!vis || title.Length == 0)) return true;
                WindowRecord w = new WindowRecord();
                w.Handle = hWnd;
                w.Title = title;
                w.ClassName = className;
                w.Visible = vis;
                w.Pid = WindowPid(hWnd);
                w.Integrity = IntegrityOfProcess(w.Pid);
                int x, y, cw, ch;
                if (WindowRect(hWnd, out x, out y, out cw, out ch)) { w.X = x; w.Y = y; w.W = cw; w.H = ch; }
                list.Add(w);
                return true;
            };
            EnumWindows(cb, IntPtr.Zero);
            return list.ToArray();
        }
    }
}
'@

# --------------------------------------------------------------------------
# 报告工具
# --------------------------------------------------------------------------
function Write-Report {
    param([string]$Text = '')
    $script:Lines.Add($Text)
    [Console]::WriteLine($Text)
}

function Get-StatusTag {
    param([string]$Status)
    switch ($Status) {
        'PASS' { return '[PASS]' }
        'WARN' { return '[WARN]' }
        'FAIL' { return '[FAIL]' }
        'SKIP' { return '[SKIP]' }
        default { return '[INFO]' }
    }
}

function Add-Result {
    param(
        [string]$Id,
        [string]$Title,
        [string]$Status,
        [string]$Detail = '',
        $Data = $null
    )
    [void]$script:Results.Add([pscustomobject]@{
        id = $Id; title = $Title; status = $Status; detail = $Detail; data = $Data
    })
}

function Write-Section {
    param([string]$Number, [string]$Title)
    Write-Report ''
    Write-Report ('=' * 78)
    Write-Report ("[{0}] {1}" -f $Number, $Title)
    Write-Report ('=' * 78)
}

function Get-CountOfStatus {
    param([string]$Status)
    return @($script:Results | Where-Object { $_.status -eq $Status }).Count
}

function Initialize-NativeHelper {
    if ('DshCuDiag.Native' -as [type]) { return 'already-loaded' }
    Add-Type -AssemblyName System.Drawing -ErrorAction Stop

    # 首选 Add-Type（普通用户会话）
    $refs = @('System.Drawing')
    try {
        $params = @{
            TypeDefinition = $script:CsSource
            Language       = 'CSharp'
            ErrorAction    = 'Stop'
        }
        if ($refs.Count -gt 0) { $params['ReferencedAssemblies'] = $refs }
        Add-Type @params
        return 'Add-Type'
    } catch {
        $script:AddTypeError = $_.Exception.Message
    }

    # 回落：csc.exe 直接编译（低完整性/受限环境里 CodeDom 的临时目录会失败）
    $cscCandidates = @()
    if ([Environment]::Is64BitProcess) {
        $cscCandidates += (Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe')
    }
    $cscCandidates += (Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe')
    $csc = $cscCandidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
    if (-not $csc) { throw '找不到 csc.exe（需要 .NET Framework 4.x）' }

    $tmpDir = Join-Path ([IO.Path]::GetTempPath()) 'dsh-cu-diagnose'
    New-Item -ItemType Directory -Force -Path $tmpDir | Out-Null
    $csPath = Join-Path $tmpDir 'DshCuDiag.cs'
    $dllPath = Join-Path $tmpDir 'DshCuDiag.dll'
    [IO.File]::WriteAllText($csPath, $script:CsSource, $script:Utf8Bom)
    if (Test-Path -LiteralPath $dllPath) { Remove-Item -LiteralPath $dllPath -Force -ErrorAction SilentlyContinue }
    $cscArgs = @('/nologo', '/target:library', '/optimize+', ('/out:' + $dllPath), '/r:System.dll', '/r:System.Drawing.dll')
    $cscArgs += $csPath
    $cscOut = & $csc @cscArgs 2>&1
    if (-not (Test-Path -LiteralPath $dllPath)) {
        throw ('csc 编译失败: ' + (($cscOut | Out-String).Trim()))
    }
    [Reflection.Assembly]::Load([IO.File]::ReadAllBytes($dllPath)) | Out-Null
    return 'csc'
}

# --------------------------------------------------------------------------
# 0. 基础准备
# --------------------------------------------------------------------------
if ($OutDir -eq '') { $OutDir = $PSScriptRoot }
if (-not (Test-Path -LiteralPath $OutDir)) {
    New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
}
$canWrite = $true
try {
    $probeFile = Join-Path $OutDir ('.diagnose-write-test-' + [guid]::NewGuid().ToString('N') + '.tmp')
    [IO.File]::WriteAllText($probeFile, 'x')
    Remove-Item -LiteralPath $probeFile -Force
} catch {
    $canWrite = $false
    $OutDir = Join-Path ([IO.Path]::GetTempPath()) 'dsh-cu-diagnose'
    New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
}
$reportPath = Join-Path $OutDir 'diagnose-report.txt'
$jsonPath = Join-Path $OutDir 'diagnose-report.json'
$shotsDir = Join-Path $OutDir 'diagnose-shots'
if (-not $NoShots -and -not $NoInput -and -not (Test-Path -LiteralPath $shotsDir)) {
    New-Item -ItemType Directory -Force -Path $shotsDir | Out-Null
}
Write-Report ('#' * 78)
Write-Report '#  DSH Computer Use - Windows 端自检报告 (diagnose.ps1 v' + $script:Version + ')'
Write-Report '#  生成时间: ' + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss zzz')
Write-Report ('#' * 78)

try {
    $script:HelperMode = Initialize-NativeHelper
} catch {
    Write-Report ''
    Write-Report 'FATAL: 内联 C# 助手加载失败，无法继续。'
    Write-Report ('  原因: ' + $_.Exception.Message)
    Write-Report '  建议: 用普通 PowerShell 窗口运行；或检查 .NET Framework 4.x 与 csc.exe。'
    $script:Json['fatal'] = $_.Exception.Message
    [IO.File]::WriteAllText($reportPath, (($script:Lines -join "`r`n") + "`r`n"), $script:Utf8Bom)
    exit 2
}

# --------------------------------------------------------------------------
# 1. 运行环境
# --------------------------------------------------------------------------
Write-Section '0' '运行环境'

$osCaption = ''
try {
    $os = Get-CimInstance -ClassName Win32_OperatingSystem -ErrorAction Stop
    $osCaption = $os.Caption
} catch {
    try {
        $cv = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion' -ErrorAction Stop
        $osCaption = $cv.ProductName
    } catch { $osCaption = 'unknown' }
$osCaption = ([string]$osCaption).Trim()
}
$osVersion = [Environment]::OSVersion.Version
$osBuild = $osVersion.Build
try {
    $cv2 = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion' -ErrorAction SilentlyContinue
    if ($cv2) {
        if ($cv2.DisplayVersion) { $osBuild = "$($cv2.CurrentBuild).$($cv2.UBR) ($($cv2.DisplayVersion))" }
    }
} catch { }
$isAdmin = [DshCuDiag.Native]::IsElevated()
$integrity = [DshCuDiag.Native]::IntegrityLevel()
$identityName = ''
try { $identityName = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name } catch { $identityName = $env:USERNAME }
$uacEnable = $null
$uacConsent = $null
try {
    $uac = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System' -ErrorAction Stop
    $uacEnable = $uac.EnableLUA
    $uacConsent = $uac.ConsentPromptBehaviorAdmin
} catch { }
$psVersion = $PSVersionTable.PSVersion.ToString()
$psEditionName = if ($PSVersionTable.ContainsKey('PSEdition')) { $PSVersionTable.PSEdition } else { 'Desktop' }
$sessionId = (Get-Process -Id $PID).SessionId
$metrics = [DshCuDiag.Native]::Metrics()
$isRemote = ($metrics[6] -ne 0)
$desktopOk = [DshCuDiag.Native]::InputDesktopAccessible()
$lastInput = [DshCuDiag.Native]::LastInputTick()
$startAwareness = [DshCuDiag.Native]::ThreadAwareness()

Write-Report ("  OS            : {0}  (build {1})" -f $osCaption, $osBuild)
Write-Report ("  OS 版本       : {0}  {1}" -f $osVersion, $(if ([Environment]::Is64BitOperatingSystem) { '64-bit' } else { '32-bit' }))
Write-Report ("  PowerShell    : {0}  ({1})" -f $psVersion, $psEditionName)
Write-Report ("  进程          : PID {0}  {1}-bit  CPU {2}" -f $PID, $(if ([Environment]::Is64BitProcess) { 64 } else { 32 }), $env:PROCESSOR_ARCHITECTURE)
Write-Report ("  用户          : {0}" -f $identityName)
Write-Report ("  会话          : Session {0}  {1}" -f $sessionId, $(if ($isRemote) { '远程会话 (RDP)' } else { '本地会话' }))
Write-Report ("  完整性/提权   : {0} / {1}" -f $integrity, $(if ($isAdmin) { '已提权 (Administrator)' } else { '未提权' }))
Write-Report ("  UAC           : EnableLUA={0} ConsentPromptBehaviorAdmin={1}" -f $uacEnable, $uacConsent)
if ($uacEnable -eq 0) {
    Write-Report '  注意          : UAC 已关闭（EnableLUA=0）；本机进程普遍以 High 完整性运行，UIPI 场景较少。'
}
Write-Report ("  输入桌面      : {0}" -f $(if ($desktopOk) { '可访问' } else { '不可访问（锁屏/安全桌面?）' }))
Write-Report ("  GetLastInput  : {0}" -f $(if ($lastInput -ge 0) { "可用 (tick=$lastInput)" } else { '不可用' }))
Write-Report ("  DPI 感知(启动) : {0}" -f $startAwareness)
Write-Report ("  C# 助手       : {0}{1}" -f $script:HelperMode, $(if ($script:HelperMode -eq 'csc') { '（Add-Type 失败，已回落 csc；原因：' + $script:AddTypeError + '）' } else { '' }))
if ($integrity -eq 'Low') {
    Write-Report '  [注意] 当前进程是 Low 完整性（很可能在沙箱里），输入注入会被系统拦截。'
    Write-Report '         请在普通 PowerShell 窗口/双击 diagnose.cmd 再跑一次，才能得到真实输入数据。'
}

$script:Json['environment'] = [ordered]@{
    os = "$osCaption $osVersion"; build = "$osBuild"; psVersion = $psVersion; psEdition = $psEditionName
    pid = $PID; is64 = [Environment]::Is64BitProcess; user = $identityName; sessionId = $sessionId
    remoteSession = $isRemote; integrity = $integrity; elevated = $isAdmin
    uacEnable = $uacEnable; uacConsent = $uacConsent; inputDesktopAccessible = $desktopOk
    dpiAwarenessAtStart = $startAwareness; helperMode = $script:HelperMode; addTypeError = $script:AddTypeError
}

# 先量“声明 DPI 感知之前”的一组数字（必须在创建任何 WinForms 窗口之前）。
$dpiBefore = [ordered]@{
    awareness = $startAwareness
    metrics   = $metrics
    monitors  = @([DshCuDiag.Native]::Monitors())
    captureW  = 0
    captureH  = 0
    captureMs = -1
}
if ($metrics[2] -gt 0 -and $metrics[3] -gt 0) {
    $sw = [Diagnostics.Stopwatch]::StartNew()
    try {
        $bmp0 = [DshCuDiag.Native]::Capture($metrics[4], $metrics[5], $metrics[2], $metrics[3])
        $dpiBefore.captureW = $bmp0.Width
        $dpiBefore.captureH = $bmp0.Height
        $dpiBefore.captureMs = $sw.ElapsedMilliseconds
        $bmp0.Dispose()
    } catch {
        $dpiBefore.captureMs = -1
    }
}

# 声明 Per-Monitor V2（后端启动时必须做的第一件事）。
$setDpiError = [DshCuDiag.Native]::SetPerMonitorV2()
$threadFallback = $false
if ($setDpiError -ne '' -and $startAwareness -ne 'per-monitor-v2') {
    $prevCtx = [DshCuDiag.Native]::PushThreadAwareness([DshCuDiag.Native]::DPI_PER_MONITOR_V2)
    if ($prevCtx -ne [IntPtr]::Zero) {
        $threadFallback = $true
        $setDpiError = $setDpiError + '; 已回落 SetThreadDpiAwarenessContext(PMv2)'
    }
}
$dpiAfterAwareness = [DshCuDiag.Native]::ThreadAwareness()
$metricsAfter = [DshCuDiag.Native]::Metrics()
$monitors = [DshCuDiag.Native]::Monitors()
$dpiAfter = [ordered]@{
    awareness = $dpiAfterAwareness
    metrics   = $metricsAfter
    monitors  = @($monitors)
    captureW  = 0
    captureH  = 0
    captureMs = -1
}
if ($metricsAfter[2] -gt 0 -and $metricsAfter[3] -gt 0) {
    $sw = [Diagnostics.Stopwatch]::StartNew()
    try {
        $bmp1 = [DshCuDiag.Native]::Capture($metricsAfter[4], $metricsAfter[5], $metricsAfter[2], $metricsAfter[3])
        $dpiAfter.captureW = $bmp1.Width
        $dpiAfter.captureH = $bmp1.Height
        $dpiAfter.captureMs = $sw.ElapsedMilliseconds
        $bmp1.Dispose()
    } catch {
        $dpiAfter.captureMs = -1
    }
}

# --------------------------------------------------------------------------
# 2. 显示器
# --------------------------------------------------------------------------
Write-Section '1' '显示器 / 缩放'

if ($monitors.Count -eq 0) {
    Write-Report '  [FAIL] 没有枚举到任何显示器。'
    Add-Result 'displays' '显示器枚举' 'FAIL' 'EnumDisplayMonitors 返回 0'
} else {
    Write-Report ("  {0,-2} {1,-14} {2,-12} {3,-6} {4,-5} {5,-4} {6}" -f '#', '设备', '分辨率', '缩放', 'DPI', '主屏', '工作区')
    $monIndex = 0
    foreach ($m in $monitors) {
        $monIndex++
        $scale = if ($m.DpiX -gt 0) { [math]::Round(100.0 * $m.DpiX / 96) } else { -1 }
        $scaleText = if ($scale -gt 0) { "$scale%" } else { '?' }
        Write-Report ("  {0,-2} {1,-14} {2,-12} {3,-6} {4,-5} {5,-4} {6}x{7} @ ({8},{9})" -f
            ($monitors.IndexOf($m) + 1), $m.Device, ("{0}x{1}" -f $m.W, $m.H), $scaleText, $m.DpiX,
            $(if ($m.Primary) { '是' } else { '否' }), $m.WorkW, $m.WorkH, $m.WorkX, $m.WorkY)
        if ($m.Mode) {
            Write-Report ("       模式 {0} @ {1}Hz" -f $m.Mode, $m.Frequency)
        }
    }
    Write-Report ("  虚拟桌面      : {0}x{1} @ ({2},{3})  (物理像素)" -f $metricsAfter[2], $metricsAfter[3], $metricsAfter[4], $metricsAfter[5])

    $dpiValues = @($monitors | ForEach-Object { $_.DpiX } | Where-Object { $_ -gt 0 } | Sort-Object -Unique)
    $mixed = $dpiValues.Count -gt 1
    if ($mixed) {
        Write-Report ("  [WARN] 混合 DPI：每屏缩放率不同（{0}），坐标必须按屏换算。" -f (($dpiValues | ForEach-Object { "$([math]::Round(100.0 * $_ / 96))%" }) -join ', '))
        Add-Result 'displays' '显示器 / 缩放' 'WARN' ("{0} 台显示器，混合 DPI: {1}" -f $monitors.Count, (($dpiValues | ForEach-Object { $_.ToString() }) -join ','))
    } else {
        $pct = if ($dpiValues.Count -eq 1) { [math]::Round(100.0 * $dpiValues[0] / 96) } else { 0 }
        Write-Report ("  结论          : {0} 台显示器，统一缩放 {1}%" -f $monitors.Count, $pct)
        Add-Result 'displays' '显示器 / 缩放' 'PASS' ("{0} 台，缩放 {1}%" -f $monitors.Count, $pct)
    }
    $script:Json['displays'] = @($monitors | ForEach-Object {
        [ordered]@{
            device = $_.Device; x = $_.X; y = $_.Y; w = $_.W; h = $_.H
            workX = $_.WorkX; workY = $_.WorkY; workW = $_.WorkW; workH = $_.WorkH
            primary = $_.Primary; dpi = $_.DpiX; scale = if ($_.DpiX -gt 0) { [math]::Round($_.DpiX / 96.0, 3) } else { $null }
            mode = $_.Mode; frequency = $_.Frequency
        }
    })
    $script:Json['virtualScreen'] = [ordered]@{ w = $metricsAfter[2]; h = $metricsAfter[3]; x = $metricsAfter[4]; y = $metricsAfter[5] }
}

# --------------------------------------------------------------------------
# 3. DPI 感知前后
# --------------------------------------------------------------------------
Write-Section '2' 'DPI 感知：声明前后的差异'

$beforeText = if ($dpiBefore.captureW -gt 0) { "$($dpiBefore.captureW)x$($dpiBefore.captureH)" } else { 'n/a' }
$afterText = if ($dpiAfter.captureW -gt 0) { "$($dpiAfter.captureW)x$($dpiAfter.captureH)" } else { 'n/a' }
Write-Report ("  [声明前] awareness={0,-16} screen={1}x{2}  CopyFromScreen={3}  ({4}ms)" -f
    $dpiBefore.awareness, $dpiBefore.metrics[0], $dpiBefore.metrics[1], $beforeText, $dpiBefore.captureMs)
Write-Report ("  [声明后] awareness={0,-16} screen={1}x{2}  CopyFromScreen={3}  ({4}ms)" -f
    $dpiAfter.awareness, $dpiAfter.metrics[0], $dpiAfter.metrics[1], $afterText, $dpiAfter.captureMs)
if ($setDpiError -ne '') {
    Write-Report ("  SetProcessDpiAwarenessContext(PMv2): FAIL - {0}" -f $setDpiError)
} else {
    Write-Report '  SetProcessDpiAwarenessContext(PMv2): OK'
}
if ($threadFallback) { Write-Report '  说明: 进程级声明失败，已改为线程级 PMv2（仅本线程生效）。' }

$primaryMon = $monitors | Where-Object { $_.Primary } | Select-Object -First 1
if (-not $primaryMon) { $primaryMon = $monitors | Select-Object -First 1 }
$physicalOk = $false
if ($primaryMon -and $primaryMon.Mode -match '^(\d+)x(\d+)$') {
    $modeW = [int]$Matches[1]; $modeH = [int]$Matches[2]
    $physicalOk = ($primaryMon.W -eq $modeW -and $primaryMon.H -eq $modeH)
    Write-Report ("  物理分辨率    : {0}x{1}（EnumDisplaySettings）  UIA/GDI 报 {2}x{3}" -f $modeW, $modeH, $primaryMon.W, $primaryMon.H)
} else {
    Write-Report '  物理分辨率    : 无法从 EnumDisplaySettings 读取'
}
$scalePct = if ($primaryMon -and $primaryMon.DpiX -gt 0) { [math]::Round(100.0 * $primaryMon.DpiX / 96) } else { 0 }
$dpiChanged = ($dpiBefore.captureW -ne $dpiAfter.captureW -or $dpiBefore.captureH -ne $dpiAfter.captureH)
if ($dpiBefore.awareness -eq $dpiAfter.awareness -and -not $dpiChanged) {
    Write-Report '  说明          : 进程启动时已是目标 DPI 感知，前后无差异（宿主已声明）。'
}
Write-Report ("  结论          : 缩放 {0}%，PMv2 下 CopyFromScreen 返回物理像素 {1}x{2}" -f $scalePct, $dpiAfter.metrics[0], $dpiAfter.metrics[1])
if ($physicalOk -and $dpiAfter.captureW -eq $primaryMon.W) {
    Add-Result 'dpi' 'DPI 感知 / 抓屏尺寸' 'PASS' ("PMv2={0}, 抓屏 {1}x{2}, 缩放 {3}%" -f $dpiAfter.awareness, $dpiAfter.captureW, $dpiAfter.captureH, $scalePct)
} elseif ($threadFallback) {
    Add-Result 'dpi' 'DPI 感知 / 抓屏尺寸' 'WARN' '只能线程级 PMv2；后端应自己声明进程级'
} else {
    Add-Result 'dpi' 'DPI 感知 / 抓屏尺寸' 'FAIL' ("PMv2={0}, 抓屏 {1}x{2}, 物理 {3}" -f $dpiAfter.awareness, $dpiAfter.captureW, $dpiAfter.captureH, $(if ($primaryMon) { "$($primaryMon.Mode)" } else { '?' }))
}
$script:Json['dpi'] = [ordered]@{
    before = $dpiBefore; after = $dpiAfter; setError = $setDpiError; threadFallback = $threadFallback
    physical = $(if ($primaryMon) { $primaryMon.Mode } else { $null }); scale = $scalePct
}

# --------------------------------------------------------------------------
# 4. 抓屏、光标落点、点击、后台动作、文本输入
# --------------------------------------------------------------------------
Write-Section '3' '抓屏 / 光标落点 / 点击 / 后台动作 / 文本输入'

$script:Json['cursor'] = [ordered]@{}
$script:Json['input'] = [ordered]@{}

$cursorRows = New-Object System.Collections.ArrayList
$clickRow = $null
$msaaRow = $null
$textRow = $null

if ($NoInput) {
    Write-Report '  [SKIP] -NoInput：跳过所有输入相关测试。'
    Add-Result 'cursor' '光标落点精度' 'SKIP' '-NoInput'
    Add-Result 'click' '点击注入' 'SKIP' '-NoInput'
    Add-Result 'background' '后台动作(MSAA)' 'SKIP' '-NoInput'
    Add-Result 'text' '中文/emoji 输入' 'SKIP' '-NoInput'
} elseif (-not $desktopOk) {
    Write-Report '  [SKIP] 输入桌面不可访问（锁屏或安全桌面），跳过输入测试。'
    Add-Result 'cursor' '光标落点精度' 'SKIP' '输入桌面不可访问'
    Add-Result 'click' '点击注入' 'SKIP' '输入桌面不可访问'
    Add-Result 'background' '后台动作(MSAA)' 'SKIP' '输入桌面不可访问'
    Add-Result 'text' '中文/emoji 输入' 'SKIP' '输入桌面不可访问'
} else {
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing
    $uiaLoaded = $false
    if (-not $NoUia) {
        try { Add-Type -AssemblyName UIAutomationClient -ErrorAction Stop; $uiaLoaded = $true } catch { $uiaLoaded = $false }
    }

    if (-not $NoCountdown) {
        Write-Report '  [i] 即将显示一个置顶探针窗口（约 5 秒），会移动鼠标并输入文字；只作用于探针窗口自身。'
        for ($i = 3; $i -ge 1; $i--) {
            Write-Report ("      倒计时 {0} ..." -f $i)
            Start-Sleep -Seconds 1
        }
    }

    $oldCursor = [DshCuDiag.Native]::CursorPos()
    $oldForeground = [DshCuDiag.Native]::Foreground()
    $form = $null
    try {
        $PW = 460
        $PH = 180
        $form = New-Object System.Windows.Forms.Form
        $form.FormBorderStyle = 'None'
        $form.StartPosition = 'Manual'
        $form.ClientSize = New-Object System.Drawing.Size 460, 320
        $form.TopMost = $true
        $form.ShowInTaskbar = $false
        $form.BackColor = [System.Drawing.Color]::FromArgb(18, 18, 24)

        $panel = New-Object System.Windows.Forms.Panel
        $panel.Bounds = New-Object System.Drawing.Rectangle 0, 0, $PW, $PH
        $panel.BackColor = [System.Drawing.Color]::FromArgb(18, 18, 24)
        try {
            $dbProp = $panel.GetType().GetProperty('DoubleBuffered', [Reflection.BindingFlags]'Instance,NonPublic')
            if ($dbProp) { $dbProp.SetValue($panel, $true) }
        } catch { }
        $form.Controls.Add($panel)

        $tb = New-Object System.Windows.Forms.TextBox
        $tb.Bounds = New-Object System.Drawing.Rectangle 20, 250, 420, 26
        $form.Controls.Add($tb)

        $btn = New-Object System.Windows.Forms.Button
        $btn.Text = 'MSAA Target'
        $btn.Bounds = New-Object System.Drawing.Rectangle 20, 205, 140, 34
        $form.Controls.Add($btn)

        $lbl = New-Object System.Windows.Forms.Label
        $lbl.Text = 'clicks: 0'
        $lbl.ForeColor = [System.Drawing.Color]::White
        $lbl.Bounds = New-Object System.Drawing.Rectangle 180, 212, 260, 26
        $form.Controls.Add($lbl)

        $script:ProbeX = -1
        $script:ProbeY = -1
        $script:PanelClicks = 0
        $script:ButtonClicks = 0

        $panel.Add_MouseMove({
                param($s, $e)
                $script:ProbeX = $e.X
                $script:ProbeY = $e.Y
                $s.Invalidate()
            })
        $panel.Add_MouseDown({ $script:PanelClicks++ })
        $panel.Add_Paint({
                param($s, $e)
                $g = $e.Graphics
                $g.Clear([System.Drawing.Color]::FromArgb(18, 18, 24))
                $pen = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(255, 0, 255)), 1
                if ($script:ProbeX -ge 0) {
                    $g.DrawLine($pen, $script:ProbeX, 0, $script:ProbeX, $s.Height)
                    $g.DrawLine($pen, 0, $script:ProbeY, $s.Width, $script:ProbeY)
                    $g.DrawEllipse($pen, $script:ProbeX - 3, $script:ProbeY - 3, 6, 6)
                }
                $pen.Dispose()
            })
        $btn.Add_Click({
                $script:ButtonClicks++
                $lbl.Text = "clicks: $script:ButtonClicks"
            })

        $form.Show()
        [System.Windows.Forms.Application]::DoEvents()
        Start-Sleep -Milliseconds 100
        [System.Windows.Forms.Application]::DoEvents()

        $primary = $monitors | Where-Object { $_.Primary } | Select-Object -First 1
        if (-not $primary) { $primary = $monitors[0] }
        $targets = New-Object System.Collections.ArrayList
        foreach ($rx in 0.22, 0.78) {
            foreach ($ry in 0.28, 0.72) {
                [void]$targets.Add(@([int]($primary.X + $primary.W * $rx), [int]($primary.Y + $primary.H * $ry)))
            }
        }
        [void]$targets.Add(@([int]($primary.X + $primary.W * 0.5), [int]($primary.Y + $primary.H * 0.5)))
        foreach ($m in $monitors) {
            if (-not $m.Primary) {
                [void]$targets.Add(@([int]($m.X + $m.W * 0.5), [int]($m.Y + $m.H * 0.5)))
            }
        }

        $index = 0
        foreach ($target in $targets) {
            $index++
            $tx = [int]$target.x
            $ty = [int]$target.y
            $mon = $monitors | Where-Object { $tx -ge $_.X -and $tx -lt ($_.X + $_.W) -and $ty -ge $_.Y -and $ty -lt ($_.Y + $_.H) } | Select-Object -First 1
            if (-not $mon) { $mon = $primary }
            $fx = $tx - [int]($PW / 2)
            $fy = $ty - [int]($PH / 2)
            $fx = [Math]::Max($mon.X, [Math]::Min($fx, $mon.X + $mon.W - $PW))
            $fy = [Math]::Max($mon.Y, [Math]::Min($fy, $mon.Y + $mon.H - $PH))
            $form.Location = New-Object System.Drawing.Point $fx, $fy
            [void][DshCuDiag.Native]::ForceForeground($form.Handle)
            [System.Windows.Forms.Application]::DoEvents()
            Start-Sleep -Milliseconds 60

            $pos = @(-1, -1)
            $cross = @(-1, -1, 0, 0, 0)
            $bmp = $null
            $moveOk = $false
            for ($attempt = 1; $attempt -le 3; $attempt++) {
                $moveOk = [DshCuDiag.Native]::MoveTo($tx, $ty)
                Start-Sleep -Milliseconds 160
                [System.Windows.Forms.Application]::DoEvents()
                $pos = [DshCuDiag.Native]::CursorPos()
                if ([Math]::Abs($pos[0] - $tx) -le 2 -and [Math]::Abs($pos[1] - $ty) -le 2) { break }
                Start-Sleep -Milliseconds 100
            }
            try {
                $bmp = [DshCuDiag.Native]::Capture($fx, $fy, $PW, $PH)
                $cross = [DshCuDiag.Native]::FindCrosshair($bmp, 255, 0, 255, 20)
                if (-not $NoShots) {
                    $bmp.Save((Join-Path $shotsDir ("probe_{0}.png" -f $index)), [System.Drawing.Imaging.ImageFormat]::Png)
                }
            } catch {
                $cross = @(-1, -1, 0, 0, 0)
            } finally {
                if ($bmp) { $bmp.Dispose() }
            }

            $cursorOff = [Math]::Max([Math]::Abs($pos[0] - $tx), [Math]::Abs($pos[1] - $ty))
            $valid = ($cross[0] -ge 0 -and $cross[3] -ge ($PH - 2) -and $cross[4] -ge ($PW - 2))
            $errX = $null
            $errY = $null
            if ($valid) {
                $errX = ($fx + $cross[0]) - $tx
                $errY = ($fy + $cross[1]) - $ty
            }
            $status = 'FAIL'
            $reason = ''
            if (-not $moveOk) {
                $status = 'FAIL'
                $reason = 'SetCursorPos 返回 False（输入注入被拦截）'
            } elseif ($valid -and $cursorOff -le 2 -and [Math]::Abs($errX) -le 1 -and [Math]::Abs($errY) -le 1) {
                $status = 'PASS'
            } elseif ($valid -and [Math]::Abs($errX) -le 3 -and [Math]::Abs($errY) -le 3) {
                $status = 'WARN'
            } elseif ($cursorOff -gt 2) {
                $status = 'WARN'
                $reason = '光标回读与目标不一致（可能有其他程序同时移动鼠标）'
            } elseif (-not $valid) {
                $reason = '截图里找不到十字线（鼠标移动事件未送达探针窗口）'
            }
            [void]$cursorRows.Add([pscustomobject]@{
                    index = $index; targetX = $tx; targetY = $ty; cursorX = $pos[0]; cursorY = $pos[1]
                    measuredX = $(if ($valid) { $fx + $cross[0] } else { $null })
                    measuredY = $(if ($valid) { $fy + $cross[1] } else { $null })
                    errorX = $errX; errorY = $errY; cursorOffset = $cursorOff; valid = $valid; moveOk = $moveOk
                    status = $status; reason = $reason
                })
            $errText = if ($valid) { "({0},{1})" -f $errX, $errY } else { 'n/a' }
            Write-Report ("  #{0} 目标 ({1},{2})  光标回读 ({3},{4})  截图落点 ({5},{6})  误差 {7}  {8}" -f
                $index, $tx, $ty, $pos[0], $pos[1],
                $(if ($valid) { $fx + $cross[0] } else { '-' }), $(if ($valid) { $fy + $cross[1] } else { '-' }),
                $errText, (Get-StatusTag $status))
            if ($reason) { Write-Report ('       原因：' + $reason) }
        }

        # ---- 点击注入（只点探针窗口） ----
        $last = $cursorRows[$cursorRows.Count - 1]
        $clickPid = [DshCuDiag.Native]::WindowPidAtPoint($last.targetX, $last.targetY)
        $beforeClicks = $script:PanelClicks
        $clickSent = $false
        $clickHit = $false
        $clickStatus = 'SKIP'
        $clickReason = ''
        if (-not $last.valid -or [int]$last.cursorOffset -gt 2) {
            $clickReason = '落点无效，未执行点击（避免点到探针窗口以外的位置）'
        } elseif ($clickPid -ne $PID) {
            $clickStatus = 'FAIL'
            $clickReason = '目标点不在本进程窗口上'
        } else {
            $clickSent = [DshCuDiag.Native]::ClickLeft()
            [System.Windows.Forms.Application]::DoEvents()
            Start-Sleep -Milliseconds 150
            $clickHit = ($script:PanelClicks -eq ($beforeClicks + 1))
            $clickStatus = if ($clickSent -and $clickHit) { 'PASS' } else { 'FAIL' }
        }
        Write-Report ("  #点击 位置({0},{1}) 目标PID={2} 发送={3} 命中={4}  {5}" -f
            $last.targetX, $last.targetY, $clickPid, $clickSent, $clickHit, (Get-StatusTag $clickStatus))
        if ($clickReason) { Write-Report ('       原因：' + $clickReason) }
        $clickRow = [ordered]@{ x = $last.targetX; y = $last.targetY; targetPid = $clickPid; sent = $clickSent; hit = $clickHit; status = $clickStatus; reason = $clickReason }

        # ---- MSAA 后台默认动作（不移动指针、不抢焦点） ----
        $btnHwnd = $btn.Handle
        $msaaName = ''
        $msaaRole = $null
        $msaaAction = ''
        $msaaOk = $false
        $msaaCursorSame = $false
        $msaaForegroundSame = $false
        $uiaBtnType = ''
        $uiaBtnPatterns = @()
        try {
            $acc = [DshCuDiag.Native]::GetAccessible($btnHwnd)
            $msaaName = [string]$acc.accName(0)
            $msaaRole = [int]$acc.accRole(0)
            $msaaAction = [string]$acc.accDefaultAction(0)
            $beforeClicks2 = $script:ButtonClicks
            $posBeforeMsaa = [DshCuDiag.Native]::CursorPos()
            $fgBeforeMsaa = [DshCuDiag.Native]::Foreground()
            $acc.accDoDefaultAction(0)
            [System.Windows.Forms.Application]::DoEvents()
            Start-Sleep -Milliseconds 200
            $msaaOk = ($script:ButtonClicks -eq ($beforeClicks2 + 1))
            $posAfterMsaa = [DshCuDiag.Native]::CursorPos()
            $msaaCursorSame = (($posAfterMsaa -join ',') -eq ($posBeforeMsaa -join ','))
            $msaaForegroundSame = ([DshCuDiag.Native]::Foreground() -eq $fgBeforeMsaa)
        } catch {
            Write-Report ('  MSAA 读取失败: ' + $_.Exception.Message)
        }
        if ($uiaLoaded -and $btnHwnd -ne [IntPtr]::Zero) {
            try {
                $uiaBtn = [System.Windows.Automation.AutomationElement]::FromHandle($btnHwnd)
                $uiaBtnType = $uiaBtn.Current.ControlType.ProgrammaticName
                $uiaBtnPatterns = @($uiaBtn.GetSupportedPatterns() | ForEach-Object { $_.ProgrammaticName })
            } catch { }
        }
        $msaaStatus = if ($msaaOk -and $msaaCursorSame -and $msaaForegroundSame) { 'PASS' } elseif ($msaaOk) { 'WARN' } else { 'FAIL' }
        Write-Report ("  #后台动作 MSAA name='{0}' role={1} action='{2}' 触发={3} 指针未动={4} 焦点未变={5}  {6}" -f
            $msaaName, $msaaRole, $msaaAction, $msaaOk, $msaaCursorSame, $msaaForegroundSame, (Get-StatusTag $msaaStatus))
        if ($uiaLoaded) {
            Write-Report ("  #WinForms 的 UIA 暴露: type='{0}' patterns=[{1}]" -f $uiaBtnType, ($uiaBtnPatterns -join ','))
        }
        $msaaRow = [ordered]@{ name = $msaaName; role = $msaaRole; action = $msaaAction; invoked = $msaaOk; cursorUnchanged = $msaaCursorSame; foregroundUnchanged = $msaaForegroundSame; status = $msaaStatus }
        $uiaWinFormsRow = [ordered]@{ controlType = $uiaBtnType; patterns = $uiaBtnPatterns; note = 'WinForms 仅 MSAA，无 UIA pattern' }

        # ---- 中文 + emoji 输入 ----
        $fgBeforeType = [DshCuDiag.Native]::Foreground()
        $posBeforeType = [DshCuDiag.Native]::CursorPos()
        [void][DshCuDiag.Native]::ForceForeground($form.Handle)
        [System.Windows.Forms.Application]::DoEvents()
        $tb.Focus()
        [System.Windows.Forms.Application]::DoEvents()
        $fgNow = [DshCuDiag.Native]::Foreground()
        $textSample = '中文输入 ✓ 😀 diagnose 2026'
        $clipBefore = $null
        try { $clipBefore = (Get-Clipboard -Raw -ErrorAction Stop) } catch { }
        if ($fgNow -ne $form.Handle) {
            Write-Report ("  #文本输入 SKIP：无法把探针窗口切到前台（foreground={0}, form={1}）" -f $fgNow, $form.Handle)
            $textRow = [ordered]@{ status = 'SKIP'; reason = 'foreground not acquired' }
        } else {
            $sent = [DshCuDiag.Native]::TypeUnicode($textSample)
            Start-Sleep -Milliseconds 300
            [System.Windows.Forms.Application]::DoEvents()
            $readback = $tb.Text
            $clipAfter = $null
            try { $clipAfter = (Get-Clipboard -Raw -ErrorAction Stop) } catch { }
            $textOk = ($readback -eq $textSample)
            $eventsOk = ($sent -eq (2 * $textSample.Length))
            $clipSame = ($clipBefore -eq $clipAfter)
            $textStatus = if ($textOk -and $eventsOk) { 'PASS' } elseif ($readback.Length -gt 0) { 'WARN' } else { 'FAIL' }
            Write-Report ("  #文本输入 '{0}'" -f $textSample)
            Write-Report ("       发送事件={0}（期望 {1}）  回读='{2}'  一致={3}  剪贴板未变={4}  {5}" -f
                $sent, (2 * $textSample.Length), $readback, $textOk, $clipSame, (Get-StatusTag $textStatus))
            $textRow = [ordered]@{ text = $textSample; events = $sent; expectedEvents = 2 * $textSample.Length; readback = $readback; match = $textOk; clipboardUnchanged = $clipSame; status = $textStatus }
        }
        [void][DshCuDiag.Native]::MoveTo($posBeforeType[0], $posBeforeType[1])

        $script:Json['cursor'] = [ordered]@{ rows = @($cursorRows); maxAbsError = (@($cursorRows | Where-Object { $_.valid } | ForEach-Object { [Math]::Max([Math]::Abs([int]$_.errorX), [Math]::Abs([int]$_.errorY)) } | Measure-Object -Maximum).Maximum) }
        $script:Json['input'] = [ordered]@{ click = $clickRow; msaa = $msaaRow; winformsUia = $uiaWinFormsRow; text = $textRow }
    } catch {
        Write-Report ('  [FAIL] 输入测试异常: ' + $_.Exception.Message)
        Add-Result 'input_error' '输入测试' 'FAIL' $_.Exception.Message
    } finally {
        try { if ($form) { $form.Close(); $form.Dispose() } } catch { }
        try { [void][DshCuDiag.Native]::MoveTo($oldCursor[0], $oldCursor[1]) } catch { }
        try {
            if ($oldForeground -ne [IntPtr]::Zero -and [DshCuDiag.Native]::IsWindowAlive($oldForeground)) {
                [void][DshCuDiag.Native]::ForceForeground($oldForeground)
            }
        } catch { }
    }

    $validRows = @($cursorRows | Where-Object { $_.valid })
    $badRows = @($cursorRows | Where-Object { $_.status -eq 'FAIL' })
    $warnRows = @($cursorRows | Where-Object { $_.status -eq 'WARN' })
    $maxErr = 0
    if ($validRows.Count -gt 0) {
        $maxErr = ($validRows | ForEach-Object { [Math]::Max([Math]::Abs([int]$_.errorX), [Math]::Abs([int]$_.errorY)) } | Measure-Object -Maximum).Maximum
    }
    if ($badRows.Count -gt 0) {
        Add-Result 'cursor' '光标落点精度' 'FAIL' ("{0}/{1} 点失败；最大误差 {2}px" -f $badRows.Count, $cursorRows.Count, $maxErr)
    } elseif ($validRows.Count -eq 0) {
        Add-Result 'cursor' '光标落点精度' 'FAIL' '没有任何有效落点（截图里找不到十字线）'
    } elseif ($warnRows.Count -gt 0) {
        Add-Result 'cursor' '光标落点精度' 'WARN' ("{0} 点 WARN；最大误差 {1}px" -f $warnRows.Count, $maxErr)
    } else {
        Add-Result 'cursor' '光标落点精度' 'PASS' ("{0} 点全部 <=1px（最大 {1}px）" -f $validRows.Count, $maxErr)
    }
    Add-Result 'click' '点击注入' $clickRow.status ("目标PID={0} 发送={1} 命中={2}" -f $clickRow.targetPid, $clickRow.sent, $clickRow.hit)
    Add-Result 'background' '后台动作(MSAA)' $msaaRow.status ("name='{0}' 触发={1} 指针未动={2}" -f $msaaRow.name, $msaaRow.invoked, $msaaRow.cursorUnchanged)
    if ($textRow) { Add-Result 'text' '中文/emoji 输入' $textRow.status ("回读一致={0}" -f $textRow.match) }
}

# --------------------------------------------------------------------------
# 5. UIA
# --------------------------------------------------------------------------
Write-Section '4' 'UI Automation（元素树 / 模式）'
$script:Json['uia'] = [ordered]@{}

if ($NoUia) {
    Write-Report '  [SKIP] -NoUia：跳过 UIA 测试。'
    Add-Result 'uia' 'UIA 树' 'SKIP' '-NoUia'
} else {
    $uiaOk = $false
    $uiaError = ''
    $uiaLoadMs = -1
    try {
        $swLoad = [Diagnostics.Stopwatch]::StartNew()
        Add-Type -AssemblyName UIAutomationClient -ErrorAction Stop
        $uiaLoadMs = $swLoad.ElapsedMilliseconds
        $uiaOk = $true
    } catch {
        $uiaError = $_.Exception.Message
    }

    if (-not $uiaOk) {
        Write-Report ("  [FAIL] 无法加载 UIAutomationClient: {0}" -f $uiaError)
        Write-Report '         若在 PowerShell 7 下运行，请改用 Windows PowerShell 5.1（powershell.exe）。'
        Add-Result 'uia' 'UIA 树' 'FAIL' 'UIAutomationClient 不可用'
        $script:Json['uia']['error'] = $uiaError
    } else {
        Write-Report ("  UIAutomationClient 加载: {0}ms" -f $uiaLoadMs)

        $measureUia = {
            param([IntPtr]$Hwnd, [string]$Label)
            $result = [ordered]@{
                label = $Label; hwnd = $Hwnd; title = ''; pid = 0; count = 0; findMs = -1; iterateMs = -1
                totalMs = -1; rectMatch = $false; uiaRect = ''; winRect = ''; types = @{}; named = 0; offscreen = 0
                invokeTested = 0; invokeAvailable = 0; truncated = $false; error = ''
            }
            try {
                $result.title = [DshCuDiag.Native]::WindowTitle($Hwnd)
                $result.pid = [DshCuDiag.Native]::WindowPid($Hwnd)
                $wx = 0; $wy = 0; $ww = 0; $wh = 0
                [void][DshCuDiag.Native]::WindowRect($Hwnd, [ref]$wx, [ref]$wy, [ref]$ww, [ref]$wh)
                $result.winRect = "$wx,$wy,${ww}x${wh}"
                $root = [System.Windows.Automation.AutomationElement]::FromHandle($Hwnd)
                $ur = $root.Current.BoundingRectangle
                if ($ur.IsEmpty) { throw 'UIA BoundingRectangle 为空（窗口最小化或不可见）' }
                $result.uiaRect = "$([int]$ur.X),$([int]$ur.Y),$([int]$ur.Width)x$([int]$ur.Height)"
                $result.rectMatch = ([Math]::Abs([int]$ur.X - $wx) -le 1 -and [Math]::Abs([int]$ur.Y - $wy) -le 1 -and [Math]::Abs([int]$ur.Width - $ww) -le 1 -and [Math]::Abs([int]$ur.Height - $wh) -le 1)

                $swFind = [Diagnostics.Stopwatch]::StartNew()
                $all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
                $swFind.Stop()
                $result.findMs = $swFind.ElapsedMilliseconds
                $result.count = $all.Count

                $invokeTypes = @('ControlType.Button', 'ControlType.MenuItem', 'ControlType.CheckBox', 'ControlType.RadioButton', 'ControlType.TabItem')
                $swIter = [Diagnostics.Stopwatch]::StartNew()
                $types = @{}
                for ($i = 0; $i -lt $all.Count; $i++) {
                    if ($swIter.ElapsedMilliseconds -gt $UiaTimeoutMs) { $result.truncated = $true; break }
                    $e = $all.Item($i)
                    $ct = $e.Current.ControlType
                    if ($ct) {
                        $key = $ct.ProgrammaticName
                        if ($types.ContainsKey($key)) { $types[$key]++ } else { $types[$key] = 1 }
                        if ($e.Current.IsOffscreen) { $result.offscreen++ }
                        if ($e.Current.Name) { $result.named++ }
                        if ($key -in $invokeTypes -and $result.invokeTested -lt 25) {
                            $result.invokeTested++
                            $p = $null
                            if ($e.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$p)) { $result.invokeAvailable++ }
                        }
                    }
                }
                $swIter.Stop()
                $result.iterateMs = $swIter.ElapsedMilliseconds
                $result.totalMs = $result.findMs + $result.iterateMs
                $result.types = $types
            } catch {
                $result.error = $_.Exception.Message
            }
            return $result
        }

        $fgHwnd = [DshCuDiag.Native]::Foreground()
        if ($fgHwnd -ne [IntPtr]::Zero) {
            $fgRes = & $measureUia $fgHwnd '前台窗口'
            Write-Report ("  前台窗口      : pid={0} title='{1}'" -f $fgRes.pid, $fgRes.title)
            if ($fgRes.error) {
                Write-Report ("  [FAIL] {0}" -f $fgRes.error)
            } else {
                Write-Report ("  UIA 矩形      : {0}  GetWindowRect {1}  物理像素一致={2}" -f $fgRes.uiaRect, $fgRes.winRect, $fgRes.rectMatch)
                $typeText = (($fgRes.types.GetEnumerator() | Sort-Object Value -Descending | Select-Object -First 8 | ForEach-Object { "$($_.Key.Replace('ControlType.',''))=$($_.Value)" }) -join ', ')
                Write-Report ("  节点          : {0}  FindAll={1}ms  属性读取={2}ms  合计={3}ms  截断={4}" -f $fgRes.count, $fgRes.findMs, $fgRes.iterateMs, $fgRes.totalMs, $fgRes.truncated)
                Write-Report ("  类型          : {0}" -f $typeText)
                Write-Report ("  InvokePattern : 抽样 {0} 个，可用 {1} 个" -f $fgRes.invokeTested, $fgRes.invokeAvailable)
                $fgStatus = 'PASS'
                if ($fgRes.totalMs -gt 1500) { $fgStatus = 'WARN' }
                if ($fgRes.totalMs -gt 4000) { $fgStatus = 'FAIL' }
                if ($fgRes.count -eq 0) { $fgStatus = 'WARN' }
                $fgDetail = "{0} 节点 / {1}ms；Invoke {2}/{3}" -f $fgRes.count, $fgRes.totalMs, $fgRes.invokeAvailable, $fgRes.invokeTested
                if ($integrity -eq 'Low') {
                    $fgStatus = 'WARN'
                    $fgDetail = $fgDetail + '（Low 完整性：跨进程 UIA 被拦截，节点数不可信）'
                }
                Add-Result 'uia_foreground' 'UIA 前台窗口' $fgStatus $fgDetail
                Add-Result 'uia_rect' 'UIA 坐标为物理像素' $(if ($fgRes.rectMatch) { 'PASS' } else { 'FAIL' }) ("UIA {0} vs WinRect {1}" -f $fgRes.uiaRect, $fgRes.winRect)
                $script:Json['uia']['foreground'] = $fgRes
            }
        }

        $taskbar = [DshCuDiag.Native]::TopLevelWindows($false) | Where-Object { $_.ClassName -eq 'Shell_TrayWnd' } | Select-Object -First 1
        if ($taskbar) {
            $tbRes = & $measureUia $taskbar.Handle '任务栏'
            if (-not $tbRes.error) {
                $typeText2 = (($tbRes.types.GetEnumerator() | Sort-Object Value -Descending | Select-Object -First 6 | ForEach-Object { "$($_.Key.Replace('ControlType.',''))=$($_.Value)" }) -join ', ')
                Write-Report ("  任务栏(参照)  : {0} 节点 / {1}ms  Invoke {2}/{3}  类型: {4}" -f $tbRes.count, $tbRes.totalMs, $tbRes.invokeAvailable, $tbRes.invokeTested, $typeText2)
                $tbStatus = if ($integrity -eq 'Low') { 'WARN' } else { 'PASS' }
                Add-Result 'uia_taskbar' 'UIA 任务栏枚举' $tbStatus ("{0} 节点 / {1}ms" -f $tbRes.count, $tbRes.totalMs)
                $script:Json['uia']['taskbar'] = $tbRes
            }
        }

        if ($uiaLoadedFromProbe) { }
        $wf = $script:Json['input']['winformsUia']
        if ($wf -and $wf.controlType) {
            Add-Result 'uia_winforms' 'WinForms 的 UIA 暴露' $(if ($wf.patterns.Count -gt 0) { 'PASS' } else { 'WARN' }) ("type={0} patterns={1}；需 MSAA 兜底" -f $wf.controlType, ($wf.patterns -join ','))
        }
    }
}

# --------------------------------------------------------------------------
# 6. 提权 / UIPI
# --------------------------------------------------------------------------
Write-Section '5' '提权 / UIPI / 会话'

$elevated = [DshCuDiag.Native]::IsElevated()
$myIntegrity = [DshCuDiag.Native]::IntegrityLevel()
$rank = @{ 'Low' = 1; 'Medium' = 2; 'High' = 3; 'System' = 4; 'Protected' = 5; 'unknown' = 0 }
$myRank = $rank[$myIntegrity]
if (-not $myRank) { $myRank = 0 }
$wins = [DshCuDiag.Native]::TopLevelWindows($true)
$byIntegrity = @($wins | Group-Object Integrity | ForEach-Object { "$($_.Name)=$($_.Count)" }) -join ', '
Write-Report ("  当前进程      : 提权={0}  完整性={1}" -f $elevated, $myIntegrity)
Write-Report ("  可见窗口完整性: {0}" -f $byIntegrity)
$higher = @($wins | Where-Object { $rank[$_.Integrity] -gt $myRank })
$uipiRows = New-Object System.Collections.ArrayList
if ($higher.Count -eq 0) {
    Write-Report '  UIPI 探针     : 未发现比当前进程完整性更高的可见窗口，跳过（正常）。'
    Add-Result 'uipi' 'UIPI 拦截' 'INFO' '无更高完整性窗口可测'
} else {
    Write-Report ("  UIPI 探针     : 发现 {0} 个更高完整性窗口，尝试 PostMessage(WM_USER+1)" -f $higher.Count)
    foreach ($w in ($higher | Select-Object -First 5)) {
        $err = [DshCuDiag.Native]::PostNull($w.Handle)
        $blocked = ($err -eq 5)
        Write-Report ("      pid={0} il={1} '{2}' -> {3}" -f $w.Pid, $w.Integrity, $w.Title, $(if ($blocked) { 'BLOCKED (win32=5)' } elseif ($err -eq 0) { 'allowed' } else { "error=$err" }))
        [void]$uipiRows.Add([ordered]@{ pid = $w.Pid; integrity = $w.Integrity; title = $w.Title; error = $err; blocked = $blocked })
    }
    if (@($uipiRows | Where-Object { $_.blocked }).Count -gt 0) {
        Add-Result 'uipi' 'UIPI 拦截' 'PASS' '高完整性窗口的消息被 UIPI 拦截（后端必须回 blocked=elevation）'
    } else {
        Add-Result 'uipi' 'UIPI 拦截' 'INFO' '当前进程权限足以向这些窗口发消息（未观察到拦截）'
    }
}
Write-Report '  说明          : UIPI 探针只测 WM_USER+1 消息通道；未向第三方窗口做真实点击/键盘注入（安全考虑）。'
$script:Json['elevation'] = [ordered]@{
    elevated = $elevated; integrity = $myIntegrity; windows = $wins.Count; byIntegrity = $byIntegrity
    uipi = @($uipiRows); remoteSession = $isRemote; sessionId = $sessionId
}

# --------------------------------------------------------------------------
# 7. 汇总与建议
# --------------------------------------------------------------------------
Write-Section '6' '汇总与建议'

$passCount = Get-CountOfStatus 'PASS'
$warnCount = Get-CountOfStatus 'WARN'
$failCount = Get-CountOfStatus 'FAIL'
$skipCount = Get-CountOfStatus 'SKIP'
$infoCount = Get-CountOfStatus 'INFO'

foreach ($r in $script:Results) {
    Write-Report ("  {0} {1,-26} {2}" -f (Get-StatusTag $r.status), $r.title, $r.detail)
}
Write-Report ''
Write-Report ("  合计: PASS={0}  WARN={1}  FAIL={2}  SKIP={3}  INFO={4}" -f $passCount, $warnCount, $failCount, $skipCount, $infoCount)

$recommendations = New-Object System.Collections.ArrayList
[void]$recommendations.Add('后端进程启动的第一步必须是 SetProcessDpiAwarenessContext(PER_MONITOR_AWARE_V2)，之后全部使用物理像素。')
if ($integrity -eq 'Low') {
    [void]$recommendations.Add('本报告在 Low 完整性（沙箱）下生成：输入注入与跨进程 UIA 会被拦截，请在普通 PowerShell 窗口/双击 diagnose.cmd 重跑后以那份报告为准。')
}
if ($setDpiError -ne '' -and -not $threadFallback) {
    [void]$recommendations.Add('本机 PMv2 声明失败，需检查进程清单/宿主；若无法声明，坐标必须按缩放率换算。')
}
if ($integrity -ne 'Low' -and $script:Json['uia']['foreground'] -and $script:Json['uia']['foreground'].totalMs -lt 800) {
    [void]$recommendations.Add(("UIA 枚举 {0} 节点耗时 {1}ms，常驻 pwsh + 内联 C# 足够（D12 倾向方案 A）。" -f $script:Json['uia']['foreground'].count, $script:Json['uia']['foreground'].totalMs))
} elseif ($integrity -ne 'Low' -and $script:Json['uia']['foreground']) {
    [void]$recommendations.Add(("UIA 枚举耗时 {0}ms 偏慢；若复杂窗口经常超过 1.5s，考虑独立 .NET 助手（D12 方案 B）。" -f $script:Json['uia']['foreground'].totalMs))
}
[void]$recommendations.Add('WinForms 只暴露 MSAA（UIA 节点为 Pane、无 InvokePattern）：Windows 后端必须保留 IAccessible/accDoDefaultAction 兜底，不能只做 UIA。')
if ($script:Json['input']['msaa'] -and $script:Json['input']['msaa'].status -eq 'PASS') {
    [void]$recommendations.Add('MSAA accDoDefaultAction 已验证可在不移动指针、不抢焦点的情况下触发按钮（后台动作可行）。')
}
if ($script:Json['input']['text'] -and $script:Json['input']['text'].status -eq 'PASS') {
    [void]$recommendations.Add('SendInput + KEYEVENTF_UNICODE 可正确输入中文与 emoji（含代理对），无需剪贴板。')
}
if (-not $elevated) {
    [void]$recommendations.Add('当前未提权：向提权窗口注入会被 UIPI 拦截，后端必须返回 blocked="elevation"，不要静默失败。')
} else {
    [void]$recommendations.Add('当前进程已提权（High）：能操作提权窗口，但风险也更大；插件必须保留审批与暂停/接管，并明确提示用户。')
}
if ($uacEnable -eq 0) {
    [void]$recommendations.Add('本机 UAC 已关闭：进程普遍以 High 完整性运行，UIPI 很少触发；不要据此认为其他机器也不会触发。')
}
if ($isRemote) {
    [void]$recommendations.Add('当前是远程会话：抓屏/注入延迟可能偏高，实时画面需按实测调低帧率。')
}
if ($mixed) {
    [void]$recommendations.Add('混合 DPI：按显示器分别抓屏，坐标按各屏 scale 折算，副屏先标记"未校准"。')
}
foreach ($rec in $recommendations) { Write-Report ("  - " + $rec) }

$verdict = if ($failCount -gt 0) { '有 FAIL 项，见上。' } elseif ($warnCount -gt 0) { '基本可用，存在 WARN 项。' } else { '全部通过。' }
Write-Report ''
Write-Report ("  结论: {0}" -f $verdict)
Write-Report ("  报告: {0}" -f $reportPath)
Write-Report ("  JSON: {0}" -f $jsonPath)
if (Test-Path -LiteralPath $shotsDir) { Write-Report ("  截图: {0}" -f $shotsDir) }
Write-Report ('#' * 78)

$script:Json['results'] = @($script:Results)
$script:Json['summary'] = [ordered]@{ pass = $passCount; warn = $warnCount; fail = $failCount; skip = $skipCount; info = $infoCount }
$script:Json['recommendations'] = @($recommendations)
$script:Json['verdict'] = $verdict

# 写文件
try {
    [IO.File]::WriteAllText($reportPath, (($script:Lines -join "`r`n") + "`r`n"), $script:Utf8Bom)
    $jsonText = $script:Json | ConvertTo-Json -Depth 10
    [IO.File]::WriteAllText($jsonPath, $jsonText, $script:Utf8NoBom)
} catch {
    Write-Report ('[FAIL] 写报告失败: ' + $_.Exception.Message)
    exit 2
}

if ($failCount -gt 0) { exit 1 } else { exit 0 }
