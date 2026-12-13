(function () {
  if (window.__irisLoaded) return;
  window.__irisLoaded = true;

  const PAIR = /^\D{0,14}?(\d+)\s*(?:\/|of|out of)\s*(\d+)\D{0,14}$/i;
  const PCT = /(\d{1,3}(?:\.\d+)?)\s*%/;
  const TAGS = /^(core|elective|open|optional|theory|lab|practical|mandatory|compulsory|type|subject|subjects|attendance|classes|class)$/i;
  const NOISE = /showing|page|entries|results|subjects?$/i;

  let VER = "";
  try { VER = "v" + chrome.runtime.getManifest().version; } catch (e) {}
  let threshold = 75, timer = null, dismissed = false, net = [], failTimer = null, showFail = false;
  let netAw = { timetable: [], tasks: [], syllabus: [] }, lastPortalSig = "";
  const observer = new MutationObserver(schedule);

  try {
    chrome.storage.sync.get({ threshold: 75 }, (v) => { threshold = v.threshold; schedule(); });
    chrome.storage.onChanged.addListener((c) => { if (c.threshold) { threshold = c.threshold.newValue; schedule(); } });
  } catch (e) {}

  window.addEventListener("message", (e) => {
    if (e.source !== window || !e.data) return;
    if (e.data.__iris && Array.isArray(e.data.subjects)) {
      const map = new Map(net.map((s) => [s.name, s]));
      e.data.subjects.forEach((s) => map.set(s.name, s));
      net = [...map.values()];
      schedule();
    }
    if (e.data.__iris_aw) {
      if (Array.isArray(e.data.timetable)) netAw.timetable.push(...e.data.timetable);
      if (Array.isArray(e.data.tasks)) netAw.tasks.push(...e.data.tasks);
      if (Array.isArray(e.data.syllabus)) netAw.syllabus.push(...e.data.syllabus);
      schedule();
    }
  });

  function schedule() { clearTimeout(timer); timer = setTimeout(update, 400); }

  function shadowOf(el) {
    try {
      if (el.shadowRoot) return el.shadowRoot;
      if (chrome.dom && chrome.dom.openOrClosedShadowRoot) return chrome.dom.openOrClosedShadowRoot(el);
    } catch (e) {}
    return null;
  }

  // The whole page, plus every shadow root and same-site frame inside it.
  function roots() {
    const out = [document.documentElement], seen = new Set();
    const visit = (node) => {
      node.querySelectorAll("*").forEach((el) => {
        const sr = shadowOf(el);
        if (sr && !seen.has(sr)) { seen.add(sr); out.push(sr); visit(sr); }
        if (el.tagName === "IFRAME" || el.tagName === "FRAME") {
          try {
            const d = el.contentDocument;
            if (d && d.documentElement && !seen.has(d)) { seen.add(d); out.push(d.documentElement); visit(d); }
          } catch (e) {}
        }
      });
    };
    visit(document);
    return out;
  }

  function rootTokens(r) {
    const txt = r.nodeType === 1
      ? (r.innerText || "")
      : [...r.children].map((c) => c.innerText || "").join("\n");
    const tk = txt.split(/[\n\t]+/).map((s) => s.trim()).filter(Boolean);
    if (!tk.length) {
      const w = document.createTreeWalker(r, NodeFilter.SHOW_TEXT);
      let n;
      while ((n = w.nextNode())) {
        const p = n.parentElement;
        if (p && /^(SCRIPT|STYLE|NOSCRIPT)$/.test(p.tagName)) continue;
        const s = n.textContent.trim();
        if (s) tk.push(s);
      }
    }
    return tk;
  }

  function debugLines(rs) {
    const tag = (e) => e.tagName.toLowerCase() + (e.id ? "#" + e.id : "");
    const kids = (e) => [...e.children].slice(0, 6).map(tag).join(",") || "-";
    const hostOf = (u) => { try { return new URL(u || "about:blank", location.href).host || "inline"; } catch (e) { return "?"; } };
    const hosts = [], emb = [];
    rs.forEach((r) => {
      if (r.host) hosts.push(tag(r.host) + " > " + kids(r));
      if (r.querySelectorAll) r.querySelectorAll("iframe,frame,object,embed").forEach((f) => emb.push(f.tagName.toLowerCase() + ":" + hostOf(f.src || f.data)));
    });
    return [
      "body: " + (document.body ? kids(document.body) : "none") + " | html: " + kids(document.documentElement),
      "elements: " + document.querySelectorAll("*").length + " | frames: " + window.length + " | roots: " + rs.length,
      "shadow: " + (hosts.join(" ; ") || "none"),
      "embeds: " + (emb.join(", ") || "none"),
      "flutter: " + (isFlutter() ? "yes, semantics nodes: " + flutterNodes(rs).length : "no")
    ];
  }

  // Flutter web paints onto a canvas and only exposes text once its accessibility tree is switched on.
  let flutterTries = 0;
  function isFlutter() { return !!document.querySelector("flt-glass-pane, flt-semantics-placeholder, flt-scene-host"); }
  function enableFlutter() {
    const ph = document.querySelector("flt-semantics-placeholder");
    if (!ph || flutterTries >= 12) return;
    flutterTries++;
    try {
      const r = ph.getBoundingClientRect();
      ph.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));
    } catch (e) {}
    setTimeout(schedule, 1500);
  }
  function flutterNodes(rs) {
    const out = [];
    rs.forEach((r) => { if (r.querySelectorAll) r.querySelectorAll("flt-semantics").forEach((e) => out.push(e)); });
    return out;
  }
  function flutterTokens(rs) {
    const tk = [];
    flutterNodes(rs).forEach((el) => {
      let txt = el.getAttribute("aria-label") || "";
      if (!txt && !el.querySelector("flt-semantics")) txt = el.textContent || "";
      txt.split(/[\n\t]+|,\s+|(?<=%)\s+/).map((s) => s.trim()).filter(Boolean).forEach((s) => tk.push(s));
    });
    return tk;
  }

  // Only act on the attendance page: its address, a heading, or the table's own headings say attendance.
  function onAttendancePage(all) {
    if (/attend/i.test(location.href)) return true;
    if (all.some((s) => /^(subjects? )?attendance$/i.test(s))) return true;
    return [...document.querySelectorAll("h1,h2,h3,[role=heading]")].some((h) => /attendance/i.test(h.textContent));
  }

  function analyse(a, t) {
    const th = threshold / 100;
    const pct = t ? (a / t) * 100 : 100;
    if (t && pct < threshold) return { level: "bad", pct, need: Math.ceil((th * t - a) / (1 - th) - 1e-9) };
    const skip = Math.max(0, Math.floor(a / th - t + 1e-9));
    return { level: skip === 0 ? "warn" : "ok", pct, skip, after: (a / (t + 1)) * 100 };
  }

  // Reads the page's text in order. A subject is a "x/y" count that has a matching
  // percentage right next to it, plus the nearest name-like text before it.
  function parse(tk) {
    const pairIdx = [];
    tk.forEach((s, i) => { if (s.length <= 40 && PAIR.test(s) && !NOISE.test(s)) pairIdx.push(i); });
    const out = [];
    pairIdx.forEach((i, k) => {
      const m = tk[i].match(PAIR);
      const a = +m[1], t = +m[2];
      if (!t || a > t) return;
      const lo = k ? pairIdx[k - 1] : -1;
      const hi = k + 1 < pairIdx.length ? pairIdx[k + 1] : tk.length;
      let ok = false;
      [i - 1, i - 2, i - 3, i + 1, i + 2].forEach((j) => {
        if (ok || j <= lo || j >= hi) return;
        const pm = tk[j].match(PCT);
        if (pm && !PAIR.test(tk[j]) && Math.abs(parseFloat(pm[1]) - (a / t) * 100) <= 1.6) ok = true;
      });
      if (!ok) return;
      let name = null;
      for (let j = i - 1; j > lo && !name; j--) {
        const l = tk[j];
        if (/[A-Za-z]{3}/.test(l) && !TAGS.test(l) && !PCT.test(l) && !PAIR.test(l) && !/yet to start/i.test(l)) name = l;
      }
      if (name) out.push({ name, attended: a, total: t });
    });
    return out;
  }

  // Row-in-one-line reader: "Maths Sem 1 CORE 79% 19/24 classes 79%" (what Flutter exposes per row).
  function parseRows(tk) {
    const out = [];
    tk.forEach((s) => {
      if (s.length > 200 || NOISE.test(s)) return;
      const pm = s.match(/(\d+)\s*(?:\/|of)\s*(\d+)/i);
      if (!pm) return;
      const a = +pm[1], t = +pm[2];
      if (!t || a > t) return;
      const pcts = [...s.matchAll(/(\d{1,3}(?:\.\d+)?)\s*%/g)];
      if (!pcts.some((p) => Math.abs(parseFloat(p[1]) - (a / t) * 100) <= 1.6)) return;
      let end = pm.index;
      if (pcts.length && pcts[0].index < end) end = pcts[0].index;
      let name = s.slice(0, end).trim().replace(/\s+(core|elective|open|optional|mandatory|compulsory)\s*$/i, "").trim();
      if (!/[A-Za-z]{3}/.test(name) || TAGS.test(name) || PAIR.test(name)) return;
      out.push({ name, attended: a, total: t });
    });
    return out;
  }

  function findEl(a, t, used, root) {
    const re = new RegExp("^\\D{0,14}?" + a + "\\s*(?:\\/|of|out of)\\s*" + t + "\\D{0,14}$", "i");
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = w.nextNode())) {
      const el = n.parentElement;
      const s = n.textContent.trim();
      if (el && s.length <= 40 && re.test(s) && !used.has(el)) return el;
    }
    // text split across several elements: take the smallest element showing the whole count
    const all = root.querySelectorAll("*");
    for (let i = 0; i < all.length; i++) {
      const el = all[i];
      if (used.has(el) || el.childElementCount > 4 || el.childElementCount < 1) continue;
      const s = (el.textContent || "").trim();
      if (s.length <= 40 && re.test(s)) return el;
    }
    return null;
  }

  function badgeText(s) {
    const r = s.r;
    if (r.level === "bad") return "Below " + threshold + "%. Attend the next " + r.need + " class" + (r.need > 1 ? "es" : "") + " in a row to recover";
    if (r.level === "warn") return "Warning: missing the next class drops you to " + r.after.toFixed(1) + "%";
    return "Safe: you can miss " + r.skip + " more class" + (r.skip > 1 ? "es" : "");
  }

  function panel(headText, items) {
    const p = document.createElement("div");
    p.id = "iris-panel";
    const h = document.createElement("div");
    h.className = "iris-head";
    h.textContent = headText;
    const x = document.createElement("button");
    x.textContent = "×"; x.title = "Dismiss";
    x.onclick = () => { dismissed = true; p.remove(); };
    h.appendChild(x);
    p.appendChild(h);
    items.forEach((it) => {
      const d = document.createElement("div");
      d.className = "iris-item " + (it.cls || "");
      d.textContent = it.text;
      p.appendChild(d);
    });
    document.body.appendChild(p);
  }

  let collapsed = false;
  function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }

  function summaryPanel(data, risky) {
    const p = el("div"); p.id = "iris-panel"; if (collapsed) p.className = "iris-collapsed";
    const head = el("div", "iris-head");
    const left = el("div", "iris-title");
    left.appendChild(el("span", "iris-dot"));
    const tx = el("div");
    tx.appendChild(el("div", "iris-h1", "Iris"));
    tx.appendChild(el("div", "iris-h2", risky.length
      ? risky.length + (risky.length > 1 ? " subjects need" : " subject needs") + " attention · " + (data.length - risky.length) + " on track"
      : "All " + data.length + " subjects on track"));
    left.appendChild(tx);
    const btns = el("div", "iris-btns");
    const min = el("button", "", collapsed ? "+" : "–"); min.title = collapsed ? "Expand" : "Collapse";
    min.onclick = () => { collapsed = !collapsed; schedule(); };
    const x = el("button", "", "×"); x.title = "Dismiss";
    x.onclick = () => { dismissed = true; p.remove(); };
    btns.append(min, x);
    head.append(left, btns);
    p.appendChild(head);

    if (!collapsed) {
      const list = el("div", "iris-list");
      const order = { bad: 0, warn: 1, ok: 2 };
      data.slice().sort((a, b) => order[a.r.level] - order[b.r.level]).forEach((s) => {
        const row = el("div", "iris-row iris-" + s.r.level);
        const top = el("div", "iris-top");
        top.append(el("span", "iris-name", s.name), el("span", "iris-pct", Math.floor(s.r.pct + 1e-9) + "%"));
        const bar = el("div", "iris-bar"); const fill = el("i"); fill.style.width = Math.min(100, s.r.pct) + "%";
        const mark = el("b"); mark.style.left = threshold + "%"; bar.append(fill, mark);
        const note = s.r.level === "bad"
          ? "Below " + threshold + "%. Attend the next " + s.r.need + " class" + (s.r.need > 1 ? "es" : "")
          : s.r.level === "warn"
            ? "Don’t miss the next class (it would drop you to " + s.r.after.toFixed(1) + "%)"
            : "Can miss " + s.r.skip + " more class" + (s.r.skip > 1 ? "es" : "");
        row.append(top, bar, el("div", "iris-note", note));
        list.appendChild(row);
      });
      p.appendChild(list);
      p.appendChild(el("div", "iris-foot", "Iris " + VER + " · minimum " + threshold + "%"));
    }
    document.body.appendChild(p);
  }

  // Extract timetable slots, assignments/exams, and syllabus units from portal DOM & network data.
  function syncPortalExtras(rs, tk) {
    const DAY_MAP = { sun: 0, sunday: 0, mon: 1, monday: 1, tue: 2, tues: 2, tuesday: 2, wed: 3, wednesday: 3, thu: 4, thur: 4, thurs: 4, thursday: 4, fri: 5, friday: 5, sat: 6, saturday: 6 };
    const TIME_RE = /(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)\s*(?:-|to|–)\s*(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)/i;
    const DAY_RE = /\b(sun(?:day)?|mon(?:day)?|tue(?:s|sday)?|wed(?:nesday)?|thu(?:r|rs|rsday)?|fri(?:day)?|sat(?:urday)?)\b/i;

    function normT(s) {
      const m12 = s.trim().match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/i);
      if (m12) {
        let h = +m12[1];
        const m = +(m12[2] || 0);
        if (m12[3].toLowerCase() === "pm" && h < 12) h += 12;
        if (m12[3].toLowerCase() === "am" && h === 12) h = 0;
        return String(h).padStart(2, "0") + ":" + String(m).padStart(2, "0");
      }
      const m24 = s.trim().match(/^(\d{1,2}):(\d{2})$/);
      return m24 ? String(+m24[1]).padStart(2, "0") + ":" + m24[2] : null;
    }

    function parseDt(s) {
      const iso = s.match(/\b(20\d{2})-(\d{1,2})-(\d{1,2})\b/);
      if (iso) return iso[1] + "-" + iso[2].padStart(2, "0") + "-" + iso[3].padStart(2, "0");
      const dmy = s.match(/\b(\d{1,2})[\/\-](\d{1,2})[\/\-](20\d{2})\b/);
      if (dmy) return dmy[3] + "-" + dmy[2].padStart(2, "0") + "-" + dmy[1].padStart(2, "0");
      return null;
    }

    const rowLines = [];
    rs.forEach((r) => {
      if (!r.querySelectorAll) return;
      r.querySelectorAll("tr").forEach((tr) => {
        const cells = [...tr.children].map((c) => (c.innerText || c.textContent || "").trim()).filter(Boolean);
        if (cells.length >= 2) rowLines.push(cells.join(" | "));
      });
    });

    const lines = [...new Set([...rowLines, ...tk])].filter((s) => s && s.length < 220);
    const pageHint = (location.href + " " + lines.slice(0, 20).join(" ")).toLowerCase();

    const domTimetable = [];
    if (/timetable|time.?table|schedule|routine|classes/i.test(pageHint)) {
      let activeDay = null;
      lines.forEach((line) => {
        const dm = line.match(DAY_RE);
        if (dm && line.length < 20 && !TIME_RE.test(line)) { activeDay = DAY_MAP[dm[1].toLowerCase()]; return; }
        const tm = line.match(TIME_RE);
        const dow = dm ? DAY_MAP[dm[1].toLowerCase()] : activeDay;
        if (dow === null || dow === undefined || !tm) return;
        const start = normT(tm[1]), end = normT(tm[2]);
        if (!start || !end) return;
        let subj = line.replace(tm[0], " ").replace(DAY_RE, " ").replace(/[|,]+/g, " ").replace(/\s+/g, " ").trim();
        let room = "";
        const rm = subj.match(/\b((?:room|rm|lh|hall|block|lab)\s*[A-Z0-9-]+)\b/i);
        if (rm) { room = rm[1]; subj = subj.replace(rm[0], "").trim(); }
        if (/[A-Za-z]{3}/.test(subj)) {
          domTimetable.push({ subjectName: subj, dayOfWeek: dow, startTime: start, endTime: end, room: room, kind: /\blab\b/i.test(subj) ? "Lab" : "Lecture" });
        }
      });
    }

    const domTasks = [];
    if (/assign|homework|submi|exam|date.?sheet|quiz|deadline|assessment/i.test(pageHint)) {
      lines.forEach((line) => {
        const due = parseDt(line);
        if (!due || !/assign|homework|submi|exam|mid|final|quiz|test|lab|viva|due/i.test(line)) return;
        const type = /final|end.?sem/i.test(line) ? "final" : /mid/i.test(line) ? "midterm" : /quiz|test/i.test(line) ? "quiz" : /lab|viva/i.test(line) ? "lab" : "assignment";
        const seg = line.split("|")[0].trim();
        domTasks.push({ subjectName: seg.length >= 3 && seg.length <= 45 ? seg : "General", title: line.slice(0, 100), type: type, dueDate: due, priority: (type === "final" || type === "midterm") ? "high" : "medium" });
      });
    }

    const allTimetable = [...netAw.timetable, ...domTimetable];
    const allTasks = [...netAw.tasks, ...domTasks];
    const allSyllabus = [...netAw.syllabus];
    if (!allTimetable.length && !allTasks.length && !allSyllabus.length) return;

    const sig = JSON.stringify({ t: allTimetable.length, k: allTasks.length, s: allSyllabus.length, u: location.href });
    if (sig === lastPortalSig) return;
    lastPortalSig = sig;
    try {
      chrome.runtime.sendMessage({ type: "portal_extract", url: location.href, timetable: allTimetable, tasks: allTasks, syllabus: allSyllabus });
    } catch (e) {}
  }

  function update() {
    observer.disconnect();
    try {
      document.querySelectorAll(".iris-badge,#iris-panel").forEach((n) => n.remove());
      const rs = roots();
      const per = rs.map((r) => ({ r, tk: rootTokens(r) }));
      const flutter = isFlutter();
      if (flutter && document.querySelector("flt-semantics-placeholder")) enableFlutter();
      const ftk = flutter ? flutterTokens(rs) : [];
      const tk = [].concat(...per.map((x) => x.tk), ftk);
      syncPortalExtras(rs, tk);
      if (!onAttendancePage(tk)) { clearTimeout(failTimer); failTimer = null; showFail = false; return; }

      let list = [];
      per.forEach((x) => parse(x.tk).forEach((s) => list.push(Object.assign(s, { root: x.r }))));
      parse(ftk).forEach((s) => list.push(s));
      parseRows(tk).forEach((s) => list.push(s));
      const seenKey = new Set();
      list = list.filter((s) => { const k = s.name + "|" + s.attended + "|" + s.total; if (seenKey.has(k)) return false; seenKey.add(k); return true; });
      try { chrome.storage.local.set({ irisStatus: { ts: Date.now(), url: location.href, found: list.length, items: tk.length } }); } catch (e) {}
      const fromPage = list.length > 0;
      if (net.length > list.length) list = net;
      const data = list.map((s) => ({ name: s.name, root: s.root, attended: s.attended, total: s.total, r: analyse(s.attended, s.total) }));

      if (!data.length) {
        if (!failTimer && !showFail) failTimer = setTimeout(() => { failTimer = null; showFail = true; schedule(); }, 4000);
        if (showFail && !dismissed) {
          const seen = tk.filter((s) => /\d\s*(\/|of)\s*\d/i.test(s)).slice(0, 4).join(" ; ") || "none";
          panel("Iris " + VER, [
            { text: "Couldn’t read attendance numbers on this page." },
            { text: "Counts seen: " + seen + " | text items: " + tk.length },
            ...debugLines(rs).map((t) => ({ text: t }))
          ]);
        }
        return;
      }
      showFail = false; clearTimeout(failTimer); failTimer = null;

      if (fromPage && !flutter) {
        const used = new Set();
        data.forEach((s) => {
          const src = list.find((x) => x.name === s.name && x.attended === s.attended && x.total === s.total);
          const el = findEl(s.attended, s.total, used, (src && src.root) || document.body);
          if (!el) return;
          used.add(el);
          const b = document.createElement("span");
          b.className = "iris-badge iris-" + s.r.level;
          const col = { ok: ["#e6f4ec", "#1a7f4b"], warn: ["#fef3c7", "#92400e"], bad: ["#fde8e6", "#b42318"] }[s.r.level];
          b.style.cssText = "display:block;margin-top:4px;font:600 12px system-ui,sans-serif;padding:3px 8px;border-radius:6px;width:fit-content;max-width:100%;background:" + col[0] + ";color:" + col[1];
          b.textContent = badgeText(s);
          el.insertAdjacentElement("afterend", b);
        });
      }

      const risky = data.filter((s) => s.r.level !== "ok");
      if (!dismissed && (risky.length || flutter)) {
        if (flutter) summaryPanel(data, risky);
        else panel("Iris: attendance alert", risky.map((s) => ({
          cls: "iris-" + s.r.level,
          text: s.name + ": " + (s.r.level === "bad" ? "already at " + s.r.pct.toFixed(1) + "%" : "one absence takes you below " + threshold + "%")
        })));
      }

      try {
        chrome.storage.local.set({
          iris: { ts: Date.now(), threshold, subjects: data.map((s) => ({ name: s.name, attended: s.attended, total: s.total, pct: s.r.pct, level: s.r.level })) }
        });
        chrome.runtime.sendMessage({
          type: "risk",
          anyBad: risky.some((s) => s.r.level === "bad"),
          risky: risky.map((s) => ({
            name: s.name, level: s.r.level, total: s.total,
            text: s.r.level === "bad"
              ? "At " + s.r.pct.toFixed(1) + "%. Attend the next " + s.r.need + " class(es) to recover."
              : "Miss the next class and you drop below " + threshold + "%."
          }))
        });
      } catch (e) {}
    } finally {
      observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    }
  }

  window.addEventListener("hashchange", schedule);
  schedule();
})();
