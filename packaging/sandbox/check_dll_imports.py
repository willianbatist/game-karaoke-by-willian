"""Checagem estática de DLLs da pasta portátil (FASE_5 T5.8) — "falta alguma DLL num PC formatado?".

Lê a tabela de importação de todo .exe/.dll/.pyd da pasta e procura:
  1. DLLs do runtime do Visual C++ (não vêm num Windows recém-instalado) importadas por algum
     binário sem uma cópia local que o carregador do Windows encontre;
  2. qualquer DLL importada que não exista nem na pasta nem no System32 desta máquina.

Uso (o pefile já vem com o PyInstaller no venv de build):
    packaging\\build\\venv-win\\Scripts\\python.exe packaging\\sandbox\\check_dll_imports.py dist\\Karaoke

Código 0 = nada faltando. Não substitui o teste no Sandbox: DLLs carregadas por caminho em tempo
de execução (LoadLibrary) não aparecem na tabela de importação.
"""

import os
import re
import sys
from collections import defaultdict
from pathlib import Path

import pefile

# Runtime do Visual C++ 2015+ (redistribuível; ausente num Windows limpo). O UCRT
# (ucrtbase.dll, api-ms-win-crt-*) faz parte do Windows 10/11 e não entra aqui.
VC_RUNTIME = re.compile(r"^(msvcp140.*|vcruntime140.*|concrt140|vccorlib140|vcomp140|vcamp140|mfc140.*)\.dll$", re.I)
SYSTEM32 = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32"

# Importações que podem faltar sem quebrar nada (o pacote tem alternativa em tempo de execução).
OPTIONAL = {
    "tbb12.dll": "camada de threads TBB do numba; sem ela o numba usa omp/workqueue (igual no dev)",
}


def imports_of(path: Path) -> list[str]:
    try:
        pe = pefile.PE(str(path), fast_load=True)
        pe.parse_data_directories(directories=[pefile.DIRECTORY_ENTRY["IMAGE_DIRECTORY_ENTRY_IMPORT"],
                                               pefile.DIRECTORY_ENTRY["IMAGE_DIRECTORY_ENTRY_DELAY_IMPORT"]])
        names = [e.dll.decode(errors="replace") for e in getattr(pe, "DIRECTORY_ENTRY_IMPORT", [])]
        names += [e.dll.decode(errors="replace") for e in getattr(pe, "DIRECTORY_ENTRY_DELAY_IMPORT", [])]
        pe.close()
        return names
    except pefile.PEFormatError:
        return []


def runtime_dll_dirs(root: Path) -> list[Path]:
    """Pastas que os próprios pacotes registram com os.add_dll_directory ao serem importados:
    *.libs (wheels reparadas pelo delvewheel: numpy, scipy, llvmlite...) e torch/lib."""
    internal = root / "worker" / "_internal"
    if not internal.exists():
        return []
    dirs = [d for d in internal.rglob("*.libs") if d.is_dir()]
    torch_lib = internal / "torch" / "lib"
    if torch_lib.exists():
        dirs.append(torch_lib)
    return dirs


def search_dirs(binary: Path, root: Path, extra: list[Path]) -> list[Path]:
    """Onde o carregador procura as dependências deste binário (aproximação)."""
    dirs = [binary.parent]
    worker = root / "worker"
    if worker in binary.parents or binary.parent == worker:
        # Processo karaoke-worker.exe: pasta do .exe + _internal (o PyInstaller a registra com
        # AddDllDirectory) + a pasta do próprio .pyd/.dll (LOAD_WITH_ALTERED_SEARCH_PATH)
        # + as pastas registradas pelos pacotes.
        dirs += [worker, worker / "_internal", *extra]
    return dirs


def main() -> int:
    root = Path(sys.argv[1] if len(sys.argv) > 1 else "dist/Karaoke").resolve()
    binaries = [p for p in root.rglob("*") if p.suffix.lower() in {".exe", ".dll", ".pyd"} and p.is_file()]
    local_by_dir = defaultdict(set)
    for p in binaries:
        local_by_dir[p.parent].add(p.name.lower())

    extra = runtime_dll_dirs(root)
    vc_missing, unknown, optional_missing = [], defaultdict(set), defaultdict(set)
    vc_users = 0
    for binary in binaries:
        for dll in imports_of(binary):
            lower = dll.lower()
            local = any(lower in local_by_dir[d] for d in search_dirs(binary, root, extra))
            if VC_RUNTIME.match(lower):
                vc_users += 1
                if not local:
                    vc_missing.append(f"{binary.relative_to(root)} → {dll}")
            elif not local and not lower.startswith(("api-ms-win-", "ext-ms-")) and not (SYSTEM32 / dll).exists():
                target = optional_missing if lower in OPTIONAL else unknown
                target[dll].add(str(binary.relative_to(root)))

    print(f"{len(binaries)} binários analisados em {root}")
    print(f"importações do runtime VC++: {vc_users} (todas devem ter cópia local)")
    if vc_missing:
        print(f"\nVC++ SEM CÓPIA LOCAL ({len(vc_missing)}):")
        for line in sorted(vc_missing):
            print(f"  {line}")
    if unknown:
        print(f"\nDLLs não encontradas nem na pasta nem no System32 ({len(unknown)}):")
        for dll, users in sorted(unknown.items()):
            print(f"  {dll}  ← {', '.join(sorted(users)[:3])}{' ...' if len(users) > 3 else ''}")
    for dll, users in sorted(optional_missing.items()):
        print(f"\n(opcional) {dll} ausente ← {', '.join(sorted(users))}: {OPTIONAL[dll.lower()]}")
    ok = not vc_missing and not unknown
    print("\nOK: nenhuma DLL faltando" if ok else "\nFALHA")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
