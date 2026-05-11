import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { gatherCandidates } from './sources/index.js';
import { downloadCandidate, probe } from './downloader.js';
import { generateCaptions, derivePexelsQuery } from './captioner.js';
import { makeThumbnail, renderCompilation, mixSoundEffects } from './ffmpeg.js';
import { getSfx, sfxFilePath } from './sfx.js';
import { getWorkflow, listWorkflows, saveWorkflow, updateWorkflow, deleteWorkflow } from './store.js';
import { uploadShort } from './youtube.js';
import { listProfiles, getProfile } from './profiles.js';
import { getUsedSet, markUsed } from './used-urls.js';
import {
  prepareStoryScript,
  generateStoryAssets,
  regenerateSceneImage,
  rerenderSceneVideo,
} from './story.js';
import { rebuildComposedPrompts } from './captioner.js';
import { getCurrentModel } from './sources/drawthings.js';

const CLIPS_PER_WORKFLOW = 5;
const CANDIDATE_POOL_SIZE = 15;
const WORKFLOWS_DIR = path.resolve('data/workflows');
const OUTPUT_DIR = path.resolve('data/output');

async function workflowDir(id) {
  const dir = path.join(WORKFLOWS_DIR, id);
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

/**
 * Update the workflow's progress indicator. `progress` is { label, percent }
 * or `null` to clear. Polled by the UI to drive a per-workflow progress bar.
 */
export function setProgress(id, label, percent) {
  return updateWorkflow(id, (w) => {
    w.progress = label === null ? null : { label, percent: Math.max(0, Math.min(100, percent)) };
    return w;
  });
}

export async function createWorkflow({ profileId, prompt, manualCandidates, sourceMode } = {}) {
  const id = randomUUID();
  let resolvedProfileId = profileId;
  if (!resolvedProfileId) {
    const profiles = await listProfiles();
    resolvedProfileId = profiles[0]?.id || null;
  }
  const seededCandidates = Array.isArray(manualCandidates) ? manualCandidates : [];
  let mode = sourceMode;
  if (!mode) mode = seededCandidates.length > 0 ? 'manual' : 'auto';
  if (mode === 'story' && !prompt?.trim()) {
    throw new Error('Story mode needs a prompt — describe the story you want to tell.');
  }
  const workflow = {
    id,
    createdAt: new Date().toISOString(),
    status: 'scraping',
    error: null,
    progress: null,
    clips: [],
    candidates: seededCandidates,
    outputPath: null,
    outputPathBase: null,
    soundEffects: [],
    soundEffectsApplied: false,
    youtube: null,
    overrides: {},
    profileId: resolvedProfileId,
    prompt: (typeof prompt === 'string' ? prompt : '').slice(0, 1000),
    rankingTopic: '',
    sourceMode: mode,
    storyContext: null,
    voiceSettings: { voice: null, speed: null },
  };
  await saveWorkflow(workflow);
  // Run async — don't await
  prepareWorkflow(id).catch(async (err) => {
    console.error(`[workflow ${id}] prepare failed:`, err);
    try {
      const w = await getWorkflow(id);
      if (w) {
        w.status = 'failed';
        w.error = err.message;
        w.progress = null;
        await saveWorkflow(w);
      }
    } catch (inner) {
      console.error(`[workflow ${id}] could not mark failed:`, inner.message);
    }
  });
  return workflow;
}

async function prepareWorkflow(id) {
  const dir = await workflowDir(id);
  const w = await getWorkflow(id);
  const profile = w?.profileId ? await getProfile(w.profileId) : null;
  if (!profile) {
    throw new Error('Workflow has no profile — connect a YouTube account and pick one.');
  }

  // Story mode is two-phase: first generate the script (Gemini only) and
  // stop at 'script-ready' so the user can review/edit. After they approve,
  // /start-prep triggers the asset (image + TTS + render) phase.
  if (w.sourceMode === 'story') {
    if (!w.storyScenes?.length) return prepareStoryScript(id);
    return generateStoryAssets(id, dir);
  }

  // Manual mode: clip pool was hand-picked at workflow creation, skip scraping.
  if (w.sourceMode === 'manual' && (w.candidates || []).length > 0) {
    return prepareFromManualPool(id, w, profile, dir);
  }

  const baseSources = profile.config?.sources || {};
  const sources = JSON.parse(JSON.stringify(baseSources));

  // Pexels query resolution priority:
  //   1. Workflow prompt → Gemini-derived query (overrides everything)
  //   2. Channel-level pexels.query (if enabled)
  // A workflow prompt unlocks Pexels even if the channel has it disabled,
  // so Pexels-only workflows work without touching channel settings first.
  let pexelsQuery = '';
  const channelPexelsActive = sources.pexels?.enabled && sources.pexels?.query?.trim();
  if (channelPexelsActive) pexelsQuery = sources.pexels.query.trim();
  if (w.prompt) {
    const derived = await derivePexelsQuery(w.prompt);
    if (derived) {
      console.log(`[workflow ${id}] derived Pexels query: "${derived}"`);
      pexelsQuery = derived;
    }
  }
  sources.pexels = pexelsQuery
    ? { enabled: true, query: pexelsQuery }
    : { enabled: false, query: '' };

  const hasReddit = (sources.reddit?.subreddits?.length || 0) > 0;
  const hasPexels = !!pexelsQuery;
  if (!hasReddit && !hasPexels) {
    throw new Error(
      `No content source. Add subreddits in Settings, set a Pexels query, or provide a workflow prompt.`
    );
  }

  // Exclude URLs already used in past workflows (persisted) and any in flight.
  const used = await getUsedSet();
  for (const wf of await listWorkflows())
    for (const c of [...(wf.clips || []), ...(wf.candidates || [])]) {
      used.add(c.url);
    }

  await setProgress(id, 'Finding candidate videos…', 5);
  const pool = await gatherCandidates({
    sources,
    excludeUrls: used,
    count: CANDIDATE_POOL_SIZE,
  });

  // Persist the candidate pool immediately so the UI can render the swap
  // picker even before the chosen clips finish downloading.
  await updateWorkflow(id, (w) => {
    w.candidates = pool;
    return w;
  });

  const chosen = pool.slice(0, CLIPS_PER_WORKFLOW);
  await setProgress(id, `Downloading 0/${chosen.length} clips…`, 15);

  // Combine channel-level prompt with this workflow's one-off prompt.
  const context = [profile.config?.prompt, w.prompt].filter(Boolean).join('\n\n').trim();
  const captionsPromise = generateCaptions(chosen.map((c) => c.title), context);

  let done = 0;
  await Promise.all(
    chosen.map(async (c, i) => {
      await downloadAndAttachClip({ workflowId: id, dir, candidate: c, slotIndex: i });
      done++;
      await setProgress(
        id,
        `Downloading ${done}/${chosen.length} clips…`,
        15 + (done / chosen.length) * 75
      );
    })
  );
  await setProgress(id, 'Generating captions…', 92);

  const captions = await captionsPromise;
  await updateWorkflow(id, (w) => {
    w.clips = w.clips.map((c) => ({ ...c, caption: captions[c.index] || c.caption }));
    w.status = 'ready';
    w.progress = null;
    return w;
  });
}

async function prepareFromManualPool(id, w, profile, dir) {
  const used = await getUsedSet();
  for (const wf of await listWorkflows())
    if (wf.id !== id)
      for (const c of [...(wf.clips || []), ...(wf.candidates || [])]) used.add(c.url);

  const pool = (w.candidates || []).filter((c) => !used.has(c.url));
  if (pool.length < CLIPS_PER_WORKFLOW) {
    throw new Error(
      `Need ${CLIPS_PER_WORKFLOW} unused clips — only ${pool.length} available after dedup.`
    );
  }

  await updateWorkflow(id, (w) => {
    w.candidates = pool;
    return w;
  });

  const chosen = pool.slice(0, CLIPS_PER_WORKFLOW);
  const context = [profile.config?.prompt, w.prompt].filter(Boolean).join('\n\n').trim();
  const captionsPromise = generateCaptions(chosen.map((c) => c.title), context);

  await Promise.all(
    chosen.map((c, i) => downloadAndAttachClip({ workflowId: id, dir, candidate: c, slotIndex: i }))
  );

  const captions = await captionsPromise;
  await updateWorkflow(id, (w) => {
    w.clips = w.clips.map((c) => ({ ...c, caption: captions[c.index] || c.caption }));
    w.status = 'ready';
    w.progress = null;
    return w;
  });
}

async function downloadAndAttachClip({ workflowId, dir, candidate, slotIndex }) {
  const videoPath = path.join(dir, `clip-${slotIndex}.mp4`);
  const thumbPath = path.join(dir, `thumb-${slotIndex}.jpg`);
  await downloadCandidate(candidate, videoPath);
  const info = await probe(videoPath);
  await makeThumbnail(videoPath, thumbPath);
  await markUsed({
    url: candidate.url,
    title: candidate.title,
    subreddit: candidate.subreddit,
    workflowId,
  });
  const clip = {
    index: slotIndex,
    type: candidate.type,
    url: candidate.url,
    downloadUrl: candidate.downloadUrl,
    title: candidate.title,
    subreddit: candidate.subreddit,
    author: candidate.author,
    score: candidate.score,
    duration: info.duration,
    hasAudio: info.hasAudio,
    caption: candidate.title.slice(0, 60),
    videoPath,
    thumbPath,
    previewUrl: candidate.previewUrl,
  };
  await updateWorkflow(workflowId, (w) => {
    w.clips = [...w.clips.filter((x) => x.index !== slotIndex), clip].sort(
      (a, b) => a.index - b.index
    );
    return w;
  });
  return clip;
}

/**
 * Reorder the 5 clip slots. `newOrder[newIndex] = oldIndex`. Renames the
 * underlying mp4/jpg files atomically via a two-phase tmp rename so the slots
 * line up with their new positions on disk.
 */
export async function reorderClips(workflowId, newOrder) {
  const w = await getWorkflow(workflowId);
  if (!w) throw new Error('workflow not found');
  if (w.status !== 'ready') throw new Error('clips are locked once rendering starts');
  if (!Array.isArray(newOrder) || newOrder.length !== w.clips.length) {
    throw new Error('newOrder length must match clip count');
  }
  if (new Set(newOrder).size !== newOrder.length) {
    throw new Error('newOrder has duplicate slots');
  }
  for (const oldIdx of newOrder) {
    if (!w.clips.some((c) => c.index === oldIdx)) throw new Error(`unknown slot ${oldIdx}`);
  }

  const dir = await workflowDir(workflowId);
  const tmp = (idx, ext) => path.join(dir, `clip-${idx}.reorder${ext}`);
  const finalP = (idx, ext) =>
    ext === '.mp4'
      ? path.join(dir, `clip-${idx}.mp4`)
      : path.join(dir, `thumb-${idx}.jpg`);

  // Stage every clip's files to a unique tmp name.
  for (const c of w.clips) {
    await fs.rename(path.join(dir, `clip-${c.index}.mp4`), tmp(c.index, '.mp4'));
    await fs.rename(path.join(dir, `thumb-${c.index}.jpg`), tmp(c.index, '.jpg'));
  }

  // Move tmp files to their new slot positions.
  const newClips = [];
  for (let newIdx = 0; newIdx < newOrder.length; newIdx++) {
    const oldIdx = newOrder[newIdx];
    const oldClip = w.clips.find((c) => c.index === oldIdx);
    const newVideoPath = finalP(newIdx, '.mp4');
    const newThumbPath = finalP(newIdx, '.jpg');
    await fs.rename(tmp(oldIdx, '.mp4'), newVideoPath);
    await fs.rename(tmp(oldIdx, '.jpg'), newThumbPath);
    newClips.push({
      ...oldClip,
      index: newIdx,
      videoPath: newVideoPath,
      thumbPath: newThumbPath,
    });
  }

  return updateWorkflow(workflowId, (w) => {
    w.clips = newClips;
    return w;
  });
}

export async function swapClip(workflowId, slotIndex, candidateUrl) {
  const w = await getWorkflow(workflowId);
  if (!w) throw new Error('workflow not found');
  if (w.status !== 'ready') throw new Error('clips are locked once rendering starts');
  const candidate = (w.candidates || []).find((c) => c.url === candidateUrl);
  if (!candidate) throw new Error('candidate not in pool');
  if ((w.clips || []).some((c) => c.url === candidateUrl)) {
    throw new Error('candidate is already in another slot');
  }
  const dir = await workflowDir(workflowId);
  // The downloaded file replaces clip-{slotIndex}.mp4 in place, so we don't
  // need to clean up the old file separately.
  const updated = await downloadAndAttachClip({
    workflowId,
    dir,
    candidate,
    slotIndex,
  });
  return updated;
}

export async function approveWorkflow(id) {
  const w = await getWorkflow(id);
  if (!w) throw new Error('not found');
  if (w.status !== 'ready') throw new Error(`status is ${w.status}`);
  w.status = 'rendering';
  await saveWorkflow(w);

  // Render async
  renderWorkflow(id).catch(async (err) => {
    console.error(`[workflow ${id}] render failed:`, err);
    const fw = await getWorkflow(id);
    if (fw) {
      fw.status = 'failed';
      fw.error = err.message;
      await saveWorkflow(fw);
    }
  });
  return w;
}

async function renderWorkflow(id) {
  const w = await getWorkflow(id);
  const dir = await workflowDir(id);
  await fs.mkdir(OUTPUT_DIR, { recursive: true });
  const basePath = path.join(OUTPUT_DIR, `${id}-base.mp4`);
  const finalPath = path.join(OUTPUT_DIR, `${id}.mp4`);

  // Ranking format precedence: workflow-level rankingTopic wins; otherwise fall
  // back to the channel's rankingFormat.topic (if enabled). Only Reddit-only
  // workflows ever use the ranking layout — mixed/Pexels keep bottom captions.
  const profile = w.profileId ? await getProfile(w.profileId) : null;
  const allReddit = (w.clips || []).every((c) => (c.type || 'reddit') === 'reddit');
  const rf = profile?.config?.rankingFormat;
  const channelTopic = rf?.enabled && rf?.topic?.trim() ? rf.topic.trim() : '';
  const effectiveTopic = w.rankingTopic?.trim() || channelTopic;
  const useRanking = allReddit && !!effectiveTopic;

  // Story scenes are already 1080x1920 with captions and audio baked in →
  // skip the per-clip normalize pass and just concatenate them.
  const skipNormalize = w.sourceMode === 'story';

  await renderCompilation({
    workflowDir: dir,
    clips: w.clips,
    outputPath: basePath,
    style: useRanking ? 'ranking' : 'caption',
    rankingTopic: useRanking ? effectiveTopic : '',
    skipNormalize,
  });
  const sfxList = await resolveSoundEffects(w.soundEffects);
  await mixSoundEffects({ basePath, sfxList, outputPath: finalPath });
  const fw = await getWorkflow(id);
  fw.status = 'done';
  fw.outputPathBase = basePath;
  fw.outputPath = finalPath;
  fw.soundEffectsApplied = true;
  fw.renderedAt = new Date().toISOString();
  await saveWorkflow(fw);
}

async function resolveSoundEffects(soundEffects) {
  const out = [];
  for (const s of soundEffects || []) {
    const sfx = await getSfx(s.sfxId);
    if (!sfx) continue;
    const filePath = sfxFilePath(sfx.filename);
    if (!filePath) continue;
    out.push({
      filePath,
      atSeconds: Number(s.atSeconds) || 0,
      volumeDb: Number(s.volumeDb) || 0,
    });
  }
  return out;
}

/**
 * Re-mix the current sound-effects list into the previously-rendered base.
 * Fast — only re-encodes audio.
 */
export async function applySoundEffects(id) {
  const w = await getWorkflow(id);
  if (!w) throw new Error('workflow not found');
  if (!w.outputPathBase) throw new Error('workflow has not been rendered yet');
  const finalPath = path.join(OUTPUT_DIR, `${id}.mp4`);
  const sfxList = await resolveSoundEffects(w.soundEffects);
  await mixSoundEffects({ basePath: w.outputPathBase, sfxList, outputPath: finalPath });
  return updateWorkflow(id, (w) => {
    w.outputPath = finalPath;
    w.soundEffectsApplied = true;
    w.renderedAt = new Date().toISOString();
    return w;
  });
}

function generatedDefaults(workflow) {
  const date = new Date(workflow.createdAt).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
  });
  const title = `🐱✨ Feel-Good Cats — ${date} 💕 #shorts`;
  const credits = workflow.clips
    .map((c, i) => `${i + 1}. ${c.caption} — ${c.url}`)
    .join('\n');
  const hashtags = [
    '#shorts', '#cats', '#cat', '#catshorts', '#catsofyoutube', '#catlovers',
    '#catvideos', '#catlife', '#funnycats', '#cutecats', '#kittens', '#kitten',
    '#cuteanimals', '#animals', '#feelgood', '#wholesome', '#wholesomecats',
    '#cute', '#funny', '#happiness', '#stressrelief', '#relaxing', '#mood',
    '#dailycats', '#caturday',
  ].join(' ');
  const description = [
    '🐱✨ 5 wholesome cat moments to brighten your day 💕',
    '',
    '🥹 Save this one for when you need a smile.',
    '👍 Like + subscribe if you love cats!',
    '',
    '📌 Original posts (all credit to the creators):',
    credits,
    '',
    hashtags,
  ].join('\n');
  const tags = [
    'shorts', 'cats', 'cat', 'catshorts', 'catsofyoutube', 'catlovers',
    'catvideos', 'catlife', 'funnycats', 'cutecats', 'kittens', 'kitten',
    'cuteanimals', 'animals', 'feelgood', 'wholesome', 'cute', 'funny',
    'happiness', 'stressrelief', 'relaxing', 'caturday',
  ];
  return { title, description, tags, privacyStatus: 'private' };
}

