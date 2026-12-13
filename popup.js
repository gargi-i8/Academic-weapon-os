import { analyseAttendance } from "./lib/attendance.js";
import { STORAGE_KEYS, getLocal, getSync, onStorageChanged, setSync } from "./lib/storage.js";

const listEl = document.getElementById("l");
const thresholdInput = document.getElementById("t");
const statusEl = document.getElementById("status");
const titleEl = document.getElementById("title");
const osPillEl = document.getElementById("os-pill");
const openOsBtn = document.getElementById("open-os");
const siteRow = document.getElementById("site-row");
const siteBtn = document.getElementById("site");

try {
  titleEl.textContent = "Iris v" + chrome.runtime.getManifest().version;
} catch (e) {}

async function openDashboard() {
  const url = typeof chrome !== "undefined" && chrome.runtime?.getURL
    ? chrome.runtime.getURL("dashboard.html")
    : "dashboard.html";

  if (typeof chrome !== "undefined" && chrome.tabs) {
    try {
      const existing = await chrome.tabs.query({ url });
      if (existing && existing.length > 0) {
        await chrome.tabs.update(existing[0].id, { active: true });
        if (existing[0].windowId) {
          await chrome.windows.update(existing[0].windowId, { focused: true });
        }
        window.close();
        return;
      }
      await chrome.tabs.create({ url });
      window.close();
      return;
    } catch (e) {}
  }
  window.open(url, "_blank");
}

openOsBtn.addEventListener("click", openDashboard);

async function renderPopup() {
  const [syncData, localData] = await Promise.all([
    getSync({ threshold: 75 }),
    getLocal({
      [STORAGE_KEYS.IRIS_STATUS]: null,
      [STORAGE_KEYS.IRIS]: null,
      [STORAGE_KEYS.CATCHUP_QUEUE]: [],
      [STORAGE_KEYS.TASKS]: []
    })
  ]);

  const threshold = Number(syncData.threshold) || 75;
  thresholdInput.value = threshold;

  const irisStatus = localData[STORAGE_KEYS.IRIS_STATUS];
  const iris = localData[STORAGE_KEYS.IRIS];
  const catchUps = (localData[STORAGE_KEYS.CATCHUP_QUEUE] || []).filter((q) => !q.resolved);
  const pendingTasks = (localData[STORAGE_KEYS.TASKS] || []).filter((t) => t.status !== "completed");

  const badges = [];
  if (catchUps.length) badges.push(`${catchUps.length} catch-up`);
  if (pendingTasks.length) badges.push(`${pendingTasks.length} due`);
  if (badges.length) {
    osPillEl.hidden = false;
    osPillEl.textContent = badges.join(" · ");
  } else {
    osPillEl.hidden = true;
  }

  statusEl.textContent = irisStatus
    ? `Last attendance check: ${new Date(irisStatus.ts).toLocaleTimeString()}, found ${irisStatus.found} subjects`
    : "Iris hasn’t synced from an attendance page yet.";

  listEl.innerHTML = "";
  if (!iris || !Array.isArray(iris.subjects) || !iris.subjects.length) {
    const empty = document.createElement("div");
    empty.className = "m";
    empty.textContent = "Open hub.msot.org -> My Attendance, or open Academic Weapon OS to add subjects manually.";
    listEl.appendChild(empty);
    return;
  }

  iris.subjects.forEach((s) => {
    const calc = analyseAttendance(s.attended, s.total, threshold);
    const row = document.createElement("div");
    row.className = "s";

    const nameSpan = document.createElement("span");
    nameSpan.className = "s-name";
    nameSpan.textContent = s.name;
    nameSpan.title = `${s.name} (${s.attended}/${s.total})`;

    const metaSpan = document.createElement("span");
    metaSpan.className = "s-meta " + calc.level;
    const detail = calc.level === "bad"
      ? `(attend ${calc.need === Infinity ? "all" : calc.need})`
      : calc.level === "warn"
        ? "(1 from limit)"
        : `(skip ${calc.skip})`;
    metaSpan.textContent = `${calc.pct.toFixed(0)}% ${detail}`;

    row.append(nameSpan, metaSpan);
    listEl.appendChild(row);
  });
}

thresholdInput.addEventListener("change", () => {
  const v = parseInt(thresholdInput.value, 10);
  if (v >= 1 && v <= 100) {
    setSync({ threshold: v });
  }
});

onStorageChanged(() => {
  renderPopup();
});

renderPopup();

// Lets Iris work on a different address if the site ever moves.
if (typeof chrome !== "undefined" && chrome.tabs) {
  chrome.tabs.query({ active: true, currentWindow: true }, ([tab]) => {
    if (!tab || !/^https?:/.test(tab.url || "")) return;
    const u = new URL(tab.url);
    if (/\.msot\.org$/.test(u.hostname)) return;
    siteRow.hidden = false;
    siteBtn.textContent = "Use Iris on " + u.host;
    siteBtn.addEventListener("click", () => {
      chrome.permissions.request({ origins: [u.origin + "/*"] }, (ok) => {
        if (!ok) return;
        chrome.runtime.sendMessage({ type: "register", origin: u.origin, tabId: tab.id }, () => {
          siteBtn.textContent = "Enabled on " + u.host;
        });
      });
    });
  });
}
