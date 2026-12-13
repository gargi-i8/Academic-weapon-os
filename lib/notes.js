// Modular "My Notes" engine: CRUD persistence (aw_notes), XSS-safe ruled notebook formatting
// & Markdown/text export, and HiDPI Pointer-Events vector canvas with flowchart shapes.

import { normalizeSubjectName } from "./attendance.js";
import { STORAGE_KEYS, getLocal, setLocal, uid } from "./storage.js";

export const CANVAS_COLORS = [
  { id: "ink", label: "Ink", value: "#111827" },
  { id: "white", label: "Chalk", value: "#f8fafc" },
  { id: "indigo", label: "Indigo", value: "#4f46e5" },
  { id: "emerald", label: "Emerald", value: "#10b981" },
  { id: "amber", label: "Amber", value: "#f59e0b" },
  { id: "rose", label: "Rose", value: "#ef4444" },
  { id: "cyan", label: "Cyan", value: "#06b6d4" }
];

export const STROKE_WIDTHS = [2, 4, 7, 12];

export function createNoteRecord({
  type = "notebook",
  title = "",
  subjectName = "",
  paperTheme = "cream",
  canvasBg = "dotted"
} = {}) {
  const now = Date.now();
  const isCanvas = type === "canvas";
  return {
    id: uid("note"),
    type: isCanvas ? "canvas" : "notebook",
    title: title.trim() || (isCanvas ? "Untitled Sketch" : "Untitled Note"),
    subjectName: subjectName.trim(),
    createdAt: now,
    updatedAt: now,
    ...(isCanvas
      ? { canvasBg, elements: [] }
      : { paperTheme, contentHtml: "", plainText: "" })
  };
}

