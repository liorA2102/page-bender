// The mock as Claude Code shows it: no editor bar, and it reloads itself
// when the working file changes, so each edit appears in the browser on its
// own. Scroll positions (the window's and any scrolled panel's) survive the
// reload.
(() => {
  const slug = window.__PM_SLUG;
  if (!slug) return;
  const KEY = `pb-live-scroll:${slug}`;

  // The mock runs sandboxed (no storage, no cookies), so the scroll state
  // rides in window.name, which survives a reload of the same tab.
  const PREFIX = `${KEY}=`;
  function stash(json) { window.name = PREFIX + json; }
  function unstash() {
    if (!String(window.name).startsWith(PREFIX)) return null;
    const v = JSON.parse(String(window.name).slice(PREFIX.length));
    window.name = "";
    return v;
  }

  // A short path to an element, stable across small edits elsewhere.
  function pathOf(el) {
    const parts = [];
    for (let n = el; n && n.nodeType === 1 && n !== document.documentElement; n = n.parentElement) {
      if (n.id) { parts.unshift(`#${CSS.escape(n.id)}`); break; }
      const i = n.parentElement ? [...n.parentElement.children].indexOf(n) + 1 : 1;
      parts.unshift(`${n.tagName.toLowerCase()}:nth-child(${i})`);
    }
    return parts.join(">");
  }

  function saveScroll() {
    const panels = [];
    for (const el of document.querySelectorAll("body *")) {
      if (el.scrollTop > 0 || el.scrollLeft > 0) panels.push([pathOf(el), el.scrollTop, el.scrollLeft]);
    }
    // Which added screen is showing (pb-screens.mjs): a reload would go back to the first.
    const shown = [...document.querySelectorAll("[data-pb-screen]")].find((el) => !el.hidden);
    stash(JSON.stringify({ x: scrollX, y: scrollY, panels, screen: shown ? shown.getAttribute("data-pb-screen") : null }));
  }

  function restoreScroll() {
    let s = null;
    try { s = unstash(); } catch {}
    if (!s) return;
    const screens = document.querySelectorAll("[data-pb-screen]");
    if (s.screen && [...screens].some((el) => el.getAttribute("data-pb-screen") === s.screen)) {
      screens.forEach((el) => { el.hidden = el.getAttribute("data-pb-screen") !== s.screen; });
    }
    scrollTo(s.x, s.y);
    for (const [p, top, left] of s.panels || []) {
      try {
        const el = document.querySelector(p);
        if (el) { el.scrollTop = top; el.scrollLeft = left; }
      } catch {}
    }
  }

  let version = window.__PM_VERSION;
  async function poll() {
    try {
      const r = await fetch(`/mock-version?slug=${encodeURIComponent(slug)}&k=${encodeURIComponent(window.__PM_VIEWKEY || "")}`, { cache: "no-store" });
      const d = await r.json();
      if (d.version && version && d.version !== version) {
        saveScroll();
        location.reload();
        return;
      }
      version = d.version || version;
    } catch {
      // server restarting: keep trying
    }
    setTimeout(poll, 1000);
  }

  // The capture keeps the product's real links. Following one would leave
  // the mock for the live product, so links stay put (a link's own click
  // handler, such as a screen switch, still runs).
  document.addEventListener("click", (e) => {
    const a = e.target.closest && e.target.closest("a[href]");
    if (!a) return;
    const href = a.getAttribute("href") || "";
    if (href.startsWith("#") && !href.startsWith("#/")) return; // in-page anchor
    e.preventDefault();
  }, true);

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", restoreScroll);
  else restoreScroll();
  setTimeout(poll, 1000);
})();
