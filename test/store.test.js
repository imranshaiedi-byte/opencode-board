import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import BoardRpcDefault, { BoardRpc } from "../src/rpc.js";
import {
  _resetCache,
  appendBoard,
  appendDm,
  boardFilePath,
  boardStamp,
  clearBoard,
  clearDm,
  dmFilePath,
  dmThreadId,
  formatBoardEntries,
  formatBoardEntry,
  getBoardsDir,
  listDmThreads,
  normalizeSessionRef,
  parseDmFilename,
  readBoard,
  readDm,
  sanitizeId,
  shortSession,
} from "../src/store.js";

const OWNER = "ses_d3699bc6bffdGBtnUIQmAzZQSs";
const DM_A = "ses_dmAlpha00000000000A1";
const DM_B = "ses_dmBravo00000000000B2";
const DM_C = "ses_dmCharlie000000000C3";
const DM_D = "ses_dmDelta00000000000D4";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let root;
let boardsDir;
let prevDir;

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-board-test-"));
  boardsDir = path.join(root, "boards");
  prevDir = process.env.OPENCODE_BOARD_DIR;
  process.env.OPENCODE_BOARD_DIR = boardsDir;
  _resetCache();
});

after(() => {
  _resetCache();
  if (prevDir === undefined) delete process.env.OPENCODE_BOARD_DIR;
  else process.env.OPENCODE_BOARD_DIR = prevDir;
  fs.rmSync(root, { recursive: true, force: true });
});

test("sanitizeId preserves ASCII case while blocking traversal", () => {
  assert.equal(getBoardsDir(), boardsDir);
  assert.equal(sanitizeId(OWNER), OWNER);
  assert.equal(sanitizeId("  My Board  "), "My-Board");
  assert.equal(sanitizeId("UPPER_Case.Room-1"), "UPPER_Case.Room-1");
  assert.notEqual(sanitizeId("My Board"), sanitizeId("my board"));
  assert.equal(sanitizeId("../../etc/passwd"), "etc-passwd");
  assert.equal(sanitizeId("..\\..\\windows"), "windows");
  assert.equal(sanitizeId("A/B..C\\D  E"), "A-B.C-D-E");
  assert.equal(sanitizeId("..."), "default");
  assert.equal(sanitizeId(""), "default");
  assert.equal(sanitizeId("   "), "default");
  assert.equal(sanitizeId(undefined), "default");
  assert.equal(sanitizeId("a".repeat(100)).length, 64);
  assert.equal(boardFilePath(OWNER), path.join(boardsDir, `${OWNER}.jsonl`));
  assert.equal(boardFilePath("My Board"), path.join(boardsDir, "My-Board.jsonl"));
});

test("normalizeSessionRef and shortSession", () => {
  assert.equal(normalizeSessionRef("@session:ses_abc123"), "ses_abc123");
  assert.equal(normalizeSessionRef("@ses_abc123"), "ses_abc123");
  assert.equal(normalizeSessionRef("ses_abc123"), "ses_abc123");
  assert.equal(normalizeSessionRef("  @SESSION:ses_abc123  "), "ses_abc123");
  assert.equal(normalizeSessionRef("session:ses_abc123"), "ses_abc123");
  assert.equal(normalizeSessionRef(null), "");
  assert.equal(normalizeSessionRef(undefined), "");

  assert.equal(shortSession(""), "unknown");
  assert.equal(shortSession(null), "unknown");
  assert.equal(shortSession("human"), "human");
  assert.equal(shortSession("ses_short"), "ses_short");
  assert.equal(shortSession(OWNER), `ses_…${OWNER.slice(-6)}`);
  assert.equal(shortSession("abcdefghijklmno"), "abcdef…lmno");
});