/**
 * Effective YouTube metadata = generated defaults overlaid with any user
 * overrides stored on the workflow.
 */
export function effectiveMetadata(workflow) {
  const def = generatedDefaults(workflow);
  const o = workflow.overrides || {};
  return {
    title: o.title ?? def.title,
    description: o.description ?? def.description,
    tags: Array.isArray(o.tags) && o.tags.length ? o.tags : def.tags,
    privacyStatus: o.privacyStatus ?? def.privacyStatus,
  };
}

export async function patchWorkflow(id, patch) {
  return updateWorkflow(id, (w) => {
    if (Array.isArray(patch.clips)) {
      for (const cp of patch.clips) {
        const c = w.clips.find((x) => x.index === cp.index);
        if (!c) continue;
        if (typeof cp.caption === 'string') {
          c.caption = cp.caption.slice(0, 200);
        }
      }
    }
    if (patch.overrides && typeof patch.overrides === 'object') {
      const o = (w.overrides = w.overrides || {});
      const p = patch.overrides;
      if (typeof p.title === 'string') o.title = p.title.slice(0, 100);
      if (typeof p.description === 'string') o.description = p.description.slice(0, 5000);
      if (Array.isArray(p.tags)) o.tags = p.tags.map(String).slice(0, 30);
      if (['private', 'unlisted', 'public'].includes(p.privacyStatus)) {
        o.privacyStatus = p.privacyStatus;
      }
    }
    if (typeof patch.profileId === 'string' || patch.profileId === null) {
      w.profileId = patch.profileId || null;
    }
    if (typeof patch.rankingTopic === 'string') {
      w.rankingTopic = patch.rankingTopic.slice(0, 60).trim();
    }
    if (patch.storyContext && typeof patch.storyContext === 'object') {
      const cur = w.storyContext || {};
      w.storyContext = {
        style: String(patch.storyContext.style ?? cur.style ?? '').slice(0, 400).trim(),
        character: String(patch.storyContext.character ?? cur.character ?? '').slice(0, 400).trim(),
        qualityHints: String(patch.storyContext.qualityHints ?? cur.qualityHints ?? '')
          .slice(0, 300)
          .trim(),
      };
    }
    if (Array.isArray(patch.storyScenes)) {
      w.storyScenes = patch.storyScenes.map((s) => ({
        imagePrompt: String(s.imagePrompt || '').slice(0, 500).trim(),
        composedPrompt: String(s.composedPrompt || '').slice(0, 1000).trim(),
        narration: String(s.narration || '').slice(0, 600).trim(),
        durationSec: Math.max(2, Math.min(15, Number(s.durationSec) || 5)),
      }));
    }
    if (patch.voiceSettings && typeof patch.voiceSettings === 'object') {
      w.voiceSettings = w.voiceSettings || { voice: null, speed: null };
      if (typeof patch.voiceSettings.voice === 'string') {
        w.voiceSettings.voice = patch.voiceSettings.voice.trim() || null;
      } else if (patch.voiceSettings.voice === null) {
        w.voiceSettings.voice = null;
      }
      if (typeof patch.voiceSettings.speed === 'number') {
        w.voiceSettings.speed = Math.max(0.5, Math.min(2.0, patch.voiceSettings.speed));
      } else if (patch.voiceSettings.speed === null) {
        w.voiceSettings.speed = null;
      }
    }
    if (Array.isArray(patch.soundEffects)) {
      w.soundEffects = patch.soundEffects
        .map((s) => ({
          sfxId: String(s.sfxId || ''),
          atSeconds: Math.max(0, Number(s.atSeconds) || 0),
          volumeDb: Math.max(-30, Math.min(12, Number(s.volumeDb) || 0)),
        }))
        .filter((s) => s.sfxId);
      w.soundEffectsApplied = false;
    }
    return w;
  });
}

