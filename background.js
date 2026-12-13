import {
  buildBaselineMap,
  detectMissedAgainstBaseline,
  recalculateIrisSubjects
} from "./lib/attendance.js";
import {
  STORAGE_KEYS,
  buildCatchUpUpdates,
  clearAllDemoData,
  mergePortalExtractedData,
  syncSubjectsMeta
} from "./lib/storage.js";

async function register(origin, tabId) {
  const id = origin.replace(/[^a-z0-9]/gi, "-");
  const matches = [origin + "/*"];
  try {
    await chrome.scripting.registerContentScripts([
      { id: "iris-s-" + id, js: ["sniffer.js"], matches, runAt: "document_start", world: "MAIN", persistAcrossSessions: true },
      { id: "iris-c-" + id, js: ["content.js"], css: ["iris.css"], matches, runAt: "document_idle", persistAcrossSessions: true }
    ]);
  } catch (e) {}
  try {
    if (tabId) {
      await chrome.scripting.executeScript({ target: { tabId }, files: ["sniffer.js"], world: "MAIN" });
      await chrome.scripting.insertCSS({ target: { tabId }, files: ["iris.css"] });
      await chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] });
    }
  } catch (e) {}
}

function updateActionBadge(subjects = []) {
  const risky = subjects.filter((s) => s.level === "bad" || s.level === "warn");
  const anyBad = risky.some((s) => s.level === "bad");
  chrome.action.setBadgeText({ text: risky.length ? String(risky.length) : "" });
  chrome.action.setBadgeBackgroundColor({ color: anyBad ? "#b42318" : "#d97706" });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return;
  if (msg.type === "register") {
    register(msg.origin, msg.tabId).then(() => sendResponse({ ok: true }));
    return true;
  }
  if (msg.type === "portal_extract") {
    enqueueStorageTask(async () => {
      await mergePortalExtractedData({
        timetable: msg.timetable || [],
        tasks: msg.tasks || [],
        syllabus: msg.syllabus || [],
        url: msg.url || ""
      });
    });
    return;
  }
  if (msg.type !== "risk") return;
  const n = msg.risky.length;
  chrome.action.setBadgeText({ text: n ? String(n) : "" });
  chrome.action.setBadgeBackgroundColor({ color: msg.anyBad ? "#b42318" : "#d97706" });
  chrome.storage.local.get({ notified: {} }, ({ notified }) => {
    const next = {};
    msg.risky.forEach((s) => {
      const sig = s.level + ":" + s.total;
      next[s.name] = sig;
      if (notified[s.name] !== sig) {
        chrome.notifications.create("", { type: "basic", iconUrl: "icon128.png", title: "Iris: " + s.name, message: s.text });
      }
    });
    chrome.storage.local.set({ notified: next });
  });
});

// Serialize storage change processing so rapid portal MutationObserver writes never race.
let storageQueue = Promise.resolve();

function enqueueStorageTask(fn) {
  storageQueue = storageQueue.then(fn).catch(() => {});
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes[STORAGE_KEYS.IRIS]) {
    const change = changes[STORAGE_KEYS.IRIS];
    enqueueStorageTask(async () => {
      const nextIris = change.newValue;
      if (!nextIris || !Array.isArray(nextIris.subjects)) return;

      updateActionBadge(nextIris.subjects);

      const stored = await chrome.storage.local.get({
        [STORAGE_KEYS.BASELINE]: null,
        [STORAGE_KEYS.SUBJECTS_META]: [],
        [STORAGE_KEYS.SYLLABUS]: [],
        [STORAGE_KEYS.CATCHUP_QUEUE]: []
      });

      const baseline = stored[STORAGE_KEYS.BASELINE]
        || (change.oldValue?.subjects ? buildBaselineMap(change.oldValue.subjects) : null);

      const { meta, changed: metaChanged } = syncSubjectsMeta(
        nextIris.subjects,
        stored[STORAGE_KEYS.SUBJECTS_META] || []
      );

      if (!baseline) {
        const initPatch = { [STORAGE_KEYS.BASELINE]: buildBaselineMap(nextIris.subjects) };
        if (metaChanged) initPatch[STORAGE_KEYS.SUBJECTS_META] = meta;
        await chrome.storage.local.set(initPatch);
        return;
      }

      const deltas = detectMissedAgainstBaseline(baseline, nextIris.subjects);
      const nextBaseline = buildBaselineMap(nextIris.subjects);

      if (deltas.length) {
        const { syllabus, catchUpQueue, addedCount } = buildCatchUpUpdates({
          deltas,
          syllabus: stored[STORAGE_KEYS.SYLLABUS] || [],
          catchUpQueue: stored[STORAGE_KEYS.CATCHUP_QUEUE] || [],
          subjectsMeta: meta,
          source: "portal_sync"
        });
        const patch = {
          [STORAGE_KEYS.BASELINE]: nextBaseline,
          [STORAGE_KEYS.SUBJECTS_META]: meta
        };
        if (addedCount > 0) {
          patch[STORAGE_KEYS.SYLLABUS] = syllabus;
          patch[STORAGE_KEYS.CATCHUP_QUEUE] = catchUpQueue;
        }
        await chrome.storage.local.set(patch);
      } else {
        const baselineChanged = JSON.stringify(baseline) !== JSON.stringify(nextBaseline);
        if (baselineChanged || metaChanged) {
          const patch = { [STORAGE_KEYS.BASELINE]: nextBaseline };
          if (metaChanged) patch[STORAGE_KEYS.SUBJECTS_META] = meta;
          await chrome.storage.local.set(patch);
        }
      }
    });
  }

  if (area === "sync" && changes.threshold) {
    const newThreshold = Number(changes.threshold.newValue) || 75;
    enqueueStorageTask(async () => {
      const { iris } = await chrome.storage.local.get({ [STORAGE_KEYS.IRIS]: null });
      if (!iris || !Array.isArray(iris.subjects)) return;
      const updatedSubjects = recalculateIrisSubjects(iris.subjects, newThreshold);
      updateActionBadge(updatedSubjects);
      await chrome.storage.local.set({
        [STORAGE_KEYS.IRIS]: {
          ...iris,
          threshold: newThreshold,
          subjects: updatedSubjects
        }
      });
    });
  }
});

async function registerSniffer() {
  try {
    const have = await chrome.scripting.getRegisteredContentScripts({ ids: ["iris-sniffer"] });
    if (have.length) return;
    await chrome.scripting.registerContentScripts([{
      id: "iris-sniffer", js: ["sniffer.js"], matches: ["https://*.msot.org/*"],
      runAt: "document_start", world: "MAIN", persistAcrossSessions: true
    }]);
  } catch (e) {}
}

chrome.runtime.onInstalled.addListener(() => {
  registerSniffer();
  enqueueStorageTask(() => clearAllDemoData());
});
chrome.runtime.onStartup.addListener(registerSniffer);
