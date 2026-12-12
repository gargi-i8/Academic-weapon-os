// Runs inside the page. Listens to the site's own data requests and picks out
// anything that looks like "subject + attended + total", whatever the layout is.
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

  function handle(data) {
    try {
      const out = [];
      walk(data, out, 0, { n: 8000 });
      if (out.length) window.postMessage({ __iris: 1, subjects: out }, "*");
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
