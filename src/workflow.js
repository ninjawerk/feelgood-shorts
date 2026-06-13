import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { gatherCandidates } from './sources/index.js';
import { downloadCandidate, probe } from './downloader.js';
import { generateCaptions, derivePexelsQuery } from './captioner.js';
import {
  makeThumbnail,
  renderCompilation,
  compileStoryFinal,
  mixSoundEffects,
  mixBackgroundMusic,
} from './ffmpeg.js';
import { getSfx, sfxFilePath } from './sfx.js';
import { getWorkflow, listWorkflows, saveWorkflow, updateWorkflow, deleteWorkflow } from './store.js';
import { uploadShort, postFirstComment } from './youtube.js';
import { listProfiles, getProfile } from './profiles.js';
import { getUsedSet, markUsed } from './used-urls.js';
import {
  prepareStoryScript,
  generateStoryAssets,
  regenerateSceneImage,
  rerenderSceneVideo,
  rerenderAudio,
  animateScene,
  generateSceneVariants,
  pickSceneVariant,
  generateAllSceneVariants,
  renderAllPickedSceneClips,
  upgradePickedVariants,
} from './story.js';
import {
  rebuildComposedPrompts,
  rewriteImagePrompts,
  optimizeSDXLPrompts,
} from './script-provider.js';
import { buildComposedPrompt } from './prompt-builder.js';
import { createTimelineLog, renderTimelineHtml } from './timeline.js';
import { FREI0R_BY_ID } from './frei0r-registry.js';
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
 *
 * Throttled to ~3 writes/sec per workflow because ffmpeg progress fires
 * once per second per encode and we don't want to rewrite the entire
 * workflows.json on every tick when the actual change is tiny. The
 * throttle still always lets through label changes and the terminal
 * null/100% so transitions are visible.
 */
const _progressLast = new Map(); // id -> { ts, label, percent }
export function setProgress(id, label, percent) {
  if (label !== null) {
    const last = _progressLast.get(id);
    const now = Date.now();
    if (
      last &&
      last.label === label &&
      Math.abs(last.percent - percent) < 0.5 &&
      now - last.ts < 333
    ) {
      return Promise.resolve(); // skip — too soon, nothing materially changed
    }
    _progressLast.set(id, { ts: now, label, percent });
  } else {
    _progressLast.delete(id);
  }
  return updateWorkflow(id, (w) => {
    w.progress = label === null ? null : { label, percent: Math.max(0, Math.min(100, percent)) };
    return w;
  });
}

