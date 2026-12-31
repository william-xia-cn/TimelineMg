# 在临时目录验证商店打包；可选运行离线 Chromium，不加载到用户配置、不发布。
param([switch]$OfflineRuntime)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot
$tmp = Join-Path ([IO.Path]::GetTempPath()) ('tw-cws-' + [IO.Path]::GetRandomFileName())
$tools = Join-Path $tmp 'tools'
$script = Join-Path $tools 'package-cws.ps1'
function Expect-Rejection([string]$reason, [scriptblock]$action) {
    try { & $action | Out-Null }
    catch {
        if ($_.Exception.Message -notlike "*$reason*") { throw }
        return
    }
    throw "Expected refusal: $reason"
}
function Read-Entry([string]$name) {
    $entry = $archive.Entries | Where-Object { $_.FullName.Replace('\','/') -ceq $name }
    if (@($entry).Count -ne 1) { throw "Expected exactly one $name" }
    $reader = [IO.StreamReader]::new($entry.Open())
    try { $reader.ReadToEnd() } finally { $reader.Dispose() }
}
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
    New-Item -ItemType Directory -Path $tools | Out-Null
    Copy-Item -LiteralPath (Join-Path $root 'tools/package-cws.ps1') -Destination $script
    Copy-Item -LiteralPath (Join-Path $root 'extension') -Destination $tmp -Recurse
    $manifestPath = Join-Path $tmp 'extension/manifest.json'
    $src = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
    Expect-Rejection 'requires -ControlledGateway' { & $script }
    Expect-Rejection 'source manifest version' { & $script -Version '0.4.0' }
    $syncPath = Join-Path $tmp 'extension/shared/js/google-sync.js'
    $sync = [IO.File]::ReadAllText($syncPath)
    [IO.File]::WriteAllText($syncPath,$sync.Replace("const ISOLATED_SYNC_ID = '';", "const ISOLATED_SYNC_ID = 'test';"))
    Expect-Rejection 'without an isolated lab binding' { & $script -ControlledGateway }
    [IO.File]::WriteAllText($syncPath,$sync)
    if (Get-ChildItem -LiteralPath (Join-Path $tmp 'dist') -Filter '*.zip') { throw 'Unexpected output on refusal' }
    $result = & $script -ControlledGateway -ReviewRevision1 | ConvertFrom-Json
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $archive = [IO.Compression.ZipFile]::OpenRead($result.zip)
    try {
        $m = Read-Entry 'manifest.json' | ConvertFrom-Json
        $pins = @($m.host_permissions | Where-Object { $_ -match '/sync/v1/' })
        if ($src.version -cne '0.4.1' -or $m.version -cne '0.4.1.1' -or $result.version -cne $m.version -or
            $m.name -cne 'TimeWhere' -or $m.key -or
            $pins.Count -ne 1 -or $pins[0] -cne 'https://timewhere-cloud-mcp-541406150907.asia-east1.run.app/sync/v1/*' -or
            ($m.host_permissions -match 'localhost|127\.0\.0\.1|/upload/|timewhere-sync-041') -or
            ($archive.Entries.FullName -match 'desktop-bridge') -or
            $m.oauth2.client_id -eq $src.oauth2.client_id -or $m.oauth2.client_id -ne $result.cws_oauth_client_id -or
            ($m.oauth2.scopes -join ' ') -ne 'https://www.googleapis.com/auth/drive.appdata' -or
            (Read-Entry 'shared/js/google-sync.js') -cne $sync -or
            (Read-Entry 'shared/js/sync-runtime-service.js') -cne [IO.File]::ReadAllText((Join-Path $root 'extension/shared/js/sync-runtime-service.js'))) { throw 'Unexpected store content' }
        'PASS: refused direct write, mismatched version and lab; store archive has one production pin and unchanged scope'
    } finally { $archive.Dispose() }
    if ($OfflineRuntime) {
        $candidate = Join-Path $tmp 'runtime'
        Expand-Archive -LiteralPath $result.zip -DestinationPath $candidate
        & node (Join-Path $PSScriptRoot 'google-sync-cws-runtime.cjs') $candidate
        if ($LASTEXITCODE -ne 0) { throw 'Offline store runtime check failed' }
    }
} finally {
    $resolved = (Resolve-Path -LiteralPath $tmp).Path
    if ($resolved -ne $tmp -or (Split-Path $resolved -Leaf) -notmatch '^tw-cws-[a-z0-9]{8}\.[a-z0-9]{3}$') { throw 'Unexpected scratch path' }
    Remove-Item -LiteralPath $resolved -Recurse -Force
}
