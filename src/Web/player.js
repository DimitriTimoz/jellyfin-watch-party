const bitrate = 8_000_000;
const avc = 'video/mp4; codecs="avc1.640028, mp4a.40.2"';

export function formatTime(seconds) {
  const total = Math.floor(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total / 60) % 60;
  const remainder = String(total % 60).padStart(2, "0");
  return hours ? `${hours}:${String(minutes).padStart(2, "0")}:${remainder}` : `${minutes}:${remainder}`;
}

export class PartyPlayer {
  constructor(video, api, base, authorization, session, onError, onSubtitles) {
    this.video = video;
    this.api = api;
    this.base = base;
    this.authorization = authorization;
    this.session = session;
    this.onError = onError;
    this.onSubtitles = onSubtitles;
    this.needsGesture = false;
    this.failed = false;
    this.disposed = false;
    this.playPending = false;
    this.video.addEventListener("error", this.handleError);
  }

  handleError = () => {
    if (this.disposed || this.failed) return;
    this.failed = true;
    this.video.pause();
    this.onError();
  };

  async playbackSource(itemId, roomCode, mediaSourceId, audioIndex) {
    const direct = audioIndex === undefined && !!this.video.canPlayType(avc);
    const playbackPath = roomCode
      ? `WatchParty/Rooms/${encodeURIComponent(roomCode)}/PlaybackInfo`
      : `Items/${itemId}/PlaybackInfo`;
    const playback = await this.api(playbackPath, {
      method: "POST",
      auth: !roomCode,
      body: {
        MediaSourceId: mediaSourceId,
        AudioStreamIndex: audioIndex,
        SubtitleStreamIndex: -1,
        MaxStreamingBitrate: bitrate,
        MaxAudioChannels: 2,
        EnableDirectPlay: direct,
        EnableDirectStream: false,
        DeviceProfile: {
          MaxStreamingBitrate: bitrate,
          DirectPlayProfiles: direct ? [{ Container: "mp4", Type: "Video", VideoCodec: "h264", AudioCodec: "aac" }] : [],
          TranscodingProfiles: [{
            Container: "ts",
            Type: "Video",
            VideoCodec: "h264",
            AudioCodec: "aac",
            Protocol: "hls",
            Context: "Streaming",
            MaxAudioChannels: "2",
            MinSegments: 1,
            BreakOnNonKeyFrames: false
          }],
          CodecProfiles: [{
            Type: "Video",
            Codec: "h264",
            Conditions: [
              { Condition: "LessThanEqual", Property: "Width", Value: "1920" },
              { Condition: "LessThanEqual", Property: "Height", Value: "1080" },
              { Condition: "LessThanEqual", Property: "VideoBitDepth", Value: "8" },
              { Condition: "LessThanEqual", Property: "VideoLevel", Value: "41" }
            ]
          }],
          SubtitleProfiles: [{ Format: "vtt", Method: "External" }]
        }
      }
    });
    const sources = playback.MediaSources || [];
    return audioIndex === undefined
      ? sources.find(media => media.SupportsDirectPlay || media.TranscodingUrl)
      : sources.find(media => media.Id === mediaSourceId && media.TranscodingUrl && media.DefaultAudioStreamIndex === audioIndex);
  }

  async load(itemId, roomCode, preference) {
    // Play the selected library item for everyone, even when Jellyfin has alternate versions.
    let source = await this.playbackSource(itemId, roomCode, itemId.replaceAll("-", ""));
    if (this.disposed) return;
    if (!source) throw new Error("Missing compatible media source");

    const tracks = (source.MediaStreams || [])
      .filter(stream => stream.Type === "Audio" && Number.isInteger(stream.Index) && stream.Index >= 0)
      .map(stream => ({
        index: stream.Index,
        language: stream.Language,
        label: stream.DisplayTitle || stream.Title || stream.Language || `Track ${stream.Index}`
      }));
    if (preference && tracks.length > 1) {
      const tracksInLanguage = tracks.filter(track => track.language === preference.language);
      const preferred = tracksInLanguage.find(track => track.label === preference.label)
        ?? (preference.language && tracksInLanguage.length === 1 ? tracksInLanguage[0] : undefined);
      if (preferred && (source.SupportsDirectPlay || preferred.index !== source.DefaultAudioStreamIndex)) {
        const preferredSource = await this.playbackSource(itemId, roomCode, source.Id, preferred.index).catch(() => undefined);
        if (this.disposed) return;
        source = preferredSource ?? source;
      }
    }

    this.startPlayback(itemId, source, roomCode);
    this.sourceId = source.Id;
    this.loadSubtitles(itemId, source, roomCode);
    // Static MP4 playback uses the browser's default track.
    const selected = source.SupportsDirectPlay ? undefined : source.DefaultAudioStreamIndex ?? undefined;
    return { tracks, selected };
  }

  async selectAudio(itemId, roomCode, audioIndex) {
    const source = await this.playbackSource(itemId, roomCode, this.sourceId, audioIndex);
    if (this.disposed) return;
    if (!source) throw new Error("Missing selected audio track");
    this.startPlayback(itemId, source, roomCode);
  }

