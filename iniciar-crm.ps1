<#
  Arranca todo el CRM con un solo comando:
    Docker (Postgres + Redis) -> migraciones -> túnel ngrok -> API + worker + web.

  Uso:   doble clic en iniciar-crm.cmd
         iniciar-crm.cmd -Dev     (modo desarrollo: recarga en vivo al editar código)

  Por defecto usa el modo rápido: la web se compila una vez y carga al instante.
#>
param([switch]$Dev)

$ErrorActionPreference = 'Continue'
Set-Location -LiteralPath $PSScriptRoot
$ProjectDir = (Get-Location).Path
$Host.UI.RawUI.WindowTitle = 'CRM WhatsApp'

function Step([string]$text) { Write-Host "`n==> $text" -ForegroundColor Cyan }
function Ok([string]$text) { Write-Host "    OK  $text" -ForegroundColor Green }
function Warn([string]$text) { Write-Host "    !   $text" -ForegroundColor Yellow }
function Fail([string]$text) {
  Write-Host "`n    ERROR: $text" -ForegroundColor Red
  Read-Host "`nPresiona Enter para cerrar"
  exit 1
}
# Runs a native command silently; returns $true when it exits with code 0.
function Test-Command([string]$cmdLine) {
  cmd /c "$cmdLine >nul 2>&1"
  return ($LASTEXITCODE -eq 0)
}
function Get-EnvValue([string]$key) {
  $line = Get-Content -LiteralPath '.env' -Encoding UTF8 | Where-Object { $_ -match "^\s*$key\s*=" } | Select-Object -First 1
  if (-not $line) { return '' }
  return ($line -replace "^\s*$key\s*=\s*", '').Trim().Trim('"').Trim("'")
}

Write-Host ''
Write-Host '  CRM WhatsApp - inicio' -ForegroundColor White
Write-Host "  Modo: $(if ($Dev) { 'desarrollo (recarga en vivo)' } else { 'rapido (web compilada)' })" -ForegroundColor DarkGray

# ---------------------------------------------------------------- 1. requisitos
Step 'Revisando herramientas'
foreach ($tool in 'node', 'pnpm', 'docker') {
  if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) { Fail "No encuentro '$tool'. Instalalo y vuelve a intentar." }
}
if (-not (Test-Path -LiteralPath '.env')) { Fail 'Falta el archivo .env en la carpeta del proyecto.' }
Ok 'node, pnpm, docker y .env presentes'

# ---------------------------------------------------------------- 2. Docker
Step 'Docker (Postgres + Redis)'
if (-not (Test-Command 'docker info')) {
  $dockerExe = Join-Path $env:ProgramFiles 'Docker\Docker\Docker Desktop.exe'
  if (-not (Test-Path -LiteralPath $dockerExe)) { Fail 'Docker Desktop no esta corriendo y no lo encuentro instalado.' }
  Write-Host '    Abriendo Docker Desktop (puede tardar hasta 2 minutos)...'
  Start-Process -FilePath $dockerExe | Out-Null
  $ready = $false
  for ($i = 0; $i -lt 90; $i++) {
    Start-Sleep -Seconds 2
    if (Test-Command 'docker info') { $ready = $true; break }
  }
  if (-not $ready) { Fail 'Docker Desktop no respondio a tiempo. Abrelo manualmente y vuelve a ejecutar este archivo.' }
}
# through cmd: docker prints progress on stderr and PowerShell 5.1 would show it as an error
cmd /c 'docker compose up -d --wait 2>&1'
if ($LASTEXITCODE -ne 0) { Fail 'No se pudieron levantar Postgres y Redis (docker compose).' }
Ok 'Postgres y Redis listos'

# ---------------------------------------------------------------- 3. dependencias y base de datos
Step 'Dependencias y base de datos'
if (-not (Test-Path -LiteralPath 'node_modules')) {
  Write-Host '    Instalando dependencias (solo la primera vez)...'
  pnpm install
  if ($LASTEXITCODE -ne 0) { Fail 'pnpm install fallo.' }
}
pnpm db:migrate
if ($LASTEXITCODE -ne 0) { Fail 'No se pudieron aplicar las migraciones de la base de datos.' }
Ok 'Base de datos al dia'

# ---------------------------------------------------------------- 4. procesos viejos
Step 'Cerrando instancias anteriores del CRM'
# Old copies of the API/worker/web keep ports busy or run stale code.
$old = Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -and $_.CommandLine -like "*$ProjectDir*" }
foreach ($p in $old) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
if ($old) { Ok "Cerradas $(@($old).Count) instancias anteriores"; Start-Sleep -Seconds 1 } else { Ok 'No habia instancias abiertas' }

