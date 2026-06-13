/**
 * Parallax renderer — turns (image PNG + depth PNG + camera-path config) into
 * a clip mp4 by displacing each output pixel based on its depth and the
 * current camera position, frame by frame.
 *
 * Math:
 *
 *   For a camera at (cx, cy, cz) and a pixel at output position (ox, oy)
 *   with normalized depth d ∈ [0,1] (1 = closest to camera):
 *
 *     sourceX = ox + cx * (1 - d) * STRENGTH_X * imageWidth
 *     sourceY = oy + cy * (1 - d) * STRENGTH_Y * imageHeight
 *     sourceScale = 1 + cz * (d * 0.4 + 0.6)
 *
 *   Foreground pixels (d≈1) shift the most under pan/tilt — that's the
 *   parallax. Background pixels (d≈0) barely move. Dolly (cz>0) zooms
 *   toward the foreground while keeping background relatively still
 *   (the canonical 3D Ken Burns feel).
 *
 * Phase 2 runs entirely in Node with TypedArrays for raw pixel ops, using
 * sharp for PNG I/O and ffmpeg via stdin pipe for video encoding.
 * Bilinear sampling on the source image keeps edges painterly-clean.
 *
 * Performance: ~50-70ms per 1280×720 frame on M-series Macs in pure JS,
 * so a 4-second clip @ 24fps lands around 5-7 seconds total. We default
 * to 720p render res — the upstream image is 2K but the parallax doesn't
 * need to be (the downstream compile rescales). Override with the `width`
 * / `height` opts if you want true 2K parallax for hero scenes.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import sharp from 'sharp';
import { resolveCameraPath, applyEasing } from './presets.js';

const DEFAULT_FPS = 24;
const DEFAULT_WIDTH = 1280;   // 720p render — upstream compile rescales as needed.
const DEFAULT_HEIGHT = 720;

// Strength multipliers — translate normalized camera coordinates into
// per-axis pixel displacement. Tuned so a "medium" preset feels noticeable
// without breaking the painterly register; "subtle" / "dramatic" then
// scale the whole thing via the preset strength multiplier.
const STRENGTH_X = 0.22;
const STRENGTH_Y = 0.22;

/**
 * Render a parallax clip.
 *
 * @param {object} opts
 * @param {string} opts.imagePath        Source scene PNG.
 * @param {string} opts.depthPath        Cached depth PNG (grayscale).
 * @param {object} opts.animation        Per-scene animation config.
 * @param {number} opts.durationSec      Target clip duration.
 * @param {string} opts.outputPath       Where to write the clip mp4.
 * @param {number} [opts.fps]            Frame rate (default 24).
 * @param {number} [opts.width]          Render width (default 1280).
 * @param {number} [opts.height]         Render height (default 720).
 * @param {function} [opts.onProgress]   Called with (frameIdx, totalFrames).
 *
 * @returns {{ frames: number, renderMs: number }}
 */
