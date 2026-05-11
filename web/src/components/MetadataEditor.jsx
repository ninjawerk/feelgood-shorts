import React, { useState } from 'react';
import { api } from '../api.js';

export default function MetadataEditor({ workflow: w, expanded, setExpanded, onChange }) {
  const meta = w.metadata || {};
  const [title, setTitle] = useState(meta.title || '');
  const [description, setDescription] = useState(meta.description || '');
  const [tagsCsv, setTagsCsv] = useState((meta.tags || []).join(', '));
  const [privacy, setPrivacy] = useState(meta.privacyStatus || 'private');
  const [saving, setSaving] = useState(false);

  React.useEffect(() => {
    setTitle(w.metadata?.title || '');
    setDescription(w.metadata?.description || '');
    setTagsCsv((w.metadata?.tags || []).join(', '));
    setPrivacy(w.metadata?.privacyStatus || 'private');
  }, [w.id, w.metadata?.title, w.metadata?.description, w.metadata?.tags?.length, w.metadata?.privacyStatus]);

  const save = async () => {
    setSaving(true);
    try {
      await api.patchWorkflow(w.id, {
        overrides: {
          title,
          description,
          tags: tagsCsv.split(',').map((t) => t.trim()).filter(Boolean),
          privacyStatus: privacy,
        },
      });
      await onChange();
    } catch (err) {
      alert(`Save failed: ${err.message}`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <details className="meta-editor" open={expanded} onToggle={(e) => setExpanded(e.target.open)}>
      <summary>📝 YouTube metadata</summary>
      <div className="meta-grid">
        <label>
          Title <span className="char-count">{title.length}/100</span>
          <input
            type="text"
            value={title}
            maxLength={100}
            onChange={(e) => setTitle(e.target.value)}
            onBlur={save}
          />
        </label>
        <label>
          Description <span className="char-count">{description.length}/5000</span>
          <textarea
            rows={8}
            value={description}
            maxLength={5000}
            onChange={(e) => setDescription(e.target.value)}
            onBlur={save}
          />
        </label>
        <label>
          Tags (comma-separated)
          <input type="text" value={tagsCsv} onChange={(e) => setTagsCsv(e.target.value)} onBlur={save} />
        </label>
        <label>
          Privacy
          <select value={privacy} onChange={(e) => { setPrivacy(e.target.value); save(); }}>
            <option value="private">🔒 Private</option>
            <option value="unlisted">🔗 Unlisted</option>
            <option value="public">🌍 Public</option>
          </select>
        </label>
        {saving && <span className="saving">Saving…</span>}
      </div>
    </details>
  );
}