  startPlayback(itemId, source, roomCode) {
    const mediaPrefix = roomCode ? `WatchParty/Rooms/${encodeURIComponent(roomCode)}/Media/` : "";
    if (source.SupportsDirectPlay) {
      const url = new URL(`${mediaPrefix}Videos/${itemId}/stream.mp4`, this.base);
      const params = { Static: true, MediaSourceId: source.Id };
      if (!roomCode && this.session?.token) params.api_key = this.session.token;
      url.search = new URLSearchParams(params);
      this.video.src = url.href;
      return;
    }

    // Jellyfin returns an API-relative path, even when the server has a URL prefix.
    const url = new URL(`${mediaPrefix}${source.TranscodingUrl.replace(/^\//, "")}`, this.base);
    if (url.origin !== this.base.origin || !url.pathname.startsWith(this.base.pathname)) {
      throw new Error("Unexpected playback URL");
    }
    const managedHls = window.Hls?.isSupported();
    if (!managedHls && !this.video.canPlayType("application/vnd.apple.mpegurl")) {
      throw new Error("HLS is unavailable");
    }

    this.hls?.destroy();
    this.hls = undefined;
    this.failed = false;
    this.video.pause();
    this.video.removeAttribute("src");
    this.video.load();
    if (managedHls) {
      // The Jellyfin URL also carries the token for native HLS; hls.js can authenticate with a header.
      for (const key of Array.from(url.searchParams.keys())) {
        if (key.toLowerCase() === "api_key") url.searchParams.delete(key);
      }
      this.hls = new window.Hls({
        xhrSetup: (xhr, resource) => {
          if (!roomCode && this.authorization && new URL(resource, url).origin === this.base.origin) {
            xhr.setRequestHeader("Authorization", this.authorization);
          }
        }
      });
      this.hls.on(window.Hls.Events.ERROR, (_event, data) => {
        if (data.fatal) this.handleError();
      });
      this.hls.loadSource(url.href);
      this.hls.attachMedia(this.video);
    } else {
      this.video.src = url.href;
    }
  }

  async activate() {
    this.needsGesture = false;
    if (this.playPending || this.disposed || this.failed) return;
    this.playPending = true;
    try {
      await this.video.play();
    } catch (error) {
      if (error.name === "NotAllowedError") this.needsGesture = true;
      else if (error.name !== "AbortError") this.handleError();
    } finally {
      this.playPending = false;
    }
  }

  sync(position, playing) {
    if (this.failed || this.video.readyState < HTMLMediaElement.HAVE_METADATA) return;

    const video = this.video;
    const target = Math.min(position, Number.isFinite(video.duration) ? video.duration : position);
    const drift = target - video.currentTime;
    if (!video.seeking && Math.abs(drift) > (playing ? 1 : 0.12)) {
      video.currentTime = target;
    }
    if (!playing) {
      video.pause();
      video.playbackRate = 1;
    } else {
      video.playbackRate = Math.abs(drift) > 0.25 && Math.abs(drift) <= 1 ? 1 + Math.sign(drift) * 0.05 : 1;
      if (video.paused && !this.needsGesture) void this.activate();
    }
  }

  loadSubtitles(itemId, source, roomCode) {
    for (const old of this.video.querySelectorAll("track")) old.remove();

    const mediaPrefix = roomCode ? `WatchParty/Rooms/${encodeURIComponent(roomCode)}/Media/` : "";
    const subtitles = (source.MediaStreams || [])
      .filter(stream => stream.Type === "Subtitle" && stream.IsTextSubtitleStream !== false)
      .map(stream => {
        const rawUrl = stream.DeliveryUrl
          ? stream.DeliveryUrl.replace(/^\//, "")
          : `Videos/${itemId}/${source.Id}/Subtitles/${stream.Index}/0/Stream.vtt`;
        const subUrl = new URL(`${mediaPrefix}${rawUrl}`, this.base);
        if (subUrl.origin !== this.base.origin || !subUrl.pathname.startsWith(this.base.pathname)) {
          return null;
        }
        if (roomCode) {
          for (const key of Array.from(subUrl.searchParams.keys())) {
            if (key.toLowerCase() === "api_key") subUrl.searchParams.delete(key);
          }
        } else if (!subUrl.searchParams.has("api_key") && this.session?.token) {
          subUrl.searchParams.set("api_key", this.session.token);
        }
        const label = stream.DisplayTitle || stream.Title || stream.Language || `Subtitle ${stream.Index}`;
        const track = document.createElement("track");
        track.kind = "subtitles";
        track.label = label;
        if (stream.Language) track.srclang = stream.Language;
        track.src = subUrl.href;
        this.video.append(track);
        return { label, isDefault: !!stream.IsDefault };
      })
      .filter(Boolean);

    this.onSubtitles?.(subtitles);
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.video.removeEventListener("error", this.handleError);
    for (const old of this.video.querySelectorAll("track")) old.remove();
    this.hls?.destroy();
    this.video.pause();
    this.video.removeAttribute("src");
    this.video.load();
    this.video.playbackRate = 1;
  }
}