test("dmThreadId is symmetric and parseDmFilename only accepts active DM files", () => {
  const id = dmThreadId(DM_A, DM_B);
  const sorted = [DM_A, DM_B].sort();
  assert.equal(id, dmThreadId(DM_B, DM_A));
  assert.equal(id, `dm--${sorted[0]}--${sorted[1]}`);
  assert.equal(dmFilePath(DM_A, DM_B), dmFilePath(DM_B, DM_A));
  assert.equal(dmFilePath(DM_A, DM_B), path.join(boardsDir, `${id}.jsonl`));
  assert.equal(dmThreadId("b b", "A"), "dm--A--b-b");

  assert.deepEqual(parseDmFilename("dm--ses_A--ses_B.jsonl"), ["ses_A", "ses_B"]);
  assert.deepEqual(parseDmFilename("dm--a.b--c_d-e.jsonl"), ["a.b", "c_d-e"]);
  assert.equal(parseDmFilename("dm--ses_A--ses_B.archive-20260101T000000Z.jsonl"), null);
  assert.equal(parseDmFilename(`${OWNER}.jsonl`), null);
  assert.equal(parseDmFilename("xdm--a--b.jsonl"), null);
  assert.equal(parseDmFilename("dm--only-one.jsonl"), null);
  assert.equal(parseDmFilename("dm--ses_A--ses_B.txt"), null);
  assert.equal(parseDmFilename(""), null);
});

test("formatBoard helpers render board entries", () => {
  const entry = { id: 1, from: "agent", text: "hello" };
  assert.equal(formatBoardEntry(entry), "#1 agent: hello");
  assert.equal(formatBoardEntry({ id: 2, from: "ses_x", label: "Scout", text: "ok" }), "#2 Scout (ses_x): ok");
  assert.equal(formatBoardEntry({ id: 3, text: "anon" }), "#3 unknown: anon");
  assert.equal(formatBoardEntries([]), "(no entries)");
  assert.equal(formatBoardEntries(undefined), "(no entries)");
  assert.equal(formatBoardEntries([entry, { id: 2, from: "b", text: "two" }]), "#1 agent: hello\n#2 b: two");
});

test("boardStamp tracks existence and changes across appends and clear", async () => {
  const rootId = "ses_boardStamp00000000001";
  assert.equal(boardStamp(rootId), "");
  await appendBoard(rootId, { from: "a", text: "one" });
  const first = boardStamp(rootId);
  assert.equal(typeof first, "string");
  assert.ok(first.length > 0);
  await appendBoard(rootId, { from: "a", text: "two" });
  const second = boardStamp(rootId);
  assert.ok(second.length > 0);
  assert.notEqual(second, first);
  await clearBoard(rootId);
  assert.equal(boardStamp(rootId), "");
});

test("15 concurrent board appends get monotonic ids 1..15", async () => {
  const rootId = "ses_boardConcurrent000001";
  const results = await Promise.all(
    Array.from({ length: 15 }, (_, i) => appendBoard(rootId, { from: "agent", text: `msg ${i + 1}` })),
  );
  const expectedIds = Array.from({ length: 15 }, (_, i) => i + 1);
  assert.deepEqual(results.map((e) => e.id).sort((a, b) => a - b), expectedIds);

  const board = readBoard(rootId);
  assert.equal(board.root_session_id, rootId);
  assert.equal(board.entries.length, 15);
  assert.equal(board.total, 15);
  assert.equal(board.last_id, 15);
  assert.deepEqual(board.entries.map((e) => e.id), expectedIds);
  assert.ok(board.entries.every((e) => typeof e.ts === "string" && e.text.startsWith("msg ")));

  const lines = fs.readFileSync(boardFilePath(rootId), "utf8").trim().split("\n");
  assert.equal(lines.length, 15);
  assert.doesNotThrow(() => lines.forEach((line) => JSON.parse(line)));

  const labeled = await appendBoard("ses_boardLabel0000000001", { from: "a", label: "  ", text: "blank label" });
  assert.equal("label" in labeled, false);
  await assert.rejects(appendBoard(rootId, { text: "   " }), /non-empty/);
});

test("board recovers max id from disk after external writes and cache reset", async () => {
  const rootId = "ses_boardExternal0000001";
  await appendBoard(rootId, { text: "first" });
  const file = boardFilePath(rootId);
  fs.appendFileSync(file, JSON.stringify({ id: 50, ts: new Date().toISOString(), from: "ext", text: "external" }) + "\n", "utf8");
  _resetCache();

  const next = await appendBoard(rootId, { text: "after external" });
  assert.equal(next.id, 51);
  const board = readBoard(rootId);
  assert.equal(board.last_id, 51);
  assert.deepEqual(board.entries.map((e) => e.id), [1, 50, 51]);
});

