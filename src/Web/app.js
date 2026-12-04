import { PartyPlayer, formatTime } from "./player.js";

const get = id => document.getElementById(id);
const video = get("video");
const base = new URL("../", location.href);
const pageSize = 24;
const storageKey = "watch-party:" + base.pathname;
const guestNameKey = "watch-party:guest-name";
const viewerIdKey = "watch-party:viewer-id";
let session = JSON.parse(sessionStorage.getItem(storageKey) || "null");
let deviceId = session?.deviceId ?? newDeviceId();
let viewerId = sessionStorage.getItem(viewerIdKey) ?? newDeviceId();
sessionStorage.setItem(viewerIdKey, viewerId);
let guestName = localStorage.getItem(guestNameKey) || "";
let activeRoom;
let search = "";
let page = 0;
let listRequest = 0;
let creating = false;
let commanding = false;
let triedSavedCredentials = false;
let player;

function newDeviceId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("");
}

function authHeader(token = session?.token) {
  const fields = `Client="Watch Party", Device="Web", DeviceId="${deviceId}", Version="1.0.4"`;
  return "MediaBrowser " + fields + (token ? `, Token="${token}"` : "");
}

async function api(path, { method = "GET", body, auth = true, keepalive = false } = {}) {
  const response = await fetch(new URL(path, base), {
    method,
    headers: {
      "Authorization": authHeader(auth ? session?.token : ""),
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
  for (const section of ["login", "guest-join", "library", "room"]) {
    get(section).hidden = section !== id;
  }
  get("logout").hidden = id !== "library";
}

function roomReadPath(code, includeViewer = true) {
  const path = "WatchParty/Rooms/" + encodeURIComponent(code);
  if (!includeViewer) return path;
  const params = new URLSearchParams({ viewerId, name: guestName || "Guest" });
  return `${path}?${params}`;
}

function invitedRoom() {
  return new URLSearchParams(location.hash.slice(1)).get("join");
}

function updateLink(code) {
  const url = new URL(location.href);
  url.hash = code ? new URLSearchParams({ join: code }).toString() : "";
  history.replaceState(null, "", url);
  return url.href;
}

function clearSession() {
  sessionStorage.removeItem(storageKey);
  session = null;
  deviceId = newDeviceId();
}

function restoreJellyfinCredentials() {
  if (triedSavedCredentials) return false;
  triedSavedCredentials = true;
  try {
    const creds = JSON.parse(localStorage.getItem("jellyfin_credentials") || "null");
    const servers = Array.isArray(creds?.Servers) ? creds.Servers : [];
    const match =
      servers.find(s => s?.AccessToken && [s.ManualAddress, s.LocalAddress, s.RemoteAddress].some(a => a?.startsWith(location.origin))) ||
      servers.find(s => s?.AccessToken);
    if (!match?.AccessToken) return false;

    session = { token: match.AccessToken, deviceId: match.DeviceId || deviceId };
    deviceId = session.deviceId;
    sessionStorage.setItem(storageKey, JSON.stringify(session));
    return true;
  } catch {
    return false;
  }
}

async function openPage() {
  const code = invitedRoom();
  if (!session && !restoreJellyfinCredentials()) {
    if (code) {
      get("guest-name").value = guestName;
      view("guest-join");
      return;
    }
    get("login-title").textContent = "Sign in to Jellyfin";
    view("login");
    return;
  }

  if (code) {
    try {
      if (!guestName && session?.token) {
        try {
          const me = await api("Users/Me");
          if (me?.Name) guestName = me.Name;
        } catch {
          // Ignore and fall back to Guest.
        }
      }
      const start = performance.now();
      const state = await api(roomReadPath(code, true), { auth: !!session?.token });
      openRoom(state, start);
      return;
    } catch (error) {
      if (error.status === 401) {
        clearSession();
        await openPage();
        return;
      }
      if (session) {
        showLibrary();
      } else {
        view("guest-join");
      }
      notice(roomError(error));
      return;
    }
  }

  showLibrary();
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
    const state = await api(roomReadPath(code, true), { auth: false });
    openRoom(state, start);
  } catch (error) {
    notice(roomError(error));
  } finally {
    submit.disabled = false;
  }
});

get("login-form").addEventListener("submit", async event => {
  event.preventDefault();
  const submit = event.currentTarget.querySelector("button");
  const fields = new FormData(event.currentTarget);
  get("login-form").elements.password.value = "";
  submit.disabled = true;
  notice();
  try {
    const result = await api("Users/AuthenticateByName", {
      method: "POST",
      body: { Username: fields.get("username"), Pw: fields.get("password") },
      auth: false
    });
    session = { token: result.AccessToken, deviceId };
    sessionStorage.setItem(storageKey, JSON.stringify(session));
    await openPage();
  } catch (error) {
    notice(error.status === 401 ? "Incorrect Jellyfin username or password." : "Could not sign in to Jellyfin.");
  } finally {
    submit.disabled = false;
  }
});

get("logout").addEventListener("click", async () => {
  get("logout").disabled = true;
  try {
    await api("Sessions/Logout", { method: "POST" });
  } catch {
    // Drop local credentials even if the server is unreachable.
  } finally {
    clearSession();
    notice();
    get("logout").disabled = false;
    await openPage();
  }
});

function showLibrary() {
  view("library");
  void loadLibrary();
}

async function loadLibrary() {
  const request = ++listRequest;
  get("results").replaceChildren();
  get("pagination").hidden = true;
  const query = new URLSearchParams({
    Recursive: "true",
    IncludeItemTypes: "Movie,Episode,Video,MusicVideo",
    SortBy: "SortName",
    Limit: pageSize,
    StartIndex: page * pageSize,
    SearchTerm: search
  });

  try {
    const result = await api("Items?" + query);
    if (request !== listRequest || activeRoom || !session) return;
    for (const item of result.Items) {
      const row = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = item.Name;
      const details = [item.SeriesName, item.ProductionYear].filter(Boolean).join(" · ");
      if (details) {
        const subtitle = document.createElement("span");
        subtitle.textContent = details;
        button.append(subtitle);
      }
      button.addEventListener("click", () => void createRoom(item.Id, button));
      row.append(button);
      get("results").append(row);
    }
    if (!result.Items.length) {
      const row = document.createElement("li");
      row.textContent = "No videos found.";
      get("results").append(row);
    }
    get("previous").disabled = page === 0;
    get("next").disabled = (page + 1) * pageSize >= result.TotalRecordCount;
    get("results-page").textContent = `${page + 1} / ${Math.max(1, Math.ceil(result.TotalRecordCount / pageSize))}`;
    get("pagination").hidden = get("previous").disabled && get("next").disabled;
  } catch (error) {
    if (request !== listRequest || activeRoom || !session) return;
    if (error.status === 401) {
      clearSession();
      await openPage();
      return;
    }
    notice("The Jellyfin library is unavailable.");
  }
}

get("search-form").addEventListener("submit", event => {
  event.preventDefault();
  search = get("search").value.trim();
  page = 0;
  notice();
  void loadLibrary();
});
get("previous").addEventListener("click", () => { page--; void loadLibrary(); });
get("next").addEventListener("click", () => { page++; void loadLibrary(); });

async function createRoom(itemId, button) {
  if (creating) return;
  creating = true;
  button.disabled = true;
  notice();
  try {
    const start = performance.now();
    const state = await api("WatchParty/Rooms", { method: "POST", body: { ItemId: itemId } });
    openRoom(state, start);
  } catch (error) {
    if (error.status === 401) {
      clearSession();
      await openPage();
    } else {
      notice(error.status === 429
        ? "You have reached the session limit. End a session before starting another."
        : "Could not create a session for this video.");
    }
  } finally {
    creating = false;
    button.disabled = false;
  }
}

function openRoom(state, start) {
  const room = { code: state.Code, path: "WatchParty/Rooms/" + state.Code, connected: true };
  activeRoom = room;
  get("media-title").textContent = state.Title;
  get("role").textContent = state.IsHost ? "Host" : "Guest";
  get("leave").textContent = state.IsHost ? "End session" : "Leave session";
  get("host-controls").hidden = !state.IsHost;
  get("seek").hidden = !state.IsHost;
  get("progress").hidden = state.IsHost;
  get("seek").max = state.Duration;
  get("progress").max = state.Duration;
  get("invite").hidden = !state.IsHost;
  get("invite-url").value = updateLink(state.Code);
  get("copy-status").textContent = "";
  get("enable-video").hidden = true;
  get("subtitles").hidden = true;
  get("subtitles").innerHTML = "";
  notice();
  view("room");

  const currentPlayer = new PartyPlayer(video, api, base, authHeader(), session, () => {
    if (player === currentPlayer) notice("Could not play this video. Check the video format and your Jellyfin transcoding permissions.");
  }, subtitles => {
    if (player === currentPlayer) populateSubtitles(subtitles);
  });
  player = currentPlayer;
  applyRoomState(room, state, start);
  void currentPlayer.load(state.ItemId, state.Code).catch(currentPlayer.handleError);
  void poll(room);
}

function applyRoomState(room, state, start) {
  if (activeRoom !== room || state.Revision < (room.state?.Revision ?? 0)) return;
  room.state = state;
  room.positionAt = (start + performance.now()) / 2;
  room.connected = true;
  renderPlayback();
}

async function poll(room) {
  while (activeRoom === room) {
    await new Promise(resolve => setTimeout(resolve, 750));
    if (activeRoom !== room) return;
    const start = performance.now();
    try {
      const state = await api(roomReadPath(room.code, !room.state.IsHost), { auth: !!session?.token });
      if (activeRoom !== room) return;
      if (!room.connected) notice();
      applyRoomState(room, state, start);
    } catch (error) {
      if (activeRoom !== room) return;
      if ([401, 403, 404].includes(error.status)) {
        const message = roomError(error);
        closeRoom(error.status === 401);
        if (error.status === 401) await openPage();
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
  if (error.status === 401) return "Your Jellyfin sign-in has expired.";
  if (error.status === 403) return "This Jellyfin account cannot access the video for this session.";
  if (error.status === 404) return "This session has ended or the link has expired.";
  return "Could not join the session right now.";
}

function closeRoom(expiredSession = false) {
  const room = activeRoom;
  activeRoom = undefined;
  if (room && !room.state?.IsHost) {
    void api(`${room.path}/Viewers/${encodeURIComponent(viewerId)}`, { method: "DELETE", auth: false, keepalive: true }).catch(() => {});
  }
  player.dispose();
  player = undefined;
  notice();
  if (expiredSession) {
    clearSession();
  } else if (session) {
    updateLink();
    showLibrary();
  } else {
    view("guest-join");
  }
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
  get("play").textContent = playing ? "Pause" : "Play";
  get("playback-state").textContent = playing ? "Playing" : "Paused";
  if (!get("seek").matches(":active") && !room.seeking) get("seek").value = position;
  get("progress").value = position;
  get("time").textContent = `${formatTime(position)} / ${formatTime(state.Duration)}`;
  const viewers = state.Viewers || [];
  get("viewers").textContent = viewers.length
    ? `Watching (${viewers.length}): ${viewers.join(", ")}`
    : "No viewers yet.";
}

async function command(commandName, position) {
  const room = activeRoom;
  if (!room?.state.IsHost || commanding) return;
  commanding = true;
  notice();
  const start = performance.now();
  try {
    const state = await api(room.path + "/Playback", {
      method: "POST",
      body: { Command: commandName, Position: position }
    });
    applyRoomState(room, state, start);
  } catch (error) {
    if (activeRoom === room) notice([401, 403, 404].includes(error.status) ? roomError(error) : "Could not update playback.");
  } finally {
    commanding = false;
    room.seeking = false;
  }
}

get("play").addEventListener("click", () => {
  if (activeRoom) void command(activeRoom.playing ? "pause" : "play");
});
get("stop").addEventListener("click", () => void command("stop"));
get("seek").addEventListener("change", event => {
  if (!activeRoom || commanding) return;
  activeRoom.seeking = true;
  void command("seek", Number(event.target.value));
});
get("enable-video").addEventListener("click", () => { void player?.activate(); });
get("subtitles").addEventListener("change", event => {
  applySubtitleSelection(event.target.value);
});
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
get("copy").addEventListener("click", async () => {
  const field = get("invite-url");
  try {
    await navigator.clipboard.writeText(field.value);
    get("copy-status").textContent = "Link copied.";
  } catch {
    field.focus();
    field.select();
    get("copy-status").textContent = "Copy the selected link.";
  }
});
get("leave").addEventListener("click", async () => {
  const room = activeRoom;
  if (!room) return;
  if (!room.state.IsHost) {
    closeRoom();
    return;
  }
  get("leave").disabled = true;
  try {
    await api(room.path, { method: "DELETE" });
    if (activeRoom === room) closeRoom();
  } catch (error) {
    if (activeRoom === room) notice(error.status === 404 ? roomError(error) : "Could not end the session.");
  } finally {
    get("leave").disabled = false;
  }
});

window.addEventListener("pagehide", event => {
  if (!event.persisted) {
    if (activeRoom && !activeRoom.state?.IsHost) {
      void api(`${activeRoom.path}/Viewers/${encodeURIComponent(viewerId)}`, { method: "DELETE", auth: false, keepalive: true }).catch(() => {});
    }
    player?.dispose();
  }
});
setInterval(renderPlayback, 250);
void openPage();
