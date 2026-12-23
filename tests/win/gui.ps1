# Uses the program's window like a person would (UI Automation, real keys). pwsh -File gui.ps1 <action> <pid> [text]
#   window <pid>            waits for the window and brings it to the front; prints its title and place
#   press <pid> <regex>     presses the first enabled button with a matching name
#   wait <pid> <regex>      waits until something with a matching name is in the window
#   names <pid>             everything in the window that has a name
#   keys <pid> <keys>       types (SendKeys: ^k is Ctrl+K, {ENTER} is Enter)
#   shot <pid> <file.png>   a picture of the window
#   desktop 0 <file.png>    a picture of the whole screen
param([Parameter(Mandatory)][string]$Action, [int]$Id = 0, [string]$Text = '', [int]$Seconds = 40)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms, System.Drawing
Add-Type -Namespace W -Name U -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
[DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v);
[DllImport("user32.dll")] public static extern void keybd_event(byte k, byte s, uint f, UIntPtr e);
'@
[void][W.U]::SetProcessDpiAwarenessContext([IntPtr]-4)
function Picture($r, $file) {
  $bmp = [Drawing.Bitmap]::new([int]$r.Width, [int]$r.Height)
  [Drawing.Graphics]::FromImage($bmp).CopyFromScreen([int]$r.X, [int]$r.Y, 0, 0, $bmp.Size)
  $bmp.Save($file, [Drawing.Imaging.ImageFormat]::Png)
  "$($bmp.Width)x$($bmp.Height)"
}
if ($Action -eq 'desktop') { Picture ([Windows.Forms.SystemInformation]::VirtualScreen) $Text; exit 0 }
$A = [Windows.Automation.AutomationElement]
$All = [Windows.Automation.Condition]::TrueCondition
$end = (Get-Date).AddSeconds($Seconds)
function Win {
  while ((Get-Date) -lt $end) {
    $w = $A::RootElement.FindFirst([Windows.Automation.TreeScope]::Children, [Windows.Automation.PropertyCondition]::new($A::ProcessIdProperty, $Id))
    if ($w) { return $w }
    Start-Sleep -Milliseconds 300
  }
  "no window of process $Id"; exit 1
}
function Front($w) {
  $h = [IntPtr]$w.Current.NativeWindowHandle
  [W.U]::keybd_event(0x12, 0, 0, [UIntPtr]::Zero); [W.U]::keybd_event(0x12, 0, 2, [UIntPtr]::Zero)   # Alt: lets this process change the front window
  [void][W.U]::ShowWindow($h, 5); [void][W.U]::SetForegroundWindow($h); Start-Sleep -Milliseconds 250
}
# Everything in the window with its name, in one question to the program (asking element by element takes minutes in a web view)
$Ask = [Windows.Automation.CacheRequest]::new()
foreach ($p in $A::NameProperty, $A::ControlTypeProperty, $A::IsEnabledProperty) { $Ask.Add($p) }
$Ask.Add([Windows.Automation.InvokePattern]::Pattern)
function Things {
  $c = $Ask.Activate()
  try { @($w.FindAll('Descendants', $All) | ? { $_.Cached.Name }) } catch { Start-Sleep 1; @() } finally { $c.Dispose() }     # the web view is still starting
}
$w = Win
switch ($Action) {
  'window' { Front $w; "$($w.Current.Name) [$($w.Current.ClassName)] $($w.Current.BoundingRectangle)" }
  'names' { foreach ($e in Things) { "$($e.Cached.ControlType.ProgrammaticName.Substring(12)): $($e.Cached.Name)" } }
  'shot' { Front $w; Picture $w.Current.BoundingRectangle $Text }
  'keys' { Front $w; [Windows.Forms.SendKeys]::SendWait($Text); 'typed' }
  { $_ -in 'press', 'wait' } {
    while ((Get-Date) -lt $end) {
      foreach ($e in @(Things | ? { $_.Cached.Name -match $Text })) {
        if ($Action -eq 'wait') { "there: $($e.Cached.Name)"; exit 0 }
        $p = $null
        if ($e.Cached.IsEnabled -and $e.TryGetCachedPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$p)) { $p.Invoke(); "pressed: $($e.Cached.Name)"; exit 0 }
        "seen, not pressed: $($e.Cached.ControlType.ProgrammaticName) $($e.Cached.Name) enabled $($e.Cached.IsEnabled)"
      }
      Start-Sleep -Milliseconds 500
    }
    "nothing matches $Text"; exit 1
  }
}
