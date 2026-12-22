import fs from 'node:fs/promises';
import path from 'node:path';
import { generateStoryScript, variateSDXLPrompt } from './script-provider.js';
import {
  generateImage,
  generateVideo,
  pingDrawThings,
  getCurrentModel,
} from './sources/drawthings.js';
import { speakToMp3 } from './sources/tts.js';
import { renderStoryScene, framesToVideo, makeThumbnail } from './ffmpeg.js';
import { probe } from './downloader.js';
import { getWorkflow, updateWorkflow } from './store.js';
import { setProgress } from './workflow.js';
import { buildComposedPrompt } from './prompt-builder.js';

async function fileExists(p) {
  try {
    const st = await fs.stat(p);
    return st.size > 0;
  } catch {
    return false;
  }
}

const BASE_SEED = 9123487;
// Prime-spaced seeds give visibly different latents per scene.
const SEED_STEP = 7919;
const STORY_SCENE_COUNT = parseInt(process.env.STORY_SCENE_COUNT || '10', 10);
// Long-form: fewer scenes, longer per-scene narration. Each image holds
// the screen ~72s with a slow parallax pan — Bedtime-Stories / Voices-of-
// the-Past cadence. 10 × ~72s = ~12 min total.
const LONG_FORM_SCENE_COUNT = parseInt(
  process.env.LONG_FORM_SCENE_COUNT || '10',
  10
);
const LONG_FORM_SECONDS_PER_SCENE = 72;

/**
 * Per-scene TTS speed: combines the scene's mood (Claude-tagged during
 * script gen) with a position-based slowdown for the final 1-2 scenes.
 *
 *   mood multipliers
 *     sad / tender / awe        → 0.88  (slow, room to feel)
 *     tense                     → 0.95  (suspense)
 *     hopeful / neutral         → 1.00
 *     excited / triumphant      → 1.06  (energy)
 *
 *   position multipliers (multiply on top of mood)
 *     final scene               → 0.92  (emotional landing)
 *     penultimate scene         → 0.96  (gentle ramp-down)
 *
 * Net result: a sad final scene runs at 1.0 × 0.88 × 0.92 ≈ 0.81×;
 * an excited middle scene at 1.0 × 1.06 ≈ 1.06×; the model gets pacing
 * variation that actually tracks the emotional beats.
 */
// Wider spread for more pronounced emotional contrast. Kokoro stays
// natural-sounding down to ~0.55x and up to ~1.25x; beyond that it starts
// to drag or chipmunk. These values stay comfortably in range even after
// stacking with the final-scene slowdown.
// Global speed default when the workflow has no explicit voiceSettings.speed.
// 1.0 = engine's natural pace. CosyVoice 2 is already tuned to documentary
// narrator cadence out of the box, so 1.0× sounds right for history/mystery
// content. Override per-workflow via the Narration tab's speed slider, or
// globally via TTS_BASE_SPEED in .env if you want a faster (brisk) or
// slower (sleep-story) feel.
//
// Mood is no longer mapped to a speed multiplier — CosyVoice 2 already
// shapes pacing + inflection via natural-language instructions ("speak
// in a sad, mournful tone…" etc.), so layering an extra speed change on
// top fought the model's natural cadence. The scene's `mood` still gets
// passed through to the TTS provider for instruction-based shaping; we
// just no longer modify speed based on it here.
const DEFAULT_BASE_SPEED = parseFloat(process.env.TTS_BASE_SPEED || '1.0');

function sceneTtsSpeed(workflow, sceneIndex) {
  // Single base default applies to both Shorts and Long-form — set via
  // TTS_BASE_SPEED in .env (currently 1.0×, i.e. natural narrator pace).
  // User can override per-workflow via the Narration tab's speed slider
  // (workflow.voiceSettings.speed).
  const base = Number(workflow?.voiceSettings?.speed) || DEFAULT_BASE_SPEED;
  const scenes = workflow?.storyScenes || [];
  const total = scenes.length;
  if (total === 0) return base;
  // Position-only slowdown: the final two beats get a touch slower so the
  // ending has weight. Independent of mood — it's about narrative payoff.
  let posMult = 1.0;
  if (sceneIndex === total - 1) posMult = 0.88;
  else if (sceneIndex === total - 2) posMult = 0.94;
  const speed = base * posMult;
  return Math.max(0.55, Math.min(1.75, speed));
}

/**
 * Phase 1 of story prep: Gemini writes the script (style + character + scenes).
 * Saves the scenes to the workflow and stops at status 'script-ready' so the
 * user can review/edit before we burn time on image gen.
 */
export async function prepareStoryScript(id) {
  const w = await getWorkflow(id);
  if (!w?.prompt?.trim()) throw new Error('story mode needs a prompt');

  await setProgress(id, 'Writing story script with Gemini…', 25);
  // Pull current Draw Things model so Gemini can tailor prompt style.
  const modelName = await getCurrentModel().catch(() => null);

  // Long-form workflows get a different scene count + per-scene narration
  // budget. The script generator branches on videoMode to switch between
  // the punchy-Shorts and the slow-narration-documentary prompt shapes.
  const isLong = w.videoMode === 'long';
  const sceneCount = isLong ? LONG_FORM_SCENE_COUNT : STORY_SCENE_COUNT;
  const script = await generateStoryScript(w.prompt.trim(), sceneCount, {
    modelName,
    videoMode: isLong ? 'long' : 'short',
    targetSecondsPerScene: isLong ? LONG_FORM_SECONDS_PER_SCENE : null,
    contentTone: w.contentTone || (isLong ? 'sleep' : 'short'),
  });

  // Build composedPrompt for each scene from cast + settings + scene refs.
  // Falls back to legacy (style + character + imagePrompt) if Claude didn't
  // produce the new registries.
  const ctx = {
    style: script.style,
    character: script.character,
    qualityHints: 'anatomically correct, single clear subject',
    cast: script.cast || [],
    settings: script.settings || [],
  };
  const scenesWithPrompts = script.scenes.map((s) => ({
    ...s,
    composedPrompt:
      s.composedPrompt && s.composedPrompt.trim().length > 0
        ? s.composedPrompt
        : buildComposedPrompt({ storyContext: ctx, scene: s }),
  }));

  await updateWorkflow(id, (w) => {
    w.storyContext = {
      title: String(script.title || '').slice(0, 100),
      tags: Array.isArray(script.tags) ? script.tags.slice(0, 20) : [],
      style: script.style,
      character: script.character,
      // NB: "single clear subject" was here previously but conflicts with
      // multi-character scenes (collapsed Thor + Hymir into one figure).
      // Generic quality nudges only.
      qualityHints: 'anatomically correct, detailed, high quality',
      cast: script.cast || [],
      settings: script.settings || [],
    };
    w.storyScenes = scenesWithPrompts;
    w.status = 'script-ready';
    w.progress = null;
    return w;
  });
}

