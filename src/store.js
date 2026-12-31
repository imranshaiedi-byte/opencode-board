import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Share per-room write queue across location-scoped plugin instances in the same process.
const QUEUES_KEY = Symbol.for("opencode-board.queues");
const queues = globalThis[QUEUES_KEY] || (globalThis[QUEUES_KEY] = new Map());

export function getBoardsDir() {
  return process.env.OPENCODE_BOARD_DIR || path.join(os.homedir(), ".local", "state", "opencode", "boards");
}

export function sanitizeRoom(name) {
  const cleaned = String(name ?? "")
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/\.{2,}/g, ".")
    .replace(/^[.-]+|[.-]+$/g, "")
    .slice(0, 64)
    .replace(/^[.-]+|[.-]+$/g, "");
  return cleaned || "default";
}

export function roomFilePath(room) {
  return path.join(getBoardsDir(), sanitizeRoom(room) + ".jsonl");
}

export function normalizeSessionRef(raw) {
  return String(raw ?? "")
    .trim()
    .replace(/^@?(?:session:)?/i, "")
    .trim();
}

export function parseMentions(text) {
  const ids = [];
  const seen = new Set();
  for (const match of String(text ?? "").matchAll(/@(?:session:)?(ses_[A-Za-z0-9_-]+)/g)) {
    if (!seen.has(match[1])) {
      seen.add(match[1]);
      ids.push(match[1]);
    }
  }
  return ids;
}

export function shortSession(id) {
  if (!id) return "unknown";
  const value = String(id);
  if (value === "human" || value.length <= 12) return value;
  return value.startsWith("ses_")
    ? `ses_…${value.slice(-6)}`
    : `${value.slice(0, 6)}…${value.slice(-4)}`;
}

export function formatEntry(entry) {
  const from = entry.from ? String(entry.from) : "unknown";
  const who = entry.label ? `${entry.label} (${from})` : from;
  const mentionPart = entry.mentions?.length ? ` -> ${entry.mentions.join(", ")}` : "";
  return `#${entry.id} ${who}${mentionPart}: ${entry.text}`;
}

export function formatEntries(entries) {
  return entries?.length ? entries.map(formatEntry).join("\n") : "(no entries)";
}

function readBoardRaw(filePath, safeRoom) {
  const memberSet = new Set();
  if (safeRoom.startsWith("ses_")) memberSet.add(safeRoom);
  if (!fs.existsSync(filePath)) {
    return { exists: false, entries: [], members: [...memberSet], last_id: 0, updated_at: null };
  }

  const entries = [];
  let last_id = 0;
  let updated_at = null;
  for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) continue;
    if (obj._meta === "members" && Array.isArray(obj.members)) {
      for (const member of obj.members) {
        if (typeof member === "string" && member.trim()) memberSet.add(member.trim());
      }
      if (typeof obj.ts === "string") updated_at = obj.ts;
    } else if (typeof obj.id === "number" && Number.isFinite(obj.id)) {
      entries.push(obj);
      if (obj.id > last_id) last_id = obj.id;
      if (typeof obj.ts === "string") updated_at = obj.ts;
    }
  }
  return { exists: true, entries, members: [...memberSet], last_id, updated_at };
}

export function getBoardInfo(room) {
  const safeRoom = sanitizeRoom(room);
  const raw = readBoardRaw(roomFilePath(safeRoom), safeRoom);
  return { room: safeRoom, ...raw };
}

export function isMember(boardInfo, rootSessionID) {
  if (!rootSessionID) return false;
  if (boardInfo.room === rootSessionID) return true;
  return Array.isArray(boardInfo.members) && boardInfo.members.includes(rootSessionID);
}

