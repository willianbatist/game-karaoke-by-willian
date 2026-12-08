# Validação em "computador formatado" (Windows Sandbox) — T5.8

O Windows Sandbox é um Windows limpo e descartável: sem Node, Python, VC++, Chrome nem nada
instalado. Tudo que acontece nele some ao fechar.

## Preparar (uma vez)

1. Ativar o recurso (precisa de administrador e reiniciar):
   *Painel de Controle → Programas → Ativar ou desativar recursos do Windows → **Área Restrita do Windows***.
   Requer Windows 10/11 Pro ou superior, com virtualização habilitada na BIOS.
2. Gerar a pasta portátil e o arquivo do Sandbox:
   ```powershell
   .\build-portable.cmd
   npm run sandbox:wsb
   ```
   O `npm run sandbox:wsb` cria `dist\karaoke-test.wsb`. Ele usa caminhos absolutos desta máquina, então é gerado e não versionado.

## Rodar

Dê dois cliques em `dist\karaoke-test.wsb`. Uma janela de comando **"Validacao do Karaoke"** abre sozinha e faz a parte automática:

1. Copia `dist\Karaoke` para `C:\Karaoke` dentro do Sandbox, como quem copia de um pendrive.
2. Roda `Karaoke.exe --selftest`, que confere as DLLs, o node, o ffmpeg, o yt-dlp, o worker e o `mic-monitor`.
3. Abre o `Karaoke.exe` normalmente: ícone na bandeja e navegador. No Sandbox, o navegador deve ser o **Edge**, que é a reserva quando não há Chrome.
4. Faz as checagens automáticas, com `sandbox-check.mjs` rodando no `node.exe` da própria pasta:
   * backend e `/api/health`;
   * frontend;
   * músicas embutidas na Biblioteca;
   * navegador usado;
   * retorno do microfone (volume 0);
   * **preparo de uma música nova** curta, buscada no YouTube.

Os resultados voltam para o computador em `dist\sandbox-results\`:
* `selftest.json`;
* `sandbox-report.json`;
* `sandbox-check.log`;
* `launcher.log` e `backend.log`.

## Roteiro manual (depois da parte automática)

| # | Passo | Esperado |
|---|---|---|
| 1 | Na janela do jogo, aceitar a permissão do microfone | O Edge pede uma vez e o selo do topo fica verde |
| 2 | Configurações → Áudio e Microfone → Ativar teste de microfone | O medidor de volume reage à voz |
| 3 | Biblioteca → tocar uma música embutida e cantar um trecho | Áudio sai, a letra rola e a nota aparece no fim |
| 4 | Tocar a música preparada pela checagem automática | Funciona igual às embutidas |
| 5 | Configurações → Retorno do microfone → Ativado (com fone) | A voz sai no fone. Anote o atraso exibido e as falhas de buffer |
| 6 | Ícone da bandeja (setinha ^ perto do relógio) → botão direito → **Sair** | A janela some. No Gerenciador de Tarefas não sobra `node.exe`, `Karaoke.exe` nem `karaoke-worker.exe` |
| 7 | Dois cliques em `C:\Karaoke\Karaoke.exe` de novo | Abre normalmente; o 2º duplo clique só abre o navegador |

Anote nas notas da T5.8 (`docs/FASE_5_BUILD_PORTATIL_WINDOWS.md`):
* o resultado de cada passo;
* qualquer erro de DLL ausente;
* os tempos do `sandbox-report.json`.

O Sandbox só repassa o microfone se ele estiver liberado no computador. Os passos 2, 3 e 5 dependem disso.
