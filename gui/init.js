"use strict";

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const ROOM_LIMIT = 200;
const GROUP_WINDOW_MS = 5 * 60 * 1000;
const AVATAR_TOKENS = [
  "avatar-blue",
  "avatar-purple",
  "avatar-cyan",
  "avatar-green",
  "avatar-orange",
  "avatar-pink",
  "avatar-yellow",
  "avatar-red",
];

function shortId(id) {
  const s = String(id || "");
  if (s.length <= 12) return s;
  if (s.startsWith("ses_")) return "ses_\u2026" + s.slice(-6);
  return s.slice(0, 6) + "\u2026" + s.slice(-4);
}

function folderName(dir) {
  const parts = String(dir || "").split(/[\\/]/);
  for (let i = parts.length - 1; i >= 0; i--) {
    if (parts[i]) return parts[i];
  }
  return "";
}

function fmt12h(hours, minutes) {
  const suffix = hours >= 12 ? "PM" : "AM";
  const h12 = hours % 12 || 12;
  const mm = (minutes < 10 ? "0" : "") + minutes;
  return h12 + ":" + mm + " " + suffix;
}

function fmtTime(ts, sys) {
  if (!ts) return "";
  const ms = Date.parse(ts);
  if (Number.isNaN(ms)) {
    const s = String(ts);
    return s.length >= 16 ? s.slice(11, 16) : s;
  }
  if (sys && typeof sys.UtcOffset === "function") {
    try {
      const offsetSec = Number(sys.UtcOffset(ms));
      if (Number.isFinite(offsetSec)) {
        const local = new Date(ms + offsetSec * 1000);
        return fmt12h(local.getUTCHours(), local.getUTCMinutes());
      }
    } catch (_) {
      // Fall back to JS Date local time below.
    }
  }
  const d = new Date(ms);
  return fmt12h(d.getHours(), d.getMinutes());
}

function hashToken(seed) {
  const s = String(seed || "");
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return AVATAR_TOKENS[(h >>> 0) % AVATAR_TOKENS.length];
}

function avatarInitial(name) {
  const s = String(name || "").trim();
  if (!s) return "?";
  const match = s.match(/[A-Za-z0-9]/);
  return (match ? match[0] : s.charAt(0)).toUpperCase();
}

function isGroupedWithPrev(prev, curr) {
  if (!prev || !curr) return false;
  if (String(prev.from || "") !== String(curr.from || "")) return false;
  if (String(prev.from_root || "") !== String(curr.from_root || "")) return false;
  if (String(prev.label || "") !== String(curr.label || "")) return false;
  if (Array.isArray(curr.mentions) && curr.mentions.length > 0) return false;
  const t1 = Date.parse(prev.ts || "");
  const t2 = Date.parse(curr.ts || "");
  if (!Number.isNaN(t1) && !Number.isNaN(t2) && Math.abs(t2 - t1) > GROUP_WINDOW_MS) {
    return false;
  }
  return true;
}

function unwrapRpc(res) {
  const j = res && res.json;
  if (j && typeof j === "object" && "output" in j && j.output && typeof j.output === "object") {
    return j.output;
  }
  return j && typeof j === "object" ? j : {};
}

function rpcError(res) {
  if (!res) return "No response from board server";
  if (res.error) return String(res.error);
  if (res.json && typeof res.json === "object") {
    if (res.json.message) return String(res.json.message);
    if (res.json.error) return String(res.json.error);
  }
  if (res.status) return "Request failed (" + res.status + ")";
  if (res.text) return String(res.text).slice(0, 200);
  return "Request failed";
}

function errText(e) {
  if (!e) return "Unknown error";
  return e.message ? String(e.message) : String(e);
}

