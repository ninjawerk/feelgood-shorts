import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import {
  createWorkflow,
  listWorkflows,
  getWorkflow,
  approveWorkflow,
  rejectWorkflow,
} from './src/workflow.js';

const app = express();
app.use(express.json());
app.use(express.static(path.resolve('public')));

app.get('/api/workflows', async (_req, res) => {
  const all = await listWorkflows();
  res.json(all.map(toClient));
});

app.post('/api/workflows', async (_req, res) => {
  try {
    const w = await createWorkflow();
    res.json(toClient(w));
  } catch (err) {
    res.status(500).json({ error: err.message });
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

// Serve thumbnails directly from data/workflows/{id}/thumb-{n}.jpg
app.get('/thumbs/:id/:name', (req, res) => {
  const { id, name } = req.params;
  if (!/^[a-f0-9-]+$/i.test(id) || !/^thumb-\d+\.jpg$/.test(name)) {
    return res.status(400).end();
  }
  const p = path.resolve('data/workflows', id, name);
  if (!fs.existsSync(p)) return res.status(404).end();
  res.sendFile(p);
});

// Serve rendered videos
app.get('/output/:name', (req, res) => {
  if (!/^[a-f0-9-]+\.mp4$/i.test(req.params.name)) return res.status(400).end();
  const p = path.resolve('data/output', req.params.name);
  if (!fs.existsSync(p)) return res.status(404).end();
  res.sendFile(p);
});

function toClient(w) {
  return {
    id: w.id,
    createdAt: w.createdAt,
    status: w.status,
    error: w.error,
    clips: (w.clips || []).map((c) => ({
      index: c.index,
      url: c.url,
      title: c.title,
      subreddit: c.subreddit,
      author: c.author,
      caption: c.caption,
      duration: c.duration,
      thumbUrl: `/thumbs/${w.id}/thumb-${c.index}.jpg`,
    })),
    outputUrl: w.outputPath ? `/output/${path.basename(w.outputPath)}` : null,
  };
}

const PORT = process.env.PORT || 3100;
app.listen(PORT, () => {
  console.log(`feelgood-shorts running on http://localhost:${PORT}`);
});
