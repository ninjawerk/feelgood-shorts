#!/usr/bin/env python3
"""Depth-aware parallax animation from a still image.

Reads an image, computes a depth map via MiDaS, then renders a 1080x1920 mp4
with subtle camera motion that respects depth — foreground pixels move more
than background, giving a pseudo-3D / cinematic feel without per-frame AI
regeneration (so faces and hands stay clean).

Requires: pip3 install torch torchvision opencv-python pillow numpy
The MiDaS model downloads automatically via torch.hub on first run (~85MB).
"""
import argparse
import os
import sys
import numpy as np
import cv2

# Cache the model + transform across calls within a single process.
_midas = None
_transform = None
_device = None


def load_midas():
    global _midas, _transform, _device
    if _midas is not None:
        return
    # torch.hub asks "trust this repo? (y/N)" via input() the first time it
    # fetches a github repo. We spawn this script from Node without an
    # interactive stdin, so input() raises EOFError. trust_repo=True covers
    # the top-level load but not transitive ones (MiDaS itself calls hub.load
    # for its efficientnet backbone). Catch-all: monkey-patch input to auto-yes.
    import builtins
    builtins.input = lambda *_a, **_kw: 'y'

    import torch
    _device = (
        'mps' if torch.backends.mps.is_available()
        else 'cuda' if torch.cuda.is_available()
        else 'cpu'
    )
    print(f'[parallax] loading MiDaS on {_device}…', file=sys.stderr)
    # MiDaS moved from intel-isl/MiDaS to isl-org/MiDaS.
    _midas = torch.hub.load('isl-org/MiDaS', 'MiDaS_small', trust_repo='all')
    _midas.to(_device).eval()
    transforms = torch.hub.load('isl-org/MiDaS', 'transforms', trust_repo='all')
    _transform = transforms.small_transform


def compute_depth(bgr_img):
    """Return a float32 depth map (0=far, 1=near) at the input image's size."""
    import torch
    load_midas()
    rgb = cv2.cvtColor(bgr_img, cv2.COLOR_BGR2RGB)
    batch = _transform(rgb).to(_device)
    with torch.no_grad():
        pred = _midas(batch)
        pred = torch.nn.functional.interpolate(
            pred.unsqueeze(1),
            size=rgb.shape[:2],
            mode='bicubic',
            align_corners=False,
        ).squeeze().cpu().numpy()
    p_min, p_max = float(pred.min()), float(pred.max())
    if p_max - p_min < 1e-9:
        return np.zeros_like(pred, dtype=np.float32)
    depth = (pred - p_min) / (p_max - p_min)
    return depth.astype(np.float32)


# ── Mood-driven motion presets ─────────────────────────────────────────
# Each preset returns the set of motion knobs the per-frame loop reads.
#   pan_amp_x / pan_amp_y      → pixels of peak pan in each axis
#   pan_freq                   → 0.5 = one-way drift (half sine), 1.0 = sway
#   phase_x / phase_y          → starting phase (radians)
#   zoom_start, zoom_end       → zoom at t=0 and t=1 (1.0 = no zoom)
#   shake_px                   → per-frame random jitter magnitude
#   depth_weight               → 0.0 = no depth parallax, 1.0 = full
#
# Most presets are deterministic in shape; small randomness keeps successive
# renders of the same scene from feeling identical.
# depth_weight controls how much foreground pixels move MORE than background.
# Higher = stronger 3D parallax, but also more facial distortion when MiDaS
# misjudges where a face ends. Lower = more uniform pan, less warping.
# Tuned down across the board after observing distortion on close-ups.
MOOD_STYLES = {
    # Sad / tender: stillness reads as weight. Almost no parallax.
    'sad':        {'mode': 'static_or_gentle', 'depth_weight': 0.25},
    'tender':     {'mode': 'static_or_gentle', 'depth_weight': 0.25},
    # Awe: vastness — but subtle now, was too aggressive before.
    'awe':        {'mode': 'awe',              'depth_weight': 0.40},
    # Tense: push-in with barely-there shake.
    'tense':      {'mode': 'push_in_shake',    'depth_weight': 0.45},
    # Excited: faster motion with mild parallax.
    'excited':    {'mode': 'fast_pan_shake',   'depth_weight': 0.55},
    # Triumphant: pull-out reveal.
    'triumphant': {'mode': 'slow_pull_out',    'depth_weight': 0.45},
    # Hopeful: gentle push-in. Soft.
    'hopeful':    {'mode': 'gentle_push_in',   'depth_weight': 0.35},
    # Neutral / unknown: the classic ken-burns sway, restrained.
    'neutral':    {'mode': 'kenburns',         'depth_weight': 0.55},
}


