/**
 * Draw Things HTTP API client. The app exposes an Automatic1111-compatible
 * API on http://localhost:7860 by default (Settings → Server Mode → Start).
 */
import { Agent, fetch as undiciFetch } from 'undici';
import { spawn } from 'node:child_process';
import { writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

// Upscale factor after SDXL generation. For 9:16 Shorts the default 2×
// of a 832×1216 bucket → 1664×2432 gives plenty of pixels for 1080×1920
// + parallax headroom. For 16:9 long-form 4K (3840×2160) we need a
// stronger upscale to land enough source pixels — 4× of a 1216×832
// bucket → 4864×3328 covers 4K plus parallax pan headroom.
const UPSCALE = (aspect) => {
  if (aspect === 'landscape') {
    return parseFloat(process.env.DRAW_THINGS_UPSCALE_LONG || '4');
  }
  return parseFloat(process.env.DRAW_THINGS_UPSCALE || '2');
};

// Wan 2.2 / LTX models default to ~16 fps. Override via env if you load a
// different video model that uses a different framerate.
const VIDEO_FPS = () => parseInt(process.env.DRAW_THINGS_VIDEO_FPS || '16', 10);
// Optional override for num_frames. When unset we trust whatever the user
// configured in Draw Things' UI (settings.num_frames).
const VIDEO_NUM_FRAMES = () =>
  process.env.DRAW_THINGS_VIDEO_FRAMES
    ? parseInt(process.env.DRAW_THINGS_VIDEO_FRAMES, 10)
    : null;

const BASE = () => process.env.DRAW_THINGS_URL || 'http://localhost:7860';
// Per-aspect SDXL bucket dims. SDXL was trained on fixed aspect-ratio
// buckets — going outside them causes subject duplication (2 heads,
// 4 hands).
//   Portrait 9:16 → 832×1216 (ratio 0.685; close enough to 0.5625)
//   Landscape 16:9 → 1344×768 (ratio 1.75; close enough to 1.778)
// Previously used 1216×832 (1.46, more 3:2) which forced the ffmpeg
// crop step to cut ~14% off the top + bottom of every long-form scene.
// 1344×768 is the true 16:9 bucket and composition survives intact.
const W = (aspect) => {
  if (aspect === 'landscape') {
    return parseInt(process.env.DRAW_THINGS_WIDTH_LONG || '1344', 10);
  }
  return parseInt(process.env.DRAW_THINGS_WIDTH || '1024', 10);
};
const H = (aspect) => {
  if (aspect === 'landscape') {
    return parseInt(process.env.DRAW_THINGS_HEIGHT_LONG || '768', 10);
  }
  return parseInt(process.env.DRAW_THINGS_HEIGHT || '1792', 10);
};
const TIMEOUT_MS = () =>
  Math.max(60_000, parseInt(process.env.DRAW_THINGS_TIMEOUT_SEC || '1800', 10) * 1000);

// Node's built-in fetch (undici) has its own 5-minute headers/body timeouts
// that fire independently of any AbortController we set. Wan/LTX video
// generation on M1 Max regularly takes 20-40 min, so timeouts are cranked
// to 2 hours.
const longAgent = new Agent({
  headersTimeout: 2 * 60 * 60 * 1000, // 2h
  bodyTimeout: 2 * 60 * 60 * 1000,
  connectTimeout: 10 * 1000,
});

const NEGATIVE = [
  // hands — the most common SD failure mode
  'extra hands', 'three hands', 'multiple hands', 'too many hands',
  'extra arms', 'three arms', 'two right hands', 'two left hands',
  'extra fingers', 'too many fingers', 'six fingers', 'seven fingers',
  'missing fingers', 'fused fingers', 'mutated hands', 'deformed hands',
  'malformed hands', 'bad hands',
  // other anatomy
  'extra heads', 'two heads', 'three heads', 'multiple heads',
  'extra limbs', 'extra legs', 'extra paws', 'missing limbs',
  'mutated', 'deformed', 'disfigured face', 'malformed',
  'bad anatomy', 'wrong proportions',
  // composition
  'cropped', 'cut off',
  // generic image quality
  'blurry', 'lowres', 'low quality', 'jpeg artifacts', 'noise',
  // overlays we don't want
  'watermark', 'signature', 'text', 'logo', 'caption', 'frame', 'border',
].join(', ');

/**
 * Read Draw Things' currently-loaded model + settings via the `/` endpoint
 * so we can match its native step count and sampler — overriding either
 * causes major slowdown (FLUX schnell at 20 steps is 5× slower than at 4)
 * or outright errors. Cached for the lifetime of a workflow.
 */
/**
 * Public wrapper for callers (e.g. story.js) that need to know which model
 * is currently loaded — used to tailor Gemini prompt style per model family.
 */
export async function getCurrentModel() {
  const settings = await readCurrentSettings();
  return settings.model || null;
}

async function readCurrentSettings() {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 3000);
    const res = await fetch(`${BASE()}/`, { signal: ctrl.signal });
    clearTimeout(t);
    if (!res.ok) return {};
    return await res.json();
  } catch {
    return {};
  }
}

