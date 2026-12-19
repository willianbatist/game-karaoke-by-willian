"""
Etapa 2 (separate): separa voz principal e instrumental usando audio-separator.

Perfil padrão (device != "directml"): uma tentativa com o modelo configurado, como sempre foi.

Perfil alto desempenho (device == "directml", só no build `-Profile alto`, que traz
onnxruntime-directml + torch-directml): o modelo configurado roda na GPU e, se falhar, o
worker tenta de novo sem intervenção:
    modelo configurado na GPU → UVR_MDXNET_KARA_2 na GPU → UVR_MDXNET_KARA_2 na CPU.
O manifest registra o modelo e o dispositivo que de fato produziram a separação.
"""

import gc
import logging
import os
import time
from pathlib import Path

from karaoke_worker import CONTRACT_VERSION
from karaoke_worker.contract import (
    DataWorkerError,
    DependencyWorkerError,
    JobCanceledError,
    JobContext,
    ensure_within_workdir,
)
from karaoke_worker.steps import (
    find_source_audio,
    is_step_completed,
    mark_step_completed,
)
from karaoke_worker.util.events import emit_progress, emit_step_done

log = logging.getLogger(__name__)

# Modelo de reserva do perfil alto: vem em todo build e roda bem na GPU e na CPU.
FALLBACK_MODEL = "UVR_MDXNET_KARA_2.onnx"

# Ajustes por modelo, passados ao Separator. Roformer com overlap 2: ~3× mais rápido que o
# padrão do modelo, com resultado praticamente igual de ouvido (medição da T5.12).
MODEL_PARAMS: dict[str, dict] = {
    "mel_band_roformer_karaoke_gabox.ckpt": {
        "mdxc_params": {
            "segment_size": 256,
            "override_model_segment_size": False,
            "batch_size": 1,
            "overlap": 2,
            "pitch_shift": 0,
        }
    },
}


class _GpuUnavailable(Exception):
    """O DirectML não pôde ser usado para um modelo que só faz sentido na GPU."""


def is_roformer(model_name: str) -> bool:
    """Modelos MDXC/Roformer (.ckpt, PyTorch): na CPU levam dezenas de minutos por música."""
    return model_name.lower().endswith(".ckpt")


def separation_attempts(model_name: str, device: str) -> list[tuple[str, str]]:
    """Ordem das tentativas (modelo, dispositivo). Fora do DirectML: só a tentativa original."""
    if device != "directml":
        return [(model_name, device)]
    attempts = [(model_name, "directml"), (FALLBACK_MODEL, "directml"), (FALLBACK_MODEL, "cpu")]
    unique: list[tuple[str, str]] = []
    for item in attempts:
        if item not in unique:
            unique.append(item)
    return unique


def _separate_once(ctx: JobContext, source_audio: Path, model_name: str, device: str) -> tuple[list[str], str]:
    """Roda uma separação. Retorna (arquivos gerados, dispositivo efetivamente usado)."""
    from audio_separator.separator import Separator

    kwargs = {
        "log_level": logging.WARNING,
        "model_file_dir": str(ctx.models_dir),
        "output_dir": str(ctx.workdir),
        "output_format": "WAV",
        **MODEL_PARAMS.get(model_name, {}),
    }
    if device == "directml":
        kwargs["use_directml"] = True
        if is_roformer(model_name):
            # O audio-separator joga MDXC/Roformer para a CPU no DirectML por precaução (memória de
            # vídeo). Com GPU de 16 GB roda bem; se faltar memória, a exceção cai na próxima tentativa.
            os.environ["AUDIO_SEPARATOR_FORCE_DML_MDXC"] = "1"

    separator = Separator(**kwargs)
    used = device
    if device == "directml" and str(getattr(separator, "torch_device", "cpu")) == "cpu":
        # torch-directml ausente ou sem GPU compatível: o audio-separator caiu para a CPU
        if is_roformer(model_name):
            raise _GpuUnavailable("DirectML indisponível para o modelo Roformer")
        used = "cpu"

    separator.load_model(model_filename=model_name)
    emit_progress(
        "separate",
        35,
        "Separando voz principal e instrumental (pode levar alguns instantes)",
        device=used,
    )
    return separator.separate(str(source_audio)), used


