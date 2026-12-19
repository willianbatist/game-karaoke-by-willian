# game-karaoke-by-willian

Karaokê local que roda no navegador (`localhost`). Ele transforma músicas do YouTube em faixas jogáveis:

* separa a voz do instrumental com IA local;
* busca letras sincronizadas (LRCLIB);
* avalia a afinação em tempo real.

Pode ser usado de dois jeitos:

* **Versão portátil para Windows:** uma pasta que roda de um pendrive, sem instalar nada. É o jeito de jogar.
* **Ambiente de desenvolvimento:** o repositório, para mudar o código.

## Aviso Legal e Escopo de Uso

Este projeto destina-se **exclusivamente a uso pessoal e educacional em ambiente local (`localhost`)**. O download de áudio de plataformas de terceiros e o processamento de obras protegidas por direitos autorais podem violar termos de serviço. **Não distribua nem hospede esta aplicação como serviço público.**

---

## Versão portátil (Windows)

A pasta `Karaoke` traz tudo o que o jogo precisa:

* servidor;
* Node;
* worker de IA congelado;
* `ffmpeg` e `yt-dlp`;
* runtime do .NET e do Visual C++;
* as músicas já preparadas.

No computador de destino basta o Windows 10 (2004+) ou 11 de 64 bits e o Chrome ou o Edge. Instruções para quem vai jogar: [`packaging/portable/LEIA-ME.txt`](packaging/portable/LEIA-ME.txt), que também vai dentro da pasta.

### Gerar

Rode **no Windows**, na raiz do repositório, com a máquina de desenvolvimento já preparada (veja abaixo, inclusive o .NET SDK 10):

```powershell
.\build-portable.cmd
```

O comando faz o build e embute as músicas prontas do cache, os jogadores e o histórico. Ele termina com um autoteste e gera:

