param([Parameter(Mandatory=$true)][string]$Zip)
$ErrorActionPreference = 'Stop'
$Zip = (Resolve-Path -LiteralPath $Zip).Path
$name = Split-Path $Zip -Leaf
if ((Get-Content -LiteralPath "$Zip.sha256") -ne ((Get-FileHash -LiteralPath $Zip).Hash + "  $name")) { throw 'SHA256 mismatch' }
# Inspect contents before extraction. The falling-ball sample owns the only world revision.
Add-Type -AssemblyName System.IO.Compression.FileSystem
$archive = [IO.Compression.ZipFile]::OpenRead($Zip)
try {
  if (!$archive.GetEntry("WorldSplice.exe")) { throw "Missing root executable" }
  $skill = 'resources/runtime/WorldAgent/skills/reference-to-world'
  $paths = $archive.Entries.FullName.Replace('\','/')
  foreach ($required in 'SKILL.md','calibrated-comparison.md','extension.ts','scripts/frames.mjs','scripts/score.mjs','node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe') {
    if ($paths -notcontains "$skill/$required") { throw "Missing reference-to-world component: $required" }
  }
  foreach ($entry in $archive.Entries) {
    $path = $entry.FullName.Replace('\','/') -replace '^\./',''
    if ($path -match '(^/|:|(^|/)\.\.(/|$))' -or $path -match '(^|/)(\.git|\.pi|\.codex|\.claude|\.scratch|harness-data|recent-worlds.json|auth.json|\.env)(/|$)' -or $path -match '^resources/runtime/worlds/' -or ($path -match '(^|/)\.worldsplice/' -and $path -notmatch '^resources/runtime/sample/')) { throw "Unexpected path $path" }
  }
} finally { $archive.Dispose() }
$tmp = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
$folder = Join-Path $tmp ('WS test ' + [guid]::NewGuid().ToString('N').Substring(0,10))
New-Item -Type Directory -Path $folder | Out-Null
$env:WORLDSPLICE_TEST_PACKAGE=$folder
try {
  [IO.Compression.ZipFile]::ExtractToDirectory($Zip,$folder)
  . (Join-Path $PSScriptRoot '..\..\WorldAgent\pi\packages\coding-agent\resources\toolchains\windows.ps1')
  Get-WorldArchives (Join-Path $folder 'resources\runtime\toolchain') -Bundled | Out-Null
  node (Join-Path $PSScriptRoot '..\test\desktop-login.mjs')
  if ($LASTEXITCODE) { throw 'Portable login test failed' }
  node (Join-Path $PSScriptRoot '..\test\desktop-first-world.mjs')
  if ($LASTEXITCODE) { throw 'Portable first-world test failed' }
} finally {
  Remove-Item Env:WORLDSPLICE_TEST_PACKAGE
  if ((Resolve-Path -LiteralPath $folder).Path -ne $folder -or !$folder.StartsWith($tmp) -or (Get-Item -LiteralPath $folder).LinkType) { throw 'Unexpected test folder' }
  Remove-Item -LiteralPath $folder -Force -Recurse
}
