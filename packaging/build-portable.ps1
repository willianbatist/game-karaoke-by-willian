<#
.SYNOPSIS
  Gera a pasta portátil dist\Karaoke\ (e o .zip) com um único comando — FASE_5 §6.7 / T5.7.

.DESCRIPTION
  Etapas (para na primeira falha, com mensagem clara):
    1. Pré-requisitos da máquina de build (Windows x64, Node >= 20, Python 3.12 >= 3.12.1,
       .NET SDK 10). Nunca da máquina-alvo.
    2. Versão (package.json) e commit (git).
    3. Binários externos verificados por SHA-256 (packaging\lib\Get-Dependencies.ps1).
    4. Worker congelado (packaging\worker\build-worker.ps1). Reaproveitado quando o código do
       worker, o .spec e os requisitos não mudaram (-RebuildWorker força).
    5. Modelos do worker\models (baixados pelo audio-separator do venv de build se faltarem).
    6. dotnet publish do Karaoke.exe (self-contained, arquivo único, sem trimming).
    7. app\ (backend sem cache/data, frontend, config, scripts\lib) + npm ci --omit=dev.
    8. Runtime VC++ em worker\ (vem da etapa 3).
    9. data\ (cache e dados do dev conforme os parâmetros + config.override.json),
       portable.flag, LEIA-ME.txt e version.json; depois confere as importações de DLLs
       (packaging\sandbox\check_dll_imports.py): nenhuma DLL do VC++ pode vir só desta máquina.
   10. Karaoke.exe --selftest.
   11. .zip em dist\Karaoke-portable-<versão>.zip.

  dist\Karaoke\ é recriada a cada build: não jogue a partir dela (copie para o pendrive).

  -Perfil alto (T5.12): versão de alto desempenho em dist\Karaoke-Alto\, com worker próprio
  (onnxruntime-directml + torch-directml) e o modelo Roformer de karaokê na GPU, com volta
  automática para o modelo padrão. O perfil padrão (dist\Karaoke\) não muda.

.EXAMPLE
  .\build-portable.cmd
  powershell -File packaging\build-portable.ps1 -IncludeCache -IncludeData -Zip
  powershell -File packaging\build-portable.ps1 -IncludeCache -IncludeData -Zip -Perfil alto
