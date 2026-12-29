#!/usr/bin/env bash
# Linux. Only run the non-interactive game replay on a private, headless
# compositor. Do not inherit a display, input socket, D-Bus or audio session.
set -euo pipefail
cd "$(dirname "$0")/.."
case "${1:---benchmark}" in
  --benchmark|--benchmark-60) mode=${1:---benchmark} ;;
  *) echo "Usage: $0 [--benchmark|--benchmark-60]" >&2; exit 2 ;;
esac
cargo build --release --locked
runtime=$(mktemp -d)
cleanup() {
    if [[ -n ${compositor:-} ]]; then
        kill "$compositor" 2>/dev/null || true
        wait "$compositor" 2>/dev/null || true
    fi
    rm -rf -- "$runtime"
}
trap cleanup EXIT
session=(env -i PATH="$PATH" HOME="$runtime" XDG_RUNTIME_DIR="$runtime"
         WAYLAND_DISPLAY=proxy-climb SDL_VIDEO_DRIVER=wayland SDL_AUDIO_DRIVER=dummy)
if [[ -n ${VK_DRIVER_FILES:-} ]]; then session+=(VK_DRIVER_FILES="$VK_DRIVER_FILES"); fi
"${session[@]}" weston --no-config --backend=headless --renderer=vulkan \
    --socket=proxy-climb --fake-seat --idle-time=0 --width=1536 --height=960 \
    --refresh-rate=60000 >"$runtime/weston.log" 2>&1 &
compositor=$!
for ((i=0; i<100; i++)); do
    if [[ -S $runtime/proxy-climb ]]; then
        "${session[@]}" "${CARGO_TARGET_DIR:-target}/release/proxy-climb" "$mode"
        exit 0
    fi
    kill -0 "$compositor" 2>/dev/null || break
    sleep 0.05
done
cat "$runtime/weston.log" >&2
exit 1
