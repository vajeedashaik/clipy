#!/usr/bin/env node
/**
 * Transcribe a video or audio file on this machine with @clipy/transcribe.
 *
 *   pnpm install --frozen-lockfile && pnpm build
 *   node examples/transcribe-file.mjs talk.mp4           # on-device, english-fast
 *   node examples/transcribe-file.mjs talk.mp4 --none    # transcription off
 *
 * The first on-device run downloads the english-fast model (free, about
 * 104 MB, once) into the platform cache folder, checking every file against a
 * pinned SHA-256. After that nothing leaves the machine. With `--none` no
 * model is needed: the result has no segments, only a gap over the whole file.
 *
 * Needs ffmpeg on PATH (or CLIPY_FFMPEG set to it). Progress goes to stderr,
 * the transcript to stdout. Ctrl+C cancels a download or transcription and
 * leaves nothing half-installed.
 */
import { existsSync, statSync } from "node:fs";
import { parseArgs } from "node:util";

const MODEL = "english-fast";
const USAGE = "Usage: node examples/transcribe-file.mjs <video-or-audio-file> [--none]";

// The package is a workspace package, not a dependency of the repository root,
// so the example loads its build by path.
const entry = new URL("../packages/transcribe/dist/index.js", import.meta.url);

/** `mm:ss.mmm`, or `h:mm:ss.mmm` from one hour on. */
function clock(ms) {
  const total = Math.max(0, Math.round(ms));
  const h = Math.floor(total / 3_600_000);
  const m = Math.floor((total % 3_600_000) / 60_000);
  const s = Math.floor((total % 60_000) / 1000);
  const rest = `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(total % 1000).padStart(3, "0")}`;
  return h > 0 ? `${h}:${rest}` : rest;
}

function span(startMs, endMs) {
  return `[${clock(startMs)} -> ${clock(endMs)}]`;
}

/**
 * Prints `stage NN%` to stderr. On a terminal one line is rewritten in place;
 * in a log only every 10% is printed, so the output stays short. Once `signal`
 * is aborted nothing more is printed: a piece the speech engine had already
 * finished can still report progress after a cancel.
 */
function progressPrinter(signal) {
  const tty = process.stderr.isTTY;
  let stage = null;
  let shown = -1;
  const end = () => {
    if (tty && stage !== null) process.stderr.write("\n");
    stage = null;
    shown = -1;
  };
  const update = (nextStage, fraction) => {
    if (signal.aborted) return;
    const pct = Math.max(0, Math.min(100, Math.floor(fraction * 100)));
    if (nextStage !== stage) {
      end();
      stage = nextStage;
    }
    const step = tty ? pct : Math.floor(pct / 10) * 10;
    if (step === shown) return;
    shown = step;
    process.stderr.write(tty ? `\r${stage} ${String(pct).padStart(3)}%` : `${stage} ${step}%\n`);
  };
  return { update, end };
}

function printGaps(gaps) {
  if (gaps.length === 0) return;
  console.log("\nGaps (no transcript):");
  for (const g of gaps) console.log(`${span(g.startMs, g.endMs)} ${g.reason}`);
}

async function main() {
  let args;
  try {
    args = parseArgs({
      allowPositionals: true,
      options: { none: { type: "boolean" }, help: { type: "boolean", short: "h" } },
    });
  } catch (err) {
    console.error(`${err.message}\n${USAGE}`);
    return 2;
  }
  if (args.values.help) {
    console.log(USAGE);
    return 0;
  }
  if (args.positionals.length !== 1) {
    console.error(USAGE);
    return 2;
  }
  const [file] = args.positionals;
  let stats;
  try {
    stats = statSync(file);
  } catch (err) {
    console.error(err?.code === "ENOENT" ? `No such file: ${file}` : `Cannot read ${file} (${err?.code ?? err})`);
    return 1;
  }
  if (!stats.isFile()) {
    console.error(`Not a file: ${file}`);
    return 1;
  }
  if (!existsSync(entry)) {
    console.error("@clipy/transcribe is not built yet. Run from the repository root: pnpm install --frozen-lockfile && pnpm build");
    return 1;
  }
  const { downloadModel, LOCAL_MODELS, modelStatus, transcribe } = await import(entry.href);

  // Ctrl+C aborts cleanly: a partial model download is removed, ffmpeg and the
  // speech engine are stopped. A second Ctrl+C exits at once.
  const controller = new AbortController();
  process.once("SIGINT", () => controller.abort());
  const { signal } = controller;
  const progress = progressPrinter(signal);
  const onProgress = (p) => progress.update(p.stage, p.fraction);

  try {
    if (args.values.none) {
      const result = await transcribe(file, { kind: "none" }, { signal, onProgress });
      progress.end();
      console.log(`Engine: ${result.engine}`);
      console.log("No transcript: transcription is off.");
      if (result.gaps.length === 0) console.log("No gap reported: the length of the file could not be read.");
      printGaps(result.gaps);
      return 0;
    }

    const status = modelStatus(MODEL);
    if (!status.installed) {
      const spec = LOCAL_MODELS[MODEL];
      console.error(`The ${MODEL} model is not installed yet.`);
      console.error(`Downloading it once (free, ${Math.round(spec.sizeBytes / 1_000_000)} MB) into ${status.dir}`);
      if (spec.attribution) console.error(`Model: ${spec.attribution}`);
      await downloadModel(MODEL, { signal, onProgress: (fraction) => progress.update("download", fraction) });
      progress.end();
    }

    const result = await transcribe(file, { kind: "local", model: MODEL }, { signal, onProgress });
    progress.end();
    console.log(`Engine: ${result.engine}${result.language ? ` (language: ${result.language})` : ""}`);
    // A file with no audio track comes back from the "none" engine, with the reason as its gap.
    if (result.engine === "none") console.log("No audio to transcribe.");
    else if (result.segments.length === 0) console.log("No speech found.");
    else console.log("");
    for (const s of result.segments) console.log(`${span(s.startMs, s.endMs)} ${s.text}`);
    printGaps(result.gaps);
    return 0;
  } catch (err) {
    progress.end();
    if (signal.aborted || err?.name === "AbortError") {
      console.error("Cancelled.");
      return 130;
    }
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

process.exitCode = await main();
