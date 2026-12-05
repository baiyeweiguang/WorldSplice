param([Parameter(Mandatory=$true)][ValidatePattern('^[a-z0-9][a-z0-9_-]{0,63}$')][string]$World, [switch]$Initializing, [string]$WorldsRoot, [string]$Records)
$ErrorActionPreference = 'Stop'
$project = Split-Path (Split-Path $PSScriptRoot)
if ($env:WORLDSPLICE_DATA_HOME) { $project = $env:WORLDSPLICE_DATA_HOME }
if (!$WorldsRoot) {
  $config = Join-Path $project 'harness-data\world-library.json'
  $WorldsRoot = if (Test-Path -LiteralPath $config) { (Get-Content -LiteralPath $config -Raw -Encoding UTF8 | ConvertFrom-Json).root } else { Join-Path $project 'worlds' }
}
$WorldsRoot = [IO.Path]::GetFullPath($WorldsRoot)
$workspace = Join-Path $WorldsRoot $World
if (!$Records) {
  if ($WorldsRoot -eq (Join-Path $project 'worlds')) { $Records = Join-Path $project "harness-data\worlds\$World" }
  else {
    $bytes = [Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes($WorldsRoot.ToLowerInvariant()))
    $hash = [BitConverter]::ToString($bytes).Replace('-','').ToLowerInvariant()
    $Records = Join-Path $project "harness-data\libraries\$hash\$World"
  }
}
$state = if ($Initializing) { 'state.init.json' } else { 'state.json' }
$published = Test-Path -LiteralPath (Join-Path $workspace '.worldsplice\revisions.json') -PathType Leaf
if (!(Test-Path -LiteralPath $workspace -PathType Container) -or (!$Initializing -and !$published -and !(Test-Path -LiteralPath "$workspace\$state" -PathType Leaf))) { throw "Unknown workspace" }
$bin = Join-Path $project 'harness-data\bin'
New-Item -ItemType Directory -Force -Path $bin | Out-Null
$runner = Join-Path $bin 'WorkspaceRunner.exe'
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$source = Get-Item -LiteralPath (Join-Path $PSScriptRoot 'WorkspaceRunner.cs')
if (!(Test-Path -LiteralPath $runner) -or (Get-Item -LiteralPath $runner).LastWriteTimeUtc -lt $source.LastWriteTimeUtc) {
  & $compiler /nologo /platform:x64 "/out:$runner" $source.FullName
  if ($LASTEXITCODE) { throw "Cannot build Windows runner" }
}
# 用工作区路径的哈希标识 AppContainer，使同一世界复用权限配置。
$profile = [Convert]::ToBase64String([Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes($workspace.ToLowerInvariant()))).TrimEnd('=').Replace('+','-').Replace('/','_')
$sid = & $runner sid $profile
if ($LASTEXITCODE -or $sid -notmatch '^S-1-15-2-') { throw "Cannot create world AppContainer" }
# 只将指定访问权限授予当前世界的 AppContainer SID。
function Grant-WorldAccess($path, $rights) {
  $item = Get-Item -LiteralPath $path
  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Unexpected reparse point: $path" }
  & icacls.exe $path /grant "*${sid}:$rights" | Out-Null
  if ($LASTEXITCODE) { throw "Cannot grant world access: $path" }
}
# During initial setup the host has not created WORLD.md or the snapshot yet.
if ($Initializing) { Grant-WorldAccess $workspace '(OI)(CI)(RX)' }
else { Grant-WorldAccess $workspace '(RX)' }
# 存档只读，场景编辑通过世界事务提交。
foreach ($file in 'WORLD.md','AGENTS.md','state.md',$state) {
  if (Test-Path -LiteralPath "$workspace\$file") {
    $rights = if ($file -eq $state -or $file -eq 'state.md') { '(R)' } else { '(R,W)' }
    Grant-WorldAccess "$workspace\$file" $rights
  }
}
foreach ($folder in 'assets','game','output') {
  $path = Join-Path $workspace $folder
  New-Item -ItemType Directory -Force -Path $path | Out-Null
  Grant-WorldAccess $path '(OI)(CI)(M)'
}
# Keep existing legacy layouts usable without giving the AppContainer write access to the workspace root.
foreach ($folder in 'generators','scripts','snapshots','node_modules') {
  $path = Join-Path $workspace $folder
  if (Test-Path -LiteralPath $path -PathType Container) { Grant-WorldAccess $path '(OI)(CI)(M)' }
}

. (Join-Path $PSScriptRoot 'toolchain.ps1')
$key = Install-WorldToolchain $project $bin
Grant-WorldAccess "$bin\runtimes\$key" '(OI)(CI)(RX)'
$toolEnv = Join-Path $workspace '.world-env'
New-Item -ItemType Directory -Force -Path $toolEnv | Out-Null
Grant-WorldAccess $toolEnv '(OI)(CI)(M)'
foreach ($folder in 'tmp','cache','python') {
  New-Item -ItemType Directory -Force -Path (Join-Path $toolEnv $folder) | Out-Null
}
New-Item -ItemType Directory -Force -Path "$bin\profiles" | Out-Null
[IO.File]::WriteAllText("$bin\profiles\$profile.txt",$key)
# Probe the actual commands under the restricted runner without leaving files in the world.
$probeId = [guid]::NewGuid().ToString('N')
$scratch = ".world-env/tmp/$probeId"
$js = Join-Path $workspace "$scratch.cjs"
$py = Join-Path $workspace "$scratch.py"
$png = Join-Path $workspace "$scratch.png"
$json = Join-Path $workspace "$scratch.json"
try {
  [IO.File]::WriteAllText($js,"require('node:fs').writeFileSync('$scratch.json', JSON.stringify({node:process.versions.node}))")
  [IO.File]::WriteAllText($py,"from PIL import Image, __version__`nimport sys,json`np='$scratch.png'`nImage.new('RGB',(2,3)).save(p)`nassert Image.open(p).size==(2,3)`nf='$scratch.json'`nd=json.load(open(f)); d.update(python=sys.version.split()[0],pillow=__version__); json.dump(d,open(f,'w'))`n")
  Push-Location -LiteralPath $workspace
  try {
    $OutputEncoding = New-Object System.Text.UTF8Encoding($false)
    "node $scratch.cjs`nif (`$LASTEXITCODE) {exit `$LASTEXITCODE}`npython $scratch.py" | & $runner run $profile "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
    if ($LASTEXITCODE) { throw 'Sandbox toolchain smoke test failed' }
  } finally { Pop-Location }
  $versions = Get-Content -Raw -LiteralPath $json | ConvertFrom-Json
  if ($versions.python -ne '3.13.12' -or $versions.pillow -ne '12.2.0' -or !$versions.node) { throw 'Unexpected runtime versions' }
  $info = $Records
  New-Item -ItemType Directory -Force -Path $info | Out-Null
  [IO.File]::WriteAllText("$info\runtime.txt","Verified inside this world's AppContainer: Node $($versions.node), Python $($versions.python), Pillow $($versions.pillow). Run node game/tools/file.mjs or python game/tools/file.py via PowerShell. Put local Node dependencies beside their scripts and local Python dependencies in .world-env/python/. Write generated artifacts to assets/ or output/. No network installs.")
} finally {
  foreach ($file in $js,$py,$png,$json) { if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file -Force } }
}
