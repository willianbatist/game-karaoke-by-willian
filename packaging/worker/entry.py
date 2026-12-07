"""
Ponto de entrada do worker congelado (karaoke-worker.exe) — FASE_5 §6.4.

Equivale a `python -m karaoke_worker`, com ajustes que só fazem sentido no executável:
- NUMBA_CACHE_DIR numa pasta gravável (a pasta do programa pode estar num pendrive protegido
  ou em Program Files); o librosa usa numba e tentaria gravar o cache ao lado do código.
- multiprocessing.freeze_support(): exigido no Windows quando algum pacote cria processos filhos.
"""

import multiprocessing
import os
import sys


def _configure_environment() -> None:
    from karaoke_worker.util import paths

    numba_cache = paths.temp_dir() / "karaoke-numba-cache"
    try:
        numba_cache.mkdir(parents=True, exist_ok=True)
        os.environ.setdefault("NUMBA_CACHE_DIR", str(numba_cache))
    except OSError:
        pass


if __name__ == "__main__":
    multiprocessing.freeze_support()
    _configure_environment()

    from karaoke_worker.__main__ import main

    sys.exit(main())
