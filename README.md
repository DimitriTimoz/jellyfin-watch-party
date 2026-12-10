# Watch Party for Jellyfin

Host synchronized watch sessions directly from the Jellyfin Web player and share an invitation link—no Jellyfin account required for guests.

[![Latest Release](https://img.shields.io/github/v/release/DimitriTimoz/jellyfin-watch-party?style=flat-square)](https://github.com/DimitriTimoz/jellyfin-watch-party/releases/latest)
[![Jellyfin 12.4.0 / 10.11.11](https://img.shields.io/badge/Jellyfin-12.4.0%20%7C%2010.11.11-00A4DC?style=flat-square)](https://github.com/DimitriTimoz/jellyfin-watch-party/releases/latest)

---

## Features

- **Integrated into Jellyfin's player** — Start any movie, episode, or video in Jellyfin Web and click the **Watch Party** icon right in the player controls.
- **Accountless guest join** — Guests open the invitation link, enter a display name, and start watching immediately without needing a Jellyfin account.
- **Automatic episode & video follow** — Switch to the next episode or pick another video in Jellyfin and all guests follow along on the same link.
- **Live viewer list** — See a live viewer count badge on the player button and everyone currently watching in the Watch Party panel.
- **Guest subtitle selector** — Guests can switch between available text subtitle tracks (SRT, ASS, SSA, VTT served as WebVTT), mute/unmute, and go full screen.
- **Guest audio selector** — Every guest can pick their own track on videos with multiple audio tracks while staying in sync. Switching tracks uses Jellyfin's HLS streaming and may require remuxing or transcoding.
- **Direct Play & HLS transcoding** — Compatible MP4 files play directly; other supported formats stream via Jellyfin HLS transcoding, scoped strictly to the active room's video.

---

## Installation

1. Download the ZIP for your Jellyfin server version (**12.4.0** or **10.11.11**) from the [latest release](https://github.com/DimitriTimoz/jellyfin-watch-party/releases/latest).
2. Extract `Jellyfin.Plugin.WatchParty.dll` and `meta.json` into `plugins/WatchParty_1.0.6.0/` inside your Jellyfin data directory:
   - **Docker (official image):** `/config/plugins/WatchParty_1.0.6.0/`
   - **Linux:** `/var/lib/jellyfin/plugins/WatchParty_1.0.6.0/`
   - **macOS / Windows:** `<JellyfinDataDir>/plugins/WatchParty_1.0.6.0/`
3. Restart Jellyfin and verify **Watch Party** is active in **Dashboard → Plugins**.
4. Hard-refresh Jellyfin Web (`Cmd+Shift+R` / `Ctrl+Shift+R`) so your browser loads the updated player controls.

---

## How It Works

### For the Host

1. Open Jellyfin Web using the server address your guests can reach (e.g. `https://jellyfin.example.com`).
2. Start playing any video and click the **Watch Party** icon next to the fullscreen button.
3. The invitation link is created and copied to your clipboard automatically.
4. Play, pause, seek, and video/episode changes stay synchronized for everyone.
   - If you navigate back to pick another video or episode within **15 seconds**, the session stays open and moves your guests to the new video.
5. Click **End Watch Party** in the panel to close the session for everyone.

### For Guests

1. Open the invitation link (`https://your-server/WatchParty/#join=...`).
2. Enter a display name and click **Join session**.
3. If your browser blocks autoplay with sound, click **Enable playback** on the video.
4. When a video has multiple audio tracks, use the audio selector in the player controls to choose your language. Your choice is applied to the next video when a matching track is available.

> [!NOTE]
> Invitation links expire after **12 hours**, when the host clicks **End Watch Party**, 15 seconds after the host exits the player without starting another video, or when the Jellyfin server restarts.

### Jellyfin Apps

The invitation link opens this plugin's browser player on phones, tablets, and computers. Anyone with the link can join, including viewers who already have a Jellyfin account. The host starts the session in Jellyfin Web.

To watch together inside an app, use Jellyfin's built-in **SyncPlay** as a separate session when everyone's client supports it and each viewer has an account with access to the video. Native Jellyfin apps cannot join the plugin's invitation sessions directly.

---

## Building from Source

### Prerequisites

- [Node.js](https://nodejs.org/) & `npm`
- [.NET 10 SDK](https://dotnet.microsoft.com/download)
- `zip`

### Build

Run from the repository root:

```sh
./package-plugin.sh 12.4.0
./package-plugin.sh 10.11.11
```

The packaged ZIP archives are written to `dist/`:
- `dist/watch-party-jellyfin-12.4.0.zip`
- `dist/watch-party-jellyfin-10.11.11.zip`
