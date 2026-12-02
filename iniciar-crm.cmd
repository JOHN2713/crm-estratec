@echo off
rem Doble clic para iniciar el CRM. Opcional: iniciar-crm.cmd -Dev
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0iniciar-crm.ps1" %*
