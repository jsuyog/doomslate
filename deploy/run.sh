#!/data/data/com.termux/files/usr/bin/bash
# Runs ON THE PHONE (Termux). Serves DoomSlate (v1) on loopback and fronts it with a cloudflared quick tunnel.
#
# A quick tunnel is deliberate here: v1 is a single static file with no backend and no baked-in origin, so it
# works behind ANY tunnel hostname with no rebuild. The URL is ephemeral (changes whenever the tunnel restarts).
#
# Process discipline mirrors the v2 run-server.sh: each service is started with setsid (its own process group),
# its leader pid is recorded, and stop kills the whole group by negative pgid after confirming the leader's
# cmdline. NEVER pkill -f: the pattern also matches this script's shell and would kill it.
set -u
BASE="$HOME/doomslate"
LOGS="$BASE/logs"; RUN="$BASE/run"
mkdir -p "$LOGS" "$RUN"

PORT="${DS_PORT:-8090}"
PREFIX="${PREFIX:-/data/data/com.termux/files/usr}"
CF="$HOME/bin/cloudflared"

probe() { curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$1" 2>/dev/null || echo 000; }

stop_group() { # <name> <cmdline-marker>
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

tunnel_url() { grep -ao 'https://[a-z0-9-]*\.trycloudflare\.com' "$LOGS/tunnel.log" 2>/dev/null | tail -1; }

case "${1:-start}" in
  stop)
    stop_group tunnel cloudflared
    stop_group server doomslate
    echo "stopped"; exit 0 ;;
  status)
    echo "server http://127.0.0.1:$PORT -> $(probe "http://127.0.0.1:$PORT/")"
    for n in server tunnel; do
      f="$RUN/$n.pid"
      if [ -f "$f" ] && kill -0 "$(cat "$f")" 2>/dev/null; then echo "$n: running (pgid $(cat "$f"))"; else echo "$n: NOT running"; fi
    done
    echo "url: $(tunnel_url || echo '(none yet)')"
    exit 0 ;;
  url)
    tunnel_url; exit 0 ;;
esac

# (re)start
stop_group tunnel cloudflared
stop_group server doomslate
termux-wake-lock 2>/dev/null && echo "wake lock acquired" || echo "wake lock unavailable"

# 1) static server
DS_HOST=127.0.0.1 DS_PORT="$PORT" DS_ROOT="$BASE/site" DS_TLS=1 \
  setsid nohup node "$BASE/serve.mjs" > "$LOGS/server.log" 2>&1 &
echo $! > "$RUN/server.pid"; echo "server pgid $(cat "$RUN/server.pid")"
sleep 2
code="$(probe "http://127.0.0.1:$PORT/")"
echo "server health: HTTP $code"
[ "$code" = "200" ] || { echo "FAILED to start server:"; tail -10 "$LOGS/server.log"; exit 1; }

# 2) cloudflared quick tunnel (Go needs a CA bundle + a resolv.conf that Android does not provide)
: > "$LOGS/tunnel.log"
SSL_CERT_FILE="$PREFIX/etc/tls/cert.pem" \
  setsid nohup proot -b "$PREFIX/etc/resolv.conf:/etc/resolv.conf" \
    "$CF" tunnel --no-autoupdate --url "http://127.0.0.1:$PORT" > "$LOGS/tunnel.log" 2>&1 &
echo $! > "$RUN/tunnel.pid"; echo "tunnel pgid $(cat "$RUN/tunnel.pid")"

# wait for the URL
for i in $(seq 1 40); do u="$(tunnel_url)"; [ -n "$u" ] && break; sleep 1; done
echo "--- doomslate ---"
echo "local:  http://127.0.0.1:$PORT"
echo "public: ${u:-<tunnel URL not ready; see logs/tunnel.log>}"