export async function uploadWorkflow(id) {
  const w = await getWorkflow(id);
  if (!w) throw new Error('not found');
  if (w.status !== 'done' || !w.outputPath) throw new Error('not rendered yet');
  if (w.youtube?.videoId) throw new Error('already uploaded');

  await updateWorkflow(id, (w) => {
    w.youtube = { status: 'uploading' };
    return w;
  });

  let profileId = w.profileId;
  if (!profileId) {
    const profiles = await listProfiles();
    if (profiles.length !== 1) {
      throw new Error('Pick a YouTube profile for this workflow before uploading');
    }
    profileId = profiles[0].id;
  }

  try {
    const meta = effectiveMetadata(w);
    const result = await uploadShort({ profileId, filePath: w.outputPath, ...meta });
    return updateWorkflow(id, (w) => {
      w.youtube = {
        status: 'uploaded',
        ...result,
        uploadedAt: new Date().toISOString(),
        title: meta.title,
        profileId,
      };
      return w;
    });
  } catch (err) {
    await updateWorkflow(id, (w) => {
      w.youtube = { status: 'failed', error: err.message };
      return w;
    });
    throw err;
  }
}

/**
 * Re-run the prepare step on a workflow whose initial preparation failed
 * (typically because an external dependency wasn't ready — Reddit rate limit,
 * Draw Things not running, etc.). Clears the existing partial output and
 * starts over.
 */
