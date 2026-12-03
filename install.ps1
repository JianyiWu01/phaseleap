param(
    [string]$Client = 'all',
    [switch]$DryRun,
    [switch]$Uninstall,
    [string]$HomeDir = '',
    [string]$Config = '',
    [string]$Lang = ''
)

$ErrorActionPreference = 'Stop'

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Error 'Node.js (v18+) is required. Please install Node.js and retry.'
    exit 1
}

$scriptRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$coreScript = Join-Path $scriptRoot 'scripts\install-core.mjs'

# -Client accepts "all" or a comma list such as "claude,codex"; install-core.mjs validates it.
$nodeArgs = @($coreScript, '--client', $Client)
if ($DryRun) { $nodeArgs += '--dry-run' }
if ($Uninstall) { $nodeArgs += '--uninstall' }
if ($HomeDir) { $nodeArgs += @('--home', $HomeDir) }
if ($Config) { $nodeArgs += @('--config', $Config) }
if ($Lang) { $nodeArgs += @('--lang', $Lang) }

& node @nodeArgs
exit $LASTEXITCODE
