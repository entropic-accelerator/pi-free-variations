#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
ROOT="$PWD"
VENV="$ROOT/experiments/results/science-setup/venv"
if [[ "${1:-help}" == prepare ]]; then
  command -v uv >/dev/null || { echo 'Install uv first: https://docs.astral.sh/uv/' >&2; exit 2; }
  uv --no-config venv --python 3.12.13 --allow-existing "$VENV"
  uv --no-config pip sync --python "$VENV/bin/python" --index-url https://pypi.org/simple --require-hashes experiments/science/requirements.lock
fi
[[ -x "$VENV/bin/python" ]] || { echo 'Run npm run benchmark:science -- prepare first.' >&2; exit 2; }
export PYTHONPATH="$ROOT/experiments/science${PYTHONPATH:+:$PYTHONPATH}"
exec "$VENV/bin/python" experiments/science/manage.py "$@"