export async function retryWorkflow(id) {
  const w = await getWorkflow(id);
  if (!w) throw new Error('not found');
  if (w.status !== 'failed') {
    throw new Error(`Cannot retry workflow in ${w.status} state`);
  }
  await updateWorkflow(id, (w) => {
    w.status = 'scraping';
    w.error = null;
    w.clips = [];
    w.candidates = w.sourceMode === 'manual' ? w.candidates : [];
    return w;
  });
  prepareWorkflow(id).catch(async (err) => {
    console.error(`[workflow ${id}] retry failed:`, err);
    await updateWorkflow(id, (w) => {
      w.status = 'failed';
      w.error = err.message;
      return w;
    });
  });
  return getWorkflow(id);
}

/**
 * Re-run the render pipeline on an already-done workflow. Picks up the latest
 * captions, clip order, ranking topic, and channel settings. Files are
 * overwritten in place; SFX get re-applied as part of the new render.
 */
export async function rerenderWorkflow(id) {
  const w = await getWorkflow(id);
  if (!w) throw new Error('not found');
  if (w.status !== 'done') throw new Error('workflow is not in a re-renderable state');
  if ((w.clips || []).length < 5) throw new Error('missing clips');

  await updateWorkflow(id, (w) => {
    w.status = 'rendering';
    w.error = null;
    return w;
  });

  renderWorkflow(id).catch(async (err) => {
    console.error(`[workflow ${id}] re-render failed:`, err);
    await updateWorkflow(id, (w) => {
      w.status = 'failed';
      w.error = err.message;
      return w;
    });
  });

  return getWorkflow(id);
}

