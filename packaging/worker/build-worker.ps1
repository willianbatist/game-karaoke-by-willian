<#
.SYNOPSIS
  Gera o worker congelado (karaoke-worker.exe, PyInstaller onedir) — FASE_5 T5.3.

.DESCRIPTION
  1. Cria/reaproveita o venv de build em packaging\build\venv-win (Python 3.12 do Windows),
     recriando-o quando worker\setup\requirements-win-portable.txt muda.
  2. Garante pip >= 24.2 (usa os certificados do Windows; necessário com antivírus que
     inspeciona HTTPS, ex.: Kaspersky). Nunca desliga a verificação TLS.
  3. Instala as dependências fixadas + PyInstaller e executa packaging\worker\karaoke-worker.spec.
  4. Grava accelerator_profile.json na pasta gerada (cpu no padrão, directml no alto).

  -Perfil alto (T5.12): venv, dependências e saída próprios (venv-win-alto,
  requirements-win-portable-alto.txt, worker-dist-alto), com onnxruntime-directml e
  torch-directml. O perfil padrão não é tocado.

  Chamado pelo build-portable.ps1 (T5.7); também pode ser rodado sozinho.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File packaging\worker\build-worker.ps1
#>
[CmdletBinding()]
param(
  [string]$OutDir,
  [switch]$Clean,
  [ValidateSet('padrao', 'alto')][string]$Perfil = 'padrao'
)

$ErrorActionPreference = 'Stop'
$RepoDir = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$BuildDir = Join-Path $RepoDir 'packaging\build'
$Alto = $Perfil -eq 'alto'
$Suffix = if ($Alto) { '-alto' } else { '' }
$VenvDir = Join-Path $BuildDir "venv-win$Suffix"
$VenvPython = Join-Path $VenvDir 'Scripts\python.exe'
$Requirements = Join-Path $RepoDir "worker\setup\requirements-win-portable$Suffix.txt"
$SpecFile = Join-Path $PSScriptRoot 'karaoke-worker.spec'
$PyInstallerVersion = '6.22.3'
$AcceleratorProfile = if ($Alto) { 'directml' } else { 'cpu' }
if (-not $OutDir) { $OutDir = Join-Path $BuildDir "worker-dist$Suffix" }
# O .spec lê esta variável para coletar o torch_directml (só no perfil alto)
$env:KARAOKE_WORKER_PROFILE = $Perfil

function Write-Step($msg) { Write-Host "`n==> $msg" -ForegroundColor Cyan }

function Invoke-Checked {
  param([string]$File, [string[]]$Arguments)
  & $File @Arguments
  if ($LASTEXITCODE -ne 0) { throw "Falha ($LASTEXITCODE): $File $($Arguments -join ' ')" }
}

if ($RepoDir -like '\\*') {
  throw "O build precisa rodar num clone no disco do Windows (ex.: C:\dev), não em $RepoDir."
}

# --- 1. venv de build -------------------------------------------------------------
$reqHash = (Get-FileHash $Requirements -Algorithm SHA256).Hash
$hashFile = Join-Path $VenvDir '.requirements.sha256'
$needsInstall = $true
if ($Clean -and (Test-Path $VenvDir)) { Remove-Item -Recurse -Force $VenvDir }
if ((Test-Path $VenvPython) -and (Test-Path $hashFile) -and ((Get-Content $hashFile -Raw).Trim() -eq $reqHash)) {
  $needsInstall = $false
  Write-Step "Venv de build atualizado: $VenvDir"
} elseif (Test-Path $VenvDir) {
  Write-Step 'requirements-win-portable.txt mudou: recriando o venv de build'
  Remove-Item -Recurse -Force $VenvDir
}

if ($needsInstall) {
  Write-Step 'Criando venv de build (Python 3.12)'
  New-Item -ItemType Directory -Force $BuildDir | Out-Null
  Invoke-Checked 'py' @('-3.12', '-m', 'venv', $VenvDir)
}

# Python 3.12.0 tem um bug em code.replace() (perde a marcação dos locais de compreensões
# inlined, PEP 709). O PyInstaller chama replace() em todo módulo e o scipy.stats quebra no
# executável com "NameError: name 'obj' is not defined". Corrigido a partir do 3.12.1.
$pyPatch = [int](& $VenvPython -c 'import sys; print(sys.version_info[2])')
if ($pyPatch -lt 1) {
  throw 'Python 3.12.0 não serve para o build (bug do code.replace que quebra o scipy congelado). Atualize: winget upgrade --id Python.Python.3.12'
}

if ($needsInstall) {

  # --- 2. pip >= 24.2 (truststore = certificados do Windows) ----------------------
  $pipVersion = [version]((& $VenvPython -m pip --version).Split(' ')[1] -replace '[^\d\.].*$', '')
  if ($pipVersion -lt [version]'24.2') {
    Write-Step "Atualizando pip $pipVersion (bootstrap com as raízes confiáveis do Windows)"
    $pem = Join-Path $env:TEMP "karaoke-windows-roots-$PID.pem"
    $certs = Get-ChildItem Cert:\LocalMachine\Root, Cert:\CurrentUser\Root, Cert:\LocalMachine\CA | Sort-Object Thumbprint -Unique
    ($certs | ForEach-Object {
      "-----BEGIN CERTIFICATE-----`n" + [Convert]::ToBase64String($_.RawData, 'InsertLineBreaks') + "`n-----END CERTIFICATE-----"
    }) -join "`n" | Set-Content -Encoding ascii $pem
    try {
      Invoke-Checked $VenvPython @('-m', 'pip', 'install', '--disable-pip-version-check', '--cert', $pem, '--upgrade', 'pip')
    } finally {
      Remove-Item -Force $pem -ErrorAction SilentlyContinue
    }
  }

  # --- 3. dependências fixadas + PyInstaller ---------------------------------------
  Write-Step 'Instalando dependências fixadas do worker'
  Invoke-Checked $VenvPython @('-m', 'pip', 'install', '--disable-pip-version-check', '-r', $Requirements)
  Invoke-Checked $VenvPython @('-m', 'pip', 'install', '--disable-pip-version-check', "pyinstaller==$PyInstallerVersion")
  Set-Content -Path $hashFile -Value $reqHash -Encoding ascii
}

# --- 4. PyInstaller ------------------------------------------------------------------
Write-Step 'Gerando karaoke-worker.exe (PyInstaller onedir)'
$workPath = Join-Path $BuildDir "pyi-work$Suffix"
New-Item -ItemType Directory -Force $OutDir | Out-Null
Invoke-Checked $VenvPython @('-m', 'PyInstaller', '--noconfirm', '--clean', '--log-level', 'WARN',
  '--distpath', $OutDir, '--workpath', $workPath, $SpecFile)

$workerOut = Join-Path $OutDir 'karaoke-worker'
$profileJson = [ordered]@{ profile = $AcceleratorProfile; frozen = $true; built_at = (Get-Date).ToUniversalTime().ToString('o') }
[IO.File]::WriteAllText((Join-Path $workerOut 'accelerator_profile.json'), ($profileJson | ConvertTo-Json), (New-Object Text.UTF8Encoding $false))

$sizeMb = [math]::Round(((Get-ChildItem $workerOut -Recurse -File | Measure-Object Length -Sum).Sum) / 1MB)
Write-Host "`nWorker gerado em: $workerOut ($sizeMb MB)" -ForegroundColor Green
