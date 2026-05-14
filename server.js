import 'dotenv/config';
import express from 'express';
import multer from 'multer';
import os from 'node:os';
import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';

function shortHash(s) {
  return crypto.createHash('md5').update(String(s || '')).digest('hex').slice(0, 8);
}

const VOICE_LIBRARY = {
  kokoro: [
    { id: 'af_bella', label: '🇺🇸 Bella — warm, female' },
    { id: 'af_sky', label: '🇺🇸 Sky — bright, female' },
    { id: 'af_nova', label: '🇺🇸 Nova — narrator, female' },
    { id: 'af_nicole', label: '🇺🇸 Nicole — soft, female' },
    { id: 'af_heart', label: '🇺🇸 Heart — intimate, female' },
    { id: 'af_jessica', label: '🇺🇸 Jessica — friendly, female' },
    { id: 'af_river', label: '🇺🇸 River — calm, female' },
    { id: 'af_sarah', label: '🇺🇸 Sarah — clear, female' },
    { id: 'am_michael', label: '🇺🇸 Michael — neutral, male' },
    { id: 'am_adam', label: '🇺🇸 Adam — deeper, male' },
    { id: 'am_eric', label: '🇺🇸 Eric — calm, male' },
    { id: 'am_liam', label: '🇺🇸 Liam — youthful, male' },
    { id: 'am_onyx', label: '🇺🇸 Onyx — rich, male' },
    { id: 'am_puck', label: '🇺🇸 Puck — quirky, male' },
    { id: 'bf_emma', label: '🇬🇧 Emma — British, female' },
    { id: 'bf_alice', label: '🇬🇧 Alice — British, female' },
    { id: 'bf_isabella', label: '🇬🇧 Isabella — British, female' },
    { id: 'bm_george', label: '🇬🇧 George — British, male' },
    { id: 'bm_daniel', label: '🇬🇧 Daniel — British, male' },
    { id: 'bm_fable', label: '🇬🇧 Fable — British, male' },
  ],
  say: [
    { id: 'Samantha', label: 'Samantha — US female' },
    { id: 'Ava (Enhanced)', label: 'Ava Enhanced — US female (premium)' },
    { id: 'Tom (Enhanced)', label: 'Tom Enhanced — US male (premium)' },
    { id: 'Karen', label: 'Karen — Australian female' },
    { id: 'Daniel', label: 'Daniel — British male' },
    { id: 'Moira', label: 'Moira — Irish female' },
  ],
};
import {
  createWorkflow,
  listWorkflows,
  getWorkflow,
  approveWorkflow,
  rejectWorkflow,
  uploadWorkflow,
  patchWorkflow,
  effectiveMetadata,
  swapClip,
  reorderClips,
  rerenderWorkflow,
  retryWorkflow,
  applySoundEffects,
  recoverOrphanedWorkflows,
  startStoryGeneration,
  regenerateStorySceneImage,
  rerenderStorySceneVideo,
  rerenderStoryAudio,
  animateStoryScene,
  generateStoryVariants,
  pickStoryVariant,
  startStoryVariantsMode,
  renderClipsFromVariants,
  upgradePicksToFullQuality,
  rerenderSceneClipsOnly,
  regenerateStoryAssets,
  rebuildStoryPrompts,
} from './src/workflow.js';
import { getTtsProvider, speakToMp3 } from './src/sources/tts.js';
import {
  listSfx,
  deleteSfx,
  importFromFreesound,
  importFromMyinstants,
  importLocal,
  sfxFilePath,
} from './src/sfx.js';
import { searchFreesound } from './src/sources/freesound.js';
import { searchPexels } from './src/sources/pexels.js';
import {
  getAuthUrl,
  exchangeCodeAsProfile,
  listProfiles,
  deleteProfile,
  migrateLegacyToken,
} from './src/youtube.js';
import { updateProfile, migrateProfileConfigs } from './src/profiles.js';

