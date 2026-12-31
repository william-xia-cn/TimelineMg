# Keep this script ASCII for Windows PowerShell 5.1. Production requires explicit opt-in.
param(
    [Parameter(Mandatory)][string]$Zip,
    [Parameter(Mandatory)][ValidatePattern('^[0-9a-fA-F]{64}$')][string]$Sha256,
    [switch]$AllowProductionSync
)
$ErrorActionPreference = 'Stop'
$base = 'D:\Codex\ThmeWhere-Master\dist\chrome'
$target = Join-Path $base 'extension'
$archive = (Resolve-Path -LiteralPath $Zip).Path
if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $Sha256) {
    throw 'Archive checksum mismatch'
}
foreach ($path in @((Split-Path $base), $base, $target)) {
    if ((Test-Path -LiteralPath $path) -and ((Get-Item -LiteralPath $path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "Unexpected linked path: $path"
    }
}
function Get-VerifiedManifest([string]$Folder) {
    $manifest = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $Folder 'manifest.json') | ConvertFrom-Json
    if (!$manifest.key -or $manifest.manifest_version -ne 3 -or $manifest.name -cnotmatch '^TimeWhere( - .+)?$') {
        throw 'Expected a TimeWhere unpacked extension'
    }
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $bytes = $sha.ComputeHash([Convert]::FromBase64String($manifest.key)) }
    finally { $sha.Dispose() }
    $id = -join ($bytes[0..15] | ForEach-Object { [char](97 + ($_ -shr 4)); [char](97 + ($_ -band 15)) })
    if ($id -cne 'ogdjmelmfkfahppahhkkggdejjainbnd') { throw 'Unexpected unpacked extension identity' }
    return $manifest
}
$previous = if (Test-Path -LiteralPath $target) { Get-VerifiedManifest $target }
$stage = Join-Path $base ('.install-' + [guid]::NewGuid().ToString('N'))
$next = Join-Path $stage 'extension'
Expand-Archive -LiteralPath $archive -DestinationPath $stage
$manifest = Get-VerifiedManifest $next
& (Join-Path $PSScriptRoot 'verify-unpacked-gateway.ps1') -Folder $next -Production:$AllowProductionSync
if ($previous -and $manifest.key -cne $previous.key) { throw 'Extension identity changed' }
if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $Sha256) { throw 'Archive changed' }

# Swap on the same volume; keep the previous installation intact.
$backup = Join-Path $stage 'previous'
if ($previous) { Move-Item -LiteralPath $target -Destination $backup }
try {
    [IO.Directory]::Move($next, $target)
} catch {
    if ($previous -and !(Test-Path -LiteralPath $target)) { [IO.Directory]::Move($backup, $target) }
    throw
}
if (!$previous) { [IO.Directory]::Delete($stage) }
[pscustomobject]@{ install = $target; version = $manifest.version; sha256 = $Sha256 }
