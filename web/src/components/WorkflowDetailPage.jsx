import React from 'react';
import WorkflowCard from './WorkflowCard.jsx';

export default function WorkflowDetailPage({
  workflow,
  profiles,
  onBack,
  onChange,
  onOpenUploader,
}) {
  if (!workflow) {
    return (
      <div className="detail-page">
        <button className="back-link" onClick={onBack}>
          ← Back
        </button>
        <div className="list-empty">Workflow not found.</div>
      </div>
    );
  }

  return (
    <div className="detail-page">
      <button className="back-link" onClick={onBack}>
        ← Back to list
      </button>

      <WorkflowCard
        workflow={workflow}
        profiles={profiles}
        onChange={onChange}
        onOpenUploader={onOpenUploader}
      />
    </div>
  );
}