test("malformed jsonl lines are skipped on read and max id recovery", async () => {
  const rootId = "ses_boardMalformed000001";
  fs.mkdirSync(boardsDir, { recursive: true });
  fs.writeFileSync(
    boardFilePath(rootId),
    [
      JSON.stringify({ id: 1, ts: "2026-01-01T00:00:00.000Z", from: "a", text: "one" }),
      "{not json",
      JSON.stringify({ id: "bad" }),
      JSON.stringify({ id: null, text: "nope" }),
      JSON.stringify([1, 2, 3]),
      "",
      JSON.stringify({ id: 7, ts: "2026-01-02T00:00:00.000Z", from: "b", text: "seven" }),
      "null",
      "42",
    ].join("\n") + "\n",
    "utf8",
  );

  const board = readBoard(rootId);
  assert.deepEqual(board.entries.map((e) => e.id), [1, 7]);
  assert.equal(board.last_id, 7);
  assert.equal(board.total, 2);
  const next = await appendBoard(rootId, { text: "eight" });
  assert.equal(next.id, 8);
});

test("readBoard filters by since_id and clamps limit", async () => {
  const rootId = "ses_boardWindow000000001";
  for (let i = 1; i <= 5; i += 1) await appendBoard(rootId, { from: "a", text: `m${i}` });

  const windowed = readBoard(rootId, { since_id: 2, limit: 2 });
  assert.deepEqual(windowed.entries.map((e) => e.id), [4, 5]);
  assert.equal(windowed.total, 3);
  assert.equal(windowed.last_id, 5);

  assert.deepEqual(readBoard(rootId, { since_id: 5 }).entries, []);
  assert.equal(readBoard(rootId, { since_id: 5 }).total, 0);
  assert.equal(readBoard(rootId, { limit: 0 }).entries.length, 5);
  assert.equal(readBoard(rootId, { limit: -3 }).entries.length, 5);

  const missing = readBoard("ses_boardWindowMissing01");
  assert.deepEqual(missing.entries, []);
  assert.equal(missing.total, 0);
  assert.equal(missing.last_id, 0);
});

test("clearBoard archives the log and resets ids", async () => {
  const rootId = "ses_boardClear0000000001";
  await appendBoard(rootId, { from: "a", text: "one" });
  await appendBoard(rootId, { from: "a", text: "two" });
  const file = boardFilePath(rootId);

  const cleared = await clearBoard(rootId);
  assert.equal(cleared.root_session_id, rootId);
  assert.match(cleared.archived_to, /^ses_boardClear0000000001\.archive-\d{8}T\d{6}Z(?:-\d+)?\.jsonl$/);
  assert.equal(fs.existsSync(file), false);
  const archived = fs.readFileSync(path.join(boardsDir, cleared.archived_to), "utf8");
  assert.equal(archived.trim().split("\n").length, 2);

  const empty = readBoard(rootId);
  assert.deepEqual(empty.entries, []);
  assert.equal(empty.total, 0);
  assert.equal(empty.last_id, 0);

  const next = await appendBoard(rootId, { from: "a", text: "fresh" });
  assert.equal(next.id, 1);

  const clearedAgain = await clearBoard("ses_boardClearMissing001");
  assert.equal(clearedAgain.root_session_id, "ses_boardClearMissing001");
  assert.equal(clearedAgain.archived_to, null);
});

