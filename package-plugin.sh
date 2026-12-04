#!/bin/sh
set -eu

cd "$(dirname "$0")"
jellyfin_version=${1:-12.4.0}
case "$jellyfin_version" in
  12.4.0|10.11.11) ;;
  *) printf 'Supported Jellyfin versions are 12.4.0 and 10.11.11.\n' >&2; exit 1 ;;
esac

build_dir=$(mktemp -d)
trap 'rm -rf "$build_dir"' EXIT
output="dist/watch-party-jellyfin-${jellyfin_version}.zip"
mkdir -p dist

npm ci
dotnet build src -c Release -p:JellyfinVersion="$jellyfin_version" -o "$build_dir"

sed "s/\"targetAbi\": \"12.4.0.0\"/\"targetAbi\": \"${jellyfin_version}.0\"/" src/meta.json > "$build_dir/meta.json"
zip -j "$output" "$build_dir/Jellyfin.Plugin.WatchParty.dll" "$build_dir/meta.json"