def motion_params(mood, duration_sec, max_shift_px, zoom_amount, rng):
    """Return a dict of motion knobs for the per-frame loop, given a mood."""
    style = MOOD_STYLES.get(mood, MOOD_STYLES['neutral'])
    mode = style['mode']
    depth_weight = style['depth_weight']

    # Duration-aware velocity cap: short clips get proportionally less sweep
    # so we don't cram a full motion arc into 2 seconds.
    duration_scale = min(1.0, duration_sec / 5.0)
    eff_shift = max_shift_px * duration_scale
    eff_zoom = zoom_amount * duration_scale

    # Hard cut-off: clips < 1.2s are static regardless of mood. Anything
    # shorter reads as a glitch.
    if duration_sec < 1.2:
        mode = 'static'

    if mode == 'static' or (mode == 'static_or_gentle' and rng.random() < 0.5):
        # No motion at all — let the image breathe.
        return dict(
            pan_amp_x=0.0, pan_amp_y=0.0, pan_freq=0.5,
            phase_x=0.0, phase_y=0.0,
            zoom_start=1.0, zoom_end=1.0,
            shake_px=0.0, depth_weight=depth_weight,
        )

    if mode == 'static_or_gentle':
        # Very subtle drift only — barely perceptible.
        return dict(
            pan_amp_x=eff_shift * 0.25 * float(rng.choice([-1.0, 1.0])),
            pan_amp_y=eff_shift * 0.15 * float(rng.choice([-1.0, 1.0])),
            pan_freq=0.5, phase_x=0.0, phase_y=0.0,
            zoom_start=1.0, zoom_end=1.0 + eff_zoom * 0.3,
            shake_px=0.0, depth_weight=depth_weight,
        )

    if mode == 'awe':
        # 50/50 between gentle vertical drift and slow pull-out. Both kept
        # restrained — earlier values warped faces in close-ups.
        if rng.random() < 0.5:
            direction = float(rng.choice([-1.0, 1.0]))
            return dict(
                pan_amp_x=0.0,
                pan_amp_y=eff_shift * 0.5 * direction,
                pan_freq=0.5, phase_x=0.0, phase_y=0.0,
                zoom_start=1.0, zoom_end=1.0 + eff_zoom * 0.25,
                shake_px=0.0, depth_weight=depth_weight,
            )
        else:
            return dict(
                pan_amp_x=eff_shift * 0.1 * float(rng.choice([-1.0, 1.0])),
                pan_amp_y=eff_shift * 0.1 * float(rng.choice([-1.0, 1.0])),
                pan_freq=0.5, phase_x=0.0, phase_y=0.0,
                zoom_start=1.0 + eff_zoom * 0.8, zoom_end=1.0,
                shake_px=0.0, depth_weight=depth_weight,
            )

    if mode == 'push_in_shake':
        # Tense: stronger sustained push-in instead of camera shake. The
        # narrowing frame alone reads as building pressure — shake just
        # looked like a tremor.
        return dict(
            pan_amp_x=eff_shift * 0.15 * float(rng.choice([-1.0, 1.0])),
            pan_amp_y=eff_shift * 0.1 * float(rng.choice([-1.0, 1.0])),
            pan_freq=0.5, phase_x=0.0, phase_y=0.0,
            zoom_start=1.0, zoom_end=1.0 + eff_zoom * 2.2,
            shake_px=0.0, depth_weight=depth_weight,
        )

    if mode == 'fast_pan_shake':
        # Excited: gentle sway (pan_freq=1.0 → full there-and-back sine
        # cycle) + brisk zoom-in. The oscillation reads as kinetic energy
        # without the rattling vibe a literal shake had.
        return dict(
            pan_amp_x=eff_shift * 0.5 * float(rng.choice([-1.0, 1.0])),
            pan_amp_y=eff_shift * 0.15 * float(rng.choice([-1.0, 1.0])),
            pan_freq=1.0, phase_x=0.0, phase_y=0.0,
            zoom_start=1.0, zoom_end=1.0 + eff_zoom * 0.6,
            shake_px=0.0, depth_weight=depth_weight,
        )

    if mode == 'slow_pull_out':
        # The climax reveal. Start tight, pull back to show the whole scene.
        return dict(
            pan_amp_x=eff_shift * 0.15 * float(rng.choice([-1.0, 1.0])),
            pan_amp_y=eff_shift * 0.15 * float(rng.choice([-1.0, 1.0])),
            pan_freq=0.5, phase_x=0.0, phase_y=0.0,
            zoom_start=1.0 + eff_zoom * 1.8, zoom_end=1.0,
            shake_px=0.0, depth_weight=depth_weight,
        )

    if mode == 'gentle_push_in':
        # Soft, optimistic creep forward.
        return dict(
            pan_amp_x=eff_shift * 0.25 * float(rng.choice([-1.0, 1.0])),
            pan_amp_y=eff_shift * 0.15 * float(rng.choice([-1.0, 1.0])),
            pan_freq=0.5, phase_x=0.0, phase_y=0.0,
            zoom_start=1.0, zoom_end=1.0 + eff_zoom * 0.9,
            shake_px=0.0, depth_weight=depth_weight,
        )

    # 'kenburns' default — the classic random pan + zoom.
    amp_x = float(rng.uniform(-1.0, 1.0)) * eff_shift
    amp_y = float(rng.uniform(-1.0, 1.0)) * eff_shift
    pan_freq = 0.5 if duration_sec < 4.0 else float(rng.choice([0.5, 1.0]))
    zoom_mag = float(rng.uniform(0.04, max(0.05, eff_zoom * 1.5))) * duration_scale
    zoom_sign = float(rng.choice([-1.0, 1.0]))
    return dict(
        pan_amp_x=amp_x, pan_amp_y=amp_y,
        pan_freq=pan_freq,
        phase_x=float(rng.uniform(0.0, 2.0 * np.pi)),
        phase_y=float(rng.uniform(0.0, 2.0 * np.pi)),
        zoom_start=1.0, zoom_end=1.0 + zoom_mag * zoom_sign,
        shake_px=0.0, depth_weight=depth_weight,
    )


