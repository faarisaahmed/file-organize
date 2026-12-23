# Acts on the browser's own windows like a person would (UI Automation). Owner: WINDOWS.
#   pwsh -File desktop.ps1 pick <folder>     answers the open Windows folder dialog with <folder>
#   pwsh -File desktop.ps1 press <regex>     presses the first enabled button whose name matches (permission bubbles)
#   pwsh -File desktop.ps1 buttons           lists the buttons of all browser windows
#   pwsh -File desktop.ps1 shot <file.png>   a picture of the whole desktop
param([Parameter(Mandatory)][string]$Action, [string]$Arg = '', [int]$Seconds = 25)
$ErrorActionPreference = 'Stop'
if ($Action -eq 'shot') {
  Add-Type -AssemblyName System.Windows.Forms, System.Drawing
  $b = [Windows.Forms.SystemInformation]::VirtualScreen
  $bmp = [Drawing.Bitmap]::new($b.Width, $b.Height)
  $g = [Drawing.Graphics]::FromImage($bmp)
  $g.CopyFromScreen($b.Location, [Drawing.Point]::Empty, $b.Size)
  $bmp.Save($Arg, [Drawing.Imaging.ImageFormat]::Png)
  "$($b.Width)x$($b.Height)"; exit 0
}
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$A = [Windows.Automation.AutomationElement]
$Sub = [Windows.Automation.TreeScope]::Descendants
function Cond($p, $v) { [Windows.Automation.PropertyCondition]::new($p, $v) }
$browsers = @(Get-Process msedge, chrome, chromium -ErrorAction SilentlyContinue | ForEach-Object Id)
function Windows { $A::RootElement.FindAll([Windows.Automation.TreeScope]::Children, [Windows.Automation.Condition]::TrueCondition) | Where-Object { $browsers -contains $_.Current.ProcessId } }
function Buttons { foreach ($w in Windows) { foreach ($b in $w.FindAll($Sub, (Cond $A::ControlTypeProperty ([Windows.Automation.ControlType]::Button)))) { $b } } }
$end = (Get-Date).AddSeconds($Seconds)
switch ($Action) {
  'buttons' { Windows | ForEach-Object { "window: $($_.Current.Name) [$($_.Current.ClassName)]" }; Buttons | ForEach-Object { "button: $($_.Current.Name)" }; exit 0 }
  'press' {
    while ((Get-Date) -lt $end) {
      foreach ($b in Buttons) {
        if ($b.Current.IsEnabled -and $b.Current.Name -match $Arg) {
          $name = $b.Current.Name
          # a question that has just appeared ignores clicks for a moment: press until it is gone
          for ($n = 1; $n -le 6; $n++) {
            try { $b.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke() } catch { break }
            Start-Sleep -Milliseconds 1200
            if (-not (Buttons | Where-Object { $_.Current.Name -eq $name })) { break }
          }
          "pressed: $name ($n)"; exit 0
        }
      }
      Start-Sleep -Milliseconds 400
    }
    "no button matches $Arg"; exit 1
  }
  'pick' {
    while ((Get-Date) -lt $end) {
      foreach ($w in Windows) {
        $dlg = if ($w.Current.ClassName -eq '#32770') { $w } else { $w.FindFirst($Sub, (Cond $A::ClassNameProperty '#32770')) }
        if (-not $dlg) { continue }
        # the "Folder:" box and the button, whatever kind of control this Windows makes of them
        $all = @($dlg.FindAll($Sub, [Windows.Automation.Condition]::TrueCondition))
        $edit = $all | Where-Object { $_.Current.AutomationId -eq '1152' -and $_.GetSupportedPatterns().Id -contains [Windows.Automation.ValuePattern]::Pattern.Id } | Select-Object -First 1
        $ok = $all | Where-Object { $_.Current.AutomationId -eq '1' -and $_.Current.ClassName -eq 'Button' } | Select-Object -First 1
        if (-not $ok) { continue }
        "dialog: $($dlg.Current.Name)"
        $name = $ok.Current.Name
        # plain Win32 controls that offer no UI Automation patterns: what a person types and clicks arrives as window messages
        Add-Type -Namespace Sift -Name Win32 -MemberDefinition @'
[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr SendMessageW(IntPtr h, uint m, IntPtr w, string l);
[DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr h, uint m, IntPtr w, IntPtr l);
'@
        if (-not $edit) { $edit = $all | Where-Object { $_.Current.AutomationId -eq '1152' } | Select-Object -First 1 }
        [void][Sift.Win32]::SendMessageW([IntPtr]$edit.Current.NativeWindowHandle, 0x000C, [IntPtr]::Zero, $Arg)      # WM_SETTEXT
        Start-Sleep -Milliseconds 400
        [void][Sift.Win32]::PostMessageW([IntPtr]$ok.Current.NativeWindowHandle, 0x00F5, [IntPtr]::Zero, [IntPtr]::Zero)  # BM_CLICK
        "answered with: $name"; exit 0
      }
      Start-Sleep -Milliseconds 400
    }
    'no folder dialog'; exit 1
  }
}
