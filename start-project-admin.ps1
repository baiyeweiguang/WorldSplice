param(
  [Parameter(Position=0, ValueFromRemainingArguments=$true)]
  [string[]]$World,
  [switch]$NoBrowser,
  [int]$StartPort = 5176,
  [int]$PortCount = 10
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $MyInvocation.MyCommand.Path

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = [Security.Principal.WindowsPrincipal]::new($identity)
$admin = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

if (-not $admin) {
  $forward = @(
    "-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass",
    "-File", $PSCommandPath
  )
  foreach ($id in $World) { $forward += @("-World", $id) }
  if ($NoBrowser) { $forward += "-NoBrowser" }
  $forward += @("-StartPort", "$StartPort", "-PortCount", "$PortCount")

  $elevated = Start-Process -FilePath "powershell.exe" -Verb RunAs -ArgumentList $forward -Wait -PassThru
  exit $elevated.ExitCode
}

if (-not $World -or $World.Count -eq 0) {
  # Match web discovery for published workspaces and legacy worlds.
  $libraryConfig = Join-Path $root "harness-data\world-library.json"
  $worldsRoot = Join-Path $root "worlds"
  if (Test-Path -LiteralPath $libraryConfig) {
    try {
      $configuredRoot = (Get-Content -LiteralPath $libraryConfig -Raw -Encoding UTF8 | ConvertFrom-Json).root
      if ($configuredRoot -is [string] -and $configuredRoot.Trim()) {
        $worldsRoot = [IO.Path]::GetFullPath($configuredRoot)
      }
    } catch {
      Write-Warning "Cannot read configured worlds root from $libraryConfig; using $worldsRoot"
    }
  }

  if (Test-Path -LiteralPath $worldsRoot -PathType Container) {
    $World = @(
      Get-ChildItem -LiteralPath $worldsRoot -Directory -ErrorAction SilentlyContinue |
        Where-Object {
          $_.Name -match '^[a-z0-9][a-z0-9_-]{0,63}$' -and
          ((Test-Path -LiteralPath (Join-Path $_.FullName ".worldsplice\revisions.json") -PathType Leaf) -or
            ((Test-Path -LiteralPath (Join-Path $_.FullName "WORLD.md") -PathType Leaf) -and
              (Test-Path -LiteralPath (Join-Path $_.FullName "state.json") -PathType Leaf)))
        } |
        Sort-Object Name |
        Select-Object -ExpandProperty Name
    )
  } else {
    $World = @()
  }

  if ($World.Count -eq 0) {
    Write-Warning "No initialized world found under $worldsRoot. Starting the web app anyway."
  } else {
    Write-Host "Discovered worlds: $($World -join ', ')"
  }
}

if ($World -and $World.Count -gt 0) {
  $setup = Join-Path $root "WorldEngine\native\setup-world.ps1"
  if (-not (Test-Path -LiteralPath $setup)) {
    throw "World setup script not found: $setup"
  }

  foreach ($id in $World) {
    Write-Host "Initializing world sandbox: $id"
    try {
      & $setup -World $id
      if ($LASTEXITCODE) {
        throw "World sandbox initialization failed for $id (exit code $LASTEXITCODE)"
      }
    } catch {
      Write-Warning $_.Exception.Message
    }
  }
}

$start = Join-Path $root "start-project.ps1"
& $start -NoBrowser:$NoBrowser -StartPort $StartPort -PortCount $PortCount
exit $LASTEXITCODE
