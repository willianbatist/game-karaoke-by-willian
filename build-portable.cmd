@echo off
rem Gera dist\Karaoke\ e o .zip da versao portatil (FASE_5 secao 6.7).
rem Parametros extras sao repassados ao script (ex.: build-portable.cmd -Clean -RebuildWorker).
setlocal
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0packaging\build-portable.ps1" -IncludeCache -IncludeData -Zip %*
exit /b %ERRORLEVEL%
