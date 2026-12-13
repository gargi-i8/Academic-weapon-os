// Universal Academic File & Text Extractor
// Supports .docx (ZIP + XML via DecompressionStream), legacy .doc (OLE2/RTF/HTML binary text runs),
// .pdf (local FlateDecode + text-operator extraction offline, or Gemini 2.5 Flash multimodal with API key),
// images (.png/.jpg/.webp via Gemini 2.5 Flash), and .txt/.csv/pasted text.
// NEVER generates fake/demo courses or units.

import { findMatchingSubject, normalizeSubjectName } from "./attendance.js";

const GEMINI_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent";

const EXTRACTION_SCHEMA = {
  type: "OBJECT",
  properties: {
    subjects: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          name: { type: "STRING" },
          code: { type: "STRING" },
          credits: { type: "NUMBER" },
          units: {
            type: "ARRAY",
            items: {
              type: "OBJECT",
              properties: {
                unitNumber: { type: "INTEGER" },
                title: { type: "STRING" },
                topics: { type: "ARRAY", items: { type: "STRING" } },
                estimatedHours: { type: "NUMBER" }
              },
              required: ["unitNumber", "title", "topics", "estimatedHours"]
            }
          }
        },
        required: ["name", "units"]
      }
    },
    timetable: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          subjectName: { type: "STRING" },
          dayOfWeek: {
            type: "INTEGER",
            description: "0=Sunday, 1=Monday, 2=Tuesday, 3=Wednesday, 4=Thursday, 5=Friday, 6=Saturday"
          },
          startTime: { type: "STRING", description: "24h HH:MM format e.g. 09:00" },
          endTime: { type: "STRING", description: "24h HH:MM format e.g. 10:00" },
          room: { type: "STRING" },
          kind: { type: "STRING", enum: ["Lecture", "Lab", "Tutorial"] }
        },
        required: ["subjectName", "dayOfWeek", "startTime", "endTime"]
      }
    },
    tasks: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          subjectName: { type: "STRING" },
          title: { type: "STRING" },
          type: { type: "STRING", enum: ["assignment", "lab", "midterm", "final", "quiz"] },
          dueDate: { type: "STRING", description: "YYYY-MM-DD format if mentioned, else empty string" },
          estimatedHours: { type: "NUMBER" },
          priority: { type: "STRING", enum: ["high", "medium", "low"] }
        },
        required: ["subjectName", "title", "type"]
      }
    }
  },
  required: ["subjects", "timetable", "tasks"]
};

const ROMAN_MAP = {
  I: 1, II: 2, III: 3, IV: 4, V: 5, VI: 6, VII: 7, VIII: 8,
  IX: 9, X: 10, XI: 11, XII: 12, XIII: 13, XIV: 14, XV: 15
};

function parseUnitNumber(token) {
  if (!token) return null;
  const clean = String(token).trim().toUpperCase();
  if (/^\d+$/.test(clean)) return parseInt(clean, 10);
  if (ROMAN_MAP[clean]) return ROMAN_MAP[clean];
  return null;
}

export function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || "");
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(reader.error || new Error("Failed to read file"));
    reader.readAsDataURL(file);
  });
}