/**
 * Phase 2 of story prep: use the (possibly user-edited) scenes to generate
 * an image + narration + scene mp4 for each. Status ends at 'ready'.
 */
export async function generateStoryAssets(id, workflowDirPath) {
  const w = await getWorkflow(id);
  if (!w?.storyScenes?.length) throw new Error('no scenes to generate from');
  if (!w?.storyContext) throw new Error('missing storyContext');

  await setProgress(id, 'Pinging Draw Things…', 2);
  if (!(await pingDrawThings())) {
    throw new Error(
      "Draw Things isn't reachable. Open the app, enable Server Mode (default port 7860), then try again."
    );
  }

  const scenes = w.storyScenes;
  const { style, character } = w.storyContext;
  const total = scenes.length;
  const slice = 85 / total;

  // Reset only the clip records (cheap metadata). Keep files on disk so
  // resumption can detect already-completed work.
  await updateWorkflow(id, (w) => {
    w.clips = [];
    return w;
  });

  const qualityHints = (w.storyContext?.qualityHints ?? '').trim();

  for (let i = 0; i < total; i++) {
    const scene = scenes[i];
    // Prefer the (possibly user-edited) composedPrompt. If empty, build it
    // from cast + settings via the shared builder.
    const fullPrompt = scene.composedPrompt?.trim()
      ? scene.composedPrompt.trim()
      : buildComposedPrompt({ storyContext: w.storyContext, scene });
    const imageBuiltFromPrompt = fullPrompt;
    const sceneBase = 10 + i * slice;
    const imagePath = path.join(workflowDirPath, `scene-${i}.png`);
    const audioPath = path.join(workflowDirPath, `scene-${i}.mp3`);
    const videoPath = path.join(workflowDirPath, `clip-${i}.mp4`);
    const thumbPath = path.join(workflowDirPath, `thumb-${i}.jpg`);
    const animPath = path.join(workflowDirPath, `scene-${i}-anim.mp4`);

    // -- IMAGE -------------------------------------------------------------
    // Pure txt2img per scene. We tried img2img-anchoring on scene 0 for
    // character consistency, but it pulled subsequent scenes too close to
    // the first and made them all look like minor variations of the same
    // image. Shared style + character prefix in the prompt is enough for
    // a coherent visual world; if we want tighter character lock we should
    // switch to IP-Adapter rather than img2img.
    if (await fileExists(imagePath)) {
      console.log(`[story ${id}] scene ${i + 1}/${total}: image (cached)`);
      await setProgress(id, `Scene ${i + 1}/${total} · image cached, skipping…`, sceneBase);
    } else {
      console.log(`[story ${id}] scene ${i + 1}/${total}: image…`);
      await setProgress(id, `Scene ${i + 1}/${total} · generating image…`, sceneBase);
      const imageBuf = await generateImage({
        prompt: fullPrompt,
        seed: BASE_SEED + i * SEED_STEP,
        aspect: w.videoMode === 'long' ? 'landscape' : 'portrait',
      });
      await fs.writeFile(imagePath, imageBuf);
    }

    // -- TTS ---------------------------------------------------------------
    // Narration is now ALWAYS user-triggered (Narration stage → Re-narrate).
    // Per the explicit "never auto-narrate" rule, this loop no longer generates
    // audio for scenes that lack a mp3. Compile will fail later with a clear
    // message listing which scenes still need narration.
    if (await fileExists(audioPath)) {
      console.log(`[story ${id}] scene ${i + 1}: tts (cached)`);
    } else {
      console.log(`[story ${id}] scene ${i + 1}: narration missing (manual mode)`);
    }
    const audioInfo = await probe(audioPath).catch(() => ({ duration: scene.durationSec }));
    const speechDuration = audioInfo.duration || scene.durationSec;
    const duration = Math.max(2, speechDuration + 0.4);

    // -- SCENE MP4 ---------------------------------------------------------
    const sceneCached = (await fileExists(videoPath)) && (await fileExists(thumbPath));
    if (sceneCached) {
      console.log(`[story ${id}] scene ${i + 1}: ffmpeg (cached)`);
      await setProgress(
        id,
        `Scene ${i + 1}/${total} · scene cached, skipping…`,
        sceneBase + (2 * slice) / 3
      );
    } else {
      console.log(`[story ${id}] scene ${i + 1}: ffmpeg…`);
      await setProgress(
        id,
        `Scene ${i + 1}/${total} · rendering scene clip…`,
        sceneBase + (2 * slice) / 3
      );
      await renderStoryScene({
        imagePath,
        audioPath,
        caption: scene.narration,
        duration,
        speechDuration,
        outputPath: videoPath,
        animPath,
        mood: scene.mood,
        videoMode: w.videoMode || 'short',
        contentTone: w.contentTone || 'sleep',
      });
      await makeThumbnail(videoPath, thumbPath);
    }

    const clip = {
      index: i,
      type: 'story',
      url: `story://${id}/scene-${i}`,
      title: scene.narration.split(/[.!?]/)[0].slice(0, 80),
      caption: scene.narration,
      imagePrompt: scene.imagePrompt,
      duration,
      hasAudio: true,
      videoPath,
      thumbPath,
      imagePath,
      audioPath,
    };
    await updateWorkflow(id, (w) => {
      w.clips = [...w.clips.filter((x) => x.index !== i), clip].sort(
        (a, b) => a.index - b.index
      );
      // Snapshot prompt-used-for-image so stale-image detection works after
      // later cast/settings edits.
      w.storyScenes = w.storyScenes.map((s, idx) =>
        idx === i ? { ...s, imageBuiltFromPrompt } : s
      );
      return w;
    });
  }

  const now = new Date().toISOString();
  await updateWorkflow(id, (w) => {
    w.status = 'ready';
    w.progress = null;
    w.imagesUpdatedAt = now;
    w.narrationUpdatedAt = now;
    return w;
  });
}