async function postJson(endpoint, body, timeoutMs = TIMEOUT_MS()) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    // Use undici's own fetch so the Agent + fetch come from the same package
    // version. Node's global fetch is bundled undici v6.x; mixing with our
    // installed v8.x Agent throws "invalid onRequestStart method".
    const res = await undiciFetch(`${BASE()}${endpoint}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: ctrl.signal,
      dispatcher: longAgent,
    });
    if (!res.ok) throw new Error(`${endpoint} ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return res.json();
  } finally {
    clearTimeout(t);
  }
}

/**
 * Pick a sensible step count for the loaded model. Draw Things keeps whatever
 * step count was last used in its UI, which means switching from schnell
 * (4 steps) to dev (needs 25+) and forgetting to bump steps produces visibly
 * undercooked images. We detect the model family and use the right default
 * unless DRAW_THINGS_STEPS is explicitly set.
 */
function defaultStepsFor(modelName) {
  const m = String(modelName || '').toLowerCase();
  // Distilled variants are designed for very low step counts. Pushing them
  // to "normal" step counts makes output WORSE (over-denoising artifacts:
  // extra limbs, warped proportions). Detect these before the family check.
  if (m.includes('turbo')) return 6;
  if (m.includes('lightning')) return 8;
  if (m.includes('lcm')) return 6;
  if (m.includes('hyper')) return 8;
  if (m.includes('schnell')) return 4;
  if (m.includes('flux') && m.includes('dev')) return 28;
  if (m.includes('flux')) return 25;
  if (m.includes('sdxl') || m.includes('xl')) return 25;
  return 25;
}

/**
 * Generate one image. If `anchorImageB64` is provided, runs img2img with the
 * anchor as a visual reference (helps keep style/character consistency).
 * Otherwise runs txt2img.
 *
 * If REFINEMENT_ENABLED=true (default), runs a second img2img pass at low
 * denoise to clean up anatomy and details. ControlNet conditioning is added
 * to the second pass when CONTROLNET_MODEL is set in .env and the user has
 * the corresponding ControlNet loaded in Draw Things.
 */
export async function generateImage({ prompt, anchorImageB64, seed, quick = false, aspect = 'portrait' }) {
  // `aspect` switches between SDXL's 9:16 portrait bucket (Shorts) and the
  // 16:9 landscape bucket (long-form). Threaded through every downstream
  // pass so refinement + hand inpaint use the same dims as the draft.
  const draftBuf = await generateOnce({ prompt, anchorImageB64, seed, quick, aspect });

  if (quick) return draftBuf;

  const refine = (process.env.REFINEMENT_ENABLED || 'true').toLowerCase() !== 'false';
  let result = draftBuf;

  if (refine) {
    try {
      result = await refinePass({ prompt, seed, draftBuf, aspect });
    } catch (err) {
      console.warn(`[drawthings] refinement pass failed, using draft: ${err.message}`);
    }
  }

  const fixHands = (process.env.HAND_INPAINT_ENABLED || 'true').toLowerCase() !== 'false';
  if (fixHands) {
    try {
      result = await inpaintHands({ prompt, imageBuf: result, aspect });
    } catch (err) {
      console.warn(`[drawthings] hand inpaint failed, using pre-inpaint: ${err.message}`);
    }
  }

  const upscale = UPSCALE(aspect);
  if (upscale > 1.01) {
    try {
      result = await upscaleImage(result, upscale);
    } catch (err) {
      console.warn(`[drawthings] upscale failed, using base: ${err.message}`);
    }
  }

  return result;
}

