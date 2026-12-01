#!/data/data/com.termux/files/usr/bin/bash
# Runs ON THE PHONE (Termux). Starts the DoomSlate RAM-only sync relay on loopback and fronts it with ngrok's
# free static domain (a permanent wss URL the Pages app connects to).
#
# ngrok is a Go binary: the binary runs fine directly, but its NETWORK calls need an /etc/resolv.conf and a CA
# bundle that Android doesn't provide, so the tunnel runs under proot (same as cloudflared). The authtoken is
# NOT in this file — it lives in ngrok's own config (`ngrok config add-authtoken`), outside the repo.
#
# Process discipline mirrors the other run scripts: setsid groups, pidfiles, stop by negative pgid after a
# cmdline check. NEVER pkill -f.
set -u
BASE="$HOME/doomslate-relay"
LOGS="$BASE/logs"; RUN="$BASE/run"
mkdir -p "$LOGS" "$RUN"
PORT="${DS_RELAY_PORT:-1234}"
PREFIX="${PREFIX:-/data/data/com.termux/files/usr}"
NGROK="$HOME/bin/ngrok"

probe() { curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$1" 2>/dev/null || echo 000; }
ngrok_url() {
  grep -aoE 'https://[a-zA-Z0-9.-]+\.ngrok(-free)?\.(dev|app|io)' "$LOGS/ngrok.log" 2>/dev/null | tail -1
}

stop_group() { # <name> <marker>
  local f="$RUN/$1.pid" pid
  [ -f "$f" ] || return 0
  pid="$(cat "$f" 2>/dev/null)"
  if [ -n "${pid:-}" ] && kill -0 "$pid" 2>/dev/null; then
    if tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null | grep -q "$2"; then
      kill -TERM "-$pid" 2>/dev/null; sleep 1; kill -KILL "-$pid" 2>/dev/null
      echo "stopped $1 (pgid $pid)"
    fi
  fi
  rm -f "$f"
}

case "${1:-start}" in
  stop)
    stop_group ngrok ngrok
    stop_group relay server.mjs
    echo "stopped"; exit 0 ;;
  status)
    echo "relay http://127.0.0.1:$PORT -> $(probe "http://127.0.0.1:$PORT/health")"
    for n in relay ngrok; do
      f="$RUN/$n.pid"
      if [ -f "$f" ] && kill -0 "$(cat "$f")" 2>/dev/null; then echo "$n: running (pgid $(cat "$f"))"; else echo "$n: NOT running"; fi
    done
    echo "url: $(ngrok_url || echo '(none yet)')"
    exit 0 ;;
  url) ngrok_url; exit 0 ;;
esac

# (re)start
stop_group ngrok ngrok
stop_group relay server.mjs
termux-wake-lock 2>/dev/null && echo "wake lock acquired" || echo "wake lock unavailable"

# 1) relay (node) on loopback
cd "$BASE" || exit 1
DS_RELAY_HOST=127.0.0.1 DS_RELAY_PORT="$PORT" setsid nohup node "$BASE/server.mjs" > "$LOGS/relay.log" 2>&1 &
echo $! > "$RUN/relay.pid"; echo "relay pgid $(cat "$RUN/relay.pid")"
sleep 2
code="$(probe "http://127.0.0.1:$PORT/health")"
echo "relay health: HTTP $code"
[ "$code" = "200" ] || { echo "FAILED to start relay:"; tail -12 "$LOGS/relay.log"; exit 1; }

# 2) ngrok tunnel on its free static domain (proot for DNS + CA)
: > "$LOGS/ngrok.log"
SSL_CERT_FILE="$PREFIX/etc/tls/cert.pem" \
  setsid nohup proot -b "$PREFIX/etc/resolv.conf:/etc/resolv.conf" \
    "$NGROK" http "$PORT" --log stdout --log-format logfmt > "$LOGS/ngrok.log" 2>&1 &
echo $! > "$RUN/ngrok.pid"; echo "ngrok pgid $(cat "$RUN/ngrok.pid")"
for i in $(seq 1 40); do u="$(ngrok_url)"; [ -n "$u" ] && break; sleep 1; done
echo "--- doomslate relay ---"
echo "local:  ws://127.0.0.1:$PORT"
echo "public: ${u:-<not ready; see logs/ngrok.log>}"
