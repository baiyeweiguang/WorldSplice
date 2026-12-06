function Get-WorldArchives([string]$cache, [switch]$Bundled) {
  function Archive($url,$hash) {
    $file = Join-Path $cache $hash
    if (!(Test-Path -LiteralPath $file)) {
      if ($Bundled) { throw "Missing bundled runtime: $hash" }
      $tmp = "$file.$([guid]::NewGuid()).tmp"
      try {
        $ProgressPreference = 'SilentlyContinue'
        Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $tmp -TimeoutSec 90
        if ((Get-FileHash -LiteralPath $tmp).Hash -ne $hash) { throw 'Runtime download checksum mismatch' }
        try { [IO.File]::Move($tmp,$file) } catch [IO.IOException] { if (!(Test-Path -LiteralPath $file)) { throw } }
      } finally { if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force } }
    }
    if ((Get-FileHash -LiteralPath $file).Hash -ne $hash) { throw "Runtime checksum mismatch: $file" }
    return $file
  }
  $py = Archive 'https://www.python.org/ftp/python/3.13.12/python-3.13.12-embed-amd64.zip' '76f238f606250c87c6beac75dccd35ee99070a13490555936abb6cb64ecce3d0'
  $pillow = Archive 'https://files.pythonhosted.org/packages/3f/82/8a3739a5e470b3c6cbb1d21d315800d8e16bff503d1f16b03a4ec3212786/pillow-12.2.0-cp313-cp313-win_amd64.whl' '390ede346628ccc626e5730107cde16c42d3836b89662a115a921f28440e6a3b'
  return $py,$pillow
}

# Install immutable host-owned runtimes. Only the host fetches pinned archives.
function Install-WorldToolchain($project, $bin) {
  $node = $env:WS_NODE
  if (!$node) { throw 'Missing host Node executable' }
  $version = & $node -p 'process.versions.node'
  if ($version -notmatch '^24\.\d+\.\d+$' -or (& $node -p 'process.arch') -ne 'x64') { throw 'Expected x64 Node 24' }
  $key = "node-$version-python-3.13.12-pillow-12.2.0-v1"
  $homePath = Join-Path $bin "runtimes\$key"
  if (Test-Path -LiteralPath "$homePath\ready") { return $key }
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $cache = if ($env:WORLDSPLICE_RUNTIME_CACHE) { $env:WORLDSPLICE_RUNTIME_CACHE } else { Join-Path $project 'harness-data\runtime-cache' }
  New-Item -ItemType Directory -Force -Path $cache,"$bin\runtimes" | Out-Null
  $bundled = if ($env:WORLDSPLICE_RESOURCES) { Join-Path $env:WORLDSPLICE_RESOURCES "toolchain" }
  if ($bundled -and (Test-Path -LiteralPath $bundled)) { $py,$pillow = Get-WorldArchives $bundled -Bundled }
  else { $py,$pillow = Get-WorldArchives $cache }
  $stage = Join-Path "$bin\runtimes" ([guid]::NewGuid().ToString())
  New-Item -ItemType Directory -Path $stage | Out-Null
  try {
    [IO.Compression.ZipFile]::ExtractToDirectory($py, "$stage\python")
    [IO.Compression.ZipFile]::ExtractToDirectory($pillow, "$stage\python\Lib\site-packages")
    [IO.File]::WriteAllText("$stage\python\python313._pth", "python313.zip`n.`nLib/site-packages`nimport site`n")
    [IO.File]::WriteAllText("$stage\python\sitecustomize.py", "import os, sys`nsys.path.append(os.environ['WORLDSPLICE_PYTHON_PACKAGES'])`nif sys.argv and sys.argv[0]: sys.path.append(os.path.dirname(os.path.abspath(sys.argv[0])))`n")
    Copy-Item -LiteralPath $node -Destination "$stage\node.exe"
    [IO.File]::WriteAllText("$stage\ready", $key)
    for ($attempt = 1; ; $attempt++) {
      try { [IO.Directory]::Move($stage, $homePath); break }
      catch [IO.IOException], [UnauthorizedAccessException] {
        if (Test-Path -LiteralPath "$homePath\ready") { break }
        if ($attempt -ge 8) { throw }
        # A newly copied executable can still have a transient OS file handle.
        Start-Sleep -Milliseconds (100 * $attempt)
      }
    }
  } finally {
    if (Test-Path -LiteralPath $stage) {
      $actual = (Resolve-Path -LiteralPath $stage).Path
      if ((Split-Path $actual) -ne (Resolve-Path -LiteralPath "$bin\runtimes").Path) { throw 'Unexpected runtime stage' }
      Remove-Item -LiteralPath $actual -Recurse -Force
    }
  }
  return $key
}