/**
 * Cover-fit + center-crop an image to an exact size via ffmpeg. Used to
 * downscale our portrait scene stills (e.g. 1664x2432) to whatever
 * resolution a video model is loaded at (e.g. 768x768) before sending —
 * sending oversized init_images crashes Draw Things' canvas.
 */
async function resizeImageToFit(imageBuf, targetW, targetH) {
  const tmpId = randomUUID();
  const inPath = path.join(tmpdir(), `fgs-fit-in-${tmpId}.png`);
  const outPath = path.join(tmpdir(), `fgs-fit-out-${tmpId}.png`);
  await writeFile(inPath, imageBuf);
  try {
    await new Promise((resolve, reject) => {
      const p = spawn('ffmpeg', [
        '-y',
        '-i', inPath,
        '-vf',
        `scale=${targetW}:${targetH}:force_original_aspect_ratio=increase:flags=lanczos,crop=${targetW}:${targetH}`,
        outPath,
      ]);
      let stderr = '';
      p.stderr.on('data', (d) => (stderr += d.toString()));
      p.on('error', reject);
      p.on('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`ffmpeg resize ${code}: ${stderr.slice(-300)}`));
      });
    });
    return await readFile(outPath);
  } finally {
    await rm(inPath, { force: true }).catch(() => {});
    await rm(outPath, { force: true }).catch(() => {});
  }
}

/**
 * Upscale via ffmpeg Lanczos. Cheap (~1s), no extra deps, and we're not
 * looking for fine-detail recovery — we're feeding parallax/ken-burns which
 * already softens via motion. SDXL output at 832x1216 → 1664x2432 gives the
 * downstream crop plenty of headroom for a sharp 1080x1920.
 */
async function upscaleImage(imageBuf, factor) {
  const tmpId = randomUUID();
  const inPath = path.join(tmpdir(), `fgs-up-in-${tmpId}.png`);
  const outPath = path.join(tmpdir(), `fgs-up-out-${tmpId}.png`);
  await writeFile(inPath, imageBuf);
  try {
    await new Promise((resolve, reject) => {
      const p = spawn('ffmpeg', [
        '-y',
        '-i', inPath,
        '-vf', `scale=iw*${factor}:ih*${factor}:flags=lanczos`,
        outPath,
      ]);
      let stderr = '';
      p.stderr.on('data', (d) => (stderr += d.toString()));
      p.on('error', reject);
      p.on('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`ffmpeg upscale ${code}: ${stderr.slice(-300)}`));
      });
    });
    return await readFile(outPath);
  } finally {
    await rm(inPath, { force: true }).catch(() => {});
    await rm(outPath, { force: true }).catch(() => {});
  }
}

/**
 * ADetailer-style hand fix. Runs a YOLO hand detector on the image, masks
 * every hand-like region (including malformed ones), then img2img-inpaints
 * just those regions with a focused hand-anatomy prompt. Composition outside
 * the mask is untouched.
 */