/**
 * Wipe all per-scene caches (images, narration, scene mp4s, captions) and
 * re-run the asset generation from the current script + voice settings.
 * Used after the user edits the script and wants a clean re-roll.
 */
export async function regenerateStoryAssets(id) {
  const w = await getWorkflow(id);
  if (!w) throw new Error('not found');
  if (w.sourceMode !== 'story') throw new Error('not a story workflow');
  if (w.status === 'scraping' || w.status === 'rendering') {
    throw new Error(`workflow is currently ${w.status}; wait for it to finish`);
  }
  if (!w.storyScenes?.length) throw new Error('no scenes — generate script first');

  const dir = await workflowDir(id);
  const entries = await fs.readdir(dir).catch(() => []);
  for (const f of entries) {
    if (/^(scene-|clip-|thumb-|caption-|ranking-)/.test(f) || /-w\d+\.txt$/.test(f)) {
      await fs.rm(path.join(dir, f), { force: true }).catch(() => {});
    }
  }

  const wasDone = w.status === 'done';
  await updateWorkflow(id, (w) => {
    w.status = 'scraping';
    w.error = null;
    w.clips = [];
    w.soundEffectsApplied = false;
    return w;
  });

  (async () => {
    await generateStoryAssets(id, dir);
    if (wasDone) {
      await updateWorkflow(id, (w) => {
        w.status = 'rendering';
        return w;
      });
      await renderWorkflow(id);
    }
  })().catch(async (err) => {
    console.error(`[workflow ${id}] regenerate-assets failed:`, err);
    await updateWorkflow(id, (w) => {
      w.status = 'failed';
      w.error = err.message;
      w.progress = null;
      return w;
    });
  });

  return getWorkflow(id);
}

