(() => {
  if (window.top !== window) return;
  function attach() {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = "•••";
    button.setAttribute("aria-label", "浏览器操作");
    button.style.cssText = "all:initial;position:fixed;box-sizing:border-box;text-align:center;z-index:2147483647;padding:0;width:__DOT_SIZE__px;height:__DOT_SIZE__px;border:0;border-radius:50%;color:white;text-shadow:0 1px 3px black;font:600 15px system-ui;cursor:pointer;touch-action:none;user-select:none";
    const ring = document.createElement("span");
    ring.style.cssText = "position:absolute;inset:4px;border:2.5px solid currentColor;border-top-color:transparent;border-radius:50%;pointer-events:none";
    ring.setAttribute("aria-hidden", "true");
    button.append(ring);
    let animation;
    function loading(active) {
      button.setAttribute("aria-busy", String(active));
      ring.style.display = active ? "block" : "none";
      if (!active) {
        animation?.cancel();
        animation = undefined;
      } else if (!animation) {
        animation = ring.animate?.([{transform:"rotate(0deg)"}, {transform:"rotate(360deg)"}],
                                   {duration:900, iterations:Infinity});
      }
    }
    loading(document.readyState !== "complete");
    window.addEventListener("load", () => loading(false));
    window.addEventListener("pageshow", () => loading(false));
    window.addEventListener("autobackup-loading", () => loading(true));
    let start;
    let dragged = false;
    let position = __DOT_POSITION__;
    function bounds() {
      return [Math.max(0, innerWidth - button.offsetWidth - 32),
              Math.max(0, innerHeight - button.offsetHeight - 32)];
    }
    function move(x, y) {
      const [width, height] = bounds();
      button.style.left = Math.max(16, Math.min(16 + width, x)) + "px";
      button.style.top = Math.max(16, Math.min(16 + height, y)) + "px";
    }
    function restore() {
      const [width, height] = bounds();
      move(16 + width * position[0] / 10000, 16 + height * position[1] / 10000);
    }
    window.addEventListener("autobackup-loaded", ({detail}) => {
      loading(false);
      if (start || !Array.isArray(detail) || detail.length !== 2 ||
          !detail.every(n => Number.isInteger(n) && n >= 0 && n <= 10000)) return;
      position = detail;
      restore();
    });
    function applyAppearance(detail) {
      if (typeof detail?.color !== "string" || !/^#[a-f0-9]{6}$/i.test(detail.color) || !Number.isInteger(detail.size) ||
          detail.size < 44 || detail.size > 88) return;
      button.style.backgroundColor = detail.color;
      button.style.width = button.style.height = detail.size + "px";
      const rgb = detail.color.slice(1).match(/../g).map(c => parseInt(c, 16));
      button.style.color = rgb[0]*299 + rgb[1]*587 + rgb[2]*114 > 145000 ? "black" : "white";
      if (!start) restore();
    }
    window.addEventListener("autobackup-dot", ({detail}) => applyAppearance(detail));
    button.onpointerdown = event => {
      if (!event.isPrimary || event.button !== 0 || !event.isTrusted) return;
      button.setPointerCapture(event.pointerId);
      start = { x: event.clientX, y: event.clientY, left: button.offsetLeft, top: button.offsetTop };
      dragged = false;
    };
    button.onpointermove = event => {
      if (!start || !button.hasPointerCapture(event.pointerId)) return;
      const dx = event.clientX - start.x;
      const dy = event.clientY - start.y;
      if (Math.hypot(dx, dy) > 6) dragged = true;
      if (dragged) move(start.left + dx, start.top + dy);
    };
    button.onpointerup = event => {
      if (!start || !event.isTrusted || !button.hasPointerCapture(event.pointerId)) return;
      start = undefined;
      if (!dragged) return;
      const [width, height] = bounds();
      position = [width ? Math.round((button.offsetLeft - 16) * 10000 / width) : position[0],
                  height ? Math.round((button.offsetTop - 16) * 10000 / height) : position[1]];
      // Hand off to the host without navigating away from a still-loading page.
      window.open("https://position.autobackup.invalid/__DOT_SESSION__/" + position.join("/"), "_blank");
    };
    button.onlostpointercapture = () => {
      if (start) restore();
      start = undefined;
    };
    const panel = document.createElement("dialog");
    panel.style.cssText = "width:min(410px,84vw);border:none;border-radius:20px;background:white;color:#125440;padding:20px";
    const root = document.createElement("div");
    panel.append(root);
    const menu = root.attachShadow({mode:"closed"});
    const heading = document.createElement("strong");
    heading.textContent = "浏览器操作";
    const input = document.createElement("input");
    input.setAttribute("aria-label", "网址");
    input.style.cssText = "display:block;width:100%;box-sizing:border-box;margin:14px 0;padding:12px;border-radius:12px;border:1px solid #abcac0;font-size:16px";
    menu.append(heading, input);
    function go() {
      const raw = input.value.trim();
      try {
        const url = new URL(raw.includes("://") ? raw : "https://" + raw);
        if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) throw Error();
        location.assign(url.href);
        panel.close();
      } catch { input.setCustomValidity("请输入有效的 HTTP 或 HTTPS 网址"); input.reportValidity(); }
    }
    input.oninput = () => input.setCustomValidity("");
    input.onkeydown = e => { if (e.key === "Enter") go(); };
    let fullscreen;
    for (const [title, action] of [
      ["前往", go], ["后退", () => history.back()], ["前进", () => history.forward()],
      ["刷新", () => location.reload()],
      ["视频全屏", () => {
        const video = window.__autoBackupVideo;
        if (video?.state() === "fullscreen") video.exit();
        else video?.enter(true);
      }],
      ["全部功能与设置", () => location.assign("https://tools.autobackup.invalid/__DOT_SESSION__")],
      ["退出浏览器", () => location.assign("https://exit.autobackup.invalid/")], ["收起", () => {}]
    ]) {
      const item = document.createElement("button");
      if (title === "视频全屏") fullscreen = item;
      item.textContent = title;
      item.style.cssText = "border:none;border-radius:12px;padding:12px;margin:3px;background:#125440;color:white;cursor:pointer";
      item.onclick = () => { if (action !== go) panel.close(); action(); };
      menu.append(item);
    }
    document.documentElement.append(panel);
    button.onclick = event => {
      if (dragged && event.detail !== 0) return;
      const state = window.__autoBackupVideo?.state();
      fullscreen.hidden = !state || state === "none";
      fullscreen.textContent = state === "fullscreen" ? "退出全屏" : "视频全屏";
      input.value = location.href;
      input.setCustomValidity("");
      panel.showModal();
      input.select();
    };
    window.addEventListener("resize", restore);
    document.documentElement.appendChild(button);
    applyAppearance({color:"__DOT_COLOR__", size:__DOT_SIZE__});
  }
  if (document.body) attach();
  else {
    const observer = new MutationObserver(() => {
      if (!document.body) return;
      observer.disconnect();
      attach();
    });
    observer.observe(document, { childList:true, subtree:true });
  }
})();
