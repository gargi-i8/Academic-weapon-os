// Unified storage layer shared across popup.js, dashboard.js, and background.js.
// Uses chrome.storage.local + chrome.storage.sync inside the extension, with a clean
// localStorage fallback for standalone preview/testing outside Chrome extension APIs.

import {
  analyseAttendance,
  buildBaselineMap,
  detectMissedAgainstBaseline,
  findMatchingSubject,
  normalizeSubjectName,
  pickCatchUpSyllabusUnit,
  pickSubjectColor,
  recalculateIrisSubjects,
  subjectMatchKey
} from "./attendance.js";

export const STORAGE_KEYS = {
  IRIS: "iris",
  IRIS_STATUS: "irisStatus",
  NOTIFIED: "notified",
  SUBJECTS_META: "aw_subjects_meta",
  TIMETABLE: "aw_timetable",
  SYLLABUS: "aw_syllabus",
  TASKS: "aw_tasks",
  STUDY_PLAN: "aw_study_plan",
  CATCHUP_QUEUE: "aw_catchup_queue",
  SETTINGS: "aw_settings",
  BASELINE: "aw_attendance_baseline",
  PORTAL_SYNC: "aw_portal_sync",
  SCHEMA_VERSION: "aw_schema_version",
  NOTES: "aw_notes"
};

const CURRENT_SCHEMA_VERSION = 2;

const KNOWN_DEMO_UNIT_TITLES = new Set([
  "foundations & core models",
  "core algorithms & system mechanisms",
  "optimization & advanced patterns",
  "applied case studies & exam synthesis",
  "architecture & formal specification",
  "scheduling, indexing & memory control",
  "fault tolerance & security controls",
  "performance tuning & revision",
  "arrays, linked lists & complexity",
  "stacks, queues & recursion",
  "trees, heaps & balanced bsts",
  "graphs & dynamic programming",
  "os architecture & processes",
  "cpu scheduling & synchronization",
  "deadlocks & memory management",
  "file systems & disk i/o",
  "er modeling & relational algebra",
  "sql & query optimization",
  "normalization & b+ trees",
  "transactions & concurrency",
  "osi/tcp-ip & physical layer",
  "mac, switching & ip routing",
  "transport layer (tcp & udp)",
  "application layer & dns/tls"
]);

const KNOWN_DEMO_ROOMS = new Set(["LH-201", "LH-204", "LH-105", "LH-302", "Lab-3", "Lab-1"]);

const KNOWN_DEMO_SUBJECTS = new Set([
  "data structures & algorithms",
  "operating systems",
  "database management systems",
  "computer networks"
]);

const KNOWN_DEMO_TASK_TITLES = new Set([
  "lab assignment: synchronization & scheduling",
  "problem set 3"
]);

export const DEFAULT_SETTINGS = {
  geminiApiKey: "",
  dailyStudyHoursGoal: 4,
  studyWindowStart: "07:30",
  studyWindowEnd: "22:30",
  blockMinutes: 50,
  breakMinutes: 10,
  theme: "dark"
};

const FALLBACK_PREFIX = "aw_fallback_";
const fallbackListeners = new Set();

export function hasChromeStorage() {
  return typeof chrome !== "undefined" && !!(chrome.storage && chrome.storage.local);
}