function decodeXmlEntities(str) {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(parseInt(n, 10)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

async function decompressBytes(bytes, format) {
  if (typeof DecompressionStream === "undefined") {
    throw new Error("DecompressionStream unavailable in this runtime");
  }
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream(format));
  const buf = await new Response(stream).arrayBuffer();
  return new Uint8Array(buf);
}

/**
 * Pure JS .docx extractor: parses PKZIP Central Directory, inflates word/document.xml
 * via DecompressionStream("deflate-raw"), and converts WordprocessingML paragraphs & tables to text.
 */
export async function extractDocxText(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // Locate End of Central Directory (0x06054b50) scanning backwards from file end
  let eocdOffset = -1;
  const minOff = Math.max(0, bytes.length - 65557);
  for (let i = bytes.length - 22; i >= minOff; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error("Invalid DOCX archive (missing EOCD)");

  const cdOffset = view.getUint32(eocdOffset + 16, true);
  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const dec = new TextDecoder("utf-8", { fatal: false });
  const targetXmls = [];

  let ptr = cdOffset;
  for (let n = 0; n < totalEntries && ptr + 46 <= bytes.length; n++) {
    if (view.getUint32(ptr, true) !== 0x02014b50) break;
    const method = view.getUint16(ptr + 10, true);
    const compSize = view.getUint32(ptr + 20, true);
    const nameLen = view.getUint16(ptr + 28, true);
    const extraLen = view.getUint16(ptr + 30, true);
    const commentLen = view.getUint16(ptr + 32, true);
    const localHeaderOffset = view.getUint32(ptr + 42, true);
    const fileName = dec.decode(bytes.subarray(ptr + 46, ptr + 46 + nameLen));
    ptr += 46 + nameLen + extraLen + commentLen;

    if (!/^word\/(document|header\d*|footer\d*)\.xml$/i.test(fileName)) continue;
    if (localHeaderOffset + 30 > bytes.length || view.getUint32(localHeaderOffset, true) !== 0x04034b50) continue;

    const lNameLen = view.getUint16(localHeaderOffset + 26, true);
    const lExtraLen = view.getUint16(localHeaderOffset + 28, true);
    const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
    const rawSlice = bytes.subarray(dataStart, dataStart + compSize);

    let xmlBytes;
    if (method === 0) xmlBytes = rawSlice;
    else if (method === 8) xmlBytes = await decompressBytes(rawSlice, "deflate-raw");
    else continue;

    targetXmls.push({ fileName, xml: dec.decode(xmlBytes) });
  }

  // Sort so header -> document -> footer
  targetXmls.sort((a, b) => {
    const rank = (f) => (f.includes("header") ? 0 : f.includes("document") ? 1 : 2);
    return rank(a.fileName) - rank(b.fileName);
  });

  const chunks = targetXmls.map(({ xml }) => {
    const tableFormatted = xml.replace(/<w:tr\b[^>]*>[\s\S]*?<\/w:tr>/gi, (rowXml) => {
      const flatRow = rowXml.replace(/[\r\n]+/g, " ");
      const cellsFormatted = flatRow.replace(/<w:tc\b[^>]*>[\s\S]*?<\/w:tc>/gi, (cellXml) => {
        return cellXml
          .replace(/<w:tab[^>]*\/>/gi, " ")
          .replace(/<w:br[^>]*\/>/gi, " ")
          .replace(/<\/w:p>/gi, " ")
          .replace(/<\/w:tc>/gi, " | ");
      });
      return cellsFormatted.replace(/<\/w:tr>/gi, "\n");
    });

    const withBreaks = tableFormatted
      .replace(/<w:tab[^>]*\/>/gi, "\t")
      .replace(/<w:br[^>]*\/>/gi, "\n")
      .replace(/<\/w:p>/gi, "\n")
      .replace(/<[^>]+>/g, "");
    return decodeXmlEntities(withBreaks)
      .split(/\r?\n/)
      .map((line) => line.replace(/\s*\|\s*$/, "").replace(/[ \t]+/g, " ").trim())
      .filter(Boolean)
      .join("\n");
  });

  return chunks.filter(Boolean).join("\n");
}

function stripRtfText(rtf) {
  let text = rtf
    .replace(/\{\\(?:fonttbl|colortbl|stylesheet|info|pict|object|header|footer)[^{}]*(?:\{[^{}]*\}[^{}]*)*\}/gi, " ")
    .replace(/\\par\b|\\line\b/g, "\n")
    .replace(/\\tab\b/g, "\t")
    .replace(/\\cell\b/g, " | ")
    .replace(/\\row\b/g, "\n")
    .replace(/\\'([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\u(-?\d+)\??/g, (_, code) => {
      const n = parseInt(code, 10);
      return String.fromCharCode(n < 0 ? n + 65536 : n);
    })
    .replace(/\\[a-z]+-?\d* ?/gi, "")
    .replace(/[{}]/g, "");
  return text
    .split(/\r?\n/)
    .map((l) => l.replace(/\s*\|\s*$/, "").trim())
    .filter(Boolean)
    .join("\n");
}

function stripHtmlText(html) {
  const cleaned = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<t[dh][^>]*>/gi, " | ")
    .replace(/<\/(?:p|div|tr|li|h[1-6]|br\s*\/?)>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  return decodeXmlEntities(cleaned)
    .split(/\r?\n/)
    .map((l) => l.replace(/^\|\s*|\s*\|$/g, "").replace(/[ \t]+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
}

function readOle2WordDocumentStream(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // OLE2 signature D0 CF 11 E0 A1 B1 1A E1
  if (bytes.length < 512 || view.getUint32(0, false) !== 0xd0cf11e0 || view.getUint32(4, false) !== 0xa1b11ae1) {
    return null;
  }

  const sectorShift = view.getUint16(30, true);
  const sectorSize = 1 << (sectorShift || 9);
  const firstDirSector = view.getUint32(48, true);

  // Build FAT from DIFAT entries in header (offsets 76..511, max 109 FAT sector IDs)
  const fat = [];
  for (let i = 0; i < 109; i++) {
    const fatSec = view.getUint32(76 + i * 4, true);
    if (fatSec >= 0xfffffffc) break;
    const off = (fatSec + 1) * sectorSize;
    if (off + sectorSize > bytes.length) break;
    for (let j = 0; j < sectorSize; j += 4) {
      fat.push(view.getUint32(off + j, true));
    }
  }

  const readChain = (startSec, maxBytes = bytes.length) => {
    const out = [];
    let sec = startSec;
    let guard = 0;
    let total = 0;
    const seen = new Set();
    while (sec < 0xfffffffc && !seen.has(sec) && guard++ < 5000 && total < maxBytes) {
      seen.add(sec);
      const off = (sec + 1) * sectorSize;
      if (off + sectorSize > bytes.length) break;
      out.push(bytes.subarray(off, off + sectorSize));
      total += sectorSize;
      sec = fat[sec] ?? 0xfffffffe;
    }
    const merged = new Uint8Array(Math.min(total, maxBytes));
    let pos = 0;
    for (const chunk of out) {
      const take = Math.min(chunk.length, merged.length - pos);
      merged.set(chunk.subarray(0, take), pos);
      pos += take;
    }
    return merged;
  };

  const dirBytes = readChain(firstDirSector);
  const dec16 = new TextDecoder("utf-16le", { fatal: false });
  for (let off = 0; off + 128 <= dirBytes.length; off += 128) {
    const dView = new DataView(dirBytes.buffer, dirBytes.byteOffset + off, 128);
    const nameLen = Math.min(64, dView.getUint16(64, true));
    if (nameLen < 2) continue;
    const entryName = dec16.decode(dirBytes.subarray(off, off + nameLen - 2));
    if (entryName === "WordDocument") {
      const startSec = dView.getUint32(116, true);
      const streamSize = dView.getUint32(120, true);
      return readChain(startSec, streamSize || bytes.length);
    }
  }
  return null;
}

const DOC_NOISE_PATTERNS = [
  /^(normal|default paragraph font|table normal|no list|heading \d+|footer|header|footnote text)$/i,
  /^(times new roman|calibri|cambria|arial|symbol|wingdings|courier new|tahoma|verdana)$/i,
  /^(root entry|worddocument|1table|0table|summaryinformation|documentsummaryinformation)$/i,
  /^(hyperlink|pageref|mergeformat|toc \\o|microsoft (?:office )?word)$/i,
  /^https?:\/\/schemas\./i
];

function cleanBinaryExtractedLines(rawText) {
  return rawText
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/\x07\x07+/g, "\n")
    .replace(/\x07/g, " | ")
    .split("\n")
    .map((line) => line.replace(/[^\x20-\x7E\t|°–—•α-ωΑ-Ω]/g, " ").replace(/\s*\|\s*$/, "").replace(/[ \t]+/g, " ").trim())
    .filter((line) => {
      if (line.length < 3) return false;
      const letters = (line.match(/[A-Za-z]/g) || []).length;
      if (letters < 2 || letters / line.length < 0.32) return false;
      if (DOC_NOISE_PATTERNS.some((re) => re.test(line))) return false;
      return true;
    });
}

function scanAsciiRuns(bytes) {
  const runs = [];
  let cur = [];
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if ((b >= 0x20 && b <= 0x7e) || b === 0x09 || b === 0x0a || b === 0x0d || b === 0x07) {
      cur.push(b);
    } else {
      if (cur.length >= 6) runs.push(String.fromCharCode(...cur));
      cur = [];
    }
  }
  if (cur.length >= 6) runs.push(String.fromCharCode(...cur));
  return runs.join("\n");
}

function scanUtf16LeRuns(bytes) {
  const runs = [];
  let cur = [];
  for (let i = 0; i + 1 < bytes.length; i += 2) {
    const lo = bytes[i];
    const hi = bytes[i + 1];
    const ch = lo | (hi << 8);
    if (
      (ch >= 0x20 && ch <= 0x7e) ||
      ch === 0x09 || ch === 0x0a || ch === 0x0d || ch === 0x07 ||
      ch === 0x2013 || ch === 0x2014 || ch === 0x2022 || ch === 0x00b0
    ) {
      cur.push(ch === 0x2013 || ch === 0x2014 ? "-" : String.fromCharCode(ch));
    } else {
      if (cur.length >= 5) runs.push(cur.join(""));
      cur = [];
    }
  }
  if (cur.length >= 5) runs.push(cur.join(""));
  return runs.join("\n");
}

/**
 * Pure JS legacy .doc extractor: detects disguised DOCX/RTF/HTML first, then parses OLE2
 * WordDocument stream (FIB text range + ASCII/UTF-16LE runs) stripping binary/font clutter.
 */
export async function extractDocText(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) {
    return await extractDocxText(arrayBuffer);
  }

  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 512)).trimStart();
  if (head.startsWith("{\\rtf")) {
    return stripRtfText(new TextDecoder("latin1").decode(bytes));
  }
  if (/^<(?:!doctype|html|table|\?xml)/i.test(head)) {
    return stripHtmlText(new TextDecoder("utf-8", { fatal: false }).decode(bytes));
  }

  const wordStream = readOle2WordDocumentStream(bytes) || bytes;
  let targetSlice = wordStream;
  if (wordStream.length >= 36) {
    const wView = new DataView(wordStream.buffer, wordStream.byteOffset, wordStream.byteLength);
    const fcMin = wView.getUint32(24, true);
    const fcMac = wView.getUint32(28, true);
    if (fcMin >= 512 && fcMac > fcMin && fcMac <= wordStream.length) {
      targetSlice = wordStream.subarray(fcMin, fcMac);
    }
  }

  const asciiLines = cleanBinaryExtractedLines(scanAsciiRuns(targetSlice));
  const utf16Lines = cleanBinaryExtractedLines(scanUtf16LeRuns(targetSlice));
  let combined = utf16Lines.length >= asciiLines.length ? utf16Lines : asciiLines;

  // Fallback to scanning full WordDocument stream if FIB slice yielded sparse text
  if (combined.length < 3 && targetSlice !== wordStream) {
    const fullAscii = cleanBinaryExtractedLines(scanAsciiRuns(wordStream));
    const fullUtf16 = cleanBinaryExtractedLines(scanUtf16LeRuns(wordStream));
    combined = fullUtf16.length >= fullAscii.length ? fullUtf16 : fullAscii;
  }

  // Deduplicate adjacent identical fragments
  const deduped = [];
  for (const l of combined) {
    if (deduped[deduped.length - 1] !== l) deduped.push(l);
  }
  return deduped.join("\n");
}

