(() => {
  if (window.__autoBackupVideoDefaults) return;
  window.__autoBackupVideoDefaults = true;

  // Set playback defaults per source. Never change device volume or fight the user's controls.
  const sessions = new WeakMap();
  const pending = new Set();
  function audible(video, state) {
    if (!video.isConnected || sessions.get(video) !== state) return;
    const wasPlaying = !video.paused && !video.ended;
    try { video.volume = 1; } catch { /* Some WebViews only expose system volume. */ }
    try {
      video.defaultMuted = false;
      video.muted = false;
    } catch { return; }
    // Some engines pause a muted autoplay when audio is enabled. Keep the stream
    // running muted until the next real gesture if audible playback is blocked.
    if (wasPlaying && video.paused && !video.ended) {
      video.play().catch(error => {
        if (error.name !== "NotAllowedError" || sessions.get(video) !== state || !video.isConnected) return;
        video.muted = true;
        pending.add(video);
        video.play().catch(() => {});
      });
    }
  }

  function start(video) {
    if (!(video instanceof HTMLVideoElement) || sessions.has(video)) return;
    const state = { retries: 2, until: performance.now() + 1500 };
    sessions.set(video, state);
    audible(video, state);
  }
  document.addEventListener("playing", event => start(event.target), true);
  document.addEventListener("emptied", event => {
    sessions.delete(event.target);
    pending.delete(event.target);
  }, true);
  document.addEventListener("volumechange", event => {
    const video = event.target;
    const state = sessions.get(video);
    if (!state || pending.has(video) || video.paused || performance.now() > state.until ||
        state.retries <= 0 || (!video.muted && video.volume === 1)) return;
    state.retries--;
    audible(video, state);
  }, true);

  function gesture(event) {
    if (!event.isTrusted) return;
    for (const video of document.querySelectorAll("video")) {
      const state = sessions.get(video);
      if (state) state.retries = 0;
    }
    for (const video of pending) {
      pending.delete(video);
      if (!video.isConnected || video.ended) continue;
      audible(video, sessions.get(video));
    }
  }
  for (const name of ["pointerdown", "keydown", "touchend", "click"]) {
    document.addEventListener(name, gesture, true);
  }
  // Older WebViews install the script at page commit, possibly after playback started.
  for (const video of document.querySelectorAll("video")) {
    if (!video.paused && !video.ended) start(video);
  }
})();
