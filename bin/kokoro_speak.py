#!/usr/bin/env python3
"""Minimal Kokoro TTS bridge for feelgood-shorts.

Reads narration text from stdin, writes WAV to --output. Invoked from Node's
TTS provider when TTS_PROVIDER=kokoro.

Requires: pip3 install kokoro-onnx soundfile
"""
import argparse
import sys
import os


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", required=True, help="Path to kokoro-v*.onnx")
    parser.add_argument("--voices", required=True, help="Path to voices-v*.bin")
    parser.add_argument("--voice", default="af_bella", help="Voice id, e.g. af_bella")
    parser.add_argument("--speed", type=float, default=1.0)
    parser.add_argument("--lang", default="en-us")
    parser.add_argument("--output", required=True, help="Output WAV path")
    args = parser.parse_args()

    text = sys.stdin.read().strip()
    if not text:
        print("kokoro_speak: empty input", file=sys.stderr)
        sys.exit(1)
    if not os.path.exists(args.model):
        print(f"kokoro_speak: model not found at {args.model}", file=sys.stderr)
        sys.exit(2)
    if not os.path.exists(args.voices):
        print(f"kokoro_speak: voices not found at {args.voices}", file=sys.stderr)
        sys.exit(2)

    try:
        from kokoro_onnx import Kokoro
        import soundfile as sf
    except ImportError as e:
        print(f"kokoro_speak: missing python deps ({e}). "
              f"Install with: pip3 install kokoro-onnx soundfile", file=sys.stderr)
        sys.exit(3)

    kokoro = Kokoro(args.model, args.voices)
    samples, sample_rate = kokoro.create(
        text, voice=args.voice, speed=args.speed, lang=args.lang
    )
    sf.write(args.output, samples, sample_rate)


if __name__ == "__main__":
    main()
