import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Share per-file write queues across location-scoped plugin instances in the same process.
const QUEUES_KEY = Symbol.for("opencode-board.queues");
const queues = globalThis[QUEUES_KEY] || (globalThis[QUEUES_KEY] = new Map());

export function getBoardsDir() {
  return process.env.OPENCODE_BOARD_DIR || path.join(os.homedir(), ".local", "state", "opencode", "boards");
}

export function sanitizeId(name) {
  const cleaned = String(name ?? "")
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/\.{2,}/g, ".")
    .replace(/^[.-]+|[.-]+$/g, "")
    .slice(0, 64)
    .replace(/^[.-]+|[.-]+$/g, "");
  return cleaned || "default";
}

export function normalizeSessionRef(raw) {
  return String(raw ?? "")
    .trim()
    .replace(/^(?:@session:|session:|@)/i, "")
    .trim();
}

export function shortSession(id) {
  if (!id) return "unknown";
  const value = String(id);
  if (value === "human" || value.length <= 12) return value;
  return value.startsWith("ses_")
    ? `ses_…${value.slice(-6)}`
    : `${value.slice(0, 6)}…${value.slice(-4)}`;
}

export function boardFilePath(rootID) {
  return path.join(getBoardsDir(), sanitizeId(rootID) + ".jsonl");
}

export function dmThreadId(rootA, rootB) {
  const sorted = [sanitizeId(rootA), sanitizeId(rootB)].sort();
  return `dm--${sorted[0]}--${sorted[1]}`;
}

export function parseDmFilename(filename) {
  const name = String(filename ?? "");
  if (!name || name.includes(".archive-")) return null;
  const match = /^dm--([A-Za-z0-9._-]+)--([A-Za-z0-9._-]+)\.jsonl$/.exec(name);
  return match ? [match[1], match[2]] : null;
}

export function dmFilePath(rootA, rootB) {
  return path.join(getBoardsDir(), dmThreadId(rootA, rootB) + ".jsonl");
}

export function formatBoardEntry(entry) {
  const from = entry.from ? String(entry.from) : "unknown";
  const who = entry.label ? `${entry.label} (${from})` : from;
  return `#${entry.id} ${who}: ${entry.text}`;
}

export function formatBoardEntries(entries) {
  return entries?.length ? entries.map(formatBoardEntry).join("\n") : "(no entries)";
}

export function formatDmEntry(entry) {
  const from = entry.from ? String(entry.from) : "unknown";
  const who = entry.label ? `${entry.label} (${from})` : from;
  return `#${entry.id} ${who} -> ${entry.to}: ${entry.text}`;
}

export function formatDmEntries(entries) {
  return entries?.length ? entries.map(formatDmEntry).join("\n") : "(no messages)";
}

function readJsonlEntries(filePath) {
  if (!fs.existsSync(filePath)) return { entries: [], last_id: 0, updated_at: null };
  const entries = [];
  let last_id = 0;
  let updated_at = null;
  for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    if (typeof entry.id !== "number" || !Number.isFinite(entry.id)) continue;
    entries.push(entry);
    if (entry.id > last_id) last_id = entry.id;
    if (typeof entry.ts === "string") updated_at = entry.ts;
  }
  return { entries, last_id, updated_at };
}

function selectEntries(entries, opts, defaultLimit) {
  const sinceId = opts?.since_id;
  const matched = entries.filter((entry) => sinceId == null || entry.id > Number(sinceId));
  let limit = Math.floor(Number(opts?.limit ?? defaultLimit));
  if (!Number.isFinite(limit) || limit < 1) limit = defaultLimit;
  return { matched, limited: matched.slice(-limit) };
}

function archiveFile(filePath, baseName) {
  if (!fs.existsSync(filePath) || fs.statSync(filePath).size === 0) return null;
  const dir = path.dirname(filePath);
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  let archiveName = `${baseName}.archive-${stamp}.jsonl`;
  for (let counter = 1; fs.existsSync(path.join(dir, archiveName)); counter += 1) {
    archiveName = `${baseName}.archive-${stamp}-${counter}.jsonl`;
  }
  fs.renameSync(filePath, path.join(dir, archiveName));
  return archiveName;
}

