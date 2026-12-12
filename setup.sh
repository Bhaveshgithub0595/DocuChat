#!/usr/bin/env sh
# One-command setup for macOS/Linux: ./setup.sh
# Creates .env with a generated JWT_SECRET, asks for your Gemini key (hidden input), then starts everything.
set -eu
cd "$(dirname "$0")"

if ! command -v docker >/dev/null 2>&1; then
  echo "Docker is not installed or not on PATH. Install Docker first: https://docs.docker.com/get-docker/" >&2
  exit 1
fi
if ! docker info >/dev/null 2>&1; then
  echo "Docker is installed but not running (or you lack permission). Start Docker and run this again." >&2
  exit 1
fi

touch .env
chmod 600 .env

get_value() { grep -E "^[[:space:]]*$1[[:space:]]*=" .env | tail -n 1 | sed -E 's/^[^=]*=[[:space:]]*//' || true; }

secret=$(get_value JWT_SECRET)
if [ "${#secret}" -lt 32 ]; then
  secret=$(head -c 32 /dev/urandom | od -An -vtx1 | tr -d ' \n')
  grep -vE "^[[:space:]]*JWT_SECRET[[:space:]]*=" .env > .env.tmp || true
  echo "JWT_SECRET=$secret" >> .env.tmp
  mv .env.tmp .env
  chmod 600 .env
  echo "Generated a new JWT_SECRET."
fi

key=$(get_value GEMINI_API_KEY)
if [ -z "$key" ]; then
  echo "A free Gemini API key is needed (no card): https://aistudio.google.com/apikey"
  printf "Paste your Gemini API key (input hidden, Enter to skip): "
  stty -echo 2>/dev/null || true
  read -r key || key=""
  stty echo 2>/dev/null || true
  echo
  if [ -n "$key" ]; then
    echo "GEMINI_API_KEY=$key" >> .env
  else
    echo "No key given: the app will start but cannot index documents or answer questions."
  fi
fi

echo "Starting DocuChat (the first build takes a few minutes). Open http://localhost:3000 when it is ready. Ctrl+C stops it."
docker compose --profile app up --build
