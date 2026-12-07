/**
 * Processo falso do `Karaoke.exe mic-monitor` para testes (CONTRACTS.md §13).
 * Labels especiais no "start": "negado" → ACCESS_DENIED · "sumiu" → DEVICE_NOT_FOUND ·
 * "cai" → inicia e, logo depois, emite erro assíncrono DEVICE_LOST + stopped (sem id).
 * Encerra quando o stdin fecha.
 */

import readline from "node:readline";

let running = false;
let gain = 1;

function emit(evt) {
  process.stdout.write(`${JSON.stringify(evt)}\n`);
}

emit({ event: "ready", protocol_version: 1, engines: ["wasapi", "audiograph"] });

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let cmd;
  try {
    cmd = JSON.parse(line);
  } catch {
    emit({ event: "error", code: "BAD_COMMAND", message: "Linha não é JSON." });
    return;
  }
  const id = cmd.id;
  switch (cmd.cmd) {
    case "list_devices":
      emit({
        id,
        event: "devices",
        inputs: [{ id: "in-1", label: "Microfone (Fake USB)", default: true }],
        outputs: [{ id: "out-1", label: "Alto-falantes (Fake)", default: true }],
      });
      break;
    case "start":
      if (cmd.input_label === "negado") {
        emit({ id, event: "error", code: "ACCESS_DENIED", message: "acesso negado" });
        break;
      }
      if (cmd.input_label === "sumiu") {
        emit({ id, event: "error", code: "DEVICE_NOT_FOUND", message: "não encontrado" });
        break;
      }
      running = true;
      gain = cmd.gain ?? 1;
      emit({
        id,
        event: "started",
        engine: cmd.engine === "audiograph" ? "audiograph" : "wasapi",
        mode: "raw",
        input: cmd.input_label ?? "Microfone (Fake USB)",
        output: cmd.output_label ?? "Alto-falantes (Fake)",
        sample_rate: 48000,
        input_sample_rate: 48000,
        period_ms: 2.67,
        latency_ms: 12.5,
        gain,
        details: { render_period_ms: 2.67 },
      });
      if (cmd.input_label === "cai") {
        setTimeout(() => {
          running = false;
          emit({ event: "error", code: "DEVICE_LOST", message: "microfone desconectado" });
          emit({ event: "stopped" });
        }, 50);
      }
      break;
    case "set_gain":
      gain = cmd.gain;
      emit({ id, event: "gain", gain, running });
      break;
    case "status":
      emit({ id, event: "status", running, engine: "wasapi", latency_ms: 13.1, underruns: 0, gain });
      break;
    case "stop":
      running = false;
      emit({ id, event: "stopped" });
      break;
    case "quit":
      process.exit(0);
      break;
    default:
      emit({ id, event: "error", code: "BAD_COMMAND", message: `Comando desconhecido: ${cmd.cmd}` });
  }
});
rl.on("close", () => process.exit(0));
