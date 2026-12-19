/**
 * Stage the heavy local binaries/models the editor needs into
 * `apps/desktop/build/resources/aive/`, so electron-builder can ship them as
 * `extraResources` and the packaged app runs **fully offline on first launch**
 * for everything except motion graphics.
 *
 * Bundling strategy = HYBRID (see docs/PROJECT_STATUS.md §5 / the Phase-5 plan):
 *   bundled here  → FFmpeg + ffprobe, whisper-cli (+ DLLs) + base.en model,
 *                   YuNet ONNX, an OSS font (Noto Sans, OFL-1.1).
 *   NOT bundled   → Remotion's Chrome Headless Shell (downloaded on first
 *                   motion-graphics use; it is large and Remotion manages its
 *                   own robust cache). Larger whisper models also download on
 *                   demand.
 *
 * The packaged app points the engine's env overrides (AIVE_FFMPEG / AIVE_FFPROBE
 * / AIVE_WHISPER_BIN / AIVE_WHISPER_MODEL / AIVE_YUNET_MODEL / AIVE_FONT) at
 * these staged copies — see apps/desktop/electron/bundled-assets.cjs.
 *
 * Run from the repo root:  npx tsx apps/desktop/scripts/prepare-bundle.ts
 * Re-running is cheap: existing, correctly-sized files are left in place.
 *
 * We deliberately REUSE the engine's own download/setup code (ensureWhisper,
 * ensureYunetModel) so the bundled binaries are byte-identical to what the
 * editor would otherwise fetch at runtime — and so the slow downloads happen at
 * most once on this machine (they are cached under ~/.aive).
 */
import { mkdir, copyFile, readdir, stat, access, writeFile, realpath, readFile, rm } from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { execFile } from "node:child_process";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { join, dirname, basename, resolve, delimiter } from "node:path";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);

const here = dirname(fileURLToPath(import.meta.url));
/** apps/desktop/build/resources/aive */
const STAGE = join(here, "..", "build", "resources", "aive");

const isWin = process.platform === "win32";
const EXE = isWin ? ".exe" : "";

/** Static Windows ffmpeg/ffprobe binaries are 70–230 MB; shimgen/Scoop stubs are <1 MB. */
const MIN_WIN_FFMPEG_BYTES = 5 * 1024 * 1024;

/** Noto Sans (SIL Open Font License 1.1) — redistributable, covers Latin/Greek/Cyrillic. */
const FONT_URL =
  "https://github.com/googlefonts/noto-fonts/raw/main/hinted/ttf/NotoSans/NotoSans-Regular.ttf";
const FONT_LICENSE_URL = "https://raw.githubusercontent.com/googlefonts/noto-fonts/main/LICENSE";

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve symlinks and Windows package-manager shims (Scoop `.shim`, Chocolatey
 * shimgen) to the real standalone binary so we copy the binary itself rather
 * than a launcher stub that breaks once moved out of its package directory.
 */
export async function resolveRealBinary(candidate: string): Promise<string> {
  let current = await realpath(candidate);
  if (!isWin) return current;

  if ((await stat(current)).size >= MIN_WIN_FFMPEG_BYTES) return current;

  // 1. Scoop shim: `<dir>/<name>.shim` contains `path = "<real-exe>"`.
  const scoopShim = current.replace(/\.exe$/i, "") + ".shim";
  if (await exists(scoopShim)) {
    const text = await readFile(scoopShim, "utf8");
    const m = text.match(/^\s*path\s*=\s*"?([^"\r\n]+?)"?\s*$/mi);
    if (m) {
      const target = resolve(dirname(current), m[1]);
      if (await exists(target)) return await realpath(target);
    }
  }

  // 2. Chocolatey shimgen: `--shimgen-noop` prints `Target: <real-exe>`.
  try {
    const { stdout } = await execFileAsync(current, ["--shimgen-noop"], {
      timeout: 5000,
      windowsHide: true,
    });
    const m = stdout.match(/^\s*Target:\s*"?([^"\r\n]+?)"?\s*$/mi);
    if (m) {
      const target = resolve(dirname(current), m[1]);
      if (await exists(target)) return await realpath(target);
    }
  } catch {
    // Not a Chocolatey shim or noop exited non-zero; continue to layout fallback.
  }

  // 3. Chocolatey standard install layout relative to `chocolatey/bin`.
  const chocoTarget = resolve(
    dirname(current),
    "..",
    "lib",
    "ffmpeg",
    "tools",
    "ffmpeg",
    "bin",
    basename(current),
  );
  if (await exists(chocoTarget)) return await realpath(chocoTarget);

  return current;
}

