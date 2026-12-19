# -*- mode: python ; coding: utf-8 -*-
# PyInstaller: worker congelado em modo pasta (onedir) — FASE_5 §6.4.
# Uso (pelo build-worker.ps1): pyinstaller packaging/worker/karaoke-worker.spec --distpath <saida> --workpath <tmp>

import glob
import importlib.util
import os

from PyInstaller.utils.hooks import (
    collect_all,
    collect_data_files,
    collect_dynamic_libs,
    collect_submodules,
)

SPEC_DIR = os.path.abspath(SPECPATH)  # SPECPATH = pasta onde está este .spec
REPO_DIR = os.path.abspath(os.path.join(SPEC_DIR, "..", ".."))
WORKER_SRC = os.path.join(REPO_DIR, "worker")

datas = []
binaries = []
hiddenimports = []

# As etapas são carregadas com importlib.import_module("karaoke_worker.steps.<etapa>"):
# o PyInstaller não as enxerga sozinho. Lista explícita a partir dos arquivos de steps/
# (collect_submodules não funciona aqui: o pacote não está no sys.path ao avaliar o .spec).
STEPS_DIR = os.path.join(WORKER_SRC, "karaoke_worker", "steps")
hiddenimports += [
    "karaoke_worker.steps." + os.path.splitext(name)[0]
    for name in sorted(os.listdir(STEPS_DIR))
    if name.endswith(".py") and name != "__init__.py"
]

# audio-separator: arquiteturas importadas sob demanda + arquivos de dados (models.json etc.)
for package in ("audio_separator",):
    pkg_datas, pkg_binaries, pkg_hidden = collect_all(package)
    datas += pkg_datas
    binaries += pkg_binaries
    hiddenimports += pkg_hidden

# torchvision (importado pelo onnx2torch) carrega _C_stable.pyd/image_stable.pyd por caminho
# (torch.ops.load_library), não por import: sem isto falha com "operator torchvision::nms does not exist".
# (collect_dynamic_libs só pega .dll; estes são .pyd.)
TORCHVISION_DIR = importlib.util.find_spec("torchvision").submodule_search_locations[0]
binaries += [(path, "torchvision") for path in glob.glob(os.path.join(TORCHVISION_DIR, "*.pyd"))]
binaries += collect_dynamic_libs("torchvision")

# Perfil alto (T5.12): torch_directml carrega DirectML.dll e o backend da GPU por caminho.
# No perfil padrão o pacote nem está instalado, e nada muda.
if os.environ.get("KARAOKE_WORKER_PROFILE") == "alto":
    for package in ("torch_directml",):
        pkg_datas, pkg_binaries, pkg_hidden = collect_all(package)
        datas += pkg_datas
        binaries += pkg_binaries
        hiddenimports += pkg_hidden

# librosa usa lazy_loader (submódulos e arquivos .pyi/dados resolvidos em tempo de execução)
hiddenimports += collect_submodules("librosa")
datas += collect_data_files("librosa", include_py_files=False)
datas += collect_data_files("lazy_loader")

a = Analysis(
    [os.path.join(SPEC_DIR, "entry.py")],
    pathex=[WORKER_SRC],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    runtime_hooks=[],
    excludes=[
        # Não usados pelo worker (reduzem tamanho e tempo de build).
        # torchvision NÃO pode sair: onnx2torch (via audio-separator) importa no carregamento.
        "tkinter",
        "matplotlib",
        "IPython",
        "jupyter",
        "notebook",
        "pytest",
        "yt_dlp",
    ],
    noarchive=False,
)

pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="karaoke-worker",
    debug=False,
    strip=False,
    upx=False,  # UPX aumenta falsos positivos de antivírus
    console=True,  # stdout/stderr são o contrato JSON Lines com o Node
)

coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=False,
    name="karaoke-worker",
)
