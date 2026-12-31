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

function fmtTime(ts) {
  if (!ts) return "";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) {
    const s = String(ts);
    return s.length >= 16 ? s.slice(11, 16) : s;
  }
  const p = (n) => (n < 10 ? "0" : "") + n;
  return p(d.getHours()) + ":" + p(d.getMinutes());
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
    defaultRoom: "",
    recommendedRoom: "",
    selectedRoom: null,
    rooms: [],
    entries: [],
    loadedRoom: "",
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

  function activeRoom() {
    return state.selectedRoom || state.recommendedRoom || state.defaultRoom || "";
  }

  function sessionInfo(id) {
    if (!id || !Sessions || typeof Sessions.Get !== "function") return null;
    try {
      return Sessions.Get(id) || null;
    } catch (_) {
      return null;
    }
  }

  function roomLabel(meta) {
    const id = meta && meta.id ? String(meta.id) : "";
    if (!id) return "";
    if ((meta && meta.own) || (state.rootSessionId && id === state.rootSessionId)) {
      return "This session";
    }
    const s = sessionInfo(id);
    if (s) {
      const title = String(s.title || "").trim() || shortId(id);
      const repo = folderName(s.directory);
      return repo ? title + " \u00b7 " + repo : title;
    }
    return id.startsWith("ses_") ? shortId(id) : id;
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

  function boardParticipants(members, entries) {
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
    if (Array.isArray(members)) {
      for (let i = 0; i < members.length; i++) add(members[i]);
    }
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
      label: "Agents on this board",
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

  function applyEntries(room, list) {
    const out = Array.isArray(list) ? list.slice() : [];
    // Keep posts that arrived via live event while the read was in flight.
    if (state.loadedRoom === room) {
      for (let i = 0; i < state.entries.length; i++) {
        const e = state.entries[i];
        if (!e || e.id == null) continue;
        if (!out.some((x) => x && x.id === e.id)) out.push(e);
      }
    }
    state.entries = out;
    state.loadedRoom = room;
    state.scrollToIndex = out.length ? out.length - 1 : null;
  }

  function applyPostedRoom(room, entry, members) {
    const idx = state.rooms.findIndex((r) => r && r.id === room);
    const prev = idx >= 0 ? state.rooms[idx] : null;
    const entryId = entry && typeof entry.id === "number" ? entry.id : null;
    const isNew = entryId != null && (!prev || !(prev.last_id >= entryId));
    const base = prev || {
      id: room,
      own: room === state.rootSessionId,
      count: 0,
      last_id: 0,
      members: [],
      updated_at: null,
    };
    const next = {
      id: room,
      own: !!base.own,
      count: (base.count || 0) + (isNew ? 1 : 0),
      last_id: entryId != null ? Math.max(base.last_id || 0, entryId) : base.last_id || 0,
      members:
        Array.isArray(members) && members.length
          ? members.slice()
          : Array.isArray(base.members)
            ? base.members
            : [],
      updated_at: entry && entry.ts ? String(entry.ts) : base.updated_at || null,
    };
    if (idx >= 0) {
      const copy = state.rooms.slice();
      copy[idx] = next;
      state.rooms = copy;
    } else {
      state.rooms = state.rooms.concat([next]);
    }
  }

  function markRoomCleared(room) {
    const idx = state.rooms.findIndex((r) => r && r.id === room);
    if (idx < 0) return;
    const copy = state.rooms.slice();
    copy[idx] = Object.assign({}, copy[idx], { count: 0, last_id: 0, members: copy[idx].own ? [room] : [] });
    state.rooms = copy;
  }

  function resetSessionState() {
    state.selectedRoom = null;
    state.rootSessionId = "";
    state.defaultRoom = "";
    state.recommendedRoom = "";
    state.rooms = [];
    state.entries = [];
    state.loadedRoom = "";
    state.scrollToIndex = null;
    state.error = "";
  }

  function enterSession(sessionId, directory) {
    state.lastSessionId = sessionId;
    state.lastDirectory = directory || "";
    resetSessionState();
    state.attempt++;
    state.loading = false;
    runAsync(fetchRoomsAndEntries);
  }

  async function fetchRoomsAndEntries() {
    const my = ++state.attempt;
    state.loading = true;
    state.error = "";
    changed.Fire();
    try {
      const sid = currentSessionId();
      if (!sid || !isLive()) return;
      const opts = rpcOpts();
      const roomsRes = await Server.RpcAsync("board", "list_rooms", { session_id: sid }, opts);
      if (my !== state.attempt) return;
      if (!roomsRes || !roomsRes.ok) throw new Error(rpcError(roomsRes));
      const info = unwrapRpc(roomsRes);
      if (Array.isArray(info.rooms)) state.rooms = info.rooms.slice();
      if (typeof info.root_session_id === "string") state.rootSessionId = info.root_session_id;
      if (typeof info.default_room === "string" && info.default_room) {
        state.defaultRoom = info.default_room;
      }
      if (typeof info.recommended_room === "string") state.recommendedRoom = info.recommended_room;
      if (state.selectedRoom && !state.rooms.some((r) => r && r.id === state.selectedRoom)) {
        state.selectedRoom = null;
      }
      const room = activeRoom();
      if (!room) {
        state.entries = [];
        state.loadedRoom = "";
        state.scrollToIndex = null;
        changed.Fire();
        return;
      }
      if (state.loadedRoom !== room) {
        state.entries = [];
        state.scrollToIndex = null;
        changed.Fire();
      }
      const readRes = await Server.RpcAsync(
        "board",
        "read",
        { session_id: sid, room, limit: ROOM_LIMIT },
        opts
      );
      if (my !== state.attempt) return;
      if (!readRes || !readRes.ok) throw new Error(rpcError(readRes));
      applyEntries(room, unwrapRpc(readRes).entries);
    } catch (e) {
      if (my === state.attempt) state.error = errText(e);
    } finally {
      if (my === state.attempt) {
        state.loading = false;
        changed.Fire();
      }
    }
  }

  async function reloadEntries() {
    const room = activeRoom();
    const sid = currentSessionId();
    if (!room || !sid || !isLive()) return;
    const my = ++state.attempt;
    state.loading = true;
    state.error = "";
    changed.Fire();
    try {
      const res = await Server.RpcAsync(
        "board",
        "read",
        { session_id: sid, room, limit: ROOM_LIMIT },
        rpcOpts()
      );
      if (my !== state.attempt) return;
      if (!res || !res.ok) throw new Error(rpcError(res));
      applyEntries(room, unwrapRpc(res).entries);
    } catch (e) {
      if (my === state.attempt) state.error = errText(e);
    } finally {
      if (my === state.attempt) {
        state.loading = false;
        changed.Fire();
      }
    }
  }

  async function refreshRoomsSilently() {
    const sid = currentSessionId();
    if (!sid || !isLive()) return;
    try {
      const res = await Server.RpcAsync("board", "list_rooms", { session_id: sid }, rpcOpts());
      if (!res || !res.ok) return;
      if (sid !== currentSessionId()) return;
      const info = unwrapRpc(res);
      if (Array.isArray(info.rooms)) state.rooms = info.rooms.slice();
      if (typeof info.root_session_id === "string") state.rootSessionId = info.root_session_id;
      if (typeof info.default_room === "string" && info.default_room) {
        state.defaultRoom = info.default_room;
      }
      if (typeof info.recommended_room === "string") state.recommendedRoom = info.recommended_room;
      changed.Fire();
    } catch (_) {
      // Silent room list refresh: keep the current list if the round trip fails.
    }
  }

  function switchRoom(room) {
    if (!room || room === activeRoom()) return;
    state.selectedRoom = room;
    state.entries = [];
    state.loadedRoom = "";
    state.scrollToIndex = null;
    state.error = "";
    changed.Fire();
    runAsync(reloadEntries);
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
    const room = activeRoom();
    if (!room) {
      state.error = "No board room available";
      changed.Fire();
      return;
    }
    state.sending = true;
    state.error = "";
    changed.Fire();
    try {
      const res = await Server.RpcAsync(
        "board",
        "post",
        {
          session_id: sid,
          room,
          text,
          label: "you",
        },
        rpcOpts()
      );
      if (!res || !res.ok) throw new Error(rpcError(res));
      const json = unwrapRpc(res);
      if (sid !== currentSessionId()) return;
      editor.SetText("");
      const postedRoom = json.room || room;
      const members = Array.isArray(json.members) ? json.members : [];
      applyPostedRoom(postedRoom, json.entry, members);
      if (
        postedRoom === activeRoom() &&
        json.entry &&
        !state.entries.some((e) => e && e.id === json.entry.id)
      ) {
        state.entries = state.entries.concat([json.entry]);
        state.scrollToIndex = state.entries.length - 1;
      }
    } catch (e) {
      state.error = errText(e);
    } finally {
      state.sending = false;
      changed.Fire();
    }
  }

  async function archive() {
    if (state.clearing) return;
    const room = activeRoom();
    const sid = currentSessionId();
    if (!room || !sid || !isLive()) return;
    state.clearing = true;
    state.error = "";
    changed.Fire();
    try {
      const res = await Server.RpcAsync("board", "clear", { session_id: sid, room }, rpcOpts());
      if (!res || !res.ok) throw new Error(rpcError(res));
      if (sid === currentSessionId() && room === activeRoom()) {
        state.attempt++;
        state.loading = false;
        state.entries = [];
        state.scrollToIndex = null;
        markRoomCleared(room);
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
    const room = data.room != null ? String(data.room) : "";
    if (!room) return;
    if (ev.type === "rpc.board.posted") {
      const entry = data.entry;
      const members = Array.isArray(data.members) ? data.members : [];
      const myRoot = state.rootSessionId;
      // Outsider tabs must ignore boards their session tree is not a member of.
      if (!myRoot || (room !== myRoot && members.indexOf(myRoot) === -1)) return;
      applyPostedRoom(room, entry, members);
      if (
        room !== activeRoom() &&
        !state.selectedRoom &&
        state.entries.length === 0 &&
        activeRoom() === myRoot
      ) {
        // Fresh invite: show the shared board immediately when our own board is empty.
        state.recommendedRoom = room;
        state.loadedRoom = "";
        state.scrollToIndex = null;
        changed.Fire();
        runAsync(reloadEntries);
      } else if (room === activeRoom()) {
        if (entry && !state.entries.some((e) => e && e.id === entry.id)) {
          state.entries = state.entries.concat([entry]);
        }
        state.scrollToIndex = state.entries.length ? state.entries.length - 1 : null;
        changed.Fire();
      } else {
        changed.Fire();
      }
    } else if (ev.type === "rpc.board.cleared") {
      if (room === activeRoom()) {
        state.attempt++;
        state.loading = false;
        state.entries = [];
        state.scrollToIndex = null;
        markRoomCleared(room);
        changed.Fire();
      } else if (state.rooms.some((r) => r && r.id === room)) {
        runAsync(refreshRoomsSilently);
      }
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

  function renderEntry(view, entries, index) {
    const entry = entries[index];
    if (!entry) return ui.row({}, []);
    const prev = index > 0 ? entries[index - 1] : null;
    const grouped = isGroupedWithPrev(prev, entry);
    const sender = senderDisplay(entry);
    const mentions = Array.isArray(entry.mentions) ? entry.mentions : [];
    const time = fmtTime(entry.ts);
    const rowFill = sender.isHuman ? "accent-subtle" : undefined;

    if (grouped) {
      return ui.box(
        {
          w: "full",
          px: 10,
          py: 4,
          radius: 8,
          fill: rowFill,
          hover: sender.isHuman ? undefined : "surface-hover",
          hoverGroup: true,
        },
        [
          ui.row({ w: "full", gap: 10, align: "start" }, [
            ui.box({ w: 22, pt: 2, center: true, shrink: false }, [
              ui.text(time, {
                size: 10,
                color: "text-faint",
                tabular: true,
                noWrap: true,
                revealOnHover: true,
              }),
            ]),
            ui.col({ grow: 1, shrink: true, gap: 3 }, [
              ui.markdown({ source: String(entry.text || ""), size: "small", selectable: true }),
            ]),
          ]),
        ]
      );
    }

    const canJumpSender = !!(
      sender.copyableId &&
      sender.copyableId !== currentSessionId() &&
      (sessionInfo(sender.copyableId) || findOpenTab(sender.copyableId))
    );
    const senderNode = ui.text(sender.name, {
      size: 12,
      weight: "semibold",
      color: sender.isHuman ? "accent" : "text-strong",
      truncate: true,
    });
    const meta = [
      canJumpSender
        ? ui.box(
            {
              cursor: "pointer",
              help: "Open session",
              onPress: view.Handler(() => openSessionTab(sender.copyableId)),
            },
            [senderNode]
          )
        : senderNode,
    ];
    if (sender.tag) {
      meta.push(
        ui.text(sender.tag, {
          size: 11,
          color: "text-faint",
          mono: sender.tagMono,
          truncate: true,
        })
      );
    }
    meta.push(ui.spacer({ grow: 1 }));
    if (sender.copyableId && System && typeof System.CopyText === "function") {
      const targetId = sender.copyableId;
      meta.push(
        ui.box(
          {
            w: 20,
            h: 20,
            radius: 5,
            center: true,
            hover: "surface-2",
            revealOnHover: true,
            cursor: "pointer",
            label: "Copy @session mention",
            help: "Copy @session mention",
            onPress: view.Handler(() => copyMention(targetId)),
          },
          [ui.icon("copy", { size: 12, color: "icon-weak" })]
        )
      );
    }
    if (time) {
      meta.push(
        ui.text(time, {
          size: 11,
          color: "text-faint",
          tabular: true,
          noWrap: true,
        })
      );
    }

    const content = [ui.row({ w: "full", gap: 6, align: "center" }, meta)];
    if (mentions.length > 0) {
      content.push(renderMentions(view, mentions));
    }
    content.push(
      ui.markdown({ source: String(entry.text || ""), size: "small", selectable: true })
    );

    return ui.box(
      {
        w: "full",
        pt: index === 0 ? 6 : 8,
        pb: 6,
        px: 10,
        radius: 8,
        fill: rowFill,
        hover: sender.isHuman ? undefined : "surface-hover",
        hoverGroup: true,
      },
      [
        ui.row({ w: "full", gap: 10, align: "start" }, [
          renderAvatar(sender),
          ui.col({ grow: 1, shrink: true, gap: 4 }, content),
        ]),
      ]
    );
  }

  function renderHeader(view, live, sid, room, rooms, members, entries) {
    const hasMultiple = rooms.length > 1;
    const activeMeta = rooms.find((r) => r && r.id === room) || null;
    const isShared = members.length > 1 || (activeMeta && !activeMeta.own);
    const left = [];

    if (hasMultiple) {
      const options = rooms.map((r) => ({ value: r.id, label: roomLabel(r) }));
      left.push(
        ui.col({ grow: 1, shrink: true }, [
          ui.select({
            value: room,
            placeholder: "Select board",
            options: options,
            disabled: !sid || !live,
            onChange: view.Handler((e) => {
              const v = e && e.value;
              if (typeof v === "string") switchRoom(v);
            }),
          }),
        ])
      );
    } else {
      left.push(
        ui.icon(isShared ? "share" : "lock", {
          size: 13,
          color: isShared ? "accent" : "icon-weak",
        }),
        ui.text(sid ? roomLabel(activeMeta || { id: room, own: true }) : "Board", {
          size: 13,
          weight: "semibold",
          color: "text-strong",
          truncate: true,
        }),
        ui.spacer({ grow: 1 })
      );
    }

    const participants = boardParticipants(members, entries);
    if (participants.length > 1) {
      left.push(
        ui.button({
          key: "board.members",
          text: participants.length + " agents",
          variant: "ghost-muted",
          size: "small",
          menuTrigger: true,
          help: "View and jump to agents on this board",
          onPress: view.Handler(() => {
            runAsync(() => openMembersMenu(participants));
          }),
        })
      );
    }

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
              runAsync(fetchRoomsAndEntries);
            }),
          }),
      ui.iconButton({
        icon: "archive",
        variant: "ghost-muted",
        size: "small",
        label: "Archive board",
        help: "Archive & clear",
        disabled: !sid || !live || state.clearing || entries.length === 0,
        onPress: view.Handler(() => {
          runAsync(archive);
        }),
      }),
    ];

    return ui.col({ w: "full" }, [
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
      ui.divider({ color: "border-weak" }),
    ]);
  }

  function renderEmptyState(sid, isShared) {
    if (!sid) {
      return ui.col({ grow: 1, w: "full", align: "center", justify: "center", pad: 24, gap: 8 }, [
        ui.box(
          {
            w: 38,
            h: 38,
            radius: 10,
            fill: "surface-1",
            border: "border-weak",
            borderWidth: 1,
            center: true,
          },
          [ui.icon("comment", { size: 17, color: "icon-weak" })]
        ),
        ui.text("No active session", { size: 13, weight: "semibold", color: "text-strong" }),
        ui.text("Open a session to view its private board.", {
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
        ui.text("Loading board\u2026", { size: 12, color: "text-weak" }),
      ]);
    }
    return ui.col({ grow: 1, w: "full", align: "center", justify: "center", pad: 24, gap: 8 }, [
      ui.box(
        {
          w: 38,
          h: 38,
          radius: 10,
          fill: "surface-1",
          border: "border-weak",
          borderWidth: 1,
          center: true,
        },
        [ui.icon(isShared ? "share" : "lock", { size: 17, color: "icon-weak" })]
      ),
      ui.text(isShared ? "Shared board" : "Private session board", {
        size: 13,
        weight: "semibold",
        color: "text-strong",
      }),
      ui.text(
        "Subagents in this session coordinate here automatically. Mention @session:\u2026 to invite another tab.",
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

  function renderPanel(view, live, cv) {
    const room = activeRoom();
    const sid = currentSessionId();
    const rooms = state.rooms.slice();
    if (room && !rooms.some((r) => r && r.id === room)) {
      rooms.unshift({
        id: room,
        own: room === state.rootSessionId,
        count: 0,
        last_id: 0,
        members: [],
        updated_at: null,
      });
    }
    const activeMeta = rooms.find((r) => r && r.id === room) || null;
    const members = activeMeta && Array.isArray(activeMeta.members) ? activeMeta.members : [];
    const isShared = members.length > 1 || (activeMeta && !activeMeta.own);
    const entries = state.entries;
    const sections = [];

    sections.push(renderHeader(view, live, sid, room, rooms, members, entries));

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
      body = renderEmptyState(sid, isShared);
    } else {
      const scrollIdx =
        state.scrollToIndex == null
          ? undefined
          : Math.max(0, Math.min(state.scrollToIndex, entries.length - 1));
      body = ui.virtualList({
        w: "full",
        grow: 1,
        count: entries.length,
        estimatedRowHeight: 68,
        version: cv,
        rowKey: (i) => String(entries[i] && entries[i].id != null ? entries[i].id : i),
        renderRow: (i) => renderEntry(view, entries, i),
        gap: 2,
        scrollToIndex: scrollIdx,
      });
    }
    sections.push(ui.col({ grow: 1, w: "full", px: 6, py: 4 }, [body]));

    const submit = view.Handler(() => {
      runAsync(send);
    });
    const hasText = String(editor.Text() || "").trim().length > 0;
    const focused = typeof editor.Focused === "function" && editor.Focused();
    const disabled = state.sending || !live || !sid || !room;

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
              placeholder: "Message board\u2026 (@session: to invite)",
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
      if (connected) runAsync(fetchRoomsAndEntries);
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
        runAsync(fetchRoomsAndEntries);
      }
      const version = (live ? "1" : "0") + ":" + sessionId + ":" + cv + ":" + ev;
      return view.Memo("board", version, () => renderPanel(view, live, cv));
    },
  });

  runAsync(fetchRoomsAndEntries);
});
