"""
Contrato de ambiente do worker (FASE_5_BUILD_PORTATIL_WINDOWS.md §5).

Único módulo do worker que lê variáveis `KARAOKE_*`. Precedência:
  variável `KARAOKE_*` definida (não vazia) → layout de desenvolvimento (repo, venv, PATH).
As funções leem o ambiente a cada chamada para que testes possam alterá-lo.
"""

import os
import shutil
import sys
import tempfile
from pathlib import Path

PACKAGE_DIR = Path(__file__).resolve().parent.parent


def _env(name: str) -> str | None:
    value = os.environ.get(name, "").strip()
    return value or None


def _env_path(name: str) -> Path | None:
    value = _env(name)
    return Path(value).resolve() if value else None


def is_frozen() -> bool:
    """True quando rodando como executável congelado (PyInstaller)."""
    return bool(getattr(sys, "frozen", False))


def mode() -> str:
    return "portable" if _env("KARAOKE_MODE") == "portable" else "dev"


def worker_dir() -> Path:
    """Pasta do worker: KARAOKE_WORKER_DIR → pasta do .exe congelado → worker/ do repositório."""
    explicit = _env_path("KARAOKE_WORKER_DIR")
    if explicit:
        return explicit
    if is_frozen():
        return Path(sys.executable).resolve().parent
    return PACKAGE_DIR.parent


def app_dir() -> Path:
    """Raiz da aplicação (onde ficam config/): KARAOKE_APP_DIR → pasta acima do worker."""
    return _env_path("KARAOKE_APP_DIR") or worker_dir().parent


def config_file() -> Path:
    return app_dir() / "config" / "default.json"


def models_dir() -> Path:
    return _env_path("KARAOKE_MODELS_DIR") or worker_dir() / "models"


def profile_file() -> Path:
    return worker_dir() / "accelerator_profile.json"


def data_dir() -> Path:
    """Onde ficam cache e dados (usado para medir espaço livre)."""
    return _env_path("KARAOKE_DATA_DIR") or app_dir()


def temp_dir() -> Path:
    return _env_path("KARAOKE_TEMP_DIR") or Path(tempfile.gettempdir())


def _resolve_binary(env_name: str, binary_name: str) -> str | None:
    """KARAOKE_<X> (precisa existir) → pasta do Python do venv (dev) → PATH."""
    explicit = _env_path(env_name)
    if explicit:
        return str(explicit) if explicit.is_file() else None

    if not is_frozen():
        venv_bin = Path(sys.executable).resolve().parent
        for candidate in (binary_name, f"{binary_name}.exe"):
            path = venv_bin / candidate
            if path.is_file():
                return str(path)

    return shutil.which(binary_name)


def ffmpeg_bin() -> str | None:
    return _resolve_binary("KARAOKE_FFMPEG", "ffmpeg")


def ffprobe_bin() -> str | None:
    return _resolve_binary("KARAOKE_FFPROBE", "ffprobe")


def ytdlp_bin() -> str | None:
    return _resolve_binary("KARAOKE_YTDLP", "yt-dlp")


def node_bin() -> str | None:
    """Runtime JS do yt-dlp: KARAOKE_NODE (o backend sempre passa o Node que o executa) → PATH."""
    explicit = _env_path("KARAOKE_NODE")
    if explicit:
        return str(explicit) if explicit.is_file() else None
    return shutil.which("node")


def ytdlp_js_runtime_args() -> list[str]:
    """Argumentos que ativam o Node como runtime JS do yt-dlp (só o deno vem ativo por padrão)."""
    node = node_bin()
    return ["--js-runtimes", f"node:{node}"] if node else []


def expose_binaries_on_path() -> None:
    """
    Põe a pasta do ffmpeg/ffprobe resolvidos no início do PATH deste processo.
    Bibliotecas como audio-separator e pydub chamam `ffmpeg` pelo nome (via PATH) e ignoram
    KARAOKE_FFMPEG; no portátil o PC não tem ffmpeg instalado. Os arquivos precisam se chamar
    ffmpeg(.exe)/ffprobe(.exe) para essas bibliotecas os acharem.
    """
    current = os.environ.get("PATH", "")
    entries = [entry for entry in current.split(os.pathsep) if entry]
    normalized = {os.path.normcase(os.path.normpath(entry)) for entry in entries}
    extra: list[str] = []
    for binary in (ffmpeg_bin(), ffprobe_bin()):
        if not binary:
            continue
        folder = str(Path(binary).parent)
        key = os.path.normcase(os.path.normpath(folder))
        if key not in normalized:
            normalized.add(key)
            extra.append(folder)
    if extra:
        os.environ["PATH"] = os.pathsep.join(extra + entries)


def describe() -> dict[str, str | None]:
    """Caminhos efetivos para o relatório do doctor."""
    return {
        "app_dir": str(app_dir()),
        "worker_dir": str(worker_dir()),
        "models_dir": str(models_dir()),
        "data_dir": str(data_dir()),
        "temp_dir": str(temp_dir()),
        "ffmpeg": ffmpeg_bin(),
        "ffprobe": ffprobe_bin(),
        "yt_dlp": ytdlp_bin(),
        "node": node_bin(),
    }
