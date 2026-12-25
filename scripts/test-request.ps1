$ErrorActionPreference = "Stop"
try {
    [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
} catch {}

$root = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $root
$configFile = Join-Path $root "config.ps1"
if (Test-Path -LiteralPath $configFile -PathType Leaf) {
    . $configFile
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

$hostName = (Get-EnvValue "CODEX_BRIDGE_HOST" "CODEX_TRANSLATOR_HOST" "127.0.0.1").Trim().ToLowerInvariant()
if ($hostName -notin @("127.0.0.1", "::1", "localhost")) {
    throw "Refusing to send local bearer token to non-loopback host: $hostName"
}
$uriHost = if ($hostName -eq "::1") { "[::1]" } else { $hostName }
$rawPort = (Get-EnvValue "CODEX_BRIDGE_PORT" "CODEX_TRANSLATOR_PORT" "8765").Trim()
$portNumber = 0
if (-not [int]::TryParse($rawPort, [ref]$portNumber) -or $portNumber -lt 1 -or $portNumber -gt 65535) {
    throw "Invalid port: $rawPort"
}
$port = [string]$portNumber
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

$noAuth = (Get-EnvValue "CODEX_BRIDGE_NO_AUTH" "CODEX_TRANSLATOR_NO_AUTH" "false").ToLowerInvariant()
$noAuthEnabled = $false
if ($noAuth -in @("1", "true", "yes", "on")) {
    $noAuthEnabled = $true
} elseif ($noAuth -in @("0", "false", "no", "off")) {
    $noAuthEnabled = $false
} else {
    throw "CODEX_BRIDGE_NO_AUTH must be a boolean"
}

$headers = @{}
if ($token) {
    $headers.Authorization = "Bearer $token"
} elseif (-not $noAuthEnabled) {
    throw "No local bearer token was found. Start Codex Bridge once before running this test."
}

$baseUri = "http://$($uriHost):$port"
$modelList = Invoke-RestMethod -Method Get -Uri "$baseUri/v1/models" -Headers $headers -MaximumRedirection 0
$availableModels = @($modelList.data)
if ($availableModels.Count -eq 0) {
    throw "No GPT-5.6 model is available for the current Codex account."
}
$configuredModel = Get-EnvValue "CODEX_BRIDGE_MODEL" "CODEX_TRANSLATOR_MODEL" ""
$defaultModel = $availableModels | Where-Object { $_.is_default } | Select-Object -First 1
$model = if ($configuredModel -and $configuredModel -notin @("codex-bridge", "codex-translator")) {
    $configuredModel
} elseif ($defaultModel) {
    $defaultModel.id
} else {
    $availableModels[0].id
}
Write-Host "Testing model: $model"

function Invoke-JsonPost([string]$Path, [hashtable]$Payload) {
    $body = $Payload | ConvertTo-Json -Depth 10 -Compress
    Invoke-RestMethod -Method Post -Uri "$baseUri$Path" -Headers $headers -ContentType "application/json; charset=utf-8" -Body ([Text.Encoding]::UTF8.GetBytes($body)) -MaximumRedirection 0
}

Write-Host "Chat Completions:"
$result = Invoke-JsonPost "/v1/chat/completions" @{
    model = $model
    messages = @(@{ role = "user"; content = "Reply with exactly: bridge-ok" })
}
Write-Host ($result | ConvertTo-Json -Depth 10)

Write-Host "Responses:"
$result = Invoke-JsonPost "/v1/responses" @{
    model = $model
    input = "Reply with exactly: responses-ok"
}
Write-Host ($result | ConvertTo-Json -Depth 10)

Write-Host "Optional translation helper:"
$result = Invoke-JsonPost "/translate" @{
    model = $model
    text = "Hello."
    source = "en"
    target = "ko"
}
Write-Host ($result | ConvertTo-Json -Depth 10)