function decodePdfLiteralString(raw) {
  const bytes = [];
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "\\") {
      const next = raw[++i];
      if (next === "n") bytes.push(10);
      else if (next === "r") bytes.push(13);
      else if (next === "t") bytes.push(9);
      else if (next === "b") bytes.push(8);
      else if (next === "f") bytes.push(12);
      else if (next === "(" || next === ")" || next === "\\") bytes.push(next.charCodeAt(0));
      else if (/[0-7]/.test(next || "")) {
        let oct = next;
        if (/[0-7]/.test(raw[i + 1] || "")) oct += raw[++i];
        if (/[0-7]/.test(raw[i + 1] || "")) oct += raw[++i];
        bytes.push(parseInt(oct, 8) & 0xff);
      } else if (next) {
        bytes.push(next.charCodeAt(0));
      }
    } else {
      bytes.push(raw.charCodeAt(i) & 0xff);
    }
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let out = "";
    for (let j = 2; j + 1 < bytes.length; j += 2) {
      out += String.fromCharCode((bytes[j] << 8) | bytes[j + 1]);
    }
    return out;
  }
  return String.fromCharCode(...bytes);
}

function extractPdfOperatorsText(content) {
  const lines = [];
  let current = "";
  const flush = () => {
    const s = current.replace(/[ \t]+/g, " ").trim();
    if (s) lines.push(s);
    current = "";
  };

  // Tokenize PDF text blocks and strings safely
  let i = 0;
  while (i < content.length) {
    if (content[i] === "(") {
      let depth = 1;
      let j = i + 1;
      let buf = "";
      while (j < content.length && depth > 0) {
        const c = content[j];
        if (c === "\\") {
          buf += c + (content[j + 1] || "");
          j += 2;
          continue;
        }
        if (c === "(") depth++;
        else if (c === ")") depth--;
        if (depth > 0) buf += c;
        j++;
      }
      // Look ahead briefly to confirm it's part of Tj / TJ / '
      const tail = content.slice(j, j + 40);
      if (/^\s*(?:\]|Tj|'|")|^-?\d/.test(tail) || /TJ/.test(content.slice(j, j + 200))) {
        current += decodePdfLiteralString(buf);
      }
      i = j;
      continue;
    }

    if (content.startsWith("Td", i) || content.startsWith("TD", i) || content.startsWith("T*", i) || content.startsWith("ET", i)) {
      const prev = content[i - 1] || " ";
      const next = content[i + 2] || " ";
      if (/[\s\]]/.test(prev) && /[\s(\[]/.test(next)) {
        flush();
      }
    } else if (content.startsWith("Tj", i) || content.startsWith("TJ", i)) {
      current += " ";
    }
    i++;
  }
  flush();
  return lines.join("\n");
}

/**
 * Pure JS offline PDF text extractor: decompresses FlateDecode streams via
 * DecompressionStream("deflate") and extracts text operators.
 */
export async function extractPdfText(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  const latin = new TextDecoder("latin1").decode(bytes);
  const chunks = [];

  const streamRe = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let match;
  while ((match = streamRe.exec(latin)) !== null) {
    const dictStart = Math.max(0, match.index - 260);
    const dict = latin.slice(dictStart, match.index);
    const startByte = match.index + match[0].indexOf("\n") + 1;
    const endOffset = match.index + match[0].lastIndexOf("endstream");
    let rawEnd = endOffset;
    if (bytes[rawEnd - 1] === 10) rawEnd--;
    if (bytes[rawEnd - 1] === 13) rawEnd--;
    if (rawEnd <= startByte) continue;

    const streamBytes = bytes.subarray(startByte, rawEnd);
    let contentText = "";

    if (/\/FlateDecode/i.test(dict)) {
      try {
        const inflated = await decompressBytes(streamBytes, "deflate");
        contentText = new TextDecoder("latin1").decode(inflated);
      } catch {
        try {
          const inflatedRaw = await decompressBytes(streamBytes, "deflate-raw");
          contentText = new TextDecoder("latin1").decode(inflatedRaw);
        } catch {}
      }
    } else if (!/\/DCTDecode|\/JPXDecode|\/CCITTFaxDecode/i.test(dict)) {
      contentText = new TextDecoder("latin1").decode(streamBytes);
    }

    if (contentText && /\b(Tj|TJ)\b/.test(contentText)) {
      const extracted = extractPdfOperatorsText(contentText);
      if (extracted) chunks.push(extracted);
    }
  }

  return chunks.join("\n").trim();
}

export async function extractTextFromFile(file) {
  const name = (file?.name || "").toLowerCase();
  const type = (file?.type || "").toLowerCase();

  if (type.startsWith("image/") || /\.(png|jpe?g|webp|gif|bmp)$/i.test(name)) {
    return { kind: "image", text: "" };
  }
  if (name.endsWith(".docx") || type.includes("wordprocessingml")) {
    const buf = await file.arrayBuffer();
    return { kind: "docx", text: await extractDocxText(buf) };
  }
  if (name.endsWith(".doc") || type === "application/msword") {
    const buf = await file.arrayBuffer();
    return { kind: "doc", text: await extractDocText(buf) };
  }
  if (name.endsWith(".pdf") || type === "application/pdf") {
    const buf = await file.arrayBuffer();
    return { kind: "pdf", text: await extractPdfText(buf) };
  }
  return { kind: "text", text: await file.text() };
}

function normalizeTime24(str, fallback = "09:00") {
  if (!str || typeof str !== "string") return fallback;
  const clean = str.trim();
  const m12 = clean.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/i);
  if (m12) {
    let h = parseInt(m12[1], 10);
    const min = parseInt(m12[2] || "0", 10);
    const ap = m12[3].toLowerCase();
    if (ap === "pm" && h < 12) h += 12;
    if (ap === "am" && h === 12) h = 0;
    return `${String(Math.min(23, Math.max(0, h))).padStart(2, "0")}:${String(Math.min(59, Math.max(0, min))).padStart(2, "0")}`;
  }
  const m24 = clean.match(/^(\d{1,2})[:.](\d{2})$/);
  if (m24) {
    const h = Math.min(23, Math.max(0, parseInt(m24[1], 10)));
    const min = Math.min(59, Math.max(0, parseInt(m24[2], 10)));
    return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
  }
  return fallback;
}

