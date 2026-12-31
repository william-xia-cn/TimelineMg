# Exercise both channels in a temporary directory, never in the real install path.
param([switch]$OfflineRuntime)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot
$tmp = Join-Path ([IO.Path]::GetTempPath()) ('tw-local-' + [IO.Path]::GetRandomFileName())
$tools = Join-Path $tmp 'tools'
$build = Join-Path $tools 'package-local-unpacked.ps1'
$install = Join-Path $tools 'install-chrome-unpacked.ps1'
$target = Join-Path $tmp 'chrome/extension'
function Reject([string]$reason, [scriptblock]$action) {
    try { & $action | Out-Null }
    catch {
        if ($_.Exception.Message -notlike "*$reason*") { throw }
        return
    }
    throw "Expected refusal: $reason"
}
function Check-Runtime {
    if (!$OfflineRuntime) { return }
    $previous = $env:TIMEWHERE_UNPACKED
    try {
        $env:TIMEWHERE_UNPACKED = $target
        & node (Join-Path $PSScriptRoot 'google-sync-unpacked.cjs') --gateway-package
        if ($LASTEXITCODE) { throw 'Offline gateway runtime failed' }
    } finally { $env:TIMEWHERE_UNPACKED = $previous }
}
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
    New-Item -ItemType Directory -Path $tools | Out-Null
    Copy-Item -LiteralPath (Join-Path $root 'extension') -Destination $tmp -Recurse
    foreach ($name in 'package-local-unpacked.ps1','verify-unpacked-gateway.ps1') {
        Copy-Item -LiteralPath (Join-Path $root "tools/$name") -Destination $tools
    }
    # Redirect only the disposable copy. Never expose an install-path override in production.
    $source = [IO.File]::ReadAllText((Join-Path $root 'tools/install-chrome-unpacked.ps1'))
    $fixed = 'D:\Codex\ThmeWhere-Master\dist\chrome'
    if (!$source.Contains($fixed)) { throw 'Unexpected installer path' }
    $copy = $source.Replace($fixed, (Join-Path $tmp 'chrome').Replace("'", "''"))
    if ($copy.Contains($fixed)) { throw 'Installer redirection failed' }
    [IO.File]::WriteAllText($install, $copy)
    Reject 'requires -ControlledGateway' { & $build }
    Reject 'source manifest version' { & $build -Version '0.4.0' }
    Reject 'valid gateway lab ID' { & $build -ControlledGateway -IsolatedSyncId '' }
    $sync = Join-Path $tmp 'extension/shared/js/google-sync.js'
    $js = [IO.File]::ReadAllText($sync)
    [IO.File]::WriteAllText($sync, $js.Replace("ISOLATED_SYNC_ID = ''", "ISOLATED_SYNC_ID = 'test'"))
    Reject 'unbound sync module' { & $build -ControlledGateway }
    [IO.File]::WriteAllText($sync, $js)
    $json = Join-Path $tmp 'extension/manifest.json'
    $raw = [IO.File]::ReadAllText($json)
    $m = $raw | ConvertFrom-Json
    $m.host_permissions += 'https://wrong.invalid/sync/v1/*'
    [IO.File]::WriteAllText($json, ($m | ConvertTo-Json -Depth 32))
    Reject 'unpinned' { & $build -ControlledGateway }
    [IO.File]::WriteAllText($json, $raw)
    if (Get-ChildItem -LiteralPath (Join-Path $tmp 'dist') -Filter '*.zip') { throw 'Unexpected ZIP on refusal' }
    $lab = & $build -ControlledGateway -IsolatedSyncId ('a' * 32) | ConvertFrom-Json
    Reject 'gateway version' { & $install -Zip $lab.zip -Sha256 $lab.sha256 -AllowProductionSync }
    & $install -Zip $lab.zip -Sha256 $lab.sha256 | Out-Null
    $installed = Join-Path $target 'manifest.json'
    $before = (Get-FileHash -LiteralPath $installed).Hash
    Check-Runtime
    Move-Item -LiteralPath $lab.zip -Destination (Join-Path $tmp 'lab.zip')
    $prod = & $build -ControlledGateway -Version '0.4.1' | ConvertFrom-Json
    Reject 'gateway version' { & $install -Zip $prod.zip -Sha256 $prod.sha256 }
    Reject 'checksum mismatch' { & $install -Zip $prod.zip -Sha256 ('0' * 64) -AllowProductionSync }
    $folder = Join-Path $prod.stage 'extension'
    $file = Join-Path $folder 'manifest.json'
    $syncFile = Join-Path $folder 'shared/js/google-sync.js'
    $good = [IO.File]::ReadAllText($file)
    $cases = @('missing','duplicate','wrong','upload','old','binding')
    foreach ($case in $cases) {
        $m = $good | ConvertFrom-Json
        $pin = @($m.host_permissions -match '/sync/v1/')[0]
        $reason = 'gateway version'
        switch ($case) {
            'missing'   { $m.host_permissions = @($m.host_permissions -ne $pin) }
            'duplicate' { $m.host_permissions += $pin }
            'wrong'     { $m.host_permissions = @($m.host_permissions -ne $pin) + 'https://wrong.invalid/sync/v1/*' }
            'upload'    { $m.host_permissions += 'https://www.googleapis.com/upload/drive/v3/*' }
            'old'       { $m.version = '0.4.0' }
            'binding'   {
                $reason = 'gateway file binding'
                [IO.File]::WriteAllText($syncFile, $js.Replace("ISOLATED_SYNC_ID = ''", "ISOLATED_SYNC_ID = 'test'"))
            }
        }
        [IO.File]::WriteAllText($file, ($m | ConvertTo-Json -Depth 32))
        $zip = Join-Path $tmp "$case.zip"
        Compress-Archive -LiteralPath $folder -DestinationPath $zip
        Reject $reason { & $install -Zip $zip -Sha256 (Get-FileHash -LiteralPath $zip).Hash -AllowProductionSync }
        if ((Get-FileHash -LiteralPath $installed).Hash -ne $before) { throw "Existing install replaced: $case" }
    }
    & $install -Zip $prod.zip -Sha256 $prod.sha256 -AllowProductionSync | Out-Null
    if ([IO.File]::ReadAllText($installed) -cne $good) { throw 'Wrong installed package' }
    Check-Runtime
    'PASS: 5 build refusals, 9 install refusals, 2 controlled installs'
} finally {
    $resolved = (Resolve-Path -LiteralPath $tmp).Path
    if ($resolved -ne $tmp -or (Split-Path $resolved -Leaf) -notmatch '^tw-local-[a-z0-9]{8}\.[a-z0-9]{3}$') { throw 'Unexpected scratch path' }
    Remove-Item -LiteralPath $resolved -Recurse -Force
}