/**
 * Re-roll a single scene's image. ONLY regenerates the PNG — does not
 * touch audio or the silent scene clip. The clip is rendered later in the
 * compile pipeline (renderAllPickedSceneClips), which detects stale clips
 * by mtime and re-renders only what's needed.
 */
export async function regenerateSceneImage(id, sceneIndex, workflowDirPath) {
  const w = await getWorkflow(id);
  if (!w?.storyScenes?.[sceneIndex]) throw new Error(`invalid scene index ${sceneIndex}`);
  if (!w?.storyContext) throw new Error('missing storyContext');

  const scene = w.storyScenes[sceneIndex];
  const fullPrompt = scene.composedPrompt?.trim()
    ? scene.composedPrompt.trim()
    : buildComposedPrompt({ storyContext: w.storyContext, scene });
  const imageBuiltFromPrompt = fullPrompt;

  if (!(await pingDrawThings())) {
    throw new Error("Draw Things isn't reachable. Open the app and enable Server Mode.");
  }

  await setProgress(id, `Scene ${sceneIndex + 1} · regenerating image…`, 50);

  const imagePath = path.join(workflowDirPath, `scene-${sceneIndex}.png`);
  const animPath = path.join(workflowDirPath, `scene-${sceneIndex}-anim.mp4`);

  const seed = BASE_SEED + sceneIndex * SEED_STEP + (Date.now() % 7919);
  const imageBuf = await generateImage({
    prompt: fullPrompt,
    seed,
    aspect: w.videoMode === 'long' ? 'landscape' : 'portrait',
  });
  await fs.writeFile(imagePath, imageBuf);

  // Any prior AI-animated mp4 is stale.
  await fs.rm(animPath, { force: true }).catch(() => {});

  // The newly-rolled image is NOT any of the existing variants, so the
  // previous variants for this scene are now stale + misleading (the
  // strip would still show "picked" against an image that no longer
  // exists). Wipe them — disk files first, then the workflow record.
  const priorVariants = scene.variants || [];
  for (const v of priorVariants) {
    await fs.rm(v.imagePath, { force: true }).catch(() => {});
  }

  await updateWorkflow(id, (w) => {
    w.storyScenes = w.storyScenes.map((s, i) =>
      i === sceneIndex
        ? {
            ...s,
            variants: [],
            pickedVariantIdx: null,
            imageBuiltFromPrompt,
            pickedAt: new Date().toISOString(),
            imageQuality: 'full',
          }
        : s
    );
    w.imagesUpdatedAt = new Date().toISOString();
    return w;
  });
}

/**
 * Generate N image variants for a single scene without replacing the
 * canonical scene-<i>.png. The user picks one via the UI, which then
 * promotes that variant to scene-<i>.png and re-renders the silent clip.
 *
 * Variants are saved as scene-<i>-variant-<j>.png and recorded in
 * w.storyScenes[i].variants = [{ index, seed, imagePath }, ...].
 */
export async function generateSceneVariants(id, sceneIndex, workflowDirPath, count = 5) {
  const w = await getWorkflow(id);
  if (!w?.storyScenes?.[sceneIndex]) throw new Error(`invalid scene index ${sceneIndex}`);

  const scene = w.storyScenes[sceneIndex];
  const basePrompt = scene.composedPrompt?.trim()
    ? scene.composedPrompt.trim()
    : buildComposedPrompt({ storyContext: w.storyContext, scene });

  if (!(await pingDrawThings())) {
    throw new Error("Draw Things isn't reachable. Open the app and enable Server Mode.");
  }

  // Have Claude produce N meaningfully-varied prompts from the base. Each
  // variant tweaks camera/framing/lighting/mood while keeping subject +
  // setting + characters identical — produces real visual diversity rather
  // than seed-near-duplicates.
  await setProgress(id, `Scene ${sceneIndex + 1} · generating ${count} prompt variations…`, 5);
  let variantPrompts;
  try {
    variantPrompts = await variateSDXLPrompt(basePrompt, count);
  } catch (err) {
    console.warn(
      `[story ${id}] variateSDXLPrompt failed, falling back to seed-only variation: ${err.message}`
    );
    variantPrompts = Array(count).fill(basePrompt);
  }

  // Clear any prior variants so the UI doesn't show stale ones during
  // generation. The newest set replaces whatever was there.
  await updateWorkflow(id, (w) => {
    w.storyScenes = w.storyScenes.map((s, i) =>
      i === sceneIndex ? { ...s, variants: [] } : s
    );
    return w;
  });
  // Wipe stale variant files on disk from a previous round.
  for (let j = 0; j < 12; j++) {
    await fs
      .rm(path.join(workflowDirPath, `scene-${sceneIndex}-variant-${j}.png`), { force: true })
      .catch(() => {});
  }

  const variants = [];
  for (let j = 0; j < count; j++) {
    const seed = BASE_SEED + sceneIndex * SEED_STEP + j * 13 + (Date.now() % 7919);
    await setProgress(
      id,
      `Scene ${sceneIndex + 1} · variant ${j + 1}/${count}…`,
      Math.round((j / count) * 90)
    );
    // Variants are PREVIEW quality (no refinement / hand inpaint / upscale,
    // reduced step count). The picked variant is regenerated at full
    // quality at compile time using the same (prompt, seed) so the final
    // image matches what was previewed.
    const imageBuf = await generateImage({
      prompt: variantPrompts[j],
      seed,
      quick: true,
      aspect: w.videoMode === 'long' ? 'landscape' : 'portrait',
    });
    const variantPath = path.join(workflowDirPath, `scene-${sceneIndex}-variant-${j}.png`);
    await fs.writeFile(variantPath, imageBuf);
    variants.push({
      index: j,
      seed,
      imagePath: variantPath,
      // Snapshot the actual prompt used so we can copy it to
      // imageBuiltFromPrompt when the user picks this variant.
      prompt: variantPrompts[j],
    });
    await updateWorkflow(id, (w) => {
      w.storyScenes = w.storyScenes.map((s, i) =>
        i === sceneIndex ? { ...s, variants: [...variants] } : s
      );
      return w;
    });
  }
}

