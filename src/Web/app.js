import { PartyPlayer, formatTime } from "./player.js";

const get = id => document.getElementById(id);
const video = get("video");
const audio = get("audio");
const base = new URL("../", location.href);
const guestNameKey = "watch-party:guest-name";
const viewerIdKey = "watch-party:viewer-id";
let deviceId = newDeviceId();
let viewerId = sessionStorage.getItem(viewerIdKey) ?? newDeviceId();
sessionStorage.setItem(viewerIdKey, viewerId);
let guestName = localStorage.getItem(guestNameKey) || "";
let activeRoom;
let player;

function newDeviceId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("");
}

function authHeader() {
  return `MediaBrowser Client="Watch Party", Device="Web", DeviceId="${deviceId}", Version="1.0.6"`;
}

async function api(path, { method = "GET", body, keepalive = false } = {}) {
  const response = await fetch(new URL(path, base), {
    method,
    headers: {
      "Authorization": authHeader(),
      ...(body && { "Content-Type": "application/json" })
    },
    body: body && JSON.stringify(body),
    cache: "no-store",
    keepalive,
    signal: keepalive ? undefined : AbortSignal.timeout(8000)
  });
  if (!response.ok) {
    throw Object.assign(new Error("Jellyfin rejected the request"), { status: response.status });
  }

  return response.status === 204 ? undefined : response.json();
}

function notice(message = "") {
  get("notice").textContent = message;
  get("notice").hidden = !message;
}

function view(id) {
  for (const section of ["empty-state", "guest-join", "room"]) {
    get(section).hidden = section !== id;
  }
}

function invitedRoom() {
  return new URLSearchParams(location.hash.slice(1)).get("join");
}

function roomReadPath(code, includeViewer = true) {
  const path = "WatchParty/Rooms/" + encodeURIComponent(code);
  if (!includeViewer) return path;
  const params = new URLSearchParams({ viewerId, name: guestName || "Guest" });
  return `${path}?${params}`;
}

function openPage() {
  const code = invitedRoom();
  if (!code) {
    view("empty-state");
    return;
  }

  get("guest-name").value = guestName;
  view("guest-join");
}

get("guest-form").addEventListener("submit", async event => {
  event.preventDefault();
  const code = invitedRoom();
  if (!code) return;
  const submit = event.currentTarget.querySelector("button");
  guestName = get("guest-name").value.trim() || "Guest";
  localStorage.setItem(guestNameKey, guestName);
  submit.disabled = true;
  notice();
  try {
    const start = performance.now();
    const state = await api(roomReadPath(code, true));
    openRoom(state, start);
  } catch (error) {
    notice(roomError(error));
  } finally {
    submit.disabled = false;
  }
});

function loadRoomMedia(room, state) {
  room.currentItemId = state.ItemId;
  get("media-title").textContent = state.Title;
  get("progress").max = state.Duration;
  audio.hidden = true;
  audio.replaceChildren();
  get("subtitles").hidden = true;
  get("subtitles").innerHTML = "";

  player?.dispose();
  const currentPlayer = new PartyPlayer(video, api, base, authHeader(), null, () => {
    if (player === currentPlayer) notice("Could not play this video. Check the video format and your Jellyfin transcoding permissions.");
  }, subtitles => {
    if (player === currentPlayer) populateSubtitles(subtitles);
  });
  player = currentPlayer;
  void currentPlayer.load(state.ItemId, state.Code, room.audioPreference).then(selection => {
    if (player !== currentPlayer) return;
    populateAudio(room, selection);
  }).catch(currentPlayer.handleError);
}

function populateAudio(room, { tracks, selected }) {
  room.audioTracks = tracks;
  room.audioIndex = selected;
  if (tracks.length < 2) return;

  if (!tracks.some(track => track.index === selected)) {
    const option = new Option("Default audio", "");
    option.disabled = true;
    audio.append(option);
  }
  for (const track of tracks) {
    audio.append(new Option(track.label, String(track.index)));
  }
  audio.value = selected === undefined ? "" : String(selected);
  audio.disabled = false;
  audio.hidden = false;
}

function openRoom(state, start) {
  const room = { code: state.Code, path: "WatchParty/Rooms/" + state.Code, connected: true, currentItemId: null };
  activeRoom = room;
  get("role").textContent = "Guest";
  get("leave").textContent = "Leave session";
  get("host-controls").hidden = true;
  get("seek").hidden = true;
  get("progress").hidden = false;
  get("invite").hidden = true;
  get("enable-video").hidden = true;
  notice();
  view("room");

  loadRoomMedia(room, state);
  applyRoomState(room, state, start);
  void poll(room);
}

function applyRoomState(room, state, start) {
  if (activeRoom !== room || state.Revision < (room.state?.Revision ?? 0)) return;
  const mediaChanged = room.currentItemId && room.currentItemId !== state.ItemId;
  room.state = state;
  room.positionAt = (start + performance.now()) / 2;
  room.connected = true;
  if (mediaChanged) {
    loadRoomMedia(room, state);
  }
  renderPlayback();
}

