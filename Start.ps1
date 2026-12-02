[CmdletBinding()]
param(
    [ValidateRange(1, 65535)]
    [int] $Port = 8000,
    [string] $BindAddress = '127.0.0.1'
)

$ErrorActionPreference = 'Stop'
$venvPython = Join-Path $PSScriptRoot '.venv/Scripts/python.exe'
if (-not $IsWindows -and $PSVersionTable.PSEdition -eq 'Core') {
    $venvPython = Join-Path $PSScriptRoot '.venv/bin/python'
}
if (-not (Test-Path -LiteralPath $venvPython)) {
    throw 'Run Install.ps1 first.'
}

Push-Location -LiteralPath $PSScriptRoot
try {
    & $venvPython -m uvicorn backend.app:app --host $BindAddress --port $Port
    if ($LASTEXITCODE -ne 0) {
        throw "Uvicorn exited with code $LASTEXITCODE."
    }
}
finally {
    Pop-Location
}