export async function createWorkflow({
  profileId,
  prompt,
  manualCandidates,
  sourceMode,
  videoMode,
} = {}) {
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
  // Short vs long-form output. Defaults to 'short' for backward compat with
  // every workflow created before this field existed.
  const vMode = videoMode === 'long' ? 'long' : 'short';

  // Per-profile long-form narrator voice override + content tone.
  //   - Bloom = sleep-tier (calm, slow, sleep contract). Default for new
  //     channels. Falls through to ELEVENLABS_LONG_VOICE_ID.
  //   - Stories of Reckoning = active/thriller tone for finance disasters.
  //     Cold-open hooks, dramatic narration, captions on, music swells.
  //     Different narrator voice + different script-writing prompt.
  // Add new channels to PROFILE_LONG_FORM_CONFIG below.
  const PROFILE_LONG_FORM_CONFIG = {
    '9cab6dd7-42ab-48fc-bbdd-e4dcc117572a': {
      voice: 'lcTLi9xWPS1iGUE7JXQO',
      tone: 'active', // Stories of Reckoning
    },
    'd3318373-43cb-4a2c-a4f5-2bea6eafdd21': {
      voice: 'MFZUKuGQUsGJPQjTS4wC',
      tone: 'sleep', // Bloom
    },
  };
  const profileCfg = PROFILE_LONG_FORM_CONFIG[resolvedProfileId];
  const initialVoice =
    vMode === 'long' && profileCfg?.voice ? profileCfg.voice : null;
  // contentTone branches script + render + caption + music behavior.
  // 'active' = exciting/suspense/cinematic. 'sleep' = calm/atmospheric.
  // Only meaningful for long-form; Shorts always behave as their format
  // expects (punchy by default).
  const contentTone = vMode === 'long' ? (profileCfg?.tone || 'sleep') : 'short';

  // Long-form workflows ship with a default music track + a tone-aware
  // volume curve so the Music stage isn't empty by default.
  //   - sleep tone: flat ~-25 dB with soft fade in/out (sleep contract)
  //   - active tone: bolder bed (~-18 dB), slight pulse, no extreme
  //     fades — keeps the listener leaning forward. User can still upload
  //     a different track per-workflow.
  const LONG_SLEEP_MUSIC_PATH = path.resolve(
    'data/music/leberch-soundscape.mp3'
  );
  const LONG_ACTIVE_MUSIC_PATH = path.resolve(
    'data/music/reckoning-suspense.mp3'
  );
  let defaultBackgroundMusic = null;
  if (vMode === 'long') {
    if (contentTone === 'active') {
      defaultBackgroundMusic = {
        path: LONG_ACTIVE_MUSIC_PATH,
        curve: [
          { t: 0, db: -40 },
          { t: 4, db: -18 },   // quick fade in
          { t: 705, db: -18 }, // hold louder than sleep tier
          { t: 720, db: -28 }, // short fade out (not to silence)
        ],
        loop: true,
        offsetSec: 0,
      };
    } else {
      // sleep-tier (Bloom default)
      defaultBackgroundMusic = {
        path: LONG_SLEEP_MUSIC_PATH,
        curve: [
          { t: 0, db: -50 },
          { t: 8, db: -25 },
          { t: 705, db: -25 },
          { t: 720, db: -50 },
        ],
        loop: true,
        offsetSec: 0,
      };
    }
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
    // Text / image overlays composited onto the video during compile.
    // Editable in the Polishing stage timeline. Phase 1 = text only.
    visualEffects: [],
    youtube: null,
    overrides: {},
    profileId: resolvedProfileId,
    prompt: (typeof prompt === 'string' ? prompt : '').slice(0, 1000),
    rankingTopic: '',
    sourceMode: mode,
    videoMode: vMode,
    contentTone,
    storyContext: null,
    voiceSettings: { voice: initialVoice, speed: null },
    backgroundMusic: defaultBackgroundMusic,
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
  if (w.status !== 'ready' && w.status !== 'variants-ready') {
    throw new Error(`status is ${w.status}`);
  }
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

  if (w.sourceMode === 'story') {
    // Story mode: render silent scene clips lazily here (per pick / re-roll
    // we only updated scene-N.png — never the clip). renderAllPickedSceneClips
    // detects stale clips by mtime and renders only what's needed.
    //
    // If the user opted to skip the full-quality upgrade, we use whatever
    // scene-N.png is on disk (the preview-quality variant). Saves ~3-5 min
    // per workflow at the cost of softer images. Per-workflow toggle.
    await renderAllPickedSceneClips(id, dir, {
      skipUpgrade: !!w.skipUpgradeToFull,
    });

    const wAfterClips = await getWorkflow(id);
    const sceneAssets = (wAfterClips.clips || [])
      .filter((c) => c.videoPath)
      .map((c) => {
        const scene = wAfterClips.storyScenes?.[c.index] || {};
        return {
          index: c.index,
          videoPath: c.videoPath,
          audioPath: path.join(dir, `scene-${c.index}.mp3`),
          narration: scene.narration || c.caption || '',
        };
      });
    // Timeline logger: passed through every compile stage so the final
    // timeline.html can show video / narration / room-tone / music / SFX /
    // captions tracks together. Story workflows only — legacy compilation
    // path doesn't generate a timeline.
    w._timeline = createTimelineLog({
      workflowId: id,
      videoMode: w.videoMode || 'short',
      contentTone: w.contentTone || 'sleep',
    });
    const compileResult = await compileStoryFinal({
      workflowDir: dir,
      scenes: sceneAssets,
      outputPath: basePath,
      onProgress: (label, percent) => setProgress(id, label, percent),
      videoMode: w.videoMode || 'short',
      contentTone: w.contentTone || 'sleep',
      timeline: w._timeline,
      visualEffects: w.visualEffects || [],
    });
    // Snapshot the per-scene clip durations that went INTO this compile.
    // Used by the Polishing timeline so scene boundaries stay aligned
    // with what's actually in the playing mp4 even if the user later
    // re-renders scenes without re-compiling.
    if (compileResult && Array.isArray(compileResult.compiledClipDurations)) {
      w.compiledClipDurations = compileResult.compiledClipDurations;
    }
    if (w._timeline) {
      for (const v of w.visualEffects || []) {
        w._timeline.add('visuals', {
          start: v.atSeconds,
          end: v.atSeconds + (v.durationSec || 3),
          label: (v.text || '').slice(0, 24),
          meta: { fontSize: v.fontSize, color: v.color, xPct: v.xPct, yPct: v.yPct, layer: v.layer },
        });
      }
    }
  } else {
    await renderCompilation({
      workflowDir: dir,
      clips: w.clips,
      outputPath: basePath,
      style: useRanking ? 'ranking' : 'caption',
      rankingTopic: useRanking ? effectiveTopic : '',
      skipNormalize: false,
    });
  }
  // Two-step audio mixdown: SFX first, then background music. We keep an
  // intermediate file so the music's piecewise volume envelope is applied
  // ONCE over the final SFX-mixed audio (otherwise the envelope would
  // drift relative to scene boundaries during SFX timing changes).
  // MINIMAL pipeline: skip SFX mixing entirely. The compile only
  // bakes narration + music + image. SFX are still saved in
  // workflow.soundEffects so the user can review them on the
  // Polishing timeline, but they don't end up in the compiled mp4.
  // Apply SFX in CapCut / DaVinci Resolve on the exported video.
  // STORY_FORCE_QUALITY=1 reinstates the full SFX mixing path.
  const forceQuality = String(process.env.STORY_FORCE_QUALITY || '').toLowerCase() === '1';
  const sfxList = forceQuality ? await resolveSoundEffects(w.soundEffects) : [];
  let preMusicPath = basePath;
  if (sfxList.length > 0) {
    preMusicPath = path.join(OUTPUT_DIR, `${id}-with-sfx.mp4`);
    await mixSoundEffects({ basePath, sfxList, outputPath: preMusicPath });
    if (w._timeline) {
      for (const sfx of sfxList) {
        const sfxDur = (await probe(sfx.filePath).catch(() => ({ duration: 1 }))).duration || 1;
        w._timeline.add('sfx', {
          start: sfx.atSeconds,
          end: sfx.atSeconds + sfxDur,
          label: path.basename(sfx.filePath).replace(/\.[^.]+$/, ''),
          meta: { volumeDb: sfx.volumeDb },
        });
      }
    }
  }
  const bgm = w.backgroundMusic;
  if (bgm?.path) {
    await mixBackgroundMusic({
      basePath: preMusicPath,
      musicPath: bgm.path,
      curve: bgm.curve || [],
      offsetSec: Number(bgm.offsetSec) || 0,
      loop: bgm.loop !== false,
      outputPath: finalPath,
    });
    if (w._timeline) {
      const finalDur = (await probe(finalPath).catch(() => ({ duration: w._timeline.durationSec }))).duration || w._timeline.durationSec;
      w._timeline.add('music', {
        start: Number(bgm.offsetSec) || 0,
        end: finalDur,
        label: path.basename(bgm.path),
        meta: {
          loop: bgm.loop !== false,
          curve: bgm.curve || [],
        },
      });
      // Annotate the envelope inflection points as zero-width markers so
      // the viewer sees WHERE the music ducks/swells happen.
      for (const pt of bgm.curve || []) {
        w._timeline.add('music', {
          start: pt.t,
          end: pt.t,
          label: `${pt.db.toFixed(0)} dB`,
          color: '#fb923c',
        });
      }
    }
  } else {
    // No music — preMusicPath becomes the final output.
    if (preMusicPath !== finalPath) {
      await fs.copyFile(preMusicPath, finalPath);
    } else {
      // No SFX either → copy basePath to finalPath
      await fs.copyFile(basePath, finalPath);
    }
  }

  // Write the timeline HTML next to the workflow dir so it's easy to find
  // alongside scene assets. Self-contained inline SVG — open in a browser.
  if (w._timeline) {
    try {
      const timelinePath = path.join(dir, 'timeline.html');
      const html = renderTimelineHtml(w._timeline);
      await fs.writeFile(timelinePath, html, 'utf8');
      console.log(`[workflow ${id}] timeline.html written to ${timelinePath}`);
    } catch (err) {
      console.warn(`[workflow ${id}] failed to write timeline.html: ${err.message}`);
    }
  }

  const fw = await getWorkflow(id);
  fw.status = 'done';
  fw.progress = null;
  fw.outputPathBase = basePath;
  fw.outputPath = finalPath;
  fw.soundEffectsApplied = true;
  fw.renderedAt = new Date().toISOString();
  fw.compiledAt = fw.renderedAt;
  // Persist the per-scene duration snapshot taken at compile time. The
  // Polishing timeline keys scene boundaries off this so the dashed lines
  // line up with what's actually in the playing mp4, regardless of later
  // re-narration or re-rendering on disk.
  if (w.compiledClipDurations) {
    fw.compiledClipDurations = w.compiledClipDurations;
  }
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
/**
 * Fast audio-only re-mix path. Reuses the persisted silent-with-VFX
 * baseline (`outputPathBase`) and re-applies the current SFX list +
 * background music + volume curve on top, without re-encoding any
 * video. Runs in ~10-30s instead of the 5-15min full recompile.
 *
 * Used for:
 *   - Polishing's "Apply SFX (re-mix only)" button (SFX-only changes)
 *   - Music stage's "Apply music" button (music + curve changes)
 *
 * Visual-effect changes (lightEffect, frei0r, tint, etc.) still need
 * a full recompile -- those are baked into outputPathBase itself.
 */
/**
 * Render a quick low-quality preview with ALL polishing effects baked
 * in (light overlays, color tints, vignettes, screen shake, frei0r,
 * atmospherics, SFX, music + curve, film grain, drift, captions).
 *
 * Separate from compileStoryFinal's "minimal" production output. The
 * compile step stays the fast image+narration+music pipeline; this
 * exists purely so the user can SEE what their polishing edits will
 * look like before exporting to CapCut or wherever.
 *
 * Output lands at data/output/<id>-preview.mp4 -- different file from
 * the production mp4, so triggering a preview never overwrites or
 * invalidates the final compile.
 */
export async function renderPolishPreview(id, { onProgress, sceneLimit } = {}) {
  const w = await getWorkflow(id);
  if (!w) throw new Error('workflow not found');
  if (w.sourceMode !== 'story') throw new Error('preview only valid for story workflows');
  const dir = await workflowDir(id);
  let clipsWithPaths = (w.clips || [])
    .filter((c) => c.videoPath)
    .map((c) => {
      const scene = w.storyScenes?.[c.index] || {};
      return {
        index: c.index,
        videoPath: c.videoPath,
        audioPath: path.join(dir, `scene-${c.index}.mp3`),
        narration: scene.narration || c.caption || '',
      };
    });
  if (clipsWithPaths.length === 0) {
    throw new Error('no compiled scene clips yet -- finish the Compile stage first, then preview');
  }
  // sceneLimit (e.g. 1 = first scene only) is used for fast iteration
  // during polishing. We slice the clip list AND filter visualEffects
  // to only those whose window overlaps the included scenes so we
  // don't waste time rendering effect clips that won't be visible.
  let visualEffects = w.visualEffects || [];
  if (Number.isInteger(sceneLimit) && sceneLimit > 0 && sceneLimit < clipsWithPaths.length) {
    clipsWithPaths = clipsWithPaths.slice(0, sceneLimit);
    // Compute the time range we'll actually render.
    const probes = await Promise.all(clipsWithPaths.map((c) => probe(c.videoPath).catch(() => ({ duration: 0 }))));
    const totalDur = probes.reduce((a, p) => a + (p.duration || 0), 0);
    visualEffects = visualEffects.filter((e) => {
      const start = Number(e.atSeconds) || 0;
      const end = start + (Number(e.durationSec) || 0);
      // Effect overlaps the included window iff its end is after 0 and
      // its start is before totalDur.
      return end > 0 && start < totalDur;
    });
  }
  // Use a different output filename when scene-limited so previews of
  // the first scene don't overwrite a full-length preview the user
  // already rendered.
  const suffix = (Number.isInteger(sceneLimit) && sceneLimit > 0 && sceneLimit < (w.clips || []).length)
    ? `-preview-s${sceneLimit}.mp4`
    : '-preview.mp4';
  const previewPath = path.join(OUTPUT_DIR, `${id}${suffix}`);
  const { renderParallelPreview } = await import('./preview.js');
  await renderParallelPreview({
    clipsWithPaths,
    visualEffects,
    workflowDir: dir,
    outputPath: previewPath,
    onProgress,
    mixSoundEffects,
    mixBackgroundMusic,
    resolveSoundEffects,
    workflow: w,
  });
  return {
    previewPath,
    previewUrl: `/output/${path.basename(previewPath)}?v=${Date.now()}`,
  };
}

export async function applySoundEffects(id) {
  const w = await getWorkflow(id);
  if (!w) throw new Error('workflow not found');
  if (!w.outputPathBase) throw new Error('workflow has not been rendered yet');
  const finalPath = path.join(OUTPUT_DIR, `${id}.mp4`);
  const sfxList = await resolveSoundEffects(w.soundEffects);
  const bgm = w.backgroundMusic;

  // Mirror the compile-time order: SFX over silent base → music over
  // SFX result. Keeps the music's volume envelope locked to scene
  // boundaries instead of drifting whenever SFX timings change.
  let preMusicPath = w.outputPathBase;
  if (sfxList.length > 0) {
    preMusicPath = path.join(OUTPUT_DIR, `${id}-with-sfx.mp4`);
    await mixSoundEffects({ basePath: w.outputPathBase, sfxList, outputPath: preMusicPath });
  }
  if (bgm?.path) {
    await mixBackgroundMusic({
      basePath: preMusicPath,
      musicPath: bgm.path,
      curve: bgm.curve || [],
      offsetSec: Number(bgm.offsetSec) || 0,
      loop: bgm.loop !== false,
      outputPath: finalPath,
    });
  } else if (preMusicPath !== finalPath) {
    // No music selected → the SFX-mixed file IS the final.
    await fs.copyFile(preMusicPath, finalPath);
  } else {
    // No SFX and no music — just copy the silent base.
    await fs.copyFile(w.outputPathBase, finalPath);
  }

  return updateWorkflow(id, (w) => {
    w.outputPath = finalPath;
    w.soundEffectsApplied = true;
    w.renderedAt = new Date().toISOString();
    return w;
  });
}

function generatedDefaults(workflow) {
  if (workflow.sourceMode === 'story') return storyDefaults(workflow);
  return catCompilationDefaults(workflow);
}

/**
 * YouTube metadata for story-mode shorts. Title + tags come from the
 * script (Claude/Gemini emits them), description is a short hook + CTA
 * + hashtags built from the tags.
 */
function storyDefaults(workflow) {
  const ctx = workflow.storyContext || {};
  const isLong = workflow.videoMode === 'long';
  const rawTitle = String(ctx.title || '').trim();
  // Fallback chain: storyContext.title → first-narration first-sentence →
  // user prompt first sentence → "Untitled story". For Shorts we suffix
  // '#shorts' so YT classifies it correctly; for long-form we leave the
  // title alone — YouTube doesn't want #shorts on documentary uploads.
  const baseTitle =
    rawTitle ||
    String(workflow.storyScenes?.[0]?.narration || '').split(/[.!?]/)[0].slice(0, 70).trim() ||
    String(workflow.prompt || '').split(/[.!?]/)[0].slice(0, 70).trim() ||
    'Untitled story';
  const title = isLong
    ? baseTitle.replace(/\s*#shorts\b/gi, '').trim()
    : (baseTitle.includes('#shorts') ? baseTitle : `${baseTitle} #shorts`);

  const tags = Array.isArray(ctx.tags) && ctx.tags.length
    ? ctx.tags.slice(0, 20).filter((t) => isLong ? !/^shorts?$/i.test(t) : true)
    : (isLong
        ? ['history', 'mystery', 'documentary', 'storytime', 'bedtime stories']
        : ['shorts', 'story', 'storytime', 'shortstory']);
  const hashtags = tags.map((t) => '#' + String(t).replace(/^#/, '').replace(/\s+/g, '')).join(' ');

  // Hook = the opening narration line (Claude already writes these to grab
  // attention in the first 2 seconds).
  const hook = String(workflow.storyScenes?.[0]?.narration || '').trim();
  const description = [
    hook,
    '',
    '✨ Save this one for later.',
    '👍 Like + subscribe for more stories like this.',
    '',
    hashtags,
  ]
    .filter(Boolean)
    .join('\n');

  // Default pinned first comment: invite a reply with a story-specific
  // question + a soft sub-pitch. The hook line is the opening narration —
  // it's the part the viewer just heard, so a question that responds to
  // it lands naturally. User can edit per-workflow before uploading.
  const firstComment = [
    hook ? `${hook}` : '',
    hook ? '' : '',
    'What would you have done? 👇',
    '',
    'New myth + history short every few days. Subscribe so the next one lands in your feed.',
  ]
    .filter((line) => line !== undefined && line !== null)
    .join('\n')
    .trim();

  // YouTube category. Shorts default = 15 (Pets & Animals, legacy from
  // the cat-compilation era). Long-form history content fits 27 (Education)
  // better — also boosts the algorithm's "informative" classification.
  const categoryId = isLong ? '27' : '15';

  return { title, description, tags, privacyStatus: 'private', firstComment, categoryId };
}

function catCompilationDefaults(workflow) {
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
    firstComment: o.firstComment ?? def.firstComment ?? '',
    categoryId: o.categoryId ?? def.categoryId ?? '15',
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
      // Pinned-first-comment auto-post text. YouTube caps comment length at
      // 10k; we cap at 1000 since these are short engagement hooks.
      if (typeof p.firstComment === 'string') {
        o.firstComment = p.firstComment.slice(0, 1000);
      }
    }
    if (typeof patch.profileId === 'string' || patch.profileId === null) {
      w.profileId = patch.profileId || null;
    }
    if (typeof patch.rankingTopic === 'string') {
      w.rankingTopic = patch.rankingTopic.slice(0, 60).trim();
    }
    // Skip the preview→full upgrade at compile time. When true, scene-N.png
    // is used as-is (whatever the picked variant produced). Default false
    // preserves the existing "always upgrade" behaviour.
    if (typeof patch.skipUpgradeToFull === 'boolean') {
      w.skipUpgradeToFull = patch.skipUpgradeToFull;
    }
    // User-chosen YouTube thumbnail: the scene index whose scene-N.png
    // gets uploaded as the custom thumbnail. Defaults to 0 (first scene).
    // Pass null to clear back to auto-pick.
    if (
      typeof patch.thumbnailSceneIdx === 'number' ||
      patch.thumbnailSceneIdx === null
    ) {
      w.thumbnailSceneIdx =
        patch.thumbnailSceneIdx === null
          ? null
          : Math.max(0, Math.floor(patch.thumbnailSceneIdx));
    }
    // Track whether cast / settings descriptions actually changed in this
    // patch. The client always sends storyContext (to avoid dropping
    // sibling fields), so a bare `patch.storyContext !== undefined` check
    // would fire on every save. We want a real diff so we can force-rebuild
    // composedPrompts when cast/setting descriptions move.
    let castOrSettingsChanged = false;
    if (patch.storyContext && typeof patch.storyContext === 'object') {
      const cur = w.storyContext || {};
      const normCastSetting = (arr) =>
        Array.isArray(arr)
          ? arr
              .filter((x) => x && (x.id || x.name))
              .map((x) => ({
                id: String(x.id || x.name).toLowerCase().replace(/[^a-z0-9-]+/g, '-').slice(0, 40),
                name: String(x.name || x.id || '').trim().slice(0, 60),
                description: String(x.description || '').trim().slice(0, 400),
              }))
          : null;
      const nextCast = normCastSetting(patch.storyContext.cast);
      const nextSettings = normCastSetting(patch.storyContext.settings);
      const sameList = (a, b) => JSON.stringify(a || []) === JSON.stringify(b || []);
      castOrSettingsChanged =
        (nextCast !== null && !sameList(nextCast, cur.cast)) ||
        (nextSettings !== null && !sameList(nextSettings, cur.settings));
      w.storyContext = {
        title: String(patch.storyContext.title ?? cur.title ?? '').slice(0, 100).trim(),
        tags: Array.isArray(patch.storyContext.tags)
          ? patch.storyContext.tags.map(String).slice(0, 20)
          : Array.isArray(cur.tags)
            ? cur.tags
            : [],
        style: String(patch.storyContext.style ?? cur.style ?? '').slice(0, 1500).trim(),
        character: String(patch.storyContext.character ?? cur.character ?? '').slice(0, 1500).trim(),
        qualityHints: String(patch.storyContext.qualityHints ?? cur.qualityHints ?? '')
          .slice(0, 300)
          .trim(),
        cast: nextCast !== null ? nextCast : (cur.cast || []),
        settings: nextSettings !== null ? nextSettings : (cur.settings || []),
      };
    }
    if (Array.isArray(patch.storyScenes)) {
      const prevScenes = w.storyScenes || [];
      w.storyScenes = patch.storyScenes.map((s, idx) => {
        const prev = prevScenes[idx] || {};
        const incomingComposed = String(s.composedPrompt || '').slice(0, 2000).trim();
        const incomingImagePrompt = String(s.imagePrompt || '').slice(0, 1000).trim();
        // The client now owns the "is this manual?" decision per scene —
        // it knows whether the user typed in the composedPrompt textarea
        // vs. just round-tripped the previously-rebuilt value. Server-side
        // auto-detection was fragile because stale client state would
        // round-trip as "different" and falsely flag the scene as manual.
        // Legacy workflows used a global `composedPromptsOptimized` flag —
        // honour that on first patch so we don't clobber Claude's rewrites.
        const legacyOptimised = !!w.composedPromptsOptimized;
        const manual =
          typeof s.composedPromptManual === 'boolean'
            ? s.composedPromptManual
            : !!prev.composedPromptManual || legacyOptimised;
        return {
        imagePrompt: incomingImagePrompt,
        composedPrompt: incomingComposed,
        composedPromptManual: manual,
        // Long-form sleep + active narrations regularly run 800-1200 chars
        // per scene (6-9 sentences). Old 600-char cap silently truncated
        // long-form scripts mid-sentence on any UI save. 3000 = plenty of
        // headroom even for the chattiest narrator.
        narration: String(s.narration || '').slice(0, 3000).trim(),
        mood: (() => {
          const allowed = ['neutral','tender','sad','tense','awe','excited','triumphant','hopeful'];
          const v = String(s.mood || prev.mood || 'neutral').toLowerCase().trim();
          return allowed.includes(v) ? v : 'neutral';
        })(),
        durationSec: Math.max(2, Math.min(15, Number(s.durationSec) || 5)),
        // Per-scene parallax animation config. null/undefined means
        // "use workflow.animationDefaults". Custom shape carries the full
        // per-axis camera path; preset shape just names a movement +
        // intensity bucket.
        animation: (() => {
          const a = s.animation;
          if (!a || typeof a !== 'object') return prevScenes[idx]?.animation || null;
          const ALLOWED_MOVEMENT = new Set([
            'dolly-in', 'dolly-out', 'pan-left', 'pan-right',
            'tilt-up', 'tilt-down', 'orbit',
          ]);
          const ALLOWED_PRESET = new Set(['subtle', 'medium', 'dramatic', 'custom']);
          const ALLOWED_TYPE = new Set(['parallax3d', 'classic', 'none']);
          const out = {
            type: ALLOWED_TYPE.has(a.type) ? a.type : 'parallax3d',
            movement: ALLOWED_MOVEMENT.has(a.movement) ? a.movement : 'dolly-in',
            preset: ALLOWED_PRESET.has(a.preset) ? a.preset : 'subtle',
            durationSec:
              a.durationSec === null
                ? null
                : Math.max(1, Math.min(15, Number(a.durationSec) || 4)),
          };
          if (out.preset === 'custom' && a.custom && typeof a.custom === 'object') {
            const c = a.custom;
            const clamp = (v, lo, hi, def) => Math.max(lo, Math.min(hi, Number(v) ?? def));
            out.custom = {
              startX: clamp(c.startX, -1, 1, 0),
              startY: clamp(c.startY, -1, 1, 0),
              startZ: clamp(c.startZ, -1, 1, 0.05),
              endX:   clamp(c.endX,   -1, 1, 0),
              endY:   clamp(c.endY,   -1, 1, 0),
              endZ:   clamp(c.endZ,   -1, 1, 0),
              strength: clamp(c.strength, 0, 2, 1),
              easing: ['linear','ease-in','ease-out','ease-in-out'].includes(c.easing)
                ? c.easing : 'ease-in-out',
            };
          }
          return out;
        })(),
        cast: Array.isArray(s.cast)
          ? s.cast
              .filter((r) => r && (typeof r === 'string' || r.id))
              .map((r) =>
                typeof r === 'string'
                  ? { id: String(r).trim().slice(0, 40) }
                  : {
                      id: String(r.id || '').trim().slice(0, 40),
                      state: r.state ? String(r.state).trim().slice(0, 200) : undefined,
                    }
              )
              .filter((r) => r.id)
          : [],
        setting: typeof s.setting === 'string'
          ? s.setting.trim().slice(0, 40)
          : (s.setting?.id || ''),
        // Preserve server-only fields the client doesn't round-trip.
        imageBuiltFromPrompt:
          s.imageBuiltFromPrompt || prevScenes[idx]?.imageBuiltFromPrompt || undefined,
        variants: Array.isArray(s.variants)
          ? s.variants
          : prevScenes[idx]?.variants || [],
        pickedAt: s.pickedAt || prevScenes[idx]?.pickedAt || undefined,
        pickedVariantIdx:
          typeof s.pickedVariantIdx === 'number'
            ? s.pickedVariantIdx
            : prevScenes[idx]?.pickedVariantIdx ?? undefined,
        // PRESERVE server-managed image quality marker. Without this every
        // PATCH (re-narrate, scene edit, etc.) silently wipes the flag and
        // the Review stage flips already-full scenes back to "needs upgrade".
        imageQuality:
          s.imageQuality === 'full' || s.imageQuality === 'preview'
            ? s.imageQuality
            : prevScenes[idx]?.imageQuality,
        };
      });
    }
    // Workflow-wide parallax animation default. Per-scene `animation` field
    // (above) can override; if a scene's animation is null/undefined, this
    // default applies. Same shape as the per-scene field.
    if (patch.animationDefaults && typeof patch.animationDefaults === 'object') {
      const a = patch.animationDefaults;
      const ALLOWED_MOVEMENT = new Set([
        'dolly-in', 'dolly-out', 'pan-left', 'pan-right',
        'tilt-up', 'tilt-down', 'orbit',
      ]);
      const ALLOWED_PRESET = new Set(['subtle', 'medium', 'dramatic']);
      const ALLOWED_TYPE = new Set(['parallax3d', 'classic', 'none']);
      w.animationDefaults = {
        type: ALLOWED_TYPE.has(a.type) ? a.type : 'parallax3d',
        movement: ALLOWED_MOVEMENT.has(a.movement) ? a.movement : 'dolly-in',
        preset: ALLOWED_PRESET.has(a.preset) ? a.preset : 'subtle',
        durationSec:
          a.durationSec === null
            ? null
            : Math.max(1, Math.min(15, Number(a.durationSec) || 4)),
      };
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
          // layer is purely a UI organisation field — audio mix plays all
          // SFX simultaneously regardless. 0-7 covers the practical max
          // (8 stacked layers is already extreme for a short).
          layer: Math.max(0, Math.min(7, Math.round(Number(s.layer) || 0))),
        }))
        .filter((s) => s.sfxId);
      w.soundEffectsApplied = false;
    }
    if (Array.isArray(patch.visualEffects)) {
      // Phase 1: text overlays. Phase 3: lightEffect (animated lighting
      // applied to a region of a specific scene). Both stored in this
      // array; the renderer dispatches on `type` at compile.
      // Position-style fields are percentages of the output frame so
      // the same overlay sits in the same relative spot for Shorts
      // (1080×1920) and long-form (3840×2160).
      const VALID_PATTERNS = new Set([
        'steady', 'breathe', 'pulse', 'candle', 'crt',
        'fluorescent-stutter', 'lightning',
      ]);
      w.visualEffects = patch.visualEffects
        .map((v, i) => {
          const type = String(v.type || 'text').toLowerCase();
          const baseId = String(v.id || `vfx-${Date.now().toString(36)}-${i}`);
          const atSeconds = Math.max(0, Number(v.atSeconds) || 0);
          const layer = Math.max(0, Math.min(7, Math.round(Number(v.layer) || 0)));
          if (type === 'text') {
            const text = String(v.text || '').slice(0, 200);
            if (!text.trim()) return null;
            return {
              id: baseId,
              type,
              atSeconds,
              durationSec: Math.max(0.3, Math.min(600, Number(v.durationSec) || 3)),
              text,
              fontSize: Math.max(16, Math.min(300, Math.round(Number(v.fontSize) || 64))),
              xPct: Math.max(0, Math.min(1, Number(v.xPct) ?? 0.5)),
              yPct: Math.max(0, Math.min(1, Number(v.yPct) ?? 0.75)),
              color: /^#[0-9a-fA-F]{6}$/.test(String(v.color || ''))
                ? String(v.color)
                : '#ffffff',
              fontWeight: v.fontWeight === 'bold' ? 'bold' : 'normal',
              bg: !!v.bg,
              layer,
            };
          }
          if (type === 'lighteffect') {
            // Animated lighting overlay on a region of a target scene.
            // Glow PNG is generated by /light-effect/render-glow and the
            // resulting filename is stored here. Mask coords are kept so
            // the user can regenerate the glow after editing.
            //
            // Mask shape can be EITHER a rectangle (maskRect) OR an
            // arbitrary polygon (maskPolygon: array of {xPct, yPct}).
            // When polygon points are present, the server uses a
            // client-rendered alpha PNG (maskImagePath) as the mask;
            // the rect is kept as a fallback / bounding-box reference.
            const targetSceneIdx = Math.max(0, Math.min(99, Math.round(Number(v.targetSceneIdx) || 0)));
            const mask = (v.maskRect && typeof v.maskRect === 'object') ? v.maskRect : {};
            const rawPoly = Array.isArray(v.maskPolygon) ? v.maskPolygon : [];
            const maskPolygon = rawPoly
              .map((p) => ({
                xPct: Math.max(0, Math.min(1, Number(p?.xPct) || 0)),
                yPct: Math.max(0, Math.min(1, Number(p?.yPct) || 0)),
              }))
              .slice(0, 64); // sanity cap — 64 vertices is more than enough
            return {
              id: baseId,
              type: 'lightEffect',
              atSeconds,
              // Cap at 10 minutes -- long-form videos can have scenes
              // 60-120s+ and the user may want a single light to cover
              // the whole scene. 30s was too tight and silently clipped.
              durationSec: Math.max(0.3, Math.min(600, Number(v.durationSec) || 3)),
              targetSceneIdx,
              maskRect: {
                xPct: Math.max(0, Math.min(1, Number(mask.xPct) ?? 0.4)),
                yPct: Math.max(0, Math.min(1, Number(mask.yPct) ?? 0.4)),
                wPct: Math.max(0.01, Math.min(1, Number(mask.wPct) ?? 0.2)),
                hPct: Math.max(0.01, Math.min(1, Number(mask.hPct) ?? 0.2)),
              },
              maskPolygon: maskPolygon.length >= 3 ? maskPolygon : [],
              maskImagePath: String(v.maskImagePath || ''), // sidecar PNG for polygon masks
              feather: Math.max(0, Math.min(150, Math.round(Number(v.feather) || 24))),
              brightness: Math.max(-0.3, Math.min(1.0, Number(v.brightness) ?? 0.35)),
              saturation: Math.max(0, Math.min(2.5, Number(v.saturation) ?? 1.25)),
              warmth: Math.max(-1, Math.min(1, Number(v.warmth) ?? 0)),
              spill: Math.max(0, Math.min(1, Number(v.spill) ?? 0.3)),
              pattern: VALID_PATTERNS.has(String(v.pattern || '').toLowerCase())
                ? String(v.pattern).toLowerCase()
                : 'breathe',
              intensity: Math.max(0, Math.min(1.5, Number(v.intensity) ?? 1.0)),
              speed: Math.max(0.2, Math.min(3, Number(v.speed) ?? 1)),
              glowImagePath: String(v.glowImagePath || ''), // set by /render-glow
              layer,
            };
          }
          // ─── COLOR TINT (region) ───────────────────────────────
          // Push a masked region toward a target hue. Same brush UX
          // as lightEffect. Persists the mask PNG for compile.
          if (type === 'colortint') {
            const mask = (v.maskRect && typeof v.maskRect === 'object') ? v.maskRect : {};
            return {
              id: baseId,
              type: 'colorTint',
              atSeconds,
              durationSec: Math.max(0.3, Math.min(600, Number(v.durationSec) || 3)),
              targetSceneIdx: Math.max(0, Math.min(99, Math.round(Number(v.targetSceneIdx) || 0))),
              maskRect: {
                xPct: Math.max(0, Math.min(1, Number(mask.xPct) ?? 0.4)),
                yPct: Math.max(0, Math.min(1, Number(mask.yPct) ?? 0.4)),
                wPct: Math.max(0.01, Math.min(1, Number(mask.wPct) ?? 0.2)),
                hPct: Math.max(0.01, Math.min(1, Number(mask.hPct) ?? 0.2)),
              },
              maskImagePath: String(v.maskImagePath || ''),
              feather: Math.max(0, Math.min(150, Math.round(Number(v.feather) || 24))),
              hue: Math.max(-180, Math.min(180, Number(v.hue) ?? 0)),
              satBoost: Math.max(-1, Math.min(1, Number(v.satBoost) ?? 0.3)),
              pattern: VALID_PATTERNS.has(String(v.pattern || '').toLowerCase())
                ? String(v.pattern).toLowerCase()
                : 'steady',
              intensity: Math.max(0, Math.min(1.5, Number(v.intensity) ?? 1.0)),
              speed: Math.max(0.2, Math.min(3, Number(v.speed) ?? 1)),
              tintImagePath: String(v.tintImagePath || ''),
              layer,
            };
          }
          // ─── SELECTIVE DESATURATE (region) ─────────────────────
          // Region stays color; everything outside drains to grey.
          // Famous "red coat in Schindler's List" effect.
          if (type === 'selectivedesaturate') {
            const mask = (v.maskRect && typeof v.maskRect === 'object') ? v.maskRect : {};
            return {
              id: baseId,
              type: 'selectiveDesaturate',
              atSeconds,
              durationSec: Math.max(0.3, Math.min(600, Number(v.durationSec) || 3)),
              targetSceneIdx: Math.max(0, Math.min(99, Math.round(Number(v.targetSceneIdx) || 0))),
              maskRect: {
                xPct: Math.max(0, Math.min(1, Number(mask.xPct) ?? 0.4)),
                yPct: Math.max(0, Math.min(1, Number(mask.yPct) ?? 0.4)),
                wPct: Math.max(0.01, Math.min(1, Number(mask.wPct) ?? 0.2)),
                hPct: Math.max(0.01, Math.min(1, Number(mask.hPct) ?? 0.2)),
              },
              maskImagePath: String(v.maskImagePath || ''),
              feather: Math.max(0, Math.min(150, Math.round(Number(v.feather) || 24))),
              // 0.0 = no desaturation (no-op), 1.0 = outside is fully greyscale
              amount: Math.max(0, Math.min(1, Number(v.amount) ?? 1.0)),
              pattern: VALID_PATTERNS.has(String(v.pattern || '').toLowerCase())
                ? String(v.pattern).toLowerCase()
                : 'steady',
              intensity: Math.max(0, Math.min(1.5, Number(v.intensity) ?? 1.0)),
              speed: Math.max(0.2, Math.min(3, Number(v.speed) ?? 1)),
              desatImagePath: String(v.desatImagePath || ''),
              layer,
            };
          }
          // ─── VIGNETTE (full-frame) ─────────────────────────────
          // Darkened edges, no mask. Radius + darkness sliders.
          if (type === 'vignette') {
            return {
              id: baseId,
              type: 'vignette',
              atSeconds,
              durationSec: Math.max(0.3, Math.min(600, Number(v.durationSec) || 3)),
              // 0..1; tighter (smaller) = harsher fall-off
              radius: Math.max(0.2, Math.min(1.0, Number(v.radius) ?? 0.55)),
              // 0..1; max darkness at the corner pixels
              darkness: Math.max(0, Math.min(1, Number(v.darkness) ?? 0.55)),
              pattern: VALID_PATTERNS.has(String(v.pattern || '').toLowerCase())
                ? String(v.pattern).toLowerCase()
                : 'breathe',
              intensity: Math.max(0, Math.min(1.5, Number(v.intensity) ?? 1.0)),
              speed: Math.max(0.2, Math.min(3, Number(v.speed) ?? 1)),
              layer,
            };
          }
          // ─── RED FLASH (full-frame) ────────────────────────────
          // Color overlay, full frame, flicker pattern. Color is a hex
          // string ('#ff0000' default) so the same effect type covers
          // red/white/cyan/etc. shock flashes.
          if (type === 'colorflash') {
            return {
              id: baseId,
              type: 'colorFlash',
              atSeconds,
              durationSec: Math.max(0.1, Math.min(10, Number(v.durationSec) || 0.5)),
              color: /^#[0-9a-fA-F]{6}$/.test(String(v.color || ''))
                ? String(v.color)
                : '#ff2020',
              pattern: VALID_PATTERNS.has(String(v.pattern || '').toLowerCase())
                ? String(v.pattern).toLowerCase()
                : 'lightning',
              intensity: Math.max(0, Math.min(1.5, Number(v.intensity) ?? 0.7)),
              speed: Math.max(0.2, Math.min(3, Number(v.speed) ?? 1)),
              layer,
            };
          }
          // ─── ATMOSPHERICS (rain / snow / fog, full-frame) ───────
          // Procedural particle overlay generated at compile time via
          // ffmpeg's noise + blur filters. density controls grain
          // amount, speed scales the temporal noise rate, color tints
          // the particles (white default, warm for embers, etc.).
          if (type === 'rain' || type === 'snow' || type === 'fog') {
            return {
              id: baseId,
              type,
              atSeconds,
              durationSec: Math.max(0.3, Math.min(600, Number(v.durationSec) || 5)),
              density: Math.max(0, Math.min(1, Number(v.density) ?? 0.5)),
              speed: Math.max(0.2, Math.min(3, Number(v.speed) ?? 1)),
              color: /^#[0-9a-fA-F]{6}$/.test(String(v.color || ''))
                ? String(v.color)
                : (type === 'fog' ? '#cfd8dc' : '#ffffff'),
              // assetPath = atmospherics library filename (e.g. atm-uuid.mp4).
              // When set, compile uses the real video loop with blend=screen.
              // When empty, falls back to procedural noise (current behaviour).
              assetPath: String(v.assetPath || ''),
              pattern: VALID_PATTERNS.has(String(v.pattern || '').toLowerCase())
                ? String(v.pattern).toLowerCase()
                : 'steady',
              intensity: Math.max(0, Math.min(1.5, Number(v.intensity) ?? 0.7)),
              layer,
            };
          }
          // ─── SCREEN SHAKE (full-frame) ─────────────────────────
          // Time-varying x/y offset for impact / earthquake beats.
          // Magnitude = max offset in % of frame dim.
          if (type === 'screenshake') {
            return {
              id: baseId,
              type: 'screenShake',
              atSeconds,
              durationSec: Math.max(0.1, Math.min(10, Number(v.durationSec) || 0.6)),
              magnitude: Math.max(0, Math.min(0.1, Number(v.magnitude) ?? 0.025)),
              frequency: Math.max(1, Math.min(40, Number(v.frequency) ?? 18)),
              pattern: VALID_PATTERNS.has(String(v.pattern || '').toLowerCase())
                ? String(v.pattern).toLowerCase()
                : 'steady',
              intensity: Math.max(0, Math.min(1.5, Number(v.intensity) ?? 1.0)),
              speed: Math.max(0.2, Math.min(3, Number(v.speed) ?? 1)),
              layer,
            };
          }
          // ─── FREI0R (full-frame plugin filter) ─────────────────
          // Generic dispatch to any registered frei0r plugin.
          // `plugin` is the slug from FREI0R_BY_ID; `params` is an
          // object {paramName: 0..1}. We clamp per the registry
          // entry's declared min/max and drop unknown keys so a
          // malformed patch can't smuggle ffmpeg args.
          if (type === 'frei0r') {
            const def = FREI0R_BY_ID[String(v.plugin || '').toLowerCase()];
            if (!def) return null;
            const params = {};
            for (const p of def.params) {
              const raw = v.params?.[p.name];
              const num = (raw === undefined || raw === null) ? p.default : Number(raw);
              const clamped = Math.max(p.min, Math.min(p.max, Number.isFinite(num) ? num : p.default));
              params[p.name] = clamped;
            }
            return {
              id: baseId,
              type: 'frei0r',
              plugin: def.id,
              atSeconds,
              durationSec: Math.max(0.1, Math.min(600, Number(v.durationSec) || 3)),
              params,
              pattern: VALID_PATTERNS.has(String(v.pattern || '').toLowerCase())
                ? String(v.pattern).toLowerCase()
                : 'steady',
              intensity: Math.max(0, Math.min(1.5, Number(v.intensity) ?? 1.0)),
              layer,
            };
          }
          return null;
        })
        .filter(Boolean);
    }
    // Background music: a track path + volume-envelope curve. Pass
    // `null` to clear. The curve is an array of breakpoints [{t, db}].
    // bgmUpdatedAt is bumped on every change so the Music stage can tell
    // whether the current compile reflects the latest curve.
    if (patch.backgroundMusic !== undefined) {
      if (patch.backgroundMusic === null) {
        w.backgroundMusic = null;
        w.bgmUpdatedAt = new Date().toISOString();
      } else if (typeof patch.backgroundMusic === 'object') {
        const bgm = patch.backgroundMusic;
        const curve = Array.isArray(bgm.curve)
          ? bgm.curve
              .map((p) => ({
                t: Math.max(0, Number(p.t) || 0),
                db: Math.max(-60, Math.min(12, Number(p.db) || 0)),
              }))
              .sort((a, b) => a.t - b.t)
          : [];
        w.backgroundMusic = {
          path: String(bgm.path || '').slice(0, 500) || null,
          curve,
          offsetSec: Math.max(0, Number(bgm.offsetSec) || 0),
          loop: bgm.loop !== false,
        };
        w.bgmUpdatedAt = new Date().toISOString();
      }
    }
    // After any storyContext or storyScenes edit, deterministically rebuild
    // every scene's composedPrompt from cast + settings + scene refs. This
    // means a single edit to a character's description instantly propagates
    // to every scene referencing them — no manual "rebuild prompts" click.
    //
    // EXCEPTION: if the user has run "Rebuild prompts" (Claude-optimized
    // composedPrompts), we skip the mechanical rebuild here so we don't
    // clobber the optimized output. The Rebuild button clears this flag
    // when it runs again; user can also blur the action prompt to mark
    // dirty if needed.
    // Polishing preview state: previewPath = where the preview mp4 lives,
    // previewRenderedAt = ISO timestamp used as a cache-buster on the UI.
    // Set by the /preview endpoint after a successful render. progress is
    // also accepted here so the preview's background job can drive the
    // existing workflow.progress UI element.
    if (typeof patch.previewPath === 'string' || patch.previewPath === null) {
      w.previewPath = patch.previewPath || null;
    }
    if (typeof patch.previewRenderedAt === 'string' || patch.previewRenderedAt === null) {
      w.previewRenderedAt = patch.previewRenderedAt || null;
    }
    // outputPath + renderedAt are normally set by the compile pipeline,
    // but the "Use as upload target" button in the preview modal also
    // assigns them so the Upload stage picks up the recorded mp4.
    if (typeof patch.outputPath === 'string' || patch.outputPath === null) {
      w.outputPath = patch.outputPath || null;
    }
    if (typeof patch.renderedAt === 'string' || patch.renderedAt === null) {
      w.renderedAt = patch.renderedAt || null;
    }
    if (patch.progress !== undefined) {
      if (patch.progress === null) {
        w.progress = null;
      } else if (typeof patch.progress === 'object') {
        w.progress = {
          label: String(patch.progress.label || '').slice(0, 240),
          percent: Math.max(0, Math.min(100, Number(patch.progress.percent) || 0)),
        };
      }
    }
    if (
      !patch.skipRebuildComposed &&
      (patch.storyContext !== undefined || Array.isArray(patch.storyScenes)) &&
      Array.isArray(w.storyScenes) &&
      (w.storyContext?.cast?.length || w.storyContext?.settings?.length)
    ) {
      w.storyScenes = w.storyScenes.map((s, idx) => {
        // Respect manual composedPrompt overrides — when the user has
        // typed their own SDXL prompt for this scene, the auto-rebuild
        // would silently overwrite the edit before re-roll could read it.
        //
        // EXCEPTION: when the user edits a cast or setting description,
        // they expect the new wording to propagate to every scene that
        // references it — even scenes whose composedPrompt was manually
        // tweaked. Clear the flag and force-rebuild for those.
        if (s.composedPromptManual && !castOrSettingsChanged) return s;
        const newPrompt = buildComposedPrompt({ storyContext: w.storyContext, scene: s });
        // Backfill the "image-built-from" baseline for legacy scenes that
        // were rolled before this field existed. Assumes the existing image
        // matches the OLD composedPrompt (true the first time, drifts only
        // after subsequent edits — which is when we want the ⚠ stale tag to
        // appear).
        const hasClip = (w.clips || []).some((c) => c.index === idx);
        const baseline =
          s.imageBuiltFromPrompt || (hasClip ? s.composedPrompt : undefined);
        return {
          ...s,
          composedPrompt: newPrompt,
          // Force-rebuild clears the manual flag too, otherwise the next
          // patch would skip auto-rebuild and pin to the just-rebuilt value.
          composedPromptManual: false,
          imageBuiltFromPrompt: baseline,
        };
      });
    }
    return w;
  });
}

