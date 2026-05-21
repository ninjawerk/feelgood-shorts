#!/bin/bash
# Convenience wrapper that activates the CosyVoice venv and exports the
# COSYVOICE_* env vars from feelgood-shorts/.env, then starts the TTS
# server defined in bin/cosyvoice_server.py.
#
# Run from anywhere:
#     ./bin/cosyvoice_start.sh
#
# Stop with Ctrl-C.
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="$REPO_DIR/.env"

if [[ ! -f "$ENV_FILE" ]]; then
  echo "Missing .env at $ENV_FILE"
  exit 1
fi

# Export all COSYVOICE_* vars from .env. Tolerant of comments and blank
# lines. Doesn't run user-supplied shell — splits on first `=`.
while IFS= read -r line; do
  case "$line" in
    COSYVOICE_*=*)
      key="${line%%=*}"
      val="${line#*=}"
      export "$key=$val"
      ;;
  esac
done < "$ENV_FILE"

: "${COSYVOICE_PATH:?COSYVOICE_PATH not set in .env}"

# Use the venv python that has all CosyVoice deps installed.
VENV_PY="$COSYVOICE_PATH/venv/bin/python"
if [[ ! -x "$VENV_PY" ]]; then
  echo "venv python not found at $VENV_PY"
  echo "Did the install finish? Try:"
  echo "  python3 -m venv $COSYVOICE_PATH/venv"
  echo "  $COSYVOICE_PATH/venv/bin/pip install -r $COSYVOICE_PATH/requirements.txt fastapi uvicorn modelscope"
  exit 1
fi

exec "$VENV_PY" "$REPO_DIR/bin/cosyvoice_server.py"