export async function loadNotes() {
  const data = await getLocal({ [STORAGE_KEYS.NOTES]: [] });
  const list = Array.isArray(data[STORAGE_KEYS.NOTES]) ? data[STORAGE_KEYS.NOTES] : [];
  return list.slice().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

export async function saveNoteRecord(note) {
  const existing = await loadNotes();
  const updated = { ...note, updatedAt: Date.now() };
  const idx = existing.findIndex((n) => n.id === updated.id);
  if (idx >= 0) existing[idx] = updated;
  else existing.unshift(updated);
  await setLocal({ [STORAGE_KEYS.NOTES]: existing });
  return updated;
}

export async function deleteNoteRecord(noteId) {
  const existing = await loadNotes();
  const next = existing.filter((n) => n.id !== noteId);
  await setLocal({ [STORAGE_KEYS.NOTES]: next });
  return next;
}

export function filterNotes(notes = [], { query = "", subjectName = "all", type = "all" } = {}) {
  const q = query.trim().toLowerCase();
  const normSub = subjectName === "all" ? "" : normalizeSubjectName(subjectName);
  return notes.filter((n) => {
    if (type !== "all" && n.type !== type) return false;
    if (normSub && normalizeSubjectName(n.subjectName) !== normSub) return false;
    if (q) {
      const hay = `${n.title || ""} ${n.subjectName || ""} ${n.plainText || ""}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

export function formatNoteDate(ts) {
  if (!ts) return "";
  return new Date(ts).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric"
  });
}

// --- Strict Whitelist Sanitizer & DOM Builder for Classic Notebook ---
const ALLOWED_TAGS = new Set([
  "H1", "H2", "P", "DIV", "BR", "STRONG", "B", "EM", "I", "MARK",
  "UL", "OL", "LI", "PRE", "CODE", "SPAN", "INPUT"
]);

const ALLOWED_CLASSES = new Set(["nb-check-row", "nb-checked", "nb-checkbox", "nb-check-text", "nb-code"]);

export function sanitizeNotebookDomNodes(html, doc = document) {
  const frag = doc.createDocumentFragment();
  if (!html || typeof html !== "string") return frag;

  const parsed = new DOMParser().parseFromString(html, "text/html");

  const copySafe = (srcNode) => {
    if (srcNode.nodeType === 3) {
      return doc.createTextNode(srcNode.textContent || "");
    }
    if (srcNode.nodeType !== 1) return null;

    const tag = srcNode.tagName.toUpperCase();
    if (!ALLOWED_TAGS.has(tag)) {
      const wrap = doc.createDocumentFragment();
      srcNode.childNodes.forEach((ch) => {
        const safe = copySafe(ch);
        if (safe) wrap.appendChild(safe);
      });
      return wrap;
    }

    const out = doc.createElement(tag.toLowerCase());
    const safeCls = [...srcNode.classList].filter((c) => ALLOWED_CLASSES.has(c));
    if (safeCls.length) out.className = safeCls.join(" ");

    if (tag === "INPUT") {
      if ((srcNode.getAttribute("type") || "").toLowerCase() !== "checkbox") return null;
      out.type = "checkbox";
      out.className = "nb-checkbox";
      out.setAttribute("contenteditable", "false");
      if (srcNode.hasAttribute("checked")) {
        out.checked = true;
        out.setAttribute("checked", "");
      }
      return out;
    }

    srcNode.childNodes.forEach((ch) => {
      const safe = copySafe(ch);
      if (safe) out.appendChild(safe);
    });
    return out;
  };

  parsed.body.childNodes.forEach((ch) => {
    const safe = copySafe(ch);
    if (safe) frag.appendChild(safe);
  });
  return frag;
}

export function serializeNotebookElement(editorEl) {
  // Sync checkbox DOM `.checked` state onto HTML `checked` attribute before serializing.
  editorEl.querySelectorAll("input.nb-checkbox").forEach((cb) => {
    if (cb.checked) cb.setAttribute("checked", "");
    else cb.removeAttribute("checked");
    const row = cb.closest(".nb-check-row");
    if (row) row.classList.toggle("nb-checked", cb.checked);
  });
  return editorEl.innerHTML;
}

function inlineNodeToMarkdown(node) {
  if (node.nodeType === 3) return node.textContent || "";
  if (node.nodeType !== 1) return "";
  const tag = node.tagName.toUpperCase();
  const inner = [...node.childNodes].map(inlineNodeToMarkdown).join("");
  if (tag === "BR") return "\n";
  if (tag === "STRONG" || tag === "B") return `**${inner}**`;
  if (tag === "EM" || tag === "I") return `*${inner}*`;
  if (tag === "MARK") return `==${inner}==`;
  if (tag === "CODE" && node.parentElement?.tagName.toUpperCase() !== "PRE") return `\`${inner}\``;
  return inner;
}

export function notebookDomToMarkdown(editorEl) {
  const lines = [];
  editorEl.childNodes.forEach((node) => {
    if (node.nodeType === 3) {
      const t = node.textContent.trim();
      if (t) lines.push(t);
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = node.tagName.toUpperCase();

    if (tag === "H1") {
      lines.push(`# ${inlineNodeToMarkdown(node).trim()}`);
    } else if (tag === "H2") {
      lines.push(`## ${inlineNodeToMarkdown(node).trim()}`);
    } else if (tag === "UL" || tag === "OL") {
      node.querySelectorAll("li").forEach((li, idx) => {
        const prefix = tag === "OL" ? `${idx + 1}.` : "-";
        lines.push(`${prefix} ${inlineNodeToMarkdown(li).trim()}`);
      });
    } else if (tag === "PRE") {
      lines.push("```");
      lines.push(node.textContent || "");
      lines.push("```");
    } else if (node.classList.contains("nb-check-row")) {
      const cb = node.querySelector("input[type='checkbox']");
      const text = node.querySelector(".nb-check-text")?.textContent || node.textContent || "";
      lines.push(`- [${cb?.checked ? "x" : " "}] ${text.trim()}`);
    } else {
      const txt = inlineNodeToMarkdown(node).trim();
      if (txt) lines.push(txt);
    }
  });
  return lines.join("\n\n").trim();
}

export function notebookDomToPlainText(editorEl) {
  const lines = [];
  editorEl.childNodes.forEach((node) => {
    if (node.nodeType === 3) {
      const t = node.textContent.trim();
      if (t) lines.push(t);
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = node.tagName.toUpperCase();
    if (tag === "UL" || tag === "OL") {
      node.querySelectorAll("li").forEach((li) => lines.push(`• ${li.textContent.trim()}`));
    } else if (node.classList.contains("nb-check-row")) {
      const cb = node.querySelector("input[type='checkbox']");
      const text = node.querySelector(".nb-check-text")?.textContent || node.textContent || "";
      lines.push(`[${cb?.checked ? "x" : " "}] ${text.trim()}`);
    } else {
      const t = (node.textContent || "").trim();
      if (t) lines.push(t);
    }
  });
  return lines.join("\n").trim();
}

// --- Classic Notebook Formatting Operations (Selection/Range API, zero execCommand) ---
function findEnclosingBlock(node, editorEl) {
  let cur = node?.nodeType === 3 ? node.parentElement : node;
  while (cur && cur !== editorEl) {
    if (cur.parentElement === editorEl) return cur;
    cur = cur.parentElement;
  }
  return null;
}

function placeCaretAtEnd(target, doc = document) {
  const sel = doc.getSelection();
  if (!sel) return;
  const range = doc.createRange();
  range.selectNodeContents(target);
  range.collapse(false);
  sel.removeAllRanges();
  sel.addRange(range);
}

export function toggleNotebookInline(editorEl, tagName) {
  const doc = editorEl.ownerDocument;
  const sel = doc.getSelection();
  if (!sel || !sel.rangeCount) return;
  const range = sel.getRangeAt(0);
  if (!editorEl.contains(range.commonAncestorContainer)) return;

  const upper = tagName.toUpperCase();
  let ancestor = range.commonAncestorContainer.nodeType === 3
    ? range.commonAncestorContainer.parentElement
    : range.commonAncestorContainer;

  while (ancestor && ancestor !== editorEl) {
    if (ancestor.tagName.toUpperCase() === upper) {
      const parent = ancestor.parentNode;
      const frag = doc.createDocumentFragment();
      while (ancestor.firstChild) frag.appendChild(ancestor.firstChild);
      parent.replaceChild(frag, ancestor);
      return;
    }
    ancestor = ancestor.parentElement;
  }

  if (range.collapsed) return;
  const wrapper = doc.createElement(tagName.toLowerCase());
  try {
    range.surroundContents(wrapper);
  } catch {
    const extracted = range.extractContents();
    wrapper.appendChild(extracted);
    range.insertNode(wrapper);
  }
  sel.removeAllRanges();
  const nextRange = doc.createRange();
  nextRange.selectNodeContents(wrapper);
  sel.addRange(nextRange);
}

export function toggleNotebookBlock(editorEl, targetTag) {
  const doc = editorEl.ownerDocument;
  const sel = doc.getSelection();
  if (!sel || !sel.rangeCount) {
    editorEl.focus();
    const el = doc.createElement(targetTag.toLowerCase());
    if (targetTag.toUpperCase() === "PRE") el.className = "nb-code";
    el.appendChild(doc.createElement("br"));
    editorEl.appendChild(el);
    placeCaretAtEnd(el, doc);
    return;
  }

  const range = sel.getRangeAt(0);
  if (!editorEl.contains(range.commonAncestorContainer)) return;
  const block = findEnclosingBlock(range.commonAncestorContainer, editorEl);
  const upper = targetTag.toUpperCase();

  if (!block) {
    const newBlock = doc.createElement(upper === "PRE" ? "pre" : targetTag.toLowerCase());
    if (upper === "PRE") newBlock.className = "nb-code";
    newBlock.textContent = sel.toString() || "";
    if (!newBlock.textContent) newBlock.appendChild(doc.createElement("br"));
    range.deleteContents();
    range.insertNode(newBlock);
    placeCaretAtEnd(newBlock, doc);
    return;
  }

  const nextTag = block.tagName.toUpperCase() === upper ? "DIV" : upper;
  const replacement = doc.createElement(nextTag.toLowerCase());
  if (nextTag === "PRE") {
    replacement.className = "nb-code";
    replacement.textContent = block.textContent || "";
  } else {
    while (block.firstChild) replacement.appendChild(block.firstChild);
  }
  if (!replacement.childNodes.length) replacement.appendChild(doc.createElement("br"));
  block.replaceWith(replacement);
  placeCaretAtEnd(replacement, doc);
}

export function toggleNotebookList(editorEl) {
  const doc = editorEl.ownerDocument;
  const sel = doc.getSelection();
  if (!sel || !sel.rangeCount || !editorEl.contains(sel.anchorNode)) {
    const ul = doc.createElement("ul");
    const li = doc.createElement("li");
    li.appendChild(doc.createElement("br"));
    ul.appendChild(li);
    editorEl.appendChild(ul);
    placeCaretAtEnd(li, doc);
    return;
  }

  const block = findEnclosingBlock(sel.anchorNode, editorEl);
  if (block && block.tagName.toUpperCase() === "UL") {
    const li = sel.anchorNode.nodeType === 3 ? sel.anchorNode.parentElement.closest("li") : sel.anchorNode.closest("li");
    const div = doc.createElement("div");
    div.textContent = li ? li.textContent : block.textContent;
    if (li && block.children.length > 1) {
      li.remove();
      block.insertAdjacentElement("afterend", div);
    } else {
      block.replaceWith(div);
    }
    placeCaretAtEnd(div, doc);
    return;
  }

  const ul = doc.createElement("ul");
  const li = doc.createElement("li");
  if (block) {
    while (block.firstChild) li.appendChild(block.firstChild);
    if (!li.childNodes.length) li.appendChild(doc.createElement("br"));
    ul.appendChild(li);
    block.replaceWith(ul);
  } else {
    li.appendChild(doc.createElement("br"));
    ul.appendChild(li);
    editorEl.appendChild(ul);
  }
  placeCaretAtEnd(li, doc);
}

export function createChecklistRowElement(text = "", checked = false, doc = document) {
  const row = doc.createElement("div");
  row.className = "nb-check-row" + (checked ? " nb-checked" : "");
  const cb = doc.createElement("input");
  cb.type = "checkbox";
  cb.className = "nb-checkbox";
  cb.setAttribute("contenteditable", "false");
  cb.checked = checked;
  if (checked) cb.setAttribute("checked", "");
  const span = doc.createElement("span");
  span.className = "nb-check-text";
  if (text) span.textContent = text;
  else span.appendChild(doc.createElement("br"));
  row.append(cb, span);
  return row;
}

export function insertNotebookChecklist(editorEl) {
  const doc = editorEl.ownerDocument;
  const sel = doc.getSelection();
  const block = sel && sel.rangeCount && editorEl.contains(sel.anchorNode)
    ? findEnclosingBlock(sel.anchorNode, editorEl)
    : null;

  if (block && block.classList.contains("nb-check-row")) {
    const txt = block.querySelector(".nb-check-text")?.textContent || "";
    const div = doc.createElement("div");
    div.textContent = txt;
    if (!div.textContent) div.appendChild(doc.createElement("br"));
    block.replaceWith(div);
    placeCaretAtEnd(div, doc);
    return;
  }

  const row = createChecklistRowElement(block ? block.textContent.trim() : "", false, doc);
  if (block) block.replaceWith(row);
  else editorEl.appendChild(row);
  placeCaretAtEnd(row.querySelector(".nb-check-text"), doc);
}

// --- Vector Geometry & Hit Testing for Freehand Canvas ---
export function distancePointToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

export function getElementBounds(elem) {
  if (elem.kind === "stroke") {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const p of elem.points || []) {
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }
    const pad = Math.max(6, (elem.width || 3) / 2);
    return { x1: minX - pad, y1: minY - pad, x2: maxX + pad, y2: maxY + pad };
  }
  if (elem.kind === "shape") {
    const x1 = Math.min(elem.x1, elem.x2);
    const x2 = Math.max(elem.x1, elem.x2);
    const y1 = Math.min(elem.y1, elem.y2);
    const y2 = Math.max(elem.y1, elem.y2);
    return { x1: x1 - 4, y1: y1 - 4, x2: x2 + 4, y2: y2 + 4 };
  }
  if (elem.kind === "text") {
    const lines = String(elem.text || "").split("\n");
    const maxLen = Math.max(4, ...lines.map((l) => l.length));
    const fontSize = elem.fontSize || 16;
    const w = maxLen * fontSize * 0.62 + 12;
    const h = lines.length * (fontSize * 1.35) + 8;
    return { x1: elem.x - 4, y1: elem.y - 4, x2: elem.x + w, y2: elem.y + h };
  }
  return { x1: 0, y1: 0, x2: 0, y2: 0 };
}

export function hitTestElement(elem, px, py, tolerance = 10) {
  if (elem.kind === "stroke") {
    const pts = elem.points || [];
    const tol = Math.max(tolerance, (elem.width || 4) / 2 + 5);
    if (pts.length === 1) return Math.hypot(px - pts[0].x, py - pts[0].y) <= tol;
    for (let i = 0; i < pts.length - 1; i++) {
      if (distancePointToSegment(px, py, pts[i].x, pts[i].y, pts[i + 1].x, pts[i + 1].y) <= tol) {
        return true;
      }
    }
    return false;
  }
  if (elem.kind === "shape") {
    if (elem.shape === "line" || elem.shape === "arrow") {
      return distancePointToSegment(px, py, elem.x1, elem.y1, elem.x2, elem.y2) <= Math.max(tolerance, (elem.width || 3) + 6);
    }
    const b = getElementBounds(elem);
    return px >= b.x1 - tolerance && px <= b.x2 + tolerance && py >= b.y1 - tolerance && py <= b.y2 + tolerance;
  }
  if (elem.kind === "text") {
    const b = getElementBounds(elem);
    return px >= b.x1 - tolerance && px <= b.x2 + tolerance && py >= b.y1 - tolerance && py <= b.y2 + tolerance;
  }
  return false;
}

export function translateElement(elem, dx, dy) {
  if (elem.kind === "stroke") {
    return { ...elem, points: elem.points.map((p) => ({ x: p.x + dx, y: p.y + dy })) };
  }
  if (elem.kind === "shape") {
    return { ...elem, x1: elem.x1 + dx, y1: elem.y1 + dy, x2: elem.x2 + dx, y2: elem.y2 + dy };
  }
  if (elem.kind === "text") {
    return { ...elem, x: elem.x + dx, y: elem.y + dy };
  }
  return elem;
}

// --- Canvas Rendering & Interactive Controller ---
function renderBackground(ctx, width, height, bgMode) {
  if (bgMode === "dark") {
    ctx.fillStyle = "#111827";
    ctx.fillRect(0, 0, width, height);
    return;
  }
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, width, height);
  if (bgMode === "dotted") {
    ctx.fillStyle = "#cbd5e1";
    const step = 24;
    for (let x = step; x < width; x += step) {
      for (let y = step; y < height; y += step) {
        ctx.beginPath();
        ctx.arc(x, y, 1.15, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }
}

function drawRoundedRect(ctx, x, y, w, h, r) {
  const rad = Math.min(r, Math.abs(w) / 2, Math.abs(h) / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
  ctx.lineTo(x + w, y + h - rad);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
  ctx.lineTo(x + rad, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
  ctx.lineTo(x, y + rad);
  ctx.quadraticCurveTo(x, y, x + rad, y);
  ctx.closePath();
}

function drawElement(ctx, elem, bgMode) {
  ctx.save();
  // Keep default dark ink readable on dark canvas and white chalk readable on white canvas
  let strokeCol = elem.color || "#111827";
  if (bgMode === "dark" && strokeCol.toLowerCase() === "#111827") strokeCol = "#f8fafc";
  if (bgMode !== "dark" && strokeCol.toLowerCase() === "#f8fafc") strokeCol = "#111827";

  if (elem.kind === "stroke") {
    const pts = elem.points || [];
    if (!pts.length) { ctx.restore(); return; }
    ctx.globalAlpha = elem.tool === "highlighter" ? (elem.alpha || 0.32) : 1;
    ctx.strokeStyle = strokeCol;
    ctx.fillStyle = strokeCol;
    ctx.lineWidth = elem.width || 3;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";

    if (pts.length === 1) {
      ctx.beginPath();
      ctx.arc(pts[0].x, pts[0].y, (elem.width || 3) / 2, 0, Math.PI * 2);
      ctx.fill();
    } else if (pts.length === 2) {
      ctx.beginPath();
      ctx.moveTo(pts[0].x, pts[0].y);
      ctx.lineTo(pts[1].x, pts[1].y);
      ctx.stroke();
    } else {
      ctx.beginPath();
      ctx.moveTo(pts[0].x, pts[0].y);
      for (let i = 1; i < pts.length - 1; i++) {
        const midX = (pts[i].x + pts[i + 1].x) / 2;
        const midY = (pts[i].y + pts[i + 1].y) / 2;
        ctx.quadraticCurveTo(pts[i].x, pts[i].y, midX, midY);
      }
      const last = pts[pts.length - 1];
      ctx.lineTo(last.x, last.y);
      ctx.stroke();
    }
  } else if (elem.kind === "shape") {
    ctx.strokeStyle = strokeCol;
    ctx.fillStyle = strokeCol;
    ctx.lineWidth = elem.width || 3;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";

    const x = Math.min(elem.x1, elem.x2);
    const y = Math.min(elem.y1, elem.y2);
    const w = Math.abs(elem.x2 - elem.x1);
    const h = Math.abs(elem.y2 - elem.y1);

    if (elem.shape === "rect") {
      drawRoundedRect(ctx, x, y, w, h, 8);
      ctx.save();
      ctx.globalAlpha = 0.06;
      ctx.fill();
      ctx.restore();
      ctx.stroke();
    } else if (elem.shape === "diamond") {
      const cx = x + w / 2;
      const cy = y + h / 2;
      ctx.beginPath();
      ctx.moveTo(cx, y);
      ctx.lineTo(x + w, cy);
      ctx.lineTo(cx, y + h);
      ctx.lineTo(x, cy);
      ctx.closePath();
      ctx.save();
      ctx.globalAlpha = 0.06;
      ctx.fill();
      ctx.restore();
      ctx.stroke();
    } else if (elem.shape === "ellipse") {
      ctx.beginPath();
      ctx.ellipse(x + w / 2, y + h / 2, Math.max(2, w / 2), Math.max(2, h / 2), 0, 0, Math.PI * 2);
      ctx.save();
      ctx.globalAlpha = 0.06;
      ctx.fill();
      ctx.restore();
      ctx.stroke();
    } else if (elem.shape === "line") {
      ctx.beginPath();
      ctx.moveTo(elem.x1, elem.y1);
      ctx.lineTo(elem.x2, elem.y2);
      ctx.stroke();
    } else if (elem.shape === "arrow") {
      ctx.beginPath();
      ctx.moveTo(elem.x1, elem.y1);
      ctx.lineTo(elem.x2, elem.y2);
      ctx.stroke();
      const angle = Math.atan2(elem.y2 - elem.y1, elem.x2 - elem.x1);
      const headLen = Math.max(11, (elem.width || 3) * 3.4);
      ctx.beginPath();
      ctx.moveTo(elem.x2, elem.y2);
      ctx.lineTo(elem.x2 - headLen * Math.cos(angle - Math.PI / 6), elem.y2 - headLen * Math.sin(angle - Math.PI / 6));
      ctx.lineTo(elem.x2 - headLen * Math.cos(angle + Math.PI / 6), elem.y2 - headLen * Math.sin(angle + Math.PI / 6));
      ctx.closePath();
      ctx.fill();
    }
  } else if (elem.kind === "text") {
    const fontSize = elem.fontSize || 16;
    ctx.fillStyle = strokeCol;
    ctx.font = `600 ${fontSize}px system-ui, -apple-system, "Segoe UI", sans-serif`;
    ctx.textBaseline = "top";
    const lines = String(elem.text || "").split("\n");
    lines.forEach((line, idx) => {
      ctx.fillText(line, elem.x, elem.y + idx * (fontSize * 1.35));
    });
  }
  ctx.restore();
}

export function createCanvasController({ canvas, stageEl, onMutate }) {
  const ctx = canvas.getContext("2d");
  let elements = [];
  let bgMode = "dotted";
  let activeTool = "pen";
  let activeColor = "#111827";
  let activeWidth = 4;
  let undoStack = [];
  let redoStack = [];
  let selectedId = null;
  let draftElement = null;
  let dragState = null;
  let activeTextEditor = null;
  let logicalW = 900;
  let logicalH = 580;

  function cloneElements(list) {
    return JSON.parse(JSON.stringify(list));
  }

  function pushHistory() {
    undoStack.push(cloneElements(elements));
    if (undoStack.length > 50) undoStack.shift();
    redoStack = [];
  }

  function resizeBackingStore() {
    const rect = stageEl.getBoundingClientRect();
    logicalW = Math.max(480, Math.floor(rect.width));
    logicalH = Math.max(540, Math.floor(rect.height));
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.floor(logicalW * dpr);
    canvas.height = Math.floor(logicalH * dpr);
    canvas.style.width = `${logicalW}px`;
    canvas.style.height = `${logicalH}px`;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    render();
  }

  function render() {
    const dpr = window.devicePixelRatio || 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    renderBackground(ctx, logicalW, logicalH, bgMode);
    for (const elItem of elements) drawElement(ctx, elItem, bgMode);
    if (draftElement) drawElement(ctx, draftElement, bgMode);

    if (selectedId && activeTool === "select") {
      const sel = elements.find((e) => e.id === selectedId);
      if (sel) {
        const b = getElementBounds(sel);
        ctx.save();
        ctx.strokeStyle = "#6366f1";
        ctx.lineWidth = 1.5;
        ctx.setLineDash([5, 4]);
        ctx.strokeRect(b.x1 - 4, b.y1 - 4, b.x2 - b.x1 + 8, b.y2 - b.y1 + 8);
        ctx.restore();
      }
    }
  }

  function commitChange() {
    render();
    onMutate?.({ elements: cloneElements(elements), canvasBg: bgMode, canUndo: undoStack.length > 0, canRedo: redoStack.length > 0 });
  }

  function canvasCoords(e) {
    const r = canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  function closeTextEditor(commit = true) {
    if (!activeTextEditor) return;
    const { box, x, y, editingId } = activeTextEditor;
    const text = box.value.trim();
    box.remove();
    activeTextEditor = null;

    if (commit && text) {
      pushHistory();
      if (editingId) {
        elements = elements.map((elItem) => (elItem.id === editingId ? { ...elItem, text } : elItem));
      } else {
        elements.push({
          id: uid("txt"),
          kind: "text",
          x,
          y,
          text,
          color: activeColor,
          fontSize: Math.max(14, Math.min(26, 12 + activeWidth))
        });
      }
      commitChange();
    } else {
      render();
    }
  }

  function openFloatingTextBox(x, y, existingElem = null) {
    closeTextEditor(true);
    const box = document.createElement("textarea");
    box.className = "canvas-floating-text";
    box.rows = 2;
    box.placeholder = "Type label...";
    box.value = existingElem ? existingElem.text : "";
    box.style.left = `${Math.max(8, Math.min(logicalW - 180, x))}px`;
    box.style.top = `${Math.max(8, Math.min(logicalH - 60, y))}px`;
    box.style.color = bgMode === "dark" && activeColor === "#111827"
      ? "#f8fafc"
      : bgMode !== "dark" && activeColor === "#f8fafc"
        ? "#111827"
        : (existingElem?.color || activeColor);

    stageEl.appendChild(box);
    activeTextEditor = { box, x, y, editingId: existingElem?.id || null };
    setTimeout(() => box.focus(), 0);

    box.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        closeTextEditor(false);
      } else if (ev.key === "Enter" && !ev.shiftKey) {
        ev.preventDefault();
        closeTextEditor(true);
      }
    });
    box.addEventListener("blur", () => closeTextEditor(true));
  }

  function eraseAt(pt) {
    const before = elements.length;
    elements = elements.filter((elItem) => !hitTestElement(elItem, pt.x, pt.y, 12));
    if (elements.length !== before) {
      render();
      return true;
    }
    return false;
  }

  function onPointerDown(e) {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    if (activeTextEditor) {
      closeTextEditor(true);
      return;
    }
    const pt = canvasCoords(e);
    canvas.setPointerCapture(e.pointerId);

    if (activeTool === "text") {
      openFloatingTextBox(pt.x, pt.y);
      return;
    }

    if (activeTool === "select") {
      const hit = [...elements].reverse().find((elItem) => hitTestElement(elItem, pt.x, pt.y, 10));
      selectedId = hit ? hit.id : null;
      if (hit) {
        dragState = {
          mode: "move",
          targetId: hit.id,
          startX: pt.x,
          startY: pt.y,
          lastX: pt.x,
          lastY: pt.y,
          moved: false,
          snapshot: cloneElements(elements)
        };
      }
      render();
      return;
    }

    if (activeTool === "eraser") {
      dragState = { mode: "erase", snapshot: cloneElements(elements), erasedAny: eraseAt(pt) };
      return;
    }

    if (activeTool === "pen" || activeTool === "highlighter") {
      draftElement = {
        id: uid("stk"),
        kind: "stroke",
        tool: activeTool,
        color: activeColor,
        width: activeTool === "highlighter" ? Math.max(14, activeWidth * 3.4) : activeWidth,
        alpha: activeTool === "highlighter" ? 0.32 : 1,
        points: [pt]
      };
      render();
      return;
    }

    // Flowchart shapes: rect, diamond, ellipse, line, arrow
    draftElement = {
      id: uid("shp"),
      kind: "shape",
      shape: activeTool,
      x1: pt.x,
      y1: pt.y,
      x2: pt.x,
      y2: pt.y,
      color: activeColor,
      width: Math.max(2, activeWidth)
    };
    render();
  }

  function onPointerMove(e) {
    const pt = canvasCoords(e);
    if (dragState?.mode === "move") {
      const dx = pt.x - dragState.lastX;
      const dy = pt.y - dragState.lastY;
      if (Math.abs(pt.x - dragState.startX) > 2 || Math.abs(pt.y - dragState.startY) > 2) {
        dragState.moved = true;
      }
      dragState.lastX = pt.x;
      dragState.lastY = pt.y;
      elements = elements.map((item) => (item.id === dragState.targetId ? translateElement(item, dx, dy) : item));
      render();
      return;
    }

    if (dragState?.mode === "erase") {
      if (eraseAt(pt)) dragState.erasedAny = true;
      return;
    }

    if (!draftElement) return;
    if (draftElement.kind === "stroke") {
      const pts = draftElement.points;
      const last = pts[pts.length - 1];
      if (Math.hypot(pt.x - last.x, pt.y - last.y) >= 2) {
        pts.push(pt);
        render();
      }
    } else if (draftElement.kind === "shape") {
      draftElement.x2 = pt.x;
      draftElement.y2 = pt.y;
      render();
    }
  }

  function onPointerUp(e) {
    try { canvas.releasePointerCapture(e.pointerId); } catch {}
    if (dragState?.mode === "move") {
      if (dragState.moved) {
        undoStack.push(dragState.snapshot);
        if (undoStack.length > 50) undoStack.shift();
        redoStack = [];
        commitChange();
      }
      dragState = null;
      return;
    }

    if (dragState?.mode === "erase") {
      if (dragState.erasedAny) {
        undoStack.push(dragState.snapshot);
        if (undoStack.length > 50) undoStack.shift();
        redoStack = [];
        commitChange();
      }
      dragState = null;
      return;
    }

    if (!draftElement) return;
    if (draftElement.kind === "shape") {
      const dist = Math.hypot(draftElement.x2 - draftElement.x1, draftElement.y2 - draftElement.y1);
      if (dist < 6) {
        draftElement = null;
        render();
        return;
      }
    }
    pushHistory();
    elements.push(draftElement);
    draftElement = null;
    commitChange();
  }

  function onDoubleClick(e) {
    if (activeTool !== "select") return;
    const pt = canvasCoords(e);
    const hitText = [...elements].reverse().find((elItem) => elItem.kind === "text" && hitTestElement(elItem, pt.x, pt.y, 10));
    if (hitText) openFloatingTextBox(hitText.x, hitText.y, hitText);
  }

  canvas.addEventListener("pointerdown", onPointerDown);
  canvas.addEventListener("pointermove", onPointerMove);
  canvas.addEventListener("pointerup", onPointerUp);
  canvas.addEventListener("pointercancel", onPointerUp);
  canvas.addEventListener("dblclick", onDoubleClick);

  const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => resizeBackingStore()) : null;
  if (ro) ro.observe(stageEl);

  return {
    load({ elements: nextElements = [], canvasBg = "dotted" }) {
      closeTextEditor(false);
      elements = cloneElements(nextElements);
      bgMode = canvasBg || "dotted";
      undoStack = [];
      redoStack = [];
      selectedId = null;
      draftElement = null;
      resizeBackingStore();
    },
    setTool(tool) {
      closeTextEditor(true);
      activeTool = tool;
      if (tool !== "select") selectedId = null;
      canvas.style.cursor = tool === "text" ? "text" : tool === "select" ? "default" : "crosshair";
      render();
    },
    setColor(color) { activeColor = color; },
    setWidth(w) { activeWidth = w; },
    setBg(nextBg) {
      bgMode = nextBg;
      commitChange();
    },
    undo() {
      if (!undoStack.length) return false;
      redoStack.push(cloneElements(elements));
      elements = undoStack.pop();
      selectedId = null;
      commitChange();
      return true;
    },
    redo() {
      if (!redoStack.length) return false;
      undoStack.push(cloneElements(elements));
      elements = redoStack.pop();
      selectedId = null;
      commitChange();
      return true;
    },
    deleteSelected() {
      if (!selectedId) return false;
      pushHistory();
      elements = elements.filter((e) => e.id !== selectedId);
      selectedId = null;
      commitChange();
      return true;
    },
    clear() {
      if (!elements.length) return;
      pushHistory();
      elements = [];
      selectedId = null;
      commitChange();
    },
    exportPngDataUrl() {
      const off = document.createElement("canvas");
      const scale = 2;
      off.width = logicalW * scale;
      off.height = logicalH * scale;
      const octx = off.getContext("2d");
      octx.setTransform(scale, 0, 0, scale, 0, 0);
      renderBackground(octx, logicalW, logicalH, bgMode);
      for (const elItem of elements) drawElement(octx, elItem, bgMode);
      return off.toDataURL("image/png");
    },
    getState() {
      return {
        elements: cloneElements(elements),
        canvasBg: bgMode,
        canUndo: undoStack.length > 0,
        canRedo: redoStack.length > 0
      };
    },
    resize: resizeBackingStore
  };
}