async function poll(room) {
  while (activeRoom === room) {
    await new Promise(resolve => setTimeout(resolve, 750));
    if (activeRoom !== room) return;
    const start = performance.now();
    try {
      const state = await api(roomReadPath(room.code, true));
      if (activeRoom !== room) return;
      if (!room.connected) notice();
      applyRoomState(room, state, start);
    } catch (error) {
      if (activeRoom !== room) return;
      if ([401, 403, 404].includes(error.status)) {
        const message = roomError(error);
        closeRoom();
        notice(message);
        return;
      }
      room.connected = false;
      notice("Connection lost. Reconnecting…");
      renderPlayback();
    }
  }
}

function applySubtitleSelection(selectedIndex) {
  const tracks = video.textTracks;
  for (let i = 0; i < tracks.length; i += 1) {
    tracks[i].mode = String(i) === selectedIndex ? "showing" : "disabled";
  }
}

function populateSubtitles(subtitles) {
  const select = get("subtitles");
  select.innerHTML = "";
  if (!subtitles.length) {
    select.hidden = true;
    return;
  }

  const offOption = document.createElement("option");
  offOption.value = "-1";
  offOption.textContent = "Subtitles: Off";
  select.append(offOption);

  let defaultIndex = "-1";
  subtitles.forEach((sub, index) => {
    const option = document.createElement("option");
    option.value = String(index);
    option.textContent = sub.label;
    select.append(option);
    if (sub.isDefault && defaultIndex === "-1") defaultIndex = String(index);
  });

  select.value = defaultIndex;
  select.hidden = false;
  applySubtitleSelection(defaultIndex);
}

function roomError(error) {
  if (error.status === 404) return "This session has ended or the link has expired.";
  return "Could not join the session right now.";
}

function closeRoom() {
  const room = activeRoom;
  activeRoom = undefined;
  if (room) {
    void api(`${room.path}/Viewers/${encodeURIComponent(viewerId)}`, { method: "DELETE", keepalive: true }).catch(() => {});
  }
  player?.dispose();
  player = undefined;
  notice();
  view(invitedRoom() ? "guest-join" : "empty-state");
}

function renderPlayback() {
  const room = activeRoom;
  if (!room) return;
  const { state } = room;
  const position = Math.min(state.Duration,
    state.Position + (state.Playing && room.connected ? (performance.now() - room.positionAt) / 1000 : 0));
  const playing = room.connected && state.Playing && position < state.Duration;
  room.playing = playing;
  player.sync(position, playing);
  get("enable-video").hidden = !playing || !player.needsGesture;
  get("playback-state").textContent = playing ? "Playing" : "Paused";
  get("progress").value = position;
  get("time").textContent = `${formatTime(position)} / ${formatTime(state.Duration)}`;
}

get("subtitles").addEventListener("change", event => {
  applySubtitleSelection(event.target.value);
});
audio.addEventListener("change", async () => {
  const room = activeRoom;
  const currentPlayer = player;
  const track = room?.audioTracks?.find(option => String(option.index) === audio.value);
  if (!track || !currentPlayer) return;

  audio.disabled = true;
  notice();
  try {
    await currentPlayer.selectAudio(room.currentItemId, room.code, track.index);
    if (player !== currentPlayer) return;
    room.audioIndex = track.index;
    room.audioPreference = track;
    audio.querySelector('option[value=""]')?.remove();
  } catch {
    if (player !== currentPlayer) return;
    audio.value = room.audioIndex === undefined ? "" : String(room.audioIndex);
    notice("Could not switch audio tracks. Jellyfin may require remuxing or transcoding for this track.");
  } finally {
    if (player === currentPlayer) audio.disabled = false;
  }
});
video.addEventListener("loadedmetadata", renderPlayback);
get("enable-video").addEventListener("click", () => { void player?.activate(); });
get("mute").addEventListener("click", () => {
  video.muted = !video.muted;
  get("mute").textContent = video.muted ? "Unmute" : "Mute";
  get("mute").setAttribute("aria-pressed", String(video.muted));
});
if (document.fullscreenEnabled) {
  get("fullscreen").hidden = false;
  get("fullscreen").addEventListener("click", () => {
    void video.requestFullscreen().catch(() => notice("Full screen is unavailable."));
  });
}
get("leave").addEventListener("click", () => {
  closeRoom();
});

window.addEventListener("pagehide", event => {
  if (!event.persisted) {
    if (activeRoom) {
      void api(`${activeRoom.path}/Viewers/${encodeURIComponent(viewerId)}`, { method: "DELETE", keepalive: true }).catch(() => {});
    }
    player?.dispose();
  }
});
setInterval(renderPlayback, 250);
openPage();
