# Fase 5 — Build Portátil para Windows (pendrive, sem instalação)

> Status das tasks: **somente neste arquivo** (fonte única). Painel de handoff e regras: `docs/TASKS.md`. Formatos: `docs/CONTRACTS.md`.

**Referências:** `arquitetura-v2.1.md` (Seções 5.3, 5.4, 8.1, 12, 13), `CONTRACTS.md` §2 (contrato do worker) e §12 (escopo).
**Objetivo:** gerar, com **um único comando**, uma pasta portátil `Karaoke/` (e um `.zip` dela) que roda em **qualquer Windows 10/11 de 64 bits, inclusive recém-formatado**, sem instalar WSL2, Node.js, Python, .NET, ffmpeg nem yt-dlp. A pasta pode viajar num pendrive e já carrega as músicas processadas no ambiente de desenvolvimento.

> **Mudança de escopo:** `CONTRACTS.md` §12 e `TASKS.md` §2 listavam "empacotamento/instalador" como fora de escopo. Esta fase **libera apenas o empacotamento portátil para Windows**. Instalador (`Setup.exe`), auto-update, macOS/Linux empacotados e assinatura de código continuam fora de escopo.

---

## 1. Decisões Tomadas (e por quê)

| # | Decisão | Motivo |
| :-- | :--- | :--- |
| D1 | **Versão portátil** (pasta + `.zip`), não instalador | Uso real é levar no pendrive e rodar em PCs diferentes, sem direitos de administrador |
| D2 | **Frontend continua no `localhost`**, aberto no **Google Chrome** (Edge como reserva) | Nada muda na arquitetura do frontend; evita Electron (~200–300 MB de RAM a mais, relevante em PCs de 4 GB) |
| D3 | Um **launcher nativo em C#** (`Karaoke.exe`) sobe o backend e abre o navegador | O usuário clica num único arquivo; o C# já é usado no projeto MicParaCaixa e publica executável *self-contained* (sem instalar .NET) |
| D4 | O **retorno do microfone** do MicParaCaixa vira um modo do mesmo `Karaoke.exe` (`Karaoke.exe mic-monitor`), controlado pelo backend Node | Reaproveita o AudioGraph de baixa latência (o Web Audio no Chrome tem latência maior para *monitoring*); um só executável .NET economiza ~70 MB |
| D5 | Worker Python **congelado com PyInstaller** (modo pasta, *onedir*) | Elimina Python/venv na máquina alvo; o contrato Node ⇄ worker (§5.3) não muda: só troca `python -m karaoke_worker` por `karaoke-worker.exe` |
| D6 | `node.exe`, `ffmpeg.exe`, `ffprobe.exe` e `yt-dlp.exe` **oficiais, versões fixadas com SHA-256** | Binários autônomos; reprodutibilidade e integridade do download |
| D7 | **Runtime do Visual C++ copiado para dentro da pasta** (*app-local*) | PCs formatados frequentemente não têm `msvcp140.dll`/`vcruntime140_1.dll`, exigidos por onnxruntime/numpy/scipy |
| D8 | **Todos os dados ficam em `Karaoke\data\`** (cache, jogadores, histórico, logs) | Pendrive leva tudo junto; nada é gravado no PC hospedeiro (exceto temporários em `%TEMP%`) |
| D9 | O build pode **embutir o cache e os dados do ambiente de dev** (`-IncludeCache`, `-IncludeData`) | O `manifest.json` só usa nomes de arquivo relativos; cada `backend/cache/<videoId>/` é autocontido e portátil |
| D10 | **Build roda no Windows nativo**, não no WSL | PyInstaller não faz compilação cruzada Linux → Windows; o worker precisa de wheels Windows |
| D11 | Separação continua com `UVR_MDXNET_KARA_2.onnx` (ONNX, leve) e **perfil `cpu` como padrão** no portátil; DirectML opcional por configuração | Funciona em qualquer máquina, inclusive i3 7ª geração / 4 GB; DirectML em GPU integrada fraca costuma ser instável ou mais lento |

---

## 2. Máquina-Alvo (requisitos mínimos)

* Windows 10 versão **2004 (build 19041)** ou mais novo, ou Windows 11, **64 bits** (torch/onnxruntime não existem para 32 bits; o `.csproj` já mira `10.0.19041`).
* Google Chrome **ou** Microsoft Edge (o Edge vem no Windows 10/11, então sempre há reserva).
* Pendrive/disco em **exFAT ou NTFS** (FAT32 funciona: nenhum arquivo passa de 4 GB, mas é mais lento). Recomendado pendrive USB 3.0 e ≥ 8 GB.
* Microfone liberado em *Configurações → Privacidade e segurança → Microfone → Permitir que aplicativos da área de trabalho acessem o microfone* (necessário para o `mic-monitor`; o Chrome pede a própria permissão uma vez por PC).
* **Desempenho esperado em máquina fraca (i3 7ª geração, 4 GB):** jogar músicas já processadas é viável (desligar o vídeo do YouTube ajuda). **Preparar** músicas novas é lento (estimativa: vários minutos por música, a medir na T5.9). Por isso o cache embutido é importante.

---

## 3. Arquitetura da Versão Portátil

```text
                     usuário dá duplo clique
                              │
                              ▼
