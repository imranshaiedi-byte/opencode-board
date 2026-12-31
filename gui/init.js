"use strict";

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const ROOM_LIMIT = 200;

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
    return s.length >= 19 ? s.slice(11, 19) : s;
  }
  const p = (n) => (n < 10 ? "0" : "") + n;
  return p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds());
}

function senderText(entry) {
  const label = entry && entry.label ? String(entry.label) : "";
  const from = entry && entry.from ? String(entry.from) : "";
  const sid = shortId(from);
  if (label && sid && label !== from) return label + " \u00b7 " + sid;
  return label || sid || "unknown";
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
  const Server = get("Server");
  const Sessions = get("Sessions");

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

  function roomLabel(meta) {
    const id = meta && meta.id ? String(meta.id) : "";
    if (!id) return "";
    if ((meta && meta.own) || (state.rootSessionId && id === state.rootSessionId)) {
      return "This session";
    }
    const s = Sessions && typeof Sessions.Get === "function" ? Sessions.Get(id) : null;
    if (s) {
      const title = String(s.title || "").trim() || shortId(id);
      const repo = folderName(s.directory);
      return repo ? title + " \u00b7 " + repo : title;
    }
    return id.startsWith("ses_") ? shortId(id) : id;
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
    copy[idx] = Object.assign({}, copy[idx], { count: 0, last_id: 0 });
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

  function renderEntry(view, entry) {
    if (!entry) return ui.row({}, []);
    const meta = [
      ui.badge({ text: "#" + entry.id, variant: "subtle", mono: true }),
      ui.text(senderText(entry), { size: 12, weight: "medium", color: "text-strong" }),
    ];
    const mentions = Array.isArray(entry.mentions) ? entry.mentions : [];
    if (mentions.length) {
      meta.push(
        ui.badge({
          text: "-> " + mentions.map(shortId).join(", "),
          variant: "subtle",
          mono: true,
        })
      );
    }
    meta.push(ui.text(fmtTime(entry.ts), { size: 11, color: "text-weaker", tabular: true }));
    return ui.frame(
      {
        direction: "col",
        w: "full",
        fill: "surface-1",
        border: "border-weak",
        borderWidth: 1,
        radius: 6,
        pad: 8,
        gap: 4,
      },
      [
        ui.row({ gap: 6, align: "center" }, meta),
        ui.markdown({ source: String(entry.text || ""), size: "small", selectable: true }),
      ]
    );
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
    const roomOptions = rooms.map((r) => ({ value: r.id, label: roomLabel(r) }));
    const activeMeta = rooms.find((r) => r && r.id === room) || null;
    const members = activeMeta && Array.isArray(activeMeta.members) ? activeMeta.members : [];
    const entries = state.entries;
    const sections = [];

    const header = [
      ui.col({ grow: 1 }, [
        ui.select({
          value: room,
          placeholder: sid ? "Select board" : "No session",
          options: roomOptions,
          disabled: !sid || !live,
          onChange: view.Handler((e) => {
            const v = e && e.value;
            if (typeof v === "string") switchRoom(v);
          }),
        }),
      ]),
    ];
    if (members.length > 1) {
      header.push(ui.badge({ text: members.length + " sessions", variant: "subtle" }));
    }
    header.push(
      ui.button({
        icon: "refresh",
        size: "small",
        loading: !!state.loading,
        disabled: !sid,
        onPress: view.Handler(() => {
          runAsync(fetchRoomsAndEntries);
        }),
      }),
      ui.button({
        text: "Archive",
        icon: "archive",
        size: "small",
        disabled: !sid || state.clearing || entries.length === 0,
        loading: !!state.clearing,
        onPress: view.Handler(() => {
          runAsync(archive);
        }),
      })
    );

    sections.push(
      ui.frame(
        {
          direction: "row",
          w: "full",
          fill: "surface-1",
          border: "border-weak",
          borderWidth: 1,
          pad: 8,
          gap: 6,
          align: "center",
        },
        header
      )
    );

    if (state.error) {
      sections.push(
        ui.col({ w: "full", px: 6, py: 2 }, [
          ui.frame(
            {
              direction: "row",
              w: "full",
              fill: "surface-1",
              border: "border-base",
              borderWidth: 1,
              pad: 6,
              gap: 6,
              align: "center",
            },
            [
              ui.badge({ text: "Error", variant: "danger" }),
              ui.text(state.error, { size: 12, color: "text-base", wrap: true }),
            ]
          ),
        ])
      );
    }

    let body;
    if (!sid) {
      body = ui.col({ grow: 1, align: "center", justify: "center", pad: 16 }, [
        ui.text("Open a session to view its board.", { size: 12, color: "text-weaker", wrap: true }),
      ]);
    } else if (entries.length > 0) {
      const scrollIdx =
        state.scrollToIndex == null
          ? undefined
          : Math.max(0, Math.min(state.scrollToIndex, entries.length - 1));
      body = ui.virtualList({
        w: "full",
        grow: 1,
        count: entries.length,
        estimatedRowHeight: 84,
        version: cv,
        rowKey: (i) => String(entries[i] && entries[i].id != null ? entries[i].id : i),
        renderRow: (i) => renderEntry(view, entries[i]),
        gap: 8,
        scrollToIndex: scrollIdx,
      });
    } else {
      const msg = state.loading ? "Loading board..." : "No messages yet.";
      body = ui.col({ grow: 1, align: "center", justify: "center", pad: 16 }, [
        ui.text(msg, { size: 12, color: "text-weaker", wrap: true }),
      ]);
    }
    sections.push(ui.col({ grow: 1, w: "full", px: 8, py: 4 }, [body]));

    const submit = view.Handler(() => {
      runAsync(send);
    });
    const disabled = state.sending || !live || !sid || !room;
    sections.push(
      ui.frame(
        {
          direction: "row",
          w: "full",
          fill: "surface-1",
          border: "border-weak",
          borderWidth: 1,
          pad: 8,
          gap: 6,
          align: "center",
        },
        [
          ui.field({
            editor: editor,
            placeholder: "Message board (@session:ses_... to invite & wake)...",
            size: "small",
            grow: 1,
            disabled: disabled,
            onSubmit: submit,
          }),
          ui.button({
            text: "Send",
            variant: "primary",
            size: "small",
            disabled: disabled,
            loading: !!state.sending,
            onPress: submit,
          }),
        ]
      )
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
