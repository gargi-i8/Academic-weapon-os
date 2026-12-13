// Priority command engine, free-gap timetable solver, and Rebalance Schedule engine.

import { analyseAttendance, findMatchingSubject, normalizeSubjectName } from "./attendance.js";
import { uid } from "./storage.js";

export const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
export const SHORT_DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export function localDateKey(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function addDays(dateKeyStr, deltaDays) {
  const [y, m, d] = dateKeyStr.split("-").map(Number);
  const dt = new Date(y, m - 1, d + deltaDays);
  return localDateKey(dt);
}

export function dayOfWeekFromKey(dateKeyStr) {
  const [y, m, d] = dateKeyStr.split("-").map(Number);
  return new Date(y, m - 1, d).getDay();
}

export function toMinutes(hhmm = "09:00") {
  const [h, m] = String(hhmm).split(":").map((x) => parseInt(x, 10) || 0);
  return h * 60 + m;
}

export function fromMinutes(mins) {
  const clamped = Math.max(0, Math.min(24 * 60 - 1, Math.round(mins)));
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

export function formatTime12(hhmm) {
  const [h24, m] = String(hhmm).split(":").map((x) => parseInt(x, 10) || 0);
  const ap = h24 >= 12 ? "PM" : "AM";
  const h12 = h24 % 12 || 12;
  return `${h12}:${String(m).padStart(2, "0")} ${ap}`;
}

export function daysUntilDate(dueDateStr, now = new Date()) {
  if (!dueDateStr) return 999;
  const today = localDateKey(now);
  const [y1, m1, d1] = today.split("-").map(Number);
  const [y2, m2, d2] = dueDateStr.slice(0, 10).split("-").map(Number);
  const ms1 = new Date(y1, m1 - 1, d1).getTime();
  const ms2 = new Date(y2, m2 - 1, d2).getTime();
  return Math.round((ms2 - ms1) / 86400000);
}

export function formatCountdown(dueDateStr, now = new Date()) {
  if (!dueDateStr) return "No date";
  const diff = daysUntilDate(dueDateStr, now);
  if (diff < -1) return `Overdue ${Math.abs(diff)}d`;
  if (diff === -1) return "Overdue 1d";
  if (diff === 0) return "Due Today";
  if (diff === 1) return "Tomorrow";
  if (diff <= 7) return `In ${diff} days`;
  return `In ${Math.ceil(diff / 7)}w`;
}

export function formatDurationUntil(minutes) {
  if (minutes <= 0) return "Now";
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h >= 24) {
    const days = Math.floor(h / 24);
    const remH = h % 24;
    return remH ? `${days}d ${remH}h` : `${days}d`;
  }
  if (h > 0) return m ? `${h}h ${m}m` : `${h}h`;
  return `${m}m`;
}

/**
 * Computes next class countdown from weekly timetable relative to `now`.
 */
export function getNextClassInfo(timetable = [], now = new Date()) {
  if (!timetable.length) return { state: "none" };
  const todayDow = now.getDay();
  const nowMins = now.getHours() * 60 + now.getMinutes();

  const todays = timetable
    .filter((s) => Number(s.dayOfWeek) === todayDow)
    .slice()
    .sort((a, b) => toMinutes(a.startTime) - toMinutes(b.startTime));

  const active = todays.find((s) => toMinutes(s.startTime) <= nowMins && nowMins < toMinutes(s.endTime));
  if (active) {
    return {
      state: "in_progress",
      slot: active,
      minutesRemaining: toMinutes(active.endTime) - nowMins,
      minutesUntil: 0
    };
  }

  const upcomingToday = todays.find((s) => toMinutes(s.startTime) > nowMins);
  if (upcomingToday) {
    return {
      state: "upcoming_today",
      slot: upcomingToday,
      minutesUntil: toMinutes(upcomingToday.startTime) - nowMins
    };
  }

  for (let offset = 1; offset <= 7; offset++) {
    const dow = (todayDow + offset) % 7;
    const daySlots = timetable
      .filter((s) => Number(s.dayOfWeek) === dow)
      .slice()
      .sort((a, b) => toMinutes(a.startTime) - toMinutes(b.startTime));
    if (daySlots.length) {
      const first = daySlots[0];
      const minsUntil = (offset * 1440) - nowMins + toMinutes(first.startTime);
      return {
        state: "upcoming_later",
        slot: first,
        dayOffset: offset,
        dayName: offset === 1 ? "Tomorrow" : DAY_NAMES[dow],
        minutesUntil: minsUntil
      };
    }
  }

  return { state: "none" };
}

/**
 * Computes the AI-prioritized "What to Study Today" action list.
 */
export function computeTodayPriorities({
  iris = null,
  subjectsMeta = [],
  syllabus = [],
  tasks = [],
  catchUpQueue = [],
  studyPlan = [],
  threshold = 75,
  now = new Date()
}) {
  const todayKey = localDateKey(now);
  const irisSubjects = iris?.subjects || [];
  const riskByNorm = new Map();
  for (const s of irisSubjects) {
    riskByNorm.set(normalizeSubjectName(s.name), analyseAttendance(s.attended, s.total, threshold));
  }

  const metaById = new Map(subjectsMeta.map((m) => [m.id, m]));
  const colorFor = (subjectId, subjectName) => {
    const m = metaById.get(subjectId) || findMatchingSubject(subjectName, subjectsMeta, irisSubjects);
    return m?.color || "#6366f1";
  };
  const riskFor = (subjectId, subjectName) => {
    const m = metaById.get(subjectId);
    const candidates = [m?.irisName, m?.displayName, subjectName].filter(Boolean);
    for (const c of candidates) {
      const r = riskByNorm.get(normalizeSubjectName(c));
      if (r) return r;
    }
    return null;
  };

  const completedTodaySourceIds = new Set(
    studyPlan
      .filter((b) => b.date === todayKey && b.status === "completed" && b.sourceId)
      .map((b) => b.sourceId)
  );

  const items = [];
  const flaggedUnitIds = new Set();

  // 1. Unresolved Catch-Up Queue items triggered by missed classes
  for (const cu of catchUpQueue.filter((q) => !q.resolved)) {
    if (cu.syllabusUnitId) flaggedUnitIds.add(cu.syllabusUnitId);
    const risk = riskFor(cu.subjectId, cu.subjectName);
    let score = 115 + (cu.missedDelta || 1) * 10;
    const reasons = ["Missed class flagged by Iris"];
    if (risk?.level === "bad") {
      score += 25;
      reasons.push(`Attendance ${risk.pct.toFixed(0)}% (<${threshold}%)`);
    } else if (risk?.level === "warn") {
      score += 15;
      reasons.push("On attendance edge");
    }

    items.push({
      id: `prio-cu-${cu.id}`,
      sourceType: "catchup",
      sourceId: cu.id,
      syllabusUnitId: cu.syllabusUnitId || null,
      subjectId: cu.subjectId,
      subjectName: cu.subjectName,
      subjectColor: colorFor(cu.subjectId, cu.subjectName),
      title: `Catch Up: ${cu.unitTitle}`,
      estimatedMinutes: 50,
      priorityScore: score,
      urgencyLevel: "critical",
      reasons,
      completedToday: completedTodaySourceIds.has(cu.id)
    });
  }

  // 2. Pending Assignments, Labs, Midterms & Finals
  const upcomingExamSubjects = new Set();
  for (const task of tasks.filter((t) => t.status !== "completed")) {
    const diff = daysUntilDate(task.dueDate, now);
    const isExam = task.type === "midterm" || task.type === "final" || task.type === "quiz";
    if (isExam && diff <= 10) upcomingExamSubjects.add(task.subjectId);

    let score = 42;
    const reasons = [];
    if (diff <= 0) {
      score += 58;
      reasons.push(diff < 0 ? "Overdue deadline" : "Due today");
    } else if (diff <= 2) {
      score += 46;
      reasons.push(`Due in ${diff} day${diff > 1 ? "s" : ""}`);
    } else if (diff <= 5) {
      score += 32;
      reasons.push(`Due in ${diff} days`);
    } else if (diff <= 10) {
      score += 18;
      reasons.push(`Due in ${diff} days`);
    } else {
      reasons.push(formatCountdown(task.dueDate, now));
    }

    if (task.type === "final") {
      score += 22;
      reasons.push("Final Exam");
    } else if (task.type === "midterm") {
      score += 16;
      reasons.push("Midterm");
    } else if (task.type === "lab") {
      score += 8;
    }

    if (task.priority === "high") score += 12;
    else if (task.priority === "medium") score += 5;

    if (task.pinnedToday) {
      score += 34;
      reasons.unshift("Added to Today's Plan");
    }

    const risk = riskFor(task.subjectId, task.subjectName);
    if (risk?.level === "bad") score += 8;

    items.push({
      id: `prio-task-${task.id}`,
      sourceType: isExam ? "exam" : "assignment",
      sourceId: task.id,
      subjectId: task.subjectId,
      subjectName: task.subjectName,
      subjectColor: colorFor(task.subjectId, task.subjectName),
      title: task.title,
      estimatedMinutes: Math.max(30, Math.min(120, Math.round((Number(task.estimatedHours) || 2) * 30))),
      priorityScore: score,
      urgencyLevel: score >= 100 ? "critical" : score >= 78 ? "high" : score >= 55 ? "medium" : "normal",
      reasons: reasons.slice(0, 3),
      isPinnedToday: Boolean(task.pinnedToday),
      completedToday: completedTodaySourceIds.has(task.id)
    });
  }

  // 3. Uncompleted Syllabus Units (active or next unit per subject)
  const unitsBySubject = new Map();
  for (const u of syllabus) {
    if (u.status === "completed") continue;
    const key = u.subjectId || normalizeSubjectName(u.subjectName);
    if (!unitsBySubject.has(key)) unitsBySubject.set(key, []);
    unitsBySubject.get(key).push(u);
  }

  for (const [, units] of unitsBySubject) {
    units.sort((a, b) => (a.unitNumber || 0) - (b.unitNumber || 0));
    const unit = units.find((u) => u.needsCatchUp) || units.find((u) => u.status === "in_progress") || units[0];
    if (!unit || flaggedUnitIds.has(unit.id)) continue;

    const remainingHours = Math.max(0.5, (Number(unit.estimatedHours) || 3) - (Number(unit.completedHours) || 0));
    let score = 38;
    const reasons = [`Unit ${unit.unitNumber} · ${remainingHours.toFixed(1)}h left`];

    if (unit.needsCatchUp) {
      score += 55;
      reasons.unshift("Needs Catch-Up");
    }
    if (unit.status === "in_progress") {
      score += 12;
      reasons.push("In progress");
    }
    if (upcomingExamSubjects.has(unit.subjectId)) {
      score += 20;
      reasons.push("Upcoming exam subject");
    }
    const risk = riskFor(unit.subjectId, unit.subjectName);
    if (risk?.level === "bad") {
      score += 14;
      reasons.push("Low attendance risk");
    } else if (risk?.level === "warn") {
      score += 8;
    }

    items.push({
      id: `prio-syl-${unit.id}`,
      sourceType: "syllabus",
      sourceId: unit.id,
      subjectId: unit.subjectId,
      subjectName: unit.subjectName,
      subjectColor: colorFor(unit.subjectId, unit.subjectName),
      title: `Unit ${unit.unitNumber}: ${unit.title}`,
      estimatedMinutes: Math.min(90, Math.max(30, Math.round(remainingHours * 30))),
      priorityScore: score,
      urgencyLevel: score >= 95 ? "critical" : score >= 70 ? "high" : score >= 52 ? "medium" : "normal",
      reasons: reasons.slice(0, 3),
      completedToday: completedTodaySourceIds.has(unit.id)
    });
  }

  items.sort((a, b) => {
    if (a.completedToday !== b.completedToday) return a.completedToday ? 1 : -1;
    return b.priorityScore - a.priorityScore;
  });

  return items;
}

/**
 * Computes non-overlapping free study slots on `dateStr` around college timetable & fixed blocks.
 */
export function computeFreeGapsForDate(
  dateStr,
  timetable = [],
  settings = {},
  fixedBlocks = [],
  minStartMinutes = 0
) {
  const winStart = Math.max(minStartMinutes, toMinutes(settings.studyWindowStart || "07:30"));
  const winEnd = toMinutes(settings.studyWindowEnd || "22:30");
  if (winStart + 25 > winEnd) return [];

  const dow = dayOfWeekFromKey(dateStr);
  const busy = [];

  for (const cls of timetable.filter((c) => Number(c.dayOfWeek) === dow)) {
    const s = Math.max(winStart, toMinutes(cls.startTime) - 10);
    const e = Math.min(winEnd, toMinutes(cls.endTime) + 10);
    if (e > s) busy.push([s, e]);
  }

  for (const blk of fixedBlocks) {
    const s = Math.max(winStart, toMinutes(blk.startTime));
    const e = Math.min(winEnd, toMinutes(blk.endTime));
    if (e > s) busy.push([s, e]);
  }

  busy.sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const iv of busy) {
    if (!merged.length || iv[0] > merged[merged.length - 1][1]) {
      merged.push([...iv]);
    } else {
      merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], iv[1]);
    }
  }

  const openWindows = [];
  let cursor = winStart;
  for (const [bs, be] of merged) {
    if (bs - cursor >= 25) openWindows.push([cursor, bs]);
    cursor = Math.max(cursor, be);
  }
  if (winEnd - cursor >= 25) openWindows.push([cursor, winEnd]);

  const blockLen = Math.max(25, Math.min(120, Number(settings.blockMinutes) || 50));
  const breakLen = Math.max(5, Math.min(30, Number(settings.breakMinutes) || 10));
  const slots = [];

  for (const [os, oe] of openWindows) {
    let t = os;
    while (t + 25 <= oe) {
      const len = Math.min(blockLen, oe - t);
      slots.push({
        startMinutes: t,
        endMinutes: t + len,
        startTime: fromMinutes(t),
        endTime: fromMinutes(t + len),
        durationMinutes: len
      });
      t += len + breakLen;
    }
  }

  return slots;
}