/**
 * Variants-mode batch pass for an entire workflow:
 *   1. Generate N variants for EVERY scene (image gen, sequential via DT)
 *   2. In parallel: TTS for every scene (Kokoro on Python side, independent)
 * Output: workflow has scene.variants populated for all scenes, all
 * scene-<i>.mp3 files written. Caller transitions status to 'variants-ready'.
 *
 * Status during run is 'preparing' with progress labels. Resumption-aware:
 * skips scenes that already have variants[] + audio mp3 on disk.
 */
export async function generateAllSceneVariants(id, workflowDirPath, count = 5) {
  const w = await getWorkflow(id);
  if (!w?.storyScenes?.length) throw new Error('no scenes to vary');
  if (!w?.storyContext) throw new Error('missing storyContext');

  await setProgress(id, 'Pinging Draw Things…', 1);
  if (!(await pingDrawThings())) {
    throw new Error("Draw Things isn't reachable. Open the app, enable Server Mode.");
  }

  const scenes = w.storyScenes;
  const total = scenes.length;

  // Narration is now ALWAYS user-triggered (Narration stage → Re-narrate).
  // The background TTS loop that used to live here has been removed per the
  // explicit "never auto-narrate" rule. Compile will fail later with a clear
  // message if narration is missing.
  const ttsPromise = Promise.resolve();

  // Sequentially generate variants per scene. Each call sets per-scene
  // progress; total progress is computed across all scenes.
  for (let i = 0; i < total; i++) {
    const existing = scenes[i].variants || [];
    if (existing.length >= count) {
      console.log(`[story ${id}] scene ${i + 1} already has ${existing.length} variants, skipping`);
      continue;
    }
    await setProgress(
      id,
      `Scene ${i + 1}/${total} · generating variants…`,
      Math.round((i / total) * 95)
    );
    await generateSceneVariants(id, i, workflowDirPath, count);
  }

  // Wait for TTS to wrap up (already running in background).
  await ttsPromise;

  await setProgress(id, 'All variants ready — pick one per scene', 99);
}

/**
 * Promote one of the generated variants to be the scene's canonical image.
 * Copies the chosen file to scene-<i>.png, re-renders the silent clip-<i>.mp4
 * using the new image, snapshots the prompt used (for stale-tracking), and
 * wipes the other variant files.
 */
export async function pickSceneVariant(id, sceneIndex, variantIdx, workflowDirPath) {
  const w = await getWorkflow(id);
  const scene = w?.storyScenes?.[sceneIndex];
  if (!scene) throw new Error(`invalid scene index ${sceneIndex}`);
  const variants = scene.variants || [];
  const chosen = variants.find((v) => v.index === variantIdx);
  if (!chosen) throw new Error(`variant ${variantIdx} not found`);

  const imagePath = path.join(workflowDirPath, `scene-${sceneIndex}.png`);
  const animPath = path.join(workflowDirPath, `scene-${sceneIndex}-anim.mp4`);

  // Replace scene image with the picked variant. CHEAP — just a file copy.
  // The expensive clip rendering (parallax + captions + audio mux) is
  // deferred to renderAllPickedSceneClips so the user can fly through picks
  // and trigger the heavy work once at the end.
  const buf = await fs.readFile(chosen.imagePath);
  await fs.writeFile(imagePath, buf);
  // Prior AI-animated mp4 was built from the OLD image — wipe so the
  // next render falls back to parallax until user re-animates.
  await fs.rm(animPath, { force: true }).catch(() => {});

  // Snapshot the prompt used for stale-tracking.
  const promptUsed =
    chosen.prompt ||
    scene.composedPrompt?.trim() ||
    buildComposedPrompt({ storyContext: w.storyContext, scene });

  // Keep all variant files on disk + the variants array intact so the UI
  // can show the user's pick alongside the alternatives — they can change
  // their mind by clicking a different variant. The variant files are
  // cleaned up only when scene clips are rendered.

  await updateWorkflow(id, (w) => {
    w.storyScenes = w.storyScenes.map((s, i) =>
      i === sceneIndex
        ? {
            ...s,
            imageBuiltFromPrompt: promptUsed,
            pickedAt: new Date().toISOString(),
            pickedVariantIdx: variantIdx,
            // The variant we copied from is preview-quality. Compile time
            // will upgrade scene-N.png to full quality using (prompt, seed).
            imageQuality: 'preview',
          }
        : s
    );
    return w;
  });
}

/**
 * Upgrade every preview-quality picked variant to full quality by regenerating
 * scene-N.png from the variant's saved (prompt, seed). Preview variants come
 * from generateSceneVariants(quick:true) — they skip refinement / hand inpaint
 * / upscale and run at reduced steps. Full quality uses the same seed +
 * prompt so composition matches, then layers refinement + hand inpaint +
 * upscale on top.
 *
 * Idempotent: scenes already at imageQuality='full' or with no preview
 * marker are skipped. Returns the indices of scenes that were actually
 * upgraded so callers know which clips need re-rendering.
 *
 * Used both by the explicit Review step (UI button) and by renderAllPickedSceneClips
 * as a safety net at compile time for users who skipped the review.
 */
