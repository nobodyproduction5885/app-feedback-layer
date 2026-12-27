[CmdletBinding()]
param(
    [switch]$Demo,
    [switch]$NoOpen,
    [int]$Port = 3178,
    [string]$DataDir
)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$Node = (Get-Command node -ErrorAction Stop).Source
$VersionText = & $Node --version
$VersionParts = ($VersionText -replace '^v','').Split('.')
$Major = [int]$VersionParts[0]
$Minor = [int]$VersionParts[1]
if (($Major -lt 22) -or (($Major -eq 22) -and ($Minor -lt 5))) {
    throw "Feedback Layer requires Node.js 22.5 or newer. Found $VersionText."
}

$Args = @('--no-warnings', (Join-Path $Root 'src\server\index.mjs'), "--port=$Port")
if ($Demo) {
    $Args += '--demo'
    if (-not $DataDir) { $DataDir = Join-Path $Root '.runtime\demo' }
}
if (-not $NoOpen) { $Args += '--open' }
if ($DataDir) { $Args += "--data-dir=$DataDir" }

& $Node @Args
exit $LASTEXITCODE