test("appendDm and readDm are symmetric from both participants", async () => {
  const first = await appendDm(DM_A, DM_B, {
    from: "agentA",
    from_root: DM_A,
    to: "agentB",
    to_root: DM_B,
    label: "Alpha",
    text: "hello B",
  });
  assert.equal(first.id, 1);
  assert.equal(first.from, "agentA");
  assert.equal(first.from_root, DM_A);
  assert.equal(first.to, "agentB");
  assert.equal(first.to_root, DM_B);
  assert.equal(first.label, "Alpha");

  const second = await appendDm(DM_B, DM_A, {
    from: "agentB",
    from_root: DM_B,
    to: "agentA",
    to_root: DM_A,
    label: "  ",
    text: "hello A",
  });
  assert.equal(second.id, 2);
  assert.equal(second.from_root, DM_B);
  assert.equal(second.to_root, DM_A);
  assert.equal("label" in second, false);

  const fromA = readDm(DM_A, DM_B);
  const fromB = readDm(DM_B, DM_A);
  assert.equal(fromA.peer, DM_B);
  assert.equal(fromB.peer, DM_A);
  assert.equal(fromA.thread_id, dmThreadId(DM_A, DM_B));
  assert.equal(fromB.thread_id, fromA.thread_id);
  assert.deepEqual(fromA.entries.map((e) => e.id), [1, 2]);
  assert.deepEqual(fromB.entries, fromA.entries);
  assert.equal(fromA.total, 2);
  assert.equal(fromA.last_id, 2);
  assert.equal(fromB.last_id, 2);
  assert.equal(fs.existsSync(dmFilePath(DM_A, DM_B)), true);

  const windowed = readDm(DM_A, DM_B, { since_id: 1, limit: 1 });
  assert.deepEqual(windowed.entries.map((e) => e.id), [2]);
  assert.equal(windowed.total, 1);
  assert.equal(windowed.last_id, 2);

  const third = await appendDm(DM_A, DM_B, { from: "x", to: "y", text: "defaults" });
  assert.equal(third.id, 3);
  assert.equal(third.from_root, DM_A);
  assert.equal(third.to_root, DM_B);

  await assert.rejects(appendDm(DM_A, DM_B, { text: "" }), /non-empty/);
});

test("listDmThreads isolates pairs and sorts newest first", async () => {
  await appendDm(DM_A, DM_B, { from: "a", from_root: DM_A, to: "b", to_root: DM_B, text: "secret A-B" });
  await sleep(15);

  assert.deepEqual(listDmThreads(DM_C), { root_session_id: DM_C, threads: [] });
  assert.deepEqual(listDmThreads(DM_D), { root_session_id: DM_D, threads: [] });

  await appendDm(DM_A, DM_C, { from: "a", from_root: DM_A, to: "c", to_root: DM_C, text: "hello C" });
  await sleep(15);
  await appendDm(DM_C, DM_B, { from: "c", from_root: DM_C, to: "b", to_root: DM_B, text: "hey B" });

  const threadsA = listDmThreads(DM_A);
  assert.equal(threadsA.root_session_id, DM_A);
  assert.deepEqual(threadsA.threads.map((t) => t.peer), [DM_C, DM_B]);
  assert.equal(threadsA.threads[0].count, 1);
  assert.equal(threadsA.threads[0].last_id, 1);
  assert.equal(threadsA.threads[0].last_text, "hello C");
  assert.equal(typeof threadsA.threads[0].updated_at, "string");
  assert.ok(threadsA.threads[0].updated_at > threadsA.threads[1].updated_at);
  assert.equal(threadsA.threads[1].last_text, "secret A-B");

  const threadsB = listDmThreads(DM_B);
  assert.deepEqual(threadsB.threads.map((t) => t.peer), [DM_C, DM_A]);
  assert.deepEqual(threadsB.threads.map((t) => t.last_text), ["hey B", "secret A-B"]);

  const threadsC = listDmThreads(DM_C);
  assert.deepEqual(threadsC.threads.map((t) => t.peer), [DM_B, DM_A]);
  assert.deepEqual(threadsC.threads.map((t) => t.last_text), ["hey B", "hello C"]);
  assert.ok(!threadsC.threads.some((t) => t.last_text === "secret A-B"));

  assert.deepEqual(listDmThreads(DM_D).threads, []);
  assert.deepEqual(listDmThreads(""), { root_session_id: "", threads: [] });
  assert.deepEqual(listDmThreads(null), { root_session_id: "", threads: [] });
});

