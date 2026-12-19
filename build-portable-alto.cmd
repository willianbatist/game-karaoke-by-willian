@echo off
rem Gera dist\Karaoke-Alto\ e o .zip da versao portatil de ALTO DESEMPENHO (T5.12):
rem modelo Roformer de karaoke na placa de video (DirectX 12), com volta automatica
rem para o modelo padrao. A versao padrao (build-portable.cmd) nao muda.
rem Parametros extras sao repassados ao script (ex.: build-portable-alto.cmd -RebuildWorker).
setlocal
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0packaging\build-portable.ps1" -IncludeCache -IncludeData -Zip -Perfil alto %*
exit /b %ERRORLEVEL%
