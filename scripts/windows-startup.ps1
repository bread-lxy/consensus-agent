param(
  [Parameter(Mandatory = $true)][ValidateSet("install", "uninstall", "run")][string]$Action,
  [string]$NodeExecutable,
  [string]$ProjectRoot,
  [string]$DataDirectory
)
$ErrorActionPreference = "Stop"
if ($Action -ne "uninstall") {
  throw "Consensus runs in the cloud. Windows autostart and local background supervision have been removed."
}
$startupDirectory = [Environment]::GetFolderPath("Startup")
foreach ($name in @("Consensus Agent.lnk", "Consensus Agent.lnk.disabled")) {
  $shortcutPath = Join-Path $startupDirectory $name
  if (Test-Path -LiteralPath $shortcutPath) {
    Remove-Item -LiteralPath $shortcutPath
  }
}
Write-Output "Removed legacy Consensus startup shortcuts. Existing data is unchanged."
