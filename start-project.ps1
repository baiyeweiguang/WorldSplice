param(
  [switch]$NoBrowser,
  [int]$StartPort = 5176,
  [int]$PortCount = 10
)

$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$engine = Join-Path $root "WorldEngine"
$worlds = Join-Path $root "worlds"

if (-not (Test-Path -LiteralPath (Join-Path $engine "package.json"))) {
  throw "WorldEngine/package.json not found under $root"
}

New-Item -ItemType Directory -Force -Path $worlds | Out-Null

function Test-WorldServer([int]$Port) {
  try {
    $response = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/" -UseBasicParsing -TimeoutSec 1
    return $response.StatusCode -eq 200
  } catch {
    return $false
  }
}

$port = $null
for ($candidate = $StartPort; $candidate -lt ($StartPort + $PortCount); $candidate++) {
  if (Test-WorldServer $candidate) {
    $port = $candidate
    Write-Host "WorldSplice is already running at http://localhost:$port/"
    break
  }

  $listener = Get-NetTCPConnection -State Listen -LocalPort $candidate -ErrorAction SilentlyContinue
  if (-not $listener) {
    $port = $candidate
    break
  }
}

if ($null -eq $port) {
  throw "No available port in $StartPort-$($StartPort + $PortCount - 1)"
}

$url = "http://localhost:$port/"
if (Test-WorldServer $port) {
  if (-not $NoBrowser) { Start-Process $url }
  exit 0
}

$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$stdout = Join-Path $worlds "dev-server-$port-$stamp.log"
$stderr = Join-Path $worlds "dev-server-$port-$stamp-error.log"
$arguments = @("run", "dev", "--", "--host", "0.0.0.0", "--port", "$port", "--strictPort")

$process = Start-Process -FilePath "npm.cmd" -ArgumentList $arguments -WorkingDirectory $engine `
  -RedirectStandardOutput $stdout -RedirectStandardError $stderr -WindowStyle Hidden -PassThru

$ready = $false
for ($attempt = 0; $attempt -lt 50; $attempt++) {
  Start-Sleep -Milliseconds 200
  if ($process.HasExited) {
    $detail = if (Test-Path -LiteralPath $stderr) { Get-Content -LiteralPath $stderr -Raw } else { "" }
    throw "Vite exited before it was ready. $detail"
  }
  if (Test-WorldServer $port) {
    $ready = $true
    break
  }
}

if (-not $ready) {
  throw "Vite did not become ready at $url. See $stdout and $stderr"
}

Write-Host "WorldSplice started at $url"
Write-Host "Logs: $stdout"
if (-not $NoBrowser) { Start-Process $url }

Wait-Process -Id $process.Id