/**
 * Generates daily/weekly study blocks into open timetable gaps across `days` days.
 */
export function generateStudySchedule({
  state,
  startDateKey = localDateKey(new Date()),
  days = 7,
  preserveCompleted = true,
  preserveManual = true,
  now = new Date(),
  boostSourceIds = new Set()
}) {
  const existing = state.studyPlan || [];
  const todayKey = localDateKey(now);
  const nowMins = now.getHours() * 60 + now.getMinutes();

  const keptBlocks = existing.filter((b) => {
    if (b.date < startDateKey) return true;
    if (preserveCompleted && b.status === "completed") return true;
    if (b.status === "missed") return true;
    if (preserveManual && b.sourceType === "manual") return true;
    return false;
  });

  const candidates = computeTodayPriorities({
    iris: state.iris,
    subjectsMeta: state.subjectsMeta,
    syllabus: state.syllabus,
    tasks: state.tasks,
    catchUpQueue: state.catchUpQueue,
    studyPlan: keptBlocks,
    threshold: state.threshold,
    now
  }).map((c) => ({
    ...c,
    remainingNeedMinutes: Math.max(c.estimatedMinutes, 50),
    effectiveScore: c.priorityScore + (boostSourceIds.has(c.sourceId) ? 35 : 0)
  }));

  candidates.sort((a, b) => b.effectiveScore - a.effectiveScore);

  const dailyGoalMins = Math.max(60, Math.round((Number(state.settings?.dailyStudyHoursGoal) || 4) * 60));
  const generated = [];

  for (let d = 0; d < days; d++) {
    const dKey = addDays(startDateKey, d);
    const fixedToday = keptBlocks.filter((b) => b.date === dKey && b.status !== "missed");
    const alreadyPlannedMins = fixedToday.reduce((acc, b) => acc + (b.durationMinutes || 0), 0);
    let budgetMins = Math.max(0, dailyGoalMins - alreadyPlannedMins);

    const minStart = dKey === todayKey ? Math.ceil((nowMins + 5) / 15) * 15 : 0;
    const gaps = computeFreeGapsForDate(dKey, state.timetable, state.settings, fixedToday, minStart);

    const usedToday = new Set();
    for (const gap of gaps) {
      if (budgetMins < 25) break;
      const pick =
        candidates.find((c) => !c.completedToday && c.remainingNeedMinutes > 0 && !usedToday.has(c.id)) ||
        candidates.find((c) => !c.completedToday && c.remainingNeedMinutes > 0);
      if (!pick) break;

      const assignMins = Math.min(gap.durationMinutes, budgetMins);
      generated.push({
        id: uid("blk"),
        date: dKey,
        startTime: gap.startTime,
        endTime: fromMinutes(gap.startMinutes + assignMins),
        durationMinutes: assignMins,
        subjectId: pick.subjectId,
        subjectName: pick.subjectName,
        title: pick.title,
        sourceType: pick.sourceType,
        sourceId: pick.sourceId,
        priorityScore: pick.effectiveScore,
        reason: pick.reasons[0] || "Scheduled study block",
        status: "planned"
      });

      pick.remainingNeedMinutes = Math.max(0, pick.remainingNeedMinutes - assignMins);
      usedToday.add(pick.id);
      budgetMins -= assignMins;
    }
  }

  return [...keptBlocks, ...generated].sort((a, b) => {
    if (a.date !== b.date) return a.date.localeCompare(b.date);
    return toMinutes(a.startTime) - toMinutes(b.startTime);
  });
}

