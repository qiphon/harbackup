// Installed only in desktop-mode mobile browsers, before the page parses its head.
(() => {
  if (window !== window.top) return;
  const content = "width=1280, user-scalable=yes, maximum-scale=10";
  function apply() {
    const head = document.head;
    if (!head) return;
    const tags = head.querySelectorAll('meta[name="viewport" i]');
    if (!tags.length) {
      const meta = document.createElement("meta");
      meta.name = "viewport";
      meta.content = content;
      head.appendChild(meta);
    }
    for (const meta of tags) {
      if (meta.content !== content) meta.content = content;
    }
  }
  // Watch only the head after it exists. Some sites replace viewport tags on navigation.
  const observer = new MutationObserver(() => {
    if (document.head) start();
  });
  function start() {
    observer.disconnect();
    apply();
    observer.observe(document.head, {
      childList: true, subtree: true, attributes: true, attributeFilter: ["name", "content"],
    });
  }
  if (document.head) start();
  else observer.observe(document, { childList: true, subtree: true });
})();