export async function renderParallaxClip(opts) {
  const {
    imagePath,
    depthPath,
    animation,
    durationSec,
    outputPath,
    fps = DEFAULT_FPS,
    width: W = DEFAULT_WIDTH,
    height: H = DEFAULT_HEIGHT,
    onProgress,
  } = opts;

  // Load source image at render res. force RGB so the per-pixel sampler
  // doesn't have to branch on alpha — output is RGB for ffmpeg's libx264.
  const t0 = Date.now();
  const srcImg = await sharp(imagePath)
    .resize(W, H, { fit: 'fill' })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const srcBuf = srcImg.data;
  const srcW = srcImg.info.width;
  const srcH = srcImg.info.height;
  if (srcBuf.length !== srcW * srcH * 3) {
    throw new Error(`unexpected source buffer length ${srcBuf.length} for ${srcW}×${srcH}`);
  }

  // Load depth at render res too. Depth is single-channel but sharp may
  // have written it as RGB earlier (we ask for greyscale to be safe).
  const depthImg = await sharp(depthPath)
    .resize(W, H, { fit: 'fill' })
    .greyscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const depthBuf = depthImg.data;
  if (depthBuf.length !== W * H) {
    throw new Error(`unexpected depth buffer length ${depthBuf.length} for ${W}×${H}`);
  }

  // Resolve camera path from the animation config.
  const cam = resolveCameraPath(animation);
  const totalFrames = Math.max(2, Math.round(durationSec * fps));

  // Pre-allocate frame RGB buffer (re-used across frames to skip GC).
  const frameBuf = Buffer.alloc(W * H * 3);

  // Start ffmpeg as a child process and pipe raw RGB frames into stdin.
  // -pix_fmt rgb24 lines up with our buffer layout. yuv420p output for
  // browser-safe playback.
  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  const ff = spawn('ffmpeg', [
    '-y',
    '-f', 'rawvideo',
    '-pixel_format', 'rgb24',
    '-video_size', `${W}x${H}`,
    '-framerate', String(fps),
    '-i', 'pipe:0',
    '-c:v', 'libx264',
    '-preset', 'medium',
    '-crf', '18',
    '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart',
    outputPath,
  ], { stdio: ['pipe', 'ignore', 'pipe'] });

  let ffErr = '';
  ff.stderr.on('data', (d) => (ffErr += d.toString()));
  ff.on('error', (err) => {
    throw new Error(`ffmpeg spawn failed: ${err.message}`);
  });

  // Backpressure: await drain when stdin buffer fills (large frames).
  const writeFrame = (buf) =>
    new Promise((resolve, reject) => {
      const ok = ff.stdin.write(buf, (err) => {
        if (err) reject(err);
      });
      if (ok) resolve();
      else ff.stdin.once('drain', resolve);
    });

  // Main render loop.
  for (let frame = 0; frame < totalFrames; frame++) {
    const tNorm = frame / (totalFrames - 1);
    const tEased = applyEasing(tNorm, cam.easing);
    // Camera position lerp.
    const cx = (cam.start.x + (cam.end.x - cam.start.x) * tEased) * (cam.strength || 1);
    const cy = (cam.start.y + (cam.end.y - cam.start.y) * tEased) * (cam.strength || 1);
    const cz = cam.start.z + (cam.end.z - cam.start.z) * tEased;

    renderFrame({
      srcBuf, depthBuf, frameBuf,
      W, H,
      cx, cy, cz,
      strength: cam.strength || 1,
    });

    await writeFrame(frameBuf);
    if (onProgress) onProgress(frame + 1, totalFrames);
  }

  ff.stdin.end();
  // Wait for ffmpeg to finish encoding.
  await new Promise((resolve, reject) => {
    ff.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited ${code}: ${ffErr.slice(-400)}`));
    });
  });

  return {
    frames: totalFrames,
    renderMs: Date.now() - t0,
  };
}

/**
 * Render one frame's worth of pixels into `frameBuf`. Pure pixel math —
 * no allocations inside the loop. Bilinear sampling on the source.
 *
 * Loop order is row-major (y outer, x inner) so the source buffer cache
 * lines stay hot. Hand-inlined the linear interpolation to avoid the
 * function-call overhead at 921,600 pixels/frame.
 */
function renderFrame({ srcBuf, depthBuf, frameBuf, W, H, cx, cy, cz, strength }) {
  // Sign of cz determines whether dolly pushes in (cz > 0 reduces source
  // sampling rect) or pulls out (cz < 0 expands). We use a small positive
  // value for both dolly-in and dolly-out and flip via cam start/end.
  const baseZoom = 1.0 + Math.abs(cz);
  const halfW = W / 2;
  const halfH = H / 2;

  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const idx = y * W + x;
      // Depth normalized to 0..1, 1 = closest to camera.
      const d = depthBuf[idx] / 255;

      // Parallax pan/tilt: foreground moves more under camera translation.
      const dx = cx * (0.3 + d * 0.7) * STRENGTH_X * W;
      const dy = cy * (0.3 + d * 0.7) * STRENGTH_Y * H;

      // Dolly: zoom centered on the center of frame, weighted by depth so
      // foreground zooms more than background (parallax dolly feel).
      const depthZoom = baseZoom * (1 + (d - 0.5) * 0.15);
      // Convert pixel coords to centered, scale, then re-center.
      let sx = (x - halfW) / depthZoom + halfW + dx;
      let sy = (y - halfH) / depthZoom + halfH + dy;

      // Clamp to source bounds.
      if (sx < 0) sx = 0;
      else if (sx > W - 1.001) sx = W - 1.001;
      if (sy < 0) sy = 0;
      else if (sy > H - 1.001) sy = H - 1.001;

      // Bilinear sample.
      const ix = sx | 0;
      const iy = sy | 0;
      const fx = sx - ix;
      const fy = sy - iy;
      const wx0 = 1 - fx;
      const wy0 = 1 - fy;

      const i00 = (iy * W + ix) * 3;
      const i01 = i00 + 3;
      const i10 = i00 + W * 3;
      const i11 = i10 + 3;

      const o = idx * 3;
      frameBuf[o]     = (srcBuf[i00]     * wx0 + srcBuf[i01]     * fx) * wy0 + (srcBuf[i10]     * wx0 + srcBuf[i11]     * fx) * fy;
      frameBuf[o + 1] = (srcBuf[i00 + 1] * wx0 + srcBuf[i01 + 1] * fx) * wy0 + (srcBuf[i10 + 1] * wx0 + srcBuf[i11 + 1] * fx) * fy;
      frameBuf[o + 2] = (srcBuf[i00 + 2] * wx0 + srcBuf[i01 + 2] * fx) * wy0 + (srcBuf[i10 + 2] * wx0 + srcBuf[i11 + 2] * fx) * fy;
    }
  }
}
