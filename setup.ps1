# One-command setup for Windows PowerShell: .\setup.ps1
# Creates .env with a generated JWT_SECRET, asks for your Gemini key (hidden input), then starts everything.
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

function Find-Docker {
  if (Get-Command docker -ErrorAction SilentlyContinue) { return $true }
  $bin = Join-Path $env:ProgramFiles 'Docker\Docker\resources\bin'
  if (Test-Path (Join-Path $bin 'docker.exe')) { $env:Path += ";$bin"; return $true }
  return $false
}

if (-not (Find-Docker)) {
  Write-Host 'Docker is not installed. Installing Docker Desktop with winget (Windows may show one admin prompt)...'
  if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
    Write-Host 'winget is not available. Install Docker Desktop manually: https://www.docker.com/products/docker-desktop' -ForegroundColor Red
    exit 1
  }
  winget install -e --id Docker.DockerDesktop --accept-package-agreements --accept-source-agreements
  if (-not (Find-Docker)) {
    Write-Host 'Docker Desktop was installed but needs a restart (or sign out and in) to finish. Restart, then run .\setup.ps1 again.' -ForegroundColor Yellow
    exit 1
  }
}

function Docker-Ready {
  # Native stderr must not abort the script while Docker Desktop is still starting.
  $old = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  docker info 2>&1 | Out-Null
  $ok = ($LASTEXITCODE -eq 0)
  $ErrorActionPreference = $old
  return $ok
}

if (-not (Docker-Ready)) {
  $desktop = Join-Path $env:ProgramFiles 'Docker\Docker\Docker Desktop.exe'
  if (Test-Path $desktop) {
    Write-Host 'Starting Docker Desktop (the first start can take a few minutes; accept any prompts it shows)...'
    Start-Process $desktop
  }
  $ready = $false
  for ($i = 0; $i -lt 60; $i++) {
    Start-Sleep -Seconds 5
    if (Docker-Ready) { $ready = $true; break }
  }
  if (-not $ready) {
    Write-Host 'Docker did not become ready. Quit Docker Desktop from the tray icon, open it again, wait until it says running, then run this script again.' -ForegroundColor Red
    exit 1
  }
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

function Clean-Key($raw) {
  if (-not $raw) { return '' }
  $k = ($raw -replace '\x1b\[20[01]~', '' -replace '[^\x21-\x7e]', '')
  if ($k.Length -ge 20) { return $k }
  return ''
}

$key = Get-EnvValue 'GEMINI_API_KEY'
if ($key -and $key -ne (Clean-Key $key)) {
  Write-Host 'The saved Gemini key looks malformed; asking for it again.'
  $key = $null
}
if (-not $key) {
  Write-Host 'A free Gemini API key is needed (no card): https://aistudio.google.com/apikey'
  for ($t = 0; $t -lt 3 -and -not $key; $t++) {
    $secure = Read-Host 'Paste your Gemini API key and press Enter (Enter alone to skip)' -AsSecureString
    $raw = [System.Net.NetworkCredential]::new('', $secure).Password
    if (-not $raw) { break }
    $key = Clean-Key $raw
    if (-not $key) { Write-Host 'That does not look like a Gemini key (too short). Try again.' }
  }
  $lines = @($lines | Where-Object { $_ -notmatch '^\s*GEMINI_API_KEY\s*=' })
  if ($key) {
    $lines += "GEMINI_API_KEY=$key"
    Write-Host 'Gemini key saved.'
  } else {
    Write-Host 'No key given: the app will start but cannot index documents or answer questions.' -ForegroundColor Yellow
  }
}

Set-Content -Path $envFile -Value $lines -Encoding ascii

Write-Host 'Starting DocuChat (the first build takes a few minutes). Open http://localhost:3000 when it is ready. Ctrl+C stops it.'
$env:COMPOSE_MENU = 'false'
# Let Docker pick any free host port for Postgres (only the containers need it), so a busy or Windows-reserved port cannot block the start.
$env:POSTGRES_PUBLISH = ':5432'
Remove-Item Env:GEMINI_API_KEY, Env:JWT_SECRET -ErrorAction SilentlyContinue
# An older run would still answer on port 3000 during the build and open the browser too early.
try { docker compose --profile app down 2>&1 | Out-Null } catch { }
Start-Job -ScriptBlock {
  for ($i = 0; $i -lt 120; $i++) {
    try { Invoke-WebRequest -Uri 'http://localhost:3000/login' -UseBasicParsing -TimeoutSec 3 | Out-Null; $u = 'http://localhost:3000/login'; $b = @(@('Microsoft\Edge\Application\msedge.exe','-inprivate'), @('Google\Chrome\Application\chrome.exe','--incognito')) | ForEach-Object { foreach ($r in $env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:LOCALAPPDATA) { $f = Join-Path $r $_[0]; if (Test-Path $f) { ,@($f, $_[1]); break } } } | Select-Object -First 1; if ($b) { Start-Process $b[0] -ArgumentList $b[1], $u } else { Start-Process 'cmd.exe' -ArgumentList "/c start """" $u" -WindowStyle Hidden }; break } catch { Start-Sleep -Seconds 5 }
  }
} | Out-Null

try {
  docker compose --profile app up --build --force-recreate
} finally {
  # Stop everything when Ctrl+C is pressed or the script ends, so localhost does not keep running.
  Write-Host 'Stopping DocuChat...'
  try { docker compose --profile app down 2>&1 | Out-Null } catch { }
}
