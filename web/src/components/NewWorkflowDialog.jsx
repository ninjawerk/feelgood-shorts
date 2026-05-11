import React, { useEffect, useState } from 'react';

export default function NewWorkflowDialog({ open, profile, onClose, onSubmit }) {
  const [prompt, setPrompt] = useState('');
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    if (open) {
      setPrompt('');
      setCreating(false);
    }
  }, [open]);

  if (!open) return null;

  const submit = async () => {
    if (!prompt.trim()) return;
    setCreating(true);
    try {
      await onSubmit({ prompt: prompt.trim(), sourceMode: 'story' });
    } finally {
      setCreating(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h2>＋ New story</h2>
        <p className="modal-hint">
          Workflow target: <strong>{profile?.channelTitle}</strong>
        </p>

        <label className="settings-label">
          Story prompt
          <textarea
            rows={5}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="A brave red fox crosses a misty bridge to find a lost lantern. Cozy, watercolor storybook feel."
            autoFocus
          />
          <span className="hint">
            Gemini turns this into a 10-scene script. Draw Things must be running locally with
            Server Mode enabled.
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
