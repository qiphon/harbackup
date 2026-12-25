(() => {
  if (window !== window.top || location.origin !== "https://github.com" ||
      window.__autoBackupArtifacts) return;
  window.__autoBackupArtifacts = true;

  function refresh() {
    const run = location.pathname.match(/^\/([\w.-]+\/[\w.-]+)\/actions\/runs\/(\d+)(?:\/|$)/);
    if (!run) return;
    const [, repo, number] = run;
    const path = "/" + repo + "/actions/runs/" + number;
    const table = document.querySelector('#artifacts[data-url="' + path + '/artifacts_partial"]');
    if (!table) return;
    const meta = key => document.querySelector('meta[name="octolytics-dimension-repository_' + key + '"]')?.content;
    const isPublic = meta("public") === "true" && meta("nwo") === repo;
    for (const row of table.querySelectorAll("tr[data-artifact-id]")) {
      const id = row.dataset.artifactId;
      if (!/^[1-9]\d*$/.test(id) || row.querySelector("[data-ab-zip]")) continue;
      const hash = row.querySelector('code[id="artifact-' + id + '-hash"]')?.textContent.trim();
      const direct = path + "/artifacts/" + id;
      const links = [...row.querySelectorAll("a[href]")].filter(a =>
        a.origin === location.origin && a.pathname === direct);
      const label = row.querySelector("td:first-child span.text-bold") ||
        links.find(a => a.textContent.trim());
      const name = label?.textContent.trim();
      if (!name || !/^sha256:[a-f0-9]{64}$/i.test(hash)) continue;
      if (!links.length) {
        // Signed-out public pages only render a span. Never relay private URLs or cookies.
        if (!isPublic || row.querySelector("a[href]")) continue;
        const link = document.createElement("a");
        link.className = "Link";
        link.href = "https://nightly.link/" + repo + "/actions/artifacts/" + id + ".zip";
        link.title = "通过 nightly.link 下载 ZIP";
        label.replaceWith(link);
        link.append(label);
        links.push(link);
      }
      for (const link of links) {
        link.dataset.abZip = "true";
        link.target = "_self";
        link.removeAttribute("download");
        link.setAttribute("data-turbo", "false");
        link.hash = "ab-sha256=" + hash.slice(7) + "&name=" + encodeURIComponent(name + ".zip");
      }
    }
  }
  // GitHub replaces both run summaries and artifact tables without a page reload.
  let pending = false;
  new MutationObserver(() => {
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => { pending = false; refresh(); });
  }).observe(document, {childList: true, subtree: true});
  refresh();
})();
