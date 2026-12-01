#!/bin/sh
set -eu

lock_hash_file="node_modules/.lock-hash"
current_lock_hash=$(sha256sum package.json bun.lock)
deps_changed=0

if [ ! -f "$lock_hash_file" ] || [ "$(cat "$lock_hash_file")" != "$current_lock_hash" ]; then
    if [ -d node_modules ] && [ ! -w node_modules ]; then
        echo "ERROR: $(pwd)/node_modules is not writable by user '$(id -un)'." >&2
        echo "Remove the stale 'lembrador_node_modules' Docker volume and restart the container." >&2
        exit 1
    fi
    bun install --frozen-lockfile --production
    printf '%s\n' "$current_lock_hash" > "$lock_hash_file"
    deps_changed=1
fi

puppeteer_cache="${PUPPETEER_CACHE_DIR:-${HOME:-/home/bun}/.cache/puppeteer}"
if [ "$deps_changed" -eq 1 ] || ! find "$puppeteer_cache/chrome" -maxdepth 4 -type f \( -name "chrome" -o -name "chrome-headless-shell" \) -perm -u+x 2>/dev/null | grep -q .; then
    browser_path=$(bun -e 'import puppeteer from "puppeteer"; try { console.log(await puppeteer.executablePath()); } catch {}')
    if [ -z "$browser_path" ] || [ ! -x "$browser_path" ]; then
        rm -rf "$puppeteer_cache/chrome"
        bunx puppeteer browsers install chrome
    fi
fi

client_hash_file="dist/client/.build-hash"
current_client_hash=$(find client vite.config.js package.json -type f | LC_ALL=C sort | xargs sha256sum | sha256sum | awk '{print $1}')

if [ ! -f "dist/client/index.html" ] || [ ! -f "$client_hash_file" ] || [ "$(cat "$client_hash_file")" != "$current_client_hash" ]; then
    bun run build:client
    printf '%s\n' "$current_client_hash" > "$client_hash_file"
fi

exec "$@"
