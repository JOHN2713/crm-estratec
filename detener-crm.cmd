@echo off
rem Doble clic para apagar el CRM (los datos se conservan).
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0detener-crm.ps1"
