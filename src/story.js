import fs from 'node:fs/promises';
import path from 'node:path';
import { generateStoryScript } from './captioner.js';
import { generateImage, pingDrawThings, getCurrentModel } from './sources/drawthings.js';
import { speakToMp3 } from './sources/tts.js';
import { renderStoryScene, makeThumbnail } from './ffmpeg.js';
import { probe } from './downloader.js';
import { getWorkflow, updateWorkflow } from './store.js';
import { setProgress } from './workflow.js';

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
const STORY_SCENE_COUNT = 10;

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
  const script = await generateStoryScript(w.prompt.trim(), STORY_SCENE_COUNT, { modelName });

  await updateWorkflow(id, (w) => {
    w.storyContext = {
      style: script.style,
      character: script.character,
      // Default image suffix favours anatomy + single subject without pushing
      // photorealism. User can edit or clear in the script editor.
      qualityHints: 'anatomically correct, single clear subject',
    };
    w.storyScenes = script.scenes;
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
    // Prefer the SDXL-optimized composedPrompt from Gemini; fall back to the
    // legacy concatenation if it isn't set (old workflows or user cleared it).
    let fullPrompt;
    if (scene.composedPrompt?.trim()) {
      const tail = qualityHints ? `, ${qualityHints}` : '';
      fullPrompt = `${scene.composedPrompt.trim().replace(/[.,]+$/, '')}${tail}`;
    } else {
      const parts = [style, character, scene.imagePrompt];
      if (qualityHints) parts.push(qualityHints);
      fullPrompt = parts
        .map((s) => String(s || '').trim().replace(/[.!?]+$/, ''))
        .filter(Boolean)
        .join('. ') + '.';
    }
    const sceneBase = 10 + i * slice;
    const imagePath = path.join(workflowDirPath, `scene-${i}.png`);
    const audioPath = path.join(workflowDirPath, `scene-${i}.mp3`);
    const videoPath = path.join(workflowDirPath, `clip-${i}.mp4`);
    const thumbPath = path.join(workflowDirPath, `thumb-${i}.jpg`);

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
      });
      await fs.writeFile(imagePath, imageBuf);
    }

    // -- TTS ---------------------------------------------------------------
    if (await fileExists(audioPath)) {
      console.log(`[story ${id}] scene ${i + 1}: tts (cached)`);
      await setProgress(
        id,
        `Scene ${i + 1}/${total} · narration cached, skipping…`,
        sceneBase + slice / 3
      );
    } else {
      console.log(`[story ${id}] scene ${i + 1}: tts…`);
      await setProgress(id, `Scene ${i + 1}/${total} · recording narration…`, sceneBase + slice / 3);
      await speakToMp3(scene.narration, audioPath, {
        voice: w.voiceSettings?.voice || undefined,
        speed: w.voiceSettings?.speed || undefined,
      });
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
      return w;
    });
  }

  await updateWorkflow(id, (w) => {
    w.status = 'ready';
    w.progress = null;
    return w;
  });
}

/**
 * Re-roll a single scene's image. Keeps narration audio (TTS is unchanged)
 * but regenerates the image with a fresh seed and re-renders the scene mp4.
 * Caller is responsible for status transitions and re-rendering the final
 * compilation if the workflow was already 'done'.
 */
export async function regenerateSceneImage(id, sceneIndex, workflowDirPath) {
  const w = await getWorkflow(id);
  if (!w?.storyScenes?.[sceneIndex]) throw new Error(`invalid scene index ${sceneIndex}`);
  if (!w?.storyContext) throw new Error('missing storyContext');

  const scene = w.storyScenes[sceneIndex];
  const { style, character } = w.storyContext;
  const qualityHints = (w.storyContext?.qualityHints ?? '').trim();
  let fullPrompt;
  if (scene.composedPrompt?.trim()) {
    const tail = qualityHints ? `, ${qualityHints}` : '';
    fullPrompt = `${scene.composedPrompt.trim().replace(/[.,]+$/, '')}${tail}`;
  } else {
    const parts = [style, character, scene.imagePrompt];
    if (qualityHints) parts.push(qualityHints);
    fullPrompt = parts
      .map((s) => String(s || '').trim().replace(/[.!?]+$/, ''))
      .filter(Boolean)
      .join('. ') + '.';
  }

  if (!(await pingDrawThings())) {
    throw new Error("Draw Things isn't reachable. Open the app and enable Server Mode.");
  }

  await setProgress(id, `Scene ${sceneIndex + 1} · regenerating image…`, 25);

  const imagePath = path.join(workflowDirPath, `scene-${sceneIndex}.png`);
  const audioPath = path.join(workflowDirPath, `scene-${sceneIndex}.mp3`);
  const videoPath = path.join(workflowDirPath, `clip-${sceneIndex}.mp4`);
  const thumbPath = path.join(workflowDirPath, `thumb-${sceneIndex}.jpg`);

  // Fresh seed per re-roll so we never get the same image back.
  const seed = BASE_SEED + sceneIndex * SEED_STEP + (Date.now() % 7919);
  const imageBuf = await generateImage({ prompt: fullPrompt, seed });
  await fs.writeFile(imagePath, imageBuf);

  await setProgress(id, `Scene ${sceneIndex + 1} · re-rendering scene…`, 70);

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
  });
  await makeThumbnail(videoPath, thumbPath);

  await updateWorkflow(id, (w) => {
    w.clips = w.clips.map((c) =>
      c.index === sceneIndex ? { ...c, videoPath, thumbPath, imagePath } : c
    );
    return w;
  });
}
