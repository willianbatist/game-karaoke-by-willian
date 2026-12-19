"""
Detecção de hardware, teste real do acelerador e inventário de dependências
para o comando `doctor --json` (CONTRACTS.md §2.4).
"""

import json
import os
import platform
import shutil
import subprocess
from typing import Any

from karaoke_worker import CONTRACT_VERSION
from karaoke_worker.util import paths

# Caminhos resolvidos pelo contrato de ambiente (util/paths.py); sem KARAOKE_* = layout do repo
WORKER_DIR = paths.worker_dir()
ROOT_DIR = paths.app_dir()
PROFILE_FILE = paths.profile_file()
MODELS_DIR = paths.models_dir()
DEFAULT_CONFIG_FILE = paths.config_file()


def get_installed_profile() -> str:
    """Lê o perfil gravado em worker/accelerator_profile.json."""
    if PROFILE_FILE.exists():
        try:
            data = json.loads(PROFILE_FILE.read_text(encoding="utf-8"))
            profile = data.get("profile")
            if isinstance(profile, str) and profile:
                return profile
        except Exception:
            pass
    return "unknown"


def detect_hardware_accelerator() -> str:
    """Detecta qual acelerador de hardware está disponível no sistema atual."""
    system = platform.system().lower()
    machine = platform.machine().lower()

    if system == "darwin":
        return "mps" if machine == "arm64" else "cpu"

    if shutil.which("nvidia-smi"):
        try:
            res = subprocess.run(
                ["nvidia-smi"], capture_output=True, text=True, timeout=5
            )
            if res.returncode == 0:
                return "cuda"
        except Exception:
            pass

    if system == "windows":
        return "directml"

    # ROCm no Linux exige /dev/kfd acessível
    if system == "linux" and os.path.exists("/dev/kfd"):
        return "rocm"

    return "cpu"


def test_accelerator(profile: str) -> dict[str, Any]:
    """Executa um teste real de inicialização do backend de inferência."""
    try:
        import onnxruntime as ort

        providers = ort.get_available_providers()
    except Exception as exc:
        return {
            "ok": False,
            "device": "cpu",
            "detail": f"Falha ao importar onnxruntime: {exc}",
        }

    if profile == "cuda":
        if "CUDAExecutionProvider" in providers:
            return {"ok": True, "device": "cuda", "detail": ""}
        return {
            "ok": False,
            "device": "cpu",
            "detail": "CUDAExecutionProvider indisponível no onnxruntime.",
        }

    if profile == "directml":
        if "DmlExecutionProvider" in providers:
            return {"ok": True, "device": "directml", "detail": _torch_directml_detail()}
        return {
            "ok": False,
            "device": "cpu",
            "detail": "DmlExecutionProvider indisponível no onnxruntime.",
        }

    if profile == "rocm":
        if "ROCMExecutionProvider" in providers:
            return {"ok": True, "device": "rocm", "detail": ""}
        return {
            "ok": False,
            "device": "cpu",
            "detail": "ROCMExecutionProvider indisponível no onnxruntime.",
        }

    if profile == "mps":
        try:
            import torch

            if hasattr(torch.backends, "mps") and torch.backends.mps.is_available():
                return {"ok": True, "device": "mps", "detail": ""}
        except Exception:
            pass
        return {
            "ok": True,
            "device": "cpu",
            "detail": "MPS indisponível; usando CPU.",
        }

    # Perfil 'cpu' (ou fallback)
    if "CPUExecutionProvider" in providers:
        return {"ok": True, "device": "cpu", "detail": ""}

    return {
        "ok": False,
        "device": "cpu",
        "detail": f"Provedores inesperados: {providers}",
    }


def _torch_directml_detail() -> str:
    """GPU vista pelo torch-directml (modelos Roformer do perfil alto). Só informativo."""
    try:
        import torch_directml

        if torch_directml.is_available() and torch_directml.device_count() > 0:
            return f"torch-directml: {torch_directml.device_name(0).rstrip(chr(0))}"
        return "torch-directml sem GPU compatível: Roformer usa o modelo de reserva"
    except Exception:
        return "torch-directml ausente: só modelos ONNX na GPU"


def resolve_execution_device(requested_device: str, installed_profile: str) -> str:
    """Resolve o dispositivo efetivo ('auto' usa o perfil instalado se estiver funcional)."""
    target = installed_profile if requested_device == "auto" else requested_device
    if target not in ("cpu", "cuda", "directml", "rocm", "mps"):
        return "cpu"
    test_res = test_accelerator(target)
    return test_res["device"] if test_res["ok"] else "cpu"


def check_binary_version(
    resolved_path: str | None,
    version_args: list[str],
) -> dict[str, Any]:
    """Verifica se um executável externo (ffmpeg, yt-dlp) existe e retorna sua versão."""
    if not resolved_path:
        return {"ok": False, "version": ""}

    try:
        res = subprocess.run(
            [resolved_path, *version_args],
            capture_output=True,
            text=True,
            timeout=10,
        )
        if res.returncode != 0:
            return {"ok": False, "version": ""}
        first_line = (res.stdout or res.stderr or "").strip().splitlines()[0]
        return {"ok": True, "version": first_line}
    except Exception:
        return {"ok": False, "version": ""}


def check_models() -> list[dict[str, Any]]:
    """Verifica se o modelo de separação configurado está baixado: config/default.json e, por
    cima, <pasta de dados>/config.override.json (o perfil alto troca o modelo por lá)."""
    model_name = "UVR_MDXNET_KARA_2.onnx"
    for cfg_file in (DEFAULT_CONFIG_FILE, paths.data_dir() / "config.override.json"):
        if not cfg_file.exists():
            continue
        try:
            cfg = json.loads(cfg_file.read_text(encoding="utf-8"))
            configured = cfg.get("worker", {}).get("separation_model")
            if isinstance(configured, str) and configured and not configured.startswith("<"):
                model_name = configured
        except Exception:
            pass

    model_file = MODELS_DIR / model_name
    downloaded = model_file.is_file() and model_file.stat().st_size > 0
    return [{"name": model_name, "downloaded": downloaded}]


def build_doctor_report() -> dict[str, Any]:
    """Monta o relatório JSON completo conforme CONTRACTS.md §2.4."""
    installed_profile = get_installed_profile()
    detected_profile = detect_hardware_accelerator()
    accel_test = test_accelerator(installed_profile)

    ffmpeg_info = check_binary_version(paths.ffmpeg_bin(), ["-version"])
    ytdlp_info = check_binary_version(paths.ytdlp_bin(), ["--version"])
    models_info = check_models()

    disk_target = paths.data_dir()
    usage = shutil.disk_usage(disk_target if disk_target.exists() else ROOT_DIR)
    disk_free_gb = round(usage.free / (1024**3), 1)

    return {
        "contract_version": CONTRACT_VERSION,
        "mode": paths.mode(),
        "frozen": paths.is_frozen(),
        "paths": paths.describe(),
        "python_version": platform.python_version(),
        "accelerator_profile_installed": installed_profile,
        "accelerator_detected": detected_profile,
        "accelerator_test": accel_test,
        "ffmpeg": ffmpeg_info,
        "yt_dlp": ytdlp_info,
        "models": models_info,
        "disk_free_gb": disk_free_gb,
    }