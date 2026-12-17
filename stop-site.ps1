$ErrorActionPreference = 'Stop'
$siteRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$pidFile = Join-Path $siteRoot '.server.pid'
if (-not (Test-Path -LiteralPath $pidFile)) { Write-Host 'The research site is not running.'; exit 0 }
$serverId = 0
[void][int]::TryParse((Get-Content -LiteralPath $pidFile -Raw), [ref]$serverId)
if ($serverId -gt 0) {
    $process = Get-CimInstance Win32_Process -Filter "ProcessId = $serverId" -ErrorAction SilentlyContinue
    if ($process -and $process.CommandLine -like '*research-projects*server.mjs*') {
        Stop-Process -Id $serverId -Force
    }
}
Remove-Item -LiteralPath $pidFile -ErrorAction SilentlyContinue
Write-Host 'The local research site has stopped.'
