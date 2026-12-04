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

  async load(itemId, roomCode) {
    const direct = !!this.video.canPlayType(avc);
    const playbackPath = roomCode
      ? `WatchParty/Rooms/${encodeURIComponent(roomCode)}/PlaybackInfo`
      : `Items/${itemId}/PlaybackInfo`;
    const playback = await this.api(playbackPath, {
      method: "POST",
      auth: !roomCode,
      body: {
        // Play the selected library item for everyone, even when Jellyfin has alternate versions.
        MediaSourceId: itemId.replaceAll("-", ""),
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
    if (this.disposed) return;

    const source = playback.MediaSources?.find(media => media.SupportsDirectPlay || media.TranscodingUrl);
    if (!source) throw new Error("Missing compatible media source");

    this.loadSubtitles(itemId, source, roomCode);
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
    if (window.Hls?.isSupported()) {
      // The Jellyfin URL also carries the token for native HLS; hls.js can authenticate with a header.
      for (const key of url.searchParams.keys()) {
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
    } else if (this.video.canPlayType("application/vnd.apple.mpegurl")) {
      this.video.src = url.href;
    } else {
      throw new Error("HLS is unavailable");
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
