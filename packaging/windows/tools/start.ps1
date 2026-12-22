$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $PSScriptRoot
$configFile = Join-Path $root "config.ps1"
if (Test-Path -LiteralPath $configFile -PathType Leaf) {
    . $configFile
}
$bridgeHomeEnv = $env:CODEX_BRIDGE_HOME
$legacyHomeEnv = $env:CODEX_TRANSLATOR_HOME
if (($null -ne $bridgeHomeEnv -and [string]::IsNullOrWhiteSpace($bridgeHomeEnv)) -or ($null -eq $bridgeHomeEnv -and [string]::IsNullOrWhiteSpace($legacyHomeEnv))) {
    $env:CODEX_BRIDGE_HOME = $root
}

function Get-EnvValue([string]$CurrentName, [string]$LegacyName, [string]$Fallback) {
    $current = [Environment]::GetEnvironmentVariable($CurrentName)
    if ($null -ne $current) {
        $trimmed = $current.Trim()
        if ($trimmed) { return $trimmed }
        return $Fallback
    }
    $legacy = [Environment]::GetEnvironmentVariable($LegacyName)
    if ($null -ne $legacy) {
        $trimmed = $legacy.Trim()
        if ($trimmed) { return $trimmed }
        return $Fallback
    }
    return $Fallback
}

$node = Join-Path $root "runtime\node.exe"
$codex = Join-Path $root "app\node_modules\@openai\codex\bin\codex.js"
$application = Join-Path $root "app\dist\src\main.js"
foreach ($required in @($node, $codex, $application)) {
    if (-not (Test-Path -LiteralPath $required -PathType Leaf)) {
        throw "The portable package is incomplete: $required"
    }
}

$previousErrorAction = $ErrorActionPreference
$ErrorActionPreference = "Continue"
try {
    & $node $codex login status *> $null
} finally {
    $ErrorActionPreference = $previousErrorAction
}
if ($LASTEXITCODE -ne 0) {
    Write-Host "Codex 로그인이 필요합니다. 브라우저 로그인 창을 엽니다." -ForegroundColor Yellow
    Write-Host "A Codex login is required. Opening the browser sign-in flow."
    & $node $codex login
    if ($LASTEXITCODE -ne 0) {
        throw "Codex login failed with exit code $LASTEXITCODE."
    }
}

Write-Host ""
Write-Host "Codex Bridge를 시작합니다." -ForegroundColor Green
Write-Host "이 창을 닫으면 로컬 API 서버도 종료됩니다. 종료하려면 Ctrl+C를 누르세요."
Write-Host "로컬 API Key는 'Copy Local API Key.cmd'로 복사할 수 있습니다."
$hostName = (Get-EnvValue "CODEX_BRIDGE_HOST" "CODEX_TRANSLATOR_HOST" "127.0.0.1").Trim().ToLowerInvariant()
if ($hostName -notin @("127.0.0.1", "::1", "localhost")) {
    throw "For safety, CODEX_BRIDGE_HOST must be a loopback address."
}
$uriHost = if ($hostName -eq "::1") { "[::1]" } else { $hostName }
$rawPort = (Get-EnvValue "CODEX_BRIDGE_PORT" "CODEX_TRANSLATOR_PORT" "8765").Trim()
$portNumber = 0
if (-not [int]::TryParse($rawPort, [ref]$portNumber) -or $portNumber -lt 1 -or $portNumber -gt 65535) {
    throw "CODEX_BRIDGE_PORT must be an integer between 1 and 65535."
}
$port = [string]$portNumber
Write-Host "OpenAI 호환 Base URL: http://$($uriHost):$port/v1"
Write-Host ""

Set-Location -LiteralPath $root
& $node $application
exit $LASTEXITCODE
