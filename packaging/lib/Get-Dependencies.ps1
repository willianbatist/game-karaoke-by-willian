<#
.SYNOPSIS
  Baixa e verifica os binários externos do build portátil (packaging\deps.json) — FASE_5 T5.4.

.DESCRIPTION
  Para cada item de "downloads":
    1. Reaproveita o arquivo em -DownloadDir se o SHA-256 bater; senão baixa de novo
       (para um .part, renomeado só depois da verificação).
    2. SHA-256 diferente do fixado em deps.json → apaga o arquivo e FALHA. Nunca há exceção.
    3. Copia para -OutDir só o que "extract" pede (zip) ou o próprio arquivo ("file").
  Para cada item de "system_files" (runtime VC++), copia os arquivos da máquina de build;
  falha se algum faltar.

  -OutDir recebe o layout da pasta portátil (runtime\, bin\, licenses\, worker\...). O
  build-portable.ps1 (T5.7) copia esse conteúdo para dist\Karaoke\.

  Os downloads usam o repositório de certificados do Windows (Invoke-WebRequest), então
  funcionam com antivírus que inspeciona HTTPS. A verificação TLS nunca é desligada.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File packaging\lib\Get-Dependencies.ps1
#>
[CmdletBinding()]
param(
  [string]$DepsFile,
  [string]$DownloadDir,
  [string]$OutDir,
  [switch]$SkipSystemFiles
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'  # a barra de progresso deixa o Invoke-WebRequest muito lento no PS 5.1
$RepoDir = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
if (-not $DepsFile) { $DepsFile = Join-Path $RepoDir 'packaging\deps.json' }
if (-not $DownloadDir) { $DownloadDir = Join-Path $RepoDir 'packaging\.downloads' }
if (-not $OutDir) { $OutDir = Join-Path $RepoDir 'packaging\build\deps' }

Add-Type -AssemblyName System.IO.Compression.FileSystem
# TLS 1.2 explícito: o PS 5.1 em Windows 10 antigos pode tentar só TLS 1.0/1.1
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

function Write-Step($msg) { Write-Host "`n==> $msg" -ForegroundColor Cyan }

function Get-Sha256([string]$Path) {
  (Get-FileHash -Path $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Resolve-Target([string]$Relative) {
  # Destino sempre dentro de -OutDir (deps.json não pode escrever fora da pasta portátil)
  $root = [IO.Path]::GetFullPath($OutDir).TrimEnd('\') + '\'
  $full = [IO.Path]::GetFullPath((Join-Path $OutDir ($Relative -replace '/', '\')))
  if (-not $full.StartsWith($root, [StringComparison]::OrdinalIgnoreCase)) {
    throw "Destino fora da pasta de saída: '$Relative'"
  }
  New-Item -ItemType Directory -Force (Split-Path $full -Parent) | Out-Null
  return $full
}

function Save-Download($dep) {
  $expected = $dep.sha256.ToLowerInvariant()
  $uri = [Uri]$dep.url
  $fileName = [IO.Path]::GetFileName($uri.LocalPath)
  $target = Join-Path $DownloadDir $fileName

  if (Test-Path $target) {
    if ((Get-Sha256 $target) -eq $expected) {
      Write-Host "  $($dep.name) $($dep.version): já baixado ($fileName), SHA-256 ok"
      return $target
    }
    Write-Host "  $($dep.name): arquivo em cache com SHA-256 diferente; baixando de novo"
    Remove-Item -Force $target
  }

  $part = "$target.part"
  if (Test-Path $part) { Remove-Item -Force $part }
  Write-Host "  $($dep.name) $($dep.version): baixando $($dep.url)"
  if ($uri.IsFile) {
    Copy-Item -LiteralPath $uri.LocalPath -Destination $part
  } else {
    Invoke-WebRequest -Uri $dep.url -OutFile $part -UseBasicParsing
  }

  $actual = Get-Sha256 $part
  if ($actual -ne $expected) {
    Remove-Item -Force $part
    throw "SHA-256 inválido para $($dep.name) $($dep.version) ($fileName): esperado $expected, obtido $actual. Download descartado."
  }
  Move-Item -Force $part $target
  Write-Host ("  {0}: SHA-256 ok ({1:n1} MB)" -f $dep.name, ((Get-Item $target).Length / 1MB))
  return $target
}

function Install-Download($dep, [string]$archive) {
  switch ($dep.type) {
    'file' {
      Copy-Item -Force $archive (Resolve-Target $dep.to)
    }
    'zip' {
      $zip = [IO.Compression.ZipFile]::OpenRead($archive)
      try {
        foreach ($item in $dep.extract) {
          # Alguns zips gerados no Windows usam '\' nos nomes; compara normalizado para '/'
          $wanted = $item.from -replace '\\', '/'
          $entry = $zip.Entries | Where-Object { ($_.FullName -replace '\\', '/') -eq $wanted } | Select-Object -First 1
          if (-not $entry) { throw "$($dep.name): '$($item.from)' não existe em $([IO.Path]::GetFileName($archive))" }
          [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, (Resolve-Target $item.to), $true)
        }
      } finally {
        $zip.Dispose()
      }
    }
    default { throw "$($dep.name): tipo desconhecido '$($dep.type)' (use 'zip' ou 'file')" }
  }
}

# --- execução ---------------------------------------------------------------------
if (-not (Test-Path $DepsFile)) { throw "deps.json não encontrado: $DepsFile" }
$deps = Get-Content -Raw -Encoding UTF8 $DepsFile | ConvertFrom-Json
if ($deps.schema -ne 1) { throw "Versão de schema não suportada em deps.json: $($deps.schema)" }
New-Item -ItemType Directory -Force $DownloadDir, $OutDir | Out-Null

Write-Step "Binários externos ($DepsFile)"
$installed = @()
foreach ($dep in $deps.downloads) {
  $archive = Save-Download $dep
  Install-Download $dep $archive
  $installed += [ordered]@{ name = $dep.name; version = $dep.version; sha256 = $dep.sha256.ToLowerInvariant() }
}

if (-not $SkipSystemFiles) {
  foreach ($group in $deps.system_files) {
    Write-Step "Arquivos da máquina de build: $($group.name)"
    $sourceDir = [Environment]::ExpandEnvironmentVariables($group.source_dir)
    $missing = @($group.files | Where-Object { -not (Test-Path (Join-Path $sourceDir $_)) })
    if ($missing.Count -gt 0) {
      throw "$($group.name): faltam $($missing -join ', ') em $sourceDir. Instale o Microsoft Visual C++ Redistributable x64 (2015-2022 ou mais novo) na máquina de build."
    }
    $versions = @{}
    foreach ($file in $group.files) {
      $source = Join-Path $sourceDir $file
      Copy-Item -Force $source (Resolve-Target "$($group.to)/$file")
      $versions[$file] = (Get-Item $source).VersionInfo.FileVersion
    }
    $installed += [ordered]@{ name = $group.name; version = ($versions.Values | Sort-Object -Unique) -join ', '; files = $group.files.Count }
    Write-Host "  $($group.files.Count) arquivos copiados de $sourceDir"
  }
}

# Registro do que foi montado (o build-portable.ps1 incorpora ao version.json)
$manifest = [ordered]@{ generated_at = (Get-Date).ToString('o'); dependencies = $installed }
[IO.File]::WriteAllText((Join-Path $OutDir 'deps-manifest.json'), ($manifest | ConvertTo-Json -Depth 4), (New-Object Text.UTF8Encoding $false))

Write-Step "Dependências prontas em $OutDir"
Get-ChildItem -Recurse -File $OutDir | ForEach-Object {
  "  {0,-40} {1,8:n1} MB" -f $_.FullName.Substring($OutDir.Length).TrimStart('\'), ($_.Length / 1MB)
}