/**
 * Rebalances missed and overdue study blocks into upcoming free timetable gaps.
 */
export function rebalanceStudySchedule({ state, now = new Date() }) {
  const todayKey = localDateKey(now);
  const nowMins = now.getHours() * 60 + now.getMinutes();

  let newlyMissed = 0;
  let recoveredMinutes = 0;
  const boostSourceIds = new Set();

  const normalizedPlan = (state.studyPlan || []).map((blk) => {
    const isPastDay = blk.date < todayKey;
    const isPastToday = blk.date === todayKey && toMinutes(blk.endTime) <= nowMins;
    if (blk.status === "planned" && (isPastDay || isPastToday)) {
      newlyMissed++;
      if (blk.sourceId) boostSourceIds.add(blk.sourceId);
      recoveredMinutes += blk.durationMinutes || 50;
      return { ...blk, status: "missed" };
    }
    if (blk.status === "missed") {
      if (blk.sourceId) boostSourceIds.add(blk.sourceId);
      recoveredMinutes += blk.durationMinutes || 50;
    }
    return blk;
  });

  // Drop future uncompleted auto-generated blocks so they can be cleanly re-slotted
  const kept = normalizedPlan.filter((blk) => {
    if (blk.status === "completed" || blk.status === "missed" || blk.sourceType === "manual") return true;
    return blk.date < todayKey;
  });

  const nextState = { ...state, studyPlan: kept };
  const updatedPlan = generateStudySchedule({
    state: nextState,
    startDateKey: todayKey,
    days: 7,
    preserveCompleted: true,
    preserveManual: true,
    now,
    boostSourceIds
  });

  const futurePlannedCount = updatedPlan.filter(
    (b) => b.status === "planned" && (b.date > todayKey || (b.date === todayKey && toMinutes(b.endTime) > nowMins))
  ).length;

  return {
    studyPlan: updatedPlan,
    newlyMissed,
    recoveredMinutes,
    rescheduledCount: futurePlannedCount
  };
}

