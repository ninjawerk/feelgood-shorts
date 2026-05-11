import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pickCandidates } from './scraper.js';
import { downloadVideo, probe } from './downloader.js';
import { generateCaptions } from './captioner.js';
import { makeThumbnail, renderCompilation } from './ffmpeg.js';
import { getWorkflow, listWorkflows, saveWorkflow, updateWorkflow, deleteWorkflow } from './store.js';

const CLIPS_PER_WORKFLOW = 5;
const WORKFLOWS_DIR = path.resolve('data/workflows');
const OUTPUT_DIR = path.resolve('data/output');

async function workflowDir(id) {
  const dir = path.join(WORKFLOWS_DIR, id);
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

export async function createWorkflow() {
  const id = randomUUID();
  const workflow = {
    id,
    createdAt: new Date().toISOString(),
    status: 'scraping',
    error: null,
    clips: [],
    outputPath: null,
  };
  await saveWorkflow(workflow);
  // Run async — don't await
  prepareWorkflow(id).catch(async (err) => {
    console.error(`[workflow ${id}] prepare failed:`, err);
    const w = await getWorkflow(id);
    if (w) {
      w.status = 'failed';
      w.error = err.message;
      await saveWorkflow(w);
    }
  });
  return workflow;
}

async function prepareWorkflow(id) {
  const dir = await workflowDir(id);

  // Avoid reusing the same Reddit URLs across workflows.
  const existing = await listWorkflows();
  const used = new Set();
  for (const w of existing) for (const c of w.clips || []) used.add(c.url);

  const candidates = await pickCandidates(CLIPS_PER_WORKFLOW, used);

  // Kick off captions in parallel with downloads — captions only need titles.
  const captionsPromise = generateCaptions(candidates.map((c) => c.title));

  await Promise.all(
    candidates.map(async (c, i) => {
      const videoPath = path.join(dir, `clip-${i}.mp4`);
      const thumbPath = path.join(dir, `thumb-${i}.jpg`);
      await downloadVideo(c.url, videoPath);
      const info = await probe(videoPath);
      await makeThumbnail(videoPath, thumbPath);
      const clip = {
        index: i,
        url: c.url,
        title: c.title,
        subreddit: c.subreddit,
        author: c.author,
        score: c.score,
        duration: info.duration,
        hasAudio: info.hasAudio,
        caption: c.title.slice(0, 60),
        videoPath,
        thumbPath,
      };
      // Persist as soon as this clip is ready so the UI shows it.
      await updateWorkflow(id, (w) => {
        w.clips = [...w.clips.filter((x) => x.index !== i), clip].sort(
          (a, b) => a.index - b.index
        );
        return w;
      });
    })
  );

  const captions = await captionsPromise;
  await updateWorkflow(id, (w) => {
    w.clips = w.clips.map((c) => ({ ...c, caption: captions[c.index] || c.caption }));
    w.status = 'ready';
    return w;
  });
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
  const outPath = path.join(OUTPUT_DIR, `${id}.mp4`);
  await renderCompilation({ workflowDir: dir, clips: w.clips, outputPath: outPath });
  const fw = await getWorkflow(id);
  fw.status = 'done';
  fw.outputPath = outPath;
  await saveWorkflow(fw);
}

export async function rejectWorkflow(id) {
  const w = await getWorkflow(id);
  if (!w) return;
  const dir = path.join(WORKFLOWS_DIR, id);
  await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  if (w.outputPath) await fs.rm(w.outputPath, { force: true }).catch(() => {});
  await deleteWorkflow(id);
}

export { listWorkflows, getWorkflow };
