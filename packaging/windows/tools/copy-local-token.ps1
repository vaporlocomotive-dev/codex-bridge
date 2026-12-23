$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $root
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

function Resolve-RootPath([string]$Root, [string]$PathValue) {
    $trimmed = $PathValue.Trim()
    if ($trimmed -match '^(\\\\|//)' -or $trimmed -match '^[A-Za-z]:[\\/]') {
        return [System.IO.Path]::GetFullPath($trimmed)
    }
    if ($trimmed -match '^[\\/]') {
        $rootDrive = [System.IO.Path]::GetPathRoot($Root)
        $relative = $trimmed.TrimStart('\', '/')
        return [System.IO.Path]::GetFullPath((Join-Path $rootDrive $relative))
    }
    if ($trimmed -match '^([A-Za-z]):(?![\\/])') {
        $rootDrive = [System.IO.Path]::GetPathRoot($Root)
        $pathDrive = $Matches[1] + ':'
        if ($pathDrive.Equals($rootDrive.TrimEnd('\', '/'), [System.StringComparison]::OrdinalIgnoreCase)) {
            return [System.IO.Path]::GetFullPath((Join-Path $Root $trimmed.Substring(2)))
        }
        return [System.IO.Path]::GetFullPath($trimmed)
    }
    return [System.IO.Path]::GetFullPath((Join-Path $Root $trimmed))
}

$homeDirectory = Resolve-RootPath $root (Get-EnvValue "CODEX_BRIDGE_HOME" "CODEX_TRANSLATOR_HOME" $root)
$dataDirectory = Resolve-RootPath $homeDirectory (Get-EnvValue "CODEX_BRIDGE_DATA_DIR" "CODEX_TRANSLATOR_DATA_DIR" (Join-Path $homeDirectory "data"))
$tokenPath = Join-Path $dataDirectory "token.txt"
$token = (Get-EnvValue "CODEX_BRIDGE_TOKEN" "CODEX_TRANSLATOR_TOKEN" "").Trim()
if (-not $token -and (Test-Path -LiteralPath $tokenPath -PathType Leaf)) {
    $rawToken = Get-Content -LiteralPath $tokenPath -Raw
    if ($null -ne $rawToken) {
        $token = $rawToken.Trim()
    }
}
if (-not $token) {
    throw "로컬 API Key가 없습니다. 'Start Codex Bridge.cmd'를 먼저 한 번 실행하세요."
}

$token.Trim() | Set-Clipboard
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

Write-Host "Codex Bridge 로컬 API Key를 클립보드에 복사했습니다." -ForegroundColor Green
Write-Host "OpenAI 호환 Base URL: http://$($uriHost):$port/v1"
Write-Host "일부 프로그램은 주소에 /v1을 자동으로 붙이므로 그 경우 http://$($uriHost):$port 를 사용하세요."
Write-Host "API Key에는 복사한 값만 붙여넣고 'Bearer '는 붙이지 마세요."
Read-Host "Enter를 누르면 닫힙니다"