#>
[CmdletBinding()]
param(
  [switch]$IncludeCache,
  [switch]$IncludeData,
  [ValidateSet('full', 'player')]
  [string]$Variant = 'full',
  [switch]$Zip,
  [switch]$Clean,
  [switch]$SkipSelfTest,
  [switch]$RebuildWorker,
  [ValidateSet('padrao', 'alto')]
  [string]$Perfil = 'padrao'
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$RepoDir = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$BuildDir = Join-Path $RepoDir 'packaging\build'
$DistDir = Join-Path $RepoDir 'dist'
$Alto = $Perfil -eq 'alto'
if ($Alto -and $Variant -eq 'player') { throw '-Perfil alto só faz sentido com a variante full (a player não prepara músicas).' }
$ProfileSuffix = if ($Alto) { '-alto' } else { '' }
$OutRoot = Join-Path $DistDir $(if ($Alto) { 'Karaoke-Alto' } else { 'Karaoke' })
$BuildVenvPython = Join-Path $BuildDir "venv-win$ProfileSuffix\Scripts\python.exe"
$WorkerRequirements = Join-Path $RepoDir "worker\setup\requirements-win-portable$ProfileSuffix.txt"
# Modelo extra do perfil alto (arquivos baixados pelo audio-separator: pesos + configuração)
$AltoModel = 'mel_band_roformer_karaoke_gabox.ckpt'
$AltoModelFiles = @($AltoModel, 'config_mel_band_roformer_karaoke_gabox.yaml')
$TemplatesDir = Join-Path $PSScriptRoot 'portable'
$Utf8NoBom = New-Object Text.UTF8Encoding $false
$Utf8Bom = New-Object Text.UTF8Encoding $true
$Started = Get-Date

function Write-Step($msg) { Write-Host "`n==> $msg" -ForegroundColor Cyan }
function Write-Info($msg) { Write-Host "    $msg" }

function Invoke-Checked {
  param([string]$File, [string[]]$Arguments, [string]$WorkDir)
  if ($WorkDir) { Push-Location $WorkDir }
  try {
    & $File @Arguments
    if ($LASTEXITCODE -ne 0) { throw "Falha ($LASTEXITCODE): $File $($Arguments -join ' ')" }
  } finally {
    if ($WorkDir) { Pop-Location }
  }
}

# Robocopy: rápido para pastas grandes (worker ~750 MB). Códigos < 8 = sucesso.
function Copy-Tree {
  param([string]$From, [string]$To, [string[]]$ExcludeDirs = @(), [string[]]$ExcludeFiles = @())
  $rcArgs = @($From, $To, '/E', '/NFL', '/NDL', '/NJH', '/NJS', '/NP', '/R:1', '/W:1')
  if ($ExcludeDirs.Count) { $rcArgs += '/XD'; $rcArgs += $ExcludeDirs }
  if ($ExcludeFiles.Count) { $rcArgs += '/XF'; $rcArgs += $ExcludeFiles }
  & robocopy @rcArgs | Out-Null
  if ($LASTEXITCODE -ge 8) { throw "Falha ao copiar $From para $To (robocopy $LASTEXITCODE)" }
  $global:LASTEXITCODE = 0
}

function Get-FolderSizeMb([string]$Path) {
  if (-not (Test-Path $Path)) { return 0 }
  [math]::Round(((Get-ChildItem $Path -Recurse -File | Measure-Object Length -Sum).Sum) / 1MB)
}

function Write-Json([string]$Path, $Object) {
  [IO.File]::WriteAllText($Path, ($Object | ConvertTo-Json -Depth 6), $Utf8NoBom)
}

# Hash do que entra no worker congelado: se nada mudou, o PyInstaller não precisa rodar de novo.
function Get-WorkerSourceHash {
  $files = @(
    Get-ChildItem (Join-Path $RepoDir 'worker\karaoke_worker') -Recurse -File -Include *.py, *.json
    Get-Item $WorkerRequirements
    Get-ChildItem (Join-Path $RepoDir 'packaging\worker') -File
  ) | Sort-Object FullName
  $sb = New-Object Text.StringBuilder
  foreach ($f in $files) {
    $rel = $f.FullName.Substring($RepoDir.Length)
    [void]$sb.Append($rel).Append(':').Append((Get-FileHash $f.FullName -Algorithm SHA256).Hash).Append("`n")
  }
  $bytes = [Text.Encoding]::UTF8.GetBytes($sb.ToString())
  $sha = [Security.Cryptography.SHA256]::Create()
  try { return ([BitConverter]::ToString($sha.ComputeHash($bytes)) -replace '-', '') } finally { $sha.Dispose() }
}

# .zip com "/" nos nomes internos (o ZipFile do .NET Framework pode gravar "\") e a pasta
# Karaoke\ na raiz do arquivo.
function New-PortableZip([string]$SourceDir, [string]$ZipPath) {
  Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem
  if (Test-Path $ZipPath) { Remove-Item -Force $ZipPath }
  $baseName = Split-Path $SourceDir -Leaf
  $stream = [IO.File]::Open($ZipPath, 'CreateNew')
  try {
    $zip = New-Object IO.Compression.ZipArchive($stream, [IO.Compression.ZipArchiveMode]::Create)
    try {
      foreach ($file in Get-ChildItem $SourceDir -Recurse -File) {
        $rel = $baseName + '/' + ($file.FullName.Substring($SourceDir.Length + 1) -replace '\\', '/')
        [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $file.FullName, $rel, [IO.Compression.CompressionLevel]::Optimal)
      }
    } finally { $zip.Dispose() }
  } finally { $stream.Dispose() }
}

# --- 1. Pré-requisitos (máquina de build) -------------------------------------------
Write-Step 'Pré-requisitos da máquina de build'
if ($RepoDir -like '\\*') {
  throw "O build precisa rodar num clone no disco do Windows (ex.: C:\DEV), não em $RepoDir (FASE_5 §7)."
}
if (-not [Environment]::Is64BitOperatingSystem) { throw 'O build exige Windows de 64 bits.' }

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) { throw 'Node.js não encontrado no PATH (precisa de Node >= 20 na máquina de build).' }
$nodeVersion = [version]((& node --version).TrimStart('v'))
if ($nodeVersion.Major -lt 20) { throw "Node $nodeVersion é antigo; instale Node >= 20." }
Write-Info "Node $nodeVersion"