/** Resolve an executable on PATH (or via an env override), returning its real binary path. */
export async function findOnPath(name: string, envOverride?: string): Promise<string> {
  if (envOverride && process.env[envOverride]) {
    const v = process.env[envOverride]!;
    if (await exists(v)) return await resolveRealBinary(v);
  }
  const exe = name + EXE;
  const skippedShims: string[] = [];
  for (const dir of (process.env.PATH || "").split(delimiter)) {
    if (!dir) continue;
    const cand = join(dir, exe);
    if (!(await exists(cand))) continue;
    const resolved = await resolveRealBinary(cand);
    if (isWin && (await stat(resolved)).size < MIN_WIN_FFMPEG_BYTES) {
      skippedShims.push(resolved);
      continue;
    }
    return resolved;
  }
  const hint =
    skippedShims.length > 0
      ? ` Skipped unresolved shim/stub candidate(s): ${skippedShims.join(", ")}.`
      : "";
  throw new Error(
    `Could not find a standalone ${exe} on PATH.${hint} Install a static build (or set ${envOverride ?? "the path"}) before staging.`,
  );
}

/**
 * Verify that the staged copy itself runs cleanly from the staging directory
 * (catching shims or missing DLLs that would pass in-place checks on the runner).
 * Removes the staged file before throwing so reruns never reuse a broken copy.
 */