export async function upgradePickedVariants(id, workflowDirPath) {
  const w = await getWorkflow(id);
  if (!w?.storyScenes?.length) return [];

  const scenes = w.storyScenes;
  const previewScenes = [];
  for (let i = 0; i < scenes.length; i++) {
    // Skip scenes already at full quality. Anything else with a picked
    // variant and a stored (prompt, seed) is upgradeable — including
    // legacy scenes where imageQuality was never set.
    if (scenes[i].imageQuality === 'full') continue;
    const pickedIdx = scenes[i].pickedVariantIdx;
    if (typeof pickedIdx !== 'number') continue;
    const picked = (scenes[i].variants || []).find((v) => v.index === pickedIdx);
    if (picked?.prompt && typeof picked?.seed === 'number') {
      previewScenes.push({ i, prompt: picked.prompt, seed: picked.seed });
    }
  }
  if (previewScenes.length === 0) return [];

  if (!(await pingDrawThings())) {
    throw new Error("Draw Things isn't reachable. Open the app and enable Server Mode.");
  }

  const upgraded = [];
  for (let idx = 0; idx < previewScenes.length; idx++) {
    const { i, prompt, seed } = previewScenes[idx];
    await setProgress(
      id,
      `Upgrading scene ${i + 1} to full quality (${idx + 1}/${previewScenes.length})…`,
      Math.round(((idx + 1) / previewScenes.length) * 100)
    );
    const buf = await generateImage({
      prompt,
      seed,
      aspect: w.videoMode === 'long' ? 'landscape' : 'portrait',
    });
    const imagePath = path.join(workflowDirPath, `scene-${i}.png`);
    await fs.writeFile(imagePath, buf);
    // Prior parallax mp4 is stale.
    const animPath = path.join(workflowDirPath, `scene-${i}-anim.mp4`);
    await fs.rm(animPath, { force: true }).catch(() => {});
    await updateWorkflow(id, (w) => {
      w.storyScenes = w.storyScenes.map((s, ii) =>
        ii === i ? { ...s, imageQuality: 'full' } : s
      );
      w.imagesUpdatedAt = new Date().toISOString();
      return w;
    });
    upgraded.push(i);
  }
  return upgraded;
}

/**
 * Batch-render the silent scene clips (parallax + captions + audio mux)
 * for every scene that has a picked image but no up-to-date clip. Triggered
 * by the user clicking "Generate clips from picks" once they're happy with
 * their variant selections. Sequential — ffmpeg + the Python parallax
 * helper aren't parallel-friendly.
 */