$npmCmd = (Get-Command npm.cmd -ErrorAction SilentlyContinue).Source
if (-not $npmCmd) { throw 'npm.cmd não encontrado no PATH.' }

if ($Variant -eq 'full') {
  if (-not (Get-Command py -ErrorAction SilentlyContinue)) { throw 'Python Launcher (py) não encontrado: instale o Python 3.12 do python.org.' }
  $pyVersion = (& py -3.12 -c 'import sys; print(sys.version.split()[0])')  # sem aspas duplas: o PS 5.1 as remove ao chamar programas nativos
  if ($LASTEXITCODE -ne 0 -or -not $pyVersion) { throw 'Python 3.12 não encontrado (py -3.12).' }
  Write-Info "Python $pyVersion"
}

$dotnetCmd = Get-Command dotnet -ErrorAction SilentlyContinue
if (-not $dotnetCmd) { throw '.NET SDK não encontrado (instale o .NET SDK 10).' }
$sdks = & dotnet --list-sdks
if (-not ($sdks | Where-Object { $_ -match '^10\.' })) { throw ".NET SDK 10 não encontrado. SDKs instalados: $($sdks -join '; ')" }
Write-Info ".NET SDK $((& dotnet --version))"

# --- 2. Versão e commit -------------------------------------------------------------
$pkg = Get-Content (Join-Path $RepoDir 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$version = $pkg.version
$commit = 'desconhecido'
$dirty = $false
if (Get-Command git -ErrorAction SilentlyContinue) {
  $commit = (& git -C $RepoDir rev-parse --short HEAD).Trim()
  $dirty = [bool](& git -C $RepoDir status --porcelain --untracked-files=no)
}
Write-Step "Karaokê $version ($commit$(if ($dirty) { ', com alterações não commitadas' })) — variante $Variant, perfil $Perfil"

if ($Clean) {
  Write-Step 'Limpando dist\ e packaging\build\'
  foreach ($dir in @($DistDir, $BuildDir)) { if (Test-Path $dir) { Remove-Item -Recurse -Force $dir } }
}
if (Test-Path $OutRoot) { Remove-Item -Recurse -Force $OutRoot }
New-Item -ItemType Directory -Force $OutRoot | Out-Null

# --- 3. Binários externos -----------------------------------------------------------
$depsOut = Join-Path $BuildDir 'deps'
& (Join-Path $PSScriptRoot 'lib\Get-Dependencies.ps1') -OutDir $depsOut

# --- 4. Worker congelado ------------------------------------------------------------
$workerDist = Join-Path $BuildDir "worker-dist$ProfileSuffix"
$workerBuilt = Join-Path $workerDist 'karaoke-worker'
if ($Variant -eq 'full') {
  $sourceHash = Get-WorkerSourceHash
  $stampFile = Join-Path $workerDist '.source.sha256'
  $upToDate = (Test-Path (Join-Path $workerBuilt 'karaoke-worker.exe')) -and (Test-Path $stampFile) -and
    ((Get-Content $stampFile -Raw).Trim() -eq $sourceHash)
  if ($upToDate -and -not $RebuildWorker) {
    Write-Step 'Worker congelado já está atualizado (código, .spec e requisitos iguais): reaproveitando'
  } else {
    & (Join-Path $PSScriptRoot 'worker\build-worker.ps1') -OutDir $workerDist -Perfil $Perfil
    [IO.File]::WriteAllText($stampFile, $sourceHash, $Utf8NoBom)
  }
}

# --- 5. Modelos -----------------------------------------------------------------------
$modelName = (Get-Content (Join-Path $RepoDir 'config\default.json') -Raw -Encoding UTF8 | ConvertFrom-Json).worker.separation_model
if (-not $modelName) { $modelName = 'UVR_MDXNET_KARA_2.onnx' }
$modelsDir = Join-Path $RepoDir 'worker\models'
if ($Variant -eq 'full' -and -not (Test-Path (Join-Path $modelsDir $modelName))) {
  Write-Step "Baixando o modelo $modelName (audio-separator do venv de build)"
  New-Item -ItemType Directory -Force $modelsDir | Out-Null
  $code = "from audio_separator.separator import Separator; s = Separator(model_file_dir=r'$modelsDir'); s.load_model(model_filename='$modelName')"
  Invoke-Checked $BuildVenvPython @('-c', $code)
}
if ($Alto -and ($AltoModelFiles | Where-Object { -not (Test-Path (Join-Path $modelsDir $_)) })) {
  Write-Step "Baixando o modelo do perfil alto $AltoModel (~900 MB, audio-separator do venv de build)"
  New-Item -ItemType Directory -Force $modelsDir | Out-Null
  $code = "from audio_separator.separator import Separator; s = Separator(model_file_dir=r'$modelsDir'); s.download_model_files('$AltoModel')"
  Invoke-Checked $BuildVenvPython @('-c', $code)
}

# --- 6. Karaoke.exe -------------------------------------------------------------------
Write-Step 'Publicando Karaoke.exe (.NET self-contained, arquivo único)'
$nativeProj = Join-Path $RepoDir 'native\Karaoke.Native\Karaoke.Native.csproj'
$nativeOut = Join-Path $BuildDir 'native'
if (Test-Path $nativeOut) { Remove-Item -Recurse -Force $nativeOut }
Invoke-Checked 'dotnet' @('publish', $nativeProj, '-c', 'Release', '-r', 'win-x64', '--self-contained', 'true',
  '-p:PublishSingleFile=true', '-p:IncludeNativeLibrariesForSelfExtract=true', '-p:DebugType=none',
  '-o', $nativeOut, '-nologo', '-v', 'minimal')
Copy-Item (Join-Path $nativeOut 'Karaoke.exe') $OutRoot

# --- 7. app\ --------------------------------------------------------------------------
Write-Step 'Copiando app\ (backend, frontend, config, scripts\lib)'
$appDir = Join-Path $OutRoot 'app'
Copy-Tree (Join-Path $RepoDir 'backend') (Join-Path $appDir 'backend') -ExcludeDirs @(
  (Join-Path $RepoDir 'backend\cache'), (Join-Path $RepoDir 'backend\data'))
Copy-Tree (Join-Path $RepoDir 'frontend') (Join-Path $appDir 'frontend')
Copy-Tree (Join-Path $RepoDir 'config') (Join-Path $appDir 'config')
Copy-Tree (Join-Path $RepoDir 'scripts\lib') (Join-Path $appDir 'scripts\lib')
Copy-Item (Join-Path $RepoDir 'package.json'), (Join-Path $RepoDir 'package-lock.json') $appDir
# Ferramenta de medição (T5.9): tools\Medir-desempenho.cmd roda com o node.exe da pasta
Copy-Tree (Join-Path $PSScriptRoot 'bench') (Join-Path $OutRoot 'tools')

Write-Step 'Instalando dependências de produção (npm ci --omit=dev)'
Invoke-Checked $npmCmd @('ci', '--omit=dev', '--no-audit', '--no-fund', '--prefer-offline', '--loglevel=error') -WorkDir $appDir

# --- 3/8. runtime, bin, licenças e VC++ -----------------------------------------------
Write-Step 'Copiando runtime\, bin\ e licenses\'
foreach ($sub in 'runtime', 'bin', 'licenses') { Copy-Tree (Join-Path $depsOut $sub) (Join-Path $OutRoot $sub) }

if ($Variant -eq 'full') {
  Write-Step 'Copiando worker\ (executável congelado, modelos e runtime VC++)'
  $workerOut = Join-Path $OutRoot 'worker'
  Copy-Tree $workerBuilt $workerOut
  Copy-Tree (Join-Path $depsOut 'worker') $workerOut
  $modelsOut = Join-Path $workerOut 'models'
  New-Item -ItemType Directory -Force $modelsOut | Out-Null
  $modelFiles = @($modelName, 'mdx_model_data.json', 'vr_model_data.json')
  # Alto: Roformer + o catálogo do audio-separator (sem ele, o 1º preparo o baixa da internet)
  if ($Alto) { $modelFiles += $AltoModelFiles + @('download_checks.json') }
  foreach ($f in $modelFiles) {
    $src = Join-Path $modelsDir $f
    if (-not (Test-Path $src)) { throw "Modelo/arquivo de dados ausente: $src" }
    Copy-Item $src $modelsOut
  }
}

# --- 9. data\ e arquivos da raiz ------------------------------------------------------
Write-Step 'Montando data\'
$dataOut = Join-Path $OutRoot 'data'
$cacheOut = Join-Path $dataOut 'cache'
New-Item -ItemType Directory -Force $cacheOut | Out-Null
if ($Alto) {
  Copy-Item (Join-Path $TemplatesDir 'config.override.alto.json') (Join-Path $dataOut 'config.override.json')
} else {
  Copy-Item (Join-Path $TemplatesDir 'config.override.json') $dataOut
}

$songs = @()
if ($IncludeCache) {
  $cacheSrc = Join-Path $RepoDir 'backend\cache'
  foreach ($dir in Get-ChildItem $cacheSrc -Directory -ErrorAction SilentlyContinue) {
    $manifestPath = Join-Path $dir.FullName 'manifest.json'
    if (-not (Test-Path $manifestPath)) { Write-Info "ignorado $($dir.Name): sem manifest.json"; continue }
    try { $manifest = Get-Content $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json } catch {
      Write-Info "ignorado $($dir.Name): manifest.json inválido"; continue
    }
    if ($manifest.status -ne 'ready') { Write-Info "ignorado $($dir.Name): status '$($manifest.status)'"; continue }
    if ($manifest.video_id -ne $dir.Name) { Write-Info "ignorado $($dir.Name): video_id '$($manifest.video_id)' diferente da pasta"; continue }
    $missing = @($manifest.files.PSObject.Properties | Where-Object { -not (Test-Path (Join-Path $dir.FullName $_.Value)) } | ForEach-Object { $_.Value })
    if ($missing.Count) { Write-Info "ignorado $($dir.Name): faltam $($missing -join ', ')"; continue }
    # Temporários de um preparo interrompido não vão para o pendrive
    Copy-Tree $dir.FullName (Join-Path $cacheOut $dir.Name) -ExcludeFiles @('*.tmp', '*.part')
    $songs += $dir.Name
  }
  Write-Info "$($songs.Count) músicas prontas embutidas ($(Get-FolderSizeMb $cacheOut) MB)"
}

if ($IncludeData) {
  foreach ($f in 'players.json', 'history.json') {
    $src = Join-Path $RepoDir "backend\data\$f"
    if (Test-Path $src) { Copy-Item $src $dataOut; Write-Info "$f copiado" }
  }
}

[IO.File]::WriteAllText((Join-Path $OutRoot 'portable.flag'), "Presença deste arquivo = modo portátil (dados em .\data).`r`n", $Utf8NoBom)

$readme = Get-Content (Join-Path $TemplatesDir 'LEIA-ME.txt') -Raw -Encoding UTF8
$variantLabel = if ($Variant -eq 'player') { 'somente tocar (sem preparo de músicas novas)' } elseif ($Alto) { 'completa, alto desempenho com placa de vídeo' } else { 'completa' }
$readme = $readme.Replace('{{VERSION}}', $version).Replace('{{VARIANT}}', $variantLabel)
$readme = ($readme -replace "`r?`n", "`r`n")
[IO.File]::WriteAllText((Join-Path $OutRoot 'LEIA-ME.txt'), $readme, $Utf8Bom)

$depsManifest = Get-Content (Join-Path $depsOut 'deps-manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$versionInfo = [ordered]@{
  app = $pkg.name
  version = $version
  commit = $commit
  dirty = $dirty
  variant = $Variant
  built_at = (Get-Date).ToString('o')
  dotnet_sdk = (& dotnet --version).Trim()
  dependencies = $depsManifest.dependencies
  songs = $songs.Count
}
if ($Alto) { $versionInfo['profile'] = 'alto' }
Write-Json (Join-Path $OutRoot 'version.json') $versionInfo

# --- 9b. DLLs: nada do runtime VC++ pode depender do que está instalado nesta máquina ---
if (Test-Path $BuildVenvPython) {
  Write-Step 'Conferindo importações de DLLs (o que faltaria num Windows recém-formatado)'
  Invoke-Checked $BuildVenvPython @('-X', 'utf8', (Join-Path $PSScriptRoot 'sandbox\check_dll_imports.py'), $OutRoot)
} else {
  Write-Info 'venv de build ausente (variante player sem worker): checagem de DLLs pulada'
}

# --- 10. Selftest ---------------------------------------------------------------------
if (-not $SkipSelfTest) {
  Write-Step 'Karaoke.exe --selftest'
  $proc = Start-Process (Join-Path $OutRoot 'Karaoke.exe') -ArgumentList '--selftest' -Wait -PassThru -WindowStyle Hidden
  $reportPath = Join-Path $OutRoot 'data\logs\selftest.json'
  if (Test-Path $reportPath) {
    $report = Get-Content $reportPath -Raw -Encoding UTF8 | ConvertFrom-Json
    foreach ($c in $report.checks) {
      $color = switch ($c.status) { 'ok' { 'Green' } 'skipped' { 'DarkGray' } default { 'Red' } }
      Write-Host ("    {0,-15} {1,-8} {2}" -f $c.id, $c.status, $c.detail) -ForegroundColor $color
    }
  }
  if ($proc.ExitCode -ne 0) { throw "Selftest falhou (código $($proc.ExitCode)). Relatório: $reportPath" }
  # Logs do selftest não viajam no pendrive
  Remove-Item -Recurse -Force (Join-Path $OutRoot 'data\logs') -ErrorAction SilentlyContinue
}

# --- 11. Zip --------------------------------------------------------------------------
$sizeMb = Get-FolderSizeMb $OutRoot
if ($Zip) {
  $suffix = $(if ($Variant -eq 'player') { '-player' } else { $ProfileSuffix })
  $zipPath = Join-Path $DistDir "Karaoke-portable-$version$suffix.zip"
  Write-Step "Compactando $zipPath"
  New-PortableZip $OutRoot $zipPath
  $zipMb = [math]::Round((Get-Item $zipPath).Length / 1MB)
}

$elapsed = (Get-Date) - $Started
Write-Host "`nPasta portátil pronta: $OutRoot ($sizeMb MB, $($songs.Count) músicas)" -ForegroundColor Green
if ($Zip) { Write-Host "Zip: $zipPath ($zipMb MB)" -ForegroundColor Green }
Write-Host ("Tempo total: {0:mm\:ss}" -f $elapsed)