async function inpaintHands({ prompt, imageBuf, aspect = 'portrait' }) {
  const tmpId = randomUUID();
  const imgPath = path.join(tmpdir(), `fgs-hands-img-${tmpId}.png`);
  const maskPath = path.join(tmpdir(), `fgs-hands-mask-${tmpId}.png`);
  await writeFile(imgPath, imageBuf);

  // Detect — returns count via stdout.
  const count = await new Promise((resolve, reject) => {
    const p = spawn('python3', [
      path.resolve('bin/detect_hands.py'),
      '--image',
      imgPath,
      '--mask',
      maskPath,
    ]);
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', (d) => (stdout += d.toString()));
    p.stderr.on('data', (d) => (stderr += d.toString()));
    p.on('error', reject);
    p.on('close', (code) => {
      if (code === 0) resolve(parseInt(stdout.trim(), 10) || 0);
      else reject(new Error(`detect_hands ${code}: ${stderr.slice(-300)}`));
    });
  });

  if (count === 0) {
    console.log('[hands] no hands detected — skipping inpaint');
    await rm(imgPath, { force: true }).catch(() => {});
    await rm(maskPath, { force: true }).catch(() => {});
    return imageBuf;
  }

  console.log(`[hands] inpainting ${count} hand region(s)`);
  const maskBuf = await readFile(maskPath);
  await rm(imgPath, { force: true }).catch(() => {});
  await rm(maskPath, { force: true }).catch(() => {});

  const settings = await readCurrentSettings();
  // Region-neutral prompt — inpaint operates per masked region, so saying
  // "two hands" would tell the model to paint two hands into a region that
  // contains one. Keep it singular & generic: "a well-formed hand". Extra
  // hand counts are handled by the negative prompt.
  const handPrompt = [
    prompt,
    'a single well-formed hand, five fingers, natural hand anatomy, photorealistic finger count',
  ].join(', ');
  const handNegative = [
    NEGATIVE,
    'extra hand, second hand, two hands in same place, duplicated hand, mirrored hand',
  ].join(', ');

  const body = {
    prompt: handPrompt,
    negative_prompt: handNegative,
    width: W(aspect),
    height: H(aspect),
    steps: Math.max(15, Math.round(defaultStepsFor(settings.model) * 0.7)),
    cfg_scale: settings.guidance_scale ?? 4,
    batch_size: 1,
    n_iter: 1,
    init_images: [imageBuf.toString('base64')],
    mask: maskBuf.toString('base64'),
    mask_blur: 16,
    inpainting_fill: 1, // 1 = original
    inpaint_full_res: true,
    inpaint_full_res_padding: 96,
    denoising_strength: parseFloat(process.env.HAND_INPAINT_DENOISE || '0.45'),
    seed: -1,
  };

  const json = await postJson('/sdapi/v1/img2img', body);
  const b64 = json.images?.[0];
  if (!b64) {
    console.warn('[hands] inpaint returned no image — using pre-inpaint');
    return imageBuf;
  }
  return Buffer.from(b64, 'base64');
}

async function generateOnce({ prompt, anchorImageB64, seed, quick = false, aspect = 'portrait' }) {
  const settings = await readCurrentSettings();
  const target = defaultStepsFor(settings.model);
  let steps;
  if (process.env.DRAW_THINGS_STEPS) {
    steps = parseInt(process.env.DRAW_THINGS_STEPS, 10);
  } else if (settings.steps && settings.steps >= target * 0.6) {
    // Draw Things' setting is in the right ballpark for this model — use it.
    steps = settings.steps;
  } else {
    // App's setting is way too low for the loaded model (usually means the
    // model was switched without bumping steps). Override.
    console.log(
      `[drawthings] model=${settings.model} has steps=${settings.steps}, overriding to ${target}`
    );
    steps = target;
  }
  // Quick mode: aggressively cut steps for a fast preview (~25% of full).
  // The picked variant gets regenerated at full quality later — same seed
  // + prompt, so the final image will be a refined version of the preview.
  if (quick) steps = Math.max(5, Math.round(steps * 0.25));

  const common = {
    prompt,
    negative_prompt: NEGATIVE,
    seed: typeof seed === 'number' ? seed : -1,
    width: W(aspect),
    height: H(aspect),
    steps,
    cfg_scale: settings.guidance_scale ?? 4,
    batch_size: 1,
    n_iter: 1,
  };
  const endpoint = anchorImageB64 ? '/sdapi/v1/img2img' : '/sdapi/v1/txt2img';
  const body = anchorImageB64
    ? { ...common, init_images: [anchorImageB64], denoising_strength: 0.55 }
    : common;
  const json = await postJson(endpoint, body);
  const b64 = json.images?.[0];
  if (!b64) throw new Error('Draw Things returned no image');
  return Buffer.from(b64, 'base64');
}

