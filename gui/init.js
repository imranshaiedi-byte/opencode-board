"use strict";
const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const ROOM_LIMIT = 200;
const GROUP_WINDOW_MS = 5 * 60 * 1000;
const AVATAR_TOKENS = ["avatar-blue", "avatar-purple", "avatar-cyan", "avatar-green", "avatar-orange", "avatar-pink", "avatar-yellow", "avatar-red"];
function shortId(id) {
  const s = String(id || "");
  return s.length <= 12 ? s : s.startsWith("ses_") ? "ses_\u2026" + s.slice(-6) : s.slice(0, 6) + "\u2026" + s.slice(-4);
}
function folderName(dir) {
  const parts = String(dir || "").split(/[\\/]/);
  for (let i = parts.length - 1; i >= 0; i--) if (parts[i]) return parts[i];
  return "";
}
function truncate(s, n) { return s.length > n ? s.slice(0, n - 1) + "\u2026" : s; }
function fmt12h(h, m) { return (h % 12 || 12) + ":" + (m < 10 ? "0" : "") + m + " " + (h >= 12 ? "PM" : "AM"); }
function fmtTime(ts, sys) {
  if (!ts) return "";
  const ms = Date.parse(ts);
  if (Number.isNaN(ms)) { const s = String(ts); return s.length >= 16 ? s.slice(11, 16) : s; }
  try {
    const off = sys && typeof sys.UtcOffset === "function" ? Number(sys.UtcOffset(ms)) : NaN;
    if (Number.isFinite(off)) {
      const d = new Date(ms + off * 1000);
      return fmt12h(d.getUTCHours(), d.getUTCMinutes());
    }
  } catch (_) {}
  const d = new Date(ms);
  return fmt12h(d.getHours(), d.getMinutes());
}
function hashToken(seed) {
  let h = 2166136261;
  const s = String(seed || "");
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return AVATAR_TOKENS[(h >>> 0) % AVATAR_TOKENS.length];
}
function avatarInitial(name) {
  const s = String(name || "").trim();
  if (!s) return "?";
  const m = s.match(/[A-Za-z0-9]/);
  return (m ? m[0] : s.charAt(0)).toUpperCase();
}
function isGroupedWithPrev(prev, curr) {
  if (!prev || !curr) return false;
  for (const k of ["from", "from_root", "label"]) if (String(prev[k] || "") !== String(curr[k] || "")) return false;
  const t1 = Date.parse(prev.ts || ""), t2 = Date.parse(curr.ts || "");
  return Number.isNaN(t1) || Number.isNaN(t2) || Math.abs(t2 - t1) <= GROUP_WINDOW_MS;
}
function unwrapRpc(res) {
  const j = res && res.json && typeof res.json === "object" ? res.json : {};
  return j.output && typeof j.output === "object" ? j.output : j;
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
function errText(e) { return !e ? "Unknown error" : e.message ? String(e.message) : String(e); }
module.exports = plugin.defineWindow((ctx) => {
  const get = (name) => { try { return ctx.GetService(name) || null; } catch (_) { return null; } };
  const Layout = get("Layout"), Menu = get("Menu"), Server = get("Server");
  const Sessions = get("Sessions"), System = get("System"), Tabs = get("Tabs"), Toast = get("Toast");
  const changed = ctx.CreateSignal();
  const editor = ctx.CreateEditor("");
  const state = {
    lastSessionId: "", lastDirectory: null, rootSessionId: "", view: "swarm", userChoseView: false,
    boardEntries: [], dmThreads: [], selectedPeer: "", dmEntries: [], loadedDmPeer: "",
    loading: false, sending: false, clearing: false, error: "", attempt: 0, scrollToIndex: null,
  };

  function currentSessionId() {
    if (state.lastSessionId) return state.lastSessionId;
    const s = Sessions && typeof Sessions.Routed === "function" ? Sessions.Routed() : null;
    return s && s.id ? String(s.id) : "";
  }
  function sessionInfo(id) {
    if (!id || !Sessions || typeof Sessions.Get !== "function") return null;
    try { return Sessions.Get(id) || null; } catch (_) { return null; }
  }
  function sessionTitleOf(id) { const s = sessionInfo(id); return s && s.title ? String(s.title).trim() : ""; }
  function rootLabel(id) { const t = sessionTitleOf(id); return t ? truncate(t, 26) : shortId(id); }
  function peerLabel(peer) {
    const id = String(peer || "");
    if (!id) return "";
    const s = sessionInfo(id);
    const title = (s && String(s.title || "").trim()) || shortId(id);
    const repo = s ? folderName(s.directory) : "";
    return repo ? title + " \u00b7 " + repo : title;
  }
  function peerShortName(peer) {
    const title = sessionTitleOf(String(peer || ""));
    return title ? truncate(title, 24) : shortId(peer);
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
    if (from === "human") {
      const name = !rawLabel || rawLabel.toLowerCase() === "you" ? "You" : rawLabel;
      return { name, tag: "", tagMono: false, isHuman: true, copyableId: "" };
    }
    const s = sessionInfo(from);
    const title = s && s.title ? String(s.title).trim() : "";
    const fromRoot = entry && entry.from_root ? String(entry.from_root) : "";
    const ownDm = state.view === "dm" && !!fromRoot && fromRoot === state.rootSessionId;
    let tag = from ? shortId(from) : "", tagMono = true;
    if (s && s.parentId) {
      const rid = rootOf(from);
      if (rid && rid !== from) { tag = "\u21b3 " + rootLabel(rid); tagMono = false; }
    }
    const copyableId = from.startsWith("ses_") ? from : "";
    const name = rawLabel || (title ? truncate(title, 28) : ownDm ? truncate("This session", 28) : "");
    if (name) return { name, tag, tagMono, isHuman: false, copyableId };
    return { name: shortId(from) || "Agent", tag: s && s.parentId ? tag : "", tagMono, isHuman: false, copyableId };
  }
  function toastInfo(msg, detail) { if (Toast && typeof Toast.Info === "function") detail === undefined ? Toast.Info(msg) : Toast.Info(msg, detail); }
  function copyMention(sessionId) {
    if (!sessionId || !System || typeof System.CopyText !== "function") return;
    System.CopyText("@session:" + sessionId);
    toastInfo("Copied mention", "@session:" + shortId(sessionId));
  }
  function findOpenTab(sessionId) {
    if (!sessionId || !Tabs || typeof Tabs.List !== "function") return null;
    try { const list = Tabs.List(); return Array.isArray(list) ? list.find((t) => t && t.sessionId === sessionId) || null : null; }
    catch (_) { return null; }
  }
  function openSessionTab(sessionId) {
    if (!sessionId || !Tabs) return;
    const existing = findOpenTab(sessionId);
    if (existing && typeof Tabs.Focus === "function") return Tabs.Focus(existing.id);
    if (typeof Tabs.Open === "function") {
      const s = sessionInfo(sessionId);
      Tabs.Open({ sessionId, server: s && s.serverId ? String(s.serverId) : undefined, focus: true });
    }
  }
  function isChildOfRoot(sessionId, rootId) {
    if (!sessionId || !rootId || sessionId === rootId) return false;
    return rootOf(sessionId) === rootId;
  }
  function boardParticipants(entries) {
    const out = [], seen = new Set(), labelById = {};
    if (Array.isArray(entries)) for (const e of entries) {
      if (e && typeof e.from === "string" && e.from.startsWith("ses_") && e.label && !labelById[e.from]) labelById[e.from] = String(e.label).trim();
    }
    const add = (id) => {
      if (typeof id !== "string" || !id.startsWith("ses_") || seen.has(id)) return;
      seen.add(id); out.push({ id, label: labelById[id] || "" });
    };
    add(state.rootSessionId); add(currentSessionId());
    if (state.rootSessionId && Sessions && typeof Sessions.List === "function") {
      try {
        const list = Sessions.List(state.lastDirectory ? { directory: state.lastDirectory } : undefined);
        if (Array.isArray(list)) for (const s of list) {
          if (s && s.id && s.parentId && isChildOfRoot(String(s.id), state.rootSessionId)) add(String(s.id));
        }
      } catch (_) {}
    }
    if (Array.isArray(entries)) for (const e of entries) if (e) add(e.from);
    return out;
  }
  async function openMembersMenu(participants) {
    if (!Menu || typeof Menu.OpenAsync !== "function" || !Array.isArray(participants) || !participants.length) return;
    const curId = currentSessionId(), byId = new Map(participants.map((p) => [p.id, p]));
    const childrenOf = new Map(), roots = [];
    let hasSubagents = false;
    for (const p of participants) {
      const s = sessionInfo(p.id);
      let attachParent = null;
      if (s && s.parentId) {
        hasSubagents = true;
        let cur = String(s.parentId);
        const seen = new Set([p.id]);
        for (let hop = 0; hop < 16 && cur && !seen.has(cur); hop++) {
          seen.add(cur); if (byId.has(cur)) { attachParent = cur; break; }
          const ps = sessionInfo(cur); cur = ps && ps.parentId ? String(ps.parentId) : "";
        }
      }
      if (!attachParent) { roots.push(p); continue; }
      if (!childrenOf.has(attachParent)) childrenOf.set(attachParent, []);
      childrenOf.get(attachParent).push(p);
    }
    const items = [];
    const pushNode = (p, prefix, isChild) => {
      const id = p.id, s = sessionInfo(id), tab = findOpenTab(id);
      const isCurrent = id === curId, isSubagent = isChild || !!(s && s.parentId), exists = !!(s || tab);
      const rawTitle = (s && s.title && String(s.title).trim()) || (tab && tab.title && String(tab.title).trim()) || p.label || shortId(id);
      const repo = folderName((s && s.directory) || (tab && tab.directory));
      const detail = isSubagent
        ? (isCurrent ? "subagent \u00b7 current" : !exists ? "subagent \u00b7 deleted" : s && s.busy ? "running" : "subagent")
        : isCurrent ? (repo ? repo + " \u00b7 current" : "current") : !exists ? "deleted" : (repo || shortId(id));
      items.push({ id, title: prefix + rawTitle, detail, checked: isCurrent, enabled: exists });
      const kids = childrenOf.get(id) || [];
      for (let k = 0; k < kids.length; k++) {
        const branch = k === kids.length - 1 ? "\u2514 " : "\u251c ";
        const indent = isChild ? prefix.replace(/\u251c $/, "\u2502 ").replace(/\u2514 $/, "  ") : "  ";
        pushNode(kids[k], indent + branch, true);
      }
    };
    for (let i = 0; i < roots.length; i++) { if (i > 0 && hasSubagents) items.push({ kind: "separator" }); pushNode(roots[i], "", false); }
    const picked = await Menu.OpenAsync({
      anchorKey: "board.members", side: "bottom", align: "end", label: "Agents in this session", minWidth: 260, items,
    });
    if (!picked || picked === curId) return;
    const pickedSession = sessionInfo(picked);
    if ((pickedSession && pickedSession.parentId) || isChildOfRoot(picked, state.rootSessionId)) openSubagentPanel(picked);
    else openSessionTab(picked);
  }
  function isLive() { return !!(Server && typeof Server.IsLive === "function" && Server.IsLive()); }
  function rpcOpts() {
    let dir = state.lastDirectory;
    if (!dir && Sessions && typeof Sessions.Routed === "function") { const s = Sessions.Routed(); if (s && s.directory) dir = String(s.directory); }
    return dir ? { directory: dir } : undefined;
  }
  async function rpc(method, input) {
    const res = await Server.RpcAsync("board", method, input, rpcOpts());
    if (!res || !res.ok) throw new Error(rpcError(res));
    return unwrapRpc(res);
  }
  function runAsync(fn) {
    task.spawn(async () => { try { await fn(); } catch (e) { state.error = errText(e); changed.Fire(); } });
  }
  function setScroll(entries) { state.scrollToIndex = entries.length ? entries.length - 1 : null; }
  function mergeEntries(fetched, existing) {
    const out = Array.isArray(fetched) ? fetched.slice() : [];
    let maxId = 0;
    for (const e of out) if (e && typeof e.id === "number" && e.id > maxId) maxId = e.id;
    if (Array.isArray(existing)) for (const e of existing) {
      if (!e || e.id == null || (typeof e.id === "number" && e.id <= maxId) || out.some((x) => x && x.id === e.id)) continue;
      out.push(e);
    }
    return out;
  }
  function upsertDmThread(peer, entry) {
    if (!peer) return;
    const prev = state.dmThreads.find((t) => t && t.peer === peer) || null;
    const entryId = entry && typeof entry.id === "number" ? entry.id : null;
    const isNew = entryId == null || !prev || !((prev.last_id || 0) >= entryId);
    const next = {
      peer, count: (prev && prev.count ? prev.count : 0) + (isNew ? 1 : 0),
      last_id: entryId != null ? Math.max((prev && prev.last_id) || 0, entryId) : (prev && prev.last_id) || 0,
      updated_at: entry && entry.ts ? String(entry.ts) : (prev && prev.updated_at) || null,
      last_text: entry && entry.text != null ? String(entry.text) : (prev && prev.last_text) || "",
    };
    state.dmThreads = [next].concat(state.dmThreads.filter((t) => t && t.peer !== peer));
  }
  function appendDmEntry(entry) {
    if (!entry) return;
    if (!state.dmEntries.some((e) => e && e.id === entry.id)) state.dmEntries = state.dmEntries.concat([entry]);
    if (state.view === "dm") setScroll(state.dmEntries);
  }
  function resetSessionState() {
    state.rootSessionId = ""; state.view = "swarm"; state.userChoseView = false;
    state.boardEntries = []; state.dmThreads = []; state.selectedPeer = "";
    state.dmEntries = []; state.loadedDmPeer = ""; state.scrollToIndex = null; state.error = "";
  }
  function enterSession(sessionId, directory) {
    state.lastSessionId = sessionId; state.lastDirectory = directory || "";
    resetSessionState(); state.attempt++; state.loading = false; runAsync(fetchAll);
  }
  async function fetchAll() {
    const my = ++state.attempt;
    state.loading = true; state.error = ""; changed.Fire();
    try {
      const sid = currentSessionId();
      if (!sid || !isLive()) return;
      const [boardInfo, dmInfo] = await Promise.all([rpc("board_read", { session_id: sid, limit: ROOM_LIMIT }), rpc("dm_list", { session_id: sid })]);
      if (my !== state.attempt) return;
      const rootId = (typeof boardInfo.root_session_id === "string" && boardInfo.root_session_id) ||
        (typeof dmInfo.root_session_id === "string" && dmInfo.root_session_id) || "";
      if (rootId) state.rootSessionId = rootId; state.boardEntries = mergeEntries(boardInfo.entries, state.boardEntries);
      state.dmThreads = Array.isArray(dmInfo.threads) ? dmInfo.threads.filter((t) => t && typeof t.peer === "string" && t.peer) : [];
      const prevSelected = state.selectedPeer;
      const active = prevSelected && state.dmThreads.some((t) => t && t.peer === prevSelected)
        ? prevSelected : (state.dmThreads[0] && state.dmThreads[0].peer) || "";
      if (active !== prevSelected) { state.dmEntries = []; state.loadedDmPeer = ""; }
      state.selectedPeer = active;
      if (active) {
        const dmRead = await rpc("dm_read", { session_id: sid, peer: active, limit: ROOM_LIMIT });
        if (my !== state.attempt) return;
        if (active === state.selectedPeer) {
          state.dmEntries = mergeEntries(dmRead.entries, state.dmEntries);
          state.loadedDmPeer = active;
        }
      } else { state.dmEntries = []; state.loadedDmPeer = ""; }
      if (!state.userChoseView) state.view = state.boardEntries.length === 0 && state.dmThreads.length > 0 && active ? "dm" : "swarm";
      if (state.view === "dm" && (!active || state.dmThreads.length === 0)) state.view = "swarm";
      setScroll(state.view === "dm" ? state.dmEntries : state.boardEntries);
    } catch (e) { if (my === state.attempt) state.error = errText(e); }
    finally { if (my === state.attempt) { state.loading = false; changed.Fire(); } }
  }
  async function reloadDm() {
    const peer = state.selectedPeer, sid = currentSessionId();
    if (!peer || !sid || !isLive()) return;
    const my = ++state.attempt;
    state.loading = true; state.error = ""; changed.Fire();
    try {
      const info = await rpc("dm_read", { session_id: sid, peer, limit: ROOM_LIMIT });
      if (my !== state.attempt || peer !== state.selectedPeer) return;
      state.dmEntries = mergeEntries(info.entries, state.dmEntries);
      state.loadedDmPeer = peer;
      if (state.view === "dm") setScroll(state.dmEntries);
    } catch (e) { if (my === state.attempt) state.error = errText(e); }
    finally { if (my === state.attempt) { state.loading = false; changed.Fire(); } }
  }
  function switchView(next) {
    if ((next !== "swarm" && next !== "dm") || next === state.view) return;
    state.view = next; state.userChoseView = true; state.error = "";
    setScroll(next === "dm" ? state.dmEntries : state.boardEntries);
    changed.Fire();
    if (next !== "dm") return;
    if (!state.selectedPeer && state.dmThreads.length > 0) {
      state.selectedPeer = state.dmThreads[0].peer; state.loadedDmPeer = ""; state.dmEntries = [];
    }
    if (state.selectedPeer && (state.loadedDmPeer !== state.selectedPeer || state.dmEntries.length === 0)) runAsync(reloadDm);
  }
  function selectPeer(peer) {
    if (!peer || peer === state.selectedPeer) return;
    state.selectedPeer = peer; state.dmEntries = []; state.loadedDmPeer = ""; state.scrollToIndex = null; state.error = "";
    changed.Fire();
    runAsync(reloadDm);
  }
  async function send() {
    if (state.sending) return;
    const text = String(editor.Text() || "").trim();
    if (!text || !isLive()) return;
    const sid = currentSessionId();
    if (!sid) { state.error = "Open a session to post"; changed.Fire(); return; }
    const inDm = state.view === "dm", peer = state.selectedPeer;
    if (inDm && !peer) { state.error = "No conversation selected"; changed.Fire(); return; }
    state.sending = true; state.error = ""; changed.Fire();
    try {
      if (inDm) {
        const json = await rpc("dm_send", { session_id: sid, to: peer, text, label: "you" });
        if (sid !== currentSessionId()) return;
        editor.SetText("");
        const sentPeer = typeof json.peer === "string" && json.peer ? json.peer : peer;
        if (json.entry) upsertDmThread(sentPeer, json.entry);
        if (state.selectedPeer === sentPeer) appendDmEntry(json.entry);
        if (json.delivered === false && json.error) state.error = "Not delivered: " + String(json.error) + " (message saved in thread)";
        changed.Fire();
        return;
      }
      const json = await rpc("board_post", { session_id: sid, text, label: "you" });
      if (sid !== currentSessionId()) return;
      editor.SetText("");
      if (typeof json.root_session_id === "string" && json.root_session_id) state.rootSessionId = json.root_session_id;
      if (json.entry) {
        if (!state.boardEntries.some((e) => e && e.id === json.entry.id)) state.boardEntries = state.boardEntries.concat([json.entry]);
        if (state.view === "swarm") setScroll(state.boardEntries);
      }
      changed.Fire();
    } catch (e) { state.error = errText(e); } finally { state.sending = false; changed.Fire(); }
  }
  function afterDmCleared(peer) {
    state.dmThreads = state.dmThreads.filter((t) => t && t.peer !== peer);
    if (peer !== state.selectedPeer) return;
    state.attempt++; state.loading = false;
    state.dmEntries = []; state.loadedDmPeer = ""; state.scrollToIndex = null;
    const next = state.dmThreads[0] && state.dmThreads[0].peer ? state.dmThreads[0].peer : "";
    state.selectedPeer = next;
    if (!next) { state.view = "swarm"; setScroll(state.boardEntries); }
    else if (state.view === "dm") runAsync(reloadDm);
  }
  async function archive() {
    if (state.clearing) return;
    const sid = currentSessionId();
    if (!sid || !isLive()) return;
    const inDm = state.view === "dm", peer = state.selectedPeer;
    if (inDm && !peer) return;
    state.clearing = true; state.error = ""; changed.Fire();
    try {
      if (inDm) {
        const json = await rpc("dm_clear", { session_id: sid, peer });
        if (sid !== currentSessionId()) return;
        afterDmCleared(typeof json.peer === "string" && json.peer ? json.peer : peer);
        toastInfo("Conversation archived");
      } else {
        await rpc("board_clear", { session_id: sid });
        if (sid !== currentSessionId()) return;
        state.attempt++; state.loading = false; state.boardEntries = [];
        if (state.view === "swarm") state.scrollToIndex = null;
        toastInfo("Board archived");
      }
    } catch (e) { state.error = errText(e); } finally { state.clearing = false; changed.Fire(); }
  }
  function handleEvent(ev) {
    if (!ev || !ev.type) return;
    const data = ev.data || {}, myRoot = state.rootSessionId;
    if (!myRoot) return;
    if (ev.type === "rpc.board.board_posted") {
      if (data.root_session_id !== myRoot) return;
      const entry = data.entry;
      if (entry && !state.boardEntries.some((e) => e && e.id === entry.id)) state.boardEntries = state.boardEntries.concat([entry]);
      if (state.view === "swarm") setScroll(state.boardEntries);
      changed.Fire();
      return;
    }
    if (ev.type === "rpc.board.board_cleared") {
      if (data.root_session_id !== myRoot) return;
      if (state.view === "swarm") { state.attempt++; state.loading = false; state.scrollToIndex = null; }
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
      if (!state.selectedPeer) { state.selectedPeer = peer; state.loadedDmPeer = ""; state.dmEntries = []; }
      const autoSwitch = !state.userChoseView && state.view === "swarm" && state.boardEntries.length === 0;
      if (autoSwitch) { state.view = "dm"; if (state.selectedPeer !== peer) { state.selectedPeer = peer; state.loadedDmPeer = ""; state.dmEntries = []; } }
      const needLoad = state.view === "dm" && peer === state.selectedPeer && state.loadedDmPeer !== peer;
      if (!needLoad && peer === state.selectedPeer) appendDmEntry(entry);
      if (autoSwitch && peer === state.selectedPeer && !needLoad) setScroll(state.dmEntries);
      changed.Fire();
      if (needLoad) runAsync(reloadDm);
      return;
    }
    if (ev.type === "rpc.board.dm_cleared") {
      const a = data.peer_a != null ? String(data.peer_a) : "", b = data.peer_b != null ? String(data.peer_b) : "";
      if (a !== myRoot && b !== myRoot) return;
      const peer = a === myRoot ? b : a;
      if (!peer) return;
      state.dmThreads = state.dmThreads.filter((t) => t && t.peer !== peer);
      if (peer === state.selectedPeer) {
        if (state.view === "dm") { state.attempt++; state.loading = false; }
        state.dmEntries = []; state.loadedDmPeer = ""; state.scrollToIndex = null;
        const next = state.dmThreads[0] && state.dmThreads[0].peer ? state.dmThreads[0].peer : "";
        state.selectedPeer = next;
        if (!next) { state.view = "swarm"; setScroll(state.boardEntries); }
        else if (state.view === "dm") runAsync(reloadDm);
      }
      changed.Fire();
    }
  }
  function togglePanel() { if (Layout && typeof Layout.TogglePanel === "function") Layout.TogglePanel("board"); }
  function timeText(time, hover) {
    return ui.text(time, hover ? { size: 10, color: "text-faint", tabular: true, noWrap: true, revealOnHover: true }
      : { size: 10, color: "text-faint", tabular: true, noWrap: true });
  }
  function renderAvatar(sender) {
    const fill = sender.isHuman ? "accent" : hashToken(sender.name + ":" + sender.tag);
    const ink = sender.isHuman ? "text-on-accent" : "avatar-text";
    return ui.box({
      w: 22, h: 22, radius: 11, fill, border: sender.isHuman ? undefined : "avatar-ring",
      borderWidth: sender.isHuman ? undefined : 1, center: true, shrink: false, mt: 1,
    }, [ui.text(avatarInitial(sender.name), { size: 11, weight: "semibold", color: ink, noWrap: true })]);
  }
  function renderEntry(view, entries, index, inDm, panelWidth) {
    const entry = entries[index];
    if (!entry) return ui.row({}, []);
    const prev = index > 0 ? entries[index - 1] : null, next = index + 1 < entries.length ? entries[index + 1] : null;
    const prevGrouped = isGroupedWithPrev(prev, entry), nextGrouped = isGroupedWithPrev(entry, next);
    const sender = senderDisplay(entry), time = fmtTime(entry.ts, System);
    const isRight = sender.isHuman || (inDm && !!entry.from_root && entry.from_root === state.rootSessionId);
    const w = typeof panelWidth === "number" && panelWidth > 0 ? panelWidth : 380;
    const bubbleMaxW = Math.max(160, Math.round(w - (isRight ? 56 : 72)));
    const corners = isRight ? [14, prevGrouped ? 6 : 4, nextGrouped ? 6 : 14, 14]
      : [prevGrouped ? 6 : 4, 14, 14, nextGrouped ? 6 : 14];
    const bubble = ui.frame({
      direction: "col", px: 11, py: 7, gap: 4, borderWidth: 1, corners, maxW: bubbleMaxW, minW: 0, shrink: true,
      fill: sender.isHuman ? "accent-subtle" : isRight ? "surface-2" : "surface-1",
      border: sender.isHuman ? "border-base" : "border-weak",
    }, [ui.markdown({ source: String(entry.text || ""), size: "small", selectable: true })]);
    const copyBtn = sender.copyableId && System && typeof System.CopyText === "function" ? ui.box({
      w: 18, h: 18, radius: 5, center: true, hover: "surface-2", revealOnHover: true, cursor: "pointer",
      label: "Copy @session mention", help: "Copy @session mention", onPress: view.Handler(() => copyMention(sender.copyableId)),
    }, [ui.icon("copy", { size: 11, color: "icon-weak" })]) : null;
    const canJump = !!(sender.copyableId && sender.copyableId !== currentSessionId() &&
      (sessionInfo(sender.copyableId) || findOpenTab(sender.copyableId)));
    const isSubagentSender = !inDm && !!sender.copyableId && isChildOfRoot(sender.copyableId, state.rootSessionId);
    const senderText = ui.text(sender.name, { size: 11, weight: "semibold", color: sender.isHuman ? "accent" : "text-strong", truncate: true });
    const senderNode = canJump
      ? ui.box({
          cursor: "pointer",
          help: isSubagentSender ? "Open subagent in side panel" : "Open session",
          onPress: view.Handler(() => (isSubagentSender ? openSubagentPanel(sender.copyableId) : openSessionTab(sender.copyableId))),
        }, [senderText])
      : senderText;
    const colKids = [];
    if (!prevGrouped) {
      const meta = [];
      if (isRight && time) meta.push(timeText(time, false));
      if (!isRight) meta.push(senderNode);
      if (!isRight && sender.tag) meta.push(ui.text(sender.tag, { size: 10, color: "text-faint", mono: sender.tagMono, truncate: true }));
      if (copyBtn) meta.push(copyBtn);
      if (isRight) meta.push(senderNode); else if (time) meta.push(timeText(time, false));
      colKids.push(ui.row({ gap: 6, align: "center", px: 2 }, meta));
    }
    if (prevGrouped && time) {
      colKids.push(ui.row(isRight ? { gap: 6, align: "end", justify: "end" } : { gap: 6, align: "end" },
        isRight ? [timeText(time, true), bubble] : [bubble, timeText(time, true)]));
    } else colKids.push(bubble);
    const topPad = prevGrouped ? 0 : index === 0 ? 6 : 8, bottomPad = nextGrouped ? 1 : 3;
    if (isRight) return ui.box({ w: "full", pt: topPad, pb: bottomPad, px: 10, hoverGroup: true },
      [ui.row({ w: "full", justify: "end" }, [ui.col({ align: "end", gap: 3, maxW: bubbleMaxW + 40, minW: 0, shrink: true }, colKids)])]);
    return ui.box({ w: "full", pt: topPad, pb: bottomPad, px: 10, hoverGroup: true },
      [ui.row({ w: "full", gap: 8, align: "start" }, [
        prevGrouped ? ui.box({ w: 22, shrink: false }, []) : renderAvatar(sender),
        ui.col({ grow: 1, shrink: true, minW: 0, align: "start", gap: 3 }, colKids),
      ])]);
  }
  function renderMembersButton(view, participants) {
    return ui.button({
      key: "board.members", text: "Swarm \u00b7 " + participants.length, variant: "ghost-muted",
      size: "small", menuTrigger: true, help: "View and jump to this swarm's agents",
      onPress: view.Handler(() => runAsync(() => openMembersMenu(participants))),
    });
  }
  function renderPeerBar(view, live, sid, activePeer) {
    const openBtn = ui.iconButton({
      icon: "arrow-up-right", variant: "ghost", size: "small", label: "Open peer session", help: "Open peer session",
      disabled: !activePeer, onPress: view.Handler(() => openSessionTab(activePeer)),
    });
    if (state.dmThreads.length === 1) return ui.row({ w: "full", px: 12, py: 6, gap: 6, align: "center" }, [
      ui.box({
        shrink: true, cursor: activePeer ? "pointer" : undefined, help: activePeer ? "Open peer session" : undefined,
        onPress: activePeer ? view.Handler(() => openSessionTab(activePeer)) : undefined,
      }, [ui.row({ gap: 5, align: "center" }, [
        ui.icon("comment", { size: 12, color: "icon-weak" }),
        ui.text(peerLabel(activePeer), { size: 12, weight: "medium", color: "text-strong", truncate: true }),
      ])]),
      ui.spacer({ grow: 1 }), openBtn,
    ]);
    return ui.row({ w: "full", px: 12, py: 6, gap: 6, align: "center" }, [
      ui.select({
        key: "board.dm-peer", value: activePeer, placeholder: "Select conversation",
        options: state.dmThreads.map((t) => ({ value: t.peer, label: peerLabel(t.peer) })),
        disabled: !sid || !live,
        onChange: view.Handler((e) => { const v = e && e.value; if (typeof v === "string" && v) selectPeer(v); }),
      }),
      ui.spacer({ grow: 1 }), openBtn,
    ]);
  }
  function renderHeader(view, live, sid) {
    const hasDms = state.dmThreads.length > 0, inDm = state.view === "dm";
    const participants = boardParticipants(state.boardEntries);
    const membersBtn = participants.length > 1 ? renderMembersButton(view, participants) : null;
    const left = [];
    if (hasDms) {
      left.push(ui.segmented({
        key: "board.view", items: [{ id: "swarm", label: "Swarm" }, { id: "dm", label: "DMs" }],
        value: state.view, showLabels: true,
        onChange: view.Handler((e) => { const v = e && e.value; if (typeof v === "string") switchView(v); }),
      }), ui.spacer({ grow: 1 }));
      if (!inDm && membersBtn) left.push(membersBtn);
    } else {
      left.push(
        ui.icon("lock", { size: 13, color: "icon-weak" }),
        ui.text(sid ? "This session" : "Board", { size: 13, weight: "semibold", color: "text-strong", truncate: true }),
        ui.spacer({ grow: 1 })
      );
      if (membersBtn) left.push(membersBtn);
    }
    const archiveDisabled = !sid || !live || state.clearing ||
      (inDm ? !state.selectedPeer || state.dmEntries.length === 0 : state.boardEntries.length === 0);
    const actions = [
      state.loading
        ? ui.box({ w: 26, h: 26, center: true }, [ui.loader({ size: 13 })])
        : ui.iconButton({
            icon: "refresh", variant: "ghost-muted", size: "small", label: "Refresh board",
            help: "Refresh", disabled: !sid || !live, onPress: view.Handler(() => runAsync(fetchAll)),
          }),
      ui.iconButton({
        icon: "archive", variant: "ghost-muted", size: "small", label: inDm ? "Archive conversation" : "Archive board",
        help: "Archive & clear", disabled: archiveDisabled, onPress: view.Handler(() => runAsync(archive)),
      }),
    ];
    const rows = [ui.row({ w: "full", px: 12, py: 8, gap: 6, align: "center" }, left.concat(actions))];
    if (hasDms && inDm) rows.push(renderPeerBar(view, live, sid, state.selectedPeer));
    rows.push(ui.divider({ color: "border-weak" }));
    return ui.col({ w: "full" }, rows);
  }
  function emptyTile(icon) {
    return ui.box({ w: 38, h: 38, radius: 10, fill: "surface-1", border: "border-weak", borderWidth: 1, center: true },
      [ui.icon(icon, { size: 17, color: "icon-weak" })]);
  }
  function renderEmptyState(sid, isDm) {
    if (!sid) return ui.col({ grow: 1, w: "full", align: "center", justify: "center", pad: 24, gap: 8 }, [
      emptyTile("comment"),
      ui.text("No active session", { size: 13, weight: "semibold", color: "text-strong" }),
      ui.text("Open a session to view its board.", { size: 12, color: "text-weak", textAlign: "center", wrap: true, maxW: 240 }),
    ]);
    if (state.loading) return ui.col({ grow: 1, w: "full", align: "center", justify: "center", pad: 24, gap: 10 }, [
      ui.loader({ size: 18 }),
      ui.text(isDm ? "Loading conversation\u2026" : "Loading board\u2026", { size: 12, color: "text-weak" }),
    ]);
    const peer = state.selectedPeer;
    if (isDm) return ui.col({ grow: 1, w: "full", align: "center", justify: "center", pad: 24, gap: 8 }, [
      emptyTile("comment"),
      ui.text(peer ? "No messages yet" : "No conversations", { size: 13, weight: "semibold", color: "text-strong" }),
      ui.text(peer ? "Send a direct message to " + peerShortName(peer) + ". Messages here are private to this pair."
        : "Direct messages between sessions appear here.",
        { size: 12, color: "text-weak", textAlign: "center", wrap: true, maxW: 250 }),
    ]);
    return ui.col({ grow: 1, w: "full", align: "center", justify: "center", pad: 24, gap: 8 }, [
      emptyTile("lock"),
      ui.text("Private session board", { size: 13, weight: "semibold", color: "text-strong" }),
      ui.text("Subagents in this session coordinate here automatically. Direct messages to another session appear under DMs.",
        { size: 12, color: "text-weak", textAlign: "center", wrap: true, maxW: 250 }),
    ]);
  }
  function renderPanel(view, live, cv, panelWidth, widthBucket) {
    const sid = currentSessionId(), inDm = state.view === "dm", peer = state.selectedPeer;
    const entries = inDm ? state.dmEntries : state.boardEntries;
    const sections = [renderHeader(view, live, sid)];
    if (state.error) {
      sections.push(ui.col({ w: "full", px: 12, pt: 8 }, [
        ui.frame({ direction: "row", w: "full", fill: "status-danger-bg", radius: 8, px: 10, py: 6, gap: 8, align: "center" }, [
          ui.icon("circle-exclamation", { size: 14, color: "status-danger-strong" }),
          ui.text(state.error, { size: 12, color: "status-danger-strong", wrap: true, grow: 1 }),
          ui.iconButton({
            icon: "circle-x", variant: "ghost", size: "small", color: "status-danger-strong", label: "Dismiss error",
            onPress: view.Handler(() => { state.error = ""; changed.Fire(); }),
          }),
        ]),
      ]));
    }
    let body;
    if (!sid || entries.length === 0) body = renderEmptyState(sid, inDm);
    else {
      const scrollIdx = state.scrollToIndex == null ? undefined : Math.max(0, Math.min(state.scrollToIndex, entries.length - 1));
      body = ui.virtualList({
        w: "full", grow: 1, count: entries.length, estimatedRowHeight: 74, version: cv + ":" + widthBucket,
        rowKey: (i) => String(entries[i] && entries[i].id != null ? entries[i].id : i),
        renderRow: (i) => renderEntry(view, entries, i, inDm, panelWidth), gap: 2, scrollToIndex: scrollIdx,
      });
    }
    sections.push(ui.col({ grow: 1, w: "full", px: 4, py: 4 }, [body]));
    const submit = view.Handler(() => runAsync(send));
    const hasText = String(editor.Text() || "").trim().length > 0;
    const focused = typeof editor.Focused === "function" && editor.Focused();
    const disabled = state.sending || !live || !sid || (inDm && !peer);
    const placeholder = inDm ? (peer ? "Message " + peerShortName(peer) + "\u2026" : "Message\u2026") : "Message swarm\u2026";
    sections.push(ui.col({ w: "full", px: 12, pt: 4, pb: 12 }, [
      ui.frame({
        direction: "row", w: "full", fill: "surface-1", border: focused ? "border-strong" : "border-base",
        borderWidth: 1, radius: 10, pl: 12, pr: 6, py: 5, gap: 6, align: "center",
      }, [
        ui.field({ editor, variant: "bare", placeholder, grow: 1, disabled, onSubmit: submit }),
        state.sending
          ? ui.box({ w: 26, h: 26, center: true }, [ui.loader({ size: 13 })])
          : ui.iconButton({
              icon: "arrow-up", variant: hasText && !disabled ? "submit" : "ghost-muted", size: "small",
              label: "Send message", help: "Send (Enter)", disabled: disabled || !hasText, onPress: submit,
            }),
      ]),
    ]));
    return ui.col({ w: "full", h: "full", fill: "bg-base", gap: 0 }, sections);
  }
  const AGENT_PREFIX = "agent:";
  const agentTabs = new Map();
  const AGENT_EVENTS = new Set([
    "session.execution.started", "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted",
    "session.tool.called", "session.tool.success", "session.tool.failed", "session.text.ended", "session.step.ended", "session.idle",
  ]);
  function agentSubId(instance) {
    return typeof instance === "string" && instance.startsWith(AGENT_PREFIX) ? instance.slice(AGENT_PREFIX.length) : "";
  }
  function agentTabState(subId) {
    let tab = agentTabs.get(subId);
    if (!tab) {
      tab = { items: [], loaded: false, loading: false, error: "", attempt: 0, scroll: null, expanded: {}, timer: null };
      agentTabs.set(subId, tab);
    }
    return tab;
  }
  function cancelAgentTimer(tab) {
    if (tab && tab.timer && typeof tab.timer.cancel === "function") { try { tab.timer.cancel(); } catch (_) {} }
    if (tab) tab.timer = null;
  }
  function disposeAgentTab(subId) {
    const tab = agentTabs.get(subId);
    if (!tab) return;
    cancelAgentTimer(tab);
    tab.attempt++;
    agentTabs.delete(subId);
  }
  function agentTitle(subId) {
    const t = sessionTitleOf(subId);
    if (t) return t;
    for (const e of state.boardEntries) if (e && e.from === subId && e.label) return String(e.label).trim();
    return shortId(subId);
  }
  function shortPath(raw, baseDir) {
    const norm = String(raw || "").trim().replace(/\\/g, "/");
    if (!norm) return "";
    if (baseDir) {
      const base = String(baseDir).replace(/\\/g, "/").replace(/\/+$/, "");
      if (base && norm.toLowerCase().startsWith(base.toLowerCase() + "/")) return norm.slice(base.length + 1);
    }
    return norm;
  }
  function toolIcon(name) {
    const n = String(name || "").toLowerCase();
    if (n === "shell" || n === "bash" || n === "execute" || n === "ctx_execute") return "terminal";
    if (n === "read" || n === "edit" || n === "write") return "file-document";
    return "code";
  }
  function toolSummary(name, input, baseDir) {
    const n = String(name || "tool");
    if (!input || typeof input !== "object") return n;
    const fileLike = input.path || input.file_path;
    const hint = fileLike ? shortPath(fileLike, baseDir)
      : input.command || input.pattern || input.query || input.description ||
        (typeof input.code === "string" ? input.code.split(/\r?\n/)[0] : "");
    return hint ? n + " \u00b7 " + truncate(String(hint).trim(), 44) : n;
  }
  function toolOutputText(st) {
    if (!st) return "";
    if (st.error) return String(typeof st.error === "string" ? st.error : st.error.message || JSON.stringify(st.error));
    const c = st.content;
    if (typeof c === "string") return c;
    if (Array.isArray(c)) return c.map((p) => (p && typeof p.text === "string" ? p.text : "")).filter(Boolean).join("\n");
    return "";
  }
  function groupTranscript(messages, baseDir) {
    const rows = [];
    let pending = null;
    const flushPending = () => {
      if (!pending) return;
      const tools = pending.steps.filter((x) => x.kind === "tool");
      const names = [];
      for (const t of tools) if (names.indexOf(t.name) === -1) names.push(t.name);
      const anyRunning = tools.some((t) => t.status === "running" || t.status === "streaming");
      const anyError = tools.some((t) => t.status === "error" || t.status === "failed");
      const label = tools.length
        ? (tools.length === 1 ? "1 step" : tools.length + " steps") + " \u00b7 " + names.slice(0, 4).join(", ") + (names.length > 4 ? "\u2026" : "")
        : "Thinking";
      rows.push({
        key: pending.key, kind: "steps", ts: pending.ts, label,
        badge: anyRunning ? "running" : anyError ? "error" : undefined,
        steps: pending.steps,
      });
      pending = null;
    };
    const pushStep = (key, ts, step) => {
      if (!pending) pending = { key: key + ":steps", ts, steps: [] };
      pending.steps.push(step);
    };
    if (!Array.isArray(messages)) return rows;
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i];
      if (!m || !m.type) continue;
      const ts = m.time && m.time.created ? new Date(m.time.created).toISOString() : "";
      const mid = String(m.id || i);
      if (m.type === "user" && typeof m.text === "string" && m.text.trim()) {
        flushPending();
        rows.push({ key: mid + ":user", kind: "user", ts, text: m.text.trim() });
      } else if (m.type === "assistant") {
        const parts = Array.isArray(m.content) ? m.content : [];
        for (let j = 0; j < parts.length; j++) {
          const p = parts[j];
          if (!p || !p.type) continue;
          if (p.type === "reasoning" && typeof p.text === "string" && p.text.trim()) {
            pushStep(mid, ts, { key: mid + ":r" + j, kind: "reasoning", text: p.text.trim() });
          } else if (p.type === "tool") {
            const st = p.state || {};
            const inputStr = st.input != null ? (typeof st.input === "string" ? st.input : JSON.stringify(st.input, null, 2)) : "";
            pushStep(mid, ts, {
              key: mid + ":t" + (p.id || j), kind: "tool", name: p.name || "tool",
              title: toolSummary(p.name, st.input, baseDir), status: st.status || "",
              input: truncate(inputStr, 1400), output: truncate(toolOutputText(st), 1800),
            });
          } else if (p.type === "text" && typeof p.text === "string" && p.text.trim()) {
            flushPending();
            rows.push({ key: mid + ":a" + j, kind: "text", ts, text: p.text.trim() });
          }
        }
        if (m.error) {
          flushPending();
          const msg = typeof m.error === "string" ? m.error : (m.error.message || JSON.stringify(m.error));
          rows.push({ key: mid + ":err", kind: "error", ts, text: String(msg) });
        }
      } else if (m.type === "idle" && m.outcome === "failed" && m.error) {
        flushPending();
        const msg = typeof m.error === "string" ? m.error : (m.error.message || JSON.stringify(m.error));
        rows.push({ key: mid + ":idle", kind: "error", ts, text: String(msg) });
      }
    }
    flushPending();
    return rows;
  }
  async function fetchAgentTab(subId, silent) {
    if (!subId || !isLive() || !Server || typeof Server.RequestAsync !== "function") return;
    const tab = agentTabState(subId);
    const my = ++tab.attempt;
    if (!silent) { tab.loading = true; tab.error = ""; changed.Fire(); }
    try {
      const enc = typeof Server.EncodeUri === "function" ? Server.EncodeUri(subId) : encodeURIComponent(subId);
      const s = sessionInfo(subId);
      const baseDir = (s && s.directory) ? String(s.directory) : (state.lastDirectory || "");
      const opts = baseDir ? { directory: baseDir } : rpcOpts();
      const res = await Server.RequestAsync("GET", "/api/session/" + enc + "/message?order=asc&limit=100", undefined, opts);
      if (my !== tab.attempt || !agentTabs.has(subId)) return;
      if (!res || !res.ok) throw new Error(rpcError(res));
      const payload = res.json && typeof res.json === "object" ? res.json : {};
      const list = Array.isArray(payload.data) ? payload.data : Array.isArray(payload) ? payload : [];
      const next = groupTranscript(list, baseDir);
      const prevLen = tab.items.length;
      tab.items = next;
      tab.loaded = true;
      tab.error = "";
      if (!silent || next.length > prevLen) tab.scroll = next.length ? next.length - 1 : null;
    } catch (e) {
      if (my === tab.attempt && agentTabs.has(subId) && !silent) tab.error = errText(e);
    } finally {
      if (my === tab.attempt && agentTabs.has(subId)) { tab.loading = false; changed.Fire(); }
    }
  }
  function scheduleAgentRefresh(subId) {
    const tab = agentTabs.get(subId);
    if (!tab || !isLive() || tab.timer) return;
    if (typeof task !== "undefined" && typeof task.delay === "function") {
      tab.timer = task.delay(0.35, () => { tab.timer = null; if (agentTabs.has(subId)) runAsync(() => fetchAgentTab(subId, true)); });
    } else runAsync(() => fetchAgentTab(subId, true));
  }
  function openSubagentPanel(subId) {
    if (!subId) return;
    if (Layout && typeof Layout.OpenPanel === "function") {
      const tab = agentTabState(subId);
      const silent = tab.loaded;
      if (!silent) tab.loading = true;
      Layout.OpenPanel("agent", { instance: AGENT_PREFIX + subId });
      runAsync(() => fetchAgentTab(subId, silent));
      return;
    }
    openSessionTab(subId);
  }
  function renderAgentRow(view, tab, items, index) {
    const item = items[index];
    if (!item) return ui.row({}, []);
    const time = fmtTime(item.ts, System);
    const toggle = (key, fallbackOpen) => {
      const cur = key in tab.expanded ? !!tab.expanded[key] : !!fallbackOpen;
      return {
        open: cur,
        onToggle: view.Handler((ev) => {
          tab.expanded[key] = ev && typeof ev.open === "boolean" ? ev.open : !cur;
          changed.Fire();
        }),
      };
    };
    if (item.kind === "user") {
      const t = toggle(item.key, items.length <= 1);
      return ui.box({ w: "full", px: 12, pt: 6, pb: 4 }, [
        ui.frame({ direction: "col", w: "full", fill: "surface-1", border: "border-weak", borderWidth: 1, radius: 8, px: 10, py: 5 }, [
          ui.collapsible({
            key: "a." + item.key, title: index === 0 ? "Task brief" : "Follow-up", icon: "comment",
            badge: time || undefined, ghost: true, size: "small", open: t.open, onToggle: t.onToggle,
          }, [ui.box({ pt: 4 }, [ui.markdown({ source: item.text, size: "small", selectable: true })])]),
        ]),
      ]);
    }
    if (item.kind === "steps") {
      const t = toggle(item.key, false);
      const stepNodes = item.steps.map((st) => {
        if (st.kind === "reasoning") {
          const rt = toggle(st.key, false);
          return ui.collapsible({
            key: "a." + st.key, title: "Thinking", icon: "brain", ghost: true, size: "small", open: rt.open, onToggle: rt.onToggle,
          }, [ui.box({ pl: 12, py: 2 }, [ui.markdown({ source: st.text, size: "small", selectable: true })])]);
        }
        const tt = toggle(st.key, false);
        const badge = st.status === "running" || st.status === "streaming" ? "running"
          : st.status === "error" || st.status === "failed" ? "error" : undefined;
        const details = [];
        if (st.input) details.push(ui.code({ content: st.input, language: "json", wrap: true, maxLines: 10 }));
        if (st.output) details.push(ui.code({ content: st.output, wrap: true, maxLines: 12 }));
        if (!details.length) details.push(ui.text("No details.", { size: 11, color: "text-faint" }));
        return ui.collapsible({
          key: "a." + st.key, title: st.title, icon: toolIcon(st.name), badge, ghost: true, size: "small", open: tt.open, onToggle: tt.onToggle,
        }, [ui.col({ gap: 6, pl: 12, py: 4 }, details)]);
      });
      return ui.box({ w: "full", px: 12, py: 2 }, [
        ui.collapsible({
          key: "a." + item.key, title: item.label, badge: item.badge, ghost: true, size: "small", open: t.open, onToggle: t.onToggle,
        }, [ui.col({ pl: 10, pt: 2, pb: 4, gap: 2 }, stepNodes)]),
      ]);
    }
    if (item.kind === "error") {
      return ui.box({ w: "full", px: 12, py: 4 }, [
        ui.frame({ direction: "row", w: "full", fill: "status-danger-bg", radius: 8, px: 10, py: 6, gap: 6, align: "center" }, [
          ui.icon("circle-exclamation", { size: 13, color: "status-danger-strong" }),
          ui.text(item.text, { size: 12, color: "status-danger-strong", wrap: true, grow: 1 }),
        ]),
      ]);
    }
    return ui.col({ w: "full", px: 14, py: 6, gap: 3 }, [
      time ? ui.row({ w: "full", justify: "end" }, [timeText(time, false)]) : null,
      ui.markdown({ source: item.text, size: "small", selectable: true }),
    ]);
  }
  function renderAgentPanel(view, subId, live, cv, widthBucket) {
    const tab = agentTabState(subId), s = sessionInfo(subId), busy = !!(s && s.busy);
    if (!tab.loaded && !tab.loading && live) { tab.loading = true; runAsync(() => fetchAgentTab(subId, false)); }
    const headerRow = [
      ui.badge({ text: busy ? "Running" : "Idle", variant: busy ? "accent" : "subtle" }),
      ui.text(agentTitle(subId), { size: 13, weight: "semibold", color: "text-strong", truncate: true, grow: 1, shrink: true }),
      tab.loading
        ? ui.box({ w: 26, h: 26, center: true }, [ui.loader({ size: 13 })])
        : ui.iconButton({
            icon: "refresh", variant: "ghost-muted", size: "small", label: "Refresh subagent",
            help: "Refresh", disabled: !live, onPress: view.Handler(() => runAsync(() => fetchAgentTab(subId, false))),
          }),
      ui.iconButton({
        icon: "arrow-up-right", variant: "ghost-muted", size: "small", label: "Open in full tab",
        help: "Open in full tab", onPress: view.Handler(() => openSessionTab(subId)),
      }),
    ];
    const sections = [
      ui.col({ w: "full" }, [
        ui.row({ w: "full", px: 12, py: 8, gap: 6, align: "center" }, headerRow),
        ui.divider({ color: "border-weak" }),
      ]),
    ];
    if (tab.error) {
      sections.push(ui.col({ w: "full", px: 12, pt: 8 }, [
        ui.frame({ direction: "row", w: "full", fill: "status-danger-bg", radius: 8, px: 10, py: 6, gap: 8, align: "center" }, [
          ui.icon("circle-exclamation", { size: 14, color: "status-danger-strong" }),
          ui.text(tab.error, { size: 12, color: "status-danger-strong", wrap: true, grow: 1 }),
          ui.iconButton({
            icon: "circle-x", variant: "ghost", size: "small", color: "status-danger-strong", label: "Dismiss error",
            onPress: view.Handler(() => { tab.error = ""; changed.Fire(); }),
          }),
        ]),
      ]));
    }
    const items = tab.items;
    let body;
    if (tab.loading && items.length === 0) {
      body = ui.col({ grow: 1, w: "full", align: "center", justify: "center", pad: 24, gap: 10 }, [
        ui.loader({ size: 18 }),
        ui.text("Loading subagent\u2026", { size: 12, color: "text-weak" }),
      ]);
    } else if (items.length === 0) {
      body = ui.col({ grow: 1, w: "full", align: "center", justify: "center", pad: 24, gap: 8 }, [
        emptyTile("eye"),
        ui.text(busy ? "Subagent working\u2026" : "No messages yet", { size: 13, weight: "semibold", color: "text-strong" }),
        ui.text("Steps and replies appear here live while your main session stays open on the left.", {
          size: 12, color: "text-weak", textAlign: "center", wrap: true, maxW: 250,
        }),
      ]);
    } else {
      const scrollIdx = tab.scroll == null ? undefined : Math.max(0, Math.min(tab.scroll, items.length - 1));
      body = ui.virtualList({
        w: "full", grow: 1, count: items.length, estimatedRowHeight: 48, version: cv + ":" + widthBucket,
        rowKey: (i) => String(items[i] ? items[i].key : i),
        renderRow: (i) => renderAgentRow(view, tab, items, i), gap: 2, scrollToIndex: scrollIdx,
      });
    }
    sections.push(ui.col({ grow: 1, w: "full", py: 4 }, [body]));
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
    const sesSub = Server.OnEvent("session.", { allServers: true });
    if (sesSub && typeof sesSub.Connect === "function") {
      sesSub.Connect((ev) => {
        if (!ev || !ev.type) return;
        const d = ev.data || {}, info = d.info || d;
        const sid = String(d.sessionID || d.sessionId || info.id || "");
        if (ev.type === "session.created" && state.rootSessionId && sid && isChildOfRoot(sid, state.rootSessionId)) changed.Fire();
        if (sid && agentTabs.has(sid) && AGENT_EVENTS.has(ev.type)) scheduleAgentRefresh(sid);
      });
    }
  }
  if (Server && Server.Connected && typeof Server.Connected.Connect === "function") {
    Server.Connected.Connect((connected) => {
      if (!connected) return;
      runAsync(fetchAll);
      for (const subId of agentTabs.keys()) runAsync(() => fetchAgentTab(subId, true));
    });
  }
  if (Sessions && Sessions.Changed && typeof Sessions.Changed.Connect === "function") {
    Sessions.Changed.Connect((s) => {
      if (!s || !s.id) return;
      const id = String(s.id);
      if (agentTabs.has(id)) { changed.Fire(); scheduleAgentRefresh(id); }
      else if (s.parentId && state.rootSessionId && isChildOfRoot(id, state.rootSessionId)) changed.Fire();
    });
  }
  if (Sessions && Sessions.RoutedChanged && typeof Sessions.RoutedChanged.Connect === "function") {
    Sessions.RoutedChanged.Connect((s) => {
      const routed = s && s.id ? s : Sessions && typeof Sessions.Routed === "function" ? Sessions.Routed() : null;
      const nextId = routed && routed.id ? String(routed.id) : "";
      if (!nextId || nextId === state.lastSessionId) return;
      let dir = routed && routed.directory ? String(routed.directory) : "";
      if (!dir && typeof Sessions.Get === "function") { const known = Sessions.Get(nextId); if (known && known.directory) dir = String(known.directory); }
      enterSession(nextId, dir);
    });
  }
  ctx.AddTitlebarItem({ id: "board-toggle", alwaysInTitlebar: true, show: () => ({ icon: "comment", label: "Board" }), run: () => togglePanel() });
  ctx.AddCommand({ id: "toggle", title: "Board: Toggle panel", bind: "mod+shift+b", slash: { name: "board" }, run: () => togglePanel() });
  ctx.AddPanel({
    id: "board", title: "Board", icon: "comment", width: 380,
    render: (view, props) => {
      const live = isLive(), cv = changed.Version(), ev = editor.Version();
      const sessionId = props && props.sessionId != null ? String(props.sessionId) : "";
      const directory = props && props.directory != null ? String(props.directory) : "";
      if (sessionId !== state.lastSessionId) enterSession(sessionId, directory);
      else if (directory && directory !== state.lastDirectory) { state.lastDirectory = directory; runAsync(fetchAll); }
      const panelWidth = props && typeof props.width === "number" && props.width > 0 ? props.width : 380;
      const widthBucket = Math.round(panelWidth / 24);
      const version = (live ? "1" : "0") + ":" + sessionId + ":" + cv + ":" + ev + ":" + widthBucket;
      return view.Memo("board", version, () => renderPanel(view, live, cv, panelWidth, widthBucket));
    },
  });
  ctx.AddPanel({
    id: "agent", title: "Subagent", icon: "comment", width: 420, launcher: false, transient: true,
    list: (_sid, open) => {
      changed.Version();
      const out = [];
      if (!Array.isArray(open)) return out;
      for (const inst of open) {
        const subId = agentSubId(inst);
        if (!subId) continue;
        const s = sessionInfo(subId);
        out.push({
          instance: inst,
          title: truncate(agentTitle(subId), 24),
          icon: s && s.busy ? "status-active" : "comment",
        });
      }
      return out;
    },
    render: (view, props) => {
      const subId = agentSubId(props && props.instance);
      if (!subId) return null;
      const live = isLive(), cv = changed.Version();
      const panelWidth = props && typeof props.width === "number" && props.width > 0 ? props.width : 420;
      const widthBucket = Math.round(panelWidth / 24);
      const s = sessionInfo(subId);
      const sVer = s ? (s.busy ? "1" : "0") + ":" + (s.version || 0) : "0";
      const version = (live ? "1" : "0") + ":" + subId + ":" + cv + ":" + widthBucket + ":" + sVer;
      return view.Memo("agent:" + subId, version, () => renderAgentPanel(view, subId, live, cv, widthBucket));
    },
    onClose: (props) => {
      const subId = agentSubId(props && props.instance);
      if (subId) disposeAgentTab(subId);
    },
  });
  runAsync(fetchAll);
});
