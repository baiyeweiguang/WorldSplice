$ErrorActionPreference = 'Stop'
# npm can inherit a PSModulePath for PowerShell 7 when launching Windows PowerShell.
$env:PSModulePath = Join-Path $PSHOME 'Modules'
$engine = Split-Path $PSScriptRoot
$release = Join-Path (Split-Path $engine) 'release'
$app = Join-Path $release 'win-unpacked'
$runtime = Join-Path $app 'resources\runtime'
$version = (Get-Content -Raw -LiteralPath (Join-Path $engine 'package.json') | ConvertFrom-Json).version
if ($version -notmatch '^\d+\.\d+\.\d+$') { throw 'Invalid version' }
foreach ($file in 'WorldSplice.exe','resources\app.asar','resources\runtime\node.exe','resources\runtime\sample\WORLD.md') {
  if (!(Test-Path -LiteralPath (Join-Path $app $file) -PathType Leaf)) { throw "Missing $file" }
}
. (Join-Path $engine 'native\toolchain.ps1')
$cache = if ($env:WORLDSPLICE_RUNTIME_CACHE) { $env:WORLDSPLICE_RUNTIME_CACHE } else { Join-Path $engine '.cache\archives' }
$dest = Join-Path $runtime 'toolchain'
New-Item -ItemType Directory -Path $cache,$dest -Force | Out-Null
foreach ($archive in (Get-WorldArchives $cache)) { Copy-Item -LiteralPath $archive -Destination $dest -Force }
$node = & (Join-Path $runtime 'node.exe') -v
$license = Join-Path $runtime 'NODE-LICENSE.txt'
curl.exe -fsSL --retry 3 "https://raw.githubusercontent.com/nodejs/node/$node/LICENSE" -o $license
if ($LASTEXITCODE) { throw 'Could not retrieve the Node license' }

$name = "WorldSplice-v$version-windows-x64.zip"
$zip = Join-Path $release $name
# bsdtar includes the hidden sample revision, with the executable at the root.
& "$env:SystemRoot\System32\tar.exe" --format zip -cf $zip -C $app .
if ($LASTEXITCODE) { throw 'Archive creation failed' }
$hash = (Get-FileHash -LiteralPath $zip).Hash.ToLowerInvariant()
"$hash  $name" | Set-Content -Encoding Ascii -LiteralPath "$zip.sha256"
Write-Host "$name $hash"
