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

    depth = compute_depth(img)

    h, w = img.shape[:2]
    # Precompute base coordinate grids — reused per frame, just modulate.
    base_x = np.tile(np.arange(w, dtype=np.float32), (h, 1))
    base_y = np.tile(np.arange(h, dtype=np.float32).reshape(-1, 1), (1, w))

    # Randomize the camera motion per render so successive renders of the same
    # scene get different feels. Independent amplitudes per axis (horizontal
    # sway, vertical sway, or diagonal), random phase, random zoom direction.
    rng = np.random.default_rng(seed)
    amp_x = float(rng.uniform(-1.0, 1.0)) * max_shift_px
    amp_y = float(rng.uniform(-1.0, 1.0)) * max_shift_px
    phase_x = float(rng.uniform(0.0, 2.0 * np.pi))
    phase_y = float(rng.uniform(0.0, 2.0 * np.pi))
    # freq=0.5 → one-way drift (half a sine cycle across the clip);
    # freq=1.0 → round-trip sway (full cycle).
    freq = float(rng.choice([0.5, 1.0]))
    # Random zoom: in (+) or out (−), magnitude in [0.04, zoom_amount * 1.5].
    zoom_mag = float(rng.uniform(0.04, max(0.05, zoom_amount * 1.5)))
    zoom_sign = float(rng.choice([-1.0, 1.0]))
    zoom_delta = zoom_mag * zoom_sign

    print(
        f'[parallax] motion seed={seed} amp_x={amp_x:+.1f} amp_y={amp_y:+.1f} '
        f'freq={freq} zoom={zoom_delta:+.3f}',
        file=sys.stderr,
    )

    fourcc = cv2.VideoWriter_fourcc(*'mp4v')
    writer = cv2.VideoWriter(output_path, fourcc, fps, (out_w, out_h))
    if not writer.isOpened():
        raise RuntimeError(f'cannot open writer for {output_path}')

    total_frames = max(1, int(round(duration_sec * fps)))
    # Center-crop offsets for the final output (constant per frame).
    cy0 = (h - out_h) // 2
    cx0 = (w - out_w) // 2

    for f in range(total_frames):
        t = f / max(1, total_frames - 1)  # 0..1
        pan_x = amp_x * np.sin(2.0 * np.pi * freq * t + phase_x)
        pan_y = amp_y * np.sin(2.0 * np.pi * freq * t + phase_y)
        # Start at zoom=1, drift to 1 + zoom_delta over the clip (positive
        # = zoom in, negative = zoom out).
        zoom = 1.0 + zoom_delta * t
        # Foreground pixels (depth ≈ 1) shift by the full pan; background
        # pixels (depth ≈ 0) barely shift — depth-aware parallax.
        disp_x = (depth * pan_x).astype(np.float32)
        disp_y = (depth * pan_y).astype(np.float32)
        map_x = base_x + disp_x
        map_y = base_y + disp_y
        # Apply zoom around center.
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
        )
    except ImportError as e:
        print(f'depth_parallax: missing python deps ({e}). '
              f'Install with: pip3 install torch torchvision opencv-python pillow numpy',
              file=sys.stderr)
        sys.exit(2)


if __name__ == '__main__':
    main()