* `dist\Karaoke\`: a pasta portátil (~1,8 GB). É recriada a cada build, então copie-a para o pendrive em vez de jogar a partir dela;
* `dist\Karaoke-portable-<versão>.zip`.

O primeiro build leva ~5 min. Depois, o worker só é refeito se o código dele mudar (~2 min). Parâmetros úteis do `packaging\build-portable.ps1`:

| Parâmetro | Efeito |
| :--- | :--- |
| `-Variant player` | Sem o worker (~800 MB a menos): só toca músicas já preparadas |
| `-Clean` | Apaga `dist\` e `packaging\build\` antes |
| `-RebuildWorker` | Refaz o worker congelado mesmo sem mudanças |
| `-SkipSelfTest` | Pula o `Karaoke.exe --selftest` final |

#### Perfil de alto desempenho (placa de vídeo)

```powershell
.\build-portable-alto.cmd
```

Gera `dist\Karaoke-Alto\` (~2,6 GB) e `Karaoke-portable-<versão>-alto.zip`. O perfil padrão não muda.

* Prepara as músicas com o modelo **Roformer de karaokê**, que separa a voz bem melhor que o padrão, rodando na **placa de vídeo** via DirectML (DirectX 12).
* Se a GPU não der conta, o worker volta sozinho para o modelo padrão, primeiro na GPU e depois na CPU.
* Numa RX 9060 XT, uma música de 4 min fica pronta em ~3 min.
* O cache é compatível nos dois sentidos: o que for preparado no alto toca no perfil padrão.
* Detalhes e medições: T5.12 em [`docs/FASE_5_BUILD_PORTATIL_WINDOWS.md`](docs/FASE_5_BUILD_PORTATIL_WINDOWS.md).

Para rodar o script direto: `powershell -NoProfile -File packaging\build-portable.ps1 -IncludeCache -IncludeData -Zip`. Isso exige a política de execução `RemoteSigned`; o `.cmd` já resolve isso sozinho.

### Validar

* **Computador formatado:** `npm run sandbox:wsb` gera `dist\karaoke-test.wsb` para o Windows Sandbox. Roteiro em [`packaging/sandbox/ROTEIRO.md`](packaging/sandbox/ROTEIRO.md).
* **Desempenho na máquina-alvo:** `tools\Medir-desempenho.cmd`, dentro da pasta portátil, mede:
  * a abertura;
  * a gravação no disco;
  * o preparo de uma música;
  * a RAM;
  * o atraso do retorno do microfone.

  Resultados de referência: notas da T5.9 em [`docs/FASE_5_BUILD_PORTATIL_WINDOWS.md`](docs/FASE_5_BUILD_PORTATIL_WINDOWS.md). Num i3-7020U com 4 GB, uma música de 4 min fica pronta em ~9,5 min.

---

## Desenvolvimento

### Requisitos

| | Windows (principal) | Linux / WSL2 / macOS |
| :--- | :--- | :--- |
| Node.js | 20 ou superior | 20 ou superior |
| Python | 3.12 (`py -3.12`) | 3.10 a 3.12, com `venv` |
| `ffmpeg` / `ffprobe` | no `PATH` | no `PATH` (`apt install ffmpeg`, `brew install ffmpeg`) |
| .NET SDK 10 | para o `Karaoke.exe` (retorno do microfone e build portátil) | — (recurso só do Windows) |
| Navegador | Chrome ou Edge | Chrome ou Edge (Chromium) |

O `yt-dlp` é instalado dentro do venv do worker.

No Windows, mantenha o clone **fora do OneDrive**, por exemplo em `C:\DEV\game-karaoke-by-willian`. Assim `node_modules`, venvs e `dist` não são sincronizados.

### Instalar

1. **Worker Python** (venv isolado em `worker/.venv` e modelo de separação em `worker/models/`):
   ```powershell
   py -3.12 worker\setup\install.py --accelerator cpu
   ```
   No Linux/macOS: `python3 worker/setup/install.py`.
   * Sem `--accelerator`, o instalador detecta o perfil recomendado: `cpu`, `cuda`, `rocm`, `directml` ou `mps`.
   * Para trocar de perfil, use `--force`.
   * Hoje a separação de voz roda em CPU em qualquer perfil. Detalhes na T5.9.
2. **Dependências do Node:**
   ```powershell
   npm install
   ```
3. **Retorno do microfone** (opcional, só no Windows). Em desenvolvimento, o backend usa este build automaticamente:
   ```powershell
   dotnet build native\Karaoke.Native -c Release
   ```
4. **Conferir o ambiente:**
   ```powershell
   npm run doctor
   ```

**Antivírus que inspeciona HTTPS (ex.: Kaspersky):** o `pip` antigo do Python 3.12.0 falha com `CERTIFICATE_VERIFY_FAILED`. Atualize o `pip` do venv para a versão 24.2 ou mais nova, que usa os certificados do Windows. **Não** use `--trusted-host`, que desliga a verificação. O passo a passo está na §7 de [`docs/FASE_5_BUILD_PORTATIL_WINDOWS.md`](docs/FASE_5_BUILD_PORTATIL_WINDOWS.md).

### Rodar e testar

```powershell
npm start      # http://127.0.0.1:3000
npm test       # suíte completa (node --test)
```

No Windows, rode os testes no PowerShell. No Git Bash, a página de código do console quebra três testes com acentos.

### Estrutura

| Pasta | Conteúdo |
| :--- | :--- |
| `backend/` | Servidor Express: rotas, fila de jobs, cache (`backend/cache`) e dados (`backend/data`) |
| `frontend/` | Interface no navegador (sem build): telas, player, microfone, pontuação |
| `worker/` | Worker Python: download, separação, pitch, análise |
| `native/Karaoke.Native/` | `Karaoke.exe`: launcher da versão portátil, `--selftest` e `mic-monitor` (.NET 10) |
| `packaging/` | Build portátil, binários fixados (`deps.json`), Sandbox e ferramenta de medição |
| `config/` | `default.json` e pesos de compatibilidade |
| `scripts/` | `doctor` e testes (`test-*.js`) |

### Documentação

* [`docs/TASKS.md`](docs/TASKS.md): painel de progresso e regras de trabalho.
* [`docs/arquitetura-v2.1.md`](docs/arquitetura-v2.1.md) e [`docs/FRONTEND_ARCHITECTURE.md`](docs/FRONTEND_ARCHITECTURE.md): arquitetura.
* [`docs/CONTRACTS.md`](docs/CONTRACTS.md): contratos entre backend, worker, frontend e `mic-monitor`.
* `docs/FASE_*.md`: planejamento e notas de execução de cada fase. A versão portátil e o contrato `KARAOKE_*` estão em [`docs/FASE_5_BUILD_PORTATIL_WINDOWS.md`](docs/FASE_5_BUILD_PORTATIL_WINDOWS.md).