test("clearDm archives the thread and removes it from listDmThreads", async () => {
  const E = "ses_dmEcho00000000000000E5";
  const F = "ses_dmFoxtrot00000000000F6";
  await appendDm(E, F, { from: "e", from_root: E, to: "f", to_root: F, text: "ping" });
  await appendDm(F, E, { from: "f", from_root: F, to: "e", to_root: E, text: "pong" });
  assert.equal(listDmThreads(E).threads.length, 1);
  assert.equal(listDmThreads(F).threads.length, 1);

  const cleared = await clearDm(E, F);
  assert.equal(cleared.peer, F);
  assert.ok(cleared.archived_to.startsWith(`${dmThreadId(E, F)}.archive-`));
  assert.match(cleared.archived_to, /^dm--.+--.+\.archive-\d{8}T\d{6}Z(?:-\d+)?\.jsonl$/);
  assert.equal(fs.existsSync(dmFilePath(E, F)), false);
  assert.equal(fs.existsSync(dmFilePath(F, E)), false);
  const archived = fs.readFileSync(path.join(boardsDir, cleared.archived_to), "utf8");
  assert.equal(archived.trim().split("\n").length, 2);

  assert.deepEqual(readDm(E, F).entries, []);
  assert.equal(readDm(E, F).last_id, 0);
  assert.deepEqual(listDmThreads(E).threads, []);
  assert.deepEqual(listDmThreads(F).threads, []);

  const clearAgain = await clearDm(F, E);
  assert.equal(clearAgain.peer, E);
  assert.equal(clearAgain.archived_to, null);

  const next = await appendDm(E, F, { from: "e", to: "f", text: "again" });
  assert.equal(next.id, 1);
  assert.equal(next.from_root, E);
  assert.equal(next.to_root, F);
});

test("BoardRpc exposes the private swarm board + DM RPC schema", () => {
  assert.equal(BoardRpcDefault, BoardRpc);
  assert.equal(BoardRpc.id, "board");
  assert.deepEqual(Object.keys(BoardRpc.methods).sort(), [
    "board_clear",
    "board_post",
    "board_read",
    "dm_clear",
    "dm_list",
    "dm_read",
    "dm_send",
  ]);
  assert.deepEqual(Object.keys(BoardRpc.events).sort(), [
    "board_cleared",
    "board_posted",
    "dm_cleared",
    "dm_posted",
  ]);

  const expectedRequired = {
    board_read: { input: [], output: ["root_session_id", "entries", "total", "last_id"] },
    board_post: { input: ["text"], output: ["root_session_id", "entry"] },
    board_clear: { input: [], output: ["root_session_id", "archived_to"] },
    dm_list: { input: [], output: ["root_session_id", "threads"] },
    dm_read: { input: ["peer"], output: ["peer", "thread_id", "entries", "total", "last_id"] },
    dm_send: { input: ["to", "text"], output: ["peer", "entry", "delivered"] },
    dm_clear: { input: ["peer"], output: ["peer", "archived_to"] },
  };
  for (const [name, expected] of Object.entries(expectedRequired)) {
    for (const side of ["input", "output"]) {
      const schema = BoardRpc.methods[name][side];
      assert.equal(schema.type, "object", `${name}.${side}`);
      assert.equal(schema.additionalProperties, false, `${name}.${side}`);
      assert.ok(schema.properties && typeof schema.properties === "object", `${name}.${side}.properties`);
      assert.deepEqual(schema.required ?? [], expected[side], `${name}.${side}.required`);
      for (const key of expected[side]) assert.ok(schema.properties[key], `${name}.${side}.${key}`);
    }
  }
  assert.deepEqual(BoardRpc.methods.dm_send.output.properties.error, { type: ["string", "null"] });
  assert.equal(BoardRpc.methods.board_read.output.properties.entries.items.type, "object");
  assert.equal(BoardRpc.methods.dm_list.output.properties.threads.items.type, "object");

  const expectedEventRequired = {
    board_posted: ["root_session_id", "entry"],
    board_cleared: ["root_session_id", "archived_to"],
    dm_posted: ["from_root", "to_root", "entry"],
    dm_cleared: ["peer_a", "peer_b", "archived_to"],
  };
  for (const [name, required] of Object.entries(expectedEventRequired)) {
    const schema = BoardRpc.events[name].schema;
    assert.equal(schema.type, "object");
    assert.equal(schema.additionalProperties, false);
    assert.deepEqual(schema.required, required);
    for (const key of required) assert.ok(schema.properties[key]);
  }
});