/**
 * One-click "Add to Today's Study Plan" for an assignment or exam.
 */
export function slotTaskIntoToday({ state, task, now = new Date() }) {
  const todayKey = localDateKey(now);
  const nowMins = now.getHours() * 60 + now.getMinutes();
  const existingPlan = state.studyPlan || [];

  const alreadySlotted = existingPlan.find(
    (b) => b.date === todayKey && b.sourceId === task.id && b.status === "planned"
  );
  if (alreadySlotted) {
    return { studyPlan: existingPlan, block: alreadySlotted, alreadyExisted: true };
  }

  const fixedToday = existingPlan.filter((b) => b.date === todayKey && b.status !== "missed");
  const minStart = Math.ceil((nowMins + 5) / 15) * 15;
  let gaps = computeFreeGapsForDate(todayKey, state.timetable, state.settings, fixedToday, minStart);

  let targetDate = todayKey;
  if (!gaps.length) {
    // Allow late evening catch-up slot up to 23:45 if standard study window is full
    const extendedSettings = { ...state.settings, studyWindowEnd: "23:45" };
    gaps = computeFreeGapsForDate(todayKey, state.timetable, extendedSettings, fixedToday, minStart);
  }
  if (!gaps.length) {
    targetDate = addDays(todayKey, 1);
    const fixedTomorrow = existingPlan.filter((b) => b.date === targetDate && b.status !== "missed");
    gaps = computeFreeGapsForDate(targetDate, state.timetable, state.settings, fixedTomorrow, 0);
  }

  const chosen = gaps[0] || {
    startTime: fromMinutes(Math.min(22 * 60, Math.max(9 * 60, minStart))),
    endTime: fromMinutes(Math.min(22 * 60 + 50, Math.max(9 * 60, minStart) + 50)),
    durationMinutes: 50
  };

  const block = {
    id: uid("blk"),
    date: targetDate,
    startTime: chosen.startTime,
    endTime: chosen.endTime,
    durationMinutes: chosen.durationMinutes,
    subjectId: task.subjectId,
    subjectName: task.subjectName,
    title: task.title,
    sourceType: task.type === "midterm" || task.type === "final" || task.type === "quiz" ? "exam" : "assignment",
    sourceId: task.id,
    priorityScore: 120,
    reason: "Added from Assignments & Exams",
    status: "planned"
  };

  const studyPlan = [...existingPlan, block].sort((a, b) => {
    if (a.date !== b.date) return a.date.localeCompare(b.date);
    return toMinutes(a.startTime) - toMinutes(b.startTime);
  });

  return { studyPlan, block, alreadyExisted: false };
}

