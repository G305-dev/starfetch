# Starfetch Admin A6/A7 - thin wrapper: runs a6a7-local.ps1 -Stage integration with the same parameters (see that file).
& (Join-Path $PSScriptRoot 'a6a7-local.ps1') -Stage integration @args
exit $LASTEXITCODE
