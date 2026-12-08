@echo off
rem Mede o desempenho do Karaoke neste computador (FASE_5 T5.9).
rem Feche o Karaoke antes, para a abertura ser medida. Precisa de internet (prepara 1 musica).
rem Com o Chrome/Edge fechado antes, a RAM medida do navegador e so a do jogo.
chcp 65001 >nul
cd /d "%~dp0.."
echo Medindo: abertura, disco, preparo de uma musica de ~4 min, retorno do microfone
echo e depois 8 minutos de RAM enquanto voce joga (4 min COM video, 4 min SEM video).
echo Feche o Chrome e o Edge antes, se puder (a RAM do navegador fica mais exata).
echo.
runtime\node.exe tools\portable-bench.mjs --sample-minutes 8 %*
echo.
pause
