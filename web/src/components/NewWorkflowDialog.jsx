import React, { useEffect, useState } from 'react';

export default function NewWorkflowDialog({ open, profile, videoMode = 'short', onClose, onSubmit }) {
  const [prompt, setPrompt] = useState('');
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    if (open) {
      setPrompt('');
      setCreating(false);
    }
  }, [open]);

  if (!open) return null;

  const isLong = videoMode === 'long';

  const submit = async () => {
    if (!prompt.trim()) return;
    setCreating(true);
    try {
      await onSubmit({ prompt: prompt.trim(), sourceMode: 'story', videoMode });
    } finally {
      setCreating(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h2>＋ New {isLong ? 'long-form story' : 'story'}</h2>
        <p className="modal-hint">
          Workflow target: <strong>{profile?.channelTitle}</strong>{' '}
          <span className="hint">
            · {isLong ? '10 scenes · ~12 min · documentary pacing' : '20 scenes · ~60s · Shorts pacing'}
          </span>
        </p>

        <label className="settings-label">
          Story prompt
          <textarea
            rows={5}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder={
              isLong
                ? 'In the highlands of northern Ethiopia, in a small chapel beside an old church, lies what may be the most contested holy object in the world… Tell the full history. Atmospheric, slow, documentary tone.'
                : 'A brave red fox crosses a misty bridge to find a lost lantern. Cozy, watercolor storybook feel.'
            }
            autoFocus
          />
          <span className="hint">
            {isLong
              ? 'Generates a ~10-scene long-form script (~12 min). Each scene gets 4-6 sentences. Slow narrator pacing.'
              : 'Gemini turns this into a 20-scene Shorts script (~60s). Draw Things must be running locally with Server Mode enabled.'}
          </span>
        </label>

        <div className="modal-actions">
          <button className="secondary" onClick={onClose} disabled={creating}>
            Cancel
          </button>
          <button onClick={submit} disabled={creating || !prompt.trim()}>
            {creating ? 'Starting…' : 'Generate story'}
          </button>
        </div>
      </div>
    </div>
  );
}