function inferSubjectFromFilename(fileName = "", existingSubjects = []) {
  if (!fileName) return "";
  const docStripped = fileName
    .replace(/\.[a-z0-9]+$/i, "")
    .replace(/[_-]+/g, " ")
    .replace(/\b(syllabus|timetable|time\s*table|schedule|date\s*sheet|datesheet|assignment|notes|manual|course|outline|sem(?:ester)?\s*\d*|unit\s*\d*|20\d{2})\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!docStripped || docStripped.length < 3) return "";

  const irisObjs = existingSubjects.map((n) => ({ name: n }));
  const exactOrAlias = findMatchingSubject(docStripped, [], irisObjs);
  if (exactOrAlias) return exactOrAlias.displayName;

  // Unambiguous substring match against existing subjects (e.g. "Chemistry" -> single matching Iris subject)
  const low = normalizeSubjectName(docStripped);
  const partialMatches = existingSubjects.filter((s) => normalizeSubjectName(s).includes(low));
  if (partialMatches.length === 1) return partialMatches[0];

  return docStripped;
}

function sanitizeParsedPayload(raw) {
  const subjects = Array.isArray(raw?.subjects)
    ? raw.subjects
        .filter((s) => s && s.name && Array.isArray(s.units) && s.units.length > 0)
        .map((s) => ({
          name: String(s.name).trim(),
          code: s.code ? String(s.code).trim() : "",
          credits: Number(s.credits) || undefined,
          units: s.units.map((u, idx) => ({
            unitNumber: Number(u.unitNumber) || idx + 1,
            title: String(u.title || `Unit ${idx + 1}`).trim(),
            topics: Array.isArray(u.topics) ? u.topics.map((t) => String(t).trim()).filter(Boolean) : [],
            estimatedHours: Math.max(1, Math.min(40, Number(u.estimatedHours) || 4))
          }))
        }))
    : [];

  const timetable = Array.isArray(raw?.timetable)
    ? raw.timetable
        .filter((t) => t && t.subjectName)
        .map((t) => ({
          subjectName: String(t.subjectName).trim(),
          dayOfWeek: Math.min(6, Math.max(0, Number.isFinite(Number(t.dayOfWeek)) ? Number(t.dayOfWeek) : 1)),
          startTime: normalizeTime24(t.startTime, "09:00"),
          endTime: normalizeTime24(t.endTime, "10:00"),
          room: t.room ? String(t.room).trim() : "",
          kind: ["Lecture", "Lab", "Tutorial"].includes(t.kind) ? t.kind : "Lecture"
        }))
    : [];

  const tasks = Array.isArray(raw?.tasks)
    ? raw.tasks
        .filter((t) => t && t.title && t.subjectName)
        .map((t) => ({
          subjectName: String(t.subjectName).trim(),
          title: String(t.title).trim(),
          type: ["assignment", "lab", "midterm", "final", "quiz"].includes(t.type) ? t.type : "assignment",
          dueDate: /^\d{4}-\d{2}-\d{2}$/.test(String(t.dueDate || "")) ? String(t.dueDate) : "",
          estimatedHours: Math.max(1, Math.min(30, Number(t.estimatedHours) || 2)),
          priority: ["high", "medium", "low"].includes(t.priority) ? t.priority : "medium"
        }))
    : [];

  return { subjects, timetable, tasks };
}

