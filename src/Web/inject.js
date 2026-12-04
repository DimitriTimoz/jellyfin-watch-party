(() => {
  const scriptSrc = document.currentScript?.src;
  if (!scriptSrc) return;

  const watchPartyBase = new URL("./", scriptSrc);
  const serverBase = new URL("../", watchPartyBase);

  const activeStorageKey = "watch-party:host-room";
  let active = null;
  let starting = false;
  let commandQueue = Promise.resolve();
  let scheduledScan = false;
  let lastObservedItemId = null;

  function observeUrlForItemId(url) {
    const id = extractItemId(typeof url === "string" ? url : url?.url);
    if (id) lastObservedItemId = id;
  }

  const nativeFetch = window.fetch;
  if (typeof nativeFetch === "function") {
    window.fetch = function (input, init) {
      observeUrlForItemId(input);
      return nativeFetch.apply(this, arguments);
    };
  }

  const nativeXhrOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (_method, url) {
    observeUrlForItemId(url);
    return nativeXhrOpen.apply(this, arguments);
  };

  function getAuth() {
    const client = window.ApiClient;
    if (client?.accessToken) {
      const token = client.accessToken();
      if (token) {
        return {
          token,
          deviceId: client.deviceId?.() || "watchparty-web"
        };
      }
    }

    try {
      const creds = JSON.parse(localStorage.getItem("jellyfin_credentials") || "null");
      const servers = Array.isArray(creds?.Servers) ? creds.Servers : [];
      const match =
        servers.find(s => s?.AccessToken && [s.ManualAddress, s.LocalAddress, s.RemoteAddress].some(a => a?.startsWith(location.origin))) ||
        servers.find(s => s?.AccessToken);
      if (match?.AccessToken) {
        return {
          token: match.AccessToken,
          deviceId: match.DeviceId || "watchparty-web"
        };
      }
    } catch {
      // Ignore malformed localStorage entries.
    }

    return null;
  }

  function authHeader(auth) {
    return `MediaBrowser Client="Watch Party", Device="Web", DeviceId="${auth.deviceId}", Version="1.0.5", Token="${auth.token}"`;
  }

  async function api(url, { method = "GET", body, keepalive = false } = {}) {
    const auth = getAuth();
    if (!auth) throw new Error("Not signed in to Jellyfin.");

    const response = await fetch(url, {
      method,
      headers: {
        "Authorization": authHeader(auth),
        ...(body && { "Content-Type": "application/json" })
      },
      body: body && JSON.stringify(body),
      cache: "no-store",
      keepalive
    });

    if (!response.ok) {
      throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
    }
    return response.status === 204 ? undefined : response.json();
  }

  function extractItemId(url) {
    if (!url) return null;
    const videoMatch = url.match(/\/Videos\/([0-9a-fA-F-]{32,36})\//i);
    if (videoMatch) return videoMatch[1];
    const infoMatch = url.match(/\/Items\/([0-9a-fA-F-]{32,36})\/PlaybackInfo/i);
    return infoMatch ? infoMatch[1] : null;
  }

  async function findPlayingItemId(video) {
    const fromSrc = extractItemId(video?.currentSrc || video?.src);
    if (fromSrc) return fromSrc;

    if (lastObservedItemId) return lastObservedItemId;

    const auth = getAuth();
    if (auth) {
      try {
        const sessions = await api(new URL(`Sessions?DeviceId=${encodeURIComponent(auth.deviceId)}`, serverBase));
        const playing = Array.isArray(sessions) ? sessions.find(s => s?.NowPlayingItem?.Id) : null;
        if (playing?.NowPlayingItem?.Id) return playing.NowPlayingItem.Id;
      } catch {
        // Non-admin users may not have access to /Sessions; ignore and fall through.
      }
    }

    return null;
  }

  function sendCommand(command, position) {
    if (!active) return;
    const code = active.code;
    commandQueue = commandQueue
      .then(() => api(new URL(`Rooms/${encodeURIComponent(code)}/Playback`, watchPartyBase), {
        method: "POST",
        body: { Command: command, ...(position !== undefined && { Position: position }) }
      }))
      .catch(() => {});
  }

  function formatViewers(viewers) {
    return viewers?.length ? `Watching (${viewers.length}): ${viewers.join(", ")}` : "No viewers yet.";
  }

  function updateButtonState() {
    const buttons = document.querySelectorAll("#videoOsdPage .btnWatchParty");
    const count = active?.viewers?.length || 0;
    for (const button of buttons) {
      button.style.color = active ? "#00a4dc" : "";
      button.style.position = "relative";
      button.setAttribute("aria-pressed", active ? "true" : "false");
      button.title = active
        ? (count ? `Watch Party (${count} watching)` : "Watch Party (active)")
        : "Watch Party";

      let badge = button.querySelector(".watchparty-badge");
      if (active && count > 0) {
        if (!badge) {
          badge = document.createElement("span");
          badge.className = "watchparty-badge";
          Object.assign(badge.style, {
            position: "absolute",
            top: "2px",
            right: "2px",
            minWidth: "16px",
            height: "16px",
            padding: "0 4px",
            borderRadius: "999px",
            background: "#00a4dc",
            color: "#fff",
            fontSize: "10px",
            fontWeight: "700",
            lineHeight: "16px",
            textAlign: "center",
            pointerEvents: "none"
          });
          button.append(badge);
        }
        badge.textContent = String(count);
      } else if (badge) {
        badge.remove();
      }
    }

    const viewersEl = document.getElementById("watchparty-osd-viewers");
    if (viewersEl && active) {
      viewersEl.textContent = formatViewers(active.viewers);
    }
  }

  function removePopover() {
    document.getElementById("watchparty-osd-popover")?.remove();
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  }

  function showPopover({ inviteUrl = "", statusText = "", isError = false } = {}) {
    removePopover();

    const card = document.createElement("div");
    card.id = "watchparty-osd-popover";
    Object.assign(card.style, {
      position: "fixed",
      right: "24px",
      bottom: "112px",
      width: "min(380px, calc(100vw - 32px))",
      padding: "14px 16px",
      borderRadius: "10px",
      background: "rgba(24, 24, 28, 0.95)",
      backdropFilter: "blur(12px)",
      border: "1px solid rgba(255, 255, 255, 0.14)",
      boxShadow: "0 12px 32px rgba(0, 0, 0, 0.55)",
      color: "#fff",
      fontFamily: "inherit",
      fontSize: "14px",
      zIndex: "999999",
      display: "grid",
      gap: "10px"
    });

    for (const evt of ["click", "mousedown", "mouseup", "pointerdown", "touchstart", "keydown"]) {
      card.addEventListener(evt, e => e.stopPropagation());
    }

    const header = document.createElement("div");
    Object.assign(header.style, {
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      gap: "8px"
    });

    const title = document.createElement("strong");
    title.textContent = "Watch Party";
    title.style.fontSize = "15px";

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.textContent = "×";
    closeBtn.setAttribute("aria-label", "Close");
    Object.assign(closeBtn.style, {
      background: "transparent",
      border: "none",
      color: "rgba(255,255,255,0.75)",
      fontSize: "20px",
      lineHeight: "1",
      cursor: "pointer",
      padding: "2px 6px"
    });
    closeBtn.addEventListener("click", removePopover);
    header.append(title, closeBtn);
    card.append(header);

    const status = document.createElement("div");
    status.textContent = statusText;
    status.style.color = isError ? "#ff8a80" : "rgba(255,255,255,0.8)";
    status.style.fontSize = "13px";
    card.append(status);

    if (inviteUrl) {
      const row = document.createElement("div");
      Object.assign(row.style, { display: "flex", gap: "8px", alignItems: "center" });

      const input = document.createElement("input");
      input.type = "url";
      input.readOnly = true;
      input.value = inviteUrl;
      Object.assign(input.style, {
        flex: "1",
        minWidth: "0",
        padding: "7px 9px",
        borderRadius: "6px",
        border: "1px solid rgba(255,255,255,0.18)",
        background: "rgba(0,0,0,0.35)",
        color: "#fff",
        fontSize: "12px"
      });
      input.addEventListener("focus", () => input.select());

      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.textContent = "Copy";
      Object.assign(copyBtn.style, {
        padding: "7px 12px",
        borderRadius: "6px",
        border: "none",
        background: "#00a4dc",
        color: "#fff",
        fontWeight: "600",
        fontSize: "12px",
        cursor: "pointer",
        flexShrink: "0"
      });
      copyBtn.addEventListener("click", async () => {
        const ok = await copyText(inviteUrl);
        if (!ok) {
          input.focus();
          input.select();
        }
        status.textContent = ok ? "Invite link copied!" : "Select and copy the link above.";
      });

      row.append(input, copyBtn);
      card.append(row);

      const viewersEl = document.createElement("div");
      viewersEl.id = "watchparty-osd-viewers";
      viewersEl.textContent = formatViewers(active?.viewers);
      viewersEl.style.fontSize = "12px";
      viewersEl.style.color = "rgba(255,255,255,0.88)";
      card.append(viewersEl);

      const stopBtn = document.createElement("button");
      stopBtn.type = "button";
      stopBtn.textContent = "End Watch Party";
      Object.assign(stopBtn.style, {
        padding: "7px 12px",
        borderRadius: "6px",
        border: "1px solid rgba(255, 107, 107, 0.4)",
        background: "rgba(255, 107, 107, 0.14)",
        color: "#ff9b9b",
        fontWeight: "600",
        fontSize: "12px",
        cursor: "pointer",
        justifySelf: "start"
      });
      stopBtn.addEventListener("click", () => stopWatchParty());
      card.append(stopBtn);
    }

    document.body.append(card);
  }

  function saveActive() {
    if (!active) {
      sessionStorage.removeItem(activeStorageKey);
      return;
    }
    sessionStorage.setItem(activeStorageKey, JSON.stringify({
      code: active.code,
      itemId: active.itemId,
      inviteUrl: active.inviteUrl
    }));
  }

  function stopWatchParty({ keepalive = false } = {}) {
    if (!active) return;
    const { code, cleanups, videoCleanups, graceTimer } = active;
    active = null;
    saveActive();
    if (graceTimer) clearTimeout(graceTimer);
    for (const cleanup of cleanups) cleanup();
    for (const cleanup of videoCleanups) cleanup();
    removePopover();
    updateButtonState();

    api(new URL(`Rooms/${encodeURIComponent(code)}`, watchPartyBase), {
      method: "DELETE",
      keepalive
    }).catch(() => {});
  }

  async function syncMediaChange(video) {
    if (!active || active.video !== video) return;
    const nextItemId = await findPlayingItemId(video);
    if (!active || active.video !== video || !nextItemId) return;

    if (nextItemId.replaceAll("-", "").toLowerCase() !== active.itemId.replaceAll("-", "").toLowerCase()) {
      const currentCode = active.code;
      try {
        await api(new URL(`Rooms/${encodeURIComponent(currentCode)}/Media`, watchPartyBase), {
          method: "POST",
          body: { ItemId: nextItemId }
        });
        if (!active || active.code !== currentCode) return;
        active.itemId = nextItemId;
        saveActive();
        if (Number.isFinite(video.currentTime) && video.currentTime > 0) {
          sendCommand("seek", video.currentTime);
        }
        sendCommand(video.paused ? "pause" : "play");
      } catch {
        // Ignore transient media-switch errors.
      }
    }
  }

  function attachVideo(video) {
    if (!active) return;
    for (const cleanup of active.videoCleanups) cleanup();
    active.videoCleanups = [];
    active.video = video;
    if (active.graceTimer) {
      clearTimeout(active.graceTimer);
      active.graceTimer = null;
    }

    const onPlay = () => {
      if (Number.isFinite(video.currentTime)) {
        sendCommand("seek", video.currentTime);
      }
      sendCommand("play");
    };
    const onPause = () => {
      if (!video.ended) sendCommand("pause");
    };
    const onSeeked = () => {
      if (Number.isFinite(video.currentTime)) {
        sendCommand("seek", video.currentTime);
      }
    };
    const onEnded = () => sendCommand("stop");
    const onLoadedMetadata = () => { void syncMediaChange(video); };

    video.addEventListener("play", onPlay);
    video.addEventListener("pause", onPause);
    video.addEventListener("seeked", onSeeked);
    video.addEventListener("ended", onEnded);
    video.addEventListener("loadedmetadata", onLoadedMetadata);

    active.videoCleanups = [
      () => video.removeEventListener("play", onPlay),
      () => video.removeEventListener("pause", onPause),
      () => video.removeEventListener("seeked", onSeeked),
      () => video.removeEventListener("ended", onEnded),
      () => video.removeEventListener("loadedmetadata", onLoadedMetadata)
    ];

    if (video.readyState >= 1) {
      void syncMediaChange(video);
    }
  }

  async function startWatchParty() {
    if (starting) return;
    const video = document.querySelector("#videoOsdPage video, .videoPlayerContainer video");
    if (!video) {
      showPopover({ statusText: "No active video player found.", isError: true });
      return;
    }

    starting = true;
    try {
      const itemId = await findPlayingItemId(video);
      if (!itemId) {
        showPopover({ statusText: "Could not detect the playing video ID.", isError: true });
        return;
      }

      const room = await api(new URL("Rooms", watchPartyBase), {
        method: "POST",
        body: { ItemId: itemId }
      });

      const code = room.Code ?? room.code;
      const inviteUrl = new URL(`#${new URLSearchParams({ join: code }).toString()}`, watchPartyBase).href;

      const pollTimer = setInterval(async () => {
        if (!active || active.code !== code) return;
        try {
          const state = await api(new URL(`Rooms/${encodeURIComponent(code)}`, watchPartyBase));
          if (!active || active.code !== code) return;
          active.viewers = state.Viewers || state.viewers || [];
          updateButtonState();
        } catch {
          // Ignore transient polling errors.
        }
      }, 2000);

      active = {
        code,
        itemId,
        video: null,
        inviteUrl,
        viewers: room.Viewers || room.viewers || [],
        graceTimer: null,
        cleanups: [() => clearInterval(pollTimer)],
        videoCleanups: []
      };
      saveActive();

      attachVideo(video);

      if (Number.isFinite(video.currentTime) && video.currentTime > 0) {
        sendCommand("seek", video.currentTime);
      }
      sendCommand(video.paused ? "pause" : "play");

      updateButtonState();
      const copied = await copyText(inviteUrl);
      showPopover({
        inviteUrl,
        statusText: copied
          ? "Invite link copied — share it with your friends."
          : "Share this link with your friends."
      });
    } catch (error) {
      const msg = error?.status === 429
        ? "Too many active Watch Party sessions."
        : "Could not start Watch Party.";
      showPopover({ statusText: msg, isError: true });
    } finally {
      starting = false;
    }
  }

  function handleButtonClick(event) {
    event.preventDefault();
    event.stopPropagation();
    if (active) {
      if (document.getElementById("watchparty-osd-popover")) {
        removePopover();
      } else {
        showPopover({
          inviteUrl: active.inviteUrl,
          statusText: "Share this link with your friends."
        });
      }
      return;
    }
    startWatchParty();
  }

  function createWatchPartyButton() {
    const button = document.createElement("button");
    button.type = "button";
    button.setAttribute("is", "paper-icon-button-light");
    button.className = "btnWatchParty autoSize paper-icon-button-light";
    button.title = "Watch Party";
    button.setAttribute("aria-label", "Watch Party");
    button.innerHTML =
      '<svg viewBox="0 0 24 24" width="24" height="24" fill="currentColor" aria-hidden="true" style="display:block">' +
      '<path d="M16 11c1.66 0 2.99-1.34 2.99-3S17.66 5 16 5c-1.66 0-3 1.34-3 3s1.34 3 3 3zm-8 0c1.66 0 2.99-1.34 2.99-3S9.66 5 8 5C6.34 5 5 6.34 5 8s1.34 3 3 3zm0 2c-2.33 0-7 1.17-7 3.5V19h14v-2.5c0-2.33-4.67-3.5-7-3.5zm8 0c-.29 0-.62.02-.97.05 1.16.84 1.97 1.97 1.97 3.45V19h6v-2.5c0-2.33-4.67-3.5-7-3.5z"/>' +
      "</svg>";
    button.addEventListener("click", handleButtonClick);
    return button;
  }

  function syncDom() {
    scheduledScan = false;

    if (active) {
      if (active.video && !active.video.isConnected) {
        for (const cleanup of active.videoCleanups) cleanup();
        active.videoCleanups = [];
        active.video = null;
        if (!active.graceTimer) {
          active.graceTimer = setTimeout(() => stopWatchParty(), 15000);
        }
      }

      if (!active.video) {
        const nextVideo = document.querySelector("#videoOsdPage video, .videoPlayerContainer video");
        if (nextVideo?.isConnected) {
          attachVideo(nextVideo);
        }
      }
    }

    for (const buttons of document.querySelectorAll("#videoOsdPage .osdControls .buttons")) {
      if (!buttons.querySelector(".btnWatchParty")) {
        const btn = createWatchPartyButton();
        const fullscreen = buttons.querySelector(".btnFullscreen");
        if (fullscreen) {
          buttons.insertBefore(btn, fullscreen);
        } else {
          buttons.append(btn);
        }
        updateButtonState();
      }
    }
  }

  function scheduleSync() {
    if (scheduledScan) return;
    scheduledScan = true;
    requestAnimationFrame(syncDom);
  }

  function restoreActiveRoom() {
    try {
      const saved = JSON.parse(sessionStorage.getItem(activeStorageKey) || "null");
      if (!saved?.code || !saved?.itemId) return;
      const code = saved.code;
      const pollTimer = setInterval(async () => {
        if (!active || active.code !== code) return;
        try {
          const state = await api(new URL(`Rooms/${encodeURIComponent(code)}`, watchPartyBase));
          if (!active || active.code !== code) return;
          active.viewers = state.Viewers || state.viewers || [];
          updateButtonState();
        } catch (err) {
          if (err?.status === 404 && active?.code === code) {
            stopWatchParty();
          }
        }
      }, 2000);

      active = {
        code,
        itemId: saved.itemId,
        video: null,
        inviteUrl: saved.inviteUrl,
        viewers: [],
        graceTimer: setTimeout(() => stopWatchParty(), 15000),
        cleanups: [() => clearInterval(pollTimer)],
        videoCleanups: []
      };
    } catch {
      // Ignore malformed sessionStorage.
    }
  }

  restoreActiveRoom();
  const observer = new MutationObserver(scheduleSync);
  observer.observe(document.documentElement, { childList: true, subtree: true });
  scheduleSync();
})();
