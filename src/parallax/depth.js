/**
 * AI depth estimation for the parallax engine.
 *
 * Uses Depth Anything V2 Small (≈25MB ONNX model) via @huggingface/transformers.
 * Loaded once into module scope on first call; subsequent calls reuse the same
 * pipeline. First call downloads the model from Hugging Face Hub and caches it
 * under ~/.cache/huggingface/transformers/ — no Python or external service.
 *
 * The depth map is normalized to 8-bit grayscale (255 = closest to camera,
 * 0 = farthest). This matches the convention used by Niklaus's 3D Ken Burns
 * and the WebGL/ffmpeg renderers downstream — they can treat the channel as
 * z-displacement directly.
 *
 * Model size knob via DEPTH_MODEL env var:
 *   "small"  → Depth-Anything-V2-Small-hf   (default, ~1-2s per image on M-series)
 *   "base"   → Depth-Anything-V2-Base-hf    (~3-5s, better edge detail)
 *   "large"  → Depth-Anything-V2-Large-hf   (~10s, may OOM on smaller Macs)
 *
 * Painterly oil-painting Bloom stills tend to do well on Small because the
 * depth signal we care about is regional (foreground figure vs sky vs mid-
 * ground), not fine-grained — and Small is trained on enough non-photographic
 * data to handle illustrative content without total nonsense. We'll let users
 * paint over depth in Phase 4 if Small misreads a specific scene.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';

// Use the onnx-community pre-converted weights — the original Hugging Face
// repos (depth-anything/Depth-Anything-V2-*-hf) ship .safetensors only and
// don't include the ONNX graph @huggingface/transformers needs. The
// onnx-community mirrors are the canonical pre-converted artifacts.
const MODEL_BY_NAME = {
  small: 'onnx-community/depth-anything-v2-small',
  base: 'onnx-community/depth-anything-v2-base',
  large: 'onnx-community/depth-anything-v2-large',
};

let _pipelinePromise = null;

/**
 * Load (or return cached) Depth Anything pipeline. Lazy so server boot
 * doesn't pay the model download/init cost if the user never asks for depth.
 */
function getDepthPipeline() {
  if (_pipelinePromise) return _pipelinePromise;
  _pipelinePromise = (async () => {
    const variant = (process.env.DEPTH_MODEL || 'small').toLowerCase();
    const modelId = MODEL_BY_NAME[variant] || MODEL_BY_NAME.small;
    // Dynamic import — @huggingface/transformers is ESM and heavy; we don't
    // want it loaded at module-parse time on every server boot.
    const { pipeline } = await import('@huggingface/transformers');
    console.log(`[parallax/depth] loading ${modelId} …`);
    const t0 = Date.now();
    const p = await pipeline('depth-estimation', modelId, {
      // dtype defaults to fp32 on CPU; allow fp16 if Apple Neural Engine
      // is up via the WebGPU/Metal backend. Defaults are fine on Mac.
    });
    console.log(`[parallax/depth] model ready in ${Math.round((Date.now() - t0) / 1000)}s`);
    return p;
  })();
  return _pipelinePromise;
}

/**
 * Estimate depth for `imagePath`, write a normalized grayscale PNG to
 * `outPath`. Returns { width, height, min, max, modelMs } so the caller can
 * surface progress + diagnose if a scene comes out flat (min ≈ max).
 *
 * The transformers pipeline returns:
 *   { depth: RawImage, predicted_depth: Tensor }
 * predicted_depth is the raw float tensor (model's per-pixel z guess in
 * arbitrary units). depth is a uint8 PNG-ready Raw image, already
 * normalized — but we re-normalize from predicted_depth ourselves so the
 * full 0..255 range is always used, even on very flat depth fields
 * (e.g. a portrait close-up). This makes Phase 3's WebGL math more stable.
 */
export async function generateDepthMap(imagePath, outPath) {
  const exists = await fs.stat(imagePath).catch(() => null);
  if (!exists) throw new Error(`image not found: ${imagePath}`);

  const t0 = Date.now();
  const depthPipeline = await getDepthPipeline();
  // Pipeline accepts a path string OR a Buffer; path is simpler and avoids
  // double-decoding the JPEG/PNG.
  const result = await depthPipeline(imagePath);
  const modelMs = Date.now() - t0;

  // predicted_depth.data is a Float32Array of length W*H.
  const tensor = result.predicted_depth;
  if (!tensor || !tensor.data) throw new Error('depth pipeline returned no tensor');
  const [_b, H, W] = tensor.dims.length === 3 ? tensor.dims : [1, ...tensor.dims];
  const flat = tensor.data;
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < flat.length; i++) {
    const v = flat[i];
    if (v < min) min = v;
    if (v > max) max = v;
  }
  const range = max - min || 1;

  // Build a single-channel grayscale buffer at the model's native depth res
  // (often 518×518 for Depth Anything V2 Small). Keeping it at model-res
  // makes the PNG small (~30-50KB) and the downstream WebGL/ffmpeg
  // renderers will upsample with proper interpolation. Closest to camera =
  // brightest (Niklaus convention); Depth Anything's predicted_depth is
  // already "inverse depth," so larger raw value = closer to camera.
  const gray = Buffer.alloc(flat.length);
  for (let i = 0; i < flat.length; i++) {
    gray[i] = Math.round(((flat[i] - min) / range) * 255);
  }
  await fs.mkdir(path.dirname(outPath), { recursive: true });
  await sharp(gray, { raw: { width: W, height: H, channels: 1 } })
    .png({ compressionLevel: 9 })
    .toFile(outPath);

  return { width: W, height: H, min, max, modelMs };
}

/**
 * Convenience: given a workflow id + scene index, decide canonical paths
 * and run the estimator. Skips work if the cached depth PNG already exists
 * and is newer than the source image (mtime check).
 */
export async function ensureSceneDepth(workflowDir, sceneIdx, { force = false } = {}) {
  const imgPath = path.join(workflowDir, `scene-${sceneIdx}.png`);
  const depthPath = path.join(workflowDir, `scene-${sceneIdx}-depth.png`);
  const imgStat = await fs.stat(imgPath).catch(() => null);
  if (!imgStat) throw new Error(`scene image missing: ${imgPath}`);

  if (!force) {
    const depthStat = await fs.stat(depthPath).catch(() => null);
    if (depthStat && depthStat.mtimeMs >= imgStat.mtimeMs) {
      return { depthPath, cached: true };
    }
  }
  const stats = await generateDepthMap(imgPath, depthPath);
  return { depthPath, cached: false, ...stats };
}