/**
 * Trigger the image + TTS + scene rendering phase for a story workflow whose
 * script has been generated (and possibly edited). Async — returns immediately.
 */
export async function startStoryGeneration(id) {
  const w = await getWorkflow(id);
  if (!w) throw new Error('not found');
  if (w.sourceMode !== 'story') throw new Error('not a story workflow');
  if (w.status !== 'script-ready' && w.status !== 'failed') {
    throw new Error(`Cannot start generation from status ${w.status}`);
  }
  if (!w.storyScenes?.length) throw new Error('no scenes — regenerate script first');

  await updateWorkflow(id, (w) => {
    w.status = 'scraping';
    w.error = null;
    return w;
  });
  const dir = await workflowDir(id);
  generateStoryAssets(id, dir).catch(async (err) => {
    console.error(`[workflow ${id}] story asset gen failed:`, err);
    await updateWorkflow(id, (w) => {
      w.status = 'failed';
      w.error = err.message;
      w.progress = null;
      return w;
    });
  });
  return getWorkflow(id);
}

/**
 * Re-run Gemini to derive fresh composedPrompts from the current style,
 * character, and per-scene imagePrompt fields. Used when the user has been
 * editing components and wants the SDXL-optimized prompts refreshed.
 */
export async function rebuildStoryPrompts(id) {
  const w = await getWorkflow(id);
  if (!w) throw new Error('not found');
  if (w.sourceMode !== 'story') throw new Error('not a story workflow');
  if (!w.storyScenes?.length) throw new Error('no scenes — generate script first');

  const modelName = await getCurrentModel().catch(() => null);
  const composed = await rebuildComposedPrompts({
    style: w.storyContext?.style || '',
    character: w.storyContext?.character || '',
    scenes: w.storyScenes,
    modelName,
  });
  return updateWorkflow(id, (w) => {
    w.storyScenes = w.storyScenes.map((s, i) => ({
      ...s,
      composedPrompt: composed[i] || s.composedPrompt || '',
    }));
    return w;
  });
}

