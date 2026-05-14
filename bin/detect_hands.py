#!/usr/bin/env python3
"""ADetailer-style hand detector. Finds all hand-like regions (including
malformed ones — that's the whole point) in an image and writes a binary
mask covering them. The mask is later fed to img2img inpainting with a
focused prompt to fix anatomy.

Requires: pip3 install ultralytics opencv-python pillow numpy
Model: hand_yolov8n.pt from Bingsu/adetailer on Hugging Face (~6MB,
auto-downloaded on first run).
"""
import argparse
import os
import sys
import urllib.request
import numpy as np
import cv2


HAND_MODEL_URL = (
    'https://huggingface.co/Bingsu/adetailer/resolve/main/hand_yolov8n.pt'
)
HAND_MODEL_DIR = os.path.expanduser('~/.cache/feelgood-shorts')
HAND_MODEL_PATH = os.path.join(HAND_MODEL_DIR, 'hand_yolov8n.pt')


def ensure_model():
    if os.path.exists(HAND_MODEL_PATH) and os.path.getsize(HAND_MODEL_PATH) > 1_000_000:
        return
    os.makedirs(HAND_MODEL_DIR, exist_ok=True)
    print(f'[hands] downloading hand_yolov8n.pt → {HAND_MODEL_PATH}', file=sys.stderr)
    urllib.request.urlretrieve(HAND_MODEL_URL, HAND_MODEL_PATH)


def detect(image_path, mask_path, conf=0.3, expand=0.05):
    """Detect hands and write a binary mask. Uses ellipses (not rectangles)
    so the soft circular boundary doesn't cut hard through objects the hand
    is holding. `expand` grows the bbox slightly on each side for context."""
    ensure_model()
    from ultralytics import YOLO

    img = cv2.imread(image_path, cv2.IMREAD_COLOR)
    if img is None:
        print(f'cannot read {image_path}', file=sys.stderr)
        sys.exit(1)
    h, w = img.shape[:2]

    model = YOLO(HAND_MODEL_PATH)
    results = model(img, conf=conf, verbose=False)

    mask = np.zeros((h, w), dtype=np.uint8)
    count = 0
    for r in results:
        if r.boxes is None:
            continue
        for box in r.boxes.xyxy.cpu().numpy():
            x1, y1, x2, y2 = box
            bw = x2 - x1
            bh = y2 - y1
            pad_x = bw * expand
            pad_y = bh * expand
            x1 = max(0, int(x1 - pad_x))
            y1 = max(0, int(y1 - pad_y))
            x2 = min(w, int(x2 + pad_x))
            y2 = min(h, int(y2 + pad_y))
            # Ellipse instead of rectangle — smoother edges, less hard
            # discontinuity through objects the hand is holding.
            cx = (x1 + x2) // 2
            cy = (y1 + y2) // 2
            rx = max(8, (x2 - x1) // 2)
            ry = max(8, (y2 - y1) // 2)
            cv2.ellipse(mask, (cx, cy), (rx, ry), 0, 0, 360, 255, -1)
            count += 1

    cv2.imwrite(mask_path, mask)
    print(count)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--image', required=True)
    parser.add_argument('--mask', required=True)
    parser.add_argument('--conf', type=float, default=0.3)
    parser.add_argument('--expand', type=float, default=0.05)
    args = parser.parse_args()
    try:
        detect(args.image, args.mask, conf=args.conf, expand=args.expand)
    except ImportError as e:
        print(
            f'detect_hands: missing python deps ({e}). '
            f'Install with: pip3 install ultralytics opencv-python',
            file=sys.stderr,
        )
        sys.exit(2)


if __name__ == '__main__':
    main()
