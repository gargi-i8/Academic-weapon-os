// Runs inside the page. Listens to the site's own data requests and picks out
// attendance ("subject + attended + total") plus portal timetable, assignments, exams, and syllabus.
(function () {
  if (window.__irisSniff) return;
  window.__irisSniff = true;

  function num(v) {
    if (typeof v === "number" && isFinite(v)) return v;
    if (typeof v === "string" && /^\d+$/.test(v.trim())) return +v;
    return null;
  }

  function asSubject(o) {
    let name = null, att = null, tot = null, abs = null, pres = null;
    for (const k in o) {
      const v = o[k];
      if (typeof v === "string" && /name|subject|title|course/i.test(k) && !/code|id$/i.test(k)) {
        if (!name && /[A-Za-z]{3}/.test(v)) name = v;
      } else if (v && typeof v === "object" && !Array.isArray(v) && /subject|course/i.test(k)) {
        if (!name && typeof v.name === "string") name = v.name;
        else if (!name && typeof v.title === "string") name = v.title;
      }
      const n = num(v);
      if (n === null) continue;
      if (/percent|pct|%|ratio|rate/i.test(k)) continue;
      if (/absent/i.test(k)) abs = n;
      else if (/attend/i.test(k) && !/attempt/i.test(k)) att = n;
      else if (/^present|present$|presentCount/i.test(k)) pres = n;
      else if (/total|held|conduct|schedul|classes|lectures|sessions/i.test(k)) tot = n;
    }
    if (att === null && pres !== null && abs !== null) att = pres;
    if (att === null && abs !== null && tot !== null) att = tot - abs;
    if (tot === null && abs !== null && att !== null) tot = att + abs;
    if (name && att !== null && tot !== null && tot > 0 && att >= 0 && att <= tot) {
      return { name: name, attended: att, total: tot };
    }
    return null;
  }

  function walk(o, out, depth, budget) {
    if (!o || typeof o !== "object" || depth > 7 || budget.n-- <= 0) return;
    if (Array.isArray(o)) { for (let i = 0; i < o.length; i++) walk(o[i], out, depth + 1, budget); return; }
    const s = asSubject(o);
    if (s) out.push(s);
    for (const k in o) walk(o[k], out, depth + 1, budget);
  }

  // --- Portal Academic Extractor (Timetable, Assignments/Exams, Syllabus) ---
  const DAY_MAP = { sun: 0, sunday: 0, mon: 1, monday: 1, tue: 2, tues: 2, tuesday: 2, wed: 3, wednesday: 3, thu: 4, thur: 4, thurs: 4, thursday: 4, fri: 5, friday: 5, sat: 6, saturday: 6 };

  function parseDay(v) {
    if (typeof v === "number" && v >= 0 && v <= 6) return v;
    if (typeof v === "string") {
      const low = v.trim().toLowerCase();
      if (DAY_MAP[low] !== undefined) return DAY_MAP[low];
      if (/^[0-6]$/.test(low)) return +low;
    }
    return null;
  }

  function normTime(v) {
    if (typeof v !== "string") return null;
    const m12 = v.trim().match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/i);
    if (m12) {
      let h = +m12[1];
      const m = +(m12[2] || 0);
      const ap = m12[3].toLowerCase();
      if (ap === "pm" && h < 12) h += 12;
      if (ap === "am" && h === 12) h = 0;
      return String(h).padStart(2, "0") + ":" + String(m).padStart(2, "0");
    }
    const m24 = v.trim().match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/);
    if (m24) return String(+m24[1]).padStart(2, "0") + ":" + m24[2];
    return null;
  }

  function parseIsoDate(v) {
    if (typeof v !== "string") return null;
    const iso = v.match(/^(20\d{2})-(\d{2})-(\d{2})/);
    if (iso) return iso[1] + "-" + iso[2] + "-" + iso[3];
    const dmy = v.match(/^(\d{1,2})\/(\d{1,2})\/(20\d{2})$/);
    if (dmy) return dmy[3] + "-" + dmy[2].padStart(2, "0") + "-" + dmy[1].padStart(2, "0");
    return null;
  }

  function pickSubjectName(o) {
    for (const k in o) {
      const v = o[k];
      if (typeof v === "string" && /subject|course/i.test(k) && !/id$|code$/i.test(k) && /[A-Za-z]{3}/.test(v)) return v.trim();
      if (v && typeof v === "object" && !Array.isArray(v) && /subject|course/i.test(k)) {
        if (typeof v.name === "string" && /[A-Za-z]{3}/.test(v.name)) return v.name.trim();
        if (typeof v.title === "string" && /[A-Za-z]{3}/.test(v.title)) return v.title.trim();
      }
    }
    return null;
  }

  function asTimetableSlot(o) {
    let day = null, start = null, end = null, room = "", kind = "Lecture", subj = pickSubjectName(o);
    for (const k in o) {
      const v = o[k];
      if (day === null && /day|weekday/i.test(k)) day = parseDay(v);
      else if (start === null && /start|fromTime|begin/i.test(k) && !/date/i.test(k)) start = normTime(v);
      else if (end === null && /end|toTime|finish/i.test(k) && !/date/i.test(k)) end = normTime(v);
      else if (!room && /room|hall|venue|location/i.test(k) && typeof v === "string") room = v.trim();
      else if (/type|kind|session/i.test(k) && typeof v === "string") {
        if (/lab/i.test(v)) kind = "Lab";
        else if (/tut/i.test(v)) kind = "Tutorial";
      }
      if (!subj && typeof v === "string" && /^(?:title|name)$/i.test(k) && /[A-Za-z]{3}/.test(v)) subj = v.trim();
    }
    if (day !== null && start && end && subj) {
      return { subjectName: subj, dayOfWeek: day, startTime: start, endTime: end, room: room, kind: kind };
    }
    return null;
  }

  function asPortalTask(o) {
    let title = null, due = null, subj = pickSubjectName(o), typeHint = "";
    for (const k in o) {
      const v = o[k];
      if (!title && typeof v === "string" && /title|assignment|homework|exam|quiz|assessment|task/i.test(k) && !/id$|date|type|status/i.test(k) && /[A-Za-z]{3}/.test(v)) {
        title = v.trim();
        typeHint += " " + k;
      }
      if (!due && /due|deadline|submit|examDate|testDate|endDate/i.test(k)) {
        due = parseIsoDate(v);
        typeHint += " " + k;
      }
    }
    if (!title || !due) return null;
    const text = (title + " " + typeHint).toLowerCase();
    if (!/assign|homework|submi|exam|midterm|final|quiz|test|lab|project|viva/.test(text)) return null;
    let type = "assignment";
    if (/final|end.?sem/.test(text)) type = "final";
    else if (/midterm|mid.?sem/.test(text)) type = "midterm";
    else if (/quiz|test/.test(text)) type = "quiz";
    else if (/lab|practical|viva/.test(text)) type = "lab";
    return {
      subjectName: subj || "General",
      title: title,
      type: type,
      dueDate: due,
      priority: (type === "final" || type === "midterm") ? "high" : "medium"
    };
  }

  function walkPortal(o, res, depth, budget) {
    if (!o || typeof o !== "object" || depth > 6 || budget.n-- <= 0) return;
    if (Array.isArray(o)) { for (let i = 0; i < o.length; i++) walkPortal(o[i], res, depth + 1, budget); return; }
    const slot = asTimetableSlot(o);
    if (slot) res.timetable.push(slot);
    const task = asPortalTask(o);
    if (task) res.tasks.push(task);
    for (const k in o) walkPortal(o[k], res, depth + 1, budget);
  }

  function handle(data) {
    try {
      const out = [];
      walk(data, out, 0, { n: 8000 });
      if (out.length) window.postMessage({ __iris: 1, subjects: out }, "*");

      const aw = { timetable: [], tasks: [], syllabus: [] };
      walkPortal(data, aw, 0, { n: 5000 });
      if (aw.timetable.length || aw.tasks.length || aw.syllabus.length) {
        window.postMessage({ __iris_aw: 1, timetable: aw.timetable, tasks: aw.tasks, syllabus: aw.syllabus, url: location.href }, "*");
      }
    } catch (e) {}
  }

  const of = window.fetch;
  if (of) {
    window.fetch = function () {
      const p = of.apply(this, arguments);
      p.then(function (r) { try { r.clone().json().then(handle).catch(function () {}); } catch (e) {} }).catch(function () {});
      return p;
    };
  }
  const xs = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function () {
    this.addEventListener("load", function () {
      try {
        if (this.responseType === "json") handle(this.response);
        else if (this.responseType === "" || this.responseType === "text") handle(JSON.parse(this.responseText));
      } catch (e) {}
    });
    return xs.apply(this, arguments);
  };
})();