const DAY_MAP = {
  sun: 0, sunday: 0,
  mon: 1, monday: 1,
  tue: 2, tues: 2, tuesday: 2,
  wed: 3, wednesday: 3,
  thu: 4, thur: 4, thurs: 4, thursday: 4,
  fri: 5, friday: 5,
  sat: 6, saturday: 6
};

const MONTH_MAP = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4,
  may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8,
  sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12
};

function parseDateToIso(str) {
  if (!str) return "";
  const iso = str.match(/\b(20\d{2})[-/](\d{1,2})[-/](\d{1,2})\b/);
  if (iso) {
    return `${iso[1]}-${iso[2].padStart(2, "0")}-${iso[3].padStart(2, "0")}`;
  }
  const dmy = str.match(/\b(\d{1,2})[-/](\d{1,2})[-/](20\d{2}|\d{2})\b/);
  if (dmy) {
    const year = dmy[3].length === 2 ? `20${dmy[3]}` : dmy[3];
    const m = Math.min(12, Math.max(1, parseInt(dmy[2], 10)));
    const d = Math.min(31, Math.max(1, parseInt(dmy[1], 10)));
    return `${year}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  }
  const named1 = str.match(/\b(\d{1,2})(?:st|nd|rd|th)?\s+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?:\s*,?\s*(20\d{2}))?\b/i);
  if (named1) {
    const d = parseInt(named1[1], 10);
    const m = MONTH_MAP[named1[2].toLowerCase()];
    const y = named1[3] || String(new Date().getFullYear());
    return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  }
  const named2 = str.match(/\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})(?:st|nd|rd|th)?(?:\s*,?\s*(20\d{2}))?\b/i);
  if (named2) {
    const m = MONTH_MAP[named2[1].toLowerCase()];
    const d = parseInt(named2[2], 10);
    const y = named2[3] || String(new Date().getFullYear());
    return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  }
  return "";
}

function matchExistingName(rawName, existingSubjectNames = []) {
  const matched = findMatchingSubject(rawName, [], existingSubjectNames.map((n) => ({ name: n })));
  return matched ? matched.displayName : rawName.trim();
}

function parseSyllabusFromText(text, defaultSubject, existingSubjectNames = []) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const subjects = [];
  let currentSub = null;
  let currentUnit = null;

  const ensureSub = (name, code = "") => {
    const resolved = matchExistingName(name, existingSubjectNames);
    let existing = subjects.find((s) => normalizeSubjectName(s.name) === normalizeSubjectName(resolved));
    if (!existing) {
      existing = { name: resolved, code, units: [] };
      subjects.push(existing);
    }
    currentSub = existing;
    currentUnit = null;
    return existing;
  };

  const UNIT_RE = /^(?:unit|module|chapter|mod|section|block)\s*[-#:]?\s*(\d+|[IVX]{1,5})\b\s*[:\-–.|]?\s*(.*)$/i;
  const SUB_HEADER_RE = /^(?:subject|course(?:\s+title|\s+name)?|paper(?:\s+title|\s+name)?)\s*[:\-|]\s*(.+)$/i;
  const CODE_HEADER_RE = /^([A-Z]{2,6}[-\s]?\d{2,4}[A-Z]?)\s*[:\-|]\s*([A-Za-z][A-Za-z0-9 &(),-]{3,})$/;

  for (const rawLine of lines) {
    // Handle pipe-delimited unit rows e.g. "Unit I | Atomic Structure | Bohr model, Orbitals | 8 hrs"
    const line = rawLine.replace(/\s*\|\s*/g, " | ").trim();

    const subMatch = line.match(SUB_HEADER_RE);
    if (subMatch) {
      const candidate = subMatch[1].replace(/\|.*$/, "").trim();
      if (/[A-Za-z]{3}/.test(candidate)) {
        ensureSub(candidate);
        continue;
      }
    }

    const codeMatch = line.match(CODE_HEADER_RE);
    if (codeMatch && !UNIT_RE.test(line)) {
      ensureSub(codeMatch[2], codeMatch[1]);
      continue;
    }

    const unitMatch = line.match(UNIT_RE);
    if (unitMatch) {
      const unitNum = parseUnitNumber(unitMatch[1]);
      if (unitNum !== null) {
        if (!currentSub) {
          ensureSub(defaultSubject || existingSubjectNames[0] || "Course Syllabus");
        }
        let body = (unitMatch[2] || "").replace(/^\|+\s*/, "").trim();
        const hoursMatch = body.match(/[\[(]?\b(\d+(?:\.\d+)?)\s*(?:hrs?|hours?|lectures?)\b[\])]?/i);
        body = body.replace(/[\[(]?\b\d+(?:\.\d+)?\s*(?:hrs?|hours?|lectures?)\b[\])]?/gi, "").trim();

        let title = "";
        let topics = [];
        if (body.includes("|")) {
          const cols = body.split("|").map((c) => c.trim()).filter(Boolean);
          title = cols[0] || `Unit ${unitNum}`;
          if (cols[1]) topics = cols[1].split(/[,;]/).map((t) => t.trim()).filter(Boolean);
        } else {
          const splitTitle = body.split(/[:\-–]\s+/);
          title = splitTitle[0]?.trim() || `Unit ${unitNum}`;
          if (splitTitle.length > 1) {
            topics = splitTitle.slice(1).join(" ").split(/[,;]/).map((t) => t.trim()).filter(Boolean);
          }
        }

        // Ignore empty unit title unless next lines fill it
        currentUnit = {
          unitNumber: unitNum,
          title: title || `Unit ${unitNum}`,
          topics,
          estimatedHours: hoursMatch ? Math.max(1, Math.round(parseFloat(hoursMatch[1]))) : 4
        };
        currentSub.units.push(currentUnit);
        continue;
      }
    }

    // Topic continuation lines under an active unit
    if (currentUnit && !/\b\d{1,2}:\d{2}\b/.test(line)) {
      if (currentUnit.title === `Unit ${currentUnit.unitNumber}` && line.length < 90 && !line.includes(",")) {
        currentUnit.title = line.replace(/^[-*•]\s+/, "");
      } else {
        const cleaned = line.replace(/^[-*•|]+\s*/, "");
        const extractedTopics = cleaned.split(/[;,|]/).map((t) => t.trim()).filter((t) => t.length > 2 && t.length < 120);
        if (extractedTopics.length) currentUnit.topics.push(...extractedTopics);
      }
      continue;
    }

    // Standalone course title before any unit appears (e.g. first line "Chemistry Theory")
    if (!currentSub && line.length >= 4 && line.length <= 70 && !/\d{2,}/.test(line) && !/syllabus|semester|credit|hours|max marks|total/i.test(line)) {
      const matched = findMatchingSubject(line, [], existingSubjectNames.map((n) => ({ name: n })));
      if (matched) ensureSub(matched.displayName);
    }
  }

  return subjects.filter((s) => s.units.length > 0);
}

function parseTimetableFromText(text, existingSubjectNames = []) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const slots = [];
  let activeDay = null;

  const TIME_RANGE_RE = /(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)\s*(?:-|to|–)\s*(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)/i;
  const DAY_WORD_RE = /\b(sun(?:day)?|mon(?:day)?|tue(?:s|sday)?|wed(?:nesday)?|thu(?:r|rs|rsday)?|fri(?:day)?|sat(?:urday)?)\b/i;

  // Check for matrix-style table (Time columns x Day rows OR Day columns x Time rows)
  let headerTimeCols = null;
  let headerDayCols = null;

  for (const line of lines) {
    const cells = line.includes("|")
      ? line.split("|").map((c) => c.trim())
      : line.includes("\t")
        ? line.split("\t").map((c) => c.trim())
        : null;

    if (cells && cells.length >= 3) {
      const timeCols = cells.map((c) => c.match(TIME_RANGE_RE));
      if (timeCols.filter(Boolean).length >= 2) {
        headerTimeCols = timeCols;
        headerDayCols = null;
        continue;
      }
      const dayCols = cells.map((c) => {
        const m = c.match(DAY_WORD_RE);
        return m ? DAY_MAP[m[1].toLowerCase()] : null;
      });
      if (dayCols.filter((d) => d !== null).length >= 3) {
        headerDayCols = dayCols;
        headerTimeCols = null;
        continue;
      }

      if (headerTimeCols) {
        const rowDayMatch = cells[0].match(DAY_WORD_RE);
        if (rowDayMatch) {
          const dow = DAY_MAP[rowDayMatch[1].toLowerCase()];
          for (let col = 1; col < cells.length; col++) {
            const tm = headerTimeCols[col];
            const cell = cells[col];
            if (!tm || !cell || /^(-|free|break|lunch|recess|na|n\/a)$/i.test(cell)) continue;
            slots.push({
              subjectName: matchExistingName(cell.replace(/\((?:lab|tut|lecture)\)/gi, "").trim(), existingSubjectNames),
              dayOfWeek: dow,
              startTime: normalizeTime24(tm[1], "09:00"),
              endTime: normalizeTime24(tm[2], "10:00"),
              room: "",
              kind: /\blab\b/i.test(cell) ? "Lab" : /\btut/i.test(cell) ? "Tutorial" : "Lecture"
            });
          }
          continue;
        }
      }

      if (headerDayCols) {
        const rowTime = cells[0].match(TIME_RANGE_RE);
        if (rowTime) {
          for (let col = 1; col < cells.length; col++) {
            const dow = headerDayCols[col];
            const cell = cells[col];
            if (dow === null || dow === undefined || !cell || /^(-|free|break|lunch|recess|na|n\/a)$/i.test(cell)) continue;
            slots.push({
              subjectName: matchExistingName(cell.replace(/\((?:lab|tut|lecture)\)/gi, "").trim(), existingSubjectNames),
              dayOfWeek: dow,
              startTime: normalizeTime24(rowTime[1], "09:00"),
              endTime: normalizeTime24(rowTime[2], "10:00"),
              room: "",
              kind: /\blab\b/i.test(cell) ? "Lab" : /\btut/i.test(cell) ? "Tutorial" : "Lecture"
            });
          }
          continue;
        }
      }
    }

    const dayOnly = line.match(/^(sun(?:day)?|mon(?:day)?|tue(?:s|sday)?|wed(?:nesday)?|thu(?:r|rs|rsday)?|fri(?:day)?|sat(?:urday)?)\s*[:\-]?$/i);
    if (dayOnly) {
      activeDay = DAY_MAP[dayOnly[1].toLowerCase()];
      continue;
    }

    const dayPrefix = line.match(DAY_WORD_RE);
    const dayOfWeek = dayPrefix ? DAY_MAP[dayPrefix[1].toLowerCase()] : activeDay;
    const timeMatch = line.match(TIME_RANGE_RE);
    if (dayOfWeek === null || dayOfWeek === undefined || !timeMatch) continue;

    let remainder = line
      .replace(timeMatch[0], " ")
      .replace(DAY_WORD_RE, " ")
      .replace(/[|,]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();

    let room = "";
    const roomMatch = remainder.match(/\b((?:room|rm|lh|hall|block|lab)\s*[A-Z0-9-]+|[A-Z]-\d{2,4})\b/i);
    if (roomMatch) {
      room = roomMatch[1];
      remainder = remainder.replace(roomMatch[0], "").trim();
    }

    let kind = "Lecture";
    if (/\blab\b/i.test(remainder)) kind = "Lab";
    else if (/\btutorial|tut\b/i.test(remainder)) kind = "Tutorial";

    const subjectName = matchExistingName(remainder.replace(/^[:\-|\s]+|[:\-|\s]+$/g, ""), existingSubjectNames);
    if (!subjectName || subjectName.length < 2) continue;

    slots.push({
      subjectName,
      dayOfWeek,
      startTime: normalizeTime24(timeMatch[1], "09:00"),
      endTime: normalizeTime24(timeMatch[2], "10:00"),
      room,
      kind
    });
  }

  return slots;
}

function parseTasksFromText(text, defaultSubject, existingSubjectNames = []) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const tasks = [];
  const TASK_KW = /\b(exam|midterm|mid-?sem|end-?sem|final|quiz|test|assignment|lab|submission|due|deadline|viva|practical|project|homework)\b/i;

  for (const line of lines) {
    const dueDate = parseDateToIso(line);
    if (!dueDate || !TASK_KW.test(line)) continue;

    let type = "assignment";
    if (/\bfinal|end-?sem\b/i.test(line)) type = "final";
    else if (/\bmidterm|mid-?sem\b/i.test(line)) type = "midterm";
    else if (/\bquiz|test\b/i.test(line)) type = "quiz";
    else if (/\blab|practical|viva\b/i.test(line)) type = "lab";

    const clean = line.replace(/\s*\|\s*/g, " — ").trim();
    let subjectName = "";
    for (const sName of existingSubjectNames) {
      if (clean.toLowerCase().includes(sName.toLowerCase())) {
        subjectName = sName;
        break;
      }
    }
    if (!subjectName && defaultSubject) subjectName = defaultSubject;
    if (!subjectName) {
      const withoutDates = clean
        .replace(/\b20\d{2}[-/]\d{1,2}[-/]\d{1,2}\b/g, " ")
        .replace(/\b\d{1,2}[-/]\d{1,2}[-/](?:20\d{2}|\d{2})\b/g, " ")
        .replace(/\b\d{1,2}(?:st|nd|rd|th)?\s+[A-Za-z]+\s*(?:20\d{2})?\b/g, " ")
        .replace(/^[—:\s-]+/, "")
        .trim();
      const firstSeg = withoutDates.split(/[:—|]/)[0]?.trim();
      subjectName = firstSeg && /[A-Za-z]{3}/.test(firstSeg) && firstSeg.length <= 45 ? firstSeg : "General";
    }

    tasks.push({
      subjectName: matchExistingName(subjectName, existingSubjectNames),
      title: clean.slice(0, 110),
      type,
      dueDate,
      estimatedHours: type === "final" ? 6 : type === "midterm" ? 4 : 2,
      priority: type === "final" || type === "midterm" ? "high" : "medium"
    });
  }

  return tasks;
}

/**
 * Universal single-pass text classifier: extracts subjects/units, weekly timetable, and deadlines
 * from raw text (whether pasted or extracted from .docx, .doc, .pdf, .csv, or .txt).
 */
export function parseTextUniversal(text, { fileName = "", existingSubjectNames = [] } = {}) {
  const cleanText = String(text || "").trim();
  if (!cleanText) {
    return { subjects: [], timetable: [], tasks: [] };
  }
  const inferredSubject = inferSubjectFromFilename(fileName, existingSubjectNames);
  const subjects = parseSyllabusFromText(cleanText, inferredSubject, existingSubjectNames);
  const timetable = parseTimetableFromText(cleanText, existingSubjectNames);
  const tasks = parseTasksFromText(cleanText, inferredSubject || subjects[0]?.name || "", existingSubjectNames);
  return sanitizeParsedPayload({ subjects, timetable, tasks });
}

/**
 * Calls Gemini 2.5 Flash REST API directly with structured JSON schema output.
 */
export async function extractWithGemini({
  apiKey,
  text = "",
  file = null,
  extractedText = "",
  existingSubjectNames = []
}) {
  if (!apiKey || !apiKey.trim()) {
    throw new Error("Missing Gemini API key");
  }

  const parts = [];
  const irisContext = existingSubjectNames.length
    ? `Existing attendance subjects from Iris (align extracted subject names to these exact names whenever they match): ${existingSubjectNames.join(", ")}.`
    : "No existing Iris subjects detected yet.";

  parts.push({
    text: [
      "You are an academic extractor for Academic Weapon OS.",
      "Classify and extract ALL syllabus subjects/units, weekly class timetable slots, and assignment/exam deadlines found in the user input.",
      irisContext,
      "Rules:",
      "- NEVER invent or fabricate demo subjects, units, or dates that are not present in the input.",
      "- Leave arrays empty if that category is not in the input.",
      "- Use 24-hour HH:MM strings for startTime and endTime.",
      "- dayOfWeek uses 0=Sunday, 1=Monday, 2=Tuesday, 3=Wednesday, 4=Thursday, 5=Friday, 6=Saturday.",
      "- Preserve exact topic names from the document."
    ].join("\n")
  });

  if (text.trim()) {
    parts.push({ text: "PASTED TEXT:\n" + text.trim() });
  }
  if (file) {
    if (extractedText && extractedText.trim()) {
      parts.push({ text: `FILE CONTENT (${file.name}):\n${extractedText.trim()}` });
    } else {
      const b64 = await fileToBase64(file);
      parts.push({
        inline_data: {
          mime_type: file.type || (file.name.toLowerCase().endsWith(".pdf") ? "application/pdf" : "image/png"),
          data: b64
        }
      });
    }
  }

  const res = await fetch(GEMINI_ENDPOINT, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey.trim()
    },
    body: JSON.stringify({
      contents: [{ role: "user", parts }],
      generationConfig: {
        temperature: 0.1,
        responseMimeType: "application/json",
        responseSchema: EXTRACTION_SCHEMA
      }
    })
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Gemini API error (${res.status}): ${errText.slice(0, 200) || res.statusText}`);
  }

  const data = await res.json();
  const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!rawText) {
    throw new Error("Gemini returned an empty structured response.");
  }

  const clean = sanitizeParsedPayload(JSON.parse(rawText));
  const totalCount = clean.subjects.length + clean.timetable.length + clean.tasks.length;
  return {
    ...clean,
    ok: totalCount > 0,
    mode: "gemini",
    summaryNote: totalCount > 0
      ? `Gemini 2.5 Flash extracted ${clean.subjects.length} subjects, ${clean.timetable.length} classes, ${clean.tasks.length} deadlines.`
      : "Gemini scanned the input but found no syllabus units, timetable slots, or deadlines."
  };
}