export async function renderAllPickedSceneClips(id, workflowDirPath, options = {}) {
  const { force = false, skipUpgrade = false } = options;
  const w = await getWorkflow(id);
  if (!w?.storyScenes?.length) throw new Error('no scenes');

  const scenes = w.storyScenes;

  // Narration is user-triggered only. Pre-check: every scene with a picked
  // image must also have an audio file before compile proceeds. Without
  // this guard, the downstream compileStoryFinal concat would fail with a
  // cryptic ffmpeg error. List the missing scenes by 1-indexed number so
  // the user can act.
  const missingNarration = [];
  for (let i = 0; i < scenes.length; i++) {
    const imagePath = path.join(workflowDirPath, `scene-${i}.png`);
    const audioPath = path.join(workflowDirPath, `scene-${i}.mp3`);
    if (!(await fileExists(imagePath))) continue; // no image picked yet, skip
    if (!(await fileExists(audioPath))) missingNarration.push(i + 1);
  }
  if (missingNarration.length > 0) {
    throw new Error(
      `Narration missing for scene${missingNarration.length === 1 ? '' : 's'} ${missingNarration.join(', ')}. ` +
      `Open the Narration stage and click 🔁 Re-narrate on the scene${missingNarration.length === 1 ? '' : 's'}, then try compile again.`
    );
  }

  const toRender = [];
  for (let i = 0; i < scenes.length; i++) {
    const imagePath = path.join(workflowDirPath, `scene-${i}.png`);
    const clipPath = path.join(workflowDirPath, `clip-${i}.mp4`);
    if (!(await fileExists(imagePath))) continue;
    if (force) {
      // Force-render mode: ignore mtime, render every scene that has an
      // image. Used by the Compile-stage "Re-render clips" button after a
      // motion-code change (mood-driven motion, caption position, etc.).
      toRender.push(i);
      continue;
    }
    // Render if no clip OR clip is older than its source image.
    let needs = !(await fileExists(clipPath));
    if (!needs) {
      try {
        const imgStat = await fs.stat(imagePath);
        const clipStat = await fs.stat(clipPath);
        needs = imgStat.mtimeMs > clipStat.mtimeMs;
      } catch {
        needs = true;
      }
    }
    if (needs) toRender.push(i);
  }

  // Auto-upgrade to full-quality is removed from compile entirely. The
  // user explicitly triggers it via the "✨ Upgrade picks to full quality"
  // button on the Review stage when they want it. Compile just uses
  // whatever image is on disk (preview or full).

  // Rebuild w.clips from the canonical on-disk state for every scene that
  // already has both image and clip on disk. This is the recovery path
  // after Regenerate Assets / Retry wipes w.clips=[] — without it,
  // compileStoryFinal downstream receives an empty scenes array and fails
  // with "Joining 0 narration tracks". Runs regardless of whether
  // anything still needs rendering, so the cache-hit fast-path stays
  // correct too.
  const recovered = [];
  for (let i = 0; i < scenes.length; i++) {
    const imagePath = path.join(workflowDirPath, `scene-${i}.png`);
    const clipPath = path.join(workflowDirPath, `clip-${i}.mp4`);
    const audioPath = path.join(workflowDirPath, `scene-${i}.mp3`);
    const thumbPath = path.join(workflowDirPath, `thumb-${i}.jpg`);
    if (!(await fileExists(imagePath))) continue;
    if (!(await fileExists(clipPath))) continue;
    const audioInfo = await probe(audioPath).catch(() => ({
      duration: scenes[i].durationSec,
    }));
    const speechDuration = audioInfo.duration || scenes[i].durationSec;
    const duration = Math.max(2, speechDuration + 0.4);
    recovered.push({
      index: i,
      type: 'story',
      url: `story://${id}/scene-${i}`,
      title: (scenes[i].narration || '').split(/[.!?]/)[0].slice(0, 80),
      caption: scenes[i].narration,
      imagePrompt: scenes[i].imagePrompt,
      duration,
      hasAudio: true,
      videoPath: clipPath,
      thumbPath,
      imagePath,
      audioPath,
    });
  }
  if (recovered.length > 0) {
    await updateWorkflow(id, (w) => {
      const recoveredIdx = new Set(recovered.map((c) => c.index));
      // Preserve any clips already in w.clips that we didn't re-derive
      // (defensive — shouldn't happen in the wipe-and-recover case, but
      // keeps this idempotent for normal cache-hit reruns).
      w.clips = [
        ...(w.clips || []).filter((x) => !recoveredIdx.has(x.index)),
        ...recovered,
      ].sort((a, b) => a.index - b.index);
      return w;
    });
  }

  if (toRender.length === 0) {
    await setProgress(id, 'All clips already up to date', 100);
    return;
  }

  // Pool the per-scene work. MiDaS + OpenCV warp + ffmpeg thumbnail run
  // happily in parallel; cap to a small concurrency so MPS / RAM / CPU
  // don't thrash. Override via CLIP_RENDER_CONCURRENCY env var.
  const concurrency = Math.max(
    1,
    Math.min(8, parseInt(process.env.CLIP_RENDER_CONCURRENCY || '3', 10))
  );
  const wNow = await getWorkflow(id);
  let completed = 0;
  const total = toRender.length;
  const errors = [];
  const builtClips = [];

  await setProgress(
    id,
    `Rendering ${total} clip${total === 1 ? '' : 's'} in parallel (${concurrency} at a time)…`,
    40
  );

  const renderOne = async (i) => {
    const scene = wNow.storyScenes[i];
    const imagePath = path.join(workflowDirPath, `scene-${i}.png`);
    const audioPath = path.join(workflowDirPath, `scene-${i}.mp3`);
    const videoPath = path.join(workflowDirPath, `clip-${i}.mp4`);
    const thumbPath = path.join(workflowDirPath, `thumb-${i}.jpg`);
    const animPath = path.join(workflowDirPath, `scene-${i}-anim.mp4`);

    const audioInfo = await probe(audioPath).catch(() => ({
      duration: scene.durationSec,
    }));
    const speechDuration = audioInfo.duration || scene.durationSec;
    const duration = Math.max(2, speechDuration + 0.4);

    await renderStoryScene({
      imagePath,
      audioPath,
      caption: scene.narration,
      duration,
      speechDuration,
      outputPath: videoPath,
      animPath,
      mood: scene.mood,
      videoMode: w.videoMode || 'short',
      contentTone: w.contentTone || 'sleep',
    });
    await makeThumbnail(videoPath, thumbPath);

    return {
      index: i,
      type: 'story',
      url: `story://${id}/scene-${i}`,
      title: (scene.narration || '').split(/[.!?]/)[0].slice(0, 80),
      caption: scene.narration,
      imagePrompt: scene.imagePrompt,
      duration,
      hasAudio: true,
      videoPath,
      thumbPath,
      imagePath,
      audioPath,
    };
  };

  // Simple promise pool: each worker pulls the next index off the queue
  // until empty. Errors are captured per-task; one bad scene doesn't kill
  // the rest.
  const queue = [...toRender];
  const worker = async () => {
    while (queue.length > 0) {
      const i = queue.shift();
      try {
        const clip = await renderOne(i);
        builtClips.push(clip);
      } catch (err) {
        console.error(`[story ${id}] scene ${i + 1} render failed:`, err.message);
        errors.push({ index: i, message: err.message });
      } finally {
        completed++;
        await setProgress(
          id,
          `Rendered ${completed}/${total} clip${total === 1 ? '' : 's'}…`,
          40 + Math.round((completed / total) * 55)
        );
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, total) }, () => worker())
  );

  // Apply all clip updates in ONE updateWorkflow so we don't race the
  // store on parallel writes. Old clips for the same scene index are
  // replaced; clips for scenes we didn't touch are preserved.
  if (builtClips.length > 0) {
    await updateWorkflow(id, (w) => {
      const touchedIdx = new Set(builtClips.map((c) => c.index));
      w.clips = [
        ...(w.clips || []).filter((x) => !touchedIdx.has(x.index)),
        ...builtClips,
      ].sort((a, b) => a.index - b.index);
      return w;
    });
  }

  if (errors.length > 0) {
    const summary = errors
      .slice(0, 3)
      .map((e) => `scene ${e.index + 1}: ${e.message}`)
      .join('; ');
    const more = errors.length > 3 ? ` (+${errors.length - 3} more)` : '';
    throw new Error(`${errors.length}/${total} clip renders failed — ${summary}${more}`);
  }

  // NB: variants are intentionally kept on disk and in the workflow
  // record even after the clip renders. The user may want to revisit
  // their picks later. Variants are only wiped when a fresh variant
  // generation explicitly overwrites them (see generateSceneVariants).

  await updateWorkflow(id, (w) => {
    w.imagesUpdatedAt = new Date().toISOString();
    w.narrationUpdatedAt = w.narrationUpdatedAt || new Date().toISOString();
    return w;
  });
}

/**
 * Re-render a single scene's mp4 using the existing image + narration —
 * no image gen, no TTS, just ffmpeg + parallax. Cheap (~5-15s). The
 * parallax helper randomizes its camera motion per run, so each call
 * produces a different motion feel even though the still image is the same.
 */
