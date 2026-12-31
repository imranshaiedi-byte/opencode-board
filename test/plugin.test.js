import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import plugin from "../src/index.js";
import { _resetCache, boardFilePath, shortSession } from "../src/store.js";

async function setup(t, opts = {}) {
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
    skills: new Map(),
  };

  for (const [id, parentID, title] of [
    ["ses_A", null, "Alpha Main"],
    ["ses_A_child", "ses_A", "Alpha Child"],
    ["ses_B", null, "Beta Main"],
    ["ses_B_child", "ses_B", "Beta Child"],
    ["ses_C", null, "Gamma"],
    ["ses_notitle", null, null],
  ]) {
    const info = { id };
    if (parentID) info.parentID = parentID;
    if (title) info.title = title;
    state.sessions.set(id, info);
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
    skill: {
      transform: async (fn) => {
        fn({
          get: (id) => state.skills.get(id),
          add: (skill) => state.skills.set(skill.id, skill),
        });
        let disposed = false;
        return {
          dispose: () => {
            if (!disposed) state.disposed.push("skills");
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
      synthetic: async (args) => {
        state.prompts.push(args);
        if (state.fail.has(args.sessionID)) throw new Error(state.fail.get(args.sessionID));
        return { ok: true };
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

  if (opts.existingSwarmSkill) {
    state.skills.set("swarm", {
      id: "swarm",
      name: "Swarm",
      content: opts.existingSwarmSkill,
      path: "user-custom.md",
    });
  }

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
  const send = (input, sessionID = "ses_A") =>
    state.tools.get("session_send").execute(input, { sessionID });
  const rpcRead = (input = {}) => state.rpc.handlers.board_read(input);
  const rpcPost = (input = {}) => state.rpc.handlers.board_post(input);
  const rpcClear = (input = {}) => state.rpc.handlers.board_clear(input);
  const rpcDmList = (input = {}) => state.rpc.handlers.dm_list(input);
  const rpcDmRead = (input = {}) => state.rpc.handlers.dm_read(input);
  const rpcDmSend = (input = {}) => state.rpc.handlers.dm_send(input);
  const rpcDmClear = (input = {}) => state.rpc.handlers.dm_clear(input);
  const after = (event) => state.toolHooks.get("execute.after")(event);

  return {
    dir,
    state,
    ctx,
    cleanup,
    post,
    read,
    send,
    rpcRead,
    rpcPost,
    rpcClear,
    rpcDmList,
    rpcDmRead,
    rpcDmSend,
    rpcDmClear,
    after,
  };
}

test("registers board tools, RPC, hooks, and cleanup disposes all", async (t) => {
  const h = await setup(t);

  assert.deepEqual([...h.state.tools.keys()].sort(), [
    "board_post",
    "board_read",
    "session_send",
  ]);
  assert.equal(h.state.rpc.def.id, "board");
  assert.deepEqual(Object.keys(h.state.rpc.handlers).sort(), [
    "board_clear",
    "board_post",
    "board_read",
    "dm_clear",
    "dm_list",
    "dm_read",
    "dm_send",
  ]);

  const sendSchema = h.state.tools.get("session_send").input;
  assert.deepEqual(sendSchema.required, ["to", "text"]);
  assert.equal(sendSchema.additionalProperties, false);
  assert.equal(h.state.tools.get("board_post").input.additionalProperties, false);

  const ctxHook = h.state.sessionHooks.get("context");
  assert.equal(typeof ctxHook, "function");
  const system = [];
  ctxHook({ system });
  assert.equal(system.length, 1);
  assert.equal(system[0].type, "text");
  assert.match(system[0].text, /Swarm Board/);
  assert.match(system[0].text, /session_send/);
  assert.match(system[0].text, /Never reply to pure acknowledgments/);

  assert.equal(typeof h.state.toolHooks.get("execute.after"), "function");

  const swarmSkill = h.state.skills.get("swarm");
  assert.ok(swarmSkill, "bundled swarm skill registered when absent");
  assert.equal(swarmSkill.id, "swarm");
  assert.equal(swarmSkill.name, "Swarm");
  assert.match(swarmSkill.description, /maximum subagent orchestration/i);
  assert.match(swarmSkill.content, /Swarm/);
  assert.match(swarmSkill.content, /board_post/);
  assert.equal(fs.existsSync(swarmSkill.path), true);

  const first = await h.post({ text: "hello" }, "ses_A");
  assert.equal(first.content, "Posted #1");

  await h.cleanup();
  assert.deepEqual(h.state.disposed.sort(), [
    "rpc",
    "session-hook:context",
    "skills",
    "tool-hook:execute.after",
    "tools",
  ]);
});

test("bundled swarm skill does not override an existing user-installed swarm skill", async (t) => {
  const h = await setup(t, { existingSwarmSkill: "my custom swarm skill" });
  const existing = h.state.skills.get("swarm");
  assert.equal(existing.content, "my custom swarm skill");
  assert.equal(existing.path, "user-custom.md");
  assert.equal(h.state.skills.size, 1);
});

test("session tree shares one board while separate roots stay isolated", async (t) => {
  const h = await setup(t);

  assert.equal((await h.post({ text: "a-root" }, "ses_A")).content, "Posted #1");
  assert.equal((await h.post({ text: "a-child" }, "ses_A_child")).content, "Posted #2");

  const aRead = await h.read({}, "ses_A");
  assert.equal(aRead.content.split("\n")[0], "[board last_id=2 showing=2/2]");
  assert.ok(aRead.content.includes("a-root"));
  assert.ok(aRead.content.includes("a-child"));

  const aChildRead = await h.read({}, "ses_A_child");
  assert.equal(aChildRead.content.split("\n")[0], "[board last_id=2 showing=2/2]");

  const a = await h.rpcRead({ session_id: "ses_A_child" });
  assert.equal(a.root_session_id, "ses_A");
  assert.equal(a.total, 2);
  assert.equal(a.last_id, 2);
  assert.deepEqual(
    a.entries.map((e) => e.text),
    ["a-root", "a-child"],
  );

  const bEmpty = await h.rpcRead({ session_id: "ses_B" });
  assert.equal(bEmpty.total, 0);
  assert.equal(bEmpty.last_id, 0);
  assert.deepEqual(bEmpty.entries, []);

  const bEmptyRead = await h.read({}, "ses_B");
  assert.equal(bEmptyRead.content.split("\n")[0], "[board last_id=0 showing=0/0]");

  assert.equal((await h.post({ text: "b-root" }, "ses_B")).content, "Posted #1");
  assert.equal((await h.post({ text: "b-child" }, "ses_B_child")).content, "Posted #2");

  const b = await h.rpcRead({ session_id: "ses_B" });
  assert.equal(b.total, 2);
  assert.deepEqual(
    b.entries.map((e) => e.text),
    ["b-root", "b-child"],
  );
  assert.deepEqual(
    b.entries.map((e) => e.id),
    [1, 2],
  );

  const aStill = await h.rpcRead({ session_id: "ses_A" });
  assert.equal(aStill.total, 2);
  assert.deepEqual(
    aStill.entries.map((e) => e.text),
    ["a-root", "a-child"],
  );
});

test("board_post stamps from strictly from toolContext.sessionID and emits board_posted", async (t) => {
  const h = await setup(t);

  const res = await h.post(
    { text: "from child", label: "backend", from: "spoofed" },
    "ses_A_child",
  );
  assert.equal(res.content, "Posted #1");

  const events = h.state.events.filter((e) => e.name === "board_posted");
  assert.equal(events.length, 1);
  assert.equal(events[0].data.root_session_id, "ses_A");
  assert.equal(events[0].data.entry.id, 1);
  assert.equal(events[0].data.entry.from, "ses_A_child");
  assert.equal(events[0].data.entry.label, "backend");
  assert.equal(events[0].data.entry.text, "from child");

  const { entries } = await h.rpcRead({ session_id: "ses_A" });
  assert.equal(entries[0].from, "ses_A_child");
});

test("execute.after notifies once per peer post, skips self/codemode/stale history, resets on read/clear, and isolates trees", async (t) => {
  const h = await setup(t);

  await h.post({ text: "ancient" }, "ses_A");
  const file = boardFilePath("ses_A");
  const lines = fs.readFileSync(file, "utf8").trim().split(/\r?\n/);
  const idx = lines.findIndex((line) => {
    const parsed = JSON.parse(line);
    return parsed.id === 1 && parsed.text === "ancient";
  });
  assert.ok(idx >= 0);
  const stale = JSON.parse(lines[idx]);
  stale.ts = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  lines[idx] = JSON.stringify(stale);
  fs.writeFileSync(file, lines.join("\n") + "\n", "utf8");
  _resetCache();

  await h.post({ text: "fresh" }, "ses_A_child");

  const skipped = [
    {
      status: "completed",
      codemode: true,
      sessionID: "ses_A",
      tool: "read",
      result: { content: "code" },
    },
    {
      status: "error",
      codemode: false,
      sessionID: "ses_A",
      tool: "read",
      result: { content: "failed" },
    },
    {
      status: "completed",
      codemode: false,
      sessionID: "ses_A",
      tool: "board_read",
      result: { content: "board" },
    },
    {
      status: "completed",
      codemode: false,
      sessionID: "ses_A",
      tool: "session_send",
      result: { content: "dm" },
    },
  ];
  for (const ev of skipped) {
    const before = ev.result.content;
    await h.after(ev);
    assert.equal(ev.result.content, before);
  }

  const ev1 = {
    status: "completed",
    codemode: false,
    sessionID: "ses_A",
    tool: "read",
    result: { content: "file" },
  };
  await h.after(ev1);
  assert.equal(ev1.result.content, "file\n\n[board: 1 new — call board_read(since_id: 1)]");

  const ev2 = {
    status: "completed",
    codemode: false,
    sessionID: "ses_A",
    tool: "grep",
    result: { content: "hits" },
  };
  await h.after(ev2);
  assert.equal(ev2.result.content, "hits");

  await h.post({ text: "self note" }, "ses_A");
  const evSelf = {
    status: "completed",
    codemode: false,
    sessionID: "ses_A",
    tool: "grep",
    result: { content: "self" },
  };
  await h.after(evSelf);
  assert.equal(evSelf.result.content, "self");

  const readRes = await h.read({ since_id: 1 }, "ses_A");
  assert.equal(readRes.content.split("\n")[0], "[board last_id=3 showing=2/2]");

  const ev3 = {
    status: "completed",
    codemode: false,
    sessionID: "ses_A",
    tool: "shell",
    result: { content: "after-read" },
  };
  await h.after(ev3);
  assert.equal(ev3.result.content, "after-read");

  await h.post({ text: "peer update" }, "ses_A_child");
  const ev4 = {
    status: "completed",
    codemode: false,
    sessionID: "ses_A",
    tool: "shell",
    result: { content: "done" },
  };
  await h.after(ev4);
  assert.equal(ev4.result.content, "done\n\n[board: 1 new — call board_read(since_id: 3)]");

  // Another tree's posts never surface on A's board.
  await h.post({ text: "b-only" }, "ses_B");
  const evA = {
    status: "completed",
    codemode: false,
    sessionID: "ses_A",
    tool: "read",
    result: { content: "a" },
  };
  await h.after(evA);
  assert.equal(evA.result.content, "a");

  await h.post({ text: "b-child" }, "ses_B_child");
  const evB = {
    status: "completed",
    codemode: false,
    sessionID: "ses_B",
    tool: "read",
    result: { content: "b" },
  };
  await h.after(evB);
  assert.equal(evB.result.content, "b\n\n[board: 1 new — call board_read(since_id: 0)]");

  await h.read({ since_id: 3 }, "ses_A");
  await h.post({ text: "array update" }, "ses_A_child");
  const ev5 = {
    status: "completed",
    codemode: false,
    sessionID: "ses_A",
    tool: "read",
    result: { content: [{ type: "text", text: "existing" }] },
  };
  await h.after(ev5);
  assert.deepEqual(ev5.result.content, [
    { type: "text", text: "existing" },
    { type: "text", text: "\n[board: 1 new — call board_read(since_id: 4)]" },
  ]);

  // Clearing resets cursors so new ids after the reset still notify.
  await h.rpcClear({ session_id: "ses_A" });
  await h.post({ text: "after reset" }, "ses_A_child");
  const ev6 = {
    status: "completed",
    codemode: false,
    sessionID: "ses_A",
    tool: "read",
    result: { content: "reset" },
  };
  await h.after(ev6);
  assert.equal(ev6.result.content, "reset\n\n[board: 1 new — call board_read(since_id: 0)]");
});

test("session_send normalizes targets, logs pairwise DMs, emits dm_posted, and prompts the target", async (t) => {
  const h = await setup(t);

  const sent = await h.send({ to: "@session:ses_B_child", text: "ping from A" }, "ses_A_child");
  assert.equal(sent.content, "Sent DM #1 to ses_B_child");
  assert.deepEqual(h.state.prompts, [
    {
      sessionID: "ses_B_child",
      text: "[DM from Alpha Main (@session:ses_A_child)]: ping from A",
      delivery: "queue",
      metadata: {
        opencode_board: { kind: "dm", id: 1, from: "ses_A_child", from_root: "ses_A" },
      },
    },
  ]);

  const dmEvent = h.state.events.find((e) => e.name === "dm_posted");
  assert.ok(dmEvent);
  assert.equal(dmEvent.data.from_root, "ses_A");
  assert.equal(dmEvent.data.to_root, "ses_B");
  assert.equal(dmEvent.data.entry.id, 1);
  assert.equal(dmEvent.data.entry.from, "ses_A_child");
  assert.equal(dmEvent.data.entry.from_root, "ses_A");
  assert.equal(dmEvent.data.entry.to, "ses_B_child");
  assert.equal(dmEvent.data.entry.to_root, "ses_B");

  const threads = await h.rpcDmList({ session_id: "ses_A" });
  assert.equal(threads.root_session_id, "ses_A");
  assert.equal(threads.threads.length, 1);
  assert.equal(threads.threads[0].peer, "ses_B");
  assert.equal(threads.threads[0].count, 1);
  assert.equal(threads.threads[0].last_id, 1);
  assert.equal(threads.threads[0].last_text, "ping from A");

  const dmRead = await h.rpcDmRead({ session_id: "ses_A", peer: "ses_B" });
  assert.equal(dmRead.total, 1);
  assert.equal(dmRead.last_id, 1);
  assert.deepEqual(
    dmRead.entries.map((e) => e.text),
    ["ping from A"],
  );

  h.state.prompts.length = 0;
  const steer = await h.send({ to: "ses_B", text: "urgent", steer: true }, "ses_A");
  assert.equal(steer.content, "Sent DM #2 to ses_B");
  assert.deepEqual(h.state.prompts, [
    {
      sessionID: "ses_B",
      text: "[DM from Alpha Main (@session:ses_A)]: urgent",
      delivery: "steer",
      metadata: {
        opencode_board: { kind: "dm", id: 2, from: "ses_A", from_root: "ses_A" },
      },
    },
  ]);

  h.state.prompts.length = 0;
  const eventsBefore = h.state.events.length;
  await assert.rejects(
    () => h.send({ to: "ses_A_child", text: "self" }, "ses_A_child"),
    /Cannot send a DM to yourself/,
  );
  await assert.rejects(
    () => h.send({ to: "@session:ses_A_child", text: "self" }, "ses_A_child"),
    /Cannot send a DM to yourself/,
  );
  await assert.rejects(
    () => h.send({ to: "ses_A_child", text: "same tree" }, "ses_A"),
    /own session tree; use board_post instead/,
  );
  await assert.rejects(
    () => h.send({ to: "ses_A", text: "same tree" }, "ses_A_child"),
    /own session tree; use board_post instead/,
  );
  await assert.rejects(
    () => h.send({ to: "", text: "no target" }, "ses_A"),
    /Target session ID is required/,
  );
  await assert.rejects(() => h.send({ to: "ses_B", text: "no caller" }, ""), /No active session/);
  assert.equal(h.state.prompts.length, 0);
  assert.equal(h.state.events.length, eventsBefore);

  h.state.fail.set("ses_B", "session closed");
  const failed = await h.send({ to: "ses_B", text: "still logged" }, "ses_A");
  assert.equal(failed.content, "Logged DM #3 to ses_B, delivery failed: session closed");
  h.state.fail.delete("ses_B");
  const afterFail = await h.rpcDmRead({ session_id: "ses_B", peer: "ses_A" });
  assert.equal(afterFail.total, 3);
  assert.equal(afterFail.entries[2].text, "still logged");

  h.state.fail.set("ses_gone", "session not found");
  const gone = await h.send({ to: "ses_gone", text: "to gone" }, "ses_A");
  assert.equal(gone.content, "Logged DM #1 to ses_gone, delivery failed: session not found");
  h.state.fail.delete("ses_gone");
  const goneRead = await h.rpcDmRead({ session_id: "ses_A", peer: "ses_gone" });
  assert.equal(goneRead.total, 1);
  assert.equal(goneRead.entries[0].text, "to gone");

  h.state.prompts.length = 0;
  await h.send({ to: "ses_B", text: "fallback" }, "ses_notitle");
  assert.deepEqual(h.state.prompts, [
    {
      sessionID: "ses_B",
      text: `[DM from ${shortSession("ses_notitle")} (@session:ses_notitle)]: fallback`,
      delivery: "queue",
      metadata: {
        opencode_board: { kind: "dm", id: 1, from: "ses_notitle", from_root: "ses_notitle" },
      },
    },
  ]);
});

test("human RPC board and DM handlers work and emit events", async (t) => {
  const h = await setup(t);

  assert.deepEqual(await h.rpcRead({}), {
    root_session_id: "",
    entries: [],
    total: 0,
    last_id: 0,
  });
  await assert.rejects(() => h.rpcPost({ text: "no session" }), /No active session/);

  const posted = await h.rpcPost({ session_id: "ses_A_child", text: "panel note" });
  assert.equal(posted.root_session_id, "ses_A");
  assert.equal(posted.entry.id, 1);
  assert.equal(posted.entry.from, "human");
  assert.equal(posted.entry.label, "you");
  assert.equal(posted.entry.text, "panel note");

  const boardEvent = h.state.events.find((e) => e.name === "board_posted");
  assert.ok(boardEvent);
  assert.deepEqual(boardEvent.data, { root_session_id: "ses_A", entry: posted.entry });

  const read = await h.rpcRead({ session_id: "ses_A" });
  assert.equal(read.total, 1);
  assert.equal(read.entries[0].from, "human");

  const labelled = await h.rpcPost({ session_id: "ses_A", text: "ops note", label: "ops" });
  assert.equal(labelled.entry.label, "ops");

  const dm1 = await h.rpcDmSend({ session_id: "ses_A", to: "@session:ses_B", text: "hello B" });
  assert.equal(dm1.peer, "ses_B");
  assert.equal(dm1.delivered, true);
  assert.equal(dm1.error, null);
  assert.equal(dm1.entry.id, 1);
  assert.equal(dm1.entry.from, "human");
  assert.equal(dm1.entry.label, "you");
  assert.equal(dm1.entry.to, "ses_B");
  assert.deepEqual(h.state.prompts, [
    {
      sessionID: "ses_B",
      text: "[DM from you (via @session:ses_A)]: hello B",
      delivery: "steer",
      metadata: {
        opencode_board: { kind: "dm", id: 1, from: "human", from_root: "ses_A" },
      },
    },
  ]);

  const dmEvent = h.state.events.find((e) => e.name === "dm_posted");
  assert.deepEqual(dmEvent.data, {
    from_root: "ses_A",
    to_root: "ses_B",
    entry: dm1.entry,
  });

  const dm2 = await h.rpcDmSend({
    session_id: "ses_A",
    to: "ses_B",
    text: "with label",
    label: "ops",
  });
  assert.equal(dm2.entry.label, "ops");
  assert.equal(h.state.prompts[1].text, "[DM from ops (via @session:ses_A)]: with label");
  assert.equal(h.state.prompts[1].delivery, "steer");

  const list = await h.rpcDmList({ session_id: "ses_A" });
  assert.equal(list.root_session_id, "ses_A");
  assert.equal(list.threads.length, 1);
  assert.equal(list.threads[0].peer, "ses_B");
  assert.equal(list.threads[0].count, 2);
  assert.equal(list.threads[0].last_id, 2);
  assert.equal(list.threads[0].last_text, "with label");

  const dmRead = await h.rpcDmRead({ session_id: "ses_A_child", peer: "ses_B_child" });
  assert.equal(dmRead.total, 2);
  assert.deepEqual(
    dmRead.entries.map((e) => e.text),
    ["hello B", "with label"],
  );
  await assert.rejects(() => h.rpcDmRead({ session_id: "ses_A" }), /Target session ID is required/);
  await assert.rejects(() => h.rpcDmRead({ peer: "ses_B" }), /No active session/);

  const dclear = await h.rpcDmClear({ session_id: "ses_A_child", peer: "ses_B" });
  assert.ok(dclear.archived_to);
  const clearEvent = h.state.events.find((e) => e.name === "dm_cleared");
  assert.deepEqual(clearEvent.data, {
    peer_a: "ses_A",
    peer_b: "ses_B",
    archived_to: dclear.archived_to,
  });
  const listAfter = await h.rpcDmList({ session_id: "ses_A" });
  assert.equal(listAfter.threads.length, 0);
  const dmReadAfter = await h.rpcDmRead({ session_id: "ses_A", peer: "ses_B" });
  assert.equal(dmReadAfter.total, 0);

  const bclear = await h.rpcClear({ session_id: "ses_A_child" });
  assert.equal(bclear.root_session_id, "ses_A");
  assert.ok(bclear.archived_to);
  const boardClearEvent = h.state.events.find((e) => e.name === "board_cleared");
  assert.deepEqual(boardClearEvent.data, bclear);
  const readAfter = await h.rpcRead({ session_id: "ses_A" });
  assert.equal(readAfter.total, 0);
  assert.equal(readAfter.last_id, 0);
});

test("rpc board_clear archives, emits board_cleared, resets cursors, and reports empty boards", async (t) => {
  const h = await setup(t);

  // Empty board: nothing archived, event still emitted.
  const empty = await h.rpcClear({ session_id: "ses_A" });
  assert.equal(empty.root_session_id, "ses_A");
  assert.equal(empty.archived_to, null);
  assert.equal(h.state.events.filter((e) => e.name === "board_cleared").length, 1);

  await h.post({ text: "first" }, "ses_A_child");
  const ev1 = {
    status: "completed",
    codemode: false,
    sessionID: "ses_A",
    tool: "read",
    result: { content: "one" },
  };
  await h.after(ev1);
  assert.equal(ev1.result.content, "one\n\n[board: 1 new — call board_read(since_id: 0)]");

  const res = await h.rpcClear({ session_id: "ses_A_child" });
  assert.equal(res.root_session_id, "ses_A");
  assert.ok(res.archived_to);
  const ev = h.state.events.find(
    (e) => e.name === "board_cleared" && e.data.archived_to === res.archived_to,
  );
  assert.ok(ev);
  assert.deepEqual(ev.data, res);

  const readAfter = await h.rpcRead({ session_id: "ses_A" });
  assert.equal(readAfter.total, 0);
  assert.equal(readAfter.last_id, 0);

  // Cursors reset by the clear: a new post notifies even though it reuses id 1.
  await h.post({ text: "after clear" }, "ses_A_child");
  const ev2 = {
    status: "completed",
    codemode: false,
    sessionID: "ses_A",
    tool: "read",
    result: { content: "two" },
  };
  await h.after(ev2);
  assert.equal(ev2.result.content, "two\n\n[board: 1 new — call board_read(since_id: 0)]");
  assert.equal(h.state.events.filter((e) => e.name === "board_cleared").length, 2);
});

test("execute.after fast-path skips without a board file and when the stamp is unchanged", async (t) => {
  const h = await setup(t);
  assert.equal(fs.existsSync(boardFilePath("ses_A")), false);

  const before = {
    status: "completed",
    codemode: false,
    sessionID: "ses_A",
    tool: "read",
    result: { content: "clean" },
  };
  await h.after(before);
  assert.equal(before.result.content, "clean");

  await h.post({ text: "peer one" }, "ses_A_child");
  const ev1 = {
    status: "completed",
    codemode: false,
    sessionID: "ses_A",
    tool: "read",
    result: { content: "one" },
  };
  await h.after(ev1);
  assert.equal(ev1.result.content, "one\n\n[board: 1 new — call board_read(since_id: 0)]");

  // Same file stamp: repeated tool calls skip the board read and stay quiet.
  const ev2 = {
    status: "completed",
    codemode: false,
    sessionID: "ses_A",
    tool: "grep",
    result: { content: "two" },
  };
  await h.after(ev2);
  assert.equal(ev2.result.content, "two");

  // New peer post changes the stamp and notifies again.
  await h.post({ text: "peer two" }, "ses_A_child");
  const ev3 = {
    status: "completed",
    codemode: false,
    sessionID: "ses_A",
    tool: "shell",
    result: { content: "three" },
  };
  await h.after(ev3);
  assert.equal(ev3.result.content, "three\n\n[board: 2 new — call board_read(since_id: 0)]");
});

test("board_post wake: true escalates to the root coordinator via silent synthetic queue", async (t) => {
  const h = await setup(t);

  // Quiet by default — never wakes coordinator.
  const quiet = await h.post({ text: "routine update", label: "backend" }, "ses_A_child");
  assert.equal(quiet.content, "Posted #1");
  assert.equal(h.state.prompts.length, 0);

  // Root calling wake: true does not self-wake.
  const selfWake = await h.post({ text: "main note", wake: true }, "ses_A");
  assert.equal(selfWake.content, "Posted #2");
  assert.equal(h.state.prompts.length, 0);

  // Subagent calling wake: true silently queues a synthetic escalation to root ses_A.
  const esc = await h.post(
    { text: "Need design call on auth token TTL", label: "backend", wake: true },
    "ses_A_child",
  );
  assert.equal(esc.content, "Posted #3, woke coordinator");
  assert.deepEqual(h.state.prompts, [
    {
      sessionID: "ses_A",
      text: "[board escalation #3 from backend (@session:ses_A_child)]: Need design call on auth token TTL",
      delivery: "queue",
      metadata: {
        opencode_board: {
          kind: "board_wake",
          id: 3,
          from: "ses_A_child",
          root_session_id: "ses_A",
        },
      },
    },
  ]);

  // Coordinator won't get a duplicate passive notice for #3 since it already got the wake.
  const evMain = {
    status: "completed",
    codemode: false,
    sessionID: "ses_A",
    tool: "read",
    result: { content: "ok" },
  };
  await h.after(evMain);
  assert.equal(evMain.result.content, "ok");

  // Wake failure does not fail the board post.
  h.state.fail.set("ses_A", "coordinator unavailable");
  const failed = await h.post({ text: "blocked again", label: "qa", wake: true }, "ses_A_child");
  assert.equal(failed.content, "Posted #4, wake failed: coordinator unavailable");
  const { total } = await h.rpcRead({ session_id: "ses_A" });
  assert.equal(total, 4);
});
