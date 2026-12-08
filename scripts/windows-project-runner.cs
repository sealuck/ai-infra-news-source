using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;

class WindowsProjectRunner {
    [StructLayout(LayoutKind.Sequential)] struct SecurityCapabilities {
        public IntPtr Sid, Capabilities; public int Count, Reserved;
    }
    [StructLayout(LayoutKind.Sequential)] struct StartupInfo {
        public int Size; public IntPtr Reserved, Desktop, Title;
        public int X,Y,Width,Height,Cols,Rows,Fill,Flags; public short Show,ReservedSize;
        public IntPtr ReservedBytes,StdIn,StdOut,StdErr,Attributes;
    }
    [StructLayout(LayoutKind.Sequential)] struct ProcessInfo {
        public IntPtr Process, Thread; public int ProcessId, ThreadId;
    }
    [DllImport("userenv.dll", CharSet=CharSet.Unicode)] static extern int CreateAppContainerProfile(string name,string display,string description,IntPtr caps,int count,out IntPtr sid);
    [DllImport("userenv.dll", CharSet=CharSet.Unicode)] static extern int DeleteAppContainerProfile(string name);
    [DllImport("advapi32.dll")] static extern IntPtr FreeSid(IntPtr sid);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool InitializeProcThreadAttributeList(IntPtr list,int count,int flags,ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool UpdateProcThreadAttribute(IntPtr list,int flags,IntPtr name,IntPtr value,IntPtr size,IntPtr previous,IntPtr returned);
    [DllImport("kernel32.dll")] static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool CreateProcessW(string application, StringBuilder command,IntPtr processAttributes,IntPtr threadAttributes,bool inherit,int flags,IntPtr environment,string cwd,ref StartupInfo startup,out ProcessInfo process);
    [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle,int millis);
    [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr handle,out int code);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);


    private const int ExtendedStartupInfo = 0x80000;
    private const int NoWindow = 0x08000000;
    private const int UnicodeEnvironment = 0x400;
    private const int KillOnJobClose = 0x2000;
    private static readonly IntPtr SecurityCapabilitiesAttribute = (IntPtr)0x20009;
    private static readonly IntPtr JobListAttribute = (IntPtr)0x2000D;

    [StructLayout(LayoutKind.Sequential)] struct JobLimits {
        public long PerProcessUserTime, PerJobUserTime;
        public int Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public int ActiveProcessLimit;
        public UIntPtr Affinity;
        public int Priority, Scheduling;
        public ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }

    [StructLayout(LayoutKind.Sequential)] struct JobAccounting {
        public long UserTime, KernelTime, PeriodUserTime, PeriodKernelTime;
        public uint PageFaults, Processes, ActiveProcesses, TerminatedProcesses;
    }

