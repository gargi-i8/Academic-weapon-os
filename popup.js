const l = document.getElementById("l"), t = document.getElementById("t");
chrome.storage.sync.get({ threshold: 75 }, (v) => (t.value = v.threshold));
t.addEventListener("change", () => {
  const v = parseInt(t.value, 10);
  if (v >= 1 && v <= 100) chrome.storage.sync.set({ threshold: v });
});
chrome.storage.local.get("irisStatus", ({ irisStatus }) => {
  const h = document.querySelector("header");
  try { h.textContent = "Iris v" + chrome.runtime.getManifest().version; } catch (e) {}
  const n = document.createElement("div");
  n.className = "m";
  n.textContent = irisStatus
    ? "Last attendance page check: " + new Date(irisStatus.ts).toLocaleTimeString() + ", found " + irisStatus.found + " subjects"
    : "Iris hasn’t run on an attendance page yet.";
  document.body.insertBefore(n, document.getElementById("l"));
});
chrome.storage.local.get("iris", ({ iris }) => {
  if (!iris) { l.innerHTML = '<div class="m">Open hub.msot.org and go to My Attendance, then Subjects Attendance. Iris will read it from there.</div>'; return; }
  iris.subjects.forEach((s) => {
    const d = document.createElement("div");
    d.className = "s";
    const a = document.createElement("span");
    a.textContent = s.name;
    const b = document.createElement("span");
    b.className = s.level;
    b.textContent = s.pct.toFixed(0) + "% " + (s.level === "bad" ? "(low)" : s.level === "warn" ? "(1 from limit)" : "");
    d.append(a, b);
    l.appendChild(d);
  });
});

// Lets Iris work on a different address if the site ever moves.
chrome.tabs.query({ active: true, currentWindow: true }, ([tab]) => {
  const site = document.getElementById("site");
  if (!tab || !/^https?:/.test(tab.url || "")) return;
  const u = new URL(tab.url);
  if (/\.msot\.org$/.test(u.hostname)) return;
  site.style.display = "";
  site.textContent = "Use Iris on " + u.host;
  site.onclick = () => chrome.permissions.request({ origins: [u.origin + "/*"] }, (ok) => {
    if (!ok) return;
    chrome.runtime.sendMessage({ type: "register", origin: u.origin, tabId: tab.id }, () => { site.textContent = "Enabled on " + u.host; });
  });
});