def render_parallax_video(
    image_path,
    output_path,
    duration_sec,
    out_w=1080,
    out_h=1920,
    fps=30,
    max_shift_px=40.0,
    zoom_amount=0.08,
    seed=None,
    mood='neutral',
):
    img = cv2.imread(image_path, cv2.IMREAD_COLOR)
    if img is None:
        raise RuntimeError(f'cannot read image: {image_path}')

    # Pre-scale source so it covers (out_h x 1.2) x (out_w x 1.2) — gives headroom
    # for the warp + crop without exposing borders.
    head_h, head_w = int(out_h * 1.2), int(out_w * 1.2)
    src_h, src_w = img.shape[:2]
    scale = max(head_h / src_h, head_w / src_w)
    new_h, new_w = int(round(src_h * scale)), int(round(src_w * scale))
    img = cv2.resize(img, (new_w, new_h), interpolation=cv2.INTER_LANCZOS4)
    sy = (new_h - head_h) // 2
    sx = (new_w - head_w) // 2
    img = img[sy:sy + head_h, sx:sx + head_w]

    rng = np.random.default_rng(seed)
    params = motion_params(
        mood=mood,
        duration_sec=duration_sec,
        max_shift_px=max_shift_px,
        zoom_amount=zoom_amount,
        rng=rng,
    )

    # Skip MiDaS for moves that don't use depth parallax — saves 2-4s/scene.
    h, w = img.shape[:2]
    needs_depth = params['depth_weight'] > 0.0 and (
        abs(params['pan_amp_x']) > 0.5 or abs(params['pan_amp_y']) > 0.5
    )
    depth = compute_depth(img) if needs_depth else np.ones((h, w), dtype=np.float32)

    base_x = np.tile(np.arange(w, dtype=np.float32), (h, 1))
    base_y = np.tile(np.arange(h, dtype=np.float32).reshape(-1, 1), (1, w))

    print(
        f'[parallax] mood={mood} seed={seed} dur={duration_sec:.2f}s '
        f'pan=({params["pan_amp_x"]:+.1f},{params["pan_amp_y"]:+.1f}) '
        f'zoom={params["zoom_start"]:.2f}->{params["zoom_end"]:.2f} '
        f'shake={params["shake_px"]:.1f} depth_w={params["depth_weight"]:.2f} '
        f'midas={"on" if needs_depth else "skipped"}',
        file=sys.stderr,
    )

    fourcc = cv2.VideoWriter_fourcc(*'mp4v')
    writer = cv2.VideoWriter(output_path, fourcc, fps, (out_w, out_h))
    if not writer.isOpened():
        raise RuntimeError(f'cannot open writer for {output_path}')

    total_frames = max(1, int(round(duration_sec * fps)))
    cy0 = (h - out_h) // 2
    cx0 = (w - out_w) // 2

    # Pre-sample handheld jitter so it's deterministic per (seed, frame).
    shake_rng = np.random.default_rng((seed or 0) + 7919)
    shake_x_samples = shake_rng.normal(0, 1, total_frames) * params['shake_px']
    shake_y_samples = shake_rng.normal(0, 1, total_frames) * params['shake_px']

    amp_x = params['pan_amp_x']
    amp_y = params['pan_amp_y']
    pan_freq = params['pan_freq']
    phase_x = params['phase_x']
    phase_y = params['phase_y']
    zoom_start = params['zoom_start']
    zoom_end = params['zoom_end']
    depth_w = params['depth_weight']

    for f in range(total_frames):
        t = f / max(1, total_frames - 1)  # 0..1
        pan_x = amp_x * np.sin(2.0 * np.pi * pan_freq * t + phase_x)
        pan_y = amp_y * np.sin(2.0 * np.pi * pan_freq * t + phase_y)
        # Linear zoom_start -> zoom_end (push-in if end > start, pull-out
        # if start > end, none if equal).
        zoom = zoom_start + (zoom_end - zoom_start) * t
        # depth_w mixes between "pure depth parallax" (1.0 = foreground
        # moves, background still) and "uniform pan" (0.0 = whole frame
        # shifts together). Lower values = subtler 3D feel.
        depth_factor = depth_w * depth + (1.0 - depth_w)
        disp_x = (depth_factor * pan_x).astype(np.float32)
        disp_y = (depth_factor * pan_y).astype(np.float32)
        disp_x += float(shake_x_samples[f])
        disp_y += float(shake_y_samples[f])
        map_x = base_x + disp_x
        map_y = base_y + disp_y
        # Zoom around the centre of the headroom-cropped image.
        cx, cy = w / 2.0, h / 2.0
        map_x = cx + (map_x - cx) / zoom
        map_y = cy + (map_y - cy) / zoom
        warped = cv2.remap(
            img,
            map_x,
            map_y,
            interpolation=cv2.INTER_LANCZOS4,
            borderMode=cv2.BORDER_REPLICATE,
        )
        frame = warped[cy0:cy0 + out_h, cx0:cx0 + out_w]
        writer.write(frame)

    writer.release()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--image', required=True)
    parser.add_argument('--output', required=True)
    parser.add_argument('--duration', type=float, required=True)
    parser.add_argument('--width', type=int, default=1080)
    parser.add_argument('--height', type=int, default=1920)
    parser.add_argument('--fps', type=int, default=30)
    parser.add_argument('--max-shift', type=float, default=40.0)
    parser.add_argument('--zoom', type=float, default=0.08)
    parser.add_argument(
        '--seed',
        type=int,
        default=None,
        help='RNG seed for motion params. Omit for fresh random motion each run.',
    )
    parser.add_argument(
        '--mood',
        type=str,
        default='neutral',
        choices=list(MOOD_STYLES.keys()),
        help='Emotional register of the scene — drives motion style.',
    )
    args = parser.parse_args()

    if not os.path.exists(args.image):
        print(f'image not found: {args.image}', file=sys.stderr)
        sys.exit(1)

    try:
        render_parallax_video(
            image_path=args.image,
            output_path=args.output,
            duration_sec=args.duration,
            out_w=args.width,
            out_h=args.height,
            fps=args.fps,
            max_shift_px=args.max_shift,
            zoom_amount=args.zoom,
            seed=args.seed,
            mood=args.mood,
        )
    except ImportError as e:
        print(f'depth_parallax: missing python deps ({e}). '
              f'Install with: pip3 install torch torchvision opencv-python pillow numpy',
              file=sys.stderr)
        sys.exit(2)


if __name__ == '__main__':
    main()