export function listBoardsForMember(rootSessionID) {
  const root = rootSessionID ? sanitizeRoom(rootSessionID) : "";
  if (!root) return { root_session_id: "", default_room: "", recommended_room: "", rooms: [] };

  const boards = new Map();
  const dir = getBoardsDir();
  if (fs.existsSync(dir)) {
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!d.isFile() || !d.name.endsWith(".jsonl") || d.name.includes(".archive-")) continue;
      const room = sanitizeRoom(d.name.slice(0, -".jsonl".length));
      const info = getBoardInfo(room);
      if (!isMember(info, root)) continue;
      boards.set(info.room, {
        id: info.room,
        own: info.room === root,
        count: info.entries.length,
        last_id: info.last_id,
        members: info.members,
        updated_at: info.updated_at,
      });
    }
  }
  if (!boards.has(root)) {
    boards.set(root, { id: root, own: true, count: 0, last_id: 0, members: [root], updated_at: null });
  }

  const rooms = [...boards.values()].sort((a, b) => {
    if (a.own !== b.own) return a.own ? -1 : 1;
    if (a.updated_at !== b.updated_at) {
      if (!a.updated_at) return 1;
      if (!b.updated_at) return -1;
      return a.updated_at < b.updated_at ? 1 : -1;
    }
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  const ownBoard = rooms[0];
  const shared = rooms.slice(1);
  let recommended_room = root;
  if (ownBoard.count === 0 && shared.length > 0) {
    recommended_room = (shared.find((r) => r.count > 0) || shared[0]).id;
  }
  return { root_session_id: root, default_room: root, recommended_room, rooms };
}

export function readRoom(room, opts = {}) {
  const info = getBoardInfo(room);
  const { since_id } = opts || {};
  const matched = info.entries.filter((entry) => since_id == null || entry.id > Number(since_id));

  let limit = Math.floor(Number(opts?.limit ?? 30));
  if (!Number.isFinite(limit) || limit < 1) limit = 30;
  return {
    room: info.room,
    entries: matched.slice(-limit),
    total: matched.length,
    last_id: info.last_id,
    members: info.members,
    exists: info.exists,
  };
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

function cleanRefs(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    const id = normalizeSessionRef(raw);
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

export async function appendEntry(room, { from, label, text, mentions, addMembers } = {}) {
  const safeRoom = sanitizeRoom(room);
  const filePath = roomFilePath(safeRoom);
  const body = text == null ? "" : String(text).trim();
  if (!body) throw new Error("text must be a non-empty string");
  const cleanMentions = cleanRefs(mentions);
  const cleanAddMembers = cleanRefs(addMembers);

  return enqueue(filePath, () => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const raw = readBoardRaw(filePath, safeRoom);
    const prevMembers = new Set(raw.members);
    const nextMembers = new Set(raw.members);
    if (safeRoom.startsWith("ses_")) nextMembers.add(safeRoom);
    const invited = [];
    for (const member of cleanAddMembers) {
      if (!nextMembers.has(member)) {
        nextMembers.add(member);
        invited.push(member);
      }
    }

    const ts = new Date().toISOString();
    const lines = [];
    if ((!raw.exists || nextMembers.size > prevMembers.size) && nextMembers.size > 0) {
      lines.push(JSON.stringify({ _meta: "members", members: [...nextMembers], ts }));
    }
    const entry = {
      id: raw.last_id + 1,
      ts,
      from: from == null ? "" : String(from),
      ...(label ? { label: String(label) } : {}),
      text: body,
      ...(cleanMentions.length ? { mentions: cleanMentions } : {}),
    };
    lines.push(JSON.stringify(entry));
    fs.appendFileSync(filePath, lines.join("\n") + "\n", "utf8");
    return { entry, members: [...nextMembers], invited };
  });
}

export async function clearRoom(room) {
  const safeRoom = sanitizeRoom(room);
  const filePath = roomFilePath(safeRoom);
  return enqueue(filePath, () => {
    if (!fs.existsSync(filePath) || fs.statSync(filePath).size === 0) {
      return { room: safeRoom, archived_to: null };
    }
    const dir = path.dirname(filePath);
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
    let archiveName = `${safeRoom}.archive-${stamp}.jsonl`;
    for (let counter = 1; fs.existsSync(path.join(dir, archiveName)); counter += 1) {
      archiveName = `${safeRoom}.archive-${stamp}-${counter}.jsonl`;
    }
    fs.renameSync(filePath, path.join(dir, archiveName));
    return { room: safeRoom, archived_to: archiveName };
  });
}

export function _resetCache() {
  queues.clear();
}
