param(
    [string]$Version,
    [string]$CwsOAuthClientId = "541406150907-u6pvenpfdpgfmgnv8h9f126l4hc4oru9.apps.googleusercontent.com",
    [switch]$ControlledGateway,
    [switch]$ReviewRevision1
)

$ErrorActionPreference = "Stop"

$repoRoot = Resolve-Path (Join-Path $PSScriptRoot "..")
$extensionRoot = Join-Path $repoRoot "extension"
$distRoot = Join-Path $repoRoot "dist"
$tmpRoot = Join-Path $repoRoot ".tmp"

if (-not (Test-Path -LiteralPath $extensionRoot)) {
    throw "Missing extension directory: $extensionRoot"
}

$sourceManifest = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $extensionRoot "manifest.json") | ConvertFrom-Json
if (!$Version) { $Version = $sourceManifest.version }
if ($Version -cne $sourceManifest.version -or $Version -notmatch '^\d+(\.\d+){1,3}$') {
    throw "Expected the source manifest version"
}
if ($Version -eq '0.4.1' -and !$ControlledGateway) {
    throw "0.4.1 requires -ControlledGateway; refusing a direct-write store build"
}
if ($ControlledGateway -and $Version -ne '0.4.1') { throw "Unsupported controlled version" }
if ($ReviewRevision1 -and !$ControlledGateway) { throw "Review revision requires -ControlledGateway" }
$storeVersion = if ($ReviewRevision1) { '0.4.1.1' } else { $Version }

New-Item -ItemType Directory -Force -Path $distRoot | Out-Null
New-Item -ItemType Directory -Force -Path $tmpRoot | Out-Null

$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$stage = Join-Path $tmpRoot ('cws-' + [IO.Path]::GetRandomFileName())
$zipPath = Join-Path $distRoot "TimeWhere-$storeVersion-private-cws-sanitized-$stamp.zip"

if ((Test-Path -LiteralPath $stage) -or (Test-Path -LiteralPath $zipPath)) {
    throw "Store package already exists for this timestamp"
}

Copy-Item -Path $extensionRoot -Destination $stage -Recurse

$manifestPath = Join-Path $stage "manifest.json"
$manifest = Get-Content -Raw -Encoding UTF8 -Path $manifestPath | ConvertFrom-Json
if ($manifest.version -cne $Version) { throw "Version changed while staging" }
$manifest.version = $storeVersion
if ($ControlledGateway) {
    $sync = [IO.File]::ReadAllText((Join-Path $stage 'shared/js/google-sync.js'))
    if ($manifest.name -cne 'TimeWhere' -or ($manifest.host_permissions -match '/sync/v1/') -or
        !$sync.Contains("const ISOLATED_SYNC_ID = '';")) {
        throw "Expected unpinned source without an isolated lab binding"
    }
    $manifest.host_permissions = @($manifest.host_permissions | Where-Object { $_ -notlike 'https://www.googleapis.com/upload/*' })
    $manifest.host_permissions += 'https://timewhere-cloud-mcp-541406150907.asia-east1.run.app/sync/v1/*'
}
$manifest.oauth2.client_id = $CwsOAuthClientId
if ($manifest.PSObject.Properties.Name -contains "key") {
    $manifest.PSObject.Properties.Remove("key")
}
if ($manifest.host_permissions) {
    $manifest.host_permissions = @($manifest.host_permissions | Where-Object {
        $_ -ne "ws://127.0.0.1/*" -and $_ -ne "ws://localhost/*"
    })
}
$manifestJson = $manifest | ConvertTo-Json -Depth 20
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($manifestPath, $manifestJson, $utf8NoBom)

$desktopBridgePath = Join-Path $stage "pages\desktop-bridge"
if (Test-Path -LiteralPath $desktopBridgePath) {
    Remove-Item -LiteralPath $desktopBridgePath -Recurse -Force
}

Compress-Archive -Path (Join-Path $stage "*") -DestinationPath $zipPath
$sha256 = [System.Security.Cryptography.SHA256]::Create()
$stream = [System.IO.File]::OpenRead($zipPath)
try {
    $hashBytes = $sha256.ComputeHash($stream)
    $hash = -join ($hashBytes | ForEach-Object { $_.ToString("X2") })
} finally {
    $stream.Dispose()
    $sha256.Dispose()
}

$result = [pscustomobject]@{
    version = $storeVersion
    zip = $zipPath
    sha256 = $hash
    cws_oauth_client_id = $CwsOAuthClientId
    source = $extensionRoot
    stage = $stage
}

$result | ConvertTo-Json -Compress
