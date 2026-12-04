import { PartyPlayer, formatTime } from "./player.js";

const get = id => document.getElementById(id);
const video = get("video");
const base = new URL("../", location.href);
const pageSize = 24;
const storageKey = "watch-party:" + base.pathname;
let session = JSON.parse(sessionStorage.getItem(storageKey) || "null");
let deviceId = session?.deviceId ?? newDeviceId();
let activeRoom;
let search = "";
let page = 0;
let listRequest = 0;
let creating = false;
let commanding = false;
let player;

function newDeviceId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("");
}

function authHeader(token = session?.token) {
  const fields = `Client="Watch Party", Device="Web", DeviceId="${deviceId}", Version="1.0.0"`;
  return "MediaBrowser " + fields + (token ? `, Token="${token}"` : "");
}

async function api(path, { method = "GET", body, auth = true } = {}) {
  const response = await fetch(new URL(path, base), {
    method,
    headers: {
      "Authorization": authHeader(auth ? session?.token : ""),
      ...(body && { "Content-Type": "application/json" })
    },
    body: body && JSON.stringify(body),
    cache: "no-store",
    signal: AbortSignal.timeout(8000)
  });
  if (!response.ok) {
    throw Object.assign(new Error("Requête Jellyfin refusée"), { status: response.status });
  }

  return response.status === 204 ? undefined : response.json();
}

function notice(message = "") {
  get("notice").textContent = message;
  get("notice").hidden = !message;
}

function view(id) {
  for (const section of ["login", "library", "room"]) {
    get(section).hidden = section !== id;
  }
  get("logout").hidden = id !== "library";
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

async function openPage() {
  if (!session) {
    get("login-title").textContent = invitedRoom() ? "Rejoindre une séance" : "Connexion à Jellyfin";
    view("login");
    return;
  }

  const code = invitedRoom();
  if (code) {
    try {
      const start = performance.now();
      const state = await api("WatchParty/Rooms/" + encodeURIComponent(code));
      openRoom(state, start);
      return;
    } catch (error) {
      if (error.status === 401) {
        clearSession();
        await openPage();
        return;
      }
      showLibrary();
      notice(roomError(error));
      return;
    }
  }

  showLibrary();
}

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
    notice(error.status === 401 ? "Identifiants Jellyfin incorrects." : "Connexion à Jellyfin impossible.");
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
      row.textContent = "Aucune vidéo trouvée.";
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
    notice("La bibliothèque Jellyfin est indisponible.");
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
        ? "La limite de séances ouvertes est atteinte. Terminez une séance avant d’en créer une autre."
        : "Impossible de créer une séance pour cette vidéo.");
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
  get("role").textContent = state.IsHost ? "Hôte de la séance" : "Invité";
  get("leave").textContent = state.IsHost ? "Terminer la séance" : "Quitter la séance";
  get("host-controls").hidden = !state.IsHost;
  get("seek").hidden = !state.IsHost;
  get("progress").hidden = state.IsHost;
  get("seek").max = state.Duration;
  get("progress").max = state.Duration;
  get("invite").hidden = !state.IsHost;
  get("invite-url").value = updateLink(state.Code);
  get("copy-status").textContent = "";
  get("enable-video").hidden = true;
  notice();
  view("room");

  const currentPlayer = new PartyPlayer(video, api, base, authHeader(), session, () => {
    if (player === currentPlayer) notice("La vidéo ne peut pas être lue. Vérifiez le format et les droits de transcodage sur Jellyfin.");
  });
  player = currentPlayer;
  applyRoomState(room, state, start);
  void currentPlayer.load(state.ItemId).catch(currentPlayer.handleError);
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
      const state = await api(room.path);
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
      notice("Connexion à la séance interrompue. Reconnexion en cours…");
      renderPlayback();
    }
  }
}

function roomError(error) {
  if (error.status === 401) return "Votre connexion Jellyfin a expiré.";
  if (error.status === 403) return "Ce compte Jellyfin n’a pas accès à la vidéo de cette séance.";
  if (error.status === 404) return "Cette séance est terminée ou le lien a expiré.";
  return "Impossible de joindre la séance pour le moment.";
}

function closeRoom(expiredSession = false) {
  activeRoom = undefined;
  player.dispose();
  player = undefined;
  notice();
  if (expiredSession) {
    clearSession();
  } else {
    updateLink();
    showLibrary();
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
  get("play").textContent = playing ? "Pause" : "Lire";
  get("playback-state").textContent = playing ? "En lecture" : "En pause";
  if (!get("seek").matches(":active") && !room.seeking) get("seek").value = position;
  get("progress").value = position;
  get("time").textContent = `${formatTime(position)} / ${formatTime(state.Duration)}`;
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
    if (activeRoom === room) notice([401, 403, 404].includes(error.status) ? roomError(error) : "La commande a échoué.");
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
get("mute").addEventListener("click", () => {
  video.muted = !video.muted;
  get("mute").textContent = video.muted ? "Rétablir le son" : "Couper le son";
  get("mute").setAttribute("aria-pressed", String(video.muted));
});
if (document.fullscreenEnabled) {
  get("fullscreen").hidden = false;
  get("fullscreen").addEventListener("click", () => {
    void video.requestFullscreen().catch(() => notice("Le plein écran est indisponible."));
  });
}
get("copy").addEventListener("click", async () => {
  const field = get("invite-url");
  try {
    await navigator.clipboard.writeText(field.value);
    get("copy-status").textContent = "Lien copié.";
  } catch {
    field.focus();
    field.select();
    get("copy-status").textContent = "Copiez le lien sélectionné.";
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
    if (activeRoom === room) notice(error.status === 404 ? roomError(error) : "Impossible de terminer la séance.");
  } finally {
    get("leave").disabled = false;
  }
});

window.addEventListener("pagehide", event => {
  if (!event.persisted) player?.dispose();
});
setInterval(renderPlayback, 250);
void openPage();