    [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int type, ref JobLimits limits, int size);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job, int type, out JobAccounting accounting, int size, IntPtr returned);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool TerminateJobObject(IntPtr job, uint code);

    static void Check(bool ok, string operation) {
        if (!ok) {
            var code = Marshal.GetLastWin32Error();
            throw new Win32Exception(code, operation + " (" + code + "): " + new Win32Exception(code).Message);
        }
    }

    static void Acl(string path, string parameters) {
        var start = new System.Diagnostics.ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "icacls.exe"),
            "\"" + path + "\" " + parameters) { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true };
        using (var child = System.Diagnostics.Process.Start(start)) {
            var report = child.StandardOutput.ReadToEnd();
            child.WaitForExit();
            if (child.ExitCode != 0) throw new IOException("Temporary sandbox ACL setup failed. " + report);
        }
    }

    static int Main(string[] args) {
        try { return Run(args[0], int.Parse(args[1])); }
        catch (Exception error) { Console.Error.WriteLine(error.Message); return 125; }
    }

    static int Run(string root, int seconds) {
        string workspace = Path.Combine(root, "workspace");
        string runtime = Path.Combine(root, "runtime");
        string scratch = Path.Combine(root, "scratch");
        string data = Path.Combine(root, "data", "news.sqlite");
        string name = "AIInfra.Project." + Guid.NewGuid().ToString("N");
        IntPtr sid;
        Marshal.ThrowExceptionForHR(CreateAppContainerProfile(name, name, name, IntPtr.Zero, 0, out sid));
        IntPtr job = IntPtr.Zero, attributes = IntPtr.Zero, capabilities = IntPtr.Zero, jobList = IntPtr.Zero, environment = IntPtr.Zero;
        bool initialized = false;
        try {
            string identity = "*" + new SecurityIdentifier(sid).Value;
            Acl(root, "/grant " + identity + ":(OI)(CI)RX");
            foreach (var directory in new[] { scratch, Path.Combine(workspace, "dist"), Path.Combine(workspace, "src"),
                Path.Combine(workspace, "test"), Path.Combine(workspace, "config"), Path.Combine(workspace, "prompts"),
                Path.Combine(workspace, "docs"), Path.Combine(workspace, "public"), Path.Combine(workspace, "scripts"),
                Path.Combine(workspace, "examples"), Path.Combine(workspace, "inputs") }) {
                if (!Directory.Exists(directory)) continue;
                Acl(directory, "/grant " + identity + ":(OI)(CI)M");
                Acl(directory, "/setintegritylevel (OI)(CI)L");
            }
            foreach (var file in new[] { "README.md", "package.json", "package-lock.json", "tsconfig.json" }) {
                string path = Path.Combine(workspace, file);
                if (!File.Exists(path)) continue;
                Acl(path, "/grant " + identity + ":W");
                Acl(path, "/setintegritylevel L");
            }
            foreach (var file in new[] { "src/app/project-agent.ts", "src/app/project-agent-tools.ts",
                "src/app/project-sandbox.ts", "src/app/project-sandbox-windows.ts",
                "scripts/windows-project-runner.cs", "scripts/windows-project-shell.ps1" }) {
                string path = Path.Combine(workspace, file);
                if (!File.Exists(path)) continue;
                var access = File.GetAccessControl(path);
                access.SetAccessRuleProtection(true, false);
                using (var owner = WindowsIdentity.GetCurrent()) {
                    access.SetAccessRule(new FileSystemAccessRule(owner.User, FileSystemRights.FullControl, AccessControlType.Allow));
                }
                access.SetAccessRule(new FileSystemAccessRule(new SecurityIdentifier(sid), FileSystemRights.ReadAndExecute, AccessControlType.Allow));
                File.SetAccessControl(path, access);
            }

            job = CreateJobObject(IntPtr.Zero, null);
            Check(job != IntPtr.Zero, "CreateJobObject");
            var limits = new JobLimits { Flags = KillOnJobClose };
            Check(SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(typeof(JobLimits))), "SetInformationJobObject");

            IntPtr size = IntPtr.Zero;
            InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref size);
            attributes = Marshal.AllocHGlobal(size);
            Check(InitializeProcThreadAttributeList(attributes, 2, 0, ref size), "InitializeProcThreadAttributeList");
            initialized = true;
            capabilities = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(SecurityCapabilities)));
            Marshal.StructureToPtr(new SecurityCapabilities { Sid = sid }, capabilities, false);
            Check(UpdateProcThreadAttribute(attributes, 0, SecurityCapabilitiesAttribute, capabilities,
                (IntPtr)Marshal.SizeOf(typeof(SecurityCapabilities)), IntPtr.Zero, IntPtr.Zero), "AppContainer attribute");
            jobList = Marshal.AllocHGlobal(IntPtr.Size);
            Marshal.WriteIntPtr(jobList, job);
            Check(UpdateProcThreadAttribute(attributes, 0, JobListAttribute, jobList,
                (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero), "Job attribute");

            var variables = new System.Collections.Generic.SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase) {
                { "AI_INFRA_COMMAND", Path.Combine(root, "command.ps1") },
                { "AI_INFRA_DATA_SNAPSHOT", data }, { "AI_INFRA_NODE", Path.Combine(runtime, "node.exe") },
                { "AI_INFRA_OUTPUT", Path.Combine(scratch, "output.txt") }, { "APPDATA", scratch }, { "CI", "1" },
                { "LOCALAPPDATA", scratch }, { "NODE_OPTIONS", "--preserve-symlinks --preserve-symlinks-main" },
                { "PATH", runtime + ";" + Environment.SystemDirectory }, { "ProgramData", Environment.GetEnvironmentVariable("ProgramData") },
                { "SystemRoot", Environment.GetEnvironmentVariable("SystemRoot") }, { "TEMP", scratch }, { "TMP", scratch },
                { "USERPROFILE", scratch }, { "WINDIR", Environment.GetEnvironmentVariable("SystemRoot") }
            };
            var block = new StringBuilder();
            foreach (var item in variables) block.Append(item.Key).Append('=').Append(item.Value).Append('\0');
            environment = Marshal.StringToHGlobalUni(block.Append('\0').ToString());
            string shell = Path.Combine(runtime, "powershell", "pwsh.exe");
            string script = File.ReadAllText(Path.Combine(root, "entry.ps1"));
            var command = new StringBuilder("\"" + shell + "\" -NoLogo -NoProfile -NonInteractive -EncodedCommand " +
                Convert.ToBase64String(Encoding.Unicode.GetBytes(script)));
            var startup = new StartupInfo { Size = Marshal.SizeOf(typeof(StartupInfo)), Attributes = attributes };
            string stop = Path.Combine(root, "stop");
            if (File.Exists(stop)) return 124;
            ProcessInfo child;
            Check(CreateProcessW(shell, command, IntPtr.Zero, IntPtr.Zero, false, NoWindow | ExtendedStartupInfo | UnicodeEnvironment,
                environment, workspace, ref startup, out child), "CreateProcessW");
            try {
                var deadline = System.Diagnostics.Stopwatch.StartNew();
                uint state = 258;
                while (state == 258 && deadline.ElapsedMilliseconds < seconds * 1000L && !File.Exists(stop)) {
                    state = WaitForSingleObject(child.Process, 50);
                }
                if (state != 0 && state != 258) Check(false, "WaitForSingleObject");
                int code = 124;
                if (state == 0) Check(GetExitCodeProcess(child.Process, out code), "GetExitCodeProcess");
                Check(TerminateJobObject(job, 124), "TerminateJobObject");
                // The host may inspect the staged files only after every writer has exited.
                for (int attempt = 0; attempt < 100; attempt++) {
                    JobAccounting accounting;
                    Check(QueryInformationJobObject(job, 1, out accounting, Marshal.SizeOf(typeof(JobAccounting)), IntPtr.Zero), "QueryInformationJobObject");
                    if (accounting.ActiveProcesses == 0) return code;
                    System.Threading.Thread.Sleep(20);
                }
                throw new IOException("The Windows job did not finish draining.");
            } finally { CloseHandle(child.Thread); CloseHandle(child.Process); }
        } finally {
            if (job != IntPtr.Zero) CloseHandle(job);
            if (initialized) DeleteProcThreadAttributeList(attributes);
            Marshal.FreeHGlobal(attributes);
            Marshal.FreeHGlobal(capabilities);
            Marshal.FreeHGlobal(jobList);
            Marshal.FreeHGlobal(environment);
            FreeSid(sid);
            DeleteAppContainerProfile(name);
        }
    }
}
