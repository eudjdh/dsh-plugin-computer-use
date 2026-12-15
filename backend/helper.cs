using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace DshCu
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
    public struct MOUSEINPUT { public int dx, dy, mouseData, dwFlags, time; public IntPtr dwExtraInfo; }

    [StructLayout(LayoutKind.Sequential)]
    public struct KEYBDINPUT { public short wVk, wScan; public int dwFlags, time; public IntPtr dwExtraInfo; }

    [StructLayout(LayoutKind.Sequential)]
    public struct HARDWAREINPUT { public int uMsg; public short wParamL, wParamH; }

    [StructLayout(LayoutKind.Explicit)]
    public struct INPUTUNION
    {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
        [FieldOffset(0)] public HARDWAREINPUT hi;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct INPUT { public int type; public INPUTUNION U; }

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
        public long Handle;
        public string Title;
        public string ClassName;
        public string ProcessName;
        public int Pid;
        public long Owner;
        public string Integrity;
        public int X, Y, W, H;
        public bool Minimized;
        public bool Visible;
        public bool Foreground;
    }

    // WinEvent notifications complement the synchronous window enumeration.
    // The foreground hook also lets a focus restore detect an intervening switch.
    public static class WindowEvents
    {
        private const uint ForegroundEvent = 0x0003, DialogStart = 0x0010, DialogEnd = 0x0011;
        private const uint Create = 0x8000, Destroy = 0x8001;
        private static readonly object gate = new object();
        private static readonly Queue<Change> changes = new Queue<Change>();
        private static readonly WinEventProc callback = OnEvent;
        private static long sequence;
        private static long foregroundVersion;
        private static bool started;

        private struct Change
        {
            public long Window, Version;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct MSG
        {
            public IntPtr Hwnd;
            public uint Message;
            public UIntPtr WParam;
            public IntPtr LParam;
            public uint Time;
            public POINT Position;
            public uint Private;
        }

        private delegate void WinEventProc(IntPtr hook, uint evt, IntPtr hwnd, int objectId, int childId, uint threadId, uint time);
        [DllImport("user32.dll")] private static extern IntPtr SetWinEventHook(uint min, uint max, IntPtr module, WinEventProc proc, uint pid, uint thread, uint flags);
        [DllImport("user32.dll")] private static extern bool UnhookWinEvent(IntPtr hook);
        [DllImport("user32.dll", EntryPoint = "GetMessageW")]
        private static extern int GetMessage(out MSG message, IntPtr hwnd, uint min, uint max);
        [DllImport("user32.dll", EntryPoint = "DispatchMessageW")]
        private static extern IntPtr DispatchMessage(ref MSG message);
        [DllImport("user32.dll")] private static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);

        public static void Start()
        {
            lock (gate)
            {
                if (started) return;
                started = true;
                var worker = new Thread(Run) { IsBackground = true, Name = "dsh-cu-window-events" };
                worker.Start();
            }
        }

        private static void Run()
        {
            var handles = new[] {
                SetWinEventHook(ForegroundEvent, ForegroundEvent, IntPtr.Zero, callback, 0, 0, 0),
                SetWinEventHook(DialogStart, DialogEnd, IntPtr.Zero, callback, 0, 0, 0),
                SetWinEventHook(Create, Destroy, IntPtr.Zero, callback, 0, 0, 0),
            };
            try
            {
                MSG message;
                while (GetMessage(out message, IntPtr.Zero, 0, 0) > 0) DispatchMessage(ref message);
            }
            finally
            {
                foreach (IntPtr handle in handles)
                    if (handle != IntPtr.Zero) UnhookWinEvent(handle);
            }
        }

        private static void OnEvent(IntPtr hook, uint evt, IntPtr hwnd, int objectId, int childId, uint threadId, uint time)
        {
            if (hwnd == IntPtr.Zero || objectId != 0 || childId != 0) return;
            lock (gate)
            {
                if (evt == ForegroundEvent)
                {
                    foregroundVersion++;
                    return;
                }
                Record((long)hwnd);
                if (evt == DialogStart || evt == DialogEnd)
                {
                    IntPtr owner = GetAncestor(hwnd, 3);
                    if (owner != IntPtr.Zero && owner != hwnd) Record((long)owner);
                }
            }
        }

        private static void Record(long window)
        {
            changes.Enqueue(new Change { Window = window, Version = ++sequence });
            if (changes.Count > 2048) changes.Dequeue();
        }

        public static long VersionFor(long hwnd)
        {
            lock (gate)
            {
                long version = 0;
                foreach (Change change in changes)
                    if (change.Window == hwnd) version = change.Version;
                return version;
            }
        }

        public static long ForegroundVersion()
        {
            lock (gate) return foregroundVersion;
        }
    }

    public static class Native
    {
        [DllImport("user32.dll", SetLastError = true)] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
        [DllImport("user32.dll")] static extern IntPtr GetThreadDpiAwarenessContext();
        [DllImport("user32.dll")] static extern bool AreDpiAwarenessContextsEqual(IntPtr a, IntPtr b);
        [DllImport("user32.dll")] static extern int GetAwarenessFromDpiAwarenessContext(IntPtr value);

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
        [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hWnd);
        [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr hWnd, uint command);
        [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
        [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT pt);
        [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
        [DllImport("user32.dll", SetLastError = true)] static extern bool SetCursorPos(int x, int y);
        [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT pt);
        [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint count, INPUT[] inputs, int size);
        [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hWnd, int cmd);
        [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LASTINPUTINFO info);
        [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc cb, IntPtr data);
        delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr data);
        [DllImport("user32.dll")] static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr clip, MonitorEnumProc cb, IntPtr data);
        delegate bool MonitorEnumProc(IntPtr hMonitor, IntPtr hdc, ref RECT rect, IntPtr data);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool GetMonitorInfo(IntPtr hMonitor, ref MONITORINFOEX info);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool EnumDisplaySettings(string device, int mode, ref DEVMODE devmode);

        [DllImport("shcore.dll")] static extern int GetDpiForMonitor(IntPtr hmonitor, int dpiType, out uint dpiX, out uint dpiY);
        [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr hwnd, int attr, out RECT rect, int size);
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
        const int DWMWA_EXTENDED_FRAME_BOUNDS = 9;

        public static readonly IntPtr DPI_UNAWARE = new IntPtr(-1);
        public static readonly IntPtr DPI_SYSTEM = new IntPtr(-2);
        public static readonly IntPtr DPI_PER_MONITOR = new IntPtr(-3);
        public static readonly IntPtr DPI_PER_MONITOR_V2 = new IntPtr(-4);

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
                return "not available";
            }
        }

        public static string Awareness()
        {
            IntPtr context = GetThreadDpiAwarenessContext();
            if (AreDpiAwarenessContextsEqual(context, DPI_PER_MONITOR_V2)) return "per-monitor-v2";
            if (AreDpiAwarenessContextsEqual(context, DPI_PER_MONITOR)) return "per-monitor";
            if (AreDpiAwarenessContextsEqual(context, DPI_SYSTEM)) return "system";
            if (AreDpiAwarenessContextsEqual(context, DPI_UNAWARE)) return "unaware";
            return "code" + GetAwarenessFromDpiAwarenessContext(context);
        }

        public static int[] Metrics()
        {
            return new int[] {
                GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN),
                GetSystemMetrics(SM_CXVIRTUALSCREEN), GetSystemMetrics(SM_CYVIRTUALSCREEN),
                GetSystemMetrics(SM_XVIRTUALSCREEN), GetSystemMetrics(SM_YVIRTUALSCREEN),
                GetSystemMetrics(SM_REMOTESESSION)
            };
        }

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

        static bool Frame(IntPtr hwnd, out RECT rect)
        {
            int hr = DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, out rect, Marshal.SizeOf(typeof(RECT)));
            if (hr == 0 && rect.Right > rect.Left && rect.Bottom > rect.Top) return true;
            return GetWindowRect(hwnd, out rect);
        }

        public static long Foreground() { return (long)GetForegroundWindow(); }

        public static bool IsWindowAlive(long hwnd)
        {
            return hwnd != 0 && IsWindow(new IntPtr(hwnd));
        }

        public static WindowRecord WindowInfo(long hwnd)
        {
            IntPtr h = new IntPtr(hwnd);
            if (!IsWindow(h)) return null;
            WindowRecord w = new WindowRecord();
            w.Handle = hwnd;
            StringBuilder title = new StringBuilder(1024);
            GetWindowText(h, title, title.Capacity);
            w.Title = title.ToString();
            StringBuilder cls = new StringBuilder(256);
            GetClassName(h, cls, cls.Capacity);
            w.ClassName = cls.ToString();
            int pid;
            GetWindowThreadProcessId(h, out pid);
            w.Pid = pid;
            w.Owner = (long)GetWindow(h, 4);
            try { w.ProcessName = System.Diagnostics.Process.GetProcessById(pid).ProcessName; } catch { w.ProcessName = ""; }
            w.Integrity = IntegrityOfProcess(pid);
            RECT r;
            if (Frame(h, out r)) { w.X = r.Left; w.Y = r.Top; w.W = r.Right - r.Left; w.H = r.Bottom - r.Top; }
            w.Minimized = IsIconic(h);
            w.Visible = IsWindowVisible(h);
            w.Foreground = GetForegroundWindow() == h;
            return w;
        }

        public static WindowRecord[] TopLevelWindows(bool onlyTitled)
        {
            List<WindowRecord> list = new List<WindowRecord>();
            EnumWindowsProc cb = delegate (IntPtr hWnd, IntPtr data)
            {
                if (!IsWindowVisible(hWnd)) return true;
                string title = WindowTitle(hWnd);
                if (onlyTitled && title.Length == 0) return true;
                WindowRecord w = WindowInfo((long)hWnd);
                if (w != null) list.Add(w);
                return true;
            };
            EnumWindows(cb, IntPtr.Zero);
            return list.ToArray();
        }

        public static string WindowTitle(IntPtr hwnd)
        {
            if (hwnd == IntPtr.Zero) return "";
            StringBuilder sb = new StringBuilder(1024);
            GetWindowText(hwnd, sb, sb.Capacity);
            return sb.ToString();
        }

        public static long Activate(long hwnd)
        {
            IntPtr h = new IntPtr(hwnd);
            if (!IsWindow(h)) return 0;
            if (IsIconic(h)) ShowWindow(h, 9);
            IntPtr fg = GetForegroundWindow();
            int fgPid;
            int fgThread = GetWindowThreadProcessId(fg, out fgPid);
            int cur = GetCurrentThreadId();
            bool attached = false;
            if (fgThread != 0 && fgThread != cur) attached = AttachThreadInput(cur, fgThread, true);
            try
            {
                ShowWindow(h, 5);
                BringWindowToTop(h);
                SetForegroundWindow(h);
            }
            finally
            {
                if (attached) AttachThreadInput(cur, fgThread, false);
            }
            return (long)GetForegroundWindow();
        }

        public static int[] CursorPos()
        {
            POINT p;
            if (!GetCursorPos(out p)) return new int[] { -1, -1 };
            return new int[] { p.X, p.Y };
        }

        public static bool MoveTo(int x, int y) { return SetCursorPos(x, y); }

        public static bool WindowOwnsPoint(long hwnd, int x, int y)
        {
            const uint root = 2;
            POINT point = new POINT { X = x, Y = y };
            IntPtr hit = WindowFromPoint(point);
            return hit != IntPtr.Zero && GetAncestor(hit, root) == new IntPtr(hwnd);
        }

        public static int Click(int button, int count)
        {
            int down, up;
            if (button == 1) { down = 0x0008; up = 0x0010; }
            else if (button == 2) { down = 0x0020; up = 0x0040; }
            else { down = 0x0002; up = 0x0004; }
            for (int i = 0; i < count; i++)
            {
                INPUT[] inputs = new INPUT[2];
                inputs[0].type = 0;
                inputs[0].U.mi.dwFlags = down;
                inputs[1].type = 0;
                inputs[1].U.mi.dwFlags = up;
                uint sent = SendInput(2, inputs, Marshal.SizeOf(typeof(INPUT)));
                if (sent != 2)
                {
                    int error = InputError();
                    if (sent == 1) Button(button, false);
                    return error;
                }
                if (i + 1 < count) System.Threading.Thread.Sleep(50);
            }
            return 0;
        }

        public static int Button(int button, bool down)
        {
            int flag;
            if (button == 1) flag = down ? 0x0008 : 0x0010;
            else if (button == 2) flag = down ? 0x0020 : 0x0040;
            else flag = down ? 0x0002 : 0x0004;
            INPUT[] inputs = new INPUT[1];
            inputs[0].type = 0;
            inputs[0].U.mi.dwFlags = flag;
            uint sent = SendInput(1, inputs, Marshal.SizeOf(typeof(INPUT)));
            return sent == 1 ? 0 : InputError();
        }

        public static int Wheel(int delta, bool horizontal)
        {
            INPUT[] inputs = new INPUT[1];
            inputs[0].type = 0;
            inputs[0].U.mi.mouseData = delta;
            inputs[0].U.mi.dwFlags = horizontal ? 0x01000 : 0x0800;
            uint sent = SendInput(1, inputs, Marshal.SizeOf(typeof(INPUT)));
            return sent == 1 ? 0 : InputError();
        }

        public static int KeyVk(int vk, bool down)
        {
            INPUT[] inputs = new INPUT[1];
            inputs[0].type = 1;
            inputs[0].U.ki.wVk = (short)vk;
            inputs[0].U.ki.dwFlags = down ? 0 : 0x0002;
            uint sent = SendInput(1, inputs, Marshal.SizeOf(typeof(INPUT)));
            return sent == 1 ? 0 : InputError();
        }

        private static int InputError()
        {
            int error = Marshal.GetLastWin32Error();
            return error == 0 ? -1 : error;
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
                inputs[i * 2].U.ki.dwFlags = 0x0004;
                inputs[i * 2 + 1].type = 1;
                inputs[i * 2 + 1].U.ki.wVk = 0;
                inputs[i * 2 + 1].U.ki.wScan = (short)text[i];
                inputs[i * 2 + 1].U.ki.dwFlags = 0x0004 | 0x0002;
            }
            uint sent = SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
            return (int)sent;
        }

        public static Bitmap Capture(int x, int y, int w, int h)
        {
            Bitmap bmp = new Bitmap(w, h, PixelFormat.Format32bppArgb);
            using (Graphics g = Graphics.FromImage(bmp))
            {
                g.CopyFromScreen(x, y, 0, 0, new Size(w, h), CopyPixelOperation.SourceCopy);
            }
            return bmp;
        }

        public static void SavePng(Bitmap bmp, string path)
        {
            bmp.Save(path, ImageFormat.Png);
        }

        public static object GetAccessible(long hwnd)
        {
            Guid iid = new Guid("618736E0-3C3D-11CF-810C-00AA00389B71");
            object acc;
            int hr = AccessibleObjectFromWindow(new IntPtr(hwnd), 0xFFFFFFFC, ref iid, out acc);
            if (hr != 0) throw new COMException("AccessibleObjectFromWindow hr=0x" + hr.ToString("X8"), hr);
            return acc;
        }

        public static int LastInputTick()
        {
            LASTINPUTINFO li = new LASTINPUTINFO();
            li.cbSize = Marshal.SizeOf(typeof(LASTINPUTINFO));
            if (!GetLastInputInfo(ref li)) return -1;
            return li.dwTime;
        }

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
            IntPtr proc = OpenProcess(0x1000, false, pid);
            if (proc == IntPtr.Zero) return -1;
            IntPtr token = IntPtr.Zero;
            try
            {
                if (!OpenProcessToken(proc, 0x0008, out token)) return -1;
                int len;
                GetTokenInformation(token, 25, IntPtr.Zero, 0, out len);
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
    }

    /// <summary>
    /// Watches the overlay's named stop event and emits an unsolicited
    /// "overlay/stop" line on the backend stdout. The Node client turns that
    /// line into the Host cancel callback.
    /// </summary>
    public static class OverlaySignal
    {
        private static System.Threading.Thread thread;
        private static System.Threading.EventWaitHandle handle;
        private static readonly System.Threading.AutoResetEvent resumed = new System.Threading.AutoResetEvent(false);

        public static void Start(string name)
        {
            if (thread != null) return;
            handle = new System.Threading.EventWaitHandle(false, System.Threading.EventResetMode.ManualReset, name);
            thread = new System.Threading.Thread(Run);
            thread.IsBackground = true;
            thread.Name = "dsh-cu-overlay-signal";
            thread.Start();
        }

        public static bool IsStopped()
        {
            return handle != null && handle.WaitOne(0);
        }

        public static void Resume()
        {
            if (!IsStopped()) return;
            handle.Reset();
            resumed.Set();
        }

        private static void Run()
        {
            while (true)
            {
                try
                {
                    handle.WaitOne();
                    System.Console.Out.WriteLine("{\"type\":\"overlay/stop\"}");
                    System.Console.Out.Flush();
                    resumed.WaitOne();
                }
                catch { return; }
            }
        }
    }
}