export async function uploadWorkflow(id) {
  const w = await getWorkflow(id);
  if (!w) throw new Error('not found');
  if (w.status !== 'done' || !w.outputPath) throw new Error('not rendered yet');
  // Note: re-uploads are allowed. Each call creates a new YouTube video and
  // overwrites w.youtube with the new result. The previous video (if any)
  // stays on YouTube — YouTube has no in-place replace API.
  const priorYoutube = w.youtube || null;

  await updateWorkflow(id, (w) => {
    w.youtube = { status: 'uploading', previousVideoId: priorYoutube?.videoId || null };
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
    // Resolve the thumbnail path: user-chosen scene image, or first scene
    // image as a sensible default. null if neither exists (YouTube will
    // auto-pick a frame, same as before).
    const dir = await workflowDir(id);
    const totalScenes = w.storyScenes?.length || 0;
    let thumbnailPath = null;
    if (totalScenes > 0) {
      const idx = Math.max(
        0,
        Math.min(totalScenes - 1, Number(w.thumbnailSceneIdx) || 0)
      );
      const candidate = path.join(dir, `scene-${idx}.png`);
      try {
        await fs.access(candidate);
        thumbnailPath = candidate;
      } catch {}
    }
    const result = await uploadShort({
      profileId,
      filePath: w.outputPath,
      thumbnailPath,
      ...meta,
    });

    // Auto-post the first comment. Non-fatal — if it fails (missing scope,
    // rate limit, channel under review, etc.) the upload still stands.
    // YouTube doesn't let API clients PIN comments, so the user still has
    // to pin it manually in Studio — but it'll already be drafted and
    // posted, which is the slow part.
    let firstComment = null;
    if (meta.firstComment && result.videoId) {
      try {
        const posted = await postFirstComment({
          profileId,
          videoId: result.videoId,
          text: meta.firstComment,
        });
        firstComment = {
          status: 'posted',
          text: meta.firstComment,
          ...posted,
        };
      } catch (err) {
        console.warn(
          `[upload] first-comment post failed for ${result.videoId}: ${err.message}`
        );
        firstComment = {
          status: 'failed',
          text: meta.firstComment,
          error: err.message,
        };
      }
    }

    return updateWorkflow(id, (w) => {
      w.youtube = {
        status: 'uploaded',
        ...result,
        uploadedAt: new Date().toISOString(),
        title: meta.title,
        profileId,
        firstComment,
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
  const okStatuses = ['done', 'ready', 'variants-ready', 'failed'];
  if (!okStatuses.includes(w.status)) {
    throw new Error(`workflow is currently ${w.status}; wait for it to finish`);
  }
  // Story workflows render clips lazily inside renderWorkflow now, so the
  // "must have N clips already" check no longer applies. Pexels/Reddit
  // workflows still need their pre-fetched clips.
  if (w.sourceMode !== 'story' && (w.clips || []).length < 5) {
    throw new Error('missing clips');
  }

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

  const hasRegistry =
    (w.storyContext?.cast || []).length > 0 ||
    (w.storyContext?.settings || []).length > 0;

  if (hasRegistry) {
    // 1) Rewrite each scene's imagePrompt to follow the entity-reference
    //    rules (cast by name, "the X" for setting objects, spatial cues).
    const rewritten = await rewriteImagePrompts({
      storyContext: w.storyContext,
      scenes: w.storyScenes,
    });
    const scenesWithNewImagePrompts = w.storyScenes.map((s, i) => ({
      ...s,
      imagePrompt: rewritten[i] || s.imagePrompt || '',
    }));
    // 2) Have Claude generate ONE fully-optimized SDXL prompt per scene
    //    using the full context. This is much better than the mechanical
    //    builder — Claude trims verbose cast detail, applies SDXL tag
    //    conventions, places weight syntax correctly, and stays under
    //    the SDXL token budget.
    const optimized = await optimizeSDXLPrompts({
      storyContext: w.storyContext,
      scenes: scenesWithNewImagePrompts,
    });
    return updateWorkflow(id, (w) => {
      w.storyScenes = scenesWithNewImagePrompts.map((s, i) => ({
        ...s,
        composedPrompt: optimized[i] || s.composedPrompt || '',
        // Mark each scene's composedPrompt as Claude-optimised so the
        // per-scene auto-rebuild hook leaves it alone — until the user
        // later edits imagePrompt for that scene (which clears the flag
        // and re-enables auto-rebuild for them).
        composedPromptManual: true,
      }));
      return w;
    });
  }

  // Legacy path (no cast/settings yet): rewrite composedPrompt directly.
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
 * Re-roll one story scene's image. Does NOT trigger downstream regeneration
 * (narration / final compile) — those become "stale" and the UI surfaces a
 * banner indicating they need re-running explicitly. This keeps single
 * image rerolls cheap and gives the user control.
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

  const priorStatus = w.status;
  const isAlreadyBusy = priorStatus === 'scraping' || priorStatus === 'rendering';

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
      // Main flow owns the status; leave it.
      return;
    }
    // Restore whatever status the workflow was in before the regen. If it
    // was 'done', keep 'done' (the existing output.mp4 stays valid but is
    // now stale — the UI shows that via imagesUpdatedAt > compiledAt).
    await updateWorkflow(id, (w) => {
      w.status =
        priorStatus === 'done'
          ? 'done'
          : priorStatus === 'variants-ready'
            ? 'variants-ready'
            : 'ready';
      w.progress = null;
      return w;
    });
  })().catch(async (err) => {
    console.error(`[workflow ${id}] scene ${sceneIndex} regen failed:`, err);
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

/**
 * Re-narrate every scene in a story workflow without re-running image gen.
 * Use this after editing data/pronunciations.json (or any narration text)
 * to refresh the audio + scene mp4s + final concat. Much faster than
 * regenerateAssets since image gen is skipped (~10-15 min/workflow vs
 * ~25 min for full regen).
 */
export async function rerenderStoryAudio(id, options = {}) {
  const w = await getWorkflow(id);
  if (!w) throw new Error('not found');
  if (w.sourceMode !== 'story') throw new Error('only valid for story workflows');

  const sceneIndex = Number.isInteger(options.sceneIndex)
    ? options.sceneIndex
    : null;

  // Always take ownership of the status — this function is invoked from the
  // HTTP endpoint and the caller expects a complete end-to-end operation
  // ending in 'done'. The previous "isAlreadyBusy" guard caused stuck
  // workflows after interrupted runs left status='rendering'.
  await updateWorkflow(id, (w) => {
    w.status = 'rendering';
    w.error = null;
    return w;
  });

  (async () => {
    const dir = await workflowDir(id);
    await rerenderAudio(id, dir, sceneIndex !== null ? { sceneIndex } : {});
    // Narration is now strictly manual end-to-end — no auto clip rendering,
    // no auto compile. User goes to Compile stage and clicks the buttons
    // there when ready. Just mark the workflow as done with stale clips/
    // compile so the UI's "stale" indicators flag what needs rebuilding.
    await updateWorkflow(id, (w) => {
      w.status = 'done';
      w.progress = null;
      // narrationUpdatedAt was already bumped inside rerenderAudio →
      // isCompileStale(w) will return true → Compile stage shows the
      // "out of date" banner.
      return w;
    });
  })().catch(async (err) => {
    console.error(`[workflow ${id}] re-narrate failed:`, err);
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
 * Animate a single scene with the video model currently loaded in Draw
 * Things (Wan / LTX / SVD). Heavy — minutes per scene. Writes
 * scene-<i>-anim.mp4 and re-renders clip-<i>.mp4 to use it as the motion
 * source. If the workflow was 'done', the final concat is auto-rebuilt.
 */
export async function animateStoryScene(id, sceneIndex) {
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
    await animateScene(id, sceneIndex, dir);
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
    console.error(`[workflow ${id}] scene ${sceneIndex} animate failed:`, err);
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

/**
 * Variants-mode batch: kick off after script-ready to generate N variants
 * for every scene + TTS in parallel. Status flow:
 *   script-ready → scraping → variants-ready
 * Used by the overnight batch runner and the UI's "Run variants" button.
 */
export async function startStoryVariantsMode(id, count = 5) {
  const w = await getWorkflow(id);
  if (!w) throw new Error('not found');
  if (w.sourceMode !== 'story') throw new Error('only valid for story workflows');
  if (!w.storyScenes?.length) throw new Error('no scenes — generate script first');

  await updateWorkflow(id, (w) => {
    w.status = 'scraping';
    w.error = null;
    return w;
  });

  (async () => {
    const dir = await workflowDir(id);
    await generateAllSceneVariants(id, dir, count);
    await updateWorkflow(id, (w) => {
      w.status = 'variants-ready';
      w.progress = null;
      return w;
    });
  })().catch(async (err) => {
    console.error(`[workflow ${id}] variants-mode failed:`, err);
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
 * Generate N image variants for a single scene without replacing the
 * scene's canonical image. The user picks one via pickStoryVariant.
 */
export async function generateStoryVariants(id, sceneIndex, count = 5) {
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
  const n = Math.max(1, Math.min(8, parseInt(count, 10) || 4));

  const priorStatus = w.status;
  const isAlreadyBusy = priorStatus === 'scraping' || priorStatus === 'rendering';
  if (!isAlreadyBusy) {
    await updateWorkflow(id, (w) => {
      w.status = 'scraping';
      w.error = null;
      return w;
    });
  }

  (async () => {
    const dir = await workflowDir(id);
    await generateSceneVariants(id, sceneIndex, dir, n);
    if (isAlreadyBusy) return;
    await updateWorkflow(id, (w) => {
      w.status = priorStatus === 'done' ? 'done' : 'ready';
      w.progress = null;
      return w;
    });
  })().catch(async (err) => {
    console.error(`[workflow ${id}] scene ${sceneIndex} variants failed:`, err);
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

/**
 * Promote a generated variant to be the scene's canonical image.
 */
export async function pickStoryVariant(id, sceneIndex, variantIdx) {
  const w = await getWorkflow(id);
  if (!w) throw new Error('not found');
  if (w.sourceMode !== 'story') throw new Error('only valid for story workflows');

  // Pick is cheap (a file copy) — do it synchronously so the UI reflects
  // the change immediately. No status change needed; the workflow stays
  // in 'variants-ready' until the user explicitly triggers
  // renderClipsFromVariants.
  const dir = await workflowDir(id);
  await pickSceneVariant(id, sceneIndex, variantIdx, dir);
  return getWorkflow(id);
}

/**
 * Render the silent scene clips for all scenes that have a picked image.
 * Triggered by the "Generate clips from picks" button on the ImagesStage.
 * Runs in the background and transitions the workflow's status to 'ready'
 * once done — at which point the user can proceed to narration → compile.
 */
/**
 * Force-re-render every picked scene's silent clip from its existing
 * scene-N.png image. Skips the image-upgrade phase entirely (assumes
 * images are already at the quality the user wants) and ignores the
 * mtime check so motion-code changes (mood-driven motion, caption
 * position, etc.) flow through without re-rolling images.
 *
 * Used by the Compile-stage "Re-render clips" button.
 */
export async function rerenderSceneClipsOnly(id) {
  const w = await getWorkflow(id);
  if (!w) throw new Error('not found');
  if (w.sourceMode !== 'story') throw new Error('only valid for story workflows');
  const priorStatus = w.status;

  await updateWorkflow(id, (w) => {
    w.status = 'rendering';
    w.error = null;
    w.progress = { label: 'Re-rendering clips…', percent: 1 };
    return w;
  });

  (async () => {
    const dir = await workflowDir(id);
    await renderAllPickedSceneClips(id, dir, { force: true, skipUpgrade: true });
    await updateWorkflow(id, (w) => {
      // Return to whatever pre-render status the workflow was in. If the
      // user runs this from compile-done state, keep 'done' (the existing
      // final mp4 is now stale — the stale-banner will surface that).
      w.status =
        priorStatus === 'done'
          ? 'done'
          : priorStatus === 'variants-ready'
            ? 'variants-ready'
            : 'ready';
      w.progress = null;
      w.imagesUpdatedAt = new Date().toISOString();
      return w;
    });
  })().catch(async (err) => {
    console.error(`[workflow ${id}] re-render clips failed:`, err);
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
 * Upgrade all preview-quality picked variants to full quality. Used by the
 * Review stage so the user can see + tweak the final-quality images before
 * committing to compile. Async; UI polls workflow.status / progress.
 */
export async function upgradePicksToFullQuality(id) {
  const w = await getWorkflow(id);
  if (!w) throw new Error('not found');
  if (w.sourceMode !== 'story') throw new Error('only valid for story workflows');
  const priorStatus = w.status;

  await updateWorkflow(id, (w) => {
    w.status = 'scraping';
    w.error = null;
    w.progress = { label: 'Upgrading picks to full quality…', percent: 1 };
    return w;
  });

  (async () => {
    const dir = await workflowDir(id);
    await upgradePickedVariants(id, dir);
    await updateWorkflow(id, (w) => {
      // Return to the pre-upgrade status (variants-ready or ready), preserving
      // whatever the user was on track for. Compile is downstream.
      w.status = priorStatus === 'done' ? 'done' : priorStatus === 'ready' ? 'ready' : 'variants-ready';
      w.progress = null;
      return w;
    });
  })().catch(async (err) => {
    console.error(`[workflow ${id}] upgrade picks failed:`, err);
    await updateWorkflow(id, (w) => {
      w.status = 'failed';
      w.error = err.message;
      w.progress = null;
      return w;
    });
  });

  return getWorkflow(id);
}

export async function renderClipsFromVariants(id) {
  const w = await getWorkflow(id);
  if (!w) throw new Error('not found');
  if (w.sourceMode !== 'story') throw new Error('only valid for story workflows');

  await updateWorkflow(id, (w) => {
    w.status = 'rendering';
    w.error = null;
    return w;
  });

  (async () => {
    const dir = await workflowDir(id);
    await renderAllPickedSceneClips(id, dir);
    await updateWorkflow(id, (w) => {
      const sceneCount = w.storyScenes?.length || 0;
      const clipCount = (w.clips || []).length;
      // Only flip to 'ready' if every scene has a clip. Otherwise stay
      // in variants-ready so the UI keeps showing the picker for the
      // unpicked scenes.
      w.status = clipCount >= sceneCount ? 'ready' : 'variants-ready';
      w.progress = null;
      return w;
    });
  })().catch(async (err) => {
    console.error(`[workflow ${id}] render clips failed:`, err);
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
 * Purge the heavy media for a workflow (images + videos) without deleting
 * the workflow record or its script. Useful when a Bloom long-form has
 * stale Kratos likeness etc. and you want to free disk + force a regen,
 * but keep all the narration text, image prompts, SFX picks, music curve,
 * timeline edits, and so on. Narration MP3s are also KEPT so the user
 * doesn't burn ElevenLabs credits re-narrating.
 *
 * Deletes:
 *   data/workflows/<id>/scene-N.png
 *   data/workflows/<id>/scene-N-variant-*.png
 *   data/workflows/<id>/scene-N-glow-*.png
 *   data/workflows/<id>/scene-N-mask-*.png
 *   data/workflows/<id>/scene-N-tint-*.png
 *   data/workflows/<id>/scene-N-desat-*.png
 *   data/workflows/<id>/clip-*.mp4
 *   data/workflows/<id>/_preview-cache/
 *   data/workflows/<id>/_preview-narration.mp3 (regenerable from scene MP3s)
 *   data/output/<id>.mp4 (the compiled final)
 *   data/output/<id>-base.mp4 (cached base preview)
 *   data/output/<id>-preview*.mp4 (any preview variants)
 *   data/output/<id>-preview-recorded.{mp4,webm} (recorded live preview)
 *   data/thumbs/<id>/
 *
 * Keeps:
 *   - The workflow JSON record (storyContext, storyScenes prompts/narration,
 *     visualEffects, soundEffects, backgroundMusic, voiceSettings, profile)
 *   - data/workflows/<id>/scene-N.mp3 (narration audio — expensive to remake)
 *
 * Also resets state fields tied to deleted media so the workflow shows as
 * "needs rendering" rather than "done" in the UI.
 */
export async function purgeWorkflowMedia(id) {
  const w = await getWorkflow(id);
  if (!w) throw new Error('not found');
  const dir = path.join(WORKFLOWS_DIR, id);
  const removed = { images: 0, videos: 0, cache: 0, output: 0, thumbs: 0 };

  // 1. Walk the workflow's own dir and remove image + video + cache files,
  //    keeping scene-*.mp3 narrations.
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        // _preview-cache/ — drop entirely
        if (e.name.startsWith('_')) {
          await fs.rm(full, { recursive: true, force: true }).catch(() => {});
          removed.cache++;
        }
        continue;
      }
      // Preserve scene narration MP3s. Everything else image-like or
      // video-like gets removed.
      if (/^scene-\d+\.mp3$/.test(e.name)) continue;
      if (e.name.endsWith('.png') || e.name.endsWith('.jpg') || e.name.endsWith('.jpeg')) {
        await fs.rm(full, { force: true }).catch(() => {});
        removed.images++;
      } else if (e.name.endsWith('.mp4') || e.name.endsWith('.webm') || e.name.endsWith('.mov')) {
        await fs.rm(full, { force: true }).catch(() => {});
        removed.videos++;
      } else if (e.name === '_preview-narration.mp3') {
        // Regenerable concat of scene MP3s — safe to drop.
        await fs.rm(full, { force: true }).catch(() => {});
        removed.cache++;
      }
    }
  } catch {
    // No workflow dir yet — nothing to purge there.
  }

  // 2. data/output/<id>*.{mp4,webm} — final compile + any preview variants.
  const outputDir = path.resolve('data/output');
  try {
    const entries = await fs.readdir(outputDir);
    for (const name of entries) {
      if (!name.startsWith(id)) continue;
      if (!/\.(mp4|webm|mov)$/i.test(name)) continue;
      await fs.rm(path.join(outputDir, name), { force: true }).catch(() => {});
      removed.output++;
    }
  } catch {}

  // 3. data/thumbs/<id>/ — entire dir.
  try {
    const thumbDir = path.resolve('data/thumbs', id);
    await fs.rm(thumbDir, { recursive: true, force: true }).catch(() => {});
    removed.thumbs++;
  } catch {}

  // 4. Reset state fields that point at deleted media, and clear pickedVariantIdx
  //    per scene since the variant PNGs are gone. The narration, prompts,
  //    soundEffects, visualEffects, backgroundMusic, etc. all stay.
  await updateWorkflow(id, (w) => {
    w.outputPath = null;
    w.renderedAt = null;
    w.compiledAt = null;
    w.previewPath = null;
    w.previewRenderedAt = null;
    w.imagesUpdatedAt = null;
    w.clips = [];
    w.soundEffectsApplied = false;
    // Drop per-scene picked variant index + variant array + image-built marker
    // — all of those tracked deleted PNGs.
    (w.storyScenes || []).forEach((s) => {
      s.variants = [];
      s.pickedVariantIdx = null;
      s.pickedAt = null;
      s.imageBuiltFromPrompt = '';
    });
    // Status: 'script-ready' is the right re-entry point — the script is
    // intact, variants need regenerating before pick → clips → compile.
    w.status = 'script-ready';
    w.progress = null;
    w.error = null;
    return w;
  });

  return removed;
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
  let cleared = 0;
  for (const w of all) {
    if (w.status === 'scraping' || w.status === 'rendering') {
      await updateWorkflow(w.id, (wf) => {
        wf.status = 'failed';
        wf.error = `Interrupted (was ${w.status}). Click Retry to start over.`;
        wf.progress = null;
        return wf;
      });
      touched++;
    } else if (w.progress) {
      // Workflow is done/ready/failed but still has a stale progress label
      // from an earlier render — clear it so the UI doesn't claim it's
      // still working.
      await updateWorkflow(w.id, (wf) => {
        wf.progress = null;
        return wf;
      });
      cleared++;
    }
  }
  if (touched > 0) console.log(`[recover] marked ${touched} interrupted workflow(s) as failed`);
  if (cleared > 0) console.log(`[recover] cleared stale progress on ${cleared} workflow(s)`);
}

export { listWorkflows, getWorkflow };