export function uid(prefix = "id") {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function readFallback(key, fallbackValue) {
  try {
    const raw = globalThis.localStorage?.getItem(FALLBACK_PREFIX + key);
    return raw !== null && raw !== undefined ? JSON.parse(raw) : fallbackValue;
  } catch {
    return fallbackValue;
  }
}

function writeFallback(area, items) {
  const changes = {};
  for (const [k, v] of Object.entries(items)) {
    const oldValue = readFallback(k, undefined);
    try {
      globalThis.localStorage?.setItem(FALLBACK_PREFIX + k, JSON.stringify(v));
    } catch {}
    changes[k] = { oldValue, newValue: v };
  }
  fallbackListeners.forEach((cb) => {
    try { cb(changes, area); } catch {}
  });
}

export async function getLocal(keysWithDefaults) {
  if (hasChromeStorage()) {
    return await chrome.storage.local.get(keysWithDefaults);
  }
  const out = {};
  if (Array.isArray(keysWithDefaults)) {
    for (const k of keysWithDefaults) out[k] = readFallback(k, undefined);
  } else if (typeof keysWithDefaults === "string") {
    out[keysWithDefaults] = readFallback(keysWithDefaults, undefined);
  } else {
    for (const [k, def] of Object.entries(keysWithDefaults)) {
      const val = readFallback(k, undefined);
      out[k] = val === undefined ? def : val;
    }
  }
  return out;
}

export async function setLocal(items) {
  if (hasChromeStorage()) {
    await chrome.storage.local.set(items);
    return;
  }
  writeFallback("local", items);
}

export async function getSync(keysWithDefaults) {
  if (hasChromeStorage() && chrome.storage.sync) {
    return await chrome.storage.sync.get(keysWithDefaults);
  }
  const out = {};
  for (const [k, def] of Object.entries(keysWithDefaults)) {
    const val = readFallback("sync_" + k, undefined);
    out[k] = val === undefined ? def : val;
  }
  return out;
}

export async function setSync(items) {
  if (hasChromeStorage() && chrome.storage.sync) {
    await chrome.storage.sync.set(items);
    return;
  }
  const mapped = {};
  for (const [k, v] of Object.entries(items)) mapped["sync_" + k] = v;
  writeFallback("sync", mapped);
}

export function onStorageChanged(callback) {
  if (hasChromeStorage()) {
    chrome.storage.onChanged.addListener(callback);
    return () => chrome.storage.onChanged.removeListener(callback);
  }
  fallbackListeners.add(callback);
  const onWinStorage = (e) => {
    if (!e.key || !e.key.startsWith(FALLBACK_PREFIX)) return;
    const rawKey = e.key.slice(FALLBACK_PREFIX.length);
    const area = rawKey.startsWith("sync_") ? "sync" : "local";
    const key = area === "sync" ? rawKey.slice(5) : rawKey;
    let newValue;
    let oldValue;
    try { newValue = e.newValue ? JSON.parse(e.newValue) : undefined; } catch {}
    try { oldValue = e.oldValue ? JSON.parse(e.oldValue) : undefined; } catch {}
    callback({ [key]: { oldValue, newValue } }, area);
  };
  if (typeof globalThis.addEventListener === "function") {
    globalThis.addEventListener("storage", onWinStorage);
  }
  return () => {
    fallbackListeners.delete(callback);
    if (typeof globalThis.removeEventListener === "function") {
      globalThis.removeEventListener("storage", onWinStorage);
    }
  };
}

/**
 * Ensures every iris subject has a linked metadata entry in aw_subjects_meta.
 */
export function syncSubjectsMeta(irisSubjects = [], existingMeta = []) {
  const meta = existingMeta.map((m) => ({ ...m, aliases: Array.isArray(m.aliases) ? [...m.aliases] : [] }));
  let changed = false;

  for (const sub of irisSubjects) {
    const matched = findMatchingSubject(sub.name, meta, []);
    if (matched) {
      if (!matched.irisName) {
        matched.irisName = sub.name;
        changed = true;
      }
      if (matched.irisName !== sub.name && !matched.aliases.includes(sub.name)) {
        matched.aliases.push(sub.name);
        changed = true;
      }
    } else {
      const slug = subjectMatchKey(sub.name) || uid("sub");
      meta.push({
        id: "sub-" + slug,
        irisName: sub.name,
        displayName: sub.name,
        code: "",
        color: pickSubjectColor(meta.length),
        aliases: [sub.name]
      });
      changed = true;
    }
  }

  return { meta, changed };
}

export function stripDemoEntries(localData, irisSubjects = []) {
  const irisNames = new Set(irisSubjects.map((s) => normalizeSubjectName(s.name)));
  const rawSyllabus = localData[STORAGE_KEYS.SYLLABUS] || [];
  const rawTimetable = localData[STORAGE_KEYS.TIMETABLE] || [];
  const rawTasks = localData[STORAGE_KEYS.TASKS] || [];
  const rawPlan = localData[STORAGE_KEYS.STUDY_PLAN] || [];
  const rawCatchup = localData[STORAGE_KEYS.CATCHUP_QUEUE] || [];
  const rawMeta = localData[STORAGE_KEYS.SUBJECTS_META] || [];

  const syllabus = rawSyllabus.filter((u) => !KNOWN_DEMO_UNIT_TITLES.has(String(u.title || "").toLowerCase()));
  const removedUnitIds = new Set(rawSyllabus.filter((u) => !syllabus.includes(u)).map((u) => u.id));

  const timetable = rawTimetable.filter((t) => {
    const isDemoRoom = KNOWN_DEMO_ROOMS.has(t.room || "");
    const isDemoSlotTime = ["09:00", "10:00", "11:00", "14:00"].includes(t.startTime);
    return !(isDemoRoom && isDemoSlotTime);
  });

  const tasks = rawTasks.filter((t) => {
    const low = String(t.title || "").toLowerCase();
    if (KNOWN_DEMO_TASK_TITLES.has(low)) return false;
    if (low.endsWith(" midterm exam") && KNOWN_DEMO_SUBJECTS.has(normalizeSubjectName(t.subjectName)) && !irisNames.has(normalizeSubjectName(t.subjectName))) {
      return false;
    }
    return true;
  });
  const removedTaskIds = new Set(rawTasks.filter((t) => !tasks.includes(t)).map((t) => t.id));

  const studyPlan = rawPlan.filter((b) => {
    if (removedUnitIds.has(b.sourceId) || removedTaskIds.has(b.sourceId)) return false;
    const tLow = String(b.title || "").toLowerCase();
    for (const demoTitle of KNOWN_DEMO_UNIT_TITLES) {
      if (tLow.includes(demoTitle)) return false;
    }
    if (KNOWN_DEMO_TASK_TITLES.has(tLow)) return false;
    return true;
  });

  const catchUpQueue = rawCatchup.filter((q) => !removedUnitIds.has(q.syllabusUnitId));

  const referencedSubjects = new Set([
    ...syllabus.map((u) => normalizeSubjectName(u.subjectName)),
    ...timetable.map((t) => normalizeSubjectName(t.subjectName)),
    ...tasks.map((t) => normalizeSubjectName(t.subjectName))
  ]);

  const subjectsMeta = rawMeta.filter((m) => {
    const n = normalizeSubjectName(m.irisName || m.displayName);
    if (irisNames.has(n)) return true;
    if (KNOWN_DEMO_SUBJECTS.has(n) && !referencedSubjects.has(n)) return false;
    return referencedSubjects.has(n) || !KNOWN_DEMO_SUBJECTS.has(n);
  });

  const removedCount =
    (rawSyllabus.length - syllabus.length) +
    (rawTimetable.length - timetable.length) +
    (rawTasks.length - tasks.length) +
    (rawPlan.length - studyPlan.length);

  return {
    removedCount,
    cleaned: {
      [STORAGE_KEYS.SYLLABUS]: syllabus,
      [STORAGE_KEYS.TIMETABLE]: timetable,
      [STORAGE_KEYS.TASKS]: tasks,
      [STORAGE_KEYS.STUDY_PLAN]: studyPlan,
      [STORAGE_KEYS.CATCHUP_QUEUE]: catchUpQueue,
      [STORAGE_KEYS.SUBJECTS_META]: subjectsMeta
    }
  };
}

export async function clearAllDemoData() {
  const local = await getLocal({
    [STORAGE_KEYS.IRIS]: null,
    [STORAGE_KEYS.SUBJECTS_META]: [],
    [STORAGE_KEYS.TIMETABLE]: [],
    [STORAGE_KEYS.SYLLABUS]: [],
    [STORAGE_KEYS.TASKS]: [],
    [STORAGE_KEYS.STUDY_PLAN]: [],
    [STORAGE_KEYS.CATCHUP_QUEUE]: []
  });
  const irisSubjects = local[STORAGE_KEYS.IRIS]?.subjects || [];
  const { removedCount, cleaned } = stripDemoEntries(local, irisSubjects);
  await setLocal({
    ...cleaned,
    [STORAGE_KEYS.SCHEMA_VERSION]: CURRENT_SCHEMA_VERSION
  });
  return removedCount;
}

export async function loadWorkspaceState() {
  const [local, sync] = await Promise.all([
    getLocal({
      [STORAGE_KEYS.IRIS]: null,
      [STORAGE_KEYS.IRIS_STATUS]: null,
      [STORAGE_KEYS.SUBJECTS_META]: [],
      [STORAGE_KEYS.TIMETABLE]: [],
      [STORAGE_KEYS.SYLLABUS]: [],
      [STORAGE_KEYS.TASKS]: [],
      [STORAGE_KEYS.STUDY_PLAN]: [],
      [STORAGE_KEYS.CATCHUP_QUEUE]: [],
      [STORAGE_KEYS.SETTINGS]: DEFAULT_SETTINGS,
      [STORAGE_KEYS.BASELINE]: null,
      [STORAGE_KEYS.PORTAL_SYNC]: null,
      [STORAGE_KEYS.SCHEMA_VERSION]: 1,
      [STORAGE_KEYS.NOTES]: []
    }),
    getSync({ threshold: 75 })
  ]);

  const threshold = Number(sync.threshold) || 75;
  const iris = local[STORAGE_KEYS.IRIS]
    ? {
        ...local[STORAGE_KEYS.IRIS],
        threshold,
        subjects: recalculateIrisSubjects(local[STORAGE_KEYS.IRIS].subjects || [], threshold)
      }
    : null;

  let workingLocal = local;
  if ((Number(local[STORAGE_KEYS.SCHEMA_VERSION]) || 1) < CURRENT_SCHEMA_VERSION) {
    const { removedCount, cleaned } = stripDemoEntries(local, iris?.subjects || []);
    workingLocal = { ...local, ...cleaned, [STORAGE_KEYS.SCHEMA_VERSION]: CURRENT_SCHEMA_VERSION };
    await setLocal({
      ...(removedCount > 0 ? cleaned : {}),
      [STORAGE_KEYS.SCHEMA_VERSION]: CURRENT_SCHEMA_VERSION
    });
  }

  const { meta } = syncSubjectsMeta(iris?.subjects || [], workingLocal[STORAGE_KEYS.SUBJECTS_META] || []);

  return {
    threshold,
    iris,
    irisStatus: workingLocal[STORAGE_KEYS.IRIS_STATUS],
    portalSync: workingLocal[STORAGE_KEYS.PORTAL_SYNC],
    subjectsMeta: meta,
    timetable: workingLocal[STORAGE_KEYS.TIMETABLE] || [],
    syllabus: workingLocal[STORAGE_KEYS.SYLLABUS] || [],
    tasks: workingLocal[STORAGE_KEYS.TASKS] || [],
    studyPlan: workingLocal[STORAGE_KEYS.STUDY_PLAN] || [],
    catchUpQueue: workingLocal[STORAGE_KEYS.CATCHUP_QUEUE] || [],
    settings: { ...DEFAULT_SETTINGS, ...(workingLocal[STORAGE_KEYS.SETTINGS] || {}) },
    baseline: workingLocal[STORAGE_KEYS.BASELINE],
    notes: workingLocal[STORAGE_KEYS.NOTES] || []
  };
}

/**
 * Flags syllabus topics + adds Needs Catch-Up entries for missed class deltas.
 */
export function buildCatchUpUpdates({ deltas = [], syllabus = [], catchUpQueue = [], subjectsMeta = [], source = "portal_sync", now = Date.now() }) {
  if (!deltas.length) return { syllabus, catchUpQueue, addedCount: 0 };

  const nextSyllabus = syllabus.map((u) => ({ ...u }));
  const nextQueue = catchUpQueue.map((q) => ({ ...q }));
  let addedCount = 0;

  for (const d of deltas) {
    const meta = findMatchingSubject(d.name, subjectsMeta, []);
    const subjectId = meta?.id || ("sub-" + (subjectMatchKey(d.name) || "unknown"));
    const displayName = meta?.displayName || d.name;
    const unit = pickCatchUpSyllabusUnit(nextSyllabus, d.name, subjectId);

    const sig = `${subjectId}:${d.attended}:${d.total}`;
    if (nextQueue.some((q) => q.signature === sig)) continue;

    let unitTitle = "Latest missed lecture review";
    let syllabusUnitId = null;

    if (unit) {
      unit.needsCatchUp = true;
      unit.catchUpReason = `Missed ${d.missedDelta} class${d.missedDelta > 1 ? "es" : ""} (${d.attended}/${d.total})`;
      unit.catchUpAt = now;
      if (unit.status === "completed") unit.status = "in_progress";
      unitTitle = `Unit ${unit.unitNumber}: ${unit.title}`;
      syllabusUnitId = unit.id;
    }

    nextQueue.unshift({
      id: uid("cu"),
      signature: sig,
      subjectId,
      subjectName: displayName,
      irisName: d.name,
      syllabusUnitId,
      unitTitle,
      missedDelta: d.missedDelta,
      attendedSnapshot: d.attended,
      totalSnapshot: d.total,
      detectedAt: now,
      source,
      resolved: false
    });
    addedCount++;
  }

  return { syllabus: nextSyllabus, catchUpQueue: nextQueue, addedCount };
}

/**
 * Applies a manual attendance mutation (present, missed, edit, or add subject) and syncs
 * chrome.storage.local.iris + baseline + Smart Catch-Up queue atomically.
 */
export async function updateSubjectAttendance({ subjectName, attended, total, source = "manual" }) {
  const state = await loadWorkspaceState();
  const threshold = state.threshold;
  const currentSubjects = state.iris?.subjects ? [...state.iris.subjects] : [];
  const normTarget = normalizeSubjectName(subjectName);
  const idx = currentSubjects.findIndex((s) => normalizeSubjectName(s.name) === normTarget);

  const safeTotal = Math.max(0, Math.round(Number(total) || 0));
  const safeAttended = Math.min(safeTotal, Math.max(0, Math.round(Number(attended) || 0)));
  const calc = analyseAttendance(safeAttended, safeTotal, threshold);

  const nextEntry = {
    name: idx >= 0 ? currentSubjects[idx].name : subjectName.trim(),
    attended: safeAttended,
    total: safeTotal,
    pct: calc.pct,
    level: calc.level
  };

  const baselineMap = state.baseline || buildBaselineMap(currentSubjects);
  if (idx >= 0) currentSubjects[idx] = nextEntry;
  else currentSubjects.push(nextEntry);

  const { meta } = syncSubjectsMeta(currentSubjects, state.subjectsMeta);
  const deltas = detectMissedAgainstBaseline(baselineMap, [nextEntry]);
  const nextBaseline = buildBaselineMap(currentSubjects);

  const { syllabus, catchUpQueue, addedCount } = buildCatchUpUpdates({
    deltas,
    syllabus: state.syllabus,
    catchUpQueue: state.catchUpQueue,
    subjectsMeta: meta,
    source
  });

  const nextIris = {
    ts: Date.now(),
    threshold,
    subjects: recalculateIrisSubjects(currentSubjects, threshold)
  };

  await setLocal({
    [STORAGE_KEYS.IRIS]: nextIris,
    [STORAGE_KEYS.BASELINE]: nextBaseline,
    [STORAGE_KEYS.SUBJECTS_META]: meta,
    [STORAGE_KEYS.SYLLABUS]: syllabus,
    [STORAGE_KEYS.CATCHUP_QUEUE]: catchUpQueue
  });

  return { iris: nextIris, addedCatchUps: addedCount, updatedSubject: nextEntry };
}

export async function resolveCatchUpItem(catchUpId) {
  const state = await loadWorkspaceState();
  let targetUnitId = null;
  const nextQueue = state.catchUpQueue.map((q) => {
    if (q.id === catchUpId) {
      targetUnitId = q.syllabusUnitId;
      return { ...q, resolved: true, resolvedAt: Date.now() };
    }
    return q;
  });

  const stillFlagged = targetUnitId && nextQueue.some((q) => !q.resolved && q.syllabusUnitId === targetUnitId);
  const nextSyllabus = state.syllabus.map((u) => {
    if (targetUnitId && u.id === targetUnitId && !stillFlagged) {
      return { ...u, needsCatchUp: false, catchUpReason: undefined };
    }
    return u;
  });

  await setLocal({
    [STORAGE_KEYS.CATCHUP_QUEUE]: nextQueue,
    [STORAGE_KEYS.SYLLABUS]: nextSyllabus
  });
}

export async function deleteIrisSubject(subjectName) {
  const state = await loadWorkspaceState();
  if (!state.iris) return;
  const norm = normalizeSubjectName(subjectName);
  const nextSubjects = state.iris.subjects.filter((s) => normalizeSubjectName(s.name) !== norm);
  const nextIris = {
    ts: Date.now(),
    threshold: state.threshold,
    subjects: nextSubjects
  };
  await setLocal({
    [STORAGE_KEYS.IRIS]: nextIris,
    [STORAGE_KEYS.BASELINE]: buildBaselineMap(nextSubjects)
  });
}

/**
 * Merges parsed Syllabus + Timetable + Tasks into Academic Weapon OS storage,
 * linking subjects seamlessly to existing Iris subjects.
 */
export async function saveParsedAcademicData(parsed, { replaceTimetable = false, replaceSyllabus = false } = {}) {
  const state = await loadWorkspaceState();
  const existingIris = state.iris?.subjects || [];
  let meta = [...state.subjectsMeta];

  const ensureSubjectLink = (rawName, code = "", credits = null) => {
    let found = findMatchingSubject(rawName, meta, existingIris);
    if (!found) {
      const slug = subjectMatchKey(rawName) || uid("sub");
      found = {
        id: "sub-" + slug,
        irisName: existingIris.find((s) => normalizeSubjectName(s.name) === normalizeSubjectName(rawName))?.name || null,
        displayName: rawName.trim(),
        code: code || "",
        credits: credits || undefined,
        color: pickSubjectColor(meta.length),
        aliases: [rawName.trim()]
      };
      meta.push(found);
    } else {
      if (code && !found.code) found.code = code;
      if (credits && !found.credits) found.credits = credits;
      if (!found.aliases.includes(rawName.trim())) found.aliases.push(rawName.trim());
    }
    return found;
  };

  let addedUnits = 0;
  let addedSlots = 0;
  let addedTasks = 0;

  let nextSyllabus = replaceSyllabus ? [] : [...state.syllabus];
  for (const sub of parsed.subjects || []) {
    if (!sub?.name) continue;
    const linked = ensureSubjectLink(sub.name, sub.code, sub.credits);
    for (const unit of sub.units || []) {
      const existingForSub = nextSyllabus.filter((u) => u.subjectId === linked.id);
      const dup = existingForSub.find(
        (u) =>
          (unit.unitNumber && Number(u.unitNumber) === Number(unit.unitNumber)) ||
          normalizeSubjectName(u.title) === normalizeSubjectName(unit.title)
      );
      if (dup) {
        dup.title = unit.title || dup.title;
        dup.topics = unit.topics?.length ? unit.topics : dup.topics;
        dup.estimatedHours = Number(unit.estimatedHours) || dup.estimatedHours;
      } else {
        nextSyllabus.push({
          id: uid("unit"),
          subjectId: linked.id,
          subjectName: linked.displayName,
          unitNumber: Number(unit.unitNumber) || existingForSub.length + 1,
          title: unit.title || "Untitled Unit",
          topics: Array.isArray(unit.topics) ? unit.topics : [],
          estimatedHours: Math.max(1, Number(unit.estimatedHours) || 3),
          completedHours: 0,
          status: "pending",
          needsCatchUp: false
        });
        addedUnits++;
      }
    }
  }

  let nextTimetable = replaceTimetable ? [] : [...state.timetable];
  for (const slot of parsed.timetable || []) {
    if (!slot?.subjectName) continue;
    const linked = ensureSubjectLink(slot.subjectName);
    const dow = Number.isFinite(Number(slot.dayOfWeek)) ? Math.min(6, Math.max(0, Number(slot.dayOfWeek))) : 1;
    const exists = nextTimetable.some(
      (t) =>
        t.subjectId === linked.id &&
        Number(t.dayOfWeek) === dow &&
        t.startTime === slot.startTime
    );
    if (!exists) {
      nextTimetable.push({
        id: uid("slot"),
        subjectId: linked.id,
        subjectName: linked.displayName,
        dayOfWeek: dow,
        startTime: slot.startTime || "09:00",
        endTime: slot.endTime || "10:00",
        room: slot.room || "",
        kind: slot.kind || "Lecture"
      });
      addedSlots++;
    }
  }

  const nextTasks = [...state.tasks];
  for (const task of parsed.tasks || []) {
    if (!task?.title || !task?.subjectName) continue;
    const linked = ensureSubjectLink(task.subjectName);
    const exists = nextTasks.some(
      (x) => x.subjectId === linked.id && normalizeSubjectName(x.title) === normalizeSubjectName(task.title)
    );
    if (!exists) {
      nextTasks.push({
        id: uid("task"),
        subjectId: linked.id,
        subjectName: linked.displayName,
        title: task.title,
        type: task.type || "assignment",
        dueDate: task.dueDate || (() => {
          const d = new Date();
          d.setDate(d.getDate() + 7);
          const y = d.getFullYear();
          const m = String(d.getMonth() + 1).padStart(2, "0");
          const day = String(d.getDate()).padStart(2, "0");
          return `${y}-${m}-${day}`;
        })(),
        estimatedHours: Math.max(1, Number(task.estimatedHours) || 2),
        priority: task.priority || "medium",
        status: "pending",
        pinnedToday: false,
        notes: task.notes || ""
      });
      addedTasks++;
    }
  }

  await setLocal({
    [STORAGE_KEYS.SUBJECTS_META]: meta,
    [STORAGE_KEYS.SYLLABUS]: nextSyllabus,
    [STORAGE_KEYS.TIMETABLE]: nextTimetable,
    [STORAGE_KEYS.TASKS]: nextTasks
  });

  return {
    subjectsCount: meta.length,
    unitsCount: nextSyllabus.length,
    slotsCount: nextTimetable.length,
    tasksCount: nextTasks.length,
    addedUnits,
    addedSlots,
    addedTasks
  };
}

/**
 * Merges auto-extracted portal schedule, deadlines, and syllabus into storage without
 * overwriting user data or altering Iris attendance counts.
 */
export async function mergePortalExtractedData({ timetable = [], tasks = [], syllabus = [], url = "" }) {
  const res = await saveParsedAcademicData({
    subjects: syllabus,
    timetable,
    tasks
  });
  let host = "";
  try {
    host = url ? new URL(url).host : "";
  } catch {}
  const state = await loadWorkspaceState();
  const portalSync = {
    ts: Date.now(),
    url,
    host,
    subjectsCount: state.iris?.subjects?.length || res.subjectsCount,
    timetableCount: res.slotsCount,
    tasksCount: res.tasksCount,
    syllabusCount: res.unitsCount
  };
  await setLocal({ [STORAGE_KEYS.PORTAL_SYNC]: portalSync });
  return { ...res, portalSync };
}
