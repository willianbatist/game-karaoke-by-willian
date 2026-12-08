@echo off
rem Roda DENTRO do Windows Sandbox (FASE_5 T5.8), chamado pelo LogonCommand do .wsb.
rem 1. copia a pasta portatil para C:\Karaoke (como quem copia do pendrive)
rem 2. Karaoke.exe --selftest   3. abre o Karaoke.exe (bandeja + navegador)
rem 4. checagens automaticas (sandbox-check.mjs) com o node.exe da propria pasta
rem Resultados em C:\Results (= dist\sandbox-results no computador).
chcp 65001 >nul
set R=C:\Results
if not exist %R% mkdir %R%
echo [%time%] Copiando a pasta portatil para C:\Karaoke...
robocopy C:\KaraokeSrc C:\Karaoke /E /NFL /NDL /NJH /NJS /NP /XD C:\KaraokeSrc\data\logs >nul
echo [%time%] Karaoke.exe --selftest (pode levar 1 minuto)...
start "" /wait C:\Karaoke\Karaoke.exe --selftest
echo [%time%] selftest terminou com codigo %errorlevel%
copy /y C:\Karaoke\data\logs\selftest.json %R%\selftest.json >nul
echo [%time%] Abrindo o Karaoke.exe...
start "" C:\Karaoke\Karaoke.exe
C:\Karaoke\runtime\node.exe C:\KaraokeTest\sandbox-check.mjs C:\Karaoke %R%
echo [%time%] checagens terminaram com codigo %errorlevel%
copy /y C:\Karaoke\data\logs\*.log %R%\ >nul
echo.
echo Agora o roteiro manual (LEIA em packaging\sandbox\ROTEIRO.md):
echo   permitir o microfone no navegador, tocar e pontuar uma musica, ligar o retorno
echo   do microfone e fechar pelo icone da bandeja (botao direito ^> Sair).
