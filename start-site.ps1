$ErrorActionPreference = 'Stop'
$siteRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$nodeCommand = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCommand) {
    Write-Host 'Node.js is needed to start the local research helper.'
    Read-Host 'Press Enter to close'
    exit 1
}
$envFile = Join-Path $siteRoot '.env'
if (-not (Test-Path -LiteralPath $envFile)) {
    Copy-Item -LiteralPath (Join-Path $siteRoot '.env.example') -Destination $envFile
}
$pidFile = Join-Path $siteRoot '.server.pid'
$existingServer = $null
if (Test-Path -LiteralPath $pidFile) {
    $savedId = 0
    [void][int]::TryParse((Get-Content -LiteralPath $pidFile -Raw), [ref]$savedId)
    if ($savedId -gt 0) { $existingServer = Get-Process -Id $savedId -ErrorAction SilentlyContinue }
}
if (-not $existingServer) {
    $server = Start-Process -FilePath $nodeCommand.Source -ArgumentList @((Join-Path $siteRoot 'server.mjs')) -WorkingDirectory $siteRoot -WindowStyle Hidden -PassThru
    Set-Content -LiteralPath $pidFile -Value $server.Id -NoNewline
    $ready = $false
    for ($attempt = 0; $attempt -lt 20; $attempt++) {
        try {
            $null = Invoke-WebRequest -Uri 'http://127.0.0.1:3210/api/status' -TimeoutSec 1
            $ready = $true
            break
        } catch { Start-Sleep -Milliseconds 250 }
    }
    if (-not $ready) {
        Write-Host 'The local site did not start. Check that port 3210 is available.'
        Read-Host 'Press Enter to close'
        exit 1
    }
}
Start-Process 'http://127.0.0.1:3210'
