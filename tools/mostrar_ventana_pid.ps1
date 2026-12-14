param([int]$TargetPid)
Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class WinShowHelper {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);
  public static int ShowPidWindows(uint pid) {
    int shown = 0;
    EnumWindows((hWnd, lParam) => {
      uint p = 0;
      GetWindowThreadProcessId(hWnd, out p);
      if (p == pid) {
        int len = GetWindowTextLength(hWnd);
        if (len > 0) {
          var sb = new StringBuilder(len + 1);
          GetWindowText(hWnd, sb, sb.Capacity);
          string title = sb.ToString();
          if (title != "MSCTFIME UI" && title != "Default IME" && title != "GDI+ Window" && !title.StartsWith("OleMainThread")) {
            ShowWindow(hWnd, 9); // SW_RESTORE / SW_SHOWNORMAL
            SetForegroundWindow(hWnd);
            shown++;
          }
        }
      }
      return true;
    }, IntPtr.Zero);
    return shown;
  }
}
"@
for ($i = 0; $i -lt 30; $i++) {
  if (-not (Get-Process -Id $TargetPid -ErrorAction SilentlyContinue)) { break }
  $n = [WinShowHelper]::ShowPidWindows([uint32]$TargetPid)
  if ($n -gt 0) {
    Write-Output "SHOWN=$n"
    break
  }
  Start-Sleep -Milliseconds 400
}
