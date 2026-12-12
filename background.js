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

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return;
  if (msg.type === "register") {
    register(msg.origin, msg.tabId).then(() => sendResponse({ ok: true }));
    return true;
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
chrome.runtime.onInstalled.addListener(registerSniffer);
chrome.runtime.onStartup.addListener(registerSniffer);