export async function verifyStagedBinary(stagedPath: string, name: string): Promise<void> {
  const size = (await stat(stagedPath)).size;
  if (isWin && size < MIN_WIN_FFMPEG_BYTES) {
    await rm(stagedPath, { force: true });
    throw new Error(
      `Staged ${basename(stagedPath)} is only ${fmt(size)} — looks like a shim or launcher stub rather than a standalone binary.`,
    );
  }
  try {
    const { stdout } = await execFileAsync(stagedPath, ["-version"], {
      cwd: dirname(stagedPath),
      timeout: 10000,
      windowsHide: true,
    });
    const re = new RegExp(`^${name}\\s+version\\b`, "i");
    if (!re.test(stdout.trimStart())) {
      throw new Error(`Unexpected -version output: ${stdout.slice(0, 120)}`);
    }
  } catch (err) {
    await rm(stagedPath, { force: true });
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Staged ${basename(stagedPath)} failed verification (${msg}).`);
  }
}

/** Copy src → dest unless dest already exists with the same byte size. */
async function copyIfNeeded(src: string, dest: string): Promise<number> {
  await mkdir(dirname(dest), { recursive: true });
  const s = await stat(src);
  if (await exists(dest)) {
    const d = await stat(dest);
    if (d.size === s.size) return 0;
  }
  await copyFile(src, dest);
  return s.size;
}

async function download(url: string, dest: string, label: string): Promise<void> {
  if (await exists(dest)) {
    console.log(`  • ${label} already staged`);
    return;
  }
  console.log(`  • downloading ${label} …`);
  await mkdir(dirname(dest), { recursive: true });
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok || !res.body) throw new Error(`Failed to download ${label}: ${res.status} ${res.statusText}`);
  const tmp = `${dest}.part`;
  await pipeline(Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]), createWriteStream(tmp));
  const { rename } = await import("node:fs/promises");
  await rename(tmp, dest);
}

function fmt(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

async function dirSize(dir: string): Promise<number> {
  let total = 0;
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    total += e.isDirectory() ? await dirSize(full) : (await stat(full)).size;
  }
  return total;
}

async function main(): Promise<void> {
  // Import the engine's COMPILED setup code (run with `node`, which strips the TS
  // types in this file natively). Using dist avoids tsx's ESM resolver, which
  // trips over execa's deep deps on Node 24.
  const { ensureWhisper, DEFAULT_MODEL } = await import("../../../packages/core/dist/whisper/setup.js");
  const { ensureYunetModel } = await import("../../../packages/core/dist/reframe/detector.js");

  console.log(`Staging bundled assets into ${STAGE}\n`);
  await mkdir(STAGE, { recursive: true });

  // 1. FFmpeg + ffprobe (subprocess; gyan.dev/BtbN static builds are self-contained).
  console.log("FFmpeg:");
  const ffmpeg = await findOnPath("ffmpeg", "AIVE_FFMPEG");
  const ffprobe = await findOnPath("ffprobe", "AIVE_FFPROBE");
  const stagedFfmpeg = join(STAGE, "ffmpeg", "ffmpeg" + EXE);
  const stagedFfprobe = join(STAGE, "ffmpeg", "ffprobe" + EXE);
  await copyIfNeeded(ffmpeg, stagedFfmpeg);
  await copyIfNeeded(ffprobe, stagedFfprobe);
  await verifyStagedBinary(stagedFfmpeg, "ffmpeg");
  await verifyStagedBinary(stagedFfprobe, "ffprobe");
  const ffmpegSize = fmt((await stat(stagedFfmpeg)).size);
  const ffprobeSize = fmt((await stat(stagedFfprobe)).size);
  console.log(`  • staged ffmpeg (${ffmpegSize}) + ffprobe (${ffprobeSize}) from ${dirname(ffmpeg)}`);

  // 2. whisper-cli + sibling DLLs + base.en model (reuses ~/.aive cache).
  console.log("whisper.cpp:");
  const { bin, model } = await ensureWhisper(DEFAULT_MODEL);
  const binDir = dirname(bin);
  for (const e of await readdir(binDir, { withFileTypes: true })) {
    if (e.isFile()) await copyIfNeeded(join(binDir, e.name), join(STAGE, "whisper", "bin", e.name));
  }
  await copyIfNeeded(model, join(STAGE, "whisper", "models", basename(model)));
  console.log(`  • staged ${basename(bin)} (+ DLLs) and ${basename(model)}`);

  // 3. YuNet face-detection model (Apache-2.0).
  console.log("YuNet:");
  const yunet = await ensureYunetModel();
  await copyIfNeeded(yunet, join(STAGE, "models", basename(yunet)));
  console.log(`  • staged ${basename(yunet)}`);

  // 4. OSS font for drawtext/captions (Noto Sans, OFL-1.1).
  console.log("Font:");
  await download(FONT_URL, join(STAGE, "fonts", "NotoSans-Regular.ttf"), "Noto Sans Regular");
  await download(FONT_LICENSE_URL, join(STAGE, "fonts", "LICENSE-NotoSans.txt"), "Noto Sans license");
  console.log(`  • staged NotoSans-Regular.ttf`);

  // A marker so the resolver/docs can confirm what bundling profile shipped.
  await writeFile(
    join(STAGE, "bundle-manifest.json"),
    JSON.stringify(
      {
        profile: "hybrid",
        platform: `${process.platform}-${process.arch}`,
        stagedAt: new Date().toISOString(),
        bundled: ["ffmpeg", "ffprobe", "whisper-cli", DEFAULT_MODEL, "yunet", "noto-sans"],
        firstRunDownload: ["remotion-chrome-headless-shell"],
      },
      null,
      2,
    ),
    "utf8",
  );

  console.log(`\nDone. Bundle size: ${fmt(await dirSize(STAGE))}`);
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase();

if (isEntrypoint) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