/**
 * Universal entry point for the Auto-Extract dropzone + text paste.
 * Never generates fake/demo subjects on failure.
 */
export async function extractUniversalAcademicData({
  apiKey = "",
  file = null,
  pastedText = "",
  existingSubjectNames = []
}) {
  if (!file && !pastedText.trim()) {
    return {
      ok: false,
      mode: "none",
      subjects: [],
      timetable: [],
      tasks: [],
      rawTextPreview: "",
      summaryNote: "Drop a file (.pdf, .doc, .docx, .png, .jpg, .txt, .csv) or paste text first."
    };
  }

  let fileExtract = { kind: "text", text: "" };
  if (file) {
    try {
      fileExtract = await extractTextFromFile(file);
    } catch (err) {
      return {
        ok: false,
        mode: "error",
        subjects: [],
        timetable: [],
        tasks: [],
        rawTextPreview: "",
        summaryNote: `Could not read "${file.name}": ${err.message}`
      };
    }
  }

  const combinedText = [pastedText.trim(), fileExtract.text.trim()].filter(Boolean).join("\n");
  const hasKey = Boolean(apiKey && apiKey.trim());

  if (hasKey) {
    try {
      const geminiRes = await extractWithGemini({
        apiKey,
        text: pastedText,
        file: fileExtract.kind === "image" || (fileExtract.kind === "pdf" && !fileExtract.text) ? file : null,
        extractedText: fileExtract.kind === "image" ? "" : fileExtract.text,
        existingSubjectNames
      });
      if (geminiRes.ok) {
        return { ...geminiRes, rawTextPreview: combinedText.slice(0, 600) };
      }
      // Fall through to local heuristic parser if Gemini returned empty
    } catch (err) {
      if (!combinedText) {
        return {
          ok: false,
          mode: "error",
          subjects: [],
          timetable: [],
          tasks: [],
          rawTextPreview: "",
          summaryNote: `Gemini extraction failed (${err.message}).`
        };
      }
    }
  }

  // Offline / fallback checks
  if (!combinedText) {
    const reason = fileExtract.kind === "image"
      ? "Images/screenshots require a Gemini API key in Settings for OCR (or paste the text directly)."
      : fileExtract.kind === "pdf"
        ? "This PDF appears to be a scanned image with no embedded text. Add a Gemini API key in Settings to extract scanned PDFs."
        : `No readable text could be extracted from "${file?.name || "this file"}".`;
    return {
      ok: false,
      mode: "offline",
      subjects: [],
      timetable: [],
      tasks: [],
      rawTextPreview: "",
      summaryNote: reason
    };
  }

  const parsed = parseTextUniversal(combinedText, {
    fileName: file?.name || "",
    existingSubjectNames
  });
  const totalCount = parsed.subjects.length + parsed.timetable.length + parsed.tasks.length;

  return {
    ...parsed,
    ok: totalCount > 0,
    mode: "offline",
    rawTextPreview: combinedText.slice(0, 800),
    summaryNote: totalCount > 0
      ? `Extracted ${parsed.subjects.length} subjects (${parsed.subjects.reduce((a, s) => a + s.units.length, 0)} units), ${parsed.timetable.length} class slots, and ${parsed.tasks.length} deadlines.`
      : `Read ${combinedText.length} characters from ${file?.name || "text"}, but found no recognizable Unit headings, weekday class times, or deadline dates. Add a Gemini API key in Settings for unstructured layouts.`
  };
}