export async function rerenderSceneVideo(id, sceneIndex, workflowDirPath) {
  const w = await getWorkflow(id);
  if (!w?.storyScenes?.[sceneIndex]) throw new Error(`invalid scene index ${sceneIndex}`);

  const scene = w.storyScenes[sceneIndex];
  const imagePath = path.join(workflowDirPath, `scene-${sceneIndex}.png`);
  const audioPath = path.join(workflowDirPath, `scene-${sceneIndex}.mp3`);
  const videoPath = path.join(workflowDirPath, `clip-${sceneIndex}.mp4`);
  const thumbPath = path.join(workflowDirPath, `thumb-${sceneIndex}.jpg`);
  const animPath = path.join(workflowDirPath, `scene-${sceneIndex}-anim.mp4`);

  try {
    await fs.access(imagePath);
  } catch {
    throw new Error(`scene ${sceneIndex + 1} has no image yet — generate first`);
  }

  await setProgress(id, `Scene ${sceneIndex + 1} · re-rendering video…`, 50);

  const audioInfo = await probe(audioPath).catch(() => ({ duration: scene.durationSec }));
  const speechDuration = audioInfo.duration || scene.durationSec;
  const duration = Math.max(2, speechDuration + 0.4);

  await renderStoryScene({
    imagePath,
    audioPath,
    caption: scene.narration,
    duration,
    speechDuration,
    outputPath: videoPath,
    animPath,
    mood: scene.mood,
    videoMode: w.videoMode || 'short',
    contentTone: w.contentTone || 'sleep',
  });
  await makeThumbnail(videoPath, thumbPath);

  await updateWorkflow(id, (w) => {
    w.clips = w.clips.map((c) =>
      c.index === sceneIndex ? { ...c, videoPath, thumbPath, imagePath } : c
    );
    return w;
  });
}

/**
 * Re-narrate every scene in a workflow without touching the still images.
 * Use this after editing data/pronunciations.json or fixing a narration
 * line — the existing scene-<i>.png files are kept, audio is regenerated
 * from current scene.narration text, scene mp4s are re-rendered, and the
 * final concat is rebuilt by the caller.
 */
export async function rerenderAudio(id, workflowDirPath, options = {}) {
  const w = await getWorkflow(id);
  if (!w?.storyScenes?.length) throw new Error('no story scenes to re-narrate');
  const scenes = w.storyScenes;

  // Optional single-scene mode. When `sceneIndex` is a valid int, we only
  // process that one scene — everything else is left alone. Used by the
  // per-scene "Re-narrate this scene" button on the Narration stage.
  const onlyIdx =
    Number.isInteger(options.sceneIndex) && options.sceneIndex >= 0
      ? options.sceneIndex
      : null;
  if (onlyIdx !== null && onlyIdx >= scenes.length) {
    throw new Error(`scene ${onlyIdx} out of range (${scenes.length} scenes)`);
  }

  // Build the work list: every scene we should process AND that has an
  // image on disk. (Scenes without images are skipped, mirroring the old
  // sequential behaviour.)
  const work = [];
  for (let i = 0; i < scenes.length; i++) {
    if (onlyIdx !== null && i !== onlyIdx) continue;
    const imagePath = path.join(workflowDirPath, `scene-${i}.png`);
    if (!(await fileExists(imagePath))) {
      console.warn(`[story ${id}] scene ${i + 1}: no image, skipping`);
      continue;
    }
    work.push({
      i,
      scene: scenes[i],
      imagePath,
      audioPath: path.join(workflowDirPath, `scene-${i}.mp3`),
      videoPath: path.join(workflowDirPath, `clip-${i}.mp4`),
      thumbPath: path.join(workflowDirPath, `thumb-${i}.jpg`),
      animPath: path.join(workflowDirPath, `scene-${i}-anim.mp4`),
    });
  }

  // ── Phase 1: TTS in parallel ──────────────────────────────────────────
  // ElevenLabs PAYG / Starter / Creator allow ~3-4 concurrent requests
  // before rate limiting kicks in. Default to 3; override via
  // TTS_CONCURRENCY env. Failures are captured per-scene — one bad scene
  // doesn't abort the rest.
  const TTS_CONCURRENCY = Math.max(
    1,
    Math.min(8, parseInt(process.env.TTS_CONCURRENCY || '3', 10))
  );
  let ttsCompleted = 0;
  const ttsErrors = new Map(); // i → error message
  await setProgress(
    id,
    `Recording narration in parallel (${TTS_CONCURRENCY} at a time)…`,
    5
  );

  const ttsQueue = [...work];
  const ttsWorkers = Array.from({ length: TTS_CONCURRENCY }, async () => {
    while (ttsQueue.length > 0) {
      const item = ttsQueue.shift();
      if (!item) return;
      const { i, scene, audioPath } = item;
      try {
        // Wipe stale audio so speakToMp3 regenerates from current narration
        // text (which gets passed through the pronunciation glossary).
        await fs.rm(audioPath, { force: true }).catch(() => {});
        await speakToMp3(scene.narration, audioPath, {
          voice: w.voiceSettings?.voice || undefined,
          speed: sceneTtsSpeed(w, i),
          mood: scene.mood || 'neutral',
          videoMode: w.videoMode || 'short',
          contentTone: w.contentTone || 'sleep',
        });
      } catch (err) {
        console.warn(`[story ${id}] TTS scene ${i + 1} failed: ${err.message}`);
        ttsErrors.set(i, err.message);
      } finally {
        ttsCompleted++;
        const pct = 5 + Math.round((ttsCompleted / work.length) * 40);
        await setProgress(
          id,
          `Narration ${ttsCompleted}/${work.length} done…`,
          pct
        );
      }
    }
  });
  await Promise.all(ttsWorkers);

  // ── Phase 2: clip rendering — serial ──────────────────────────────────
  // Keep clip rendering one-at-a-time. ffmpeg + the depth-aware parallax
  // Python helper are CPU/GPU-bound on the same hardware that just ran
  // TTS; parallelising adds contention without saving wall time on Mac.
  for (let n = 0; n < work.length; n++) {
    const item = work[n];
    const { i, scene, imagePath, audioPath, videoPath, thumbPath, animPath } = item;
    // Skip clip render if this scene's TTS failed — there's no audio to
    // render against. User will retry the scene via the per-scene Re-narrate
    // button, which re-runs this whole path for that one scene.
    if (ttsErrors.has(i)) continue;

    const pct = 50 + Math.round((n / work.length) * 45);
    await setProgress(id, `Scene ${i + 1}/${scenes.length} · rendering clip…`, pct);

    const audioInfo = await probe(audioPath).catch(() => ({ duration: scene.durationSec }));
    const speechDuration = audioInfo.duration || scene.durationSec;
    const duration = Math.max(2, speechDuration + 0.4);

    await renderStoryScene({
      imagePath,
      audioPath,
      caption: scene.narration,
      duration,
      speechDuration,
      outputPath: videoPath,
      animPath, // reuse Wan anim if it existed; otherwise parallax falls back
      mood: scene.mood,
      videoMode: w.videoMode || 'short',
      contentTone: w.contentTone || 'sleep',
    });
    await makeThumbnail(videoPath, thumbPath);

    await updateWorkflow(id, (w) => {
      w.clips = w.clips.map((c) =>
        c.index === i ? { ...c, videoPath, thumbPath, imagePath } : c
      );
      return w;
    });
  }

  // Mark narration as freshly regenerated. Downstream compile becomes stale.
  await updateWorkflow(id, (w) => {
    w.narrationUpdatedAt = new Date().toISOString();
    return w;
  });

  // Surface any TTS failures so the user can see which scenes need a retry.
  // The successful scenes are already on disk + their clips rendered, so
  // partial progress is preserved. User can hit per-scene Re-narrate on the
  // failed ones.
  if (ttsErrors.size > 0) {
    const failedScenes = [...ttsErrors.keys()].map((i) => i + 1).sort((a, b) => a - b);
    const firstErr = [...ttsErrors.values()][0];
    throw new Error(
      `Narration failed for scene${failedScenes.length === 1 ? '' : 's'} ${failedScenes.join(', ')} (${ttsErrors.size}/${work.length}). First error: ${firstErr}. Other scenes completed — retry the failed ones via the per-scene Re-narrate button.`
    );
  }
}

