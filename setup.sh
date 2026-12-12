#!/usr/bin/env sh
# One-command setup for macOS/Linux: sh setup.sh
# Installs/starts Docker if needed, creates .env with a generated JWT_SECRET, asks for your Gemini key
# (hidden input), then starts everything.
set -eu
cd "$(dirname "$0")"

DOCKER=docker
wait_for_docker() {
  i=0
  while ! { $DOCKER info; } >/dev/null 2>&1; do
    i=$((i + 1))
    if [ "$i" -gt 60 ]; then return 1; fi
    sleep 3
  done
}

# macOS without admin rights cannot install Docker Desktop, so fall back to Colima (user-space Docker runtime).
install_colima() {
  echo "Installing Docker through Colima (no admin rights needed)..."
  yes | brew install colima docker docker-compose
  mkdir -p "$HOME/.docker/cli-plugins"
  ln -sf "$(brew --prefix)/opt/docker-compose/bin/docker-compose" "$HOME/.docker/cli-plugins/docker-compose"
}
start_colima() {
  echo "Starting Colima (the first start downloads a VM image and takes a few minutes)..."
  colima start --cpu 2 --memory 4 || return 1
}

OS=$(uname -s)
# Homebrew may be configured to ask before installing; the script must run unattended.
unset HOMEBREW_ASK
export HOMEBREW_NO_ENV_HINTS=1 NONINTERACTIVE=1

if [ "$OS" = "Darwin" ]; then
  if ! docker info >/dev/null 2>&1; then
    if [ -d /Applications/Docker.app ]; then
      echo "Starting Docker Desktop (the first start can take a minute; accept any prompts it shows)..."
      open -a Docker || true
    elif command -v colima >/dev/null 2>&1; then
      DOCKER="$(brew --prefix 2>/dev/null || echo /opt/homebrew)/bin/docker"
      start_colima || true
    elif ! command -v brew >/dev/null 2>&1; then
      echo "Homebrew is needed to install Docker automatically. Install it from https://brew.sh, or install Docker Desktop: https://www.docker.com/products/docker-desktop" >&2
      exit 1
    elif id -Gn | tr ' ' '\n' | grep -qx admin; then
      echo "Installing Docker Desktop (may ask for your password)..."
      yes | brew reinstall --cask docker || yes | brew install --cask docker || install_colima
      if [ -d /Applications/Docker.app ]; then open -a Docker || true; else start_colima || true; fi
    else
      install_colima
      start_colima || true
    fi
  fi
else
  if ! command -v docker >/dev/null 2>&1; then
    if [ "$OS" != "Linux" ]; then
      echo "Unsupported OS. Install Docker manually: https://docs.docker.com/get-docker/" >&2
      exit 1
    fi
    echo "Docker is not installed. Installing it now (may ask for your password)..."
    curl -fsSL https://get.docker.com | sudo sh
    sudo systemctl enable --now docker 2>/dev/null || sudo service docker start 2>/dev/null || true
  fi
  if ! docker info >/dev/null 2>&1; then
    if docker info 2>&1 | grep -qi "permission denied"; then
      DOCKER="sudo docker"
    else
      sudo systemctl start docker 2>/dev/null || sudo service docker start 2>/dev/null || true
    fi
  fi
fi

if ! wait_for_docker; then
  if [ "$OS" = "Darwin" ] && command -v brew >/dev/null 2>&1 && ! command -v colima >/dev/null 2>&1; then
    echo "Docker Desktop did not start. Trying Colima instead..."
    install_colima
    DOCKER="$(brew --prefix)/bin/docker"
    start_colima || true
  fi
  if ! wait_for_docker; then
    echo "Docker did not become ready. Start it manually, wait until it is running, then run this again." >&2
    exit 1
  fi
fi
if ! $DOCKER compose version >/dev/null 2>&1; then
  echo "Docker Compose v2 is missing. Install it: https://docs.docker.com/compose/install/" >&2
  exit 1
fi

# Leftovers from a removed Docker Desktop: its credential helper no longer exists and breaks image pulls.
cfg="$HOME/.docker/config.json"
if [ -f "$cfg" ] && grep -q '"credsStore"[[:space:]]*:[[:space:]]*"desktop"' "$cfg" && ! command -v docker-credential-desktop >/dev/null 2>&1; then
  echo "Removing the stale Docker Desktop credential helper from $cfg (backup: $cfg.bak)."
  cp "$cfg" "$cfg.bak"
  sed 's/"credsStore"[[:space:]]*:[[:space:]]*"desktop"/"credsStore": ""/' "$cfg.bak" > "$cfg"