/**
 * Two-pass refinement: send the draft image back to Draw Things as init_image
 * for img2img with a low denoising_strength. This preserves composition while
 * giving the model another chance to clean up anatomy, hands, faces, etc. —
 * essentially the same effect as ControlNet Tile refinement.
 *
 * If CONTROLNET_MODEL is set in .env, attaches a ControlNet conditioning
 * object pointing the same draft image (typically tile / soft-edge / reference
 * type) for stronger structural preservation during the refinement.
 */
async function refinePass({ prompt, seed, draftBuf, aspect = 'portrait' }) {
  const settings = await readCurrentSettings();
  const target = defaultStepsFor(settings.model);
  const refineSteps = Math.max(8, Math.round(target * 0.5));
  const denoise = parseFloat(process.env.REFINEMENT_DENOISE || '0.4');
  const draftB64 = draftBuf.toString('base64');

  const body = {
    prompt,
    negative_prompt: NEGATIVE,
    seed: typeof seed === 'number' ? seed : -1,
    width: W(aspect),
    height: H(aspect),
    steps: refineSteps,
    cfg_scale: settings.guidance_scale ?? 4,
    batch_size: 1,
    n_iter: 1,
    init_images: [draftB64],
    denoising_strength: denoise,
  };

  // ControlNet conditioning for the refinement pass. We prefer whatever the
  // user already configured in Draw Things' UI (settings.controls). We swap
  // in the draft image as the inputOverride so the control conditions on our
  // generated image. Falls back to .env if the UI has none.
  if (Array.isArray(settings.controls) && settings.controls.length > 0) {
    body.controls = settings.controls.map((c) => ({
      ...c,
      inputOverride: draftB64,
    }));
  } else if (process.env.CONTROLNET_MODEL) {
    body.controls = [
      {
        file: process.env.CONTROLNET_MODEL,
        inputOverride: draftB64,
        weight: parseFloat(process.env.CONTROLNET_WEIGHT || '0.7'),
        controlImportance: 'control',
        guidanceStart: 0,
        guidanceEnd: 1,
        downSamplingRate: 1,
        targetBlocks: [],
        globalAveragePooling: false,
        noPrompt: false,
      },
    ];
  }

  const json = await postJson('/sdapi/v1/img2img', body);
  const b64 = json.images?.[0];
  if (!b64) throw new Error('refinement returned no image');
  return Buffer.from(b64, 'base64');
}

/**
 * Image-to-video via a Wan/LTX/SVD model loaded in Draw Things. Draw Things
 * reuses the same /sdapi/v1/img2img endpoint — when a video model is loaded,
 * the response's `images` array contains every output frame as a base64 PNG
 * instead of one final image. We return those buffers and let the caller
 * assemble them into an mp4 with ffmpeg.
 *
 * Returns { frames: Buffer[], fps, width, height, frameCount }.
 */