/**
 * Builds a single chronological list for the "Today" page combining today's classes
 * and study blocks (or top suggested study items if today has no generated blocks yet).
 */
export function buildTodaysUnifiedPlan({ state, now = new Date() }) {
  const todayKey = localDateKey(now);
  const dow = now.getDay();
  const nowMins = now.getHours() * 60 + now.getMinutes();

  const classes = (state.timetable || [])
    .filter((c) => Number(c.dayOfWeek) === dow)
    .map((c) => ({
      entryType: "class",
      id: c.id,
      startTime: c.startTime,
      endTime: c.endTime,
      title: c.subjectName,
      subtitle: `${c.kind || "Lecture"}${c.room ? " · " + c.room : ""}`,
      completed: toMinutes(c.endTime) <= nowMins
    }));

  const studyBlocks = (state.studyPlan || [])
    .filter((b) => b.date === todayKey)
    .map((b) => ({
      entryType: "study",
      id: b.id,
      sourceType: b.sourceType,
      sourceId: b.sourceId,
      startTime: b.startTime,
      endTime: b.endTime,
      title: b.title,
      subtitle: `${b.subjectName} · ${b.durationMinutes}m`,
      status: b.status,
      completed: b.status === "completed"
    }));

  const items = [...classes, ...studyBlocks];

  if (!studyBlocks.length) {
    const priorities = computeTodayPriorities({
      iris: state.iris,
      subjectsMeta: state.subjectsMeta,
      syllabus: state.syllabus,
      tasks: state.tasks,
      catchUpQueue: state.catchUpQueue,
      studyPlan: state.studyPlan,
      threshold: state.threshold,
      now
    }).filter((p) => !p.completedToday).slice(0, 4);

    const minStart = Math.ceil((nowMins + 5) / 15) * 15;
    const gaps = computeFreeGapsForDate(todayKey, state.timetable, state.settings, [], minStart);

    priorities.forEach((p, idx) => {
      const gap = gaps[idx];
      items.push({
        entryType: "suggested",
        id: p.id,
        sourceType: p.sourceType,
        sourceId: p.sourceId,
        subjectId: p.subjectId,
        subjectName: p.subjectName,
        startTime: gap ? gap.startTime : "23:59",
        endTime: gap ? gap.endTime : "",
        timeLabel: gap ? `${gap.startTime}–${gap.endTime}` : "Flexible",
        title: p.title,
        subtitle: `${p.subjectName} · ${p.reasons[0] || `${p.estimatedMinutes}m`}`,
        estimatedMinutes: p.estimatedMinutes,
        completed: false
      });
    });
  }

  return items.sort((a, b) => toMinutes(a.startTime) - toMinutes(b.startTime));
}
