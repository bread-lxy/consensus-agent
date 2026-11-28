param(
  [Parameter(Mandatory = $true)][ValidateSet("install", "uninstall", "run")][string]$Action,
  [Parameter(Mandatory = $true)][string]$NodeExecutable,
  [Parameter(Mandatory = $true)][string]$ProjectRoot,
  [Parameter(Mandatory = $true)][string]$DataDirectory
)
$ErrorActionPreference = "Stop"
$ProjectRoot = [IO.Path]::GetFullPath($ProjectRoot)
$DataDirectory = [IO.Path]::GetFullPath($DataDirectory)
if (-not $DataDirectory.StartsWith("D:\", [StringComparison]::OrdinalIgnoreCase)) {
  throw "Application data must remain on D:"
}
$shortcutPath = Join-Path ([Environment]::GetFolderPath("Startup")) "Consensus Agent.lnk"
$runnerArguments = '-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "{0}" -Action run -NodeExecutable "{1}" -ProjectRoot "{2}" -DataDirectory "{3}"' -f $PSCommandPath, $NodeExecutable, $ProjectRoot, $DataDirectory
if ($Action -eq "install") {
  $shell = New-Object -ComObject WScript.Shell
  $shortcut = $shell.CreateShortcut($shortcutPath)
  $shortcut.TargetPath = Join-Path $PSHOME "powershell.exe"
  $shortcut.Arguments = $runnerArguments
  $shortcut.WorkingDirectory = $ProjectRoot
  $shortcut.WindowStyle = 7
  $shortcut.Description = "Start the local Consensus research service after Windows sign-in"
  $shortcut.Save()
  Write-Output "Installed current-user startup shortcut: $shortcutPath"
  exit 0
}
if ($Action -eq "uninstall") {
  if (Test-Path -LiteralPath $shortcutPath) {
    Remove-Item -LiteralPath $shortcutPath
  }
  Write-Output "Removed the Consensus startup shortcut. Running research is unchanged."
  exit 0
}
$mutex = New-Object Threading.Mutex($false, "Local\ConsensusAgentSupervisor")
$ownsMutex = $false
try {
  try { $ownsMutex = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $ownsMutex = $true }
  if (-not $ownsMutex) { exit 0 }
  $runtimeDirectory = Join-Path $DataDirectory "runtime"
  [IO.Directory]::CreateDirectory($runtimeDirectory) | Out-Null
  $log = Join-Path $runtimeDirectory "supervisor.log"
  if ((Test-Path -LiteralPath $log) -and (Get-Item -LiteralPath $log).Length -gt 5MB) {
    Move-Item -LiteralPath $log -Destination (Join-Path $runtimeDirectory "supervisor.previous.log") -Force
  }
  [IO.File]::WriteAllText((Join-Path $runtimeDirectory "supervisor.pid"), [string]$PID)
  $nodeArguments = '"{0}" supervise --data-dir "{1}"' -f (Join-Path $ProjectRoot "scripts\ops.mjs"), $DataDirectory
  while ($true) {
    $worker = Start-Process -FilePath $NodeExecutable -ArgumentList $nodeArguments -WorkingDirectory $ProjectRoot -WindowStyle Hidden -PassThru -Wait -RedirectStandardOutput $log -RedirectStandardError (Join-Path $runtimeDirectory "supervisor.stderr.log")
    Start-Sleep -Seconds 15
  }
} finally {
  if ($ownsMutex) { $mutex.ReleaseMutex() }
  $mutex.Dispose()
}
