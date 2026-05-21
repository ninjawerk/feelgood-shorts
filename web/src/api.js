async function json(method, url, body) {
  const opts = { method, headers: {} };
  if (body !== undefined) {
    opts.headers['content-type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(url, opts);
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || `HTTP ${res.status}`);
  }
  if (res.status === 204) return null;
  const ct = res.headers.get('content-type') || '';
  return ct.includes('application/json') ? res.json() : null;
}

export const api = {
  listWorkflows: () => json('GET', '/api/workflows'),
  createWorkflow: ({ profileId, prompt, manualCandidates, sourceMode } = {}) =>
    json('POST', '/api/workflows', { profileId, prompt, manualCandidates, sourceMode }),
  searchPexels: (q) => json('GET', `/api/pexels/search?q=${encodeURIComponent(q)}`),
  patchWorkflow: (id, patch) => json('PATCH', `/api/workflows/${id}`, patch),
  swapClip: (id, slotIndex, candidateUrl) =>
    json('POST', `/api/workflows/${id}/swap`, { slotIndex, candidateUrl }),
  reorderClips: (id, newOrder) => json('POST', `/api/workflows/${id}/reorder`, { newOrder }),
  rerenderWorkflow: (id) => json('POST', `/api/workflows/${id}/rerender`),
  retryWorkflow: (id) => json('POST', `/api/workflows/${id}/retry`),
  startStoryGeneration: (id) => json('POST', `/api/workflows/${id}/start-prep`),
  regenerateAssets: (id) => json('POST', `/api/workflows/${id}/regenerate-assets`),
  rebuildPrompts: (id) => json('POST', `/api/workflows/${id}/rebuild-prompts`),
  regenerateScene: (id, sceneIndex) =>
    json('POST', `/api/workflows/${id}/regenerate-scene`, { sceneIndex }),
  generateVariants: (id, sceneIndex, count = 5) =>
    json('POST', `/api/workflows/${id}/scene-variants`, { sceneIndex, count }),
  pickVariant: (id, sceneIndex, variantIdx) =>
    json('POST', `/api/workflows/${id}/pick-variant`, { sceneIndex, variantIdx }),
  startVariantsMode: (id, count = 5) =>
    json('POST', `/api/workflows/${id}/start-variants-mode`, { count }),
  renderClipsFromVariants: (id) =>
    json('POST', `/api/workflows/${id}/render-clips-from-variants`),
  upgradePicks: (id) =>
    json('POST', `/api/workflows/${id}/upgrade-picks`),
  rerenderClips: (id) =>
    json('POST', `/api/workflows/${id}/rerender-clips`),
  rerenderScene: (id, sceneIndex) =>
    json('POST', `/api/workflows/${id}/rerender-scene`, { sceneIndex }),
  animateScene: (id, sceneIndex) =>
    json('POST', `/api/workflows/${id}/animate-scene`, { sceneIndex }),
  rerenderAudio: (id) => json('POST', `/api/workflows/${id}/rerender-audio`),
  rerenderSceneAudio: (id, sceneIndex) =>
    json('POST', `/api/workflows/${id}/rerender-audio`, { sceneIndex }),
  listVoices: () => json('GET', '/api/tts/voices'),
  ttsStatus: () => json('GET', '/api/tts/status'),
  listVoiceLibrary: () => json('GET', '/api/voices'),
  selectVoice: (id) => json('POST', '/api/voices/select', { id }),
  deleteVoice: (id) => json('DELETE', `/api/voices/${id}`),
  uploadVoice: async (file, { label, description, refText } = {}) => {
    const fd = new FormData();
    fd.append('file', file);
    if (label) fd.append('label', label);
    if (description) fd.append('description', description);
    if (refText) fd.append('refText', refText);
    const res = await fetch('/api/voices/upload', { method: 'POST', body: fd });
    if (!res.ok) throw new Error((await res.json()).error || 'upload failed');
    return res.json();
  },
  approveWorkflow: (id) => json('POST', `/api/workflows/${id}/approve`),
  rejectWorkflow: (id) => json('POST', `/api/workflows/${id}/reject`),
  uploadWorkflow: (id) => json('POST', `/api/workflows/${id}/upload`),
  listProfiles: () => json('GET', '/api/profiles'),
  updateProfile: (id, patch) => json('PATCH', `/api/profiles/${id}`, patch),
  deleteProfile: (id) => json('DELETE', `/api/profiles/${id}`),
  channelAnalytics: (profileId, { days = 28, topN = 10 } = {}) =>
    json('GET', `/api/profiles/${profileId}/analytics?days=${days}&topN=${topN}`),
  dashboardAnalytics: (profileId, { days = 28 } = {}) =>
    json('GET', `/api/profiles/${profileId}/dashboard?days=${days}`),
  workflowAnalytics: (id, { days = 90 } = {}) =>
    json('GET', `/api/workflows/${id}/analytics?days=${days}`),
  listMusic: () => json('GET', '/api/music'),
  uploadMusic: async (file) => {
    const fd = new FormData();
    fd.append('file', file);
    const res = await fetch('/api/music/upload', { method: 'POST', body: fd });
    if (!res.ok) throw new Error((await res.json()).error || 'upload failed');
    return res.json();
  },
  deleteMusic: (name) => json('DELETE', `/api/music/${encodeURIComponent(name)}`),
  listSfx: () => json('GET', '/api/sfx'),
  deleteSfx: (id) => json('DELETE', `/api/sfx/${id}`),
  searchSfx: (q) => json('GET', `/api/sfx/search?q=${encodeURIComponent(q)}`),
  importFreesound: (freesoundId) => json('POST', '/api/sfx/import-freesound', { freesoundId }),
  importMyinstants: (pageUrl) => json('POST', '/api/sfx/import-myinstants', { pageUrl }),
  uploadSfx: async (file) => {
    const fd = new FormData();
    fd.append('file', file);
    const res = await fetch('/api/sfx/upload', { method: 'POST', body: fd });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: res.statusText }));
      throw new Error(err.error || `HTTP ${res.status}`);
    }
    return res.json();
  },
  applySfx: (id) => json('POST', `/api/workflows/${id}/apply-sfx`),
};
