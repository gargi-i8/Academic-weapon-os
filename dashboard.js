import {
  analyseAttendance,
  computeOverallAttendance,
  findMatchingSubject,
  normalizeSubjectName,
  pickSubjectColor,
  subjectMatchKey
} from "./lib/attendance.js";
import { extractUniversalAcademicData } from "./lib/ai_parser.js";
import {
  DAY_NAMES,
  SHORT_DAYS,
  addDays,
  buildTodaysUnifiedPlan,
  daysUntilDate,
  formatCountdown,
  formatDurationUntil,
  formatTime12,
  generateStudySchedule,
  getNextClassInfo,
  localDateKey,
  rebalanceStudySchedule,
  slotTaskIntoToday,
  toMinutes
} from "./lib/scheduler.js";
import {
  DEFAULT_SETTINGS,
  STORAGE_KEYS,
  clearAllDemoData,
  deleteIrisSubject,
  loadWorkspaceState,
  onStorageChanged,
  resolveCatchUpItem,
  saveParsedAcademicData,
  setLocal,
  setSync,
  uid,
  updateSubjectAttendance
} from "./lib/storage.js";
import {
  CANVAS_COLORS,
  STROKE_WIDTHS,
  createCanvasController,
  createChecklistRowElement,
  createNoteRecord,
  deleteNoteRecord,
  filterNotes,
  formatNoteDate,
  insertNotebookChecklist,
  notebookDomToMarkdown,
  notebookDomToPlainText,
  sanitizeNotebookDomNodes,
  saveNoteRecord,
  serializeNotebookElement,
  toggleNotebookBlock,
  toggleNotebookInline,
  toggleNotebookList
} from "./lib/notes.js";

let state = null;
let activeView = "today";
let activePlanTab = "timetable";
let activeTaskFilter = "all";
let activeTaskSubject = "all";
let pendingExtract = null;
let selectedFile = null;
let toastTimer = null;

// My Notes state
let activeNoteId = null;
let notesSearchQuery = "";
let notesSubjectFilter = "all";
let notesTypeFilter = "all";
let notebookSaveTimer = null;
let canvasController = null;
let notesDirty = false;

const simOffsets = new Map();
const expandedCards = new Set();

const VIEW_META = {
  today: {
    title: "Today",
    subtitle: () => "Your daily schedule and what needs attention"
  },
  attendance: {
    title: "Attendance",
    subtitle: () => `Synced with Iris · Target ${state?.threshold || 75}%`
  },
  plan: {
    title: "Plan & Deadlines",
    subtitle: () => "Weekly timetable, assignments, exams & syllabus"
  },
  import: {
    title: "Auto-Extract",
    subtitle: () => "Drop any syllabus, timetable, date sheet, or portal export"
  },
  notes: {
    title: "My Notes",
    subtitle: () => "Distraction-free ruled notebooks & freehand flowchart canvases"
  }
};

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null) continue;
    if (k === "className") node.className = v;
    else if (k === "text") node.textContent = v;
    else if (k === "checked") node.checked = Boolean(v);
    else if (k === "hidden") node.hidden = Boolean(v);
    else if (k === "dataset") Object.assign(node.dataset, v);
    else if (k === "style" && typeof v === "object") Object.assign(node.style, v);
    else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2).toLowerCase(), v);
    else node.setAttribute(k, String(v));
  }
  const arr = Array.isArray(children) ? children : [children];
  for (const ch of arr) {
    if (ch === null || ch === undefined || ch === false) continue;
    node.appendChild(typeof ch === "string" ? document.createTextNode(ch) : ch);
  }
  return node;
}

function showToast(msg) {
  const banner = document.getElementById("toast-banner");
  banner.textContent = msg;
  banner.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    banner.hidden = true;
  }, 4200);
}

function openModal(id) {
  document.getElementById(id).hidden = false;
}

function closeModal(id) {
  document.getElementById(id).hidden = true;
}

function setActiveView(viewName) {
  if (!VIEW_META[viewName]) return;
  flushPendingNotebookSave();
  activeView = viewName;
  document.querySelectorAll(".nav-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.view === viewName);
  });
  document.querySelectorAll(".view").forEach((sec) => {
    const match = sec.id === `view-${viewName}`;
    sec.hidden = !match;
    sec.classList.toggle("active", match);
  });
  document.getElementById("view-title").textContent = VIEW_META[viewName].title;
  document.getElementById("view-subtitle").textContent = VIEW_META[viewName].subtitle();
  if (viewName === "notes" && activeNoteId) {
    const active = (state?.notes || []).find((n) => n.id === activeNoteId);
    if (active?.type === "canvas" && canvasController) {
      requestAnimationFrame(() => canvasController.resize());
    }
  }
}

function setPlanTab(tabName) {
  activePlanTab = tabName;
  document.querySelectorAll("#plan-tabs .tab-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.planTab === tabName);
  });
  document.getElementById("plan-panel-timetable").hidden = tabName !== "timetable";
  document.getElementById("plan-panel-tasks").hidden = tabName !== "tasks";
  document.getElementById("plan-panel-syllabus").hidden = tabName !== "syllabus";
  document.getElementById("plan-timetable-actions").hidden = tabName !== "timetable";
  document.getElementById("plan-tasks-actions").hidden = tabName !== "tasks";
}

function getAllSubjectNames() {
  const names = new Map();
  for (const s of state?.iris?.subjects || []) {
    names.set(normalizeSubjectName(s.name), s.name);
  }
  for (const m of state?.subjectsMeta || []) {
    const label = m.displayName || m.irisName;
    if (label && !names.has(normalizeSubjectName(label))) {
      names.set(normalizeSubjectName(label), label);
    }
  }
  return [...names.values()];
}

function subjectColor(subjectId, subjectName) {
  const meta = state.subjectsMeta.find((m) => m.id === subjectId)
    || findMatchingSubject(subjectName, state.subjectsMeta, state.iris?.subjects || []);
  return meta?.color || pickSubjectColor(subjectName);
}

function updateSubjectSuggestions() {
  const dl = document.getElementById("subject-suggestions");
  dl.innerHTML = "";
  for (const name of getAllSubjectNames()) {
    dl.appendChild(el("option", { value: name }));
  }

  const filterSelect = document.getElementById("task-subject-filter");
  const prev = filterSelect.value;
  filterSelect.innerHTML = "";
  filterSelect.appendChild(el("option", { value: "all", text: "All Subjects" }));
  for (const name of getAllSubjectNames()) {
    filterSelect.appendChild(el("option", { value: normalizeSubjectName(name), text: name }));
  }
  if ([...filterSelect.options].some((o) => o.value === prev)) {
    filterSelect.value = prev;
  }

  // Sync subject options to My Notes filter & selectors
  const populateNoteSelect = (selectEl, firstLabel, firstValue) => {
    const current = selectEl.value;
    selectEl.innerHTML = "";
    selectEl.appendChild(el("option", { value: firstValue, text: firstLabel }));
    for (const name of getAllSubjectNames()) {
      selectEl.appendChild(el("option", { value: name, text: name }));
    }
    if (current && [...selectEl.options].some((o) => o.value === current)) {
      selectEl.value = current;
    } else if (current && current !== firstValue) {
      selectEl.appendChild(el("option", { value: current, text: current }));
      selectEl.value = current;
    }
  };
  populateNoteSelect(document.getElementById("notes-subject-filter"), "All Subjects", "all");
  populateNoteSelect(document.getElementById("nb-subject-select"), "No Subject", "");
  populateNoteSelect(document.getElementById("cv-subject-select"), "No Subject", "");
}

