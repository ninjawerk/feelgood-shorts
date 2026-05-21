"""
Quick smoke test for the CosyVoice 2 setup. Synthesizes one sentence with
one mood instruction and writes a WAV you can play to check the install
is working — without going through the full feelgood-shorts pipeline.

Usage:
  1. Make sure bin/cosyvoice_server.py is running.
  2. python3 bin/cosyvoice_test.py
       writes /tmp/cosyvoice-test.wav and tells you the path.

  3. Pick a different mood / text:
       python3 bin/cosyvoice_test.py --mood sad
       python3 bin/cosyvoice_test.py --text "Hello world." --mood excited
       python3 bin/cosyvoice_test.py --ref /path/to/other-reference.wav

  4. Loop through every mood to compare them:
       python3 bin/cosyvoice_test.py --all-moods
       (writes /tmp/cosyvoice-test-<mood>.wav per mood)

Exit code 0 means the server returned audio. Open the WAVs in QuickTime
or Finder to listen.
"""
import argparse
import json
import os
import sys
import urllib.request

# Keep this in sync with COSYVOICE_INSTRUCT_BY_MOOD in src/sources/tts.js.
MOOD_INSTRUCT = {
    'neutral': '',
    'tender': 'Speak softly and tenderly, intimate, like reading to a child.',
    'sad': 'Speak in a sad, slow, mournful tone, with a heavy heart.',
    'tense': 'Speak with quiet tension and urgency, low and withheld.',
    'awe': 'Speak in a hushed, awe-struck whisper, as if seeing something vast.',
    'excited': 'Speak with energy and excitement, brisk and breathless.',
    'triumphant': 'Speak triumphantly, with pride and warmth.',
    'hopeful': 'Speak warmly, with quiet hope.',
}

DEFAULT_TEXT = (
    "Two thousand years ago, in the heart of the Mongolian steppe, "
    "a man was buried where no one was ever meant to find him."
)


def synthesize(server, text, mood, out_path, ref_wav=None, speed=1.0):
    instruct = MOOD_INSTRUCT.get(mood, '') if mood else ''
    payload = {
        'text': text,
        'instruct': instruct or None,
        'speed': speed,
        'output_path': os.path.abspath(out_path),
        'ref_wav': ref_wav,
    }
    body = json.dumps(payload).encode('utf-8')
    req = urllib.request.Request(
        f'{server}/tts',
        data=body,
        headers={'content-type': 'application/json'},
        method='POST',
    )
    try:
        with urllib.request.urlopen(req, timeout=300) as r:
            data = json.loads(r.read())
    except urllib.error.URLError as e:
        sys.exit(
            f'Could not reach CosyVoice server at {server}.\n'
            f'Is `python3 bin/cosyvoice_server.py` running?\n'
            f'  ({e})'
        )
    except urllib.error.HTTPError as e:
        body = e.read().decode('utf-8', 'ignore')
        sys.exit(f'CosyVoice server returned HTTP {e.code}:\n{body}')

    sr = data.get('sample_rate', '?')
    label = f'mood={mood or "neutral"}' if mood else 'no mood'
    print(f'  ✓ {label}: {out_path} (sample_rate={sr})')


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--server', default=os.environ.get(
        'COSYVOICE_SERVER_URL', 'http://127.0.0.1:8333'
    ))
    ap.add_argument('--text', default=DEFAULT_TEXT)
    ap.add_argument('--mood', default='neutral', choices=list(MOOD_INSTRUCT))
    ap.add_argument('--all-moods', action='store_true',
                    help='Synthesize one file per mood for A/B comparison')
    ap.add_argument('--ref', default=None,
                    help='Override the reference WAV (defaults to env)')
    ap.add_argument('--speed', type=float, default=1.0)
    ap.add_argument('--out', default='/tmp/cosyvoice-test.wav')
    args = ap.parse_args()

    # Health check first so we fail fast with a clear message.
    try:
        with urllib.request.urlopen(f'{args.server}/health', timeout=10) as r:
            health = json.loads(r.read())
        print(f'[ok] server reachable, sample_rate={health.get("sample_rate")}, '
              f'default_ref_loaded={health.get("default_ref_loaded")}')
    except Exception as e:
        sys.exit(
            f'Could not reach CosyVoice server health at {args.server}/health.\n'
            f'Is `python3 bin/cosyvoice_server.py` running?\n'
            f'  ({e})'
        )

    if args.all_moods:
        print(f'Synthesizing every mood with text: {args.text!r}')
        for mood in MOOD_INSTRUCT:
            out = args.out.replace('.wav', f'-{mood}.wav')
            synthesize(args.server, args.text, mood, out, args.ref, args.speed)
        print('\nDone. Compare the files in /tmp/cosyvoice-test-*.wav.')
    else:
        print(f'Synthesizing mood={args.mood} with text: {args.text!r}')
        synthesize(args.server, args.text, args.mood, args.out,
                   args.ref, args.speed)
        print(f'\nDone. Play it:  open {args.out}')


if __name__ == '__main__':
    main()