┌──────────────────────── Karaoke.exe (C#, .NET self-contained) ────────────────────────┐
│  modo launcher (padrão)                                                               │
│   1. instância única (Mutex)          5. abre Chrome/Edge em http://127.0.0.1:<porta>   │
│   2. resolve pastas (portable.flag)   6. ícone na bandeja: Abrir · Pasta de dados · Sair │
│   3. define variáveis KARAOKE_*       7. Job Object: filhos morrem junto com o launcher │
│   4. inicia runtime\node.exe e espera GET /api/health                                 │
└───────────────┬───────────────────────────────────────────────────────────────────────┘
                │ spawn (env KARAOKE_*)
                ▼
┌───────────── runtime\node.exe app\backend\server.js (Express, 127.0.0.1) ─────────────┐
│  serve app\frontend\  ·  /api/*  ·  cache em data\cache  ·  jogadores em data\        │
│  ProcessSupervisor ──spawn──► worker\karaoke-worker.exe run --job <job.json>          │
│  MicMonitorService ─spawn──► Karaoke.exe mic-monitor   (JSON Lines stdin/stdout)      │
│  youtubeSearchService ─────► bin\yt-dlp.exe                                           │
└───────────────────────────────────────────────────────────────────────────────────────┘
                │
                ▼
   worker\karaoke-worker.exe ──► bin\yt-dlp.exe, bin\ffmpeg.exe, worker\models\*.onnx
```

O navegador é o mesmo de sempre: a captura do microfone para pontuação, o Web Audio e o relógio mestre continuam no frontend (arquitetura §6.C e §7). O `mic-monitor` **só** faz o retorno do microfone para a caixa/fone; ele **não** participa da pontuação.

---

## 4. Estrutura da Pasta Portátil

```text
Karaoke\                         ← raiz (pendrive ou qualquer pasta)
├── Karaoke.exe                  ← único arquivo que o usuário abre
├── portable.flag                ← presença = modo portátil (dados em .\data)
├── LEIA-ME.txt                  ← requisitos, permissão de microfone, solução de problemas
├── version.json                 ← versão do app, commit, data do build, versões das dependências
├── runtime\
│   └── node.exe                 ← Node.js oficial (zip win-x64), versão fixada
├── app\
│   ├── backend\                 ← sem cache/ e data/ (vão para .\data)
│   ├── frontend\
│   ├── config\                  ← default.json, compatibility-weights.json
│   ├── scripts\lib\             ← só o que o backend importa em runtime
│   ├── node_modules\            ← somente dependências de produção (express)
│   └── package.json
├── worker\
│   ├── karaoke-worker.exe       ← PyInstaller onedir
│   ├── _internal\               ← Python embutido, numpy, librosa, onnxruntime...
│   ├── models\UVR_MDXNET_KARA_2.onnx (+ mdx_model_data.json, vr_model_data.json)
│   ├── accelerator_profile.json ← {"profile":"cpu"} (ou "directml")
│   └── msvcp140.dll, vcruntime140.dll, vcruntime140_1.dll, ... (runtime VC++ app-local)
├── bin\
│   ├── ffmpeg.exe, ffprobe.exe
│   └── yt-dlp.exe               ← atualizável no lugar (pasta gravável)
└── data\                        ← TUDO que muda em uso fica aqui
    ├── cache\<videoId>\         ← músicas processadas (embutidas pelo build ou novas)
    ├── players.json, history.json, backups\
    ├── config.override.json     ← ajustes do portátil (porta, limpeza de cache, device)
    └── logs\launcher.log, backend.log
```

Tamanho medido no primeiro build (T5.7):

| Item | Tamanho |
| :--- | ---: |
| `worker\` (com modelos e VC++) | 802 MB |
| `bin\` | 233 MB |
| `Karaoke.exe` | 135 MB |
| `runtime\node.exe` | 95 MB |
| `app\` | 3 MB |
| `data\cache` (12 músicas) | 504 MB |
| **Pasta total** | **1,77 GB** |
| `.zip` | 1,0 GB |

O `Karaoke.exe` saiu maior que os ~70 MB estimados porque leva WinForms e as projeções WinRT.

---

## 5. Contrato de Ambiente (variáveis `KARAOKE_*`)

Hoje o código assume o layout de desenvolvimento: `scripts/lib/venvPaths.js` aponta para `worker/.venv`, `backend/utils/configLoader.js` fixa `CACHE_DIR = backend/cache` e `DATA_DIR = backend/data`, `worker/karaoke_worker/util/hardware.py` fixa `MODELS_DIR = worker/models`, e o worker procura `ffmpeg`/`yt-dlp` no `PATH` (`shutil.which`). Esta fase introduz um **contrato de ambiente** com precedência única:

> **Precedência:** variável `KARAOKE_*` definida → layout de desenvolvimento atual (venv, `backend/cache`, PATH). Sem nenhuma variável definida, o comportamento de dev (WSL/Linux/Windows) **não muda**.

| Variável | Quem lê | Valor no portátil | Fallback (dev) |
| :--- | :--- | :--- | :--- |
| `KARAOKE_MODE` | Node, worker | `portable` | `dev` |
| `KARAOKE_APP_DIR` | Node, worker (`config/`) | `<raiz>\app` | raiz do repo |
| `KARAOKE_WORKER_DIR` | worker (perfil do acelerador, base de `models\`) | `<raiz>\worker` | pasta do `.exe` congelado ou `worker/` do repo |
| `KARAOKE_DATA_DIR` | Node, worker (espaço livre no doctor) | `<raiz>\data` | `backend/data` (dados) e `backend/cache` (cache) |
| `KARAOKE_CACHE_DIR` | Node | `<raiz>\data\cache` | `backend/cache` |
| `KARAOKE_WORKER_CMD` | Node (`processSupervisor`, `health`) | `<raiz>\worker\karaoke-worker.exe` (sem `-m karaoke_worker`) | `worker/.venv/.../python` + `-m karaoke_worker` |
| `KARAOKE_YTDLP` | Node e worker | `<raiz>\bin\yt-dlp.exe` | venv → PATH |
| `KARAOKE_FFMPEG` / `KARAOKE_FFPROBE` | worker | `<raiz>\bin\ffmpeg.exe` / `ffprobe.exe` | PATH |
| `KARAOKE_MODELS_DIR` | worker | `<raiz>\worker\models` | `worker/models` |
| `KARAOKE_TEMP_DIR` | Node, worker | `%TEMP%\karaoke-<hash da raiz>` | `os.tmpdir()` |
| `KARAOKE_MIC_MONITOR_CMD` | Node | `<raiz>\Karaoke.exe` + arg `mic-monitor` | ausente → no Windows, usa o build de dev `native/Karaoke.Native/bin/{Release,Debug}/net10.0-windows10.0.19041.0/Karaoke.exe` se existir; senão o recurso fica desabilitado |
| `KARAOKE_NODE` | Node e worker (runtime JS do yt-dlp) | `<raiz>\runtime\node.exe` | Node: o próprio `process.execPath`; worker: o backend repassa `KARAOKE_NODE` ao processo do worker, senão `node` no PATH |
| `KARAOKE_PORT` | Node | da `config.override.json` | `config.server.port` |
| `KARAOKE_STDIN_LIFELINE` | Node | `1` (o launcher segura o `stdin` do backend; fechá-lo = saída limpa) | ausente → fechar o `stdin` não afeta o servidor |

Regras:
* **Nunca** gravar caminho absoluto em `manifest.json`, `players.json` ou `history.json` (a letra do pendrive muda a cada PC). O código atual já respeita isso; manter.
* Os caminhos são resolvidos **uma vez** em módulos dedicados: `backend/utils/runtimePaths.js` (Node) e `worker/karaoke_worker/util/paths.py` (Python). Nenhum outro arquivo lê `process.env.KARAOKE_*` ou `os.environ["KARAOKE_*"]` diretamente.
* O worker congelado (`sys.frozen == True`) calcula sua pasta base a partir de `sys.executable`, não de `__file__`.

---

## 6. Componentes e Detalhes Técnicos

### 6.1 Launcher (`Karaoke.exe`, modo padrão)
* **Projeto:** `native/Karaoke.Native/` (C#, `net10.0-windows10.0.19041.0`, `OutputType=WinExe`, sem janela de console). Publicação: `dotnet publish -c Release -r win-x64 --self-contained true -p:PublishSingleFile=true -p:IncludeNativeLibrariesForSelfExtract=true`. **Sem trimming** (quebra as projeções WinRT do AudioGraph).
* **Sequência de inicialização:**
  1. `Mutex` global `Local\KaraokeByWillian`. Se já existir instância, apenas abre o navegador na porta configurada e sai.
  2. Raiz = pasta do `Karaoke.exe`. Se existir `portable.flag` → `data\` na raiz; senão → `%LOCALAPPDATA%\KaraokeByWillian\` (reserva para um futuro instalador; não é usado agora).
  3. Testa se a pasta `data\` é gravável (pendrive protegido contra escrita → mensagem clara).
  4. Lê a porta em `data\config.override.json` (padrão do portátil: **`37800`**, evitando conflito com dev servers na 3000). Se a porta estiver ocupada por outro programa, avisa e sai (não trocar de porta automaticamente: a permissão do microfone e o `localStorage` do Chrome são por origem, e mudar a porta perderia tudo).
  5. Cria um **Job Object** do Windows com `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` e inicia `runtime\node.exe app\backend\server.js` dentro dele, com as variáveis da §5, `stdout/stderr` redirecionados para `data\logs\backend.log` (rotação simples: manter os 3 últimos). Assim, node, worker e mic-monitor morrem junto com o launcher, mesmo se ele travar.
  6. Faz *polling* de `GET http://127.0.0.1:<porta>/api/config` (timeout total 45 s). Esta rota é barata; o `/api/health` roda o *doctor* do worker, que leva segundos. Falhou → mostra janela com as últimas linhas do log.
  7. Abre o navegador (§6.2).
  8. Fica na **bandeja do sistema** com menu: *Abrir karaokê* (também com duplo clique no ícone) · *Abrir pasta de dados* · *Ver log* · *Sair*.
     * *Sair* fecha o `stdin` do node. Com `KARAOKE_STDIN_LIFELINE=1`, o backend desliga o retorno do microfone, fecha as conexões e sai com 0.
     * Depois de 3 s, o launcher encerra o Job Object de qualquer forma.
     * Se o backend morrer sozinho, aparece uma janela com as últimas linhas do log e a opção de abrir o log completo.
* **`Karaoke.exe --selftest`**: executa sem abrir navegador nem bandeja. Usado pelo build (T5.7) e pelo teste em máquina limpa (T5.8).
  * Verifica, nesta ordem:
    * layout;
    * se `data\` é gravável;
    * `node.exe --version`, `ffmpeg -version`, `ffprobe -version` e `yt-dlp --version`;
    * `karaoke-worker.exe doctor --json` (pulado na variante sem `worker\`);
    * `Karaoke.exe mic-monitor` respondendo `ready`.
  * Depois sobe o backend numa **porta livre qualquer**, para não disputar a do jogo, e chama `/api/health`. Exige `mode=portable` e `status=ok` (sem worker, aceita `degraded`). Em seguida encerra.
  * Devolve código 0 ou 1 e grava o relatório em `data\logs\selftest.json`, também impresso no stdout.
  * Como o `Karaoke.exe` é `WinExe`, um terminal não espera por ele. No PowerShell, use `Start-Process -Wait -PassThru` ou redirecione a saída.
* **Ícone:** `native/Karaoke.Native/karaoke.ico`, gerado por `tools/make_icon.py` com o Pillow do venv do worker. É o ícone do `.exe` e da bandeja (recurso embutido).
* **Bandeja e diálogos** usam WinForms (`UseWindowsForms`) numa thread STA própria. O `Main` continua MTA por causa do áudio do `mic-monitor`.

### 6.2 Abertura do navegador
Ordem de busca:
1. Chrome: `HKCU` e depois `HKLM` em `SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe` (valor padrão = caminho); depois `%ProgramFiles%\Google\Chrome\Application\chrome.exe`, `%ProgramFiles(x86)%\...` e `%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe`.
2. Edge: mesmo esquema com `msedge.exe`.
3. Navegador padrão: `Process.Start(new ProcessStartInfo(url) { UseShellExecute = true })`.

Argumentos: `--app=http://127.0.0.1:<porta>/` (janela sem barra de endereço, configurável em `config.override.json` → `launcher.app_window: true|false`). **Não** usar `--user-data-dir`: o perfil normal do usuário mantém o login do YouTube (arquitetura §6.C.1). Consequência conhecida: em cada PC novo o Chrome pede a permissão de microfone **uma vez**.

### 6.3 Retorno do microfone (`Karaoke.exe mic-monitor`)
Origem: protótipo `MicParaCaixa/Program.cs` (projeto local fora do repositório; AudioGraph, `QuantumSizeSelectionMode.LowestLatency`, tentativa em `AudioProcessing.Raw` com reserva em `Default`, categoria `Media` para não abaixar a música).

Mudanças em relação ao protótipo:
* Remover toda interação de console (`Console.ReadLine`, `ReadKey`, escolha por número).
* Virar um **processo controlado por JSON Lines** (mesmo espírito do contrato do worker): comandos em `stdin`, eventos em `stdout`, logs livres em `stderr`. Um aplicativo `WinExe` lê/escreve normalmente `stdin/stdout` quando eles são redirecionados por quem o iniciou. Protocolo completo (com `id` ecoado nas respostas e eventos assíncronos sem `id`) em `CONTRACTS.md` §13.
* **Dois motores** (`engine`: `auto` · `wasapi` · `audiograph`):
  * **WASAPI baixa latência** é o padrão, usado no `auto`.
    * Modo compartilhado com `IAudioClient3.InitializeSharedAudioStream` no **menor período do motor de áudio**.
    * Se o período estiver travado por outro app (`E_ENGINE_PERIODICITY_LOCKED`), usa o período atual. Se o driver não suportar, usa o `Initialize` clássico.
    * Stream `RAW` quando o dispositivo aceita, com categoria `Media` (sem *ducking*).
    * Thread MMCSS "Pro Audio" esperando os eventos de captura e de saída (`WaitForMultipleObjects`), com uma fila entre eles.
    * Buffer adaptativo: insere silêncio só quando a saída está quase vazia e a fila também; cresce meio período a cada falha real; corta o excedente uma vez por segundo.
    * Resample linear quando as taxas diferem.
    * O ganho tem rampa, para não estalar.
  * **AudioGraph** é o próprio MicParaCaixa (`LowestLatency`, `Raw` → `Default`, `OutgoingGain`).
    * É a reserva automática quando o WASAPI falha, exceto em `ACCESS_DENIED`/`DEVICE_NOT_FOUND`.
    * Também pode ser escolhido nas Configurações.
* **`Karaoke.exe mic-latency [--engine wasapi|audiograph|both] [--seconds N] [--gain 0.02]`** é uma ferramenta de medição:
  * Liga o retorno com ganho baixo, grava um segundo stream do microfone e um *loopback* da saída, ambos com timestamp QPC.
  * Mede o atraso de ponta a ponta por correlação cruzada (FFT).
  * Exclui só a conversão AD/DA e o caminho acústico.

Comandos e eventos resumidos (detalhes em `CONTRACTS.md` §13):
```json
{"cmd":"list_devices","id":1}
{"cmd":"start","id":2,"input_label":"Microfone (USB Audio)","output_label":"Alto-falantes (Realtek)","gain":1.0,"engine":"auto"}
{"cmd":"set_gain","id":3,"gain":0.8}
{"cmd":"status","id":4}
{"cmd":"stop","id":5}
{"cmd":"quit"}
```
```json
{"event":"ready","protocol_version":1,"engines":["wasapi","audiograph"]}
{"id":2,"event":"started","engine":"wasapi","mode":"raw-parcial","sample_rate":48000,"period_ms":2.67,"latency_ms":14.6,"gain":1.0,"details":{...}}
{"event":"error","code":"ACCESS_DENIED|DEVICE_NOT_FOUND|DEVICE_LOST|GRAPH_FAILED|OUTPUT_FAILED","message":"..."}
```
* **Casamento de dispositivos por nome (label):**
  * O `deviceId` do navegador é opaco e diferente do ID do Windows. O frontend envia o `label` escolhido em *Configurações → Áudio*.
  * O `mic-monitor` procura nesta ordem:
    1. igualdade exata;
    2. igualdade sem os prefixos do Chrome (`Padrão - `, `Default - `, `Comunicação - `…);
    3. "contém", ignorando maiúsculas.
  * Se nada casar → `DEVICE_NOT_FOUND`.
* **Backend:** novo `backend/services/micMonitorService.js` (processo único, iniciado sob demanda, encerrado ao parar) e rotas `GET /api/monitor`, `GET /api/monitor/status`, `GET /api/monitor/devices`, `POST /api/monitor/start`, `PATCH /api/monitor` (`gain`), `POST /api/monitor/stop`. Se `KARAOKE_MIC_MONITOR_CMD` não existir (Linux/WSL), as rotas respondem `501 MONITOR_UNSUPPORTED` e `/api/health` informa `mic_monitor: false`.
* **Frontend:** em *Configurações → Áudio e Microfone*, o card "Retorno do microfone" tem:
  * botão Ativado/Desativado;
  * saída;
  * volume, aplicado ao vivo;
  * motor;
  * estado: atraso estimado e falhas de buffer, atualizado a cada 2 s.

  Usa o microfone escolhido no mesmo card. Fica **desligado por padrão**, com aviso de microfonia ("use fone com fio"). Sem suporte (`GET /api/monitor` → `supported: false`), os controles ficam desabilitados e o motivo aparece. O estado ligado/desligado pertence ao backend: o retorno continua ao trocar de tela.
* **Convivência com a captura do navegador:** ambos abrem o mesmo microfone em modo compartilhado (WASAPI shared), o que o Windows permite. O `mic-monitor` não altera a captura usada para pontuação.

### 6.4 Worker congelado (`karaoke-worker.exe`)
* **Ferramenta:** PyInstaller, modo *onedir* (inicia mais rápido e é menos marcado por antivírus que *onefile*). Reserva: Nuitka (`--standalone`) se houver falso positivo persistente de antivírus.
* **Arquivos novos:** `packaging/worker/entry.py` (chama `karaoke_worker.__main__.main()`), `packaging/worker/karaoke-worker.spec`, `worker/setup/requirements-win-portable.txt` (versões **fixadas** com `==`, geradas a partir de um venv Windows funcional).
* **Coleta obrigatória no `.spec`** (pontos que costumam quebrar):
  * `collect_all("audio_separator")` (traz `models.json`/dados internos do pacote);
  * `collect_data_files("librosa")` e `collect_submodules("librosa")` (o librosa usa *lazy loading*);
  * `collect_dynamic_libs("soundfile")` / dados `_soundfile_data` (traz `libsndfile.dll`);
  * `collect_dynamic_libs("onnxruntime")`;
  * numba/llvmlite (dependências do librosa): incluir e definir `NUMBA_CACHE_DIR=%KARAOKE_TEMP_DIR%\numba` no `entry.py`, porque a pasta do programa pode não ser gravável;
  * `excludes` de pacotes pesados não usados (ex.: `matplotlib`, `tkinter`, `IPython`, testes do `torch`). **`torchvision` não pode ser excluído:** o `onnx2torch` (dependência do `audio-separator`) o importa no carregamento; e os `.pyd` dele (`_C_stable.pyd`, `image_stable.pyd`) são carregados por caminho e precisam ser listados explicitamente em `binaries`;
  * as etapas (`karaoke_worker.steps.*`) entram como `hiddenimports` explícitos (são carregadas com `importlib`).
* **torch:** o `audio-separator` importa `torch` mesmo para modelos ONNX. A wheel do PyPI para Windows (`torch==2.15.0`) já é só CPU (sem CUDA); tamanho final aceitável (ver notas da T5.3).
* **Python do build:** 3.12 **≥ 3.12.1**. O 3.12.0 tem um bug em `code.replace()` (perde a marcação dos locais de compreensões *inlined*, PEP 709) que o PyInstaller dispara em todo módulo; o `scipy.stats` quebra no executável com `NameError: name 'obj' is not defined`. O `build-worker.ps1` recusa 3.12.0.
* **Binários chamados por nome:** `audio-separator` e `pydub` executam `ffmpeg` pelo PATH, ignorando `KARAOKE_FFMPEG`. O worker põe a pasta do ffmpeg/ffprobe resolvidos no início do PATH do próprio processo (`paths.expose_binaries_on_path()`); por isso os arquivos precisam se chamar `ffmpeg.exe`/`ffprobe.exe`.
* **Codificação:** o executável congelado escreve no pipe em cp1252; `util/events.py` força UTF-8 em stdout/stderr (o Node lê UTF-8).
* **Acelerador:** perfil padrão `cpu` (`onnxruntime`). Perfil `directml` (`onnxruntime-directml`, que também traz o provider de CPU) só se validado na T5.9; nunca os dois pacotes no mesmo build (arquitetura §12.2).
* **Mudanças no código Python:**
  * `util/paths.py`: resolve `WORKER_DIR`, `MODELS_DIR`, `PROFILE_FILE`, `FFMPEG`, `FFPROBE`, `YTDLP` seguindo a §5; `hardware.py`, `download.py`, `analyze.py`, `package.py` e `separate.py` passam a usar esse módulo em vez de `shutil.which`/`__file__`.
  * `doctor --json` passa a reportar `mode` (`dev|portable`), `frozen: true|false` e os caminhos efetivos.
* **yt-dlp e JavaScript:** versões recentes do yt-dlp exigem um runtime JS externo para o YouTube e só ativam o `deno` por padrão. Sem runtime, o log mostra `JS runtimes: none` e o aviso de que extrair sem runtime está obsoleto e pode perder formatos. Todas as chamadas passam `--js-runtimes node:<caminho>` (sintaxe confirmada no yt-dlp 2026.12.06): o backend usa `runtimePaths.ytdlp.jsRuntimeArgs` (busca e metadados, com o Node que roda o backend); o worker usa `paths.ytdlp_js_runtime_args()` (etapa `download`), com o `KARAOKE_NODE` que o `processSupervisor` repassa. Isso vale também no dev.

### 6.5 Binários externos (`packaging/deps.json`)
Arquivo versionado com, para cada dependência: `name`, `version`, `url`, `sha256`, `extract` (o que copiar). Fontes:
* Node.js: `https://nodejs.org/dist/v<versão LTS>/node-v<versão>-win-x64.zip` → só `node.exe`.
* ffmpeg: build estática *essentials* para Windows (gyan.dev ou BtbN) → `ffmpeg.exe`, `ffprobe.exe`.
* yt-dlp: `yt-dlp.exe` do GitHub Releases oficial.
* Runtime VC++: copiado do **VC++ Redistributable x64 instalado na máquina de build** (`%SystemRoot%\System32\msvcp140*.dll`, `vcruntime140*.dll` — inclusive `vcruntime140_threads.dll`, exigido pelo `torch_cpu.dll` —, `concrt140.dll`, `vccorlib140.dll`, `vcomp140.dll`), que a licença do Visual C++ permite redistribuir junto da aplicação. O script falha se não encontrar. A lista exige VC++ ≥ 14.40 na máquina de build.

Downloads ficam em `packaging/.downloads/` (ignorada no Git) e são reaproveitados entre builds; o SHA-256 é sempre verificado.

Implementação (T5.4): `packaging/lib/Get-Dependencies.ps1 [-DepsFile] [-DownloadDir] [-OutDir] [-SkipSystemFiles]` monta em `packaging/build/deps/` o layout da pasta portátil (`runtime\node.exe`, `bin\ffmpeg.exe`, `bin\ffprobe.exe`, `bin\yt-dlp.exe`, `licenses\`, `worker\*.dll` do VC++) e grava `deps-manifest.json` (nomes, versões e hashes, para o `version.json` da T5.7). O `deps.json` tem duas listas: `downloads` (tipo `zip`, com `extract` `from`→`to`, ou `file`, com `to`) e `system_files` (VC++). Cada download registra em `sha256_source` de onde veio o hash oficial. Para atualizar uma dependência: trocar `version`/`url`/`sha256` pelo hash publicado na fonte e rodar o script. Scripts `.ps1` do build ficam em **UTF-8 com BOM**, senão o PowerShell 5.1 os lê como ANSI e corrompe os acentos.

### 6.6 Dados, configuração e cache no portátil
* `backend/utils/configLoader.js`: `CACHE_DIR`/`DATA_DIR` passam a vir de `runtimePaths.js`; `loadDefaultConfig()` faz *merge* profundo de `config/default.json` com `<KARAOKE_DATA_DIR>/config.override.json` quando existir.
* `config.override.json` padrão gerado pelo build:
  ```json
  {
    "server": { "port": 37800 },
    "cache": { "auto_cleanup": false, "max_size_gb": 50 },
    "worker": { "device": "cpu" },
    "launcher": { "app_window": true }
  }
  ```
* **Limpeza LRU do cache:** adicionar a chave `cache.auto_cleanup` (padrão `true`, para manter o comportamento atual em dev). No portátil fica `false`: o pendrive não deve apagar músicas sozinho. Quando o espaço livre do volume ficar abaixo de ~500 MB, a UI avisa e oferece a limpeza manual (já prevista na arquitetura §11, "Disco cheio").
* **Temporários de preparo (otimização, T5.10):** hoje o worker escreve direto em `cache/<videoId>/`. Num pendrive isso é lento. A otimização faz o job rodar em `KARAOKE_TEMP_DIR/<videoId>/` e, ao final, mover os arquivos finais para o cache (copiar e apagar, pois `rename` entre volumes falha com `EXDEV`). Opcional: só fazer se a medição da T5.9 mostrar ganho relevante.

### 6.7 Comando de build (`build-portable.cmd`)
Executado **no Windows**, na raiz do repositório:
```powershell
.\build-portable.cmd
```
Equivalente com parâmetros (o `.cmd` só chama o PowerShell com `-ExecutionPolicy Bypass`):
```powershell
powershell -ExecutionPolicy Bypass -File packaging\build-portable.ps1 -IncludeCache -IncludeData -Zip
```
Também exposto como `npm run build:portable`.

| Parâmetro | Padrão | Efeito |
| :--- | :--- | :--- |
| `-IncludeCache` | ligado no `.cmd` | Copia `backend/cache/*` com `status: "ready"` para `data\cache\` (valida cada manifest) |
| `-IncludeData` | ligado no `.cmd` | Copia `players.json` e `history.json` (sem backups) para `data\` |
| `-Variant full\|player` | `full` | `player` omite `worker\` (~600 MB a menos): só toca músicas já processadas |
| `-Zip` | ligado no `.cmd` | Gera `dist\Karaoke-portable-<versão>.zip` |
| `-Clean` | desligado | Apaga `dist\` e `packaging\build\` antes |
| `-SkipSelfTest` | desligado | Pula o `Karaoke.exe --selftest` final |
| `-RebuildWorker` | desligado | Refaz o worker congelado mesmo sem mudanças. Sem ele, o worker só é refeito quando muda o hash de `worker/karaoke_worker/**`, `requirements-win-portable.txt` ou `packaging/worker/*`, gravado em `packaging/build/worker-dist/.source.sha256`. |

Etapas do script (falha na primeira etapa com erro, com mensagem clara):
1. **Pré-requisitos da máquina de build** (só da máquina de build, nunca da máquina-alvo): Windows x64, Node ≥ 20, Python 3.12 do Windows (`py -3.12`), .NET SDK 10, VC++ Redistributable x64. Se o repositório estiver num caminho `\\wsl.localhost\...`, aborta com a instrução de usar o clone no Windows (§7).
2. Lê a versão de `package.json` e o commit (`git rev-parse --short HEAD`).
3. Baixa/verifica os binários de `packaging/deps.json`.
4. Cria `packaging/build/venv-win` (se não existir ou se `requirements-win-portable.txt` mudou), instala os requisitos e o PyInstaller, executa o `.spec` → `worker\`.
5. Copia `worker/models/` (se o modelo configurado não existir, baixa usando o mesmo mecanismo do `install.py`) e grava `accelerator_profile.json`.
6. `dotnet publish` de `native/Karaoke.Native` → `Karaoke.exe`.
7. Copia `backend/` (sem `cache/`, `data/`), `frontend/`, `config/`, `scripts/lib/`, `package.json`, `package-lock.json`; roda `npm ci --omit=dev` dentro de `app\`.
8. Copia o runtime VC++ para `worker\`.
9. Monta `data\` (cache/dados conforme parâmetros + `config.override.json`), `portable.flag`, `LEIA-ME.txt`, `version.json`.
10. Executa `dist\Karaoke\Karaoke.exe --selftest`.
11. Gera o `.zip` e imprime tamanho total e caminho.

Detalhes da implementação (T5.7):
* `dist\Karaoke\` é **recriada a cada build**. Não jogue a partir dela: copie para o pendrive.
* **Músicas embutidas:** só entram as pastas do cache com:
  * `manifest.json` válido;
  * `status: "ready"`;
  * `video_id` igual ao nome da pasta;
  * todos os arquivos de `files` presentes.

  Arquivos `*.tmp`/`*.part` ficam de fora. Pastas ignoradas aparecem no log, com o motivo.
* Os logs do selftest (`data\logs`) são apagados antes do `.zip`.
* O `.zip` é gravado entrada por entrada, com `/` nos nomes e `Karaoke/` na raiz. O `ZipFile` do .NET Framework pode gravar `\`, problema já visto na T5.4.
* O `build-portable.cmd` chama o PowerShell com `-ExecutionPolicy Bypass` (só no processo), para rodar mesmo em máquinas com a política padrão `Restricted`. Com `RemoteSigned`, dá para chamar `powershell -File packaging\build-portable.ps1 ...` direto.
* Chamadas a programas nativos não usam aspas duplas dentro de argumentos: o PowerShell 5.1 as remove.

### 6.8 Teste em "computador formatado" (Windows Sandbox)
O Windows 11 Pro tem o **Windows Sandbox**: uma instância limpa do Windows, descartada ao fechar, sem Node, Python, VC++, Chrome nem nada instalado. Ele reproduz um PC recém-formatado e só tem o Edge, o que também testa a reserva do navegador.

Para ativar uma vez: *Ativar ou desativar recursos do Windows → Área Restrita do Windows*. Exige administrador e reinício.

Como fazer (T5.8):
* **Passo a passo:** `packaging/sandbox/ROTEIRO.md`.
* **Gerar o `.wsb`:** `npm run sandbox:wsb` (`scripts/make-sandbox-wsb.js`) gera `dist\karaoke-test.wsb`. O `.wsb` exige caminhos absolutos do computador, por isso é gerado e fica fora do Git. Mapeamentos:
  * `dist\Karaoke` → `C:\KaraokeSrc` (somente leitura);
  * `packaging\sandbox` → `C:\KaraokeTest` (somente leitura);
  * `dist\sandbox-results` → `C:\Results` (gravável).

  Também liga microfone e rede.
* **`LogonCommand` → `sandbox-logon.cmd`**, numa janela visível:
  1. copia a pasta para `C:\Karaoke`, como quem copia do pendrive;
  2. roda `Karaoke.exe --selftest`;
  3. abre o `Karaoke.exe`;
  4. roda `sandbox-check.mjs` no `node.exe` da própria pasta.

  O `sandbox-check.mjs` confere:
  * backend e health, com tentativas extras porque o antivírus atrasa a 1ª execução;
  * frontend;
  * Biblioteca e áudio servido;
  * navegador usado (lido do `launcher.log`);
  * retorno do microfone com volume 0;
  * **preparo de uma música nova** curta, buscada no YouTube.

  Relatórios e logs voltam para `dist\sandbox-results\`.
* **Depois, o roteiro manual:** permitir o microfone, tocar e pontuar, ligar o retorno e sair pela bandeja.
* **Checagem estática de DLLs** (`packaging/sandbox/check_dll_imports.py`, com o `pefile` do venv de build), que roda também **em todo build** (etapa 9b):
  * Lê as importações de todos os `.exe`/`.dll`/`.pyd` da pasta.
  * Falha se alguma DLL do runtime VC++ não tiver cópia local que o carregador encontre. Contam como local a pasta do binário, `worker\`, `_internal\` e as pastas que os pacotes registram (`*.libs` do delvewheel e `torch\lib`).
  * Falha também se alguma DLL não existir nem na pasta nem no System32.
  * Não pega DLLs carregadas por caminho em tempo de execução: o Sandbox continua necessário.

## 7. Fluxo de Desenvolvimento (WSL2 → Windows)

**Problema:** o repositório está no WSL2 (`/home/will/dev/game-karaoke-by-willian`), o protótipo do microfone está no Windows (OneDrive), e o produto final é Windows. Acessar `\\wsl.localhost\...` a partir do Windows é lento, o `cmd`/PowerShell não trabalham bem com caminho UNC como pasta atual, e o PyInstaller/`dotnet publish` precisam rodar no Windows.

**Decisão:** o **clone principal passa a ser no Windows**, em `C:\dev\game-karaoke-by-willian` (fora do OneDrive, para não sincronizar `node_modules`, venvs e `dist`). O GitHub continua sendo a fonte de verdade entre os ambientes.

Passos (T5.0):
1. `git clone https://github.com/willianbatist/game-karaoke-by-willian C:\dev\game-karaoke-by-willian`.
2. Copiar do WSL os dados ignorados pelo Git (`backend/cache`, `backend/data`, `worker/models`) com `robocopy \\wsl.localhost\Ubuntu\home\will\dev\game-karaoke-by-willian\backend\cache C:\dev\game-karaoke-by-willian\backend\cache /E`.
3. Trazer o MicParaCaixa para dentro do repositório, em `native/Karaoke.Native/` (o protótipo original pode ficar no OneDrive como referência).
4. Instalar no Windows (só na máquina de desenvolvimento): Node 20+ LTS, Python 3.12, .NET SDK 10, Git, e criar o venv de dev do worker com `py -3.12 worker\setup\install.py --accelerator cpu`. Colocar ffmpeg/yt-dlp no PATH ou rodar `npm run build:portable` uma vez (os binários baixados podem ser apontados via `KARAOKE_*`).
   * **Antivírus que inspeciona HTTPS (ex.: Kaspersky):** ele assina as conexões com uma raiz própria que o Windows confia, mas o `pip` antigo (23.x, que vem com o Python 3.12.0) usa só a lista `certifi` e falha com `CERTIFICATE_VERIFY_FAILED ... self-signed certificate in certificate chain`. Solução: atualizar o `pip` do venv para ≥ 24.2 (que usa o repositório de certificados do Windows via `truststore`). Para o primeiro `pip install --upgrade pip`, passar `--cert` com um PEM das raízes confiáveis do Windows exportadas de `Cert:\LocalMachine\Root`. **Nunca** usar `--trusted-host` (desliga a verificação). O `build-portable.ps1` deve garantir `pip >= 24.2` no venv de build antes de instalar qualquer pacote.
5. Rodar `npm test` e `npm start` no Windows e validar o fluxo completo antes de começar a T5.1.
6. Abrir a sessão do Claude Code em `C:\dev\game-karaoke-by-willian`: edição, testes, `dotnet` e PyInstaller rodam nativamente.

O clone do WSL pode continuar existindo para testar o comportamento Linux (`git pull`), mas não é mais o principal. Commits só de um lugar por vez, para evitar conflito.

---

## 8. Tarefas

### `T5.0` — Migrar o ambiente de desenvolvimento para Windows
* **Status:** `[x] FINALIZADA`
* **Arquivos:** nenhum de código; `README.md` (seção "Desenvolvimento no Windows").
* **Detalhes de Implementação:** §7.
* **Critérios de Aceitação:** em `C:\dev\game-karaoke-by-willian`, `npm test` passa; `npm start` serve o jogo; uma música do cache copiado toca e pontua; uma música nova é preparada do início ao fim no Windows.
* **Notas de Execução / Handoff:**
  * Clone em `C:\DEV\game-karaoke-by-willian`; `backend/cache` (12 pastas, ~470 MB), `backend/data` e `worker/models` copiados do WSL com `robocopy`.
  * `npm ci` ok; `npm test`: 59/59 (3 execuções). Corrigida falha intermitente só do Windows (`ENOTEMPTY` ao apagar pasta temporária nos testes): `fs.rm*` dos testes agora usam `maxRetries: 5, retryDelay: 100`.
  * Venv do worker criado com `py -3.12 worker\setup\install.py --accelerator cpu --skip-model` (o `py` padrão da máquina é 3.15, sem suporte nas libs de IA). O Kaspersky intercepta HTTPS: ver nota no §7 passo 4.
  * `install.py` não registrava o pacote `karaoke_worker` no venv (no WSL existia um `karaoke_worker.pth` criado à mão). Agora grava o `.pth` automaticamente.
  * `npm start`: `/api/health` responde com worker ok (perfil `cpu`, yt-dlp, modelo); biblioteca com 11 músicas prontas; busca no YouTube ok; FLAC servido; frontend ok. Status `degraded` só porque **falta o ffmpeg no Windows**.
  * ffmpeg 9.1 instalado via `winget install --id Gyan.FFmpeg -e`; `/api/health` passa a `ok`.
  * Preparo de música nova de ponta a ponta no Windows (`A9kTV-wpiWk`, 199 s de áudio, CPU): **pronta em ~86 s** (separação ~65 s, pitch + análise + empacotamento ~10 s). Gerou FLACs, `pitch_map.json`, letra sincronizada e compatibilidade final `good`. Atenção: `GET /api/jobs/:id` devolve o estado no campo `state` (não `status`).
  * Validação manual no Chrome (tocar e pontuar com microfone real) feita pelo usuário. MicParaCaixa ainda não foi trazido para `native/` (fica para a T5.5).
  * `worker/accelerator_profile.json` está versionado apesar do `.gitignore`; é específico de cada máquina (caminho do Python). Não commitar as mudanças locais dele.

### `T5.1` — Contrato de ambiente e resolvedores de caminho
* **Status:** `[x] FINALIZADA`
* **Arquivos:**
  * `backend/utils/runtimePaths.js` (novo)
  * `backend/utils/configLoader.js`, `scripts/lib/venvPaths.js`, `backend/services/processSupervisor.js`, `backend/routes/health.js`, `backend/routes/prepare.js`, `backend/services/youtubeSearchService.js`
  * `worker/karaoke_worker/util/paths.py` (novo), `util/hardware.py`, `steps/download.py`, `steps/analyze.py`, `steps/package.py`, `steps/separate.py`
  * `scripts/test-runtime-paths.js` (novo)
* **Detalhes de Implementação:** §5 e §6.4 (mudanças no código Python). `processSupervisor` usa `KARAOKE_WORKER_CMD` **sem** `baseArgs` `-m karaoke_worker` quando definido. Remover a duplicação de resolução do yt-dlp entre `prepare.js` e `youtubeSearchService.js` (ambos passam a usar `runtimePaths`).
* **Critérios de Aceitação:** sem variáveis `KARAOKE_*`, todos os testes atuais passam inalterados (dev no WSL e no Windows); com as variáveis, backend e worker usam exclusivamente os caminhos informados (teste automatizado com diretórios temporários).
* **Notas de Execução / Handoff:**
  * Node: `backend/utils/runtimePaths.js` (`resolveRuntimePaths(env, options)` puro + singleton `runtimePaths`). `configLoader.js` mantém os mesmos exports (`ROOT_DIR`, `CACHE_DIR`, `DATA_DIR`...) derivados dele. `processSupervisor`, `health`, `prepare`, `youtubeSearchService` e a porta do `server.js` usam `runtimePaths`; a resolução duplicada do yt-dlp em `prepare.js`/`youtubeSearchService.js` foi removida (`YTDLP_BIN` continua aceito como legado). `scripts/lib/venvPaths.js` continua sendo o fallback de dev e segue usado por `doctor.js`, `update-ytdlp.js` e `spike-benchmark.js` (ferramentas de dev; `update-ytdlp` será adaptado na T5.4).
  * `/api/health` passou a incluir `mode` (`dev|portable`).
  * Python: `worker/karaoke_worker/util/paths.py` (funções que leem o ambiente a cada chamada). Variável apontando para arquivo inexistente **não** cai no PATH (o doctor reporta ausência). Adicionadas `KARAOKE_WORKER_DIR` e o uso de `KARAOKE_APP_DIR`/`KARAOKE_DATA_DIR` pelo worker (tabela da §5 atualizada). `doctor --json` ganhou `mode`, `frozen` e `paths` (campos aditivos; registrar em `CONTRACTS.md` §2.4 na T5.11).
  * Testes: `scripts/test-runtime-paths.js` (6 casos, inclusive processo Node real e `paths.py` no venv). Suíte: 65/65.
  * Validação manual: backend + worker num ambiente portátil simulado (pasta temporária, porta 37800, ffmpeg/yt-dlp copiados para `bin\`, **ffmpeg removido do PATH**): health `ok`/`portable`, biblioteca e jogadores lidos da pasta de dados, busca via `bin\yt-dlp.exe`, etapa `download` do worker ok. Modo dev sem variáveis inalterado (porta 3000, `backend/cache`).
  * `worker/accelerator_profile.json` removido do controle de versão (`git rm --cached`; já estava no `.gitignore`).

### `T5.2` — Pasta de dados portátil, `config.override.json` e cache sem limpeza automática
* **Status:** `[x] FINALIZADA`
* **Arquivos:** `backend/utils/configLoader.js`, `backend/services/cacheManager.js`, `config/default.json` (`cache.auto_cleanup: true`), `scripts/test-config-override.js` (novo)
* **Detalhes de Implementação:** §6.6.
* **Critérios de Aceitação:** *merge* profundo testado; com `auto_cleanup: false` nenhuma música é removida mesmo acima de `max_size_gb`; aviso de pouco espaço livre aparece em `/api/health`.
* **Notas de Execução / Handoff:**
  * `configLoader.loadDefaultConfig({ configDir, dataDir })`: lê `config/default.json` e aplica `deepMerge` com `<DATA_DIR>/config.override.json` (objetos mesclados; escalares e arrays substituídos). No dev o arquivo seria `backend/data/config.override.json` (ignorado pelo Git). Override com BOM é aceito; JSON inválido ou que não seja objeto é **ignorado com `console.warn`** (não derruba o app). `/api/config` e a porta do `server.js` passam a refletir o override (`KARAOKE_PORT` continua tendo prioridade).
  * `config/default.json`: novas chaves `cache.auto_cleanup: true`, `cache.min_free_mb: 500` e `worker.device: "auto"`.
  * `cacheManager`: opções `autoCleanup` e `minFreeMb`; `enforceLru` retorna `{ removed: [], skipped: true }` quando desligado; novo `getDiskSpace()` (`fs.statfsSync` no volume do cache).
  * `/api/health`: `cache.auto_cleanup` e `cache.disk` (`free_bytes`, `min_free_bytes`, `low_space`). A exibição do aviso na interface fica para quando a UI consumir o campo (não está no escopo desta task).
  * `jobQueue`: `options.device` do `job.json` vem de `worker.device` (antes era sempre `"auto"`). O worker continua lendo `config/default.json` direto só para valores que não vêm no `job.json` (ex.: limiares do `analyze`); o override não se aplica a eles.
  * Testes: `scripts/test-config-override.js` (11 casos). Suíte: 76/76.
  * Validação ao vivo: pasta de dados com override (porta 37800, `auto_cleanup: false`) e sem `KARAOKE_PORT` → backend na 37800, `mode=portable`, `auto_cleanup=false`, disco reportado. Dev sem variáveis inalterado (3000, `auto_cleanup=true`, 12 músicas).

### `T5.3` — Worker congelado com PyInstaller
* **Status:** `[x] FINALIZADA`
* **Dependências:** `T5.0`, `T5.1`
* **Arquivos:** `packaging/worker/entry.py`, `packaging/worker/karaoke-worker.spec`, `packaging/worker/build-worker.ps1`, `worker/setup/requirements-win-portable.txt`, `worker/karaoke_worker/util/events.py`, `worker/karaoke_worker/util/paths.py`, `worker/karaoke_worker/__main__.py`, `worker/karaoke_worker/steps/separate.py`, `.gitignore`
* **Detalhes de Implementação:** §6.4.
* **Critérios de Aceitação:** em pasta isolada (fora do repo, sem venv no PATH), `karaoke-worker.exe doctor --json` retorna `ok` com `frozen: true`; `karaoke-worker.exe run --job <job.json>` processa uma música completa (download → package) gerando FLACs e `pitch_map.json` equivalentes aos do dev; tamanho da pasta registrado nas notas.
* **Notas de Execução / Handoff:**
  * Build: `powershell -File packaging\worker\build-worker.ps1 [-Clean] [-OutDir <pasta>]`. Cria o venv `packaging\build\venv-win` (`py -3.12`, recriado quando o SHA-256 de `requirements-win-portable.txt` muda), garante pip ≥ 24.2 (truststore; *bootstrap* com as raízes do Windows exportadas para PEM, nunca `--trusted-host`), instala as dependências fixadas + `pyinstaller==6.22.3` e gera `packaging\build\worker-dist\karaoke-worker\` com `accelerator_profile.json` (`cpu`, `frozen: true`). Tempo: ~125 s (venv já pronto); venv do zero leva alguns minutos a mais.
  * `requirements-win-portable.txt`: `pip freeze` do venv de dev Windows, sem `yt-dlp` (vem como `.exe` na T5.4), `setuptools` e `wheel`.
  * Tamanho: **749 MB** a pasta do worker; ~800 MB com `models\UVR_MDXNET_KARA_2.onnx`.
  * Problemas encontrados e correções: (1) Python **3.12.0** quebra o `scipy` congelado (bug do `code.replace()`, ver §6.4): atualizado para 3.12.10 e o script recusa 3.12.0; (2) etapas não encontradas (`STEP_NOT_IMPLEMENTED`): `hiddenimports` explícitos a partir de `steps/*.py`; (3) acentos corrompidos no pipe (cp1252): UTF-8 forçado em `events.py`; (4) `audio-separator` sem ffmpeg no PATH: `paths.expose_binaries_on_path()` no início do `main()`; (5) `torchvision` necessário (`onnx2torch`) e seus `.pyd` incluídos explicitamente; (6) erros inesperados e falha de import do separador agora gravam o traceback completo no stderr.
  * Aviso inofensivo no build: `tbb12.dll` não encontrada (dependência opcional do `tbbpool` do numba; o numba usa outra camada de *threading*).
  * Validação em pasta isolada (`%TEMP%\karaoke-t53-iso`, layout do portátil: `worker\`, `app\config\`, `bin\` com ffmpeg/ffprobe/yt-dlp, `data\`, `tmp\`; PATH sem Python, venv, ffmpeg, Node e Git; tudo via `KARAOKE_*`): `doctor --json` ok com `mode: portable`, `frozen: true`, `python_version 3.12.10` e caminhos da pasta isolada. Job completo de `A9kTV-wpiWk` (199 s de áudio, CPU) em **86 s** (download 3 s, separação 72 s, pitch 10 s, análise + empacotamento 1 s), o mesmo tempo do dev.
  * Equivalência com o dev: `pitch_map.json` com os mesmos 9914 frames, 100% de concordância voz/silêncio e 100% dos frames com voz a ≤ 0,1 semitom; FLACs com mesma duração/taxa; métricas de compatibilidade idênticas; status `ready`.
  * Inicialização: **0,9 s** (`doctor`) com os arquivos já conhecidos pelo antivírus; **~36 s** na primeira execução de uma pasta recém-copiada (varredura do antivírus em ~750 MB). Isso se repete no primeiro uso em cada PC: o launcher (T5.6) deve mostrar "Preparando…" e não tratar a demora como erro.
  * Suíte: 76/76.

### `T5.4` — Dependências binárias fixadas (`deps.json`)
* **Status:** `[x] FINALIZADA`
* **Arquivos:** `packaging/deps.json`, `packaging/lib/Get-Dependencies.ps1`, `scripts/test-deps.js` (novo), `backend/utils/runtimePaths.js`, `backend/routes/prepare.js`, `backend/services/youtubeSearchService.js`, `backend/services/processSupervisor.js`, `worker/karaoke_worker/util/paths.py`, `worker/karaoke_worker/steps/download.py`, `scripts/update-ytdlp.js`, `scripts/test-runtime-paths.js`, `packaging/worker/build-worker.ps1` (BOM). O `.gitignore` já tinha sido feito na T5.3.
* **Detalhes de Implementação:** §6.5 e passagem de `--js-runtimes` ao yt-dlp (§6.4).
* **Critérios de Aceitação:** download idempotente com verificação SHA-256 (hash errado → falha); busca e download pelo `yt-dlp.exe` empacotado funcionam usando o `node.exe` empacotado como runtime JS.
* **Notas de Execução / Handoff:**
  * Versões fixadas (hashes conferidos em duas fontes oficiais quando havia): **Node 26.14.0 LTS** (`SHASUMS256.txt`); **ffmpeg 9.1 essentials** do gyan.dev via GitHub `GyanD/codexffmpeg` (digest do asset + `.sha256` do gyan.dev); **yt-dlp 2026.12.06** (`SHA2-256SUMS` + digest do asset). Downloads: 39 + 114 + 23 MB, ~9 s na primeira vez. Nas seguintes, tudo é reaproveitado pelo hash.
  * Tamanhos no portátil: `node.exe` 95 MB, `ffmpeg.exe` + `ffprobe.exe` 211 MB (a build *essentials* é estática), `yt-dlp.exe` 23 MB, VC++ ~2 MB. Licenças do Node e do ffmpeg vão para `licenses\`.
  * VC++: o PyInstaller já leva `vcruntime140*`/`msvcp140*`/`vcomp140` para `_internal\`. O script copia o conjunto completo do VC++ 14.51 instalado na máquina de build (10 DLLs) para `worker\` por segurança; a T5.8 (Sandbox) confirma se é necessário.
  * `--js-runtimes node:<caminho>` em todas as chamadas do yt-dlp (backend e worker). Até aqui o dev também rodava **sem** runtime JS (`JS runtimes: none` e aviso de formatos faltando).
  * `update-ytdlp.js`: no modo portátil roda `yt-dlp.exe -U` no `KARAOKE_YTDLP`; no dev continua com `pip` no venv.
  * Correções encontradas: zips gerados por algumas ferramentas do Windows usam `\` nos nomes internos (a extração compara normalizado); `.ps1` sem BOM corrompia acentos no PowerShell 5.1 (inclusive no `build-worker.ps1` da T5.3), agora em UTF-8 com BOM.
  * Testes: `scripts/test-deps.js` (5 casos com URLs `file://`, sem rede: download e reaproveitamento, hash errado falha sem deixar arquivo, cache corrompido baixado de novo, destino fora da pasta recusado, validação do `deps.json` do projeto) e 1 caso novo em `test-runtime-paths.js` (`jsRuntimeArgs`). Suíte: 82/82.
  * Validação manual com PATH **sem** Node, Python, ffmpeg nem yt-dlp: `yt-dlp.exe -v --js-runtimes node:<runtime\node.exe>` mostra `JS runtimes: node-26.14.0` e resolve os desafios JS com o node empacotado. Cadeia portátil completa, com o backend rodando no `runtime\node.exe` empacotado, worker congelado e ffmpeg/yt-dlp de `bin\`: health `ok`/`portable`, busca com 10 resultados em 3,8 s, preparo de `A9kTV-wpiWk` até `ready` em 96 s (FLACs, `pitch_map.json`, letra).

### `T5.5` — `mic-monitor` (a partir do MicParaCaixa) + rotas e opção no frontend
* **Status:** `[x] FINALIZADA`
* **Dependências:** `T5.0`
* **Arquivos:** `native/Karaoke.Native/` (`Program.cs` com seleção de modo, `MicMonitor/*.cs`), `backend/services/micMonitorService.js`, `backend/routes/monitor.js`, `backend/server.js`, `backend/routes/health.js`, `backend/utils/runtimePaths.js`, `frontend/src/views/settingsView.js`, `frontend/src/api.js`, `frontend/src/store.js`, `frontend/i18n/*.json`, `frontend/styles/settings.css`, `.gitignore`, `docs/CONTRACTS.md` (novo § do protocolo), `scripts/test-mic-monitor-service.js` + `scripts/fake-mic-monitor.js` (processo falso, como o `fake-worker.js`)
* **Detalhes de Implementação:** §6.3.
* **Critérios de Aceitação:** em *Configurações → Áudio*, ligar o retorno faz a voz sair na saída escolhida com latência perceptivelmente menor que o *monitoring* do Web Audio (registrar `graph_latency_ms` nas notas); trocar o ganho funciona sem reiniciar; `ACCESS_DENIED` mostra a instrução de privacidade do Windows; no Linux/WSL a opção aparece desabilitada com o motivo.
* **Notas de Execução / Handoff:**
  * **Projeto nativo:**
    * `native/Karaoke.Native` (.NET 10, `net10.0-windows10.0.19041.0`, `WinExe`, `AssemblyName` `Karaoke`).
    * `dotnet build -c Release` gera `bin/Release/.../Karaoke.exe`, que o backend de dev encontra sozinho.
    * Modos: `mic-monitor`, `mic-latency`. Qualquer outro argumento é o *placeholder* do launcher (T5.6).
  * **Hardware de teste:**
    * Microfone "Microfone (Brio 100)" (USB): período fixo de 480 quadros (10 ms), sem RAW.
    * Saída "Alto-falantes (High Definition Audio Device)": período mínimo de 128 quadros (2,67 ms), RAW suportado. Daí o modo `raw-parcial`.
    * O período do mic (480) é maior que o buffer da saída (280). O primeiro desenho (encher a saída a cada pacote do mic) falhava com `AUDCLNT_E_BUFFER_TOO_LARGE`. Por isso o motor usa dois eventos e uma fila.
  * **Latência medida com `mic-latency`** (ponta a ponta, sem AD/DA):
    * WASAPI e AudioGraph ficam **iguais**, ~30 ms. Ambos são bimodais (~20 ou ~30 ms conforme a fase entre os relógios).
    * A primeira medição sugeria o AudioGraph 10 ms à frente; as repetições mostraram que era essa bimodalidade.
    * Composição no WASAPI:
      * idade do pacote capturado de 14,5–17,6 ms: 10 ms de pacote USB + ~4,5 ms de entrega do Windows;
      * fila média até tocar de 4,1 ms, contra um piso de 1 período de saída (2,67 ms);
      * o resto é o caminho fixo do Windows e da placa.
    * `latency_ms` (o que o app mede) ≈ 14,6 ms. `graph_latency_ms` do AudioGraph = 2,7 ms, mas não inclui a captura.
    * **Conclusão:** do lado do app estamos a ~1,4 ms do piso do modo compartilhado. O que domina é o microfone USB.
    * O modo exclusivo não é opção: ele tomaria o microfone e quebraria a captura do Chrome usada na pontuação.
    * Para reduzir mais, é preciso hardware: microfone na entrada P2/onboard ou interface de áudio com período menor.
    * O WASAPI fica como padrão (`auto`) porque mantém o atraso estável e mede as próprias falhas.
  * **Tempos:** ligar leva ~140 ms pelo backend e ~165 ms clicando no frontend. O ganho muda sem reiniciar.
  * **Validado com hardware real:**
    * o label "Padrão - Microfone (Brio 100)", vindo do Chrome, casa com o dispositivo certo;
    * `DEVICE_NOT_FOUND` → 404;
    * `stop` encerra o processo nativo;
    * `/api/health` traz `mic_monitor: true`;
    * no frontend: trocar o motor com o retorno ligado reinicia nele, e sair e voltar da tela mantém o estado.
  * **Não validado:**
    * `ACCESS_DENIED` real (exigiria mudar a privacidade do Windows). Coberto pelo processo falso e pela mensagem do frontend.
    * Comparação subjetiva com o *monitoring* do Web Audio. O app não tinha esse recurso no frontend, então não há base no mesmo app.
  * **Testes:** `scripts/test-mic-monitor-service.js` cobre 7 casos com o processo falso:
    * sem suporte → 501;
    * fluxo completo;
    * 403/404;
    * erro assíncrono;
    * validação;
    * encerramento por ociosidade e recriação;
    * processo morto → `MONITOR_EXITED`.

    Suíte: 89/89 (no PowerShell; no Git Bash, 3 asserções acentuadas de `test-deps.js` falham pela *code page* do console, sem relação com a T5.5).

### `T5.6` — Launcher (`Karaoke.exe`)
* **Status:** `[x] FINALIZADA`
* **Dependências:** `T5.1`, `T5.2`
* **Arquivos:** `native/Karaoke.Native/Launcher/*.cs` (`LauncherApp`, `PortableLayout`, `BackendProcess`, `JobObject`, `BrowserLauncher`, `SelfTest`, `LauncherLog`), `Program.cs`, `Karaoke.Native.csproj`, ícone `native/Karaoke.Native/karaoke.ico` + `tools/make_icon.py`, `backend/server.js` (`watchStdinLifeline`), `backend/utils/runtimePaths.js` (`stdinLifeline`), `scripts/test-launcher-lifeline.js`
* **Detalhes de Implementação:** §6.1 e §6.2.
* **Critérios de Aceitação:** duplo clique abre o jogo no Chrome (ou Edge, se não houver Chrome); segundo duplo clique só abre o navegador; *Sair* na bandeja encerra node, worker e mic-monitor (verificar no Gerenciador de Tarefas); matar o `Karaoke.exe` à força também encerra os filhos; `--selftest` retorna 0 numa pasta válida e ≠0 com relatório quando falta um binário.
* **Notas de Execução / Handoff:**
  * **Teste numa pasta portátil montada à mão** em `%TEMP%`, com as peças da T5.3/T5.4 e o build Release do `Karaoke.exe` (a montagem automática é a T5.7). Resultados:
    * **`--selftest`** → código 0 em 50 s. O *doctor* do worker congelado levou **40 s na 1ª execução**: o antivírus examina os ~760 MB recém-copiados. O doctor do `/api/health` logo depois levou 2,9 s.
    * **Sem `bin\yt-dlp.exe`** → código 1, com `yt_dlp: não encontrado` e `backend_health: status=degraded` no relatório.
    * **Duplo clique:**
      * backend pronto em ~0,55 s;
      * Chrome aberto com `--app` (janela "Karaokê Local");
      * do clique até o backend responder, 0,67 s.
    * **2º duplo clique** → só abre o navegador e sai em 0,16 s. Continua um único launcher.
    * **Matar o `Karaoke.exe` à força**, com o retorno do microfone ligado → node, `Karaoke.exe mic-monitor` e conhost encerrados na hora; a porta fica livre.
    * **Porta 37800 ocupada** → aviso e saída, sem iniciar o node.
    * **Sem `runtime\node.exe`** → janela "A pasta do Karaokê está incompleta. Faltam: runtime\node.exe".
  * **Porta ocupada:** a checagem é um *bind* de teste em `127.0.0.1`, que é instantâneo. A 1ª versão usava *connect*, e um *connect* numa porta fechada no Windows custava ~400 ms na abertura.
  * **Não validado aqui:**
    * O clique real em *Sair* na bandeja: o controle do computador só permitia clique esquerdo. O caminho de código é o mesmo `BackendProcess.Stop` que o `--selftest` usa, e o log do backend registrou "Launcher encerrou: desligando o servidor.". Falta conferir no Gerenciador de Tarefas.
    * A reserva Edge/navegador padrão: esta máquina tem Chrome.
  * **Risco para T5.8/T5.9:** o `/api/health` dá 15 s ao *doctor* do worker. No primeiro uso num PC novo (40 s medidos aqui), o primeiro *health* pode sair `degraded` até o antivírus terminar. Medir na T5.8 e, se preciso, aumentar o timeout no modo portátil.
  * **Testes:** `scripts/test-launcher-lifeline.js`, 3 casos:
    * a variável `KARAOKE_STDIN_LIFELINE`;
    * o backend real sai com código 0 ao fechar o `stdin`, mesmo com conexão keep-alive aberta;
    * no dev, fechar o `stdin` não derruba o servidor.

### `T5.7` — Script de build (`build-portable.cmd` / `npm run build:portable`)
* **Status:** `[x] FINALIZADA`
* **Dependências:** `T5.3`, `T5.4`, `T5.5`, `T5.6`
* **Arquivos:** `build-portable.cmd`, `packaging/build-portable.ps1`, `packaging/portable/LEIA-ME.txt`, `packaging/portable/config.override.json`, `package.json` (script `build:portable`), `scripts/test-build-portable.js`
* **Detalhes de Implementação:** §6.7.
* **Critérios de Aceitação:** a partir de um clone limpo + cache copiado, `.\build-portable.cmd` gera `dist\Karaoke\` e o `.zip` sem intervenção manual; uma segunda execução reaproveita downloads e venv de build; músicas embutidas aparecem na Biblioteca do portátil.
* **Notas de Execução / Handoff:**
  * **1º build** (`-IncludeCache -IncludeData -Zip`): 5 min 12 s.
    * Downloads e venv de build já existiam, da T5.3/T5.4. O worker foi refeito porque ainda não havia o carimbo de hash.
    * Ignorou `wzETNhFg_GE` (sem `manifest.json`) e embutiu 12 músicas (504 MB), `players.json` e `history.json`.
    * Selftest todo `ok`.
    * Pasta de 1,77 GB e `.zip` de 1,0 GB.
  * **2º build:** 1 min 47 s. Downloads verificados pelo hash, worker reaproveitado, `npm ci` em 4 s. O resto é o `dotnet publish`, as cópias (~1,8 GB) e o `.zip`.
  * **`.zip`:** 4.294 entradas, todas sob `Karaoke/` e nenhuma com `\`.
  * **Portátil aberto pelo `Karaoke.exe` gerado:**
    * `GET /api/songs` → 12 músicas;
    * `instrumental.flac` servido (HTTP 200, 23,5 MB);
    * 2 jogadores.

    Ao matar o launcher, não sobrou processo.
  * **Correção encontrada:** `py -3.12 -c '...print(".".join(...))'` falhava porque o PowerShell 5.1 remove as aspas duplas internas ao chamar programas nativos. Hoje a sonda usa `sys.version.split()[0]`.
  * **Não validado:**
    * O build a partir de um **clone limpo**: venv de build novo (download do torch etc.) e modelo baixado pelo `audio-separator`. O caminho existe no script (etapa 5 e `build-worker.ps1`), mas aqui tudo foi reaproveitado. Para exercitar: `build-portable.cmd -Clean` (refaz tudo, inclusive o venv).
    * O `.cmd` em si: rodei o `.ps1` direto, com a política `RemoteSigned` do usuário. O `.cmd` só acrescenta `-ExecutionPolicy Bypass` e os parâmetros padrão.
    * A variante `player`.
  * **Testes:** `scripts/test-build-portable.js` (5 casos):
    * `config.override.json` igual ao §6.6 e só com chaves conhecidas;
    * marcadores e instruções do `LEIA-ME.txt`;
    * `.cmd` com CRLF e parâmetros padrão;
    * `.ps1` com BOM;
    * `dist/` e `packaging/build/` ignorados.

### `T5.8` — Validação em máquina limpa (Windows Sandbox)
* **Status:** `[~] EM ANDAMENTO` — tudo pronto e validado no host; falta rodar no Windows Sandbox, que **não está ativado** nesta máquina (exige administrador e reinício, a cargo do usuário).
* **Dependências:** `T5.7`
* **Arquivos:** `packaging/sandbox/` (`sandbox-logon.cmd`, `sandbox-check.mjs`, `check_dll_imports.py`, `ROTEIRO.md`), `scripts/make-sandbox-wsb.js` (gera `dist\karaoke-test.wsb`), `package.json` (`sandbox:wsb`), `packaging/deps.json`, `packaging/build-portable.ps1` (etapa 9b), `scripts/test-sandbox-config.js`
* **Detalhes de Implementação:** §6.8. Roteiro manual: abrir → permitir microfone no Edge → tocar uma música embutida → pontuar → preparar uma música nova → ligar o retorno do microfone → fechar pela bandeja.
* **Critérios de Aceitação:** o roteiro completo funciona no Sandbox sem instalar nada; nenhum erro de DLL ausente; resultado registrado nas notas.
* **Notas de Execução / Handoff:**
  * **Ponto de parada:** ativar a *Área Restrita do Windows* e então:
    1. `build-portable.cmd`;
    2. `npm run sandbox:wsb`;
    3. dois cliques em `dist\karaoke-test.wsb`;
    4. seguir o `packaging/sandbox/ROTEIRO.md`;
    5. registrar aqui o `dist\sandbox-results\sandbox-report.json` e o resultado do roteiro manual.
  * **Bug encontrado e corrigido** (pela checagem estática de DLLs):
    * O `torch_cpu.dll` importa `VCRUNTIME140_THREADS.dll`, que não estava na lista do VC++ do `deps.json`.
    * Nesta máquina funcionava porque o VC++ está instalado no System32. Num PC formatado, o worker quebraria ao importar o torch (separação, ou seja, preparar músicas).
    * Correção: `vcruntime140_threads.dll` foi adicionado ao `deps.json`, e o build passou a rodar a checagem e a falhar se faltar DLL do VC++.
    * Resultado: 290 binários, 274 importações do VC++, todas com cópia local. Único aviso: `tbb12.dll`, opcional; o numba usa outra camada de threads, igual no dev.
  * **`sandbox-check.mjs` validado no host** contra `dist\Karaoke`:
    * health `ok` na 1ª tentativa;
    * Biblioteca com 12 músicas e áudio servido (206);
    * navegador: Chrome `--app`;
    * retorno em WASAPI `raw-parcial`, 14 ms;
    * música nova preparada de ponta a ponta pelo worker congelado: "Parabéns", 53 s de áudio, pronta em **46 s** em CPU.
  * Build com a correção: 1 min 46 s.

### `T5.9` — Validação em hardware fraco e pendrive
* **Status:** `[~] EM ANDAMENTO` — medido no notebook alvo (i3-7020U, 4 GB): preparo em 9,4 min, sem travar, então não precisa de perfil leve. Falta rodar a partir do pendrive, com o Karaoke fechado, e medir a abertura e a RAM com e sem vídeo (a cargo do usuário).
* **Dependências:** `T5.8`
* **Arquivos:** `packaging/bench/` (`portable-bench.mjs`, `Medir-desempenho.cmd`; o build copia para `tools\` da pasta portátil), `packaging/build-portable.ps1`, `packaging/portable/LEIA-ME.txt`, `scripts/test-bench.js`
* **Detalhes de Implementação:** rodar a partir de pendrive num notebook i3 7ª geração / 4 GB / Windows 10. Medir: tempo de abertura até o jogo, RAM durante o jogo (com e sem vídeo), tempo e pico de RAM para preparar uma música de ~4 min, `graph_latency_ms` do mic-monitor. Testar `worker.device: "directml"` se houver GPU dedicada disponível em outro PC.
* **Critérios de Aceitação:** números registrados nas notas; se preparar música travar a máquina ou passar de ~20 min, abrir task de "perfil leve" (hop maior no pYIN, segmentação na separação) antes de declarar a fase concluída.
* **Notas de Execução / Handoff:**
  * **Ponto de parada:** no notebook, copiar a pasta `Karaoke` para o pendrive. Depois:
    1. fechar o Karaoke, o Chrome e o Edge;
    2. dar dois cliques em `tools\Medir-desempenho.cmd`;
    3. durante os 8 min de amostragem de RAM, jogar uma música **com** vídeo e depois uma **sem** vídeo, anotando os horários;
    4. trazer o `data\logs\bench-*.json` e registrar aqui.

    Observar também se a máquina "trava" (mouse e janela sem responder) durante o preparo.
  * **Ferramenta (`tools\portable-bench.mjs`):** roda com o `node.exe` da pasta, sem instalar nada. Mede:
    * abertura até o servidor e a página responderem, e o 1º `/api/health`;
    * gravação no disco da pasta (256 MB com `fsync`), para comparar pendrive e SSD;
    * preparo de uma música nova de 3–5 min: tempo por etapa, pico de RAM do `karaoke-worker.exe` e do ffmpeg, memória livre mínima do sistema;
    * atraso do retorno do microfone (volume 0);
    * RAM parado e, opcionalmente, amostras durante o jogo.

    `--affinity <hex>` abre o Karaoke preso a alguns processadores lógicos (os filhos herdam), para simular uma CPU menor. O `node.exe` medido é só o do Karaoke (filtrado pelo caminho). O navegador usa o perfil normal do usuário, então a RAM dele é medida pelo aumento sobre a medida de antes da abertura. Com outras janelas do Chrome abertas, esse número não é confiável.
  * **Medições nesta máquina** (Ryzen 5 5600 6C/12T, 32 GB, SSD NVMe; música "Gostava Tanto De Você", 4 min 17 s, já aquecida, sem antivírus examinando):

    | | 12 threads | 4 threads (`--affinity F`) |
    | :--- | ---: | ---: |
    | Servidor pronto / página | 0,4 s / 0,5 s | 0,5 s / 0,5 s |
    | 1º `/api/health` (doctor do worker) | 3,0 s | 3,2 s |
    | Gravação no disco da pasta | 1159 MB/s | 1125 MB/s |
    | Download | 10 s | 9 s |
    | Separação (MDX-Net, CPU) | **105 s** | **235 s** |
    | Pitch + análise + pacote | 9 s | 8 s |
    | **Preparo total** | **126 s** (0,49× a duração) | **255 s** (0,99×) |
    | Pico de RAM do worker | 2513 MB | 2507 MB |
    | Pico de RAM do ffmpeg | 18 MB | 24 MB |
    | Retorno do microfone (WASAPI `raw-parcial`) | 15,5 ms | 13,9 ms |
    | RAM parado: `Karaoke.exe` / servidor `node.exe` | 55 MB / — | 55 MB / 68 MB |

    O worker não fica residente: só ocupa RAM durante o preparo. O 1º health num PC novo foi de 40 s na T5.6, com o antivírus examinando o worker.
  * **Projeção para o i3 7ª geração (2C/4T, 2,3–2,4 GHz):**
    * **Tempo.** Por thread, ele é ~2,5–3,5× mais lento que estes 4 threads do Zen 3 (clock menor, IPC menor, sem SMT em núcleo próprio, *throttling* de notebook). A separação deve levar **~10–14 min**, e o preparo total de uma música de 4 min, **~11–15 min**. Fica abaixo do limite de 20 min, mas sem folga.
    * **RAM, o risco principal.** O worker chega a **~2,5 GB** num computador de 4 GB, onde o Windows 10 já usa ~1,5–2 GB e o navegador do jogo algumas centenas de MB. Deve haver paginação para o disco. Se o disco interno do notebook for HD (não SSD), é exatamente o cenário de "travar a máquina". Só a medição real decide. Até lá, a orientação é **não jogar enquanto prepara** e fechar outras janelas.
  * **1ª medição no notebook alvo (2026-12-08).**
    * **Máquina:** Intel Core i3-7020U (2C/4T, 2,3 GHz, sem turbo), 3,9 GB de RAM, Windows 10 22H2 (19045).
    * **Onde rodou:** a pasta estava na Área de Trabalho, que fica dentro do OneDrive, e **não no pendrive**. O número de disco é do disco interno.

    | Medida | Notebook | Simulação aqui (4 threads) |
    | :--- | ---: | ---: |
    | Gravação na pasta | 116 MB/s | 1125 MB/s |
    | Download | 12 s | 9 s |
    | Separação | **508 s** | 235 s |
    | Pitch + análise + pacote | 40 s | 8 s |
    | **Preparo total (música de 4 min 17 s)** | **565 s = 9,4 min (2,2× a duração)** | 255 s |
    | Pico de RAM do worker (working set) | 1655 MB | 2507 MB |
    | **Memória livre mínima do sistema** | **127 MB** | — |
    | Retorno do microfone | WASAPI `raw`, período 10 ms, **20,5 ms** | 13,9 ms |
    | Sem o jogo aberto no navegador: memória livre | ~1,7 GB | — |
    | Com o jogo aberto no navegador: RAM do navegador / memória livre | ~1,0 GB / ~0,9 GB | — |

    * **Tempo:** 9,4 min, abaixo do limite de 20 min e melhor que a projeção de 11–15 min.
    * **RAM:** o pico menor que aqui não é economia. O Windows tirou parte do worker da RAM e jogou para o disco, e a memória livre caiu a 127 MB. É pressão de memória real.
    * **Usabilidade:** segundo o usuário, o notebook **ficou normal** durante o preparo, sem travar. Com 9,4 min e sem travamento, o critério de aceitação **não pede o "perfil leve"**. A alavanca `chunk_duration=30` fica registrada só como reserva.
    * **Problemas da medição:**
      * a abertura não foi medida, porque o Karaoke já estava aberto;
      * o `node.exe` saiu 0 MB por um bug da ferramenta: o caminho com acento ("Área de Trabalho") quebrava a comparação. **Corrigido:** a comparação agora é feita dentro do PowerShell, com o caminho passado por variável de ambiente, e foi testada com uma pasta acentuada;
      * o navegador com o jogo só ficou aberto ~1 min dos 8 de amostragem, então a comparação "com vídeo × sem vídeo" ainda não foi feita.
    * **Atenção:** rodar de dentro do OneDrive faz o OneDrive tentar sincronizar `data\` (cache e logs) enquanto o jogo grava. Para a próxima medição, use o pendrive, como pede a task.
  * **De onde vem a RAM da separação** (medido com o modelo `UVR_MDXNET_KARA_2.onnx` direto no venv):
    * `import torch` + `onnxruntime` + `audio_separator`: ~280 MB;
    * modelo carregado: ~470 MB;
    * separar a música inteira: ~2,8 GB (pico do processo, `commit` 4,1 GB).

    Com `Separator(chunk_duration=30)` (blocos de 30 s, já suportado pelo audio-separator 0.49.1), o pico cai para **2,2 GB (−21%, `commit` 3,5 GB)**, com +20% de tempo. Essa é a alavanca pronta para o "perfil leve", se o notebook travar. O resto do pico vem do áudio inteiro em memória antes e depois dos blocos.
  * **DirectML: inviável com as dependências atuais.**
    * O audio-separator 0.49.1 só usa DirectML com `use_directml=True` **e** o pacote `torch_directml`.
    * O `torch_directml` não é compatível com o torch 2.15 do worker.
    * O `steps/separate.py` não passa `use_directml`.

    Por isso, mesmo com o `onnxruntime` vendo o provider DirectML (o *doctor* reporta "acelerador directml" nesta máquina, que tem uma RX 9060 XT), a separação roda sempre em CPU (`device: cpu` no job). O perfil `cpu` do portátil está correto. Habilitar a GPU exigiria fixar torch/torch_directml compatíveis e reempacotar, o que fica fora do escopo da Fase 5.
  * **Implicação para a T5.10 (temporários fora do pendrive):** um preparo grava ~200 MB no `workdir` (áudio de origem, WAVs da separação, FLACs finais). A 10 MB/s, uma escrita típica de pendrive, são ~20 s num preparo de 10+ min. A T5.10 só se justifica se o pendrive medido gravar bem abaixo disso (< 5 MB/s).

### `T5.10` — (Opcional) Temporários de preparo fora do pendrive
* **Status:** `[ ] NÃO INICIADA`
* **Dependências:** `T5.9` (só fazer se a medição justificar)
* **Arquivos:** `backend/services/jobQueue.js`, `backend/services/cacheManager.js`
* **Detalhes de Implementação:** §6.6 (último item). O contrato do worker não muda: só o `workdir` do `job.json` passa a apontar para `KARAOKE_TEMP_DIR`.
* **Critérios de Aceitação:** preparo a partir do pendrive mais rápido que o medido na T5.9; job interrompido continua retomável; nenhum resto em `%TEMP%` após sucesso ou cancelamento.
* **Notas de Execução / Handoff:** —

### `T5.11` — Documentação
* **Status:** `[x] FINALIZADA`
* **Arquivos:** `README.md`, `docs/TASKS.md`, `docs/CONTRACTS.md` (§12 e protocolo do mic-monitor), `packaging/portable/LEIA-ME.txt`
* **Critérios de Aceitação:** README explica como gerar o portátil e como desenvolver no Windows; LEIA-ME do portátil cobre requisitos, primeira execução, permissão de microfone, SmartScreen ("Mais informações → Executar assim mesmo") e onde ficam os dados.
* **Notas de Execução / Handoff:**
  * **README reescrito.** O anterior terminava no meio da instalação, desde a Fase 0. Agora tem:
    * versão portátil: gerar (`build-portable.cmd`, parâmetros, tempos) e validar (Sandbox, `tools\Medir-desempenho.cmd`);
    * desenvolvimento: requisitos Windows × Linux/macOS, instalação do worker, `npm install`, build do `Karaoke.exe` para o retorno do microfone, `npm run doctor`;
    * a nota do antivírus com inspeção HTTPS (sem `--trusted-host`), rodar e testar (no PowerShell), estrutura de pastas e mapa da documentação.
  * **LEIA-ME:**
    * SmartScreen ("Mais informações → Executar assim mesmo") como 1º passo do primeiro uso;
    * antivírus bloqueando o worker;
    * internet só para músicas novas e para o vídeo;
    * RAM e tempo de preparo medidos na T5.9;
    * aviso para não deixar a pasta no OneDrive, como aconteceu na medição do notebook.
  * **CONTRACTS:** §12 passa a citar a versão portátil como exceção ao "sem empacotamento". O novo §14 resume as regras da versão portátil que valem para todo o código. O protocolo do `mic-monitor` já estava no §13 (T5.5).

### `T5.12` — Perfil de alto desempenho (Roformer na GPU)
* **Status:** `[x] FINALIZADA`
* **Dependências:** `T5.7`, `T5.9`
* **Arquivos:**
  * build: `build-portable-alto.cmd`, `package.json` (`build:portable:alto`), `packaging/build-portable.ps1` (`-Perfil`), `packaging/worker/build-worker.ps1` (`-Perfil`), `packaging/worker/karaoke-worker.spec`;
  * dependências e configuração: `worker/setup/requirements-win-portable-alto.txt`, `packaging/portable/config.override.alto.json`;
  * worker: `worker/karaoke_worker/steps/separate.py`, `worker/karaoke_worker/util/hardware.py`;
  * testes: `scripts/test-build-alto.js`.
* **Regra principal:** o perfil padrão não muda. Continuam iguais o `build-portable.cmd`, o `dist\Karaoke\`, o override com `device: "cpu"`, o worker com `onnxruntime` de CPU e torch 2.15, e o KARA2 com os mesmos parâmetros. No worker, o caminho novo só é usado quando o dispositivo é `directml`.
* **Detalhes de Implementação:**
  * **Build:** `build-portable-alto.cmd` (ou `-Perfil alto`) gera `dist\Karaoke-Alto\` e `Karaoke-portable-<versão>-alto.zip`. Venv, worker e cache do PyInstaller são próprios (`venv-win-alto`, `worker-dist-alto`, `pyi-work-alto`), então os dois perfis nunca se misturam.
  * **Dependências:** as do padrão, trocando só os pacotes de GPU:
    * `onnxruntime` → `onnxruntime-directml` 1.24.4;
    * `torch` 2.15 → 2.4.1 + `torch-directml` 0.2.5, que exige esse torch;
    * `torchvision` 0.19.1.
  * **Modelos:** KARA2 e mais o `mel_band_roformer_karaoke_gabox.ckpt` (871 MB) com seu `.yaml`, além do `download_checks.json`, para o primeiro preparo não depender do catálogo online. O build baixa o Roformer para `worker/models` se faltar.
  * **Override do alto:** `device: "directml"`, `separation_model: mel_band_roformer_karaoke_gabox.ckpt` e `step_timeout_seconds: 1800` (folga para GPUs mais lentas).
  * **Worker (`separate.py`):**
    * Roformer com `overlap: 2`: ~3× mais rápido que o padrão do modelo, com resultado praticamente igual de ouvido (escolha do usuário).
    * O audio-separator manda MDXC/Roformer para a CPU no DirectML por precaução de memória. O worker liga `AUDIO_SEPARATOR_FORCE_DML_MDXC=1`, porque com 16 GB de vídeo a música inteira roda sem problema.
    * **Volta automática:** Roformer na GPU → KARA2 na GPU → KARA2 na CPU. O Roformer nunca cai para a CPU, onde levaria ~40 min por música. A troca aparece na mensagem de progresso, e o manifest registra o modelo e o dispositivo que de fato geraram a música.
  * **Doctor:** com o perfil `directml`, o detalhe do teste mostra a GPU vista pelo `torch-directml`. A checagem de modelos passa a considerar o `config.override.json`.
  * **Cache compatível nos dois sentidos:** o backend só valida o formato e os arquivos (`cacheManager.isSongReady`), não o modelo. Músicas preparadas no alto tocam no padrão, inclusive no notebook.
* **Critérios de Aceitação:**
  * o perfil padrão sai idêntico: mesmo override, mesmo `accelerator_profile` (`cpu`), mesmo tamanho e selftest ok;
  * o alto prepara com o Roformer na GPU em menos da metade do tempo da CPU;
  * a volta automática funciona;
  * as músicas do alto são aceitas pelo cache do padrão.
* **Notas de Execução / Handoff:**
  * **Medições na RX 9060 XT 16 GB** (Ryzen 5 5600, 32 GB), antes de implementar, em ambiente isolado:

    | | Separação | Observação |
    | :--- | ---: | :--- |
    | KARA2 na CPU (perfil padrão), música de 4 min 27 s | 91,4 s | pico de RAM 2,8 GB |
    | KARA2 no DirectML, mesma música | 15,4 s | 1,3 GB; ~100 dB de diferença (idêntico) |
    | Roformer na CPU, 60 s de música | 623 s | ~40 min por música: inviável |
    | Roformer no DirectML, overlap padrão do modelo, htc1z4Uv0HA (3 min 19 s) | 422 s | −75% contra a CPU; igual à CPU (~100 dB) |
    | Roformer no DirectML, overlap 2, trecho de 30 s | 16 s | ~33 dB de diferença contra o overlap padrão |

    Pelas métricas do catálogo, o Roformer supera o KARA2: na voz, SDR 8,7 contra 5,4 dB e SIR 28,4 contra 19,1 dB; no instrumental, 16,4 contra 14,8 dB. O usuário confirmou a diferença de ouvido.
  * **Medição final, pelo app completo** (`dist\Karaoke-Alto`, `tools\Medir-desempenho`), htc1z4Uv0HA (3 min 20 s, separação difícil):
    * download 13 s;
    * **separação 124 s**;
    * pitch 11 s, pacote 3 s;
    * **total 153 s**;
    * manifest com `separation_model: mel_band_roformer_karaoke_gabox.ckpt` e `device_used: directml`;
    * pico de RAM do worker 2,2 GB.

    Projeção para uma música de 4 min: **~3 min**. Para comparar, o padrão de hoje leva ~2 min com o KARA2.
  * **Volta automática testada** pela CLI do worker, com o `torch-directml` fora do caminho: "A GPU não conseguiu usar mel_band_roformer…: tentando UVR_MDXNET_KARA_2.onnx na GPU", e o manifest registrou KARA2/`cpu`.
  * **Builds:**
    * padrão: 4 min 13 s, 1773 MB (igual ao anterior), `accelerator_profile` `cpu`, selftest ok;
    * alto: 4 min 53 s no 1º build, **2583 MB**; DLLs ok (295 binários) e selftest ok.
  * **Limitações:**
    * o `torch-directml` está parado no torch 2.4.1 desde 2024;
    * a GPU no Roformer é forçada (opção experimental do audio-separator). Numa placa com pouca memória de vídeo, o Roformer pode falhar, e aí entra a volta automática;
    * DirectML exige DirectX 12;
    * o PyTorch com ROCm para Windows (nativo na RX 9000) não foi testado. Pode ser mais rápido.
  * **Não muda:** o pitch continua pYIN na CPU (11 s). Trocar por RMVPE ou CREPE seria outra melhoria do perfil alto.

---

## 9. Riscos Conhecidos

| Risco | Mitigação |
| :--- | :--- |
| Antivírus marca `karaoke-worker.exe` (PyInstaller) | Modo *onedir*; sem UPX; se persistir, Nuitka; documentar exceção no LEIA-ME |
| SmartScreen avisa ao abrir `Karaoke.exe` sem assinatura | Documentado; vindo de pendrive (sem *Mark of the Web*) o aviso costuma nem aparecer; assinatura de código fora de escopo |
| yt-dlp quebra por mudança do YouTube | `bin\` é gravável: `yt-dlp.exe -U` atualiza no próprio pendrive; manter `update-ytdlp` apontando para `KARAOKE_YTDLP` |
| DLL ausente em PC formatado | Runtime VC++ app-local (D7) + teste no Windows Sandbox (T5.8) |
| Porta ocupada no PC hospedeiro | Porta fixa pouco usada (37800), mensagem clara; alterável em `config.override.json` |
| Pendrive removido com o jogo aberto | Escritas atômicas já existentes (`atomicJsonStore`); cache validado por manifest na reidratação |
| Preparo lento em máquina fraca | Cache embutido; medição na T5.9 (projeção i3: ~11–15 min por música de 4 min); perfil leve se necessário |
| Pico de RAM do worker (~2,5 GB) em PC de 4 GB | Medido no i3/4 GB: memória livre chega a ~130 MB, mas a máquina não trava (T5.9). Worker só existe durante o preparo; `chunk_duration=30` na separação baixa ~21% se um dia for preciso |
| Termos de uso/direitos (README, arquitetura §15) | Uso pessoal; o portátil não é publicado nem hospedado como serviço |
