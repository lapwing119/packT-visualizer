[CmdletBinding()]
param(
    [string] $PythonCommand = 'python',
    [switch] $WithTests
)

$ErrorActionPreference = 'Stop'
$packviumSha = '0e3cc1e778d4575bdd5b11a7a1dbf4dec63fc0dc'
$packviumSource = Join-Path $PSScriptRoot 'upstream/packvium'
$environmentPath = Join-Path $PSScriptRoot '.venv'
$venvPython = Join-Path $environmentPath 'Scripts/python.exe'
if (-not $IsWindows -and $PSVersionTable.PSEdition -eq 'Core') {
    $venvPython = Join-Path $environmentPath 'bin/python'
}

function Invoke-Checked {
    param([string] $Program, [string[]] $Arguments)
    & $Program @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw "$Program exited with code $LASTEXITCODE."
    }
}

if (-not (Test-Path -LiteralPath (Join-Path $packviumSource '.git'))) {
    throw "Packvium checkout is missing at $packviumSource. Restore the pinned checkout as described in README.md."
}
$actualSha = & git -C $packviumSource rev-parse HEAD
if ($LASTEXITCODE -ne 0 -or $actualSha -ne $packviumSha) {
    throw "Packvium must be checked out at $packviumSha."
}
& git -C $packviumSource diff --quiet HEAD --
if ($LASTEXITCODE -ne 0) {
    throw 'The Packvium checkout contains changes to tracked files. Restore the pinned checkout before installing.'
}

if (-not (Test-Path -LiteralPath $venvPython)) {
    Invoke-Checked $PythonCommand @('-m', 'venv', $environmentPath)
}
& $venvPython -c 'import sys; sys.exit(sys.version_info < (3, 12))'
if ($LASTEXITCODE -ne 0) {
    throw 'Python 3.12 or newer is required.'
}
Invoke-Checked $venvPython @('--version')
$requirementsFile = if ($WithTests) { 'requirements-dev.txt' } else { 'requirements.txt' }
Invoke-Checked $venvPython @('-m', 'pip', 'install', '--disable-pip-version-check', '--only-binary=:all:', '-r', (Join-Path $PSScriptRoot 'requirements-build.txt'), '-r', (Join-Path $PSScriptRoot $requirementsFile))
Invoke-Checked $venvPython @('-m', 'pip', 'install', '--disable-pip-version-check', '--no-build-isolation', '--no-deps', $packviumSource)
Invoke-Checked $venvPython @('-m', 'pip', 'check', '--disable-pip-version-check')
Write-Host 'Installation complete. Run Start.ps1 from this folder.'