export async function generateVideo({ prompt, imageBuf, seed }) {
  const settings = await readCurrentSettings();
  const m = String(settings.model || '').toLowerCase();
  const isVideoModel =
    m.includes('wan') || m.includes('ltx') || m.includes('svd') || m.includes('cogvideo');
  if (!isVideoModel) {
    throw new Error(
      `current Draw Things model "${settings.model}" is not a video model — load Wan / LTX / SVD first`
    );
  }

  // Wan 2.2 ships in three variants: a single-pass `Wan 2.2 I2V` model,
  // and split "High Noise Expert" + "Low Noise Expert" that are designed
  // to run as a two-stage pipeline. Using just the High Noise Expert
  // alone yields gray / unrefined frames because the latents are never
  // denoised by the Low Noise stage. Detect this footgun and tell the
  // user to switch models BEFORE we spend 5 minutes generating noise.
  if (m.includes('high noise') || m.includes('high_noise') || m.includes('highnoise')) {
    throw new Error(
      `Loaded model "${settings.model}" is the Wan 2.2 *High Noise Expert*, which only produces unrefined intermediate latents. ` +
      `Switch to the single-pass "Wan 2.2 I2V" model (or pair High Noise + Low Noise via Draw Things' two-stage workflow). ` +
      `Using the expert alone always produces gray output.`
    );
  }

  const numFrames = VIDEO_NUM_FRAMES() ?? settings.num_frames ?? 81;
  const width = settings.width || 768;
  const height = settings.height || 768;

  // CRITICAL: resize the input image to Wan's loaded resolution before
  // sending. Feeding a 4MP scene image to a 768x768 model makes Draw Things'
  // infinite canvas OOM-crash in layoutSubviews when it tries to display
  // the input + frame previews. We cover-fit + center-crop to the exact
  // dimensions so aspect matches the model's training distribution.
  const resizedBuf = await resizeImageToFit(imageBuf, width, height);

  // Flow-matching `shift` parameter. Wan 2.2's recommended value is 5.0
  // (printed in Draw Things' model picker). Without it Draw Things uses
  // its default of ~1.0, which produces washed/desaturated frames on
  // Wan. Newer Wan 2.1 also benefits from shift=5. Override per model
  // family via env.
  const shift = (() => {
    const explicit = parseFloat(process.env.DRAW_THINGS_VIDEO_SHIFT || '');
    if (Number.isFinite(explicit) && explicit > 0) return explicit;
    if (m.includes('wan 2.2') || m.includes('wan2.2') || m.includes('wan_2.2')) return 5.0;
    if (m.includes('wan 2.1') || m.includes('wan2.1') || m.includes('wan_2.1')) return 5.0;
    if (m.includes('ltx')) return 3.0;
    return 5.0; // safe fallback for any flow-matching video model
  })();

  // Steps: Wan 2.2 needs ~20-50 for clean output (we were defaulting to
  // 16, way too low). Respect whatever the user has in Draw Things UI;
  // fall back to 30 only when unset/zero.
  const steps = Math.max(8, settings.steps || 30);
  const cfg = settings.guidance_scale ?? 5;

  const body = {
    prompt,
    negative_prompt: NEGATIVE,
    seed: typeof seed === 'number' ? seed : -1,
    width,
    height,
    steps,
    cfg_scale: cfg,
    batch_size: 1,
    n_iter: 1,
    init_images: [resizedBuf.toString('base64')],
    // NB: do NOT pass denoising_strength=0 here — Wan/LTX interpret that
    // as "don't change anything" and return just the start frame. Let
    // Draw Things use its default for the loaded video model.
    num_frames: numFrames,
    // Flow-matching shift, top-level. Draw Things 2.x rejects
    // `override_settings` outright (422 "Unrecognized keys"), so we
    // pass shift only at the root and rely on Draw Things forwarding
    // it to the loaded video model's scheduler.
    shift,
  };
  // Only pass sampler_index when the user has explicitly set one in
  // Draw Things' UI. Passing a hardcoded default ("Euler") trips
  // Draw Things' 422 validator because valid options are version-
  // specific (e.g. "Euler a" with the suffix). Letting Draw Things
  // pick its own default uses whatever the loaded video model expects.
  if (settings.sampler_index) {
    body.sampler_index = settings.sampler_index;
  }

  console.log(
    `[drawthings] generating video: model=${settings.model} ${width}x${height} ` +
      `frames=${numFrames} steps=${steps} shift=${shift} cfg=${cfg}`
  );
  const json = await postJson('/sdapi/v1/img2img', body, TIMEOUT_MS());
  const arr = Array.isArray(json.images) ? json.images : [];
  if (arr.length === 0) throw new Error('Draw Things returned no frames');
  const frames = arr.map((b64) => Buffer.from(b64, 'base64'));
  return {
    frames,
    fps: VIDEO_FPS(),
    width,
    height,
    frameCount: frames.length,
  };
}

/**
 * Quick ping so we can surface a clear error if Draw Things isn't running
 * before we spend 30s of Gemini calls.
 */
export async function pingDrawThings() {
  // Draw Things doesn't expose /sdapi/v1/sd-models (only Automatic1111 does),
  // but the root returns the current settings JSON when the server is up.
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 2000);
  try {
    const res = await fetch(`${BASE()}/`, { signal: ctrl.signal });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(t);
  }
}
