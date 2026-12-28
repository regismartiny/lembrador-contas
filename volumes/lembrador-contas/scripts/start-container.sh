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

client_hash_file="dist/client/.build-hash"
prebuilt_client_dir="/home/bun/.prebuilt-client"
current_client_hash=$(find client vite.config.js package.json -type f | LC_ALL=C sort | xargs sha256sum | sha256sum | awk '{print $1}')

if [ ! -f "dist/client/index.html" ] || [ ! -f "$client_hash_file" ] || [ "$(cat "$client_hash_file")" != "$current_client_hash" ]; then
    if [ -f "$prebuilt_client_dir/index.html" ] && [ -f "$prebuilt_client_dir/.build-hash" ] && [ "$(cat "$prebuilt_client_dir/.build-hash")" = "$current_client_hash" ]; then
        rm -rf dist/client
        mkdir -p dist
        cp -R "$prebuilt_client_dir" dist/client
    elif [ -x "node_modules/.bin/vite" ]; then
        bun run build:client
        printf '%s\n' "$current_client_hash" > "$client_hash_file"
    elif [ -f "dist/client/index.html" ]; then
        echo "WARNING: client sources changed, but Vite is not installed in production mode. Run 'bun run build:client' or rebuild the Docker image to update dist/client." >&2
    else
        echo "ERROR: dist/client/index.html is missing and Vite is not installed in production mode." >&2
        echo "Run 'bun run build:client' on the host or rebuild the Docker image." >&2
        exit 1
    fi
fi

exec "$@"
