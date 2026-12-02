<#
  Apaga el CRM: API, worker, web, tunel ngrok y contenedores de Docker.
  Los datos NO se borran (quedan en los volumenes de Docker).
#>
$ErrorActionPreference = 'Continue'
Set-Location -LiteralPath $PSScriptRoot
$ProjectDir = (Get-Location).Path

Write-Host "`n  CRM WhatsApp - apagando`n" -ForegroundColor White

$procs = Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -and $_.CommandLine -like "*$ProjectDir*" }
foreach ($p in $procs) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
Write-Host "    OK  API, worker y web detenidos ($(@($procs).Count) procesos)" -ForegroundColor Green

Get-Process ngrok -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Write-Host '    OK  Tunel ngrok cerrado' -ForegroundColor Green

cmd /c 'docker info >nul 2>&1'
if ($LASTEXITCODE -eq 0) {
  cmd /c 'docker compose stop 2>&1'
  Write-Host '    OK  Postgres y Redis detenidos (los datos se conservan)' -ForegroundColor Green
} else {
  Write-Host '    -   Docker no estaba corriendo' -ForegroundColor DarkGray
}

Write-Host ''
Read-Host 'Listo. Presiona Enter para cerrar'