function enqueue(filePath, fn) {
  const prev = queues.get(filePath) || Promise.resolve();
  const result = prev.then(fn);
  const tail = result.then(
    () => {},
    () => {},
  );
  queues.set(filePath, tail);
  tail.then(() => {
    if (queues.get(filePath) === tail) queues.delete(filePath);
  });
  return result;
}

export function readBoard(rootID, opts = {}) {
  const root = sanitizeId(rootID);
  const { entries, last_id } = readJsonlEntries(boardFilePath(root));
  const { matched, limited } = selectEntries(entries, opts, 30);
  return {
    root_session_id: root,
    entries: limited,
    total: matched.length,
    last_id,
  };
}

export async function appendBoard(rootID, { from, label, text } = {}) {
  const root = sanitizeId(rootID);
  const filePath = boardFilePath(root);
  const body = text == null ? "" : String(text).trim();
  if (!body) throw new Error("text must be a non-empty string");
  const cleanLabel = label == null ? "" : String(label).trim();

  return enqueue(filePath, () => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const id = readJsonlEntries(filePath).last_id + 1;
    const entry = {
      id,
      ts: new Date().toISOString(),
      from: from == null ? "" : String(from),
      ...(cleanLabel ? { label: cleanLabel } : {}),
      text: body,
    };
    fs.appendFileSync(filePath, JSON.stringify(entry) + "\n", "utf8");
    return entry;
  });
}

export async function clearBoard(rootID) {
  const root = sanitizeId(rootID);
  const filePath = boardFilePath(root);
  return enqueue(filePath, () => ({
    root_session_id: root,
    archived_to: archiveFile(filePath, root),
  }));
}

export function readDm(rootA, rootB, opts = {}) {
  const { entries, last_id } = readJsonlEntries(dmFilePath(rootA, rootB));
  const { matched, limited } = selectEntries(entries, opts, 50);
  return {
    peer: sanitizeId(rootB),
    thread_id: dmThreadId(rootA, rootB),
    entries: limited,
    total: matched.length,
    last_id,
  };
}

export async function appendDm(rootA, rootB, { from, from_root, to, to_root, label, text } = {}) {
  const filePath = dmFilePath(rootA, rootB);
  const body = text == null ? "" : String(text).trim();
  if (!body) throw new Error("text must be a non-empty string");
  const cleanLabel = label == null ? "" : String(label).trim();

  return enqueue(filePath, () => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const id = readJsonlEntries(filePath).last_id + 1;
    const entry = {
      id,
      ts: new Date().toISOString(),
      from: String(from ?? ""),
      from_root: sanitizeId(from_root || rootA),
      to: String(to ?? ""),
      to_root: sanitizeId(to_root || rootB),
      ...(cleanLabel ? { label: cleanLabel } : {}),
      text: body,
    };
    fs.appendFileSync(filePath, JSON.stringify(entry) + "\n", "utf8");
    return entry;
  });
}

export async function clearDm(rootA, rootB) {
  const threadId = dmThreadId(rootA, rootB);
  const filePath = dmFilePath(rootA, rootB);
  return enqueue(filePath, () => ({
    peer: sanitizeId(rootB),
    archived_to: archiveFile(filePath, threadId),
  }));
}

export function listDmThreads(rootID) {
  const root = rootID ? sanitizeId(rootID) : "";
  if (!root) return { root_session_id: "", threads: [] };
  const threads = [];
  const dir = getBoardsDir();
  if (fs.existsSync(dir)) {
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!d.isFile() || !d.name.endsWith(".jsonl")) continue;
      const pair = parseDmFilename(d.name);
      if (!pair || (pair[0] !== root && pair[1] !== root)) continue;
      const peer = pair[0] === root ? pair[1] : pair[0];
      const { entries, last_id, updated_at } = readJsonlEntries(path.join(dir, d.name));
      if (entries.length === 0) continue;
      threads.push({
        peer,
        count: entries.length,
        last_id,
        updated_at,
        last_text: entries[entries.length - 1].text,
      });
    }
  }
  threads.sort((a, b) => {
    if (a.updated_at !== b.updated_at) {
      if (!a.updated_at) return 1;
      if (!b.updated_at) return -1;
      return a.updated_at < b.updated_at ? 1 : -1;
    }
    return a.peer < b.peer ? -1 : a.peer > b.peer ? 1 : 0;
  });
  return { root_session_id: root, threads };
}

export function _resetCache() {
  queues.clear();
}