await migrateLegacyToken();
await migrateProfileConfigs();
await recoverOrphanedWorkflows();

// A single bad async error in any background task shouldn't kill the server.
// Log it loudly and keep going.
process.on('unhandledRejection', (err) => {
  console.error('[unhandledRejection]', err);
});
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err);
});

const upload = multer({ dest: os.tmpdir(), limits: { fileSize: 25 * 1024 * 1024 } });

const isProd = process.env.NODE_ENV === 'production';
const app = express();
app.use(express.json({ limit: '8mb' }));

// --- API ---------------------------------------------------------------

app.get('/api/workflows', async (_req, res) => {
  const all = await listWorkflows();
  res.json(all.map(toClient));
});

app.post('/api/workflows', async (req, res) => {
  try {
    const w = await createWorkflow({
      profileId: req.body?.profileId,
      prompt: req.body?.prompt,
      manualCandidates: req.body?.manualCandidates,
      sourceMode: req.body?.sourceMode,
    });
    res.json(toClient(w));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/pexels/search', async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    if (!q) return res.json([]);
    const results = await searchPexels(q);
    res.json(results);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.patch('/api/workflows/:id', async (req, res) => {
  try {
    const w = await patchWorkflow(req.params.id, req.body || {});
    res.json(toClient(w));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/workflows/:id/approve', async (req, res) => {
  try {
    const w = await approveWorkflow(req.params.id);
    res.json(toClient(w));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/workflows/:id/reject', async (req, res) => {
  try {
    await rejectWorkflow(req.params.id);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/workflows/:id/reorder', async (req, res) => {
  try {
    const newOrder = req.body?.newOrder;
    if (!Array.isArray(newOrder)) {
      return res.status(400).json({ error: 'newOrder required' });
    }
    await reorderClips(req.params.id, newOrder);
    const w = await getWorkflow(req.params.id);
    res.json(toClient(w));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/workflows/:id/swap', async (req, res) => {
  try {
    const { slotIndex, candidateUrl } = req.body || {};
    if (typeof slotIndex !== 'number' || !candidateUrl) {
      return res.status(400).json({ error: 'slotIndex and candidateUrl required' });
    }
    await swapClip(req.params.id, slotIndex, candidateUrl);
    const w = await getWorkflow(req.params.id);
    res.json(toClient(w));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/workflows/:id/upload', async (req, res) => {
  try {
    const w = await uploadWorkflow(req.params.id);
    res.json(toClient(w));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/workflows/:id/rebuild-prompts', async (req, res) => {
  try {
    const w = await rebuildStoryPrompts(req.params.id);
    res.json(toClient(w));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/workflows/:id/regenerate-assets', async (req, res) => {
  try {
    const w = await regenerateStoryAssets(req.params.id);
    res.json(toClient(w));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/tts/voices', (_req, res) => {
  res.json({ provider: getTtsProvider(), voices: VOICE_LIBRARY[getTtsProvider()] || [] });
});

// Short sample phrase chosen to exercise vowels, sibilants, and a proper
// noun so the listener gets a real sense of the voice — not just "hello".
const VOICE_SAMPLE_TEXT =
  'The brave warrior stood beneath the towering oak, gazing at the silver moon.';
const VOICE_PREVIEW_DIR = path.resolve('data/voice-previews');

app.get('/api/tts/preview/:voice', async (req, res) => {
  try {
    const provider = getTtsProvider();
    const voice = String(req.params.voice || '').slice(0, 80);
    // Sanitize the voice id for filename usage (Kokoro voices are ASCII;
    // macOS `say` voices can have spaces and parens).
    const safe = voice.replace(/[^A-Za-z0-9_-]+/g, '_');
    if (!safe) return res.status(400).json({ error: 'voice required' });

    fs.mkdirSync(VOICE_PREVIEW_DIR, { recursive: true });
    const out = path.join(VOICE_PREVIEW_DIR, `${provider}-${safe}.mp3`);

    if (!fs.existsSync(out) || fs.statSync(out).size === 0) {
      await speakToMp3(VOICE_SAMPLE_TEXT, out, { voice });
    }
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    fs.createReadStream(out).pipe(res);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/workflows/:id/regenerate-scene', async (req, res) => {
  try {
    const sceneIndex = Number(req.body?.sceneIndex);
    const w = await regenerateStorySceneImage(req.params.id, sceneIndex);
    res.json(toClient(w));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/workflows/:id/rerender-scene', async (req, res) => {
  try {
    const sceneIndex = Number(req.body?.sceneIndex);
    const w = await rerenderStorySceneVideo(req.params.id, sceneIndex);
    res.json(toClient(w));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/workflows/:id/rerender-audio', async (req, res) => {
  try {
    const w = await rerenderStoryAudio(req.params.id);
    res.json(toClient(w));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/workflows/:id/start-variants-mode', async (req, res) => {
  try {
    const count = req.body?.count;
    const w = await startStoryVariantsMode(req.params.id, count);
    res.json(toClient(w));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/workflows/:id/scene-variants', async (req, res) => {
  try {
    const sceneIndex = Number(req.body?.sceneIndex);
    const count = req.body?.count;
    const w = await generateStoryVariants(req.params.id, sceneIndex, count);
    res.json(toClient(w));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/workflows/:id/rerender-clips', async (req, res) => {
  try {
    const w = await rerenderSceneClipsOnly(req.params.id);
    res.json(toClient(w));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/workflows/:id/upgrade-picks', async (req, res) => {
  try {
    const w = await upgradePicksToFullQuality(req.params.id);
    res.json(toClient(w));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/workflows/:id/render-clips-from-variants', async (req, res) => {
  try {
    const w = await renderClipsFromVariants(req.params.id);
    res.json(toClient(w));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/workflows/:id/pick-variant', async (req, res) => {
  try {
    const sceneIndex = Number(req.body?.sceneIndex);
    const variantIdx = Number(req.body?.variantIdx);
    const w = await pickStoryVariant(req.params.id, sceneIndex, variantIdx);
    res.json(toClient(w));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/workflows/:id/animate-scene', async (req, res) => {
  try {
    const sceneIndex = Number(req.body?.sceneIndex);
    const w = await animateStoryScene(req.params.id, sceneIndex);
    res.json(toClient(w));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/workflows/:id/start-prep', async (req, res) => {
  try {
    const w = await startStoryGeneration(req.params.id);
    res.json(toClient(w));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/workflows/:id/retry', async (req, res) => {
  try {
    const w = await retryWorkflow(req.params.id);
    res.json(toClient(w));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/workflows/:id/rerender', async (req, res) => {
  try {
    const w = await rerenderWorkflow(req.params.id);
    res.json(toClient(w));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/workflows/:id/apply-sfx', async (req, res) => {
  try {
    const w = await applySoundEffects(req.params.id);
    res.json(toClient(w));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/sfx', async (_req, res) => {
  res.json(await listSfx());
});

app.delete('/api/sfx/:id', async (req, res) => {
  await deleteSfx(req.params.id);
  res.json({ ok: true });
});

app.get('/api/sfx/search', async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    if (!q) return res.json([]);
    const results = await searchFreesound(q);
    res.json(results);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/sfx/import-freesound', async (req, res) => {
  try {
    const fsId = req.body?.freesoundId;
    if (!fsId) return res.status(400).json({ error: 'freesoundId required' });
    const item = await importFromFreesound(fsId);
    res.json(item);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/sfx/import-myinstants', async (req, res) => {
  try {
    const pageUrl = req.body?.pageUrl;
    if (!pageUrl || !pageUrl.startsWith('https://www.myinstants.com/')) {
      return res.status(400).json({ error: 'pageUrl must be a myinstants.com URL' });
    }
    const result = await importFromMyinstants(pageUrl);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/sfx/upload', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'file missing' });
    const name = req.body?.name || req.file.originalname;
    const item = await importLocal({ filePath: req.file.path, name });
    res.json(item);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/sfx/:filename', (req, res) => {
  const p = sfxFilePath(req.params.filename);
  if (!p || !fs.existsSync(p)) return res.status(404).end();
  res.sendFile(p);
});

app.get('/api/profiles', async (_req, res) => {
  res.json(await listProfiles());
});

app.patch('/api/profiles/:id', async (req, res) => {
  try {
    const updated = await updateProfile(req.params.id, req.body || {});
    res.json(updated);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/profiles/:id', async (req, res) => {
  await deleteProfile(req.params.id);
  res.json({ ok: true });
});

app.get('/auth/google', (_req, res) => {
  try {
    res.redirect(getAuthUrl());
  } catch (err) {
    res.status(500).send(`<pre>${err.message}</pre><a href="/">Back</a>`);
  }
});

app.get('/auth/google/callback', async (req, res) => {
  try {
    if (req.query.error) throw new Error(String(req.query.error));
    const { profile, isNew } = await exchangeCodeAsProfile(String(req.query.code));
    res.redirect(`/?connected=${encodeURIComponent(profile.channelTitle)}&new=${isNew ? 1 : 0}`);
  } catch (err) {
    res.status(500).send(`<pre>OAuth failed: ${err.message}</pre><a href="/">Back</a>`);
  }
});

app.get('/thumbs/:id/:name', (req, res) => {
  const { id, name } = req.params;
  if (!/^[a-f0-9-]+$/i.test(id) || !/^thumb-\d+\.jpg$/.test(name)) {
    return res.status(400).end();
  }
  const p = path.resolve('data/workflows', id, name);
  if (!fs.existsSync(p)) return res.status(404).end();
  res.sendFile(p);
});

app.get('/output/:name', (req, res) => {
  if (!/^[a-f0-9-]+\.mp4$/i.test(req.params.name)) return res.status(400).end();
  const p = path.resolve('data/output', req.params.name);
  if (!fs.existsSync(p)) return res.status(404).end();
  res.sendFile(p);
});

app.get('/clips/:id/:name', (req, res) => {
  const { id, name } = req.params;
  if (!/^[a-f0-9-]+$/i.test(id) || !/^clip-\d+\.mp4$/.test(name)) {
    return res.status(400).end();
  }
  const p = path.resolve('data/workflows', id, name);
  if (!fs.existsSync(p)) return res.status(404).end();
  res.sendFile(p);
});

// Canonical per-scene image (scene-N.png) — used when a scene has been
// re-rolled but no clip has been rendered yet.
app.get('/api/workflows/:id/scene-image/:scene', (req, res) => {
  const { id, scene } = req.params;
  if (!/^[a-f0-9-]+$/i.test(id) || !/^\d+$/.test(scene)) {
    return res.status(400).end();
  }
  const p = path.resolve('data/workflows', id, `scene-${scene}.png`);
  if (!fs.existsSync(p)) return res.status(404).end();
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(p);
});

// Per-scene image-variant PNGs (for the variant picker on the ImagesStage).
app.get('/api/workflows/:id/scene-variant/:scene/:variant', (req, res) => {
  const { id, scene, variant } = req.params;
  if (!/^[a-f0-9-]+$/i.test(id) || !/^\d+$/.test(scene) || !/^\d+$/.test(variant)) {
    return res.status(400).end();
  }
  const p = path.resolve('data/workflows', id, `scene-${scene}-variant-${variant}.png`);
  if (!fs.existsSync(p)) return res.status(404).end();
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.sendFile(p);
});

// Per-scene narration audio for the NarrationStage's "▶ Play audio" buttons.
app.get('/api/workflows/:id/scene-audio/:index', (req, res) => {
  const { id, index } = req.params;
  if (!/^[a-f0-9-]+$/i.test(id) || !/^\d+$/.test(index)) {
    return res.status(400).end();
  }
  const p = path.resolve('data/workflows', id, `scene-${index}.mp3`);
  if (!fs.existsSync(p)) return res.status(404).end();
  res.setHeader('Content-Type', 'audio/mpeg');
  res.sendFile(p);
});

function toClient(w) {
  const metadata = effectiveMetadata(w);
  return {
    id: w.id,
    createdAt: w.createdAt,
    status: w.status,
    error: w.error,
    progress: w.progress || null,
    clips: (w.clips || []).map((c) => {
      // Cache-bust the static file URLs using a hash of source URL +
      // imagesUpdatedAt. For story scenes the underlying file path is
      // stable (scene-N.png / clip-N.mp4) so we need a separate signal
      // to invalidate the browser cache after a re-roll. Workflow-level
      // imagesUpdatedAt does the job — bumps every time any scene is
      // regenerated, forcing all thumbs to refetch.
      const v = shortHash(c.url + '|' + (w.imagesUpdatedAt || ''));
      return {
        index: c.index,
        type: c.type || 'reddit',
        url: c.url,
        title: c.title,
        subreddit: c.subreddit,
        author: c.author,
        caption: c.caption,
        duration: c.duration,
        score: c.score,
        thumbUrl: `/thumbs/${w.id}/thumb-${c.index}.jpg?v=${v}`,
        videoUrl: `/clips/${w.id}/clip-${c.index}.mp4?v=${v}`,
      };
    }),
    outputUrl: w.outputPath
      ? `/output/${path.basename(w.outputPath)}?v=${shortHash(w.renderedAt || '')}`
      : null,
    youtube: w.youtube || null,
    metadata,
    profileId: w.profileId || null,
    prompt: w.prompt || '',
    rankingTopic: w.rankingTopic || '',
    sourceMode: w.sourceMode || 'auto',
    storyContext: w.storyContext || null,
    // Pass scenes through verbatim — includes imageBuiltFromPrompt + cast +
    // setting + composedPrompt for the wizard.
    storyScenes: (w.storyScenes || []).map((s) => ({ ...s })),
    voiceSettings: w.voiceSettings || { voice: null, speed: null },
    soundEffects: w.soundEffects || [],
    soundEffectsApplied: !!w.soundEffectsApplied,
    // Stage timestamps for the wizard's "stale" indicators.
    imagesUpdatedAt: w.imagesUpdatedAt || null,
    narrationUpdatedAt: w.narrationUpdatedAt || null,
    compiledAt: w.compiledAt || null,
    // storyScenes already has imageBuiltFromPrompt per-scene; the client
    // compares it to scene.composedPrompt to detect stale images.
    candidates: (w.candidates || []).map((c) => ({
      type: c.type,
      url: c.url,
      title: c.title,
      score: c.score,
      duration: c.duration,
      subreddit: c.subreddit,
      author: c.author,
      previewUrl: c.previewUrl,
    })),
  };
}

// --- Frontend ----------------------------------------------------------

if (isProd) {
  const dist = path.resolve('web/dist');
  app.use(express.static(dist));
  app.get(/^(?!\/api|\/auth|\/thumbs|\/output|\/clips|\/sfx).*/, (_req, res) => {
    res.sendFile(path.join(dist, 'index.html'));
  });
} else {
  const { createServer: createViteServer } = await import('vite');
  const vite = await createViteServer({
    root: path.resolve('web'),
    server: { middlewareMode: true },
    appType: 'spa',
  });
  app.use(vite.middlewares);
}

const PORT = process.env.PORT || 3100;
app.listen(PORT, () => {
  console.log(`feelgood-shorts (${isProd ? 'prod' : 'dev'}) on http://localhost:${PORT}`);
});
