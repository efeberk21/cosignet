// Demo layer for the static showcase. The console talks to a signer on the owner's machine; here it reads a snapshot of a
// real signer's /status instead, and every owner action answers "read-only". Nothing here can move money.
(() => {
  const real = window.fetch.bind(window);
  const MSG = "Demo mode: this is a read-only showcase of a real Cosignet signer on Concordium testnet. Run it locally to use owner actions.";
  const json = (o, s = 200) => Promise.resolve(new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json" } }));
  window.fetch = (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url, path = new URL(url, location.href).pathname, m = (init.method || "GET").toUpperCase();
    if (m === "GET" && path === "/status") return real("/demo/status.json");
    if (path === "/owner/local") return json({ token: "demo", expiresAt: new Date(Date.now() + 12 * 3600e3).toISOString() });
    if (path === "/owner/check") return json({ ok: true });
    if (m === "POST") return json({ error: MSG }, 403);
    return real(input, init);
  };
  const entry = /\/(mainpage|index\.html)?$/.test(location.pathname) && !/console/.test(location.pathname);
  const css = document.createElement("style");
  css.textContent = ".demo-bar{position:fixed;left:16px;bottom:14px;z-index:99990;display:flex;gap:6px;align-items:center;padding:6px 8px 6px 14px;border-radius:999px;background:rgba(15,15,17,.92);border:1px solid rgba(255,255,255,.16);color:#d8d8dc;font:13px/1 system-ui,sans-serif;backdrop-filter:blur(8px)}.demo-bar.mid{left:50%;transform:translateX(-50%)}.demo-bar b{color:#FFB048;font-weight:600;margin-right:4px}.demo-bar a{color:#fff;text-decoration:none;padding:7px 12px;border-radius:999px;background:rgba(255,255,255,.08)}.demo-bar a:hover{background:rgba(255,255,255,.16)}@media(max-width:640px){.demo-bar,.demo-bar.mid{flex-wrap:wrap;justify-content:center;bottom:8px;left:8px;width:calc(100% - 16px);transform:none;border-radius:16px}}";
  document.head.appendChild(css);
  const bar = document.createElement("div"); bar.className = "demo-bar" + (entry ? " mid" : "");
  bar.innerHTML = (entry ? "<b>Cosignet</b>" : "<b>Read-only demo</b>") + '<a href="https://youtu.be/1Adxaa4grB8" target="_blank" rel="noopener">Watch the demo</a><a href="https://github.com/efeberk21/cosignet" target="_blank" rel="noopener">GitHub</a>' + (entry ? "" : '<a href="/mainpage">Home</a>');
  window.addEventListener("DOMContentLoaded", () => document.body.appendChild(bar));
  document.addEventListener("click", (e) => { // the audit exports read the snapshot files
    const a = e.target.closest && e.target.closest('a[href*="/audit"]'); if (!a) return;
    e.preventDefault(); const fmt = /csv/.test(a.href) ? "csv" : "json", l = document.createElement("a"); l.href = "/demo/audit." + fmt; l.download = "cosignet-audit." + fmt; l.click();
  }, true);
  const fix = () => { // the page says "on this computer"; here it is a snapshot, so say so
    const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT); let n;
    while ((n = w.nextNode())) if (/Signer online on this computer/.test(n.nodeValue)) n.nodeValue = n.nodeValue.replace("Signer online on this computer", "Snapshot of a live testnet signer");
  };
  window.addEventListener("DOMContentLoaded", () => { fix(); new MutationObserver(fix).observe(document.body, { childList: true, subtree: true, characterData: true }); });
  if (entry) { // the front door: "Open console" goes to the dashboard page
    document.addEventListener("click", (e) => { if (e.target.closest && e.target.closest("#gOpen")) { e.stopImmediatePropagation(); e.preventDefault(); location.href = "/console"; } }, true);
  } else { // the dashboard page: skip the welcome screen once it has drawn
    window.addEventListener("load", () => setTimeout(() => document.getElementById("gOpen")?.click(), 900));
  }
})();