module.exports = plugin.defineWindow((ctx) => {
  const get = (name) => {
    try {
      return ctx.GetService(name) || null;
    } catch (_) {
      return null;
    }
  };
  const Layout = get("Layout");
  const Menu = get("Menu");
  const Server = get("Server");
  const Sessions = get("Sessions");
  const System = get("System");
  const Tabs = get("Tabs");
  const Toast = get("Toast");

  const changed = ctx.CreateSignal();
  const editor = ctx.CreateEditor("");

  const state = {
    lastSessionId: "",
    lastDirectory: null,
    rootSessionId: "",
    view: "swarm",
    userChoseView: false,
    boardEntries: [],
    dmThreads: [],
    selectedPeer: "",
    dmEntries: [],
    loadedDmPeer: "",
    loading: false,
    sending: false,
    clearing: false,
    error: "",
    attempt: 0,
    scrollToIndex: null,
  };

  function currentSessionId() {
    if (state.lastSessionId) return state.lastSessionId;
    if (Sessions && typeof Sessions.Routed === "function") {
      const s = Sessions.Routed();
      if (s && s.id) return String(s.id);
    }
    return "";
  }

  function sessionInfo(id) {
    if (!id || !Sessions || typeof Sessions.Get !== "function") return null;
    try {
      return Sessions.Get(id) || null;
    } catch (_) {
      return null;
    }
  }

  function sessionTitleOf(id) {
    const s = sessionInfo(id);
    return s && s.title ? String(s.title).trim() : "";
  }

  function peerLabel(peer) {
    const id = String(peer || "");
    if (!id) return "";
    const s = sessionInfo(id);
    const title = (s && String(s.title || "").trim()) || shortId(id);
    const repo = s ? folderName(s.directory) : "";
    return repo ? title + " \u00b7 " + repo : title;
  }

  function peerShortName(peer) {
    const id = String(peer || "");
    if (!id) return "";
    const title = sessionTitleOf(id);
    if (title) return title.length > 24 ? title.slice(0, 23) + "\u2026" : title;
    return shortId(id);
  }

  function mentionLabel(id) {
    const s = sessionInfo(id);
    if (s && s.title && String(s.title).trim()) {
      const t = String(s.title).trim();
      return t.length > 26 ? t.slice(0, 25) + "\u2026" : t;
    }
    return shortId(id);
  }

  function rootOf(sessionId) {
    let cur = sessionId;
    const seen = new Set();
    for (let i = 0; i < 16 && cur && !seen.has(cur); i++) {
      seen.add(cur);
      const s = sessionInfo(cur);
      if (!s || !s.parentId) break;
      cur = String(s.parentId);
    }
    return cur;
  }

  function senderDisplay(entry) {
    const from = entry && entry.from ? String(entry.from) : "";
    const rawLabel = entry && entry.label ? String(entry.label).trim() : "";
    const isHuman = from === "human";
    if (isHuman) {
      const name = !rawLabel || rawLabel.toLowerCase() === "you" ? "You" : rawLabel;
      return { name: name, tag: "", tagMono: false, isHuman: true, copyableId: "" };
    }
    const s = sessionInfo(from);
    const title = s && s.title ? String(s.title).trim() : "";
    const fromRoot = entry && entry.from_root ? String(entry.from_root) : "";
    const ownDm = state.view === "dm" && !!fromRoot && fromRoot === state.rootSessionId;
    let tag = from ? shortId(from) : "";
    let tagMono = true;
    if (s && s.parentId) {
      const rootId = rootOf(from);
      if (rootId && rootId !== from) {
        const rootName = mentionLabel(rootId);
        tag = "\u21b3 " + rootName;
        tagMono = false;
      }
    }
    if (rawLabel) {
      return {
        name: rawLabel,
        tag: tag,
        tagMono: tagMono,
        isHuman: false,
        copyableId: from.startsWith("ses_") ? from : "",
      };
    }
    if (ownDm) {
      const ownName = title || "This session";
      return {
        name: ownName.length > 28 ? ownName.slice(0, 27) + "\u2026" : ownName,
        tag: tag,
        tagMono: tagMono,
        isHuman: false,
        copyableId: from.startsWith("ses_") ? from : "",
      };
    }
    if (title) {
      return {
        name: title.length > 28 ? title.slice(0, 27) + "\u2026" : title,
        tag: tag,
        tagMono: tagMono,
        isHuman: false,
        copyableId: from.startsWith("ses_") ? from : "",
      };
    }
    return {
      name: shortId(from) || "Agent",
      tag: s && s.parentId ? tag : "",
      tagMono: tagMono,
      isHuman: false,
      copyableId: from.startsWith("ses_") ? from : "",
    };
  }

  function copyMention(sessionId) {
    if (!sessionId || !System || typeof System.CopyText !== "function") return;
    System.CopyText("@session:" + sessionId);
    if (Toast && typeof Toast.Info === "function") {
      Toast.Info("Copied mention", "@session:" + shortId(sessionId));
    }
  }

  function findOpenTab(sessionId) {
    if (!sessionId || !Tabs || typeof Tabs.List !== "function") return null;
    try {
      const list = Tabs.List();
      if (!Array.isArray(list)) return null;
      return list.find((t) => t && t.sessionId === sessionId) || null;
    } catch (_) {
      return null;
    }
  }

  function openSessionTab(sessionId) {
    if (!sessionId || !Tabs) return;
    const existing = findOpenTab(sessionId);
    if (existing && typeof Tabs.Focus === "function") {
      Tabs.Focus(existing.id);
      return;
    }
    if (typeof Tabs.Open === "function") {
      const s = sessionInfo(sessionId);
      Tabs.Open({
        sessionId: sessionId,
        server: s && s.serverId ? String(s.serverId) : undefined,
        focus: true,
      });
    }
  }

  function boardParticipants(entries) {
    const out = [];
    const seen = new Set();
    const labelById = {};
    if (Array.isArray(entries)) {
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i];
        if (!e) continue;
        if (typeof e.from === "string" && e.from.startsWith("ses_") && e.label && !labelById[e.from]) {
          labelById[e.from] = String(e.label).trim();
        }
      }
    }
    const add = (id) => {
      if (typeof id !== "string" || !id.startsWith("ses_") || seen.has(id)) return;
      seen.add(id);
      out.push({ id: id, label: labelById[id] || "" });
    };
    add(state.rootSessionId);
    add(currentSessionId());
    if (Array.isArray(entries)) {
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i];
        if (!e) continue;
        add(e.from);
        if (Array.isArray(e.mentions)) {
          for (let j = 0; j < e.mentions.length; j++) add(e.mentions[j]);
        }
      }
    }
    return out;
  }

  async function openMembersMenu(participants) {
    if (!Menu || typeof Menu.OpenAsync !== "function" || !Array.isArray(participants) || !participants.length) {
      return;
    }
    const curId = currentSessionId();
    const byId = new Map();
    for (let i = 0; i < participants.length; i++) {
      byId.set(participants[i].id, participants[i]);
    }

    // Group subagents under their nearest ancestor present in the participant list.
    const childrenOf = new Map();
    const roots = [];
    let hasSubagents = false;
    for (let i = 0; i < participants.length; i++) {
      const p = participants[i];
      const s = sessionInfo(p.id);
      let attachParent = null;
      if (s && s.parentId) {
        hasSubagents = true;
        let cur = String(s.parentId);
        const seen = new Set([p.id]);
        for (let hop = 0; hop < 16 && cur && !seen.has(cur); hop++) {
          seen.add(cur);
          if (byId.has(cur)) {
            attachParent = cur;
            break;
          }
          const ps = sessionInfo(cur);
          cur = ps && ps.parentId ? String(ps.parentId) : "";
        }
      }
      if (attachParent) {
        if (!childrenOf.has(attachParent)) childrenOf.set(attachParent, []);
        childrenOf.get(attachParent).push(p);
      } else {
        roots.push(p);
      }
    }

    const items = [];
    const pushNode = (p, prefix, isChild) => {
      const id = p.id;
      const s = sessionInfo(id);
      const tab = findOpenTab(id);
      const isCurrent = id === curId;
      const isSubagent = isChild || !!(s && s.parentId);
      const exists = !!(s || tab);
      const rawTitle =
        (s && s.title && String(s.title).trim()) ||
        (tab && tab.title && String(tab.title).trim()) ||
        p.label ||
        shortId(id);
      const repo = folderName((s && s.directory) || (tab && tab.directory));
      let detail;
      if (isSubagent) {
        detail = isCurrent ? "subagent \u00b7 current" : exists ? "subagent" : "subagent \u00b7 deleted";
      } else if (isCurrent) {
        detail = repo ? repo + " \u00b7 current" : "current";
      } else if (!exists) {
        detail = "deleted";
      } else {
        detail = repo || shortId(id);
      }
      items.push({
        id: id,
        title: prefix + rawTitle,
        detail: detail,
        checked: isCurrent,
        enabled: exists,
      });

      const kids = childrenOf.get(id) || [];
      for (let k = 0; k < kids.length; k++) {
        const last = k === kids.length - 1;
        const branch = last ? "\u2514 " : "\u251c ";
        const indent = isChild ? prefix.replace(/\u251c $/, "\u2502 ").replace(/\u2514 $/, "  ") : "  ";
        pushNode(kids[k], indent + branch, true);
      }
    };

    for (let i = 0; i < roots.length; i++) {
      if (i > 0 && hasSubagents) {
        items.push({ kind: "separator" });
      }
      pushNode(roots[i], "", false);
    }

    const picked = await Menu.OpenAsync({
      anchorKey: "board.members",
      side: "bottom",
      align: "end",
      label: "Agents in this session",
      minWidth: 260,
      items: items,
    });
    if (picked && picked !== curId) {
      openSessionTab(picked);
    }
  }

  function isLive() {
    return !!(Server && typeof Server.IsLive === "function" && Server.IsLive());
  }

  function rpcOpts() {
    let dir = state.lastDirectory;
    if (!dir && Sessions && typeof Sessions.Routed === "function") {
      const s = Sessions.Routed();
      if (s && s.directory) dir = String(s.directory);
    }
    return dir ? { directory: dir } : undefined;
  }

  function runAsync(fn) {
    task.spawn(async () => {
      try {
        await fn();
      } catch (e) {
        state.error = errText(e);
        changed.Fire();
      }
    });
  }

  function mergeEntries(fetched, existing) {
    const out = Array.isArray(fetched) ? fetched.slice() : [];
    let maxId = 0;
    for (let i = 0; i < out.length; i++) {
      const e = out[i];
      if (e && typeof e.id === "number" && e.id > maxId) maxId = e.id;
    }
    if (Array.isArray(existing)) {
      for (let i = 0; i < existing.length; i++) {
        const e = existing[i];
        if (!e || e.id == null) continue;
        if (out.some((x) => x && x.id === e.id)) continue;
        // Keep live posts that arrived while the read was in flight.
        if (typeof e.id === "number" && e.id <= maxId) continue;
        out.push(e);
      }
    }
    return out;
  }

  function upsertDmThread(peer, entry) {
    if (!peer) return;
    const prev = state.dmThreads.find((t) => t && t.peer === peer) || null;
    const entryId = entry && typeof entry.id === "number" ? entry.id : null;
    const isNew = entryId == null || !prev || !((prev.last_id || 0) >= entryId);
    const next = {
      peer: peer,
      count: (prev && prev.count ? prev.count : 0) + (isNew ? 1 : 0),
      last_id: entryId != null ? Math.max((prev && prev.last_id) || 0, entryId) : (prev && prev.last_id) || 0,
      updated_at: entry && entry.ts ? String(entry.ts) : (prev && prev.updated_at) || null,
      last_text: entry && entry.text != null ? String(entry.text) : (prev && prev.last_text) || "",
    };
    state.dmThreads = [next].concat(state.dmThreads.filter((t) => t && t.peer !== peer));
  }

  function appendDmEntry(entry) {
    if (!entry) return;
    if (!state.dmEntries.some((e) => e && e.id === entry.id)) {
      state.dmEntries = state.dmEntries.concat([entry]);
    }
    if (state.view === "dm") {
      state.scrollToIndex = state.dmEntries.length ? state.dmEntries.length - 1 : null;
    }
  }

  function resetSessionState() {
    state.rootSessionId = "";
    state.view = "swarm";
    state.userChoseView = false;
    state.boardEntries = [];
    state.dmThreads = [];
    state.selectedPeer = "";
    state.dmEntries = [];
    state.loadedDmPeer = "";
    state.scrollToIndex = null;
    state.error = "";
  }

  function enterSession(sessionId, directory) {
    state.lastSessionId = sessionId;
    state.lastDirectory = directory || "";
    resetSessionState();
    state.attempt++;
    state.loading = false;
    runAsync(fetchAll);
  }

  async function fetchAll() {
    const my = ++state.attempt;
    state.loading = true;
    state.error = "";
    changed.Fire();
    try {
      const sid = currentSessionId();
      if (!sid || !isLive()) return;
      const opts = rpcOpts();
      const results = await Promise.all([
        Server.RpcAsync("board", "board_read", { session_id: sid, limit: ROOM_LIMIT }, opts),
        Server.RpcAsync("board", "dm_list", { session_id: sid }, opts),
      ]);
      if (my !== state.attempt) return;
      const boardRes = results[0];
      const dmRes = results[1];
      if (!boardRes || !boardRes.ok) throw new Error(rpcError(boardRes));
      if (!dmRes || !dmRes.ok) throw new Error(rpcError(dmRes));
      const boardInfo = unwrapRpc(boardRes);
      const dmInfo = unwrapRpc(dmRes);
      const rootId =
        (typeof boardInfo.root_session_id === "string" && boardInfo.root_session_id) ||
        (typeof dmInfo.root_session_id === "string" && dmInfo.root_session_id) ||
        "";
      if (rootId) state.rootSessionId = rootId;
      state.boardEntries = mergeEntries(boardInfo.entries, state.boardEntries);
      state.dmThreads = Array.isArray(dmInfo.threads)
        ? dmInfo.threads.filter((t) => t && typeof t.peer === "string" && t.peer)
        : [];

      const prevSelected = state.selectedPeer;
      const keepSelected =
        !!prevSelected && state.dmThreads.some((t) => t && t.peer === prevSelected);
      const active = keepSelected
        ? prevSelected
        : (state.dmThreads[0] && state.dmThreads[0].peer) || "";
      if (active !== prevSelected) {
        state.dmEntries = [];
        state.loadedDmPeer = "";
      }
      state.selectedPeer = active;

      if (active) {
        const dmReadRes = await Server.RpcAsync(
          "board",
          "dm_read",
          { session_id: sid, peer: active, limit: ROOM_LIMIT },
          opts
        );
        if (my !== state.attempt) return;
        if (!dmReadRes || !dmReadRes.ok) throw new Error(rpcError(dmReadRes));
        const dmReadInfo = unwrapRpc(dmReadRes);
        if (active === state.selectedPeer) {
          state.dmEntries = mergeEntries(dmReadInfo.entries, state.dmEntries);
          state.loadedDmPeer = active;
        }
      } else {
        state.dmEntries = [];
        state.loadedDmPeer = "";
      }

      if (!state.userChoseView) {
        state.view =
          state.boardEntries.length === 0 && state.dmThreads.length > 0 && active ? "dm" : "swarm";
      }
      if (state.view === "dm" && (!active || state.dmThreads.length === 0)) {
        state.view = "swarm";
      }
      const entries = state.view === "dm" ? state.dmEntries : state.boardEntries;
      state.scrollToIndex = entries.length ? entries.length - 1 : null;
    } catch (e) {
      if (my === state.attempt) state.error = errText(e);
    } finally {
      if (my === state.attempt) {
        state.loading = false;
        changed.Fire();
      }
    }
  }

  async function reloadDm() {
    const peer = state.selectedPeer;
    const sid = currentSessionId();
    if (!peer || !sid || !isLive()) return;
    const my = ++state.attempt;
    state.loading = true;
    state.error = "";
    changed.Fire();
    try {
      const res = await Server.RpcAsync(
        "board",
        "dm_read",
        { session_id: sid, peer, limit: ROOM_LIMIT },
        rpcOpts()
      );
      if (my !== state.attempt) return;
      if (!res || !res.ok) throw new Error(rpcError(res));
      if (peer !== state.selectedPeer) return;
      const info = unwrapRpc(res);
      state.dmEntries = mergeEntries(info.entries, state.dmEntries);
      state.loadedDmPeer = peer;
      if (state.view === "dm") {
        state.scrollToIndex = state.dmEntries.length ? state.dmEntries.length - 1 : null;
      }
    } catch (e) {
      if (my === state.attempt) state.error = errText(e);
    } finally {
      if (my === state.attempt) {
        state.loading = false;
        changed.Fire();
      }
    }
  }

  function switchView(next) {
    if (next !== "swarm" && next !== "dm") return;
    if (next === state.view) return;
    state.view = next;
    state.userChoseView = true;
    state.error = "";
    const entries = next === "dm" ? state.dmEntries : state.boardEntries;
    state.scrollToIndex = entries.length ? entries.length - 1 : null;
    changed.Fire();
    if (next === "dm") {
      if (!state.selectedPeer && state.dmThreads.length > 0) {
        state.selectedPeer = state.dmThreads[0].peer;
        state.loadedDmPeer = "";
        state.dmEntries = [];
      }
      if (
        state.selectedPeer &&
        (state.loadedDmPeer !== state.selectedPeer || state.dmEntries.length === 0)
      ) {
        runAsync(reloadDm);
      }
    }
  }

  function selectPeer(peer) {
    if (!peer || peer === state.selectedPeer) return;
    state.selectedPeer = peer;
    state.dmEntries = [];
    state.loadedDmPeer = "";
    state.scrollToIndex = null;
    state.error = "";
    changed.Fire();
    runAsync(reloadDm);
  }

  async function send() {
    if (state.sending) return;
    const text = String(editor.Text() || "").trim();
    if (!text || !isLive()) return;
    const sid = currentSessionId();
    if (!sid) {
      state.error = "Open a session to post";
      changed.Fire();
      return;
    }
    const inDm = state.view === "dm";
    const peer = state.selectedPeer;
    if (inDm && !peer) {
      state.error = "No conversation selected";
      changed.Fire();
      return;
    }
    state.sending = true;
    state.error = "";
    changed.Fire();
    try {
      if (inDm) {
        const res = await Server.RpcAsync(
          "board",
          "dm_send",
          { session_id: sid, to: peer, text, label: "you" },
          rpcOpts()
        );
        if (!res || !res.ok) throw new Error(rpcError(res));
        const json = unwrapRpc(res);
        if (sid !== currentSessionId()) return;
        editor.SetText("");
        const sentPeer = typeof json.peer === "string" && json.peer ? json.peer : peer;
        if (json.entry) upsertDmThread(sentPeer, json.entry);
        if (state.selectedPeer === sentPeer) appendDmEntry(json.entry);
        if (json.delivered === false && json.error) {
          state.error = "Not delivered: " + String(json.error) + " (message saved in thread)";
        }
        changed.Fire();
        return;
      }
      const res = await Server.RpcAsync(
        "board",
        "board_post",
        { session_id: sid, text, label: "you" },
        rpcOpts()
      );
      if (!res || !res.ok) throw new Error(rpcError(res));
      const json = unwrapRpc(res);
      if (sid !== currentSessionId()) return;
      editor.SetText("");
      if (typeof json.root_session_id === "string" && json.root_session_id) {
        state.rootSessionId = json.root_session_id;
      }
      if (json.entry) {
        if (!state.boardEntries.some((e) => e && e.id === json.entry.id)) {
          state.boardEntries = state.boardEntries.concat([json.entry]);
        }
        if (state.view === "swarm") {
          state.scrollToIndex = state.boardEntries.length ? state.boardEntries.length - 1 : null;
        }
      }
      changed.Fire();
    } catch (e) {
      state.error = errText(e);
    } finally {
      state.sending = false;
      changed.Fire();
    }
  }

  function afterDmCleared(peer) {
    state.dmThreads = state.dmThreads.filter((t) => t && t.peer !== peer);
    if (peer !== state.selectedPeer) return;
    state.attempt++;
    state.loading = false;
    state.dmEntries = [];
    state.loadedDmPeer = "";
    state.scrollToIndex = null;
    const next = state.dmThreads[0] && state.dmThreads[0].peer ? state.dmThreads[0].peer : "";
    state.selectedPeer = next;
    if (!next) {
      state.view = "swarm";
      state.scrollToIndex = state.boardEntries.length ? state.boardEntries.length - 1 : null;
    } else if (state.view === "dm") {
      runAsync(reloadDm);
    }
  }

  async function archive() {
    if (state.clearing) return;
    const sid = currentSessionId();
    if (!sid || !isLive()) return;
    const inDm = state.view === "dm";
    const peer = state.selectedPeer;
    if (inDm && !peer) return;
    state.clearing = true;
    state.error = "";
    changed.Fire();
    try {
      if (inDm) {
        const res = await Server.RpcAsync(
          "board",
          "dm_clear",
          { session_id: sid, peer },
          rpcOpts()
        );
        if (!res || !res.ok) throw new Error(rpcError(res));
        if (sid !== currentSessionId()) return;
        const json = unwrapRpc(res);
        const clearedPeer = typeof json.peer === "string" && json.peer ? json.peer : peer;
        afterDmCleared(clearedPeer);
        if (Toast && typeof Toast.Info === "function") {
          Toast.Info("Conversation archived");
        }
      } else {
        const res = await Server.RpcAsync(
          "board",
          "board_clear",
          { session_id: sid },
          rpcOpts()
        );
        if (!res || !res.ok) throw new Error(rpcError(res));
        if (sid !== currentSessionId()) return;
        state.attempt++;
        state.loading = false;
        state.boardEntries = [];
        if (state.view === "swarm") state.scrollToIndex = null;
        if (Toast && typeof Toast.Info === "function") {
          Toast.Info("Board archived");
        }
      }
    } catch (e) {
      state.error = errText(e);
    } finally {
      state.clearing = false;
      changed.Fire();
    }
  }

  function handleEvent(ev) {
    if (!ev || !ev.type) return;
    const data = ev.data || {};
    const myRoot = state.rootSessionId;
    if (!myRoot) return;

    if (ev.type === "rpc.board.board_posted") {
      if (data.root_session_id !== myRoot) return;
      const entry = data.entry;
      if (entry && !state.boardEntries.some((e) => e && e.id === entry.id)) {
        state.boardEntries = state.boardEntries.concat([entry]);
      }
      if (state.view === "swarm") {
        state.scrollToIndex = state.boardEntries.length ? state.boardEntries.length - 1 : null;
      }
      changed.Fire();
      return;
    }

    if (ev.type === "rpc.board.board_cleared") {
      if (data.root_session_id !== myRoot) return;
      if (state.view === "swarm") {
        state.attempt++;
        state.loading = false;
        state.scrollToIndex = null;
      }
      state.boardEntries = [];
      changed.Fire();
      return;
    }

    if (ev.type === "rpc.board.dm_posted") {
      const fromRoot = data.from_root != null ? String(data.from_root) : "";
      const toRoot = data.to_root != null ? String(data.to_root) : "";
      if (fromRoot !== myRoot && toRoot !== myRoot) return;
      const peer = fromRoot === myRoot ? toRoot : fromRoot;
      if (!peer) return;
      const entry = data.entry;
      upsertDmThread(peer, entry);
      if (!state.selectedPeer) {
        state.selectedPeer = peer;
        state.loadedDmPeer = "";
        state.dmEntries = [];
      }
      const autoSwitch =
        !state.userChoseView && state.view === "swarm" && state.boardEntries.length === 0;
      if (autoSwitch) {
        state.view = "dm";
        if (state.selectedPeer !== peer) {
          state.selectedPeer = peer;
          state.loadedDmPeer = "";
          state.dmEntries = [];
        }
      }
      const needLoad =
        state.view === "dm" && peer === state.selectedPeer && state.loadedDmPeer !== peer;
      if (!needLoad && peer === state.selectedPeer) {
        appendDmEntry(entry);
      }
      if (autoSwitch && peer === state.selectedPeer && !needLoad) {
        state.scrollToIndex = state.dmEntries.length ? state.dmEntries.length - 1 : null;
      }
      changed.Fire();
      if (needLoad) runAsync(reloadDm);
      return;
    }

    if (ev.type === "rpc.board.dm_cleared") {
      const a = data.peer_a != null ? String(data.peer_a) : "";
      const b = data.peer_b != null ? String(data.peer_b) : "";
      if (a !== myRoot && b !== myRoot) return;
      const peer = a === myRoot ? b : a;
      if (!peer) return;
      state.dmThreads = state.dmThreads.filter((t) => t && t.peer !== peer);
      if (peer === state.selectedPeer) {
        if (state.view === "dm") {
          state.attempt++;
          state.loading = false;
        }
        state.dmEntries = [];
        state.loadedDmPeer = "";
        state.scrollToIndex = null;
        const next = state.dmThreads[0] && state.dmThreads[0].peer ? state.dmThreads[0].peer : "";
        state.selectedPeer = next;
        if (!next) {
          state.view = "swarm";
          state.scrollToIndex = state.boardEntries.length ? state.boardEntries.length - 1 : null;
        } else if (state.view === "dm") {
          runAsync(reloadDm);
        }
      }
      changed.Fire();
    }
  }

  function togglePanel() {
    if (Layout && typeof Layout.TogglePanel === "function") Layout.TogglePanel("board");
  }

  function renderAvatar(sender) {
    const fill = sender.isHuman ? "accent" : hashToken(sender.name + ":" + sender.tag);
    const ink = sender.isHuman ? "text-on-accent" : "avatar-text";
    return ui.box(
      {
        w: 22,
        h: 22,
        radius: 11,
        fill: fill,
        border: sender.isHuman ? undefined : "avatar-ring",
        borderWidth: sender.isHuman ? undefined : 1,
        center: true,
        shrink: false,
        mt: 1,
      },
      [
        ui.text(avatarInitial(sender.name), {
          size: 11,
          weight: "semibold",
          color: ink,
          noWrap: true,
        }),
      ]
    );
  }

  function renderMentions(view, mentions) {
    const chips = [
      ui.icon("arrow-right", { size: 11, color: "icon-weaker" }),
    ];
    for (let i = 0; i < mentions.length; i++) {
      const targetId = mentions[i];
      const canOpen = !!(sessionInfo(targetId) || findOpenTab(targetId));
      chips.push(
        ui.box(
          {
            px: 6,
            py: 1,
            radius: 4,
            fill: "accent-subtle",
            hover: canOpen ? "surface-selected" : undefined,
            cursor: canOpen ? "pointer" : undefined,
            help: canOpen ? "Open session" : undefined,
            onPress: canOpen ? view.Handler(() => openSessionTab(targetId)) : undefined,
          },
          [
            ui.text("@" + mentionLabel(targetId), {
              size: 11,
              weight: "medium",
              color: "text-interactive",
              noWrap: true,
            }),
          ]
        )
      );
    }
    return ui.row({ gap: 5, align: "center", wrap: true }, chips);
  }

  function renderEntry(view, entries, index, inDm, panelWidth) {
    const entry = entries[index];
    if (!entry) return ui.row({}, []);
    const prev = index > 0 ? entries[index - 1] : null;
    const next = index + 1 < entries.length ? entries[index + 1] : null;
    const prevGrouped = isGroupedWithPrev(prev, entry);
    const nextGrouped = isGroupedWithPrev(entry, next);
    const sender = senderDisplay(entry);
    const mentions = Array.isArray(entry.mentions) ? entry.mentions : [];
    const time = fmtTime(entry.ts, System);
    const isRight =
      sender.isHuman ||
      (inDm && !!entry.from_root && entry.from_root === state.rootSessionId);

    const w = typeof panelWidth === "number" && panelWidth > 0 ? panelWidth : 380;
    const bubbleMaxW = Math.max(160, Math.round(w - (isRight ? 56 : 72)));

    let corners;
    if (isRight) {
      corners = [
        14,
        prevGrouped ? 6 : 4,
        nextGrouped ? 6 : 14,
        14,
      ];
    } else {
      corners = [
        prevGrouped ? 6 : 4,
        14,
        14,
        nextGrouped ? 6 : 14,
      ];
    }

    const bubbleFill = sender.isHuman
      ? "accent-subtle"
      : isRight
        ? "surface-2"
        : "surface-1";
    const bubbleBorder = sender.isHuman ? "border-base" : "border-weak";

    const bubbleBody = [];
    if (mentions.length > 0) {
      bubbleBody.push(renderMentions(view, mentions));
    }
    bubbleBody.push(
      ui.markdown({ source: String(entry.text || ""), size: "small", selectable: true })
    );

    const bubble = ui.frame(
      {
        direction: "col",
        px: 11,
        py: 7,
        gap: 4,
        fill: bubbleFill,
        border: bubbleBorder,
        borderWidth: 1,
        corners: corners,
        maxW: bubbleMaxW,
        minW: 0,
        shrink: true,
      },
      bubbleBody
    );

    const copyBtn =
      sender.copyableId && System && typeof System.CopyText === "function"
        ? ui.box(
            {
              w: 18,
              h: 18,
              radius: 5,
              center: true,
              hover: "surface-2",
              revealOnHover: true,
              cursor: "pointer",
              label: "Copy @session mention",
              help: "Copy @session mention",
              onPress: view.Handler(() => copyMention(sender.copyableId)),
            },
            [ui.icon("copy", { size: 11, color: "icon-weak" })]
          )
        : null;

    const canJumpSender = !!(
      sender.copyableId &&
      sender.copyableId !== currentSessionId() &&
      (sessionInfo(sender.copyableId) || findOpenTab(sender.copyableId))
    );
    const senderText = ui.text(sender.name, {
      size: 11,
      weight: "semibold",
      color: sender.isHuman ? "accent" : "text-strong",
      truncate: true,
    });
    const senderNode = canJumpSender
      ? ui.box(
          {
            cursor: "pointer",
            help: "Open session",
            onPress: view.Handler(() => openSessionTab(sender.copyableId)),
          },
          [senderText]
        )
      : senderText;

    const topPad = prevGrouped ? 0 : index === 0 ? 6 : 8;
    const bottomPad = nextGrouped ? 1 : 3;

    if (isRight) {
      const colKids = [];
      if (!prevGrouped) {
        const meta = [];
        if (time) {
          meta.push(
            ui.text(time, {
              size: 10,
              color: "text-faint",
              tabular: true,
              noWrap: true,
            })
          );
        }
        if (copyBtn) meta.push(copyBtn);
        meta.push(senderNode);
        colKids.push(ui.row({ gap: 6, align: "center", px: 2 }, meta));
      }
      if (prevGrouped && time) {
        colKids.push(
          ui.row({ gap: 6, align: "end", justify: "end" }, [
            ui.text(time, {
              size: 10,
              color: "text-faint",
              tabular: true,
              noWrap: true,
              revealOnHover: true,
            }),
            bubble,
          ])
        );
      } else {
        colKids.push(bubble);
      }
      return ui.box(
        {
          w: "full",
          pt: topPad,
          pb: bottomPad,
          px: 10,
          hoverGroup: true,
        },
        [
          ui.row({ w: "full", justify: "end" }, [
            ui.col({ align: "end", gap: 3, maxW: bubbleMaxW + 40, minW: 0, shrink: true }, colKids),
          ]),
        ]
      );
    }

    const colKids = [];
    if (!prevGrouped) {
      const meta = [senderNode];
      if (sender.tag) {
        meta.push(
          ui.text(sender.tag, {
            size: 10,
            color: "text-faint",
            mono: sender.tagMono,
            truncate: true,
          })
        );
      }
      if (copyBtn) meta.push(copyBtn);
      if (time) {
        meta.push(
          ui.text(time, {
            size: 10,
            color: "text-faint",
            tabular: true,
            noWrap: true,
          })
        );
      }
      colKids.push(ui.row({ gap: 6, align: "center", px: 2 }, meta));
    }
    if (prevGrouped && time) {
      colKids.push(
        ui.row({ gap: 6, align: "end" }, [
          bubble,
          ui.text(time, {
            size: 10,
            color: "text-faint",
            tabular: true,
            noWrap: true,
            revealOnHover: true,
          }),
        ])
      );
    } else {
      colKids.push(bubble);
    }

    return ui.box(
      {
        w: "full",
        pt: topPad,
        pb: bottomPad,
        px: 10,
        hoverGroup: true,
      },
      [
        ui.row({ w: "full", gap: 8, align: "start" }, [
          prevGrouped ? ui.box({ w: 22, shrink: false }, []) : renderAvatar(sender),
          ui.col({ grow: 1, shrink: true, minW: 0, align: "start", gap: 3 }, colKids),
        ]),
      ]
    );
  }

  function renderMembersButton(view, participants) {
    return ui.button({
      key: "board.members",
      text: "Swarm \u00b7 " + participants.length,
      variant: "ghost-muted",
      size: "small",
      menuTrigger: true,
      help: "View and jump to this swarm's agents",
      onPress: view.Handler(() => {
        runAsync(() => openMembersMenu(participants));
      }),
    });
  }

  function renderPeerBar(view, live, sid, activePeer) {
    if (state.dmThreads.length === 1) {
      return ui.row(
        { w: "full", px: 12, py: 6, gap: 6, align: "center" },
        [
          ui.box(
            {
              shrink: true,
              cursor: activePeer ? "pointer" : undefined,
              help: activePeer ? "Open peer session" : undefined,
              onPress: activePeer ? view.Handler(() => openSessionTab(activePeer)) : undefined,
            },
            [
              ui.row({ gap: 5, align: "center" }, [
                ui.icon("share", { size: 12, color: "accent" }),
                ui.text(peerLabel(activePeer), {
                  size: 12,
                  weight: "medium",
                  color: "text-strong",
                  truncate: true,
                }),
              ]),
            ]
          ),
          ui.spacer({ grow: 1 }),
          ui.iconButton({
            icon: "arrow-up-right",
            variant: "ghost",
            size: "small",
            label: "Open peer session",
            help: "Open peer session",
            disabled: !activePeer,
            onPress: view.Handler(() => openSessionTab(activePeer)),
          }),
        ]
      );
    }
    return ui.row(
      { w: "full", px: 12, py: 6, gap: 6, align: "center" },
      [
        ui.col({ grow: 1, shrink: true }, [
          ui.select({
            key: "board.dm-peer",
            value: activePeer,
            placeholder: "Select conversation",
            options: state.dmThreads.map((t) => ({ value: t.peer, label: peerLabel(t.peer) })),
            disabled: !sid || !live,
            onChange: view.Handler((e) => {
              const v = e && e.value;
              if (typeof v === "string" && v) selectPeer(v);
            }),
          }),
        ]),
        ui.iconButton({
          icon: "arrow-up-right",
          variant: "ghost",
          size: "small",
          label: "Open peer session",
          help: "Open peer session",
          disabled: !activePeer,
          onPress: view.Handler(() => openSessionTab(activePeer)),
        }),
      ]
    );
  }

  function renderHeader(view, live, sid) {
    const hasDms = state.dmThreads.length > 0;
    const inDm = state.view === "dm";
    const participants = boardParticipants(state.boardEntries);
    const left = [];

    if (hasDms) {
      left.push(
        ui.segmented({
          key: "board.view",
          items: [
            { id: "swarm", label: "Swarm" },
            { id: "dm", label: "DMs" },
          ],
          value: state.view,
          showLabels: true,
          onChange: view.Handler((e) => {
            const v = e && e.value;
            if (typeof v === "string") switchView(v);
          }),
        }),
        ui.spacer({ grow: 1 })
      );
      if (!inDm && participants.length > 1) {
        left.push(renderMembersButton(view, participants));
      }
    } else {
      left.push(
        ui.icon("lock", { size: 13, color: "icon-weak" }),
        ui.text(sid ? "This session" : "Board", {
          size: 13,
          weight: "semibold",
          color: "text-strong",
          truncate: true,
        }),
        ui.spacer({ grow: 1 })
      );
      if (participants.length > 1) {
        left.push(renderMembersButton(view, participants));
      }
    }

    const archiveDisabled =
      !sid ||
      !live ||
      state.clearing ||
      (inDm ? !state.selectedPeer || state.dmEntries.length === 0 : state.boardEntries.length === 0);

    const actions = [
      state.loading
        ? ui.box({ w: 26, h: 26, center: true }, [ui.loader({ size: 13 })])
        : ui.iconButton({
            icon: "refresh",
            variant: "ghost-muted",
            size: "small",
            label: "Refresh board",
            help: "Refresh",
            disabled: !sid || !live,
            onPress: view.Handler(() => {
              runAsync(fetchAll);
            }),
          }),
      ui.iconButton({
        icon: "archive",
        variant: "ghost-muted",
        size: "small",
        label: inDm ? "Archive conversation" : "Archive board",
        help: "Archive & clear",
        disabled: archiveDisabled,
        onPress: view.Handler(() => {
          runAsync(archive);
        }),
      }),
    ];

    const rows = [
      ui.row(
        {
          w: "full",
          px: 12,
          py: 8,
          gap: 6,
          align: "center",
        },
        left.concat(actions)
      ),
    ];
    if (hasDms && inDm) {
      rows.push(renderPeerBar(view, live, sid, state.selectedPeer));
    }
    rows.push(ui.divider({ color: "border-weak" }));
    return ui.col({ w: "full" }, rows);
  }

  function emptyTile(icon) {
    return ui.box(
      {
        w: 38,
        h: 38,
        radius: 10,
        fill: "surface-1",
        border: "border-weak",
        borderWidth: 1,
        center: true,
      },
      [ui.icon(icon, { size: 17, color: "icon-weak" })]
    );
  }

  function renderEmptyState(sid, isDm) {
    if (!sid) {
      return ui.col({ grow: 1, w: "full", align: "center", justify: "center", pad: 24, gap: 8 }, [
        emptyTile("comment"),
        ui.text("No active session", { size: 13, weight: "semibold", color: "text-strong" }),
        ui.text("Open a session to view its board.", {
          size: 12,
          color: "text-weak",
          textAlign: "center",
          wrap: true,
          maxW: 240,
        }),
      ]);
    }
    if (state.loading) {
      return ui.col({ grow: 1, w: "full", align: "center", justify: "center", pad: 24, gap: 10 }, [
        ui.loader({ size: 18 }),
        ui.text(isDm ? "Loading conversation\u2026" : "Loading board\u2026", {
          size: 12,
          color: "text-weak",
        }),
      ]);
    }
    const peer = state.selectedPeer;
    if (isDm) {
      return ui.col({ grow: 1, w: "full", align: "center", justify: "center", pad: 24, gap: 8 }, [
        emptyTile("share"),
        ui.text(peer ? "No messages yet" : "No conversations", {
          size: 13,
          weight: "semibold",
          color: "text-strong",
        }),
        ui.text(
          peer
            ? "Send a direct message to " +
                peerShortName(peer) +
                ". Messages here are private to this pair."
            : "Direct messages between sessions appear here.",
          {
            size: 12,
            color: "text-weak",
            textAlign: "center",
            wrap: true,
            maxW: 250,
          }
        ),
      ]);
    }
    return ui.col({ grow: 1, w: "full", align: "center", justify: "center", pad: 24, gap: 8 }, [
      emptyTile("lock"),
      ui.text("Private session board", {
        size: 13,
        weight: "semibold",
        color: "text-strong",
      }),
      ui.text(
        "Subagents in this session coordinate here automatically. Direct messages to another session appear under DMs.",
        {
          size: 12,
          color: "text-weak",
          textAlign: "center",
          wrap: true,
          maxW: 250,
        }
      ),
    ]);
  }

  function renderPanel(view, live, cv, panelWidth, widthBucket) {
    const sid = currentSessionId();
    const inDm = state.view === "dm";
    const entries = inDm ? state.dmEntries : state.boardEntries;
    const peer = state.selectedPeer;
    const sections = [];

    sections.push(renderHeader(view, live, sid));

    if (state.error) {
      sections.push(
        ui.col({ w: "full", px: 12, pt: 8 }, [
          ui.frame(
            {
              direction: "row",
              w: "full",
              fill: "status-danger-bg",
              radius: 8,
              px: 10,
              py: 6,
              gap: 8,
              align: "center",
            },
            [
              ui.icon("circle-exclamation", { size: 14, color: "status-danger-strong" }),
              ui.text(state.error, {
                size: 12,
                color: "status-danger-strong",
                wrap: true,
                grow: 1,
              }),
              ui.iconButton({
                icon: "circle-x",
                variant: "ghost",
                size: "small",
                color: "status-danger-strong",
                label: "Dismiss error",
                onPress: view.Handler(() => {
                  state.error = "";
                  changed.Fire();
                }),
              }),
            ]
          ),
        ])
      );
    }

    let body;
    if (!sid || entries.length === 0) {
      body = renderEmptyState(sid, inDm);
    } else {
      const scrollIdx =
        state.scrollToIndex == null
          ? undefined
          : Math.max(0, Math.min(state.scrollToIndex, entries.length - 1));
      body = ui.virtualList({
        w: "full",
        grow: 1,
        count: entries.length,
        estimatedRowHeight: 74,
        version: cv + ":" + widthBucket,
        rowKey: (i) => String(entries[i] && entries[i].id != null ? entries[i].id : i),
        renderRow: (i) => renderEntry(view, entries, i, inDm, panelWidth),
        gap: 2,
        scrollToIndex: scrollIdx,
      });
    }
    sections.push(ui.col({ grow: 1, w: "full", px: 4, py: 4 }, [body]));

    const submit = view.Handler(() => {
      runAsync(send);
    });
    const hasText = String(editor.Text() || "").trim().length > 0;
    const focused = typeof editor.Focused === "function" && editor.Focused();
    const disabled = state.sending || !live || !sid || (inDm && !peer);
    const placeholder = inDm
      ? peer
        ? "Message " + peerShortName(peer) + "\u2026"
        : "Message\u2026"
      : "Message swarm\u2026";

    sections.push(
      ui.col({ w: "full", px: 12, pt: 4, pb: 12 }, [
        ui.frame(
          {
            direction: "row",
            w: "full",
            fill: "surface-1",
            border: focused ? "border-strong" : "border-base",
            borderWidth: 1,
            radius: 10,
            pl: 12,
            pr: 6,
            py: 5,
            gap: 6,
            align: "center",
          },
          [
            ui.field({
              editor: editor,
              variant: "bare",
              placeholder: placeholder,
              grow: 1,
              disabled: disabled,
              onSubmit: submit,
            }),
            state.sending
              ? ui.box({ w: 26, h: 26, center: true }, [ui.loader({ size: 13 })])
              : ui.iconButton({
                  icon: "arrow-up",
                  variant: hasText && !disabled ? "submit" : "ghost-muted",
                  size: "small",
                  label: "Send message",
                  help: "Send (Enter)",
                  disabled: disabled || !hasText,
                  onPress: submit,
                }),
          ]
        ),
      ])
    );

    return ui.col({ w: "full", h: "full", fill: "bg-base", gap: 0 }, sections);
  }

  if (Sessions && typeof Sessions.Routed === "function") {
    const routed = Sessions.Routed();
    state.lastSessionId = routed && routed.id ? String(routed.id) : "";
    if (routed && routed.directory) state.lastDirectory = String(routed.directory);
  }

  if (Server && typeof Server.OnEvent === "function") {
    const sub = Server.OnEvent("rpc.board.", { allServers: true });
    if (sub && typeof sub.Connect === "function") sub.Connect(handleEvent);
  }
  if (Server && Server.Connected && typeof Server.Connected.Connect === "function") {
    Server.Connected.Connect((connected) => {
      if (connected) runAsync(fetchAll);
    });
  }
  if (Sessions && Sessions.RoutedChanged && typeof Sessions.RoutedChanged.Connect === "function") {
    Sessions.RoutedChanged.Connect((s) => {
      const routed = s && s.id ? s : Sessions && typeof Sessions.Routed === "function" ? Sessions.Routed() : null;
      const nextId = routed && routed.id ? String(routed.id) : "";
      if (!nextId || nextId === state.lastSessionId) return;
      let dir = routed && routed.directory ? String(routed.directory) : "";
      if (!dir && typeof Sessions.Get === "function") {
        const known = Sessions.Get(nextId);
        if (known && known.directory) dir = String(known.directory);
      }
      enterSession(nextId, dir);
    });
  }

  ctx.AddTitlebarItem({
    id: "board-toggle",
    alwaysInTitlebar: true,
    show: () => ({ icon: "comment", label: "Board" }),
    run: () => togglePanel(),
  });

  ctx.AddCommand({
    id: "toggle",
    title: "Board: Toggle panel",
    bind: "mod+shift+b",
    slash: { name: "board" },
    run: () => togglePanel(),
  });

  ctx.AddPanel({
    id: "board",
    title: "Board",
    icon: "comment",
    width: 380,
    render: (view, props) => {
      const live = isLive();
      const cv = changed.Version();
      const ev = editor.Version();
      const sessionId = props && props.sessionId != null ? String(props.sessionId) : "";
      const directory = props && props.directory != null ? String(props.directory) : "";
      if (sessionId !== state.lastSessionId) {
        enterSession(sessionId, directory);
      } else if (directory && directory !== state.lastDirectory) {
        state.lastDirectory = directory;
        runAsync(fetchAll);
      }
      const panelWidth =
        props && typeof props.width === "number" && props.width > 0 ? props.width : 380;
      const widthBucket = Math.round(panelWidth / 24);
      const version =
        (live ? "1" : "0") + ":" + sessionId + ":" + cv + ":" + ev + ":" + widthBucket;
      return view.Memo("board", version, () =>
        renderPanel(view, live, cv, panelWidth, widthBucket)
      );
    },
  });

  runAsync(fetchAll);
});
