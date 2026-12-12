# One-command setup for Windows PowerShell: .\setup.ps1
# Creates .env with a generated JWT_SECRET, asks for your Gemini key (hidden input), then starts everything.
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
  Write-Host 'Docker is not installed or not on PATH. Install Docker Desktop first: https://www.docker.com/products/docker-desktop' -ForegroundColor Red
  exit 1
}
docker info *> $null
if ($LASTEXITCODE -ne 0) {
  Write-Host 'Docker is installed but not running. Start Docker Desktop and run this script again.' -ForegroundColor Red
  exit 1
}

$envFile = Join-Path $PSScriptRoot '.env'
$lines = @()
if (Test-Path $envFile) { $lines = @(Get-Content $envFile) }

function Get-EnvValue($name) {
  foreach ($l in $lines) { if ($l -match "^\s*$name\s*=\s*(.+?)\s*$") { return $Matches[1] } }
  return $null
}

$secret = Get-EnvValue 'JWT_SECRET'
if (-not $secret -or $secret.Length -lt 32) {
  $bytes = New-Object byte[] 32
  [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $secret = ($bytes | ForEach-Object { $_.ToString('x2') }) -join ''
  $lines = @($lines | Where-Object { $_ -notmatch '^\s*JWT_SECRET\s*=' }) + "JWT_SECRET=$secret"
  Write-Host 'Generated a new JWT_SECRET.'
}

$key = Get-EnvValue 'GEMINI_API_KEY'
if (-not $key) {
  Write-Host 'A free Gemini API key is needed (no card): https://aistudio.google.com/apikey'
  $secure = Read-Host 'Paste your Gemini API key (input hidden, Enter to skip)' -AsSecureString
  $key = [System.Net.NetworkCredential]::new('', $secure).Password
  if ($key) {
    $lines = @($lines | Where-Object { $_ -notmatch '^\s*GEMINI_API_KEY\s*=' }) + "GEMINI_API_KEY=$key"
  } else {
    Write-Host 'No key given: the app will start but cannot index documents or answer questions.' -ForegroundColor Yellow
  }
}

Set-Content -Path $envFile -Value $lines -Encoding ascii

Write-Host 'Starting DocuChat (the first build takes a few minutes). Open http://localhost:3000 when it is ready. Ctrl+C stops it.'
docker compose --profile app up --build
