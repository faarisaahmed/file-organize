# Makes a folder of online-only files, the way OneDrive does it (Windows cloud files API). Owner: WINDOWS.
#   pwsh -File cloud-placeholders.ps1 create <folder>   registers <folder> and adds online-only placeholders
#   pwsh -File cloud-placeholders.ps1 remove <folder>   unregisters it
# No sync program is connected: the size and date of a placeholder can be read, its content cannot (Windows answers
# "the cloud file provider is not running"). So whatever reads content fails, and whatever only looks does not.
param([Parameter(Mandatory)][ValidateSet('create', 'remove')][string]$Action, [Parameter(Mandatory)][string]$Folder)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class SiftCloud {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct Registration {
    public uint StructSize; public string ProviderName; public string ProviderVersion;
    public IntPtr SyncRootIdentity; public uint SyncRootIdentityLength;
    public IntPtr FileIdentity; public uint FileIdentityLength; public Guid ProviderId;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct Policies {
    public uint StructSize; public ushort HydrationPrimary; public ushort HydrationModifier;
    public ushort PopulationPrimary; public ushort PopulationModifier;
    public uint InSync; public uint HardLink; public uint PlaceholderManagement;
  }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct Placeholder {
    public string RelativeFileName;
    public long CreationTime, LastAccessTime, LastWriteTime, ChangeTime; public uint FileAttributes; public uint Pad;
    public long FileSize;
    public IntPtr FileIdentity; public uint FileIdentityLength; public uint Flags; public int Result; public long CreateUsn;
  }
  [DllImport("cldapi.dll", CharSet = CharSet.Unicode)]
  public static extern int CfRegisterSyncRoot(string path, ref Registration reg, ref Policies pol, uint flags);
  [DllImport("cldapi.dll", CharSet = CharSet.Unicode)]
  public static extern int CfUnregisterSyncRoot(string path);
  [DllImport("cldapi.dll", CharSet = CharSet.Unicode)]
  public static extern int CfCreatePlaceholders(string path, [In, Out] Placeholder[] list, uint count, uint flags, out uint done);
  static void Check(int hr, string what) { if (hr < 0) throw new Exception(what + " 0x" + hr.ToString("X8")); }
  public static void Register(string path) {
    var reg = new Registration { ProviderName = "SiftTest", ProviderVersion = "1.0", ProviderId = new Guid("6b1a3a52-0f7c-4a55-9d0e-5b0f3a1c7e11") };
    reg.StructSize = (uint)Marshal.SizeOf(reg);
    var pol = new Policies { HydrationPrimary = 2, PopulationPrimary = 3 };
    pol.StructSize = (uint)Marshal.SizeOf(pol);
    Check(CfRegisterSyncRoot(path, ref reg, ref pol, 0), "CfRegisterSyncRoot");
  }
  public static void Add(string path, string name, long size) {
    long t = new DateTime(2024, 3, 3, 10, 0, 0, DateTimeKind.Utc).ToFileTimeUtc();
    IntPtr id = Marshal.StringToHGlobalUni("id-" + name);
    var p = new Placeholder[1];
    p[0] = new Placeholder { RelativeFileName = name, CreationTime = t, LastAccessTime = t, LastWriteTime = t, ChangeTime = t,
      FileAttributes = 0x20, FileSize = size, FileIdentity = id, FileIdentityLength = (uint)(2 * (name.Length + 3)), Flags = 2 };
    uint done;
    Check(CfCreatePlaceholders(path, p, 1, 0, out done), "CfCreatePlaceholders");
    Check(p[0].Result, "placeholder " + name);
  }
  public static void Unregister(string path) { Check(CfUnregisterSyncRoot(path), "CfUnregisterSyncRoot"); }
}
'@
if ($Action -eq 'remove') { [SiftCloud]::Unregister($Folder); exit 0 }
New-Item -ItemType Directory -Force $Folder | Out-Null
[SiftCloud]::Register($Folder)
[SiftCloud]::Add($Folder, 'Holiday plan.txt', 2048)
[SiftCloud]::Add($Folder, 'Tax return.pdf', 5000000)
Set-Content -LiteralPath (Join-Path $Folder 'Here already.txt') -Value 'a lighthouse file that is on this device'
Get-ChildItem -LiteralPath $Folder | ForEach-Object { "{0} {1} 0x{2:X}" -f $_.Name, $_.Length, [int]$_.Attributes }
