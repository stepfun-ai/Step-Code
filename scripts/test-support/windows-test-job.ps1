param(
    [Parameter(Mandatory = $true)][string]$EncodedArguments,
    [Parameter(Mandatory = $true)][string]$CleanupConfirmation
)
$ErrorActionPreference = 'Stop'

# A kill-on-close job owns descendants even after an intermediate parent exits.
# Assign the job during creation so a killed launcher cannot leave an unowned child.
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
public static class StandaloneTestJob {
    [StructLayout(LayoutKind.Sequential)] struct Limits {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ActiveProcesses;
        public UIntPtr Affinity;
        public uint Priority, Scheduling;
    }
    [StructLayout(LayoutKind.Sequential)] struct Io {
        public ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes;
    }
    [StructLayout(LayoutKind.Sequential)] struct ExtendedLimits {
        public Limits Basic;
        public Io Counters;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct Startup {
        public uint Size;
        public string Reserved, Desktop, Title;
        public uint X, Y, Width, Height, XChars, YChars, Fill, Flags;
        public ushort Show, ReservedSize;
        public IntPtr ReservedBytes, Input, Output, Error;
    }
    [StructLayout(LayoutKind.Sequential)] struct ProcessInfo {
        public IntPtr Process, Thread;
        public uint ProcessId, ThreadId;
    }
    [StructLayout(LayoutKind.Sequential)] struct StartupEx {
        public Startup Basic;
        public IntPtr Attributes;
    }
    [StructLayout(LayoutKind.Sequential)] struct Accounting {
        public long UserTime, KernelTime, PeriodUserTime, PeriodKernelTime;
        public uint PageFaults, TotalProcesses, ActiveProcesses, TerminatedProcesses;
    }
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr security, string name);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int kind, ref ExtendedLimits limits, uint size);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool CreateProcess(string application, StringBuilder command, IntPtr processSecurity, IntPtr threadSecurity, bool inherit, uint flags, IntPtr env, string cwd, ref StartupEx startup, out ProcessInfo info);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, uint flags, ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr kind, IntPtr value, IntPtr size, IntPtr previous, IntPtr returned);
    [DllImport("kernel32.dll")] static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateJobObject(IntPtr job, uint code);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr job, int kind, out Accounting accounting, uint size, IntPtr returned);
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr handle, uint timeout);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int kind);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateFile(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);

    static string Quote(string value) {
        var result = new StringBuilder("\"");
        int slashes = 0;
        foreach (char c in value) {
            if (c == '\\') { slashes++; continue; }
            if (c == '"') { result.Append('\\', slashes * 2 + 1); result.Append(c); }
            else { result.Append('\\', slashes); result.Append(c); }
            slashes = 0;
        }
        result.Append('\\', slashes * 2);
        return result.Append('"').ToString();
    }
    public static int Run(string[] arguments, string confirmation) {
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) throw new Win32Exception();
        var info = new ProcessInfo();
        bool started = false;
        IntPtr attributes = IntPtr.Zero;
        IntPtr jobList = IntPtr.Zero;
        bool initialized = false;
        IntPtr input = IntPtr.Zero;
        try {
            var limits = new ExtendedLimits();
            limits.Basic.Flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            if (!SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(typeof(ExtendedLimits)))) throw new Win32Exception();
            IntPtr bytes = IntPtr.Zero;
            InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref bytes);
            attributes = Marshal.AllocHGlobal(bytes);
            if (!InitializeProcThreadAttributeList(attributes, 1, 0, ref bytes)) throw new Win32Exception();
            initialized = true;
            jobList = Marshal.AllocHGlobal(IntPtr.Size);
            Marshal.WriteIntPtr(jobList, job);
            if (!UpdateProcThreadAttribute(attributes, 0, new IntPtr(0x2000D), jobList, new IntPtr(IntPtr.Size), IntPtr.Zero, IntPtr.Zero)) throw new Win32Exception();
            var startup = new StartupEx();
            startup.Basic.Size = (uint)Marshal.SizeOf(typeof(StartupEx));
            startup.Basic.Flags = 0x100; // STARTF_USESTDHANDLES
            // stdin is the launcher's cancellation channel, not test input.
            input = CreateFile("NUL", 0x80000000, 3, IntPtr.Zero, 3, 0x80, IntPtr.Zero);
            if (input == new IntPtr(-1)) throw new Win32Exception();
            if (!SetHandleInformation(input, 1, 1)) throw new Win32Exception();
            startup.Basic.Input = input; startup.Basic.Output = GetStdHandle(-11); startup.Basic.Error = GetStdHandle(-12);
            startup.Attributes = attributes;
            var command = new StringBuilder();
            foreach (string arg in arguments) { if (command.Length > 0) command.Append(' '); command.Append(Quote(arg)); }
            // EXTENDED_STARTUPINFO_PRESENT + CREATE_NO_WINDOW + CREATE_SUSPENDED
            if (!CreateProcess(arguments[0], command, IntPtr.Zero, IntPtr.Zero, true, 0x08080004, IntPtr.Zero, null, ref startup, out info)) throw new Win32Exception();
            started = true;
            if (ResumeThread(info.Thread) == UInt32.MaxValue) throw new Win32Exception();
            var cancelled = System.Threading.Tasks.Task.Run(() => Console.In.ReadLine());
            while (true) {
                if (cancelled.IsCompleted && cancelled.Result == "cancel") return 1;
                uint wait = WaitForSingleObject(info.Process, 50);
                if (wait == 0) break;
                if (wait != 258) throw new Win32Exception();
            }
            uint code;
            if (!GetExitCodeProcess(info.Process, out code)) throw new Win32Exception();
            return unchecked((int)code);
        } finally {
            try {
                if (started && !TerminateJobObject(job, 1)) throw new Win32Exception();
                var cleanup = System.Diagnostics.Stopwatch.StartNew();
                Accounting accounting;
                do {
                    if (!QueryInformationJobObject(job, 1, out accounting, (uint)Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero)) throw new Win32Exception();
                    if (accounting.ActiveProcesses == 0) break;
                    if (cleanup.ElapsedMilliseconds >= 5000) throw new TimeoutException("Standalone test job cleanup did not settle");
                    System.Threading.Thread.Sleep(1);
                } while (true);
                System.IO.File.WriteAllText(confirmation, "settled");
            } finally {
                CloseHandle(job);
                if (info.Thread != IntPtr.Zero) CloseHandle(info.Thread);
                if (info.Process != IntPtr.Zero) CloseHandle(info.Process);
                if (initialized) DeleteProcThreadAttributeList(attributes);
                if (attributes != IntPtr.Zero) Marshal.FreeHGlobal(attributes);
                if (jobList != IntPtr.Zero) Marshal.FreeHGlobal(jobList);
                if (input != IntPtr.Zero && input != new IntPtr(-1)) CloseHandle(input);
            }
        }
    }
}
'@
$arguments = [string[]](ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($EncodedArguments))))
exit ([StandaloneTestJob]::Run($arguments, $CleanupConfirmation))