fi
# Colima setups need the buildx plugin for fast builds (the classic builder still works without it).
if [ "$OS" = "Darwin" ] && command -v brew >/dev/null 2>&1 && ! $DOCKER buildx version >/dev/null 2>&1; then
  yes | brew install docker-buildx || true
  mkdir -p "$HOME/.docker/cli-plugins"
  ln -sf "$(brew --prefix)/opt/docker-buildx/bin/docker-buildx" "$HOME/.docker/cli-plugins/docker-buildx" || true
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

clean_key() {
  esc=$(printf '\033')
  k=$(printf '%s' "$1" | sed "s/${esc}\[20[01]~//g; s/\[20[01]~//g" | tr -cd '\041-\176')
  [ "${#k}" -ge 20 ] || k=""
  printf '%s' "$k"
}

key=$(get_value GEMINI_API_KEY)
cleaned=$(clean_key "$key")
if [ -n "$key" ] && [ "$key" != "$cleaned" ]; then
  echo "The saved Gemini key looks malformed; asking for it again."
  key=""
fi
if [ -z "$key" ]; then
  echo "A free Gemini API key is needed (no card): https://aistudio.google.com/apikey"
  tries=0
  while [ -z "$key" ] && [ "$tries" -lt 3 ]; do
    tries=$((tries + 1))
    printf "Paste your Gemini API key and press Enter (Enter alone to skip): "
    printf '\033[?2004l'
    stty -echo 2>/dev/null || true
    read -r raw || raw=""
    stty echo 2>/dev/null || true
    echo
    [ -n "$raw" ] || break
    key=$(clean_key "$raw")
    [ -n "$key" ] || echo "That does not look like a Gemini key (too short). Try again."
  done
  grep -vE "^[[:space:]]*GEMINI_API_KEY[[:space:]]*=" .env > .env.tmp || true
  mv .env.tmp .env
  chmod 600 .env
  if [ -n "$key" ]; then
    echo "GEMINI_API_KEY=$key" >> .env
    echo "Gemini key saved."
  else
    echo "No key given: the app will start but cannot index documents or answer questions."
  fi
fi

echo "Starting DocuChat (the first build takes a few minutes). The browser opens at http://localhost:3000 when it is ready. Ctrl+C stops it."

export COMPOSE_MENU=false
# Let Docker pick any free host port for Postgres (only the containers need it), so a busy or reserved 5432 cannot block the start.
export POSTGRES_PUBLISH=":5432"
# A key or secret already exported in the shell would override .env in Compose; .env is the source of truth here.
unset GEMINI_API_KEY JWT_SECRET
# An older run would still answer on port 3000 during the build and open the browser too early.
$DOCKER compose --profile app down >/dev/null 2>&1 || true
(
  i=0
  while [ "$i" -lt 120 ]; do
    if curl -fsS -o /dev/null http://localhost:3000/login 2>/dev/null; then
      case "$OS" in
        MINGW*|MSYS*|CYGWIN*) cmd.exe //c start "" http://localhost:3000/login >/dev/null 2>&1 || powershell.exe -NoProfile -Command "Start-Process 'http://localhost:3000/login'" >/dev/null 2>&1 ;;
        Darwin)
          # Private window so the browser does not offer saved logins; falls back to the default browser.
          if [ -d "/Applications/Google Chrome.app" ]; then open -na "Google Chrome" --args --incognito http://localhost:3000/login
          elif [ -d "/Applications/Microsoft Edge.app" ]; then open -na "Microsoft Edge" --args --inprivate http://localhost:3000/login
          elif [ -d "/Applications/Firefox.app" ]; then open -na Firefox --args -private-window http://localhost:3000/login
          else open http://localhost:3000/login; fi ;;
        *)
          if grep -qi microsoft /proc/version 2>/dev/null; then
            cmd.exe /c start "" http://localhost:3000/login >/dev/null 2>&1 || true
          elif command -v google-chrome >/dev/null 2>&1; then google-chrome --incognito http://localhost:3000/login >/dev/null 2>&1 &
          elif command -v chromium >/dev/null 2>&1; then chromium --incognito http://localhost:3000/login >/dev/null 2>&1 &
          elif command -v firefox >/dev/null 2>&1; then firefox --private-window http://localhost:3000/login >/dev/null 2>&1 &
          elif command -v xdg-open >/dev/null 2>&1; then
            xdg-open http://localhost:3000/login >/dev/null 2>&1 || true
          fi
          ;;
      esac
      break
    fi
    i=$((i + 1)); sleep 5
  done
) &

# Stop everything when this terminal closes or Ctrl+C is pressed, so localhost does not keep running.
stop_stack() { trap - EXIT HUP INT TERM; echo; echo "Stopping DocuChat..."; $DOCKER compose --profile app down >/dev/null 2>&1 || true; exit 0; }
trap stop_stack EXIT HUP INT TERM
$DOCKER compose --profile app up --build --force-recreate
