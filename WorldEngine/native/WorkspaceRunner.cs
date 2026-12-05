// Launch a Windows tool in a per-world AppContainer with the caller's redirected stdio.
using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;

// 为每个世界启动独立的 Windows AppContainer 工具进程。
class WorkspaceRunner {
    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
    struct Startup {
        public int size;
        public string reserved, desktop, title;
        public int x, y, width, height, columns, rows, fill, flags;
        public short show, reservedSize;
        public IntPtr reservedBytes, stdin, stdout, stderr, attributes;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct Security { public IntPtr sid, capabilities; public int count, reserved; }
    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInfo { public IntPtr process, thread; public uint pid, tid; }
    [DllImport("userenv",CharSet=CharSet.Unicode)] static extern int CreateAppContainerProfile(string name,string display,string description,IntPtr capabilities,uint count,out IntPtr sid);
    [DllImport("userenv",CharSet=CharSet.Unicode)] static extern int DeriveAppContainerSidFromAppContainerName(string name,out IntPtr sid);
    [DllImport("kernel32",SetLastError=true)] static extern bool InitializeProcThreadAttributeList(IntPtr list,int count,uint flags,ref IntPtr size);
    [DllImport("kernel32",SetLastError=true)] static extern bool UpdateProcThreadAttribute(IntPtr list,uint flags,IntPtr key,IntPtr value,IntPtr size,IntPtr previous,IntPtr result);
    [DllImport("kernel32",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool CreateProcess(string app,StringBuilder args,IntPtr pa,IntPtr ta,bool inherit,uint flags,IntPtr env,string cwd,ref Startup startup,out ProcessInfo process);
    [DllImport("kernel32")] static extern IntPtr GetStdHandle(int handle);
    [DllImport("kernel32",SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr security,string name);
    [DllImport("kernel32",SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job,int info,IntPtr value,uint size);
    [DllImport("kernel32")] static extern uint WaitForSingleObject(IntPtr handle,uint timeout);
    [DllImport("kernel32")] static extern bool GetExitCodeProcess(IntPtr handle,out int code);
    static void Check(bool ok, [System.Runtime.CompilerServices.CallerLineNumber] int line=0) { if (!ok) throw new Exception("Win32 line "+line+": "+new Win32Exception(Marshal.GetLastWin32Error()).Message); }
    static void Attribute(IntPtr list,int key,IntPtr value,int length) {
        Check(UpdateProcThreadAttribute(list,0,new IntPtr(key),value,new IntPtr(length),IntPtr.Zero,IntPtr.Zero));
    }
    static int Main(string[] args) {
        try {
            if (args.Length < 2) throw new ArgumentException("Expected mode and profile");
            string name="WorldSplice."+args[1];
            IntPtr sid;
            int hr=args[0]=="run" ? DeriveAppContainerSidFromAppContainerName(name,out sid) : CreateAppContainerProfile(name,name,"WorldSplice workspace tools",IntPtr.Zero,0,out sid);
            if (hr==unchecked((int)0x800700B7)) hr=DeriveAppContainerSidFromAppContainerName(name,out sid);
            Marshal.ThrowExceptionForHR(hr);
            if (args[0]=="sid") { Console.WriteLine(new SecurityIdentifier(sid).Value); return 0; }
            if (args.Length!=3 || args[0]!="run") throw new ArgumentException("Expected run, profile and executable");
            IntPtr zero=IntPtr.Zero, size=zero;
            InitializeProcThreadAttributeList(zero,3,0,ref size);
            IntPtr list=Marshal.AllocHGlobal(size);
            Check(InitializeProcThreadAttributeList(list,3,0,ref size));
            var sec=new Security {sid=sid};
            IntPtr caps=Marshal.AllocHGlobal(Marshal.SizeOf(sec));
            Marshal.StructureToPtr(sec,caps,false);
            Attribute(list,0x20009,caps,Marshal.SizeOf(sec));
            var startup=new Startup {size=Marshal.SizeOf(typeof(Startup)),flags=0x100,stdin=GetStdHandle(-10),stdout=GetStdHandle(-11),stderr=GetStdHandle(-12),attributes=list};
            // 只向隔离进程传递调用方的标准输入、输出和错误流句柄。
            var handles=new[]{startup.stdin,startup.stdout,startup.stderr};
            var allowed=Marshal.AllocHGlobal(IntPtr.Size*3);
            Marshal.Copy(handles,0,allowed,3);
            Attribute(list,0x20002,allowed,IntPtr.Size*3);
            IntPtr job=CreateJobObject(zero,null);Check(job!=zero);
            int jobSize=IntPtr.Size==8?144:112;
            var limits=Marshal.AllocHGlobal(jobSize);
            Marshal.Copy(new byte[jobSize],0,limits,jobSize);
            // Job 句柄关闭时回收工具及其子进程。
            Marshal.WriteInt32(limits,16,0x2000);
            Check(SetInformationJobObject(job,9,limits,(uint)jobSize));
            IntPtr jobList=Marshal.AllocHGlobal(IntPtr.Size);
            Marshal.WriteIntPtr(jobList,job);
            Attribute(list,0x2000D,jobList,IntPtr.Size);
            string exe=args[2];
            var bin=AppDomain.CurrentDomain.BaseDirectory;
            var pointer=Path.Combine(bin,"profiles",args[1]+".txt");
            if (File.Exists(pointer)) {
                var key=File.ReadAllText(pointer).Trim();
                if(!System.Text.RegularExpressions.Regex.IsMatch(key,@"^node-[0-9.]+-python-[0-9.]+-pillow-[0-9.]+-v[0-9]+$")) throw new Exception("Invalid runtime pin");
                var tools=Path.Combine(bin,"runtimes",key);
                var local=Path.Combine(Environment.CurrentDirectory,".world-env");
                var keep=new System.Collections.Generic.HashSet<string>(new[]{"WINDIR","SystemRoot","SystemDrive","USERPROFILE","LOCALAPPDATA","APPDATA","ProgramFiles"},StringComparer.OrdinalIgnoreCase);
                foreach(System.Collections.DictionaryEntry v in Environment.GetEnvironmentVariables())
                    if(!keep.Contains((string)v.Key)) Environment.SetEnvironmentVariable((string)v.Key,null);
                Environment.SetEnvironmentVariable("PATH",tools+";"+Path.Combine(tools,"python")+";"+Environment.SystemDirectory);
                Environment.SetEnvironmentVariable("PSModulePath",Path.Combine(Path.GetDirectoryName(exe),"Modules"));
                Environment.SetEnvironmentVariable("PATHEXT",".EXE;.COM");
                Environment.SetEnvironmentVariable("TEMP",Path.Combine(local,"tmp"));
                Environment.SetEnvironmentVariable("TMP",Path.Combine(local,"tmp"));
                Environment.SetEnvironmentVariable("HOME",local);
                Environment.SetEnvironmentVariable("WORLDSPLICE_PYTHON_PACKAGES",Path.Combine(local,"python"));
                Environment.SetEnvironmentVariable("NODE_PATH",Path.Combine(Environment.CurrentDirectory,"node_modules"));
                Environment.SetEnvironmentVariable("NODE_OPTIONS","--preserve-symlinks --preserve-symlinks-main");
                Environment.SetEnvironmentVariable("PIP_CACHE_DIR",Path.Combine(local,"cache"));
                Environment.SetEnvironmentVariable("NPM_CONFIG_CACHE",Path.Combine(local,"cache"));
            }
            string command=" -NoLogo -NoProfile -NonInteractive -EncodedCommand "+Convert.ToBase64String(Encoding.Unicode.GetBytes("$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; Import-Module Microsoft.PowerShell.Management; Import-Module Microsoft.PowerShell.Utility; New-PSDrive -Name World -PSProvider FileSystem -Root ([Environment]::CurrentDirectory) | Out-Null; Set-Location World:; $OutputEncoding=[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); [Console]::InputEncoding=[Text.UTF8Encoding]::new($false); & ([scriptblock]::Create([Console]::In.ReadToEnd().TrimStart([char]0xFEFF))); if ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }"));
            ProcessInfo pi;
            Check(CreateProcess(exe,new StringBuilder("\""+exe+"\""+command),zero,zero,true,0x08080000,zero,Environment.CurrentDirectory,ref startup,out pi));
            WaitForSingleObject(pi.process,0xffffffff);
            int code; Check(GetExitCodeProcess(pi.process,out code)); return code;
        } catch(Exception e) { Console.Error.WriteLine(e.Message);return 1; }
    }
}