def run(ctx: JobContext) -> None:
    start_time = time.monotonic()

    # Verifica retomada/idempotência
    if is_step_completed(ctx, "separate", ["vocals_raw.wav", "instrumental_raw.wav"]):
        emit_step_done(
            "separate",
            ["vocals_raw.wav", "instrumental_raw.wav"],
            time.monotonic() - start_time,
        )
        return

    source_audio = find_source_audio(ctx.workdir)
    if source_audio is None:
        raise DataWorkerError(
            "Arquivo de origem (source.*) não encontrado para separação vocal.",
            code="SOURCE_AUDIO_MISSING",
        )

    model_name = str(
        ctx.job.options.get("separation_model")
        or ctx.config.get("worker", {}).get("separation_model", "UVR_MDXNET_KARA_2.onnx")
    )
    attempts = separation_attempts(model_name, ctx.device)

    if not (ctx.models_dir / model_name).is_file():
        # No perfil alto, um modelo principal ausente cai para o de reserva; no padrão é erro.
        if len(attempts) > 1 and (ctx.models_dir / FALLBACK_MODEL).is_file():
            log.warning("Modelo %s ausente em %s: usando %s", model_name, ctx.models_dir, FALLBACK_MODEL)
            attempts = [a for a in attempts if a[0] == FALLBACK_MODEL]
        else:
            raise DependencyWorkerError(
                f"Modelo de separação não encontrado: {ctx.models_dir / model_name}. Rode install.py.",
                code="MODEL_MISSING",
            )

    emit_progress(
        "separate",
        10,
        f"Carregando modelo de separação ({attempts[0][0]})",
        device=attempts[0][1],
    )

    try:
        import audio_separator.separator  # noqa: F401
    except Exception as exc:
        # Traceback completo no stderr (logs livres) para diagnóstico; o evento leva só o resumo
        log.exception("Falha ao importar audio-separator")
        raise DependencyWorkerError(
            f"Falha ao importar audio-separator: {exc}",
            code="SEPARATOR_IMPORT_ERROR",
        ) from exc

    output_files: list[str] = []
    used_model, used_device = attempts[0]
    for index, (attempt_model, attempt_device) in enumerate(attempts):
        if index > 0:
            where = "na GPU" if attempt_device == "directml" else "na CPU"
            emit_progress(
                "separate",
                10,
                f"A GPU não conseguiu usar {used_model}: tentando {attempt_model} {where}",
                device=attempt_device,
            )
        try:
            output_files, used_device = _separate_once(ctx, source_audio, attempt_model, attempt_device)
            used_model = attempt_model
            break
        except JobCanceledError:
            raise
        except Exception as exc:
            if index == len(attempts) - 1:
                raise
            log.warning(
                "Separação com %s (%s) falhou; próxima tentativa: %s",
                attempt_model,
                attempt_device,
                attempts[index + 1],
                exc_info=not isinstance(exc, _GpuUnavailable),
            )
            used_model = attempt_model
            gc.collect()

    vocals_src: Path | None = None
    inst_src: Path | None = None

    for raw_item in output_files:
        candidate = Path(raw_item)
        if not candidate.is_absolute():
            candidate = ctx.workdir / candidate
        resolved = ensure_within_workdir(ctx.workdir, candidate)

        lower_name = resolved.name.lower()
        if "(vocals)" in lower_name:
            vocals_src = resolved
        elif "(instrumental)" in lower_name or "(no vocals)" in lower_name:
            inst_src = resolved

    if vocals_src is None or inst_src is None or not vocals_src.is_file() or not inst_src.is_file():
        raise DataWorkerError(
            f"Saída inesperada do audio-separator: {output_files}",
            code="SEPARATION_OUTPUT_INVALID",
        )

    vocals_dst = ensure_within_workdir(ctx.workdir, "vocals_raw.wav")
    inst_dst = ensure_within_workdir(ctx.workdir, "instrumental_raw.wav")

    os.replace(vocals_src, vocals_dst)
    os.replace(inst_src, inst_dst)

    mark_step_completed(
        ctx,
        "separate",
        updates={
            "pipeline": {
                "separation_model": used_model,
                "device_used": used_device,
                "worker_contract_version": CONTRACT_VERSION,
            }
        },
    )

    emit_progress("separate", 100, "Separação vocal concluída", device=used_device)
    emit_step_done(
        "separate",
        ["vocals_raw.wav", "instrumental_raw.wav"],
        time.monotonic() - start_time,
    )
