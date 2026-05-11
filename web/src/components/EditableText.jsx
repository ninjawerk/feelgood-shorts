import React, { useEffect, useRef, useState } from 'react';

export default function EditableText({ value, onSave, disabled, placeholder, maxLength, multiline }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const ref = useRef(null);

  useEffect(() => setDraft(value), [value]);
  useEffect(() => {
    if (editing && ref.current) {
      ref.current.focus();
      if (ref.current.select) ref.current.select();
    }
  }, [editing]);

  const commit = async () => {
    const next = draft.trim();
    setEditing(false);
    if (next !== (value || '').trim()) {
      try {
        await onSave(next);
      } catch (err) {
        alert(`Save failed: ${err.message}`);
        setDraft(value);
      }
    }
  };

  if (disabled || !editing) {
    return (
      <span
        className={`editable-text ${disabled ? 'disabled' : ''}`}
        onClick={() => !disabled && setEditing(true)}
        title={disabled ? '' : 'Click to edit'}
      >
        {value || <em className="placeholder">{placeholder || '(empty)'}</em>}
      </span>
    );
  }

  if (multiline) {
    return (
      <textarea
        ref={ref}
        className="editable-input"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            setDraft(value);
            setEditing(false);
          }
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) commit();
        }}
        maxLength={maxLength}
      />
    );
  }

  return (
    <input
      ref={ref}
      className="editable-input"
      type="text"
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') commit();
        if (e.key === 'Escape') {
          setDraft(value);
          setEditing(false);
        }
      }}
      maxLength={maxLength}
    />
  );
}
