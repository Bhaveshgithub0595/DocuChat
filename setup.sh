#!/usr/bin/env sh
# One-command setup for macOS/Linux: ./setup.sh
# Creates .env with a generated JWT_SECRET, asks for your Gemini key (hidden input), then starts everything.
set -eu
cd "$(dirname "$0")"

DOCKER=docker
wait_for_docker() {
  i=0
  while ! $DOCKER info >/dev/null 2>&1; do
    i=$((i + 1))
    if [ "$i" -gt 60 ]; then return 1; fi
    sleep 3
  done
}

if ! command -v docker >/dev/null 2>&1; then
  echo "Docker is not installed. Installing it now (may ask for your password)..."
  case "$(uname -s)" in
    Darwin)
      if ! command -v brew >/dev/null 2>&1; then
        echo "Homebrew is needed to install Docker automatically. Install Docker Desktop manually: https://www.docker.com/products/docker-desktop" >&2
        exit 1
      fi
      brew install --cask docker
      open -a Docker
      ;;
    Linux)
      curl -fsSL https://get.docker.com | sudo sh
      sudo systemctl enable --now docker 2>/dev/null || sudo service docker start 2>/dev/null || true
      ;;
    *) echo "Unsupported OS. Install Docker manually: https://docs.docker.com/get-docker/" >&2; exit 1 ;;
  esac
fi

if ! docker info >/dev/null 2>&1; then
  if [ "$(uname -s)" = "Darwin" ]; then
    echo "Starting Docker Desktop (the first start can take a minute; accept any prompts it shows)..."
    open -a Docker || true
  elif docker info 2>&1 | grep -qi "permission denied"; then
    DOCKER="sudo docker"
  else
    sudo systemctl start docker 2>/dev/null || sudo service docker start 2>/dev/null || true
  fi
  if ! wait_for_docker; then
    echo "Docker did not become ready. Start it manually and run this again." >&2
    exit 1
  fi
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
export COMPOSE_MENU=false
(
  i=0
  while [ "$i" -lt 120 ]; do
    if curl -fsS -o /dev/null http://localhost:3000/login 2>/dev/null; then
      case "$(uname -s)" in
        MINGW*|MSYS*|CYGWIN*) cmd.exe //c start "" http://localhost:3000 >/dev/null 2>&1 || powershell.exe -NoProfile -Command "Start-Process 'http://localhost:3000'" >/dev/null 2>&1 ;;
        Darwin) open http://localhost:3000 ;;
        *)
          if grep -qi microsoft /proc/version 2>/dev/null; then
            cmd.exe /c start "" http://localhost:3000 >/dev/null 2>&1 || true
          elif command -v xdg-open >/dev/null 2>&1; then
            xdg-open http://localhost:3000 >/dev/null 2>&1 || true
          fi
          ;;
      esac
      break
    fi
    i=$((i + 1)); sleep 5
  done
) &

$DOCKER compose --profile app up --build
