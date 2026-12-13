// Shared subject matching, attendance risk math, and catch-up linking logic.
// Kept pure and DOM-free so background.js, popup.js, dashboard.js, and tests share one implementation.

export const SUBJECT_COLORS = [
  "#6366f1",
  "#10b981",
  "#f59e0b",
  "#ec4899",
  "#06b6d4",
  "#8b5cf6",
  "#f97316",
  "#14b8a6"
];

/**
 * Normalizes a subject name for cross-module linking while preserving distinguishing
 * suffixes like "Lab" or "Tutorial".
 */
export function normalizeSubjectName(name) {
  if (!name || typeof name !== "string") return "";
  return name
    .replace(/^[A-Z]{2,6}[-\s]?\d{2,4}[A-Z]?\s*[-:|]\s*/i, "")
    .replace(/\s*\((core|elective|open|optional|mandatory|compulsory|theory)\)\s*/gi, " ")
    .replace(/\s+(core|elective|open|optional|mandatory|compulsory)\s*$/i, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export function subjectMatchKey(name) {
  return normalizeSubjectName(name).replace(/[^a-z0-9]/g, "");
}

function tokenize(name) {
  return normalizeSubjectName(name)
    .split(/[^a-z0-9]+/)
    .filter((w) => w && !["and", "of", "the", "for", "in", "to", "i", "ii", "iii"].includes(w));
}

function acronymOf(name) {
  const words = tokenize(name);
  if (words.length < 2) return "";
  return words.map((w) => w[0]).join("");
}

/**
 * Matches a raw subject name against existing metadata and iris subjects.
 */
export function findMatchingSubject(rawName, subjectsMeta = [], irisSubjects = []) {
  const norm = normalizeSubjectName(rawName);
  const key = subjectMatchKey(rawName);
  if (!norm) return null;

  for (const meta of subjectsMeta) {
    const candidates = [meta.irisName, meta.displayName, ...(meta.aliases || [])].filter(Boolean);
    if (candidates.some((c) => normalizeSubjectName(c) === norm || subjectMatchKey(c) === key)) {
      return meta;
    }
  }

  for (const s of irisSubjects) {
    if (normalizeSubjectName(s.name) === norm || subjectMatchKey(s.name) === key) {
      return { id: "sub-" + subjectMatchKey(s.name), irisName: s.name, displayName: s.name, aliases: [] };
    }
  }

  // Acronym / token containment fallback (e.g., "OS" -> "Operating Systems")
  for (const meta of subjectsMeta) {
    const candidates = [meta.displayName, meta.irisName, ...(meta.aliases || [])].filter(Boolean);
    for (const c of candidates) {
      const cAcronym = acronymOf(c);
      if (cAcronym && cAcronym === key) return meta;
      if (acronymOf(rawName) && acronymOf(rawName) === subjectMatchKey(c)) return meta;
      const t1 = new Set(tokenize(rawName));
      const t2 = new Set(tokenize(c));
      if (t1.size >= 2 && t2.size >= 2) {
        const overlap = [...t1].filter((w) => t2.has(w)).length;
        if (overlap >= Math.min(t1.size, t2.size)) return meta;
      }
    }
  }

  return null;
}

export function pickSubjectColor(nameOrIndex) {
  if (typeof nameOrIndex === "number") {
    return SUBJECT_COLORS[Math.abs(nameOrIndex) % SUBJECT_COLORS.length];
  }
  const s = String(nameOrIndex || "");
  let hash = 0;
  for (let i = 0; i < s.length; i++) hash = (hash * 31 + s.charCodeAt(i)) >>> 0;
  return SUBJECT_COLORS[hash % SUBJECT_COLORS.length];
}

/**
 * Mirrors content.js analyse(a, t) math while adding safe-bunk and recovery fields.
 */
export function analyseAttendance(attended, total, threshold = 75) {
  const a = Math.max(0, Number(attended) || 0);
  const t = Math.max(0, Number(total) || 0);
  const clampedA = Math.min(a, t);
  const safeThreshold = Math.min(100, Math.max(1, Number(threshold) || 75));
  const th = safeThreshold / 100;
  const pct = t > 0 ? (clampedA / t) * 100 : 100;

  if (t > 0 && pct < safeThreshold) {
    const need = th >= 1
      ? Infinity
      : Math.max(1, Math.ceil((th * t - clampedA) / (1 - th) - 1e-9));
    return {
      level: "bad",
      pct,
      need,
      skip: 0,
      afterMiss: (clampedA / (t + 1)) * 100,
      afterAttend: ((clampedA + 1) / (t + 1)) * 100
    };
  }

  const skip = t > 0 ? Math.max(0, Math.floor(clampedA / th - t + 1e-9)) : 0;
  return {
    level: t > 0 && skip === 0 ? "warn" : "ok",
    pct,
    need: 0,
    skip,
    afterMiss: (clampedA / (t + 1)) * 100,
    afterAttend: ((clampedA + 1) / (t + 1)) * 100
  };
}

export function recalculateIrisSubjects(subjects = [], threshold = 75) {
  return subjects.map((s) => {
    const attended = Math.max(0, Number(s.attended) || 0);
    const total = Math.max(attended, Number(s.total) || 0);
    const r = analyseAttendance(attended, total, threshold);
    return {
      name: s.name,
      attended,
      total,
      pct: r.pct,
      level: r.level
    };
  });
}

export function computeOverallAttendance(subjects = [], threshold = 75) {
  if (!subjects.length) {
    return { totalAttended: 0, totalClasses: 0, pct: 100, ok: 0, warn: 0, bad: 0, level: "ok" };
  }
  let totalAttended = 0;
  let totalClasses = 0;
  let ok = 0;
  let warn = 0;
  let bad = 0;
  for (const s of subjects) {
    const a = Math.max(0, Number(s.attended) || 0);
    const t = Math.max(a, Number(s.total) || 0);
    totalAttended += a;
    totalClasses += t;
    const r = analyseAttendance(a, t, threshold);
    if (r.level === "bad") bad++;
    else if (r.level === "warn") warn++;
    else ok++;
  }
  const overall = analyseAttendance(totalAttended, totalClasses, threshold);
  return {
    totalAttended,
    totalClasses,
    pct: overall.pct,
    level: overall.level,
    ok,
    warn,
    bad
  };
}

export function buildBaselineMap(subjects = []) {
  const map = {};
  for (const s of subjects) {
    const key = normalizeSubjectName(s.name);
    if (!key) continue;
    const attended = Math.max(0, Number(s.attended) || 0);
    const total = Math.max(attended, Number(s.total) || 0);
    map[key] = {
      name: s.name,
      attended,
      total,
      absent: total - attended
    };
  }
  return map;
}

/**
 * Compares new iris subjects against a stored baseline map and returns subjects
 * whose missed/absent class count increased.
 */
export function detectMissedAgainstBaseline(baselineMap = {}, nextSubjects = []) {
  const deltas = [];
  for (const next of nextSubjects) {
    const key = normalizeSubjectName(next.name);
    if (!key || !baselineMap[key]) continue;
    const prev = baselineMap[key];
    const attended = Math.max(0, Number(next.attended) || 0);
    const total = Math.max(attended, Number(next.total) || 0);
    const nextAbsent = total - attended;
    const prevAbsent = Math.max(0, Number(prev.absent) ?? (prev.total - prev.attended));
    if (total >= prev.total && nextAbsent > prevAbsent) {
      deltas.push({
        name: next.name,
        missedDelta: nextAbsent - prevAbsent,
        attended,
        total,
        absent: nextAbsent
      });
    }
  }
  return deltas;
}

/**
 * Picks the most relevant syllabus unit to flag for catch-up when a class is missed.
 */
export function pickCatchUpSyllabusUnit(syllabusList = [], subjectName, subjectId = null) {
  const norm = normalizeSubjectName(subjectName);
  const matching = syllabusList
    .filter((u) => (subjectId && u.subjectId === subjectId) || normalizeSubjectName(u.subjectName) === norm)
    .slice()
    .sort((a, b) => (a.unitNumber || 0) - (b.unitNumber || 0));

  if (!matching.length) return null;
  return (
    matching.find((u) => u.status === "in_progress") ||
    matching.find((u) => u.status === "pending") ||
    matching[matching.length - 1]
  );
}
