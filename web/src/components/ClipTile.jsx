import React, { useRef, useState } from 'react';
import EditableText from './EditableText.jsx';

export default function ClipTile({
  clip,
  index,
  onCaptionChange,
  onSwap,
  swapEnabled,
  onRegenerate,
  draggable,
  isDragOver,
  onDragStart,
  onDragOver,
  onDragLeave,
  onDrop,
  onDragEnd,
}) {
  const [playing, setPlaying] = useState(false);
  const videoRef = useRef(null);

  if (!clip) {
    return (
      <div className="clip empty">
        <span>…</span>
      </div>
    );
  }

  return (
    <div
      className={`clip ${isDragOver ? 'drag-over' : ''} ${draggable ? 'draggable' : ''}`}
      draggable={draggable}
      onDragStart={onDragStart}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      onDragEnd={onDragEnd}
    >
      <div className="clip-media">
        {typeof clip.score === 'number' && (
          <span className="score-badge" title="Reddit upvotes">
            ⬆ {clip.score >= 1000 ? `${(clip.score / 1000).toFixed(1)}k` : clip.score}
          </span>
        )}
        {clip.type && clip.type !== 'reddit' && (
          <span className="source-badge" title={clip.type}>
            {clip.type === 'pexels' ? '🎬 Pexels' : clip.type}
          </span>
        )}
        {swapEnabled && (
          <button
            type="button"
            className="clip-swap"
            title="Swap this clip"
            onClick={(e) => {
              e.stopPropagation();
              onSwap(index);
            }}
          >
            🔄
          </button>
        )}
        {onRegenerate && (
          <button
            type="button"
            className="clip-regen"
            title="Re-roll this scene's image (keeps narration)"
            onClick={(e) => {
              e.stopPropagation();
              onRegenerate(index);
            }}
          >
            🎲
          </button>
        )}
        {playing ? (
          <>
            <video
              ref={videoRef}
              src={clip.videoUrl}
              autoPlay
              controls
              playsInline
              onEnded={() => setPlaying(false)}
            />
            <button
              type="button"
              className="clip-close"
              title="Close player"
              onClick={(e) => {
                e.stopPropagation();
                videoRef.current?.pause();
                setPlaying(false);
              }}
            >
              ✕
            </button>
          </>
        ) : (
          <button type="button" className="clip-play" onClick={() => setPlaying(true)}>
            <img src={clip.thumbUrl} alt="" />
            <span className="play-icon">▶</span>
          </button>
        )}
      </div>
      <div className="clip-meta" title={`${clip.title}\nr/${clip.subreddit} • u/${clip.author}`}>
        <span className="num">{index + 1}.</span>{' '}
        <EditableText
          value={clip.caption}
          onSave={(val) => onCaptionChange(index, val)}
          placeholder="(caption)"
          maxLength={120}
        />
      </div>
    </div>
  );
}