foreach ($port in 3000, 3001) {
  $conn = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($conn) {
    $proc = Get-Process -Id $conn.OwningProcess -ErrorAction SilentlyContinue
    Fail "El puerto $port esta ocupado por '$($proc.ProcessName)' (PID $($conn.OwningProcess)). Cierralo y vuelve a intentar."
  }
}

# ---------------------------------------------------------------- 5. ngrok
Step 'Tunel ngrok (webhook de WhatsApp)'
$publicUrl = Get-EnvValue 'PUBLIC_WEBHOOK_URL'
if (-not $publicUrl) {
  Warn 'PUBLIC_WEBHOOK_URL esta vacio en .env: no abro el tunel (no llegaran mensajes de WhatsApp).'
} elseif (-not (Get-Command 'ngrok' -ErrorAction SilentlyContinue)) {
  Warn 'No encuentro ngrok instalado: no llegaran mensajes de WhatsApp.'
} else {
  $domain = ([Uri]$publicUrl).Host
  $running = $false
  try {
    $tunnels = (Invoke-RestMethod -Uri 'http://127.0.0.1:4040/api/tunnels' -TimeoutSec 2).tunnels
    $running = [bool]($tunnels | Where-Object { $_.public_url -like "*$domain*" })
  } catch { }

  if ($running) {
    Ok "Ya estaba abierto: $publicUrl"
  } else {
    # the free plan allows a single ngrok session: close any other one first
    Get-Process ngrok -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Process -FilePath 'ngrok' -ArgumentList @('http', "--url=$domain", '3001') -WindowStyle Minimized | Out-Null
    $up = $false
    for ($i = 0; $i -lt 20; $i++) {
      Start-Sleep -Seconds 1
      try {
        $tunnels = (Invoke-RestMethod -Uri 'http://127.0.0.1:4040/api/tunnels' -TimeoutSec 2).tunnels
        if ($tunnels | Where-Object { $_.public_url -like "*$domain*" }) { $up = $true; break }
      } catch { }
    }
    if ($up) { Ok "Abierto: $publicUrl  (ventana minimizada 'ngrok')" }
    else { Warn "ngrok no confirmo el tunel. Revisa su ventana: puede faltar el authtoken (ngrok config add-authtoken ...)." }
  }
}

# ---------------------------------------------------------------- 6. web compilada (modo rapido)
if (-not $Dev) {
  Step 'Preparando la web'
  $buildId = 'apps/web/.next/BUILD_ID'
  # a build that never finished (BUILD_ID missing) or without its server output is rebuilt
  $needsBuild = -not (Test-Path -LiteralPath $buildId) -or -not (Test-Path -LiteralPath 'apps/web/.next/server/app')
  if (-not $needsBuild) {
    $builtAt = (Get-Item -LiteralPath $buildId).LastWriteTime
    $changed = Get-ChildItem -LiteralPath 'apps/web/src', 'packages/shared/src', 'apps/web/next.config.ts', 'apps/web/package.json' -Recurse -File |
      Where-Object { $_.LastWriteTime -gt $builtAt } | Select-Object -First 1
    $needsBuild = [bool]$changed
  }
  if ($needsBuild) {
    Write-Host '    Compilando la web (solo cuando hay cambios, ~1 minuto)...'
    pnpm build:web
    if ($LASTEXITCODE -ne 0) { Fail 'La compilacion de la web fallo. Prueba con: iniciar-crm.cmd -Dev' }
  }
  Ok 'Web lista'
}

# ---------------------------------------------------------------- 7. arrancar
Step 'Iniciando API, worker y web'
# Opens the browser as soon as both the API and the web answer.
Start-Job -ScriptBlock {
  for ($i = 0; $i -lt 180; $i++) {
    try {
      $api = Invoke-WebRequest -UseBasicParsing -Uri 'http://localhost:3001/health' -TimeoutSec 2
      $web = Invoke-WebRequest -UseBasicParsing -Uri 'http://localhost:3000/login' -TimeoutSec 5
      if ($api.StatusCode -eq 200 -and $web.StatusCode -eq 200) { Start-Process 'http://localhost:3000'; return }
    } catch { }
    Start-Sleep -Seconds 1
  }
} | Out-Null

Write-Host ''
Write-Host '    CRM:  http://localhost:3000   (se abrira solo en el navegador)' -ForegroundColor Green
Write-Host '    Deja esta ventana abierta. Para apagar todo usa detener-crm.cmd' -ForegroundColor DarkGray
Write-Host ''

if ($Dev) { pnpm dev } else { pnpm start }

Write-Host "`nEl CRM se detuvo." -ForegroundColor Yellow
Read-Host 'Presiona Enter para cerrar'
