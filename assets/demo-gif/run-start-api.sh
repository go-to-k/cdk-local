#!/usr/bin/env bash

set -e

DRY_RUN=0
if [ "${1:-}" = "--dry-run" ]; then
  DRY_RUN=1
fi

DEMO_DIR="$(cd "$(dirname "$0")" && pwd)"
SAMPLE_DIR="$DEMO_DIR/sample-app"
CONF="$DEMO_DIR/tmux-clean.conf"
PORT=8080

CDKL_BIN="$(cd "$DEMO_DIR/../.." && pwd)/dist/cli.js"
SHADOW_BIN="$(mktemp -d)"
ln -sf "$CDKL_BIN" "$SHADOW_BIN/cdkl"
export PATH="$SHADOW_BIN:$PATH"

PANE_DIR="$(mktemp -d)"

cleanup() {
  rm -rf "$SHADOW_BIN" "$PANE_DIR"
  tmux kill-session -t demo 2>/dev/null || true
}
trap cleanup EXIT

cat > "$PANE_DIR/left.sh" <<EOF
#!/usr/bin/env bash
export PATH="$SHADOW_BIN:\$PATH"
export FORCE_COLOR=1
export COLORTERM=truecolor
cd "$SAMPLE_DIR"
printf '\$ cdkl start-api --no-pull --port $PORT\n\n'
exec cdkl start-api --no-pull --port $PORT
EOF

# Poll `/`, not a fixed sleep or /hello: boot time varies, and the visible curl must be the first
# /hello invoke.
cat > "$PANE_DIR/right.sh" <<EOF
#!/usr/bin/env bash
until curl -s -o /dev/null "http://localhost:$PORT/" 2>/dev/null; do sleep 0.3; done
sleep 1  # a short beat after "Server listening" so the curl doesn't fire instantly
printf '\$ curl http://localhost:$PORT/hello\n\n'
curl -s "http://localhost:$PORT/hello"
echo
sleep 9999
EOF

chmod +x "$PANE_DIR/left.sh" "$PANE_DIR/right.sh"

if [ "$DRY_RUN" = "1" ]; then
  echo "[dry-run] CDKL_BIN=$CDKL_BIN"
  echo "[dry-run] SAMPLE_DIR=$SAMPLE_DIR"
  echo "[dry-run] tmux conf=$CONF"
  echo "[dry-run] port=$PORT"
  echo "[dry-run] pane scripts: $PANE_DIR/left.sh, $PANE_DIR/right.sh"
  echo "[dry-run] would run:"
  echo "  (pre-warm) cd \"$SAMPLE_DIR\" && pnpm install --silent && pnpm exec cdk synth >/dev/null"
  echo "  tmux -f \"$CONF\" new-session -d -s demo -x 220 -y 35 \"$PANE_DIR/left.sh\""
  echo "  tmux split-window -h -t demo:0 \"$PANE_DIR/right.sh\""
  echo "  tmux attach -t demo"
  exit 0
fi

( cd "$SAMPLE_DIR" \
  && pnpm install --silent >/dev/null 2>&1 \
  && pnpm exec cdk synth >/dev/null 2>&1 )

tmux kill-session -t demo 2>/dev/null || true

tmux -f "$CONF" new-session -d -s demo -x 220 -y 35 "$PANE_DIR/left.sh"
tmux split-window -h -t demo:0 "$PANE_DIR/right.sh"
# Focus the left pane so vhs keystrokes drive the picker, not the curl pane.
tmux select-pane -t demo:0.0
tmux attach -t demo
