# Both the staged build and the extracted ZIP must match exactly one channel.
param([Parameter(Mandatory)][string]$Folder, [switch]$Production)
$ErrorActionPreference = 'Stop'
$manifest = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $Folder 'manifest.json') | ConvertFrom-Json
if ($Production) {
    $name = 'TimeWhere - Gateway Test'
    $pin = 'https://timewhere-cloud-mcp-541406150907.asia-east1.run.app/sync/v1/*'
    $binding = ''
} else {
    $name = 'TimeWhere - Gateway Isolated'
    $pin = 'https://timewhere-sync-041-541406150907.asia-east1.run.app/sync/v1/*'
    $binding = '[0-9a-f]{32}'
}
$hosts = $manifest.host_permissions
$pins = @($hosts | Where-Object { $_ -match '/sync/v1/' })
if ($manifest.version -cne '0.4.1' -or $manifest.name -cne $name -or
    $pins.Count -ne 1 -or $pins[0] -cne $pin -or ($hosts -match '/upload/')) {
    throw 'Unexpected unpacked gateway version, channel or host permissions'
}
$sync = [IO.File]::ReadAllText((Join-Path $Folder 'shared/js/google-sync.js'))
if ([regex]::Matches($sync, '\bconst\s+ISOLATED_SYNC_ID\b').Count -ne 1 -or
    $sync -cnotmatch "(?m)^[ \t]*const ISOLATED_SYNC_ID = '$binding';[ \t]*\r?$") {
    throw 'Unexpected gateway file binding'
}
