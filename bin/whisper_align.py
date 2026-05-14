#!/usr/bin/env python3
"""Forced alignment via faster-whisper. Takes an audio file (and optionally
the expected text as a biasing prompt), runs Whisper with word-level
timestamps, and prints a JSON array of {word, start, end} to stdout.

Used by ffmpeg.js to time word-by-word captions to the actual TTS audio
rather than evenly distributing word slots across speech duration.

Requires: pip3 install faster-whisper (~80MB, plus ~150MB model on first run)
"""
import argparse
import json
import sys

DEFAULT_MODEL = 'base.en'  # 74M params, ~140MB, runs in <1s per scene on M1


def align(audio_path, expected_text=None, model_size=DEFAULT_MODEL):
    from faster_whisper import WhisperModel

    # 'auto' device picks GPU (CUDA/MPS) if available, falls back to CPU.
    # int8 quantization is fast and accurate enough for word timing.
    model = WhisperModel(model_size, device='auto', compute_type='int8')

    kwargs = {
        'word_timestamps': True,
        'beam_size': 5,
        'language': 'en',
        # Disable VAD filtering — for 5-sec narration clips it sometimes
        # eats the first/last words.
        'vad_filter': False,
    }
    # Bias transcription toward the expected text. Helps Whisper handle
    # phonetic respellings like "Myolneer" that aren't in normal training.
    if expected_text:
        kwargs['initial_prompt'] = expected_text

    segments, _info = model.transcribe(audio_path, **kwargs)

    words = []
    for segment in segments:
        for w in (segment.words or []):
            words.append({
                'word': w.word.strip(),
                'start': float(w.start),
                'end': float(w.end),
            })
    return words


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--audio', required=True)
    parser.add_argument('--text', default=None,
                        help='Expected text — biases transcription toward known content.')
    parser.add_argument('--model', default=DEFAULT_MODEL,
                        help='Whisper model size: tiny / base / small / medium / large.')
    args = parser.parse_args()

    try:
        words = align(args.audio, args.text, args.model)
        print(json.dumps(words))
    except ImportError as e:
        print(f'whisper_align: missing python dep ({e}). '
              f'Install with: pip3 install faster-whisper', file=sys.stderr)
        sys.exit(2)


if __name__ == '__main__':
    main()