/**
 * Animate one scene with a Wan/LTX video model loaded in Draw Things.
 * Sends scene-<i>.png + a motion prompt to img2img with the video model,
 * gets N frames back, assembles them into scene-<i>-anim.mp4, then
 * re-renders clip-<i>.mp4 using the anim mp4 as the motion source.
 * The still image and TTS audio are untouched.
 *
 * Caller handles status transitions and re-concat of the final mp4.
 */
export async function animateScene(id, sceneIndex, workflowDirPath) {
  const w = await getWorkflow(id);
  if (!w?.storyScenes?.[sceneIndex]) throw new Error(`invalid scene index ${sceneIndex}`);

  const scene = w.storyScenes[sceneIndex];
  const imagePath = path.join(workflowDirPath, `scene-${sceneIndex}.png`);
  const audioPath = path.join(workflowDirPath, `scene-${sceneIndex}.mp3`);
  const videoPath = path.join(workflowDirPath, `clip-${sceneIndex}.mp4`);
  const thumbPath = path.join(workflowDirPath, `thumb-${sceneIndex}.jpg`);
  const animPath = path.join(workflowDirPath, `scene-${sceneIndex}-anim.mp4`);

  try {
    await fs.access(imagePath);
  } catch {
    throw new Error(`scene ${sceneIndex + 1} has no image yet — generate first`);
  }
  if (!(await pingDrawThings())) {
    throw new Error("Draw Things isn't reachable. Open the app and enable Server Mode.");
  }

  // Wan I2V: the still supplies composition + style, the prompt drives
  // what *happens*. Narration tends to describe action, so it works as a
  // natural motion cue. Image prompt adds scene context.
  const motionPrompt = [
    String(scene.narration || '').trim(),
    String(scene.imagePrompt || '').trim(),
    'subtle natural motion, smooth camera movement, cinematic',
  ]
    .filter(Boolean)
    .join('. ');

  await setProgress(id, `Scene ${sceneIndex + 1} · animating (Wan)…`, 20);

  const imageBuf = await fs.readFile(imagePath);
  const seed = BASE_SEED + sceneIndex * SEED_STEP + (Date.now() % 7919);
  const result = await generateVideo({ prompt: motionPrompt, imageBuf, seed });

  await setProgress(
    id,
    `Scene ${sceneIndex + 1} · assembling ${result.frameCount} frames…`,
    70
  );
  await framesToVideo({
    frames: result.frames,
    fps: result.fps,
    outputPath: animPath,
  });

  await setProgress(id, `Scene ${sceneIndex + 1} · re-rendering clip…`, 90);
  const audioInfo2 = await probe(audioPath).catch(() => ({ duration: scene.durationSec }));
  const speechDuration2 = audioInfo2.duration || scene.durationSec;
  const duration2 = Math.max(2, speechDuration2 + 0.4);
  await renderStoryScene({
    imagePath,
    audioPath,
    caption: scene.narration,
    duration: duration2,
    speechDuration: speechDuration2,
    outputPath: videoPath,
    animPath,
    mood: scene.mood,
    videoMode: w.videoMode || 'short',
    contentTone: w.contentTone || 'sleep',
  });
  await makeThumbnail(videoPath, thumbPath);

  await updateWorkflow(id, (w) => {
    w.clips = w.clips.map((c) =>
      c.index === sceneIndex
        ? { ...c, videoPath, thumbPath, imagePath, animPath, animated: true }
        : c
    );
    return w;
  });
}