/**
 * Re-roll one story scene's image. If the workflow was already rendered
 * (status='done'), the final mp4 is automatically re-rendered afterwards so
 * the new scene flows through to the file the user downloads / uploads.
 */
export async function regenerateStorySceneImage(id, sceneIndex) {
  const w = await getWorkflow(id);
  if (!w) throw new Error('not found');
  if (w.sourceMode !== 'story') throw new Error('regen only works for story workflows');
  if (
    typeof sceneIndex !== 'number' ||
    sceneIndex < 0 ||
    sceneIndex >= (w.storyScenes?.length || 0)
  ) {
    throw new Error('invalid sceneIndex');
  }

  // Regen can run alongside the main asset-generation loop. The main loop
  // generates scenes it doesn't already have on disk and skips cached ones,
  // so as long as we don't touch a scene the main loop is currently in the
  // middle of, we're safe. Draw Things itself serialises requests, so even
  // simultaneous calls just queue.
  const wasDone = w.status === 'done';
  const isAlreadyBusy = w.status === 'scraping' || w.status === 'rendering';

  if (!isAlreadyBusy) {
    await updateWorkflow(id, (w) => {
      w.status = 'scraping';
      w.error = null;
      return w;
    });
  }

  (async () => {
    const dir = await workflowDir(id);
    await regenerateSceneImage(id, sceneIndex, dir);
    if (isAlreadyBusy) {
      // Main flow owns the status; leave it. Its next progress update will
      // overwrite our scene-regen progress label.
      return;
    }
    if (wasDone) {
      await updateWorkflow(id, (w) => {
        w.status = 'rendering';
        return w;
      });
      await renderWorkflow(id);
    } else {
      await updateWorkflow(id, (w) => {
        w.status = 'ready';
        w.progress = null;
        return w;
      });
    }
  })().catch(async (err) => {
    console.error(`[workflow ${id}] scene ${sceneIndex} regen failed:`, err);
    if (isAlreadyBusy) return; // don't clobber main flow on regen failure
    await updateWorkflow(id, (w) => {
      w.status = 'failed';
      w.error = err.message;
      w.progress = null;
      return w;
    });
  });

  return getWorkflow(id);
}

