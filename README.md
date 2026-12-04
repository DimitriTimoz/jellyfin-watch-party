# Watch Party for Jellyfin

Start a watch session with a movie, episode, or video from your library. The host can play, pause, seek, and stop playback for everyone. Each guest receives their own Jellyfin stream and can mute it or switch to full screen.

## Installation

1. Download the ZIP for your Jellyfin server version, **12.4.0** or **10.11.11**. [Latest Watch Party release](https://github.com/DimitriTimoz/jellyfin-watch-party/releases/latest)
2. Extract `Jellyfin.Plugin.WatchParty.dll` and `meta.json` into `plugins/WatchParty_1.0.1.0/` in your Jellyfin data directory. With the official Docker image, this path is usually `/config/plugins/WatchParty_1.0.1.0/` inside the container.
3. Restart Jellyfin. **Watch Party** appears in your installed plugins.
4. Open `https://your-server/WatchParty/` in a browser. If Jellyfin uses a base path, include it, as in `https://your-server/jellyfin/WatchParty/`.

## Invite friends

Sign in, choose a video, and copy the invitation link. Open Watch Party using the server address your guests can reach so the copied link works for them. Each guest needs a Jellyfin account with permission to play the video. Some browsers require guests to click **Enable playback** after the host starts the video.

The link expires after 12 hours, when the host ends the session, or when the server restarts. The Jellyfin login that created the session controls playback. Reloading the same tab keeps those controls available.

Playback takes place in the plugin's web player. Compatible MP4 files play directly. For other supported files, Jellyfin prepares an HLS stream according to each account's playback and transcoding permissions.

## Build the ZIP files

Install Node.js, npm, the .NET 10 SDK, and `zip`. Run these commands from the repository root.

```sh
./package-plugin.sh 12.4.0
./package-plugin.sh 10.11.11
```

The ZIP files appear in `dist/`. The HLS player is embedded in the DLL and served by Jellyfin.
