param([switch]$Full, [string]$Levels)

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path "$PSScriptRoot/..").Path
Push-Location $root
try {
    $compose = docker compose config --format json
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    $network = ($compose | ConvertFrom-Json).networks.default.name
    $options = @()
    if ($Full) { $options += '--full' }
    if ($Levels) { $options += '--levels', $Levels }
    docker run --rm --network $network -p 4000:4000 --mount "type=bind,source=$root,target=/workspace" node:22-alpine sh /workspace/scripts/check-in-docker.sh @options
    exit $LASTEXITCODE
} finally {
    Pop-Location
}