/**
 * Re-render a single scene's mp4 (ffmpeg + parallax only). Cheap — no image
 * gen, no TTS. Each call gets fresh random parallax motion because
 * depth_parallax.py randomizes per run.
 */
export async function rerenderStorySceneVideo(id, sceneIndex) {
  const w = await getWorkflow(id);
  if (!w) throw new Error('not found');
  if (w.sourceMode !== 'story') throw new Error('only valid for story workflows');
  if (
    typeof sceneIndex !== 'number' ||
    sceneIndex < 0 ||
    sceneIndex >= (w.storyScenes?.length || 0)
  ) {
    throw new Error('invalid sceneIndex');
  }

  const wasDone = w.status === 'done';
  const isAlreadyBusy = w.status === 'scraping' || w.status === 'rendering';

  if (!isAlreadyBusy) {
    await updateWorkflow(id, (w) => {
      w.status = 'rendering';
      w.error = null;
      return w;
    });
  }

  (async () => {
    const dir = await workflowDir(id);
    await rerenderSceneVideo(id, sceneIndex, dir);
    if (isAlreadyBusy) return;
    if (wasDone) {
      await renderWorkflow(id);
    } else {
      await updateWorkflow(id, (w) => {
        w.status = 'ready';
        w.progress = null;
        return w;
      });
    }
  })().catch(async (err) => {
    console.error(`[workflow ${id}] scene ${sceneIndex} video re-render failed:`, err);
    if (isAlreadyBusy) return;
    await updateWorkflow(id, (w) => {
      w.status = 'failed';
      w.error = err.message;
      w.progress = null;
      return w;
    });
  });

  return getWorkflow(id);
}

export async function rejectWorkflow(id) {
  const w = await getWorkflow(id);
  if (!w) return;
  const dir = path.join(WORKFLOWS_DIR, id);
  await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  if (w.outputPath) await fs.rm(w.outputPath, { force: true }).catch(() => {});
  await deleteWorkflow(id);
}

/**
 * On server boot, mark any workflows that were mid-prepare or mid-render as
 * failed. Async work doesn't survive a process restart, so without this they'd
 * stay stuck in 'scraping'/'rendering' indefinitely and the Retry button
 * wouldn't show.
 */
export async function recoverOrphanedWorkflows() {
  const all = await listWorkflows();
  let touched = 0;
  for (const w of all) {
    if (w.status === 'scraping' || w.status === 'rendering') {
      await updateWorkflow(w.id, (wf) => {
        wf.status = 'failed';
        wf.error = `Interrupted (was ${w.status}). Click Retry to start over.`;
        wf.progress = null;
        return wf;
      });
      touched++;
    }
  }
  if (touched > 0) console.log(`[recover] marked ${touched} interrupted workflow(s) as failed`);
}

export { listWorkflows, getWorkflow };
