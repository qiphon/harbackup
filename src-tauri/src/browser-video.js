(() => {
  if (window.__autoBackupVideo) return;

  // Keep the original player (including its MediaSource, DRM and playback position) in place.
  let restore;
  function player() {
    let best, bestScore = -1;
    function find(doc, frames) {
      for (const video of doc.querySelectorAll("video")) {
        const rect = video.getBoundingClientRect();
        const area = Math.max(0, Math.min(rect.right, doc.defaultView.innerWidth) - Math.max(rect.left, 0)) *
          Math.max(0, Math.min(rect.bottom, doc.defaultView.innerHeight) - Math.max(rect.top, 0));
        const score = (!video.paused && !video.ended ? 1e12 : 0) + area;
        if (score > bestScore) {
          bestScore = score;
          best = { video, frames };
        }
      }
      for (const frame of doc.querySelectorAll("iframe")) {
        if (frame.contentDocument) find(frame.contentDocument, frames.concat(frame));
      }
    }
    find(document, []);
    return best;
  }

  // Embedded WebViews may deny requestFullscreen outside a page gesture.
  // In that case fill the already immersive browser window, undoing only our own changes.
  function fill({video, frames}) {
    if (!video.isConnected || restore || document.fullscreenElement) return;
    const undo = [];
    function set(el, name, value) {
      const old = el.style.getPropertyValue(name);
      const priority = el.style.getPropertyPriority(name);
      el.style.setProperty(name, value, "important");
      undo.push(() => el.style.setProperty(name, old, priority));
    }
    const layers = [...frames, video];
    const observer = new MutationObserver(() => {
      if (layers.some(el => !el.isConnected)) restore?.();
    });
    for (const layer of layers) {
      const doc = layer.ownerDocument;
      observer.observe(doc, {childList:true, subtree:true});
      for (let el = layer.parentElement; el; el = el.parentElement) {
        const style = doc.defaultView.getComputedStyle(el);
        for (const key of ["transform", "filter", "perspective", "contain", "clip-path"]) {
          if (style.getPropertyValue(key) && style.getPropertyValue(key) !== "none") set(el, key, "none");
        }
        if (style.position && style.position !== "static") set(el, "z-index", "2147483646");
        if (el === doc.body || el === doc.documentElement) set(el, "overflow", "hidden");
      }
      for (const [key,value] of Object.entries({
        position:"fixed", top:"0", left:"0", width:"100%", height:"100%",
        "max-width":"none", "max-height":"none", "z-index":"2147483646",
        margin:"0", padding:"0", border:"0", transform:"none", "object-fit":"contain", background:"black"
      })) set(layer,key,value);
    }
    const focus = video.ownerDocument.activeElement;
    const controls = video.controls;
    video.controls = true;
    video.focus({preventScroll:true});
    restore = () => {
      restore = undefined;
      observer.disconnect();
      video.controls = controls;
      for (const reset of undo.reverse()) reset();
      if (focus?.isConnected) focus.focus({preventScroll:true});
    };
  }

  const fullscreen = () => document.fullscreenElement || document.webkitFullscreenElement;
  function exit() {
    if (fullscreen()) {
      const leave = document.exitFullscreen || document.webkitExitFullscreen;
      if (!leave) return false;
      leave.call(document)?.catch?.(() => {});
      return true;
    }
    if (!restore) return false;
    restore();
    return true;
  }
  function enter(gesture = false) {
    const chosen = player();
    if (!chosen || restore || fullscreen()) return false;
    const { video } = chosen;
    if (gesture && video.requestFullscreen) {
      try {
        video.requestFullscreen().catch(() => fill(chosen));
        return true;
      } catch { /* Fall back to viewport mode. */ }
    }
    fill(chosen);
    return true;
  }

  window.__autoBackupVideo = {
    state: () => restore ? "fullscreen" : !player() ? "none" : fullscreen() ? "fullscreen" : "video",
    isFullscreen: () => !!(restore || fullscreen()),
    enter, exit
  };
  window.addEventListener("pagehide", () => restore?.());
  window.addEventListener("keydown", event => {
    if (restore && (event.key === "Escape" || event.key === "BrowserBack") && exit()) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }, true);

  if (!/(^|\.)yangshipin\.cn\.?$/i.test(location.hostname)) return;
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
