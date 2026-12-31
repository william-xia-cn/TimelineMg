param(
    [string]$Version,
    [switch]$ControlledGateway,
    [string]$IsolatedSyncId,
    [string]$ExpectedExtensionId = "ogdjmelmfkfahppahhkkggdejjainbnd",
    [string]$ExpectedOAuthClientId = "541406150907-rj6d6npl4dnoqcfiaol68tqh8chbpdpg.apps.googleusercontent.com"
)

$ErrorActionPreference = "Stop"
if ($PSBoundParameters.ContainsKey('IsolatedSyncId') -and (!$ControlledGateway -or $IsolatedSyncId -cnotmatch '^[a-f0-9]{32}\z')) {
    throw "An isolated build requires a valid gateway lab ID"
}

function Get-ExtensionIdFromManifestKey {
    param([string]$ManifestKey)

    $bytes = [Convert]::FromBase64String($ManifestKey)
    $sha256 = [System.Security.Cryptography.SHA256]::Create()
    try {
        $hash = $sha256.ComputeHash($bytes)
    } finally {
        $sha256.Dispose()
    }

    $chars = New-Object System.Collections.Generic.List[string]
    for ($i = 0; $i -lt 16; $i++) {
        $hex = $hash[$i].ToString("x2")
        foreach ($char in $hex.ToCharArray()) {
            $value = [Convert]::ToInt32([string]$char, 16)
            $chars.Add([char]([int][char]'a' + $value))
        }
    }
    return -join $chars
}

function Get-Sha256Hex {
    param([string]$Path)

    $sha256 = [System.Security.Cryptography.SHA256]::Create()
    $stream = [System.IO.File]::OpenRead($Path)
    try {
        $hashBytes = $sha256.ComputeHash($stream)
        return -join ($hashBytes | ForEach-Object { $_.ToString("X2") })
    } finally {
        $stream.Dispose()
        $sha256.Dispose()
    }
}

$repoRoot = Resolve-Path (Join-Path $PSScriptRoot "..")
$extensionRoot = Join-Path $repoRoot "extension"
$distRoot = Join-Path $repoRoot "dist"
$tmpRoot = Join-Path $repoRoot ".tmp"

if (-not (Test-Path -LiteralPath $extensionRoot)) {
    throw "Missing extension directory: $extensionRoot"
}

$source = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $extensionRoot 'manifest.json') | ConvertFrom-Json
if (!$Version) { $Version = $source.version }
if ($Version -cne $source.version -or $Version -notmatch '^\d+(\.\d+){1,3}\z') {
    throw 'Expected the source manifest version'
}
if ($Version -eq '0.4.1' -and !$ControlledGateway) {
    throw '0.4.1 requires -ControlledGateway; refusing a direct-write unpacked build'
}
if ($ControlledGateway -and $Version -ne '0.4.1') { throw 'Unsupported controlled version' }

New-Item -ItemType Directory -Force -Path $distRoot | Out-Null
New-Item -ItemType Directory -Force -Path $tmpRoot | Out-Null

$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$variant = if ($ControlledGateway) { "gateway-local-unpacked" } else { "local-unpacked" }
$stage = Join-Path $tmpRoot ($variant + '-' + [IO.Path]::GetRandomFileName())
$stageExtension = Join-Path $stage "extension"
$zipPath = Join-Path $distRoot "TimeWhere-$Version-$variant-$stamp.zip"

if ((Test-Path -LiteralPath $stage) -or (Test-Path -LiteralPath $zipPath)) {
    throw 'Unpacked package already exists for this timestamp'
}

New-Item -ItemType Directory -Force -Path $stage | Out-Null
Copy-Item -Path $extensionRoot -Destination $stageExtension -Recurse

$manifestPath = Join-Path $stageExtension "manifest.json"
$manifest = Get-Content -Raw -Encoding UTF8 -Path $manifestPath | ConvertFrom-Json
if ($manifest.version -ne $Version) {
    throw "Manifest version mismatch. Expected $Version, got $($manifest.version)"
}
if (-not ($manifest.PSObject.Properties.Name -contains "key")) {
    throw "Local unpacked bundle requires manifest.key for fixed extension ID"
}
if ($manifest.oauth2.client_id -ne $ExpectedOAuthClientId) {
    throw "Local unpacked bundle requires development OAuth client ID"
}

$actualExtensionId = Get-ExtensionIdFromManifestKey $manifest.key
if ($actualExtensionId -ne $ExpectedExtensionId) {
    throw "manifest.key derives $actualExtensionId, expected $ExpectedExtensionId"
}

if ($ControlledGateway) {
    if ($manifest.name -cne 'TimeWhere' -or ($manifest.host_permissions -match '/sync/v1/')) {
        throw "Expected an unpinned 0.4.1 source manifest"
    }
    $manifest.host_permissions = @($manifest.host_permissions | Where-Object { $_ -notlike 'https://www.googleapis.com/upload/*' })
    $syncFile = Join-Path $stageExtension 'shared/js/google-sync.js'
    $js = [IO.File]::ReadAllText($syncFile)
    $marker = "const ISOLATED_SYNC_ID = '';"
    if (!$js.Contains($marker)) { throw 'Expected an unbound sync module' }
    if ($IsolatedSyncId) {
        $manifest.host_permissions += 'https://timewhere-sync-041-541406150907.asia-east1.run.app/sync/v1/*'
        $manifest.name = 'TimeWhere - Gateway Isolated'
        [IO.File]::WriteAllText($syncFile, $js.Replace($marker,"const ISOLATED_SYNC_ID = '$IsolatedSyncId';"), [Text.UTF8Encoding]::new($false))
    } else {
        $manifest.host_permissions += 'https://timewhere-cloud-mcp-541406150907.asia-east1.run.app/sync/v1/*'
        $manifest.name = 'TimeWhere - Gateway Test'
    }
    [IO.File]::WriteAllText($manifestPath, ($manifest | ConvertTo-Json -Depth 32), [Text.UTF8Encoding]::new($false))
    & (Join-Path $PSScriptRoot 'verify-unpacked-gateway.ps1') -Folder $stageExtension -Production:(!$IsolatedSyncId)
}

Compress-Archive -Path $stageExtension -DestinationPath $zipPath
$hash = Get-Sha256Hex $zipPath

$result = [pscustomobject]@{
    version = $Version
    zip = $zipPath
    sha256 = $hash
    expected_extension_id = $ExpectedExtensionId
    oauth_client_id = $ExpectedOAuthClientId
    install_folder_in_zip = "extension"
    source = $extensionRoot
    stage = $stage
}

$result | ConvertTo-Json -Compress