function renderChrome() {
  const theme = state.settings?.theme === "light" ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", theme);

  const hasKey = Boolean(state.settings?.geminiApiKey?.trim());
  const pill = document.getElementById("ai-mode-pill");
  pill.textContent = hasKey ? "Gemini 2.5 Flash" : "Offline Extractor";
  pill.classList.toggle("ai-ready", hasKey);

  document.getElementById("view-subtitle").textContent = VIEW_META[activeView].subtitle();

  const syncMeta = document.getElementById("sidebar-sync-meta");
  const subCount = state.iris?.subjects?.length || 0;
  if (state.irisStatus) {
    syncMeta.textContent = `${subCount} subjects · ${new Date(state.irisStatus.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
  } else if (subCount) {
    syncMeta.textContent = `${subCount} subjects tracked`;
  } else {
    syncMeta.textContent = "Not synced yet";
  }

  // Nav badges
  const riskyCount = (state.iris?.subjects || []).filter((s) => s.level === "bad" || s.level === "warn").length;
  const unresolvedCatchups = state.catchUpQueue.filter((q) => !q.resolved).length;
  const urgentTasks = state.tasks.filter((t) => t.status !== "completed" && daysUntilDate(t.dueDate) <= 7).length;
  const attentionCount = riskyCount + unresolvedCatchups + urgentTasks;

  const setBadge = (id, count) => {
    const b = document.getElementById(id);
    b.hidden = !count;
    b.textContent = String(count);
  };
  setBadge("nav-badge-today", attentionCount);
  setBadge("nav-badge-attendance", riskyCount);
  setBadge("nav-badge-plan", state.tasks.filter((t) => t.status !== "completed").length);
  setBadge("nav-badge-notes", (state.notes || []).length);
}

function renderTodayView() {
  const now = new Date();
  const subjects = state.iris?.subjects || [];
  const overall = computeOverallAttendance(subjects, state.threshold);

  // Top 3 KPIs only
  const attVal = document.getElementById("kpi-attendance-val");
  const attSub = document.getElementById("kpi-attendance-sub");
  if (subjects.length) {
    attVal.textContent = `${overall.pct.toFixed(1)}%`;
    attVal.style.color = overall.level === "bad" ? "var(--bad)" : overall.level === "warn" ? "var(--warn)" : "var(--ok)";
    const risky = overall.bad + overall.warn;
    attSub.textContent = risky
      ? `${risky} near or below ${state.threshold}%`
      : `All ${subjects.length} subjects >= ${state.threshold}%`;
  } else {
    attVal.textContent = "--%";
    attVal.style.color = "var(--text)";
    attSub.textContent = "Sync Iris or add subjects";
  }

  const nextInfo = getNextClassInfo(state.timetable, now);
  const ncVal = document.getElementById("kpi-nextclass-val");
  const ncSub = document.getElementById("kpi-nextclass-sub");
  if (nextInfo.state === "in_progress") {
    ncVal.textContent = "In Class";
    ncSub.textContent = `${nextInfo.slot.subjectName} · ${nextInfo.minutesRemaining}m left`;
  } else if (nextInfo.state === "upcoming_today") {
    ncVal.textContent = formatDurationUntil(nextInfo.minutesUntil);
    ncSub.textContent = `${nextInfo.slot.subjectName} · ${formatTime12(nextInfo.slot.startTime)}`;
  } else if (nextInfo.state === "upcoming_later") {
    ncVal.textContent = formatDurationUntil(nextInfo.minutesUntil);
    ncSub.textContent = `${nextInfo.dayName} ${formatTime12(nextInfo.slot.startTime)} · ${nextInfo.slot.subjectName}`;
  } else {
    ncVal.textContent = "--";
    ncSub.textContent = "Import timetable in Auto-Extract";
  }

  const dueSoon = state.tasks
    .filter((t) => t.status !== "completed" && daysUntilDate(t.dueDate, now) <= 7)
    .sort((a, b) => daysUntilDate(a.dueDate, now) - daysUntilDate(b.dueDate, now));
  document.getElementById("kpi-deadlines-val").textContent = String(dueSoon.length);
  document.getElementById("kpi-deadlines-sub").textContent = dueSoon.length
    ? `${dueSoon[0].title} (${formatCountdown(dueSoon[0].dueDate, now)})`
    : "Nothing due in next 7 days";

  // Left column: Today's Plan (single chronological list)
  document.getElementById("today-date-label").textContent = now.toLocaleDateString(undefined, {
    weekday: "long",
    month: "short",
    day: "numeric"
  });

  const planItems = buildTodaysUnifiedPlan({ state, now });
  const planList = document.getElementById("today-plan-list");
  planList.innerHTML = "";

  if (!planItems.length) {
    planList.appendChild(el("div", {
      className: "empty-state",
      text: "Nothing scheduled today. Drop a syllabus or timetable in Auto-Extract to build your day."
    }));
  } else {
    for (const item of planItems) {
      const rowCls = item.entryType === "class"
        ? "is-class"
        : item.sourceType === "catchup"
          ? "is-catchup"
          : "is-study";

      const row = el("div", { className: `plan-row ${rowCls} ${item.completed ? "done-row" : ""}` });

      if (item.entryType === "class") {
        row.appendChild(el("span", { className: "chip neutral", text: "Class" }));
      } else {
        const cb = el("input", {
          type: "checkbox",
          className: "plan-check",
          checked: item.completed,
          "aria-label": `Mark ${item.title} done`
        });
        cb.addEventListener("change", () => toggleTodayPlanItem(item, cb.checked));
        row.appendChild(cb);
      }

      const timeLabel = item.timeLabel || `${item.startTime}–${item.endTime}`;
      row.appendChild(el("div", { className: "plan-time", text: timeLabel }));
      row.appendChild(el("div", { className: "item-main" }, [
        el("div", { className: `item-title ${item.completed ? "done-text" : ""}`, text: item.title }),
        el("div", { className: "panel-sub", text: item.subtitle })
      ]));
      planList.appendChild(row);
    }
  }

  // Right column: Needs Attention (only risky attendance, active catch-ups, and urgent deadlines)
  const attList = document.getElementById("today-attention-list");
  attList.innerHTML = "";

  const unresolvedCatchUps = state.catchUpQueue.filter((q) => !q.resolved);
  const riskySubjects = subjects
    .map((s) => ({ ...s, r: analyseAttendance(s.attended, s.total, state.threshold) }))
    .filter((s) => s.r.level !== "ok")
    .sort((a, b) => a.r.pct - b.r.pct);

  for (const cu of unresolvedCatchUps) {
    attList.appendChild(el("div", { className: "item-card" }, [
      el("div", { className: "item-main" }, [
        el("div", { className: "item-title", text: `Catch Up: ${cu.subjectName}` }),
        el("div", { className: "panel-sub", text: `${cu.unitTitle} (missed class)` })
      ]),
      el("button", {
        className: "btn btn-sm btn-secondary",
        type: "button",
        text: "Done",
        onClick: async () => {
          await resolveCatchUpItem(cu.id);
          await refreshState();
        }
      })
    ]));
  }

  for (const s of riskySubjects) {
    const msg = s.r.level === "bad"
      ? `Attend next ${s.r.need === Infinity ? "all" : s.r.need} to reach ${state.threshold}%`
      : `Next miss drops to ${s.r.afterMiss.toFixed(1)}%`;
    attList.appendChild(el("div", { className: "item-card" }, [
      el("div", { className: "item-main" }, [
        el("div", { className: "item-title", text: s.name }),
        el("div", { className: "panel-sub", text: `${s.attended}/${s.total} · ${msg}` })
      ]),
      el("span", {
        className: `chip ${s.r.level === "bad" ? "danger" : "warn"}`,
        text: `${s.r.pct.toFixed(1)}%`
      })
    ]));
  }

  for (const task of dueSoon.slice(0, 5)) {
    const diff = daysUntilDate(task.dueDate, now);
    attList.appendChild(el("div", { className: "item-card" }, [
      el("div", { className: "item-main" }, [
        el("div", { className: "item-title", text: task.title }),
        el("div", { className: "panel-sub", text: `${task.subjectName} · ${task.dueDate}` })
      ]),
      el("span", {
        className: `chip ${diff <= 2 ? "danger" : "warn"}`,
        text: formatCountdown(task.dueDate, now)
      })
    ]));
  }

  if (!attList.children.length) {
    attList.appendChild(el("div", {
      className: "empty-state",
      text: `All attendance is safely >= ${state.threshold}% and no deadlines are due within 7 days.`
    }));
  }
}

async function toggleTodayPlanItem(item, checked) {
  if (item.entryType === "study") {
    const next = state.studyPlan.map((b) => (b.id === item.id ? { ...b, status: checked ? "completed" : "planned" } : b));
    await setLocal({ [STORAGE_KEYS.STUDY_PLAN]: next });
  } else if (item.entryType === "suggested" && checked) {
    if (item.sourceType === "catchup") {
      await resolveCatchUpItem(item.sourceId);
    } else if (item.sourceType === "exam" || item.sourceType === "assignment") {
      const nextTasks = state.tasks.map((t) => (t.id === item.sourceId ? { ...t, status: "completed" } : t));
      await setLocal({ [STORAGE_KEYS.TASKS]: nextTasks });
    } else if (item.sourceType === "syllabus") {
      const nextSyl = state.syllabus.map((u) => {
        if (u.id !== item.sourceId) return u;
        const hrs = (Number(u.completedHours) || 0) + (item.estimatedMinutes || 50) / 60;
        const done = hrs >= (Number(u.estimatedHours) || 3);
        return { ...u, completedHours: Number(hrs.toFixed(1)), status: done ? "completed" : "in_progress", needsCatchUp: false };
      });
      await setLocal({ [STORAGE_KEYS.SYLLABUS]: nextSyl });
    }
  }
  await refreshState();
}

function renderAttendanceView() {
  document.getElementById("att-threshold-input").value = state.threshold;
  document.getElementById("attendance-subtitle").textContent = `Synced with Iris · Target ${state.threshold}%`;

  const grid = document.getElementById("attendance-cards-grid");
  grid.innerHTML = "";
  const subjects = state.iris?.subjects || [];

  if (!subjects.length) {
    grid.appendChild(el("div", {
      className: "empty-state",
      text: "No attendance subjects synced yet. Visit your college portal or click '+ Add Subject'."
    }));
    return;
  }

  for (const s of subjects) {
    const key = normalizeSubjectName(s.name);
    const r = analyseAttendance(s.attended, s.total, state.threshold);
    const isExpanded = expandedCards.has(key);
    const sim = simOffsets.get(key) || { dAttend: 0, dMiss: 0 };
    const simR = analyseAttendance(s.attended + sim.dAttend, s.total + sim.dAttend + sim.dMiss, state.threshold);
    const hasSim = sim.dAttend > 0 || sim.dMiss > 0;

    const statusLine = s.total === 0
      ? "No classes recorded yet"
      : r.level === "bad"
        ? `Attend next ${r.need === Infinity ? "all" : r.need} class${r.need > 1 ? "es" : ""} to reach ${state.threshold}%`
        : r.level === "warn"
          ? `1 class from limit — missing drops to ${r.afterMiss.toFixed(1)}%`
          : `Safe to skip ${r.skip} class${r.skip > 1 ? "es" : ""}`;

    const card = el("article", { className: `att-card ${r.level}` }, [
      el("div", { className: "att-top" }, [
        el("div", {}, [
          el("div", { className: "item-title", text: s.name }),
          el("div", { className: "panel-sub", text: `${s.attended} / ${s.total} attended` })
        ]),
        el("div", { className: `att-pct ${r.level}`, text: `${r.pct.toFixed(1)}%` })
      ]),
      el("div", { className: "progress-track" }, [
        el("div", { className: `progress-fill ${r.level}`, style: { width: `${Math.min(100, r.pct)}%` } }),
        el("div", { className: "progress-marker", style: { left: `${Math.min(100, state.threshold)}%` }, title: `Target ${state.threshold}%` })
      ]),
      el("div", { className: "panel-sub", text: statusLine }),
      el("div", { className: "att-actions-row" }, [
        el("div", { className: "btn-row" }, [
          el("button", {
            className: "btn btn-sm btn-secondary",
            type: "button",
            text: "+ Attended",
            onClick: async () => {
              await updateSubjectAttendance({ subjectName: s.name, attended: s.attended + 1, total: s.total + 1, source: "manual" });
              await refreshState();
            }
          }),
          el("button", {
            className: "btn btn-sm btn-danger-ghost",
            type: "button",
            text: "+ Missed",
            onClick: async () => {
              const res = await updateSubjectAttendance({ subjectName: s.name, attended: s.attended, total: s.total + 1, source: "manual" });
              await refreshState();
              if (res.addedCatchUps) showToast(`Logged missed ${s.name} class and flagged topic for catch-up.`);
            }
          })
        ]),
        el("button", {
          className: "btn btn-sm btn-ghost",
          type: "button",
          text: isExpanded ? "Hide" : "More / Simulate",
          onClick: () => {
            if (isExpanded) expandedCards.delete(key);
            else expandedCards.add(key);
            renderAttendanceView();
          }
        })
      ])
    ]);

    if (isExpanded) {
      const simSummary = hasSim
        ? `Projected (+${sim.dAttend} att, +${sim.dMiss} miss): ${simR.pct.toFixed(1)}% (${simR.level === "bad" ? `attend ${simR.need}` : `skip ${simR.skip}`})`
        : "Simulate future classes without saving:";

      card.appendChild(el("div", { className: "att-drawer" }, [
        el("div", { className: "panel-sub", text: simSummary }),
        el("div", { className: "btn-row" }, [
          el("button", {
            className: "btn btn-sm btn-ghost",
            type: "button",
            text: "Sim +Att",
            onClick: () => { simOffsets.set(key, { ...sim, dAttend: sim.dAttend + 1 }); renderAttendanceView(); }
          }),
          el("button", {
            className: "btn btn-sm btn-ghost",
            type: "button",
            text: "Sim +Miss",
            onClick: () => { simOffsets.set(key, { ...sim, dMiss: sim.dMiss + 1 }); renderAttendanceView(); }
          }),
          hasSim
            ? el("button", {
                className: "btn btn-sm btn-ghost",
                type: "button",
                text: "Reset",
                onClick: () => { simOffsets.delete(key); renderAttendanceView(); }
              })
            : null,
          el("button", {
            className: "btn btn-sm btn-ghost",
            type: "button",
            text: "Edit",
            onClick: () => {
              document.getElementById("sub-name-input").value = s.name;
              document.getElementById("sub-attended-input").value = String(s.attended);
              document.getElementById("sub-total-input").value = String(s.total);
              openModal("modal-subject");
            }
          }),
          el("button", {
            className: "btn btn-sm btn-danger-ghost",
            type: "button",
            text: "Remove",
            onClick: async () => {
              await deleteIrisSubject(s.name);
              await refreshState();
            }
          })
        ])
      ]));
    }

    grid.appendChild(card);
  }
}

function renderScheduleView() {
  const weekGrid = document.getElementById("schedule-week-grid");
  weekGrid.innerHTML = "";
  const todayKey = localDateKey();

  for (let d = 0; d < 7; d++) {
    const dKey = addDays(todayKey, d);
    const [y, m, day] = dKey.split("-").map(Number);
    const dateObj = new Date(y, m - 1, day);
    const dow = dateObj.getDay();

    const classes = state.timetable
      .filter((c) => Number(c.dayOfWeek) === dow)
      .map((c) => ({ ...c, entryType: "class" }));

    const studyBlocks = state.studyPlan
      .filter((b) => b.date === dKey)
      .map((b) => ({ ...b, entryType: "study" }));

    const merged = [...classes, ...studyBlocks].sort((a, b) => toMinutes(a.startTime) - toMinutes(b.startTime));

    const col = el("div", { className: `day-col ${d === 0 ? "is-today" : ""}` }, [
      el("div", { className: "day-col-head" }, [
        el("span", { text: d === 0 ? `Today · ${SHORT_DAYS[dow]}` : DAY_NAMES[dow] }),
        el("span", { className: "panel-sub", text: dateObj.toLocaleDateString(undefined, { month: "short", day: "numeric" }) })
      ])
    ]);

    if (!merged.length) {
      col.appendChild(el("div", { className: "empty-state", text: "Open day" }));
    } else {
      for (const item of merged) {
        if (item.entryType === "class") {
          const box = el("div", { className: "sched-item is-class" }, [
            el("div", { className: "sched-item-top" }, [
              el("span", { className: "panel-sub", text: `${item.startTime}–${item.endTime}` }),
              el("span", { className: "chip neutral", text: item.kind || "Lecture" })
            ]),
            el("div", { className: "item-title", text: item.subjectName }),
            item.room ? el("div", { className: "panel-sub", text: item.room }) : null,
            el("div", { className: "sched-hover-actions" }, [
              el("button", {
                className: "btn btn-sm btn-ghost",
                type: "button",
                text: "Remove",
                onClick: async () => {
                  const next = state.timetable.filter((c) => c.id !== item.id);
                  await setLocal({ [STORAGE_KEYS.TIMETABLE]: next });
                  await refreshState();
                }
              })
            ])
          ]);
          box.addEventListener("click", (e) => {
            if (e.target.tagName !== "BUTTON") box.classList.toggle("expanded");
          });
          col.appendChild(box);
        } else {
          const cls = item.status === "missed" ? "is-missed" : "is-study";
          const box = el("div", { className: `sched-item ${cls}` }, [
            el("div", { className: "sched-item-top" }, [
              el("span", { className: "panel-sub", text: `${item.startTime}–${item.endTime}` }),
              item.status === "completed"
                ? el("span", { className: "chip ok", text: "Done" })
                : item.status === "missed"
                  ? el("span", { className: "chip danger", text: "Missed" })
                  : null
            ]),
            el("div", { className: `item-title ${item.status === "completed" ? "done-text" : ""}`, text: item.title }),
            el("div", { className: "panel-sub", text: item.subjectName }),
            el("div", { className: "sched-hover-actions" }, [
              el("button", {
                className: "btn btn-sm btn-secondary",
                type: "button",
                text: item.status === "completed" ? "Undo" : "Done",
                onClick: () => setStudyBlockStatus(item.id, item.status === "completed" ? "planned" : "completed")
              }),
              item.status !== "missed"
                ? el("button", {
                    className: "btn btn-sm btn-danger-ghost",
                    type: "button",
                    text: "Missed",
                    onClick: () => setStudyBlockStatus(item.id, "missed")
                  })
                : null,
              el("button", {
                className: "btn btn-sm btn-ghost",
                type: "button",
                text: "Delete",
                onClick: async () => {
                  const next = state.studyPlan.filter((b) => b.id !== item.id);
                  await setLocal({ [STORAGE_KEYS.STUDY_PLAN]: next });
                  await refreshState();
                }
              })
            ])
          ]);
          box.addEventListener("click", (e) => {
            if (e.target.tagName !== "BUTTON") box.classList.toggle("expanded");
          });
          col.appendChild(box);
        }
      }
    }
    weekGrid.appendChild(col);
  }
}

function renderTasksView() {
  const list = document.getElementById("tasks-list");
  list.innerHTML = "";
  const now = new Date();

  const filtered = state.tasks.filter((t) => {
    if (activeTaskSubject !== "all" && normalizeSubjectName(t.subjectName) !== activeTaskSubject) return false;
    if (activeTaskFilter === "completed") return t.status === "completed";
    if (activeTaskFilter === "exams") return t.status !== "completed" && ["midterm", "final", "quiz"].includes(t.type);
    if (activeTaskFilter === "assignments") return t.status !== "completed" && ["assignment", "lab"].includes(t.type);
    return true;
  }).sort((a, b) => {
    if ((a.status === "completed") !== (b.status === "completed")) return a.status === "completed" ? 1 : -1;
    return daysUntilDate(a.dueDate, now) - daysUntilDate(b.dueDate, now);
  });

  if (!filtered.length) {
    list.appendChild(el("div", { className: "empty-state", text: "No assignments or exams yet." }));
    return;
  }

  for (const task of filtered) {
    const diff = daysUntilDate(task.dueDate, now);
    const dueChipCls = diff <= 1 && task.status !== "completed" ? "danger" : diff <= 5 && task.status !== "completed" ? "warn" : "neutral";
    const cb = el("input", {
      type: "checkbox",
      className: "plan-check",
      checked: task.status === "completed"
    });
    cb.addEventListener("change", async () => {
      const next = state.tasks.map((x) => (x.id === task.id ? { ...x, status: cb.checked ? "completed" : "pending" } : x));
      await setLocal({ [STORAGE_KEYS.TASKS]: next });
      await refreshState();
    });

    list.appendChild(el("div", { className: `item-card ${task.status === "completed" ? "done-row" : ""}` }, [
      cb,
      el("div", { className: "item-main" }, [
        el("div", { className: `item-title ${task.status === "completed" ? "done-text" : ""}`, text: task.title }),
        el("div", { className: "tag-row" }, [
          el("span", { className: "chip neutral", text: task.subjectName }),
          el("span", { className: "chip", text: task.type }),
          el("span", { className: `chip ${dueChipCls}`, text: `${formatCountdown(task.dueDate, now)} (${task.dueDate})` })
        ])
      ]),
      el("div", { className: "btn-row hover-actions" }, [
        task.status !== "completed"
          ? el("button", {
              className: "btn btn-sm btn-secondary",
              type: "button",
              text: task.pinnedToday ? "In Today's Plan" : "Pin to Today",
              onClick: async () => {
                const latest = await loadWorkspaceState();
                const nextTasks = latest.tasks.map((t) => (t.id === task.id ? { ...t, pinnedToday: true } : t));
                const { studyPlan, block } = slotTaskIntoToday({ state: { ...latest, tasks: nextTasks }, task });
                await setLocal({ [STORAGE_KEYS.TASKS]: nextTasks, [STORAGE_KEYS.STUDY_PLAN]: studyPlan });
                await refreshState();
                showToast(`Slotted "${task.title}" (${block.startTime}–${block.endTime}).`);
              }
            })
          : null,
        el("button", {
          className: "btn btn-sm btn-ghost",
          type: "button",
          text: "Delete",
          onClick: async () => {
            const next = state.tasks.filter((x) => x.id !== task.id);
            await setLocal({ [STORAGE_KEYS.TASKS]: next });
            await refreshState();
          }
        })
      ])
    ]));
  }
}

function renderSyllabusView() {
  const container = document.getElementById("saved-syllabus-list");
  container.innerHTML = "";

  if (!state.syllabus.length) {
    container.appendChild(el("div", {
      className: "empty-state",
      text: "No syllabus units saved yet. Drop a syllabus file (.doc, .docx, .pdf, .txt) in Auto-Extract."
    }));
    return;
  }

  const grouped = new Map();
  for (const unit of state.syllabus) {
    const key = unit.subjectName || "General";
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(unit);
  }

  for (const [subName, units] of grouped) {
    units.sort((a, b) => (a.unitNumber || 0) - (b.unitNumber || 0));
    const groupEl = el("div", { className: "syllabus-group" }, [
      el("div", { className: "syllabus-group-head" }, [
        el("span", { className: "dot", style: { backgroundColor: subjectColor(units[0].subjectId, subName) } }),
        el("span", { text: subName })
      ])
    ]);

    const stack = el("div", { className: "list-stack" });
    for (const unit of units) {
      const cb = el("input", {
        type: "checkbox",
        className: "plan-check",
        checked: unit.status === "completed"
      });
      cb.addEventListener("change", async () => {
        const next = state.syllabus.map((u) => (
          u.id === unit.id
            ? { ...u, status: cb.checked ? "completed" : "pending", needsCatchUp: cb.checked ? false : u.needsCatchUp }
            : u
        ));
        await setLocal({ [STORAGE_KEYS.SYLLABUS]: next });
        await refreshState();
      });

      stack.appendChild(el("div", { className: `item-card ${unit.status === "completed" ? "done-row" : ""}` }, [
        cb,
        el("div", { className: "item-main" }, [
          el("div", { className: `item-title ${unit.status === "completed" ? "done-text" : ""}`, text: `Unit ${unit.unitNumber}: ${unit.title}` }),
          el("div", { className: "tag-row" }, [
            unit.needsCatchUp ? el("span", { className: "chip danger", text: "Needs Catch-Up" }) : null,
            el("span", { className: "chip neutral", text: `${unit.estimatedHours}h` }),
            unit.topics?.length ? el("span", { className: "chip neutral", text: unit.topics.slice(0, 4).join(", ") }) : null
          ])
        ]),
        el("button", {
          className: "btn btn-sm btn-ghost hover-actions",
          type: "button",
          text: "Delete",
          onClick: async () => {
            const next = state.syllabus.filter((u) => u.id !== unit.id);
            await setLocal({ [STORAGE_KEYS.SYLLABUS]: next });
            await refreshState();
          }
        })
      ]));
    }
    groupEl.appendChild(stack);
    container.appendChild(groupEl);
  }
}

function renderImportView() {
  const portalEl = document.getElementById("portal-sync-status-text");
  const subCount = state.iris?.subjects?.length || 0;
  const classCount = state.timetable.length;
  const taskCount = state.tasks.length;
  const ps = state.portalSync;

  if (ps || state.irisStatus) {
    const ts = new Date((ps?.ts || state.irisStatus?.ts)).toLocaleString([], {
      month: "short", day: "numeric", hour: "2-digit", minute: "2-digit"
    });
    const hostNote = ps?.host ? ` from ${ps.host}` : "";
    portalEl.textContent = `Portal Synced${hostNote} (${ts}): ${subCount} subjects, ${classCount} classes, ${taskCount} deadlines`;
  } else {
    portalEl.textContent = `Portal Synced: ${subCount} subjects, ${classCount} classes, ${taskCount} deadlines`;
  }

  const hasKey = Boolean(state.settings?.geminiApiKey?.trim());
  document.getElementById("parser-mode-desc").textContent = hasKey
    ? "Gemini 2.5 Flash enabled — supports PDF, DOC, DOCX, Images, Screenshots, CSV, and pasted text."
    : "Offline Extractor active — supports .doc, .docx, .txt, .csv, selectable-text .pdf, and pasted text. Add a Gemini API key in Settings for scanned PDFs & screenshots.";

  renderPreviewChecklist();
}

function renderPreviewChecklist() {
  const box = document.getElementById("parse-preview-box");
  const errBox = document.getElementById("extract-error-box");

  if (!pendingExtract) {
    box.hidden = true;
    errBox.hidden = true;
    return;
  }

  if (!pendingExtract.ok) {
    box.hidden = true;
    errBox.hidden = false;
    errBox.textContent = pendingExtract.summaryNote;
    return;
  }

  errBox.hidden = true;
  box.hidden = false;
  document.getElementById("preview-summary-text").textContent = pendingExtract.summaryNote;

  const list = document.getElementById("preview-checklist");
  list.innerHTML = "";

  // Subjects & units checklist
  pendingExtract.subjects.forEach((sub, sIdx) => {
    const matched = findMatchingSubject(sub.name, state.subjectsMeta, state.iris?.subjects || []);
    sub.units.forEach((u, uIdx) => {
      const cb = el("input", {
        type: "checkbox",
        checked: u._selected !== false
      });
      cb.addEventListener("change", () => {
        pendingExtract.subjects[sIdx].units[uIdx]._selected = cb.checked;
      });
      list.appendChild(el("div", { className: "preview-item" }, [
        cb,
        el("div", { className: "item-main" }, [
          el("div", { className: "item-title", text: `${sub.name} — Unit ${u.unitNumber}: ${u.title}` }),
          el("div", {
            className: "panel-sub",
            text: `${u.topics.slice(0, 5).join(", ") || "Syllabus unit"} · ${u.estimatedHours}h${matched ? " · Matched to Iris" : ""}`
          })
        ])
      ]));
    });
  });

  // Timetable checklist
  pendingExtract.timetable.forEach((slot, idx) => {
    const cb = el("input", {
      type: "checkbox",
      checked: slot._selected !== false
    });
    cb.addEventListener("change", () => {
      pendingExtract.timetable[idx]._selected = cb.checked;
    });
    list.appendChild(el("div", { className: "preview-item" }, [
      cb,
      el("div", { className: "item-main" }, [
        el("div", { className: "item-title", text: `Class: ${SHORT_DAYS[slot.dayOfWeek]} ${slot.startTime}–${slot.endTime} · ${slot.subjectName}` }),
        el("div", { className: "panel-sub", text: `${slot.kind}${slot.room ? " · " + slot.room : ""}` })
      ])
    ]));
  });

  // Deadlines checklist
  pendingExtract.tasks.forEach((task, idx) => {
    const cb = el("input", {
      type: "checkbox",
      checked: task._selected !== false
    });
    cb.addEventListener("change", () => {
      pendingExtract.tasks[idx]._selected = cb.checked;
    });
    list.appendChild(el("div", { className: "preview-item" }, [
      cb,
      el("div", { className: "item-main" }, [
        el("div", { className: "item-title", text: `Deadline (${task.type}): ${task.title}` }),
        el("div", { className: "panel-sub", text: `${task.subjectName} · Due ${task.dueDate || "TBD"}` })
      ])
    ]));
  });
}

async function setStudyBlockStatus(blockId, status) {
  const next = state.studyPlan.map((b) => (b.id === blockId ? { ...b, status } : b));
  await setLocal({ [STORAGE_KEYS.STUDY_PLAN]: next });
  await refreshState();
}

async function handleGenerateSchedule() {
  const latest = await loadWorkspaceState();
  const nextPlan = generateStudySchedule({ state: latest });
  await setLocal({ [STORAGE_KEYS.STUDY_PLAN]: nextPlan });
  await refreshState();
  showToast("Study blocks generated in open timetable gaps.");
}

async function handleRebalanceSchedule() {
  const latest = await loadWorkspaceState();
  const res = rebalanceStudySchedule({ state: latest });
  await setLocal({ [STORAGE_KEYS.STUDY_PLAN]: res.studyPlan });
  await refreshState();
  const msg = res.recoveredMinutes
    ? `Rebalanced ${res.rescheduledCount} upcoming blocks (${res.recoveredMinutes} min rescheduled).`
    : `Schedule updated (${res.rescheduledCount} upcoming blocks).`;
  const bar = document.getElementById("rebalance-summary-bar");
  bar.textContent = msg;
  bar.hidden = false;
  showToast(msg);
}

async function runUniversalExtract() {
  const pastedText = document.getElementById("universal-text-input").value;
  const btn = document.getElementById("extract-universal-btn");
  const prev = btn.textContent;
  btn.disabled = true;
  btn.textContent = "Extracting...";

  try {
    pendingExtract = await extractUniversalAcademicData({
      apiKey: state.settings?.geminiApiKey || "",
      file: selectedFile,
      pastedText,
      existingSubjectNames: getAllSubjectNames()
    });
    renderPreviewChecklist();
  } finally {
    btn.disabled = false;
    btn.textContent = prev;
  }
}

function populateSettingsModal() {
  document.getElementById("setting-api-key").value = state.settings?.geminiApiKey || "";
  document.getElementById("setting-threshold").value = String(state.threshold || 75);
  document.getElementById("setting-daily-hours").value = String(state.settings?.dailyStudyHoursGoal || 4);
  document.getElementById("setting-win-start").value = state.settings?.studyWindowStart || "07:30";
  document.getElementById("setting-win-end").value = state.settings?.studyWindowEnd || "22:30";
  document.getElementById("setting-block-mins").value = String(state.settings?.blockMinutes || 50);
  document.getElementById("setting-theme").value = state.settings?.theme || "dark";
  document.getElementById("api-key-test-status").textContent = "Optional — needed only for scanned PDFs and image screenshots.";
}

async function testGeminiApiKey() {
  const key = document.getElementById("setting-api-key").value.trim();
  const statusEl = document.getElementById("api-key-test-status");
  if (!key) {
    statusEl.textContent = "Enter an API key first.";
    return;
  }
  statusEl.textContent = "Testing connection...";
  try {
    const res = await fetch(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "Reply OK" }] }] })
      }
    );
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      statusEl.textContent = `Key test failed (${res.status}): ${txt.slice(0, 100)}`;
      return;
    }
    statusEl.textContent = "Gemini 2.5 Flash API key verified.";
  } catch (err) {
    statusEl.textContent = `Connection error: ${err.message}`;
  }
}

let refreshPromise = null;
let needsAnotherRefresh = false;

async function refreshState() {
  if (refreshPromise) {
    needsAnotherRefresh = true;
    return refreshPromise;
  }
  refreshPromise = (async () => {
    do {
      needsAnotherRefresh = false;
      state = await loadWorkspaceState();
      updateSubjectSuggestions();
      renderChrome();
      renderTodayView();
      renderAttendanceView();
      renderScheduleView();
      renderTasksView();
      renderSyllabusView();
      renderImportView();
      renderNotesList();
      syncActiveNoteWorkspaceIfNeeded();
    } while (needsAnotherRefresh);
  })();
  try {
    await refreshPromise;
  } finally {
    refreshPromise = null;
  }
}

function bindEvents() {
  document.querySelectorAll(".nav-btn").forEach((btn) => {
    btn.addEventListener("click", () => setActiveView(btn.dataset.view));
  });

  document.querySelectorAll("#plan-tabs .tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => setPlanTab(btn.dataset.planTab));
  });

  document.getElementById("kpi-attendance-card").addEventListener("click", () => setActiveView("attendance"));
  document.getElementById("kpi-nextclass-card").addEventListener("click", () => { setActiveView("plan"); setPlanTab("timetable"); });
  document.getElementById("kpi-deadlines-card").addEventListener("click", () => { setActiveView("plan"); setPlanTab("tasks"); });
  document.getElementById("iris-sync-card").addEventListener("click", () => setActiveView("attendance"));

  document.getElementById("sched-generate-btn").addEventListener("click", handleGenerateSchedule);
  document.getElementById("sched-rebalance-btn").addEventListener("click", handleRebalanceSchedule);

  // Modals
  document.querySelectorAll("[data-close-modal]").forEach((btn) => {
    btn.addEventListener("click", () => closeModal(btn.dataset.closeModal));
  });
  document.querySelectorAll(".modal-backdrop").forEach((backdrop) => {
    backdrop.addEventListener("click", (e) => {
      if (e.target === backdrop) backdrop.hidden = true;
    });
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") document.querySelectorAll(".modal-backdrop").forEach((m) => { m.hidden = true; });
  });

  const openSettings = () => { populateSettingsModal(); openModal("modal-settings"); };
  document.getElementById("open-settings-btn").addEventListener("click", openSettings);
  document.getElementById("import-settings-btn").addEventListener("click", openSettings);
  document.getElementById("toggle-key-vis-btn").addEventListener("click", () => {
    const input = document.getElementById("setting-api-key");
    const btn = document.getElementById("toggle-key-vis-btn");
    input.type = input.type === "password" ? "text" : "password";
    btn.textContent = input.type === "password" ? "Show" : "Hide";
  });
  document.getElementById("test-api-key-btn").addEventListener("click", testGeminiApiKey);

  document.getElementById("settings-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const nextThreshold = Math.min(100, Math.max(1, parseInt(document.getElementById("setting-threshold").value, 10) || 75));
    const nextSettings = {
      ...DEFAULT_SETTINGS,
      geminiApiKey: document.getElementById("setting-api-key").value.trim(),
      dailyStudyHoursGoal: Math.min(14, Math.max(1, parseFloat(document.getElementById("setting-daily-hours").value) || 4)),
      studyWindowStart: document.getElementById("setting-win-start").value || "07:30",
      studyWindowEnd: document.getElementById("setting-win-end").value || "22:30",
      blockMinutes: Math.min(120, Math.max(25, parseInt(document.getElementById("setting-block-mins").value, 10) || 50)),
      breakMinutes: 10,
      theme: document.getElementById("setting-theme").value === "light" ? "light" : "dark"
    };
    await Promise.all([
      setSync({ threshold: nextThreshold }),
      setLocal({ [STORAGE_KEYS.SETTINGS]: nextSettings })
    ]);
    closeModal("modal-settings");
    await refreshState();
    showToast("Settings saved.");
  });

  document.getElementById("export-data-btn").addEventListener("click", () => {
    const blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `academic-weapon-os-${localDateKey()}.json`;
    a.click();
    URL.revokeObjectURL(url);
  });

  document.getElementById("clear-aw-data-btn").addEventListener("click", async () => {
    await setLocal({
      [STORAGE_KEYS.TIMETABLE]: [],
      [STORAGE_KEYS.SYLLABUS]: [],
      [STORAGE_KEYS.TASKS]: [],
      [STORAGE_KEYS.STUDY_PLAN]: [],
      [STORAGE_KEYS.CATCHUP_QUEUE]: []
    });
    closeModal("modal-settings");
    await refreshState();
    showToast("Reset plan data (Iris attendance preserved).");
  });

  document.getElementById("clear-demo-btn").addEventListener("click", async () => {
    const removed = await clearAllDemoData();
    await refreshState();
    showToast(
      removed > 0
        ? `Removed ${removed} demo items while keeping real Iris attendance.`
        : "No demo items found. Real Iris attendance & imported files are clean."
    );
  });

  document.getElementById("att-threshold-input").addEventListener("change", async (e) => {
    const val = parseInt(e.target.value, 10);
    if (val >= 1 && val <= 100) {
      await setSync({ threshold: val });
      await refreshState();
      showToast(`Target attendance set to ${val}%.`);
    }
  });

  document.getElementById("open-add-subject-btn").addEventListener("click", () => {
    document.getElementById("sub-name-input").value = "";
    document.getElementById("sub-attended-input").value = "0";
    document.getElementById("sub-total-input").value = "0";
    openModal("modal-subject");
  });

  document.getElementById("subject-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const subjectName = document.getElementById("sub-name-input").value.trim();
    const attended = parseInt(document.getElementById("sub-attended-input").value, 10) || 0;
    const total = parseInt(document.getElementById("sub-total-input").value, 10) || 0;
    if (!subjectName) return;
    await updateSubjectAttendance({ subjectName, attended, total: Math.max(attended, total), source: "manual" });
    closeModal("modal-subject");
    await refreshState();
    showToast(`Saved ${subjectName}.`);
  });

  document.getElementById("open-add-task-btn").addEventListener("click", () => {
    document.getElementById("task-title-input").value = "";
    document.getElementById("task-subject-input").value = getAllSubjectNames()[0] || "";
    document.getElementById("task-due-input").value = addDays(localDateKey(), 3);
    openModal("modal-task");
  });

  document.getElementById("task-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const title = document.getElementById("task-title-input").value.trim();
    const subjectName = document.getElementById("task-subject-input").value.trim();
    if (!title || !subjectName) return;
    const matched = findMatchingSubject(subjectName, state.subjectsMeta, state.iris?.subjects || []);
    const newTask = {
      id: uid("task"),
      subjectId: matched?.id || ("sub-" + subjectMatchKey(subjectName)),
      subjectName: matched?.displayName || subjectName,
      title,
      type: document.getElementById("task-type-input").value,
      dueDate: document.getElementById("task-due-input").value || localDateKey(),
      priority: document.getElementById("task-priority-input").value,
      estimatedHours: parseFloat(document.getElementById("task-hours-input").value) || 2,
      status: "pending",
      pinnedToday: false
    };
    await setLocal({ [STORAGE_KEYS.TASKS]: [newTask, ...state.tasks] });
    closeModal("modal-task");
    await refreshState();
  });

  document.querySelectorAll("#task-type-filters .filter-chip").forEach((btn) => {
    btn.addEventListener("click", () => {
      activeTaskFilter = btn.dataset.filter;
      document.querySelectorAll("#task-type-filters .filter-chip").forEach((b) => b.classList.toggle("active", b === btn));
      renderTasksView();
    });
  });
  document.getElementById("task-subject-filter").addEventListener("change", (e) => {
    activeTaskSubject = e.target.value;
    renderTasksView();
  });

  document.getElementById("sched-add-class-btn").addEventListener("click", () => {
    document.getElementById("cls-subject-input").value = getAllSubjectNames()[0] || "";
    openModal("modal-class");
  });
  document.getElementById("class-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const subjectName = document.getElementById("cls-subject-input").value.trim();
    if (!subjectName) return;
    const matched = findMatchingSubject(subjectName, state.subjectsMeta, state.iris?.subjects || []);
    const newSlot = {
      id: uid("slot"),
      subjectId: matched?.id || ("sub-" + subjectMatchKey(subjectName)),
      subjectName: matched?.displayName || subjectName,
      dayOfWeek: parseInt(document.getElementById("cls-day-input").value, 10),
      startTime: document.getElementById("cls-start-input").value || "09:00",
      endTime: document.getElementById("cls-end-input").value || "10:00",
      room: document.getElementById("cls-room-input").value.trim(),
      kind: document.getElementById("cls-kind-input").value
    };
    await setLocal({ [STORAGE_KEYS.TIMETABLE]: [...state.timetable, newSlot] });
    closeModal("modal-class");
    await refreshState();
  });

  document.getElementById("sched-add-block-btn").addEventListener("click", () => {
    document.getElementById("blk-title-input").value = "";
    document.getElementById("blk-subject-input").value = getAllSubjectNames()[0] || "";
    document.getElementById("blk-date-input").value = localDateKey();
    openModal("modal-block");
  });
  document.getElementById("block-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const title = document.getElementById("blk-title-input").value.trim();
    const subjectName = document.getElementById("blk-subject-input").value.trim();
    const date = document.getElementById("blk-date-input").value || localDateKey();
    const startTime = document.getElementById("blk-start-input").value || "17:00";
    const endTime = document.getElementById("blk-end-input").value || "18:00";
    if (!title || !subjectName) return;
    const durationMinutes = Math.max(15, toMinutes(endTime) - toMinutes(startTime));
    const matched = findMatchingSubject(subjectName, state.subjectsMeta, state.iris?.subjects || []);
    const newBlock = {
      id: uid("blk"),
      date,
      startTime,
      endTime,
      durationMinutes,
      subjectId: matched?.id || ("sub-" + subjectMatchKey(subjectName)),
      subjectName: matched?.displayName || subjectName,
      title,
      sourceType: "manual",
      priorityScore: 100,
      reason: "Manual block",
      status: "planned"
    };
    await setLocal({ [STORAGE_KEYS.STUDY_PLAN]: [...state.studyPlan, newBlock] });
    closeModal("modal-block");
    await refreshState();
  });

  // Universal Dropzone
  const dz = document.getElementById("universal-dropzone");
  const fileInput = document.getElementById("universal-file-input");
  const fileLabel = document.getElementById("universal-file-label");
  const selectFile = (file) => {
    selectedFile = file || null;
    fileLabel.textContent = file
      ? `Selected: ${file.name} (${Math.max(1, Math.round(file.size / 1024))} KB)`
      : "Supports .doc, .docx, .pdf, .png, .jpg, .txt, .csv";
  };
  fileInput.addEventListener("change", () => selectFile(fileInput.files?.[0]));
  dz.addEventListener("dragover", (e) => { e.preventDefault(); dz.classList.add("dragover"); });
  dz.addEventListener("dragleave", () => dz.classList.remove("dragover"));
  dz.addEventListener("drop", (e) => {
    e.preventDefault();
    dz.classList.remove("dragover");
    selectFile(e.dataTransfer?.files?.[0]);
  });

  document.getElementById("clear-import-input-btn").addEventListener("click", () => {
    fileInput.value = "";
    selectFile(null);
    document.getElementById("universal-text-input").value = "";
    pendingExtract = null;
    renderPreviewChecklist();
  });

  document.getElementById("extract-universal-btn").addEventListener("click", runUniversalExtract);

  document.getElementById("commit-parsed-btn").addEventListener("click", async () => {
    if (!pendingExtract || !pendingExtract.ok) return;
    const selectedPayload = {
      subjects: pendingExtract.subjects
        .map((s) => ({ ...s, units: s.units.filter((u) => u._selected !== false) }))
        .filter((s) => s.units.length > 0),
      timetable: pendingExtract.timetable.filter((t) => t._selected !== false),
      tasks: pendingExtract.tasks.filter((t) => t._selected !== false)
    };
    const replace = document.getElementById("replace-existing-check").checked;
    const res = await saveParsedAcademicData(selectedPayload, {
      replaceSyllabus: replace && selectedPayload.subjects.length > 0,
      replaceTimetable: replace && selectedPayload.timetable.length > 0
    });
    const latest = await loadWorkspaceState();
    if (latest.timetable.length || latest.syllabus.length || latest.tasks.length) {
      const nextPlan = generateStudySchedule({ state: latest });
      await setLocal({ [STORAGE_KEYS.STUDY_PLAN]: nextPlan });
    }
    pendingExtract = null;
    selectedFile = null;
    fileInput.value = "";
    fileLabel.textContent = "Supports .doc, .docx, .pdf, .png, .jpg, .txt, .csv";
    document.getElementById("universal-text-input").value = "";
    await refreshState();
    setActiveView("plan");
    showToast(`Saved ${res.addedUnits} syllabus units, ${res.addedSlots} classes, and ${res.addedTasks} deadlines.`);
  });

  bindNotesEvents();
}

// --- MY NOTES MODULE ---
let isSavingNoteLocally = false;

function setNoteSaveStatus(type, text) {
  const pill = document.getElementById(type === "canvas" ? "cv-save-status" : "nb-save-status");
  if (pill) pill.textContent = text;
}

function updateNotePaperMirrors(note) {
  document.getElementById("nb-paper-title-mirror").textContent = note.title || "Untitled Note";
  const parts = [];
  if (note.subjectName) parts.push(note.subjectName);
  parts.push(formatNoteDate(note.updatedAt || note.createdAt));
  document.getElementById("nb-paper-meta-mirror").textContent = parts.join(" · ");
}

function renderNotesList() {
  const listEl = document.getElementById("notes-list");
  listEl.innerHTML = "";
  const filtered = filterNotes(state?.notes || [], {
    query: notesSearchQuery,
    subjectName: notesSubjectFilter,
    type: notesTypeFilter
  });

  if (!filtered.length) {
    listEl.appendChild(el("div", {
      className: "empty-state",
      text: (state?.notes || []).length ? "No notes match your filter." : "No notes yet. Click + New to start."
    }));
    return;
  }

  for (const n of filtered) {
    const isActive = n.id === activeNoteId;
    const itemBtn = el("button", {
      className: `note-list-item ${isActive ? "active" : ""}`,
      type: "button",
      onClick: () => openNoteById(n.id)
    }, [
      el("div", { className: "item-main" }, [
        el("div", { className: "item-title", text: n.title || "Untitled" }),
        el("div", { className: "tag-row" }, [
          el("span", { className: "chip neutral", text: n.type === "canvas" ? "Canvas" : "Notebook" }),
          n.subjectName ? el("span", { className: "chip", text: n.subjectName }) : null
        ])
      ]),
      el("span", { className: "panel-sub", text: formatNoteDate(n.updatedAt) })
    ]);
    listEl.appendChild(itemBtn);
  }
}

function showNotesMode(mode) {
  document.getElementById("notes-launcher").hidden = mode !== "launcher";
  document.getElementById("notebook-workspace").hidden = mode !== "notebook";
  document.getElementById("canvas-workspace").hidden = mode !== "canvas";
}

function syncActiveNoteWorkspaceIfNeeded() {
  if (!activeNoteId) {
    showNotesMode("launcher");
    return;
  }
  const found = (state?.notes || []).find((n) => n.id === activeNoteId);
  if (!found) {
    activeNoteId = null;
    showNotesMode("launcher");
  }
}

function openNoteById(noteId) {
  flushPendingNotebookSave();
  const note = (state?.notes || []).find((n) => n.id === noteId);
  if (!note) {
    activeNoteId = null;
    showNotesMode("launcher");
    renderNotesList();
    return;
  }
  activeNoteId = note.id;
  renderNotesList();

  if (note.type === "notebook") {
    showNotesMode("notebook");
    document.getElementById("nb-title-input").value = note.title || "";
    const subSel = document.getElementById("nb-subject-select");
    if (note.subjectName && ![...subSel.options].some((o) => o.value === note.subjectName)) {
      subSel.appendChild(el("option", { value: note.subjectName, text: note.subjectName }));
    }
    subSel.value = note.subjectName || "";
    document.getElementById("nb-date-stamp").textContent = formatNoteDate(note.updatedAt || note.createdAt);

    const paperTheme = note.paperTheme === "dark" ? "dark" : "cream";
    document.getElementById("nb-paper").setAttribute("data-paper", paperTheme);
    document.getElementById("nb-theme-btn").textContent = paperTheme === "dark" ? "Cream Paper" : "Dark Paper";

    const editor = document.getElementById("nb-editor");
    editor.innerHTML = "";
    editor.appendChild(sanitizeNotebookDomNodes(note.contentHtml || ""));
    updateNotePaperMirrors(note);
    setNoteSaveStatus("notebook", "Saved");
  } else {
    showNotesMode("canvas");
    document.getElementById("cv-title-input").value = note.title || "";
    const subSel = document.getElementById("cv-subject-select");
    if (note.subjectName && ![...subSel.options].some((o) => o.value === note.subjectName)) {
      subSel.appendChild(el("option", { value: note.subjectName, text: note.subjectName }));
    }
    subSel.value = note.subjectName || "";
    const bg = note.canvasBg || "dotted";
    document.getElementById("cv-bg-select").value = bg;
    setNoteSaveStatus("canvas", "Saved");
    if (canvasController) {
      canvasController.load({ elements: note.elements || [], canvasBg: bg });
      document.getElementById("cv-undo-btn").disabled = true;
      document.getElementById("cv-redo-btn").disabled = true;
      requestAnimationFrame(() => canvasController.resize());
    }
  }
}

async function persistNoteLocally(updatedNote) {
  isSavingNoteLocally = true;
  try {
    const saved = await saveNoteRecord(updatedNote);
    if (!state.notes) state.notes = [];
    const idx = state.notes.findIndex((n) => n.id === saved.id);
    if (idx >= 0) state.notes[idx] = saved;
    else state.notes.unshift(saved);
    state.notes.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    renderNotesList();
    const badge = document.getElementById("nav-badge-notes");
    badge.hidden = !state.notes.length;
    badge.textContent = String(state.notes.length);
    return saved;
  } finally {
    setTimeout(() => { isSavingNoteLocally = false; }, 60);
  }
}

async function saveActiveNotebookNow() {
  if (!activeNoteId) return;
  const note = (state?.notes || []).find((n) => n.id === activeNoteId && n.type === "notebook");
  if (!note) return;
  const editor = document.getElementById("nb-editor");
  const title = document.getElementById("nb-title-input").value.trim() || "Untitled Note";
  const subjectName = document.getElementById("nb-subject-select").value;
  const paperTheme = document.getElementById("nb-paper").getAttribute("data-paper") === "dark" ? "dark" : "cream";
  const contentHtml = serializeNotebookElement(editor);
  const plainText = notebookDomToPlainText(editor);

  const nextNote = {
    ...note,
    title,
    subjectName,
    paperTheme,
    contentHtml,
    plainText
  };
  notesDirty = false;
  updateNotePaperMirrors(nextNote);
  await persistNoteLocally(nextNote);
  setNoteSaveStatus("notebook", "Saved");
}

function scheduleNotebookSave() {
  notesDirty = true;
  setNoteSaveStatus("notebook", "Saving...");
  clearTimeout(notebookSaveTimer);
  notebookSaveTimer = setTimeout(() => {
    saveActiveNotebookNow();
  }, 320);
}

function flushPendingNotebookSave() {
  if (notebookSaveTimer) {
    clearTimeout(notebookSaveTimer);
    notebookSaveTimer = null;
  }
  if (notesDirty && activeNoteId) {
    saveActiveNotebookNow();
  }
}

async function createAndOpenNote(type) {
  flushPendingNotebookSave();
  const defaultSub = notesSubjectFilter !== "all" ? notesSubjectFilter : "";
  const record = createNoteRecord({ type, subjectName: defaultSub });
  if (!state.notes) state.notes = [];
  state.notes.unshift(record);
  openNoteById(record.id);
  if (type === "notebook") {
    document.getElementById("nb-editor").focus();
  }
  await persistNoteLocally(record);
}

async function deleteActiveNote() {
  if (!activeNoteId) return;
  const targetId = activeNoteId;
  clearTimeout(notebookSaveTimer);
  notesDirty = false;
  activeNoteId = null;
  isSavingNoteLocally = true;
  try {
    state.notes = await deleteNoteRecord(targetId);
    renderNotesList();
    showNotesMode("launcher");
    const badge = document.getElementById("nav-badge-notes");
    badge.hidden = !state.notes.length;
    badge.textContent = String(state.notes.length);
    showToast("Note deleted.");
  } finally {
    setTimeout(() => { isSavingNoteLocally = false; }, 60);
  }
}

function downloadTextFile(filename, content, mime = "text/plain") {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function bindNotesEvents() {
  const shell = document.getElementById("notes-shell");
  const drawer = document.getElementById("notes-drawer");
  const collapsedBar = document.getElementById("notes-collapsed-bar");

  document.getElementById("notes-collapse-btn").addEventListener("click", () => {
    shell.classList.add("drawer-collapsed");
    drawer.hidden = true;
    collapsedBar.hidden = false;
    if (canvasController) requestAnimationFrame(() => canvasController.resize());
  });
  document.getElementById("notes-expand-btn").addEventListener("click", () => {
    shell.classList.remove("drawer-collapsed");
    drawer.hidden = false;
    collapsedBar.hidden = true;
    if (canvasController) requestAnimationFrame(() => canvasController.resize());
  });

  const openLauncher = () => {
    flushPendingNotebookSave();
    activeNoteId = null;
    renderNotesList();
    showNotesMode("launcher");
  };
  document.getElementById("notes-new-btn").addEventListener("click", openLauncher);
  document.getElementById("notes-collapsed-new-btn").addEventListener("click", openLauncher);
  document.getElementById("launch-notebook-btn").addEventListener("click", () => createAndOpenNote("notebook"));
  document.getElementById("launch-canvas-btn").addEventListener("click", () => createAndOpenNote("canvas"));

  document.getElementById("notes-search-input").addEventListener("input", (e) => {
    notesSearchQuery = e.target.value;
    renderNotesList();
  });
  document.getElementById("notes-subject-filter").addEventListener("change", (e) => {
    notesSubjectFilter = e.target.value;
    renderNotesList();
  });
  document.getElementById("notes-type-filter").addEventListener("change", (e) => {
    notesTypeFilter = e.target.value;
    renderNotesList();
  });

  // Classic Notebook Events
  const nbEditor = document.getElementById("nb-editor");
  document.getElementById("nb-title-input").addEventListener("input", () => {
    document.getElementById("nb-paper-title-mirror").textContent =
      document.getElementById("nb-title-input").value.trim() || "Untitled Note";
    scheduleNotebookSave();
  });
  document.getElementById("nb-subject-select").addEventListener("change", () => saveActiveNotebookNow());
  document.getElementById("nb-theme-btn").addEventListener("click", () => {
    const paper = document.getElementById("nb-paper");
    const next = paper.getAttribute("data-paper") === "dark" ? "cream" : "dark";
    paper.setAttribute("data-paper", next);
    document.getElementById("nb-theme-btn").textContent = next === "dark" ? "Cream Paper" : "Dark Paper";
    saveActiveNotebookNow();
  });

  document.getElementById("nb-toolbar").addEventListener("mousedown", (e) => {
    // Keep text selection alive when clicking toolbar buttons
    if (e.target.closest("button")) e.preventDefault();
  });
  document.getElementById("nb-toolbar").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-nb-fmt]");
    if (!btn) return;
    const fmt = btn.dataset.nbFmt;
    if (fmt === "h1") toggleNotebookBlock(nbEditor, "H1");
    else if (fmt === "h2") toggleNotebookBlock(nbEditor, "H2");
    else if (fmt === "bold") toggleNotebookInline(nbEditor, "STRONG");
    else if (fmt === "italic") toggleNotebookInline(nbEditor, "EM");
    else if (fmt === "highlight") toggleNotebookInline(nbEditor, "MARK");
    else if (fmt === "list") toggleNotebookList(nbEditor);
    else if (fmt === "check") insertNotebookChecklist(nbEditor);
    else if (fmt === "code") toggleNotebookBlock(nbEditor, "PRE");
    scheduleNotebookSave();
  });

  nbEditor.addEventListener("input", scheduleNotebookSave);
  nbEditor.addEventListener("change", (e) => {
    if (e.target.classList.contains("nb-checkbox")) {
      const row = e.target.closest(".nb-check-row");
      if (row) row.classList.toggle("nb-checked", e.target.checked);
      saveActiveNotebookNow();
    }
  });
  nbEditor.addEventListener("paste", (e) => {
    e.preventDefault();
    const text = e.clipboardData?.getData("text/plain") || "";
    const sel = document.getSelection();
    if (!sel || !sel.rangeCount) return;
    const range = sel.getRangeAt(0);
    range.deleteContents();
    const textNode = document.createTextNode(text);
    range.insertNode(textNode);
    range.setStartAfter(textNode);
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
    scheduleNotebookSave();
  });
  nbEditor.addEventListener("keydown", (e) => {
    const sel = document.getSelection();
    const anchor = sel?.anchorNode;
    const checkRow = anchor?.nodeType === 3 ? anchor.parentElement?.closest(".nb-check-row") : anchor?.closest?.(".nb-check-row");
    if (e.key === "Enter" && checkRow) {
      e.preventDefault();
      const textSpan = checkRow.querySelector(".nb-check-text");
      if (!textSpan || !textSpan.textContent.trim()) {
        const plainDiv = document.createElement("div");
        plainDiv.appendChild(document.createElement("br"));
        checkRow.replaceWith(plainDiv);
        const r = document.createRange();
        r.setStart(plainDiv, 0);
        r.collapse(true);
        sel.removeAllRanges();
        sel.addRange(r);
      } else {
        const nextRow = createChecklistRowElement("", false);
        checkRow.insertAdjacentElement("afterend", nextRow);
        const targetSpan = nextRow.querySelector(".nb-check-text");
        const r = document.createRange();
        r.selectNodeContents(targetSpan);
        r.collapse(false);
        sel.removeAllRanges();
        sel.addRange(r);
      }
      scheduleNotebookSave();
      return;
    }

    const codeBlock = anchor?.nodeType === 3 ? anchor.parentElement?.closest("pre.nb-code") : anchor?.closest?.("pre.nb-code");
    if (e.key === "Tab" && codeBlock && sel?.rangeCount) {
      e.preventDefault();
      const range = sel.getRangeAt(0);
      const spaces = document.createTextNode("  ");
      range.insertNode(spaces);
      range.setStartAfter(spaces);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
      scheduleNotebookSave();
    }
  });

  document.getElementById("nb-export-md-btn").addEventListener("click", () => {
    const title = document.getElementById("nb-title-input").value.trim() || "note";
    const md = `# ${title}\n\n${notebookDomToMarkdown(nbEditor)}\n`;
    downloadTextFile(`${title.toLowerCase().replace(/[^a-z0-9]+/gi, "-")}.md`, md, "text/markdown");
  });
  document.getElementById("nb-export-txt-btn").addEventListener("click", () => {
    const title = document.getElementById("nb-title-input").value.trim() || "note";
    const txt = `${title}\n\n${notebookDomToPlainText(nbEditor)}\n`;
    downloadTextFile(`${title.toLowerCase().replace(/[^a-z0-9]+/gi, "-")}.txt`, txt, "text/plain");
  });
  document.getElementById("nb-print-btn").addEventListener("click", () => window.print());
  document.getElementById("nb-delete-btn").addEventListener("click", deleteActiveNote);

  // Freehand Canvas Events
  canvasController = createCanvasController({
    canvas: document.getElementById("notes-canvas"),
    stageEl: document.getElementById("canvas-stage"),
    onMutate: async ({ elements, canvasBg, canUndo, canRedo }) => {
      document.getElementById("cv-undo-btn").disabled = !canUndo;
      document.getElementById("cv-redo-btn").disabled = !canRedo;
      if (!activeNoteId) return;
      const note = (state?.notes || []).find((n) => n.id === activeNoteId && n.type === "canvas");
      if (!note) return;
      setNoteSaveStatus("canvas", "Saving...");
      await persistNoteLocally({
        ...note,
        title: document.getElementById("cv-title-input").value.trim() || "Untitled Sketch",
        subjectName: document.getElementById("cv-subject-select").value,
        canvasBg,
        elements
      });
      setNoteSaveStatus("canvas", "Saved");
    }
  });

  const colorsGroup = document.getElementById("cv-colors-group");
  CANVAS_COLORS.forEach((c, idx) => {
    const dot = el("button", {
      className: `cv-color-dot ${idx === 0 ? "active" : ""}`,
      type: "button",
      title: c.label,
      style: { backgroundColor: c.value },
      dataset: { color: c.value }
    });
    dot.addEventListener("click", () => {
      colorsGroup.querySelectorAll(".cv-color-dot").forEach((d) => d.classList.remove("active"));
      dot.classList.add("active");
      canvasController.setColor(c.value);
    });
    colorsGroup.appendChild(dot);
  });

  const widthsGroup = document.getElementById("cv-widths-group");
  STROKE_WIDTHS.forEach((w, idx) => {
    const btn = el("button", {
      className: `cv-width-btn ${idx === 1 ? "active" : ""}`,
      type: "button",
      title: `${w}px`
    }, [
      el("span", {
        className: "cv-width-dot",
        style: { width: `${Math.min(14, Math.max(4, w + 2))}px`, height: `${Math.min(14, Math.max(4, w + 2))}px` }
      })
    ]);
    btn.addEventListener("click", () => {
      widthsGroup.querySelectorAll(".cv-width-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      canvasController.setWidth(w);
    });
    widthsGroup.appendChild(btn);
  });

  document.getElementById("canvas-toolbar").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-cv-tool]");
    if (!btn) return;
    document.querySelectorAll("#canvas-toolbar [data-cv-tool]").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    canvasController.setTool(btn.dataset.cvTool);
  });

  let cvTitleTimer = null;
  const saveCanvasMeta = async () => {
    if (!activeNoteId) return;
    const note = (state?.notes || []).find((n) => n.id === activeNoteId && n.type === "canvas");
    if (!note) return;
    const snap = canvasController.getState();
    await persistNoteLocally({
      ...note,
      title: document.getElementById("cv-title-input").value.trim() || "Untitled Sketch",
      subjectName: document.getElementById("cv-subject-select").value,
      canvasBg: snap.canvasBg,
      elements: snap.elements
    });
    setNoteSaveStatus("canvas", "Saved");
  };
  document.getElementById("cv-title-input").addEventListener("input", () => {
    setNoteSaveStatus("canvas", "Saving...");
    clearTimeout(cvTitleTimer);
    cvTitleTimer = setTimeout(saveCanvasMeta, 320);
  });
  document.getElementById("cv-subject-select").addEventListener("change", saveCanvasMeta);
  document.getElementById("cv-bg-select").addEventListener("change", (e) => {
    canvasController.setBg(e.target.value);
  });
  document.getElementById("cv-undo-btn").addEventListener("click", () => canvasController.undo());
  document.getElementById("cv-redo-btn").addEventListener("click", () => canvasController.redo());
  document.getElementById("cv-clear-btn").addEventListener("click", () => canvasController.clear());
  document.getElementById("cv-delete-btn").addEventListener("click", deleteActiveNote);
  document.getElementById("cv-export-btn").addEventListener("click", () => {
    const title = document.getElementById("cv-title-input").value.trim() || "sketch";
    const a = document.createElement("a");
    a.href = canvasController.exportPngDataUrl();
    a.download = `${title.toLowerCase().replace(/[^a-z0-9]+/gi, "-")}.png`;
    a.click();
  });

  // Canvas keyboard shortcuts (Cmd/Ctrl+Z undo, Cmd/Ctrl+Shift+Z redo, Delete/Backspace selected)
  document.addEventListener("keydown", (e) => {
    if (activeView !== "notes" || document.getElementById("canvas-workspace").hidden) return;
    const tag = document.activeElement?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;

    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") {
      e.preventDefault();
      if (e.shiftKey) canvasController.redo();
      else canvasController.undo();
    } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "y") {
      e.preventDefault();
      canvasController.redo();
    } else if (e.key === "Backspace" || e.key === "Delete") {
      if (canvasController.deleteSelected()) e.preventDefault();
    }
  });

  window.addEventListener("beforeunload", flushPendingNotebookSave);
}

async function init() {
  bindEvents();
  await refreshState();

  onStorageChanged((changes) => {
    if (isSavingNoteLocally && Object.keys(changes).length === 1 && changes[STORAGE_KEYS.NOTES]) {
      return;
    }
    if (Object.keys(changes).length) refreshState();
  });

  setInterval(() => {
    if (state) renderTodayView();
  }, 60000);
}

init();
