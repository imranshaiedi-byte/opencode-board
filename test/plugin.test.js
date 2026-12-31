import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import plugin from "../src/index.js";
import { _resetCache, roomFilePath, shortSession } from "../src/store.js";

async function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-board-"));
  const prevDir = process.env.OPENCODE_BOARD_DIR;
  process.env.OPENCODE_BOARD_DIR = dir;
  _resetCache();

  const state = {
    tools: new Map(),
    rpc: null,
    sessionHooks: new Map(),
    toolHooks: new Map(),
    events: [],
    prompts: [],
    fail: new Map(),
    disposed: [],
    sessions: new Map(),
  };
  for (const [id, parentID] of [
    ["ses_A"],
    ["ses_A_child", "ses_A"],
    ["ses_B"],
    ["ses_B_child", "ses_B"],
    ["ses_C"],
  ]) {
    state.sessions.set(id, parentID ? { id, parentID } : { id });
  }

  const location = {
    directory: dir,
    project: { id: "proj_test", directory: dir, canonical: dir },
  };

  const ctx = {
    location,
    rpc: {
      register: async (def, handlers) => {
        state.rpc = { def, handlers };
        let disposed = false;
        return {
          dispose: () => {
            if (!disposed) state.disposed.push("rpc");
            disposed = true;
          },
          events: {
            emit: (name, data) => {
              state.events.push({ name, data });
            },
          },
        };
      },
    },
    tool: {
      transform: async (fn) => {
        fn({ add: (tool) => state.tools.set(tool.name, tool) });
        let disposed = false;
        return {
          dispose: () => {
            if (!disposed) state.disposed.push("tools");
            disposed = true;
          },
        };
      },
      hook: async (name, fn) => {
        state.toolHooks.set(name, fn);
        let disposed = false;
        return {
          dispose: () => {
            if (!disposed) state.disposed.push(`tool-hook:${name}`);
            disposed = true;
          },
        };
      },
    },
    session: {
      get: async ({ sessionID }) => {
        const info = state.sessions.get(sessionID);
        if (!info) throw new Error("Session not found");
        return info;
      },
      prompt: async (args) => {
        state.prompts.push(args);
        if (state.fail.has(args.sessionID)) throw new Error(state.fail.get(args.sessionID));
        return { ok: true };
      },
      hook: async (name, fn) => {
        state.sessionHooks.set(name, fn);
        let disposed = false;
        return {
          dispose: () => {
            if (!disposed) state.disposed.push(`session-hook:${name}`);
            disposed = true;
          },
        };
      },
    },
  };

  const cleanup = await plugin.setup(ctx);
  t.after(async () => {
    await cleanup();
    if (prevDir === undefined) delete process.env.OPENCODE_BOARD_DIR;
    else process.env.OPENCODE_BOARD_DIR = prevDir;
    _resetCache();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const post = (input, sessionID = "ses_A") =>
    state.tools.get("board_post").execute(input, { sessionID });
  const read = (input = {}, sessionID = "ses_A") =>
    state.tools.get("board_read").execute(input, { sessionID });
  const clear = (input = {}, sessionID = "ses_A") =>
    state.tools.get("board_clear").execute(input, { sessionID });
  const rpcList = (input = {}) => state.rpc.handlers.list_rooms(input);
  const rpcRead = (input = {}) => state.rpc.handlers.read(input);
  const rpcPost = (input = {}) => state.rpc.handlers.post(input);
  const rpcClear = (input = {}) => state.rpc.handlers.clear(input);
  const after = (event) => state.toolHooks.get("execute.after")(event);

  return {
    dir,
    state,
    ctx,
    cleanup,
    post,
    read,
    clear,
    rpcList,
    rpcRead,
    rpcPost,
    rpcClear,
    after,
  };
}

test("registers board tools, RPC, hooks, and cleanup disposes all", async (t) => {
  const h = await setup(t);

  assert.deepEqual([...h.state.tools.keys()].sort(), ["board_clear", "board_post", "board_read"]);
  assert.equal(h.state.rpc.def.id, "board");
  assert.deepEqual(Object.keys(h.state.rpc.handlers).sort(), ["clear", "list_rooms", "post", "read"]);

  const posted = await h.post({ text: "hello" }, "ses_A");
  assert.equal(posted.content, "Posted #1 to ses_A");

  const rooms = await h.rpcList({ session_id: "ses_A" });
  assert.equal(rooms.root_session_id, "ses_A");
  assert.equal(rooms.default_room, "ses_A");
  assert.equal(rooms.recommended_room, "ses_A");
  assert.equal(rooms.rooms.length, 1);
  assert.equal(rooms.rooms[0].id, "ses_A");
  assert.equal(rooms.rooms[0].own, true);
  assert.equal(rooms.rooms[0].count, 1);
  assert.equal(rooms.rooms[0].last_id, 1);
  assert.deepEqual(rooms.rooms[0].members, ["ses_A"]);

  const ctxHook = h.state.sessionHooks.get("context");
  assert.equal(typeof ctxHook, "function");
  const system = [];
  ctxHook({ system });
  assert.equal(system.length, 1);
  assert.equal(system[0].type, "text");
  assert.match(system[0].text, /Shared Board/);
  assert.match(system[0].text, /private board/);

  assert.equal(typeof h.state.toolHooks.get("execute.after"), "function");

  assert.equal(typeof h.cleanup, "function");
  await h.cleanup();
  assert.deepEqual(
    h.state.disposed.sort(),
    ["rpc", "session-hook:context", "tool-hook:execute.after", "tools"],
  );
});

test("session trees share a private board while separate roots stay isolated", async (t) => {
  const h = await setup(t);

  assert.equal((await h.post({ text: "a-root" }, "ses_A")).content, "Posted #1 to ses_A");
  assert.equal(
    (await h.post({ text: "a-child" }, "ses_A_child")).content,
    "Posted #2 to ses_A",
  );

  const aRead = await h.read({}, "ses_A");
  assert.equal(aRead.content.split("\n")[0], "[board:ses_A last_id=2 showing=2/2]");
  assert.ok(aRead.content.includes("a-root"));
  assert.ok(aRead.content.includes("a-child"));

  const aChildRead = await h.read({}, "ses_A_child");
  assert.equal(aChildRead.content.split("\n")[0], "[board:ses_A last_id=2 showing=2/2]");

  const bEmpty = await h.read({}, "ses_B");
  assert.equal(bEmpty.content, "[board:ses_B last_id=0 showing=0/0]\n(no entries)");

  assert.equal((await h.post({ text: "b-root" }, "ses_B")).content, "Posted #1 to ses_B");
  assert.equal(
    (await h.post({ text: "b-child" }, "ses_B_child")).content,
    "Posted #2 to ses_B",
  );

  const aFinal = await h.rpcRead({ session_id: "ses_A" });
  assert.equal(aFinal.room, "ses_A");
  assert.equal(aFinal.total, 2);
  assert.deepEqual(aFinal.entries.map((e) => e.text), ["a-root", "a-child"]);

  const bFinal = await h.rpcRead({ session_id: "ses_B_child" });
  assert.equal(bFinal.room, "ses_B");
  assert.equal(bFinal.total, 2);
  assert.deepEqual(bFinal.entries.map((e) => e.text), ["b-root", "b-child"]);

  const aRooms = await h.rpcList({ session_id: "ses_A_child" });
  assert.equal(aRooms.root_session_id, "ses_A");
  assert.equal(aRooms.default_room, "ses_A");
  assert.equal(aRooms.recommended_room, "ses_A");
  assert.deepEqual(aRooms.rooms.map((r) => r.id), ["ses_A"]);

  const bRooms = await h.rpcList({ session_id: "ses_B" });
  assert.equal(bRooms.root_session_id, "ses_B");
  assert.equal(bRooms.default_room, "ses_B");
  assert.equal(bRooms.recommended_room, "ses_B");
  assert.deepEqual(bRooms.rooms.map((r) => r.id), ["ses_B"]);
});

test("outsiders are denied existing boards and can create a locked custom board", async (t) => {
  const h = await setup(t);
  await h.post({ text: "private to a" }, "ses_A");

  await assert.rejects(() => h.read({ room: "ses_A" }, "ses_C"), /Board not found/);
  await assert.rejects(
    () => h.post({ room: "ses_A", text: "sneak" }, "ses_C"),
    /Board not found/,
  );
  await assert.rejects(() => h.clear({ room: "ses_A" }, "ses_C"), /Board not found/);
  await assert.rejects(
    () => h.rpcRead({ session_id: "ses_C", room: "ses_A" }),
    /Board not found/,
  );
  await assert.rejects(
    () => h.rpcPost({ session_id: "ses_C", room: "ses_A", text: "sneak" }),
    /Board not found/,
  );
  await assert.rejects(
    () => h.rpcClear({ session_id: "ses_C", room: "ses_A" }),
    /Board not found/,
  );
  await assert.rejects(() => h.rpcRead({}), /No active session/);

  const cRooms = await h.rpcList({ session_id: "ses_C" });
  assert.equal(cRooms.root_session_id, "ses_C");
  assert.ok(!cRooms.rooms.some((r) => r.id === "ses_A"));

  const created = await h.post({ room: "ops-room", text: "c owns this" }, "ses_C");
  assert.equal(created.content, "Posted #1 to ops-room");
  await assert.rejects(() => h.read({ room: "ops-room" }, "ses_A"), /Board not found/);
  await assert.rejects(
    () => h.post({ room: "ops-room", text: "not allowed" }, "ses_A"),
    /Board not found/,
  );

  const ownRead = await h.read({ room: "ops-room" }, "ses_C");
  assert.equal(ownRead.content.split("\n")[0], "[board:ops-room last_id=1 showing=1/1]");
  assert.ok(ownRead.content.includes("c owns this"));
});

test("mentions invite a session tree, wake it with an explicit room, and emit posted members", async (t) => {
  const h = await setup(t);

  const posted = await h.post(
    {
      text: "please check schema",
      label: "alpha",
      mentions: ["@session:ses_B"],
      notify: true,
    },
    "ses_A",
  );
  assert.equal(posted.content, "Posted #1 to ses_A, invited: ses_B, nudged: ses_B");
  assert.deepEqual(h.state.prompts, [
    {
      sessionID: "ses_B",
      text: `[board #1] from alpha — call board_read(since_id: 0, room: "ses_A")`,
      delivery: "queue",
    },
  ]);

  const postedEvent = h.state.events.find((e) => e.name === "posted");
  assert.ok(postedEvent);
  assert.equal(postedEvent.data.room, "ses_A");
  assert.equal(postedEvent.data.entry.id, 1);
  assert.deepEqual(postedEvent.data.entry.mentions, ["ses_B"]);
  assert.deepEqual(postedEvent.data.members, ["ses_A", "ses_B"]);

  h.state.prompts.length = 0;

  const bRead = await h.read({ room: "ses_A" }, "ses_B");
  assert.equal(bRead.content.split("\n")[0], "[board:ses_A last_id=1 showing=1/1]");
  assert.ok(bRead.content.includes("please check schema"));

  const bChildRead = await h.read({ room: "ses_A" }, "ses_B_child");
  assert.equal(bChildRead.content.split("\n")[0], "[board:ses_A last_id=1 showing=1/1]");

  assert.equal(
    (await h.post({ room: "ses_A", text: "on it" }, "ses_B")).content,
    "Posted #2 to ses_A",
  );
  assert.equal(
    (await h.post({ room: "ses_A", text: "from child" }, "ses_B_child")).content,
    "Posted #3 to ses_A",
  );

  const sharedRead = await h.rpcRead({ session_id: "ses_B", room: "ses_A" });
  assert.equal(sharedRead.room, "ses_A");
  assert.equal(sharedRead.total, 3);
  assert.equal(sharedRead.last_id, 3);
  assert.deepEqual(sharedRead.members, ["ses_A", "ses_B"]);
  assert.deepEqual(sharedRead.entries.map((e) => e.from), ["ses_A", "ses_B", "ses_B_child"]);

  const bRooms = await h.rpcList({ session_id: "ses_B" });
  assert.equal(bRooms.root_session_id, "ses_B");
  assert.equal(bRooms.default_room, "ses_B");
  assert.equal(bRooms.recommended_room, "ses_A");
  const own = bRooms.rooms.find((r) => r.id === "ses_B");
  const shared = bRooms.rooms.find((r) => r.id === "ses_A");
  assert.ok(own);
  assert.equal(own.own, true);
  assert.ok(shared);
  assert.equal(shared.own, false);
  assert.equal(shared.count, 3);
  assert.equal(shared.last_id, 3);
  assert.deepEqual(shared.members, ["ses_A", "ses_B"]);

  const childRooms = await h.rpcList({ session_id: "ses_B_child" });
  assert.equal(childRooms.root_session_id, "ses_B");
  assert.equal(childRooms.recommended_room, "ses_A");

  await assert.rejects(() => h.read({ room: "ses_A" }, "ses_C"), /Board not found/);
  await assert.rejects(
    () => h.post({ room: "ses_A", text: "sneak" }, "ses_C"),
    /Board not found/,
  );
  const cRooms = await h.rpcList({ session_id: "ses_C" });
  assert.ok(!cRooms.rooms.some((r) => r.id === "ses_A"));
});

test("board_post auto-parses text mentions quietly, dedups, and skips self wakeups", async (t) => {
  const h = await setup(t);

  const quiet = await h.post({ text: "cc @session:ses_B on this" }, "ses_A");
  assert.equal(quiet.content, "Posted #1 to ses_A, invited: ses_B");
  assert.equal(h.state.prompts.length, 0);

  const { entries } = await h.rpcRead({ session_id: "ses_A" });
  assert.deepEqual(entries[0].mentions, ["ses_B"]);

  const notified = await h.post(
    {
      text: "ping @ses_B",
      mentions: ["@session:ses_B", "@ses_A", "ses_B"],
      notify: true,
    },
    "ses_A",
  );
  assert.equal(notified.content, "Posted #2 to ses_A, nudged: ses_B");
  assert.deepEqual(h.state.prompts, [
    {
      sessionID: "ses_B",
      text: `[board #2] from ${shortSession("ses_A")} — call board_read(since_id: 1, room: "ses_A")`,
      delivery: "queue",
    },
  ]);
});

test("human RPC post parses @session mentions, invites, steers, and emits posted", async (t) => {
  const h = await setup(t);

  const res = await h.rpcPost({
    session_id: "ses_A",
    text: "hi @session:ses_B and @ses_C please check",
    mentions: ["@session:ses_B"],
  });

  assert.equal(res.room, "ses_A");
  assert.equal(res.entry.from, "human");
  assert.equal(res.entry.label, "you");
  assert.deepEqual(res.entry.mentions, ["ses_B", "ses_C"]);
  assert.deepEqual(res.members, ["ses_A", "ses_B", "ses_C"]);
  assert.deepEqual(res.notified, ["ses_B", "ses_C"]);
  assert.deepEqual(res.notify_errors, []);

  const nudge = `[board #1] from you — call board_read(since_id: 0, room: "ses_A")`;
  assert.deepEqual(h.state.prompts, [
    { sessionID: "ses_B", text: nudge, delivery: "steer" },
    { sessionID: "ses_C", text: nudge, delivery: "steer" },
  ]);
  assert.deepEqual(h.state.events, [
    {
      name: "posted",
      data: { room: "ses_A", entry: res.entry, members: ["ses_A", "ses_B", "ses_C"] },
    },
  ]);

  h.state.prompts.length = 0;
  const quiet = await h.rpcPost({
    session_id: "ses_A",
    text: "quiet @session:ses_B",
    notify: false,
  });
  assert.deepEqual(quiet.notified, []);
  assert.equal(h.state.prompts.length, 0);

  const cRead = await h.read({ room: "ses_A" }, "ses_C");
  assert.equal(cRead.content.split("\n")[0], "[board:ses_A last_id=2 showing=2/2]");
});

test("passive execute.after notifies shared-board members once, clears on read, ignores outsiders", async (t) => {
  const h = await setup(t);

  await h.post(
    { text: "join board A", mentions: ["@session:ses_B"], notify: true },
    "ses_A",
  );
  h.state.prompts.length = 0;

  // Bob reads once so his cursor sits at #1.
  const initialRead = await h.read({ room: "ses_A" }, "ses_B");
  assert.equal(initialRead.content.split("\n")[0], "[board:ses_A last_id=1 showing=1/1]");

  await h.post({ text: "schema changed" }, "ses_A");

  const skippedEvents = [
    {
      status: "completed",
      codemode: true,
      sessionID: "ses_B",
      tool: "read",
      result: { content: "code" },
    },
    {
      status: "error",
      codemode: false,
      sessionID: "ses_B",
      tool: "read",
      result: { content: "failed" },
    },
    {
      status: "completed",
      codemode: false,
      sessionID: "ses_B",
      tool: "board_read",
      result: { content: "board" },
    },
  ];
  for (const ev of skippedEvents) {
    const before = ev.result.content;
    await h.after(ev);
    assert.equal(ev.result.content, before);
  }

  const ev1 = {
    status: "completed",
    codemode: false,
    sessionID: "ses_B",
    tool: "read",
    result: { content: "file" },
  };
  await h.after(ev1);
  assert.equal(
    ev1.result.content,
    `file\n\n[board:ses_A: 1 new — call board_read(since_id: 1, room: "ses_A")]`,
  );

  const ev2 = {
    status: "completed",
    codemode: false,
    sessionID: "ses_B",
    tool: "grep",
    result: { content: "hits" },
  };
  await h.after(ev2);
  assert.equal(ev2.result.content, "hits");

  await h.read({ since_id: 1, room: "ses_A" }, "ses_B");

  const ev3 = {
    status: "completed",
    codemode: false,
    sessionID: "ses_B",
    tool: "shell",
    result: { content: "after-read" },
  };
  await h.after(ev3);
  assert.equal(ev3.result.content, "after-read");

  await h.post({ text: "schema updated again" }, "ses_A");
  const ev4 = {
    status: "completed",
    codemode: false,
    sessionID: "ses_B",
    tool: "shell",
    result: { content: "done" },
  };
  await h.after(ev4);
  assert.equal(
    ev4.result.content,
    `done\n\n[board:ses_A: 1 new — call board_read(since_id: 2, room: "ses_A")]`,
  );

  const evC = {
    status: "completed",
    codemode: false,
    sessionID: "ses_C",
    tool: "read",
    result: { content: "outsider" },
  };
  await h.after(evC);
  assert.equal(evC.result.content, "outsider");

  // A subagent's post on the tree's own board yields the compact own-board notice.
  await h.post({ text: "child update" }, "ses_A_child");
  const evA = {
    status: "completed",
    codemode: false,
    sessionID: "ses_A",
    tool: "read",
    result: { content: "root" },
  };
  await h.after(evA);
  assert.equal(evA.result.content, `root\n\n[board: 1 new — call board_read(since_id: 0)]`);
});

test("passive execute.after seeds stale history on first sight", async (t) => {
  const h = await setup(t);

  await h.post({ text: "ancient" }, "ses_A");
  const file = roomFilePath("ses_A");
  const lines = fs.readFileSync(file, "utf8").trim().split(/\r?\n/);
  const entryIndex = lines.findIndex((line) => {
    const parsed = JSON.parse(line);
    return parsed._meta !== "members" && parsed.id === 1;
  });
  const staleEntry = JSON.parse(lines[entryIndex]);
  staleEntry.ts = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  lines[entryIndex] = JSON.stringify(staleEntry);
  fs.writeFileSync(file, lines.join("\n") + "\n", "utf8");
  _resetCache();

  const quietInvite = await h.post(
    { text: "fresh", mentions: ["@session:ses_B"], notify: false },
    "ses_A",
  );
  assert.equal(quietInvite.content, "Posted #2 to ses_A, invited: ses_B");
  assert.equal(h.state.prompts.length, 0);

  const ev = {
    status: "completed",
    codemode: false,
    sessionID: "ses_B",
    tool: "read",
    result: { content: "file" },
  };
  await h.after(ev);
  assert.equal(
    ev.result.content,
    `file\n\n[board:ses_A: 1 new — call board_read(since_id: 1, room: "ses_A")]`,
  );
});

test("failing wakeup targets do not fail the post", async (t) => {
  const h = await setup(t);
  h.state.sessions.set("ses_ok", { id: "ses_ok" });
  h.state.fail.set("ses_gone", "session closed");

  const res = await h.post(
    { text: "ping", mentions: ["ses_gone", "ses_ok"], notify: true },
    "ses_A",
  );
  assert.match(res.content, /^Posted #1 to ses_A/);
  assert.ok(res.content.includes("nudged: ses_ok"));
  assert.ok(res.content.includes("notify_errors: ses_gone: session closed"));
  assert.equal(h.state.prompts.length, 2);

  const { entries, total } = await h.rpcRead({ session_id: "ses_A" });
  assert.equal(total, 1);
  assert.equal(entries[0].text, "ping");
  assert.deepEqual(entries[0].mentions, ["ses_gone", "ses_ok"]);
});

test("board_clear archives the room, emits cleared, and resets it", async (t) => {
  const h = await setup(t);
  await h.post({ text: "first" }, "ses_A");

  const res = await h.clear({}, "ses_A");
  const cleared = h.state.events.find((e) => e.name === "cleared");
  assert.ok(cleared);
  assert.equal(cleared.data.room, "ses_A");
  assert.ok(cleared.data.archived_to);
  assert.equal(res.content, `Cleared ses_A (archived to ${cleared.data.archived_to})`);

  const after = await h.read({}, "ses_A");
  assert.equal(after.content.split("\n")[0], "[board:ses_A last_id=0 showing=0/0]");
  const { total } = await h.rpcRead({ session_id: "ses_A" });
  assert.equal(total, 0);

  const empty = await h.clear({}, "ses_A");
  assert.equal(empty.content, "Board ses_A was already empty");
  assert.equal(h.state.events.filter((e) => e.name === "cleared").length, 2);
});
