import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import BoardRpcDefault, { BoardRpc } from "../src/rpc.js";
import {
  _resetCache,
  appendEntry,
  clearRoom,
  formatEntries,
  formatEntry,
  getBoardInfo,
  getBoardsDir,
  isMember,
  listBoardsForMember,
  normalizeSessionRef,
  parseMentions,
  readRoom,
  roomFilePath,
  sanitizeRoom,
  shortSession,
} from "../src/store.js";

const OWNER = "ses_d3699bc6bffdGBtnUIQmAzZQSs";
const GUEST = "ses_guestB000000000000GuestX";
const THIRD = "ses_thirdD0000000000000ThirdX";

let root;
let boardsDir;
let prevDir;

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-board-test-"));
  boardsDir = path.join(root, "boards");
  prevDir = process.env.OPENCODE_BOARD_DIR;
  process.env.OPENCODE_BOARD_DIR = boardsDir;
});

after(() => {
  if (prevDir === undefined) delete process.env.OPENCODE_BOARD_DIR;
  else process.env.OPENCODE_BOARD_DIR = prevDir;
  fs.rmSync(root, { recursive: true, force: true });
});

test("sanitizeRoom preserves ASCII case while blocking traversal", () => {
  assert.equal(getBoardsDir(), boardsDir);
  assert.equal(sanitizeRoom(OWNER), OWNER);
  assert.equal(sanitizeRoom("  My Room  "), "My-Room");
  assert.equal(sanitizeRoom("UPPER_Case.Room-1"), "UPPER_Case.Room-1");
  assert.equal(sanitizeRoom("../../etc/passwd"), "etc-passwd");
  assert.equal(sanitizeRoom("..\\..\\windows"), "windows");
  assert.equal(sanitizeRoom("a\\b/c"), "a-b-c");
  assert.equal(sanitizeRoom("..."), "default");
  assert.equal(sanitizeRoom(""), "default");
  assert.equal(sanitizeRoom("   "), "default");
  assert.equal(sanitizeRoom(undefined), "default");
  assert.equal(sanitizeRoom("a".repeat(100)).length, 64);
  assert.equal(sanitizeRoom("foo..."), "foo");

  const tricky = sanitizeRoom("A/B..C\\D  E");
  assert.equal(tricky, "A-B.C-D-E");
  assert.ok(!tricky.includes("/") && !tricky.includes("\\") && !tricky.includes(".."));

  assert.equal(roomFilePath(OWNER), path.join(boardsDir, `${OWNER}.jsonl`));
  assert.equal(roomFilePath("My Room"), path.join(boardsDir, "My-Room.jsonl"));
  assert.notEqual(roomFilePath("My Room"), roomFilePath("my room"));
});

test("normalizeSessionRef and parseMentions handle @session: and @ prefixes", () => {
  assert.equal(normalizeSessionRef("@session:ses_abc123"), "ses_abc123");
  assert.equal(normalizeSessionRef("@ses_abc123"), "ses_abc123");
  assert.equal(normalizeSessionRef("ses_abc123"), "ses_abc123");
  assert.equal(normalizeSessionRef("  @SESSION:ses_abc123  "), "ses_abc123");
  assert.equal(normalizeSessionRef("session:ses_abc123"), "ses_abc123");
  assert.equal(normalizeSessionRef(null), "");
  assert.equal(normalizeSessionRef(undefined), "");

  const text = "ping @session:ses_abc123 and @ses_xyz_9, cc @ses_abc123 @notases_1";
  assert.deepEqual(parseMentions(text), ["ses_abc123", "ses_xyz_9"]);
  assert.deepEqual(parseMentions("@session:ses_abc123 @ses_abc123"), ["ses_abc123"]);
  assert.deepEqual(parseMentions("no mentions"), []);
  assert.deepEqual(parseMentions(null), []);
});

test("shortSession and format helpers", () => {
  assert.equal(shortSession(""), "unknown");
  assert.equal(shortSession(undefined), "unknown");
  assert.equal(shortSession("human"), "human");
  assert.equal(shortSession(OWNER), "ses_…AzZQSs");
  assert.equal(shortSession("ses_short"), "ses_short");
  assert.notEqual(shortSession("ses_d368b20f1ffeZMtW0jYYVQ8slD"), shortSession("ses_d368b2015ffesOB86ydCLsjd3Y"));
  assert.equal(shortSession("abcdefghijklmnop"), "abcdef…mnop");

  const line = formatEntry({
    id: 3,
    from: "ses_1234567890abcdef",
    label: "Alpha",
    text: "working",
    mentions: ["ses_abcdef1234567890", "human"],
  });
  assert.equal(line, "#3 Alpha (ses_1234567890abcdef) -> ses_abcdef1234567890, human: working");
  assert.equal(formatEntry({ id: 4, from: "human", text: "hi" }), "#4 human: hi");
  assert.equal(formatEntry({ id: 5, text: "no from" }), "#5 unknown: no from");
  assert.equal(formatEntries([]), "(no entries)");
  assert.equal(
    formatEntries([
      { id: 1, from: "human", text: "a" },
      { id: 2, from: "human", label: "You", text: "b" },
    ]),
    "#1 human: a\n#2 You (human): b",
  );
});

test("listBoardsForMember defaults an unknown session before any board exists", () => {
  assert.equal(fs.existsSync(boardsDir), false);
  assert.deepEqual(listBoardsForMember(), {
    root_session_id: "",
    default_room: "",
    recommended_room: "",
    rooms: [],
  });
  assert.deepEqual(listBoardsForMember(""), {
    root_session_id: "",
    default_room: "",
    recommended_room: "",
    rooms: [],
  });

  const listing = listBoardsForMember(OWNER);
  assert.deepEqual(listing, {
    root_session_id: OWNER,
    default_room: OWNER,
    recommended_room: OWNER,
    rooms: [{ id: OWNER, own: true, count: 0, last_id: 0, members: [OWNER], updated_at: null }],
  });
  assert.equal(fs.existsSync(boardsDir), false);

  assert.deepEqual(getBoardInfo(OWNER), {
    room: OWNER,
    exists: false,
    entries: [],
    members: [OWNER],
    last_id: 0,
    updated_at: null,
  });
  assert.deepEqual(getBoardInfo("never-created"), {
    room: "never-created",
    exists: false,
    entries: [],
    members: [],
    last_id: 0,
    updated_at: null,
  });
});

test("appendEntry writes entries and validates input", async () => {
  const created = await appendEntry("Basics Room", {
    from: "human",
    label: "You",
    text: "  hello  ",
    mentions: [`@session:${GUEST}`, `@${GUEST}`, " ", "@human"],
  });
  assert.equal(created.entry.id, 1);
  assert.equal(created.entry.text, "hello");
  assert.equal(created.entry.from, "human");
  assert.equal(created.entry.label, "You");
  assert.deepEqual(created.entry.mentions, [GUEST, "human"]);
  assert.ok(!Number.isNaN(Date.parse(created.entry.ts)));
  assert.deepEqual(created.members, []);
  assert.deepEqual(created.invited, []);
  assert.equal(roomFilePath("Basics Room"), path.join(boardsDir, "Basics-Room.jsonl"));

  const defaults = await appendEntry("Basics Room", { from: "ses_abcdef1234567890", text: "plain" });
  assert.equal(defaults.entry.id, 2);
  assert.equal("label" in defaults.entry, false);
  assert.equal("mentions" in defaults.entry, false);

  await assert.rejects(() => appendEntry("Basics Room", { from: "human", text: "   " }), /text/);
  await assert.rejects(() => appendEntry("Basics Room", { from: "human", text: null }), /text/);

  const rawLines = fs.readFileSync(roomFilePath("Basics Room"), "utf8").trim().split(/\r?\n/);
  assert.equal(rawLines.length, 2);
  assert.equal("_meta" in JSON.parse(rawLines[0]), false);

  const result = readRoom("Basics Room");
  assert.equal(result.room, "Basics-Room");
  assert.equal(result.total, 2);
  assert.equal(result.last_id, 2);
  assert.equal(result.exists, true);
  assert.deepEqual(result.members, []);
  assert.deepEqual(result.entries.map((e) => e.id), [1, 2]);

  assert.deepEqual(readRoom("never-created"), {
    room: "never-created",
    entries: [],
    total: 0,
    last_id: 0,
    members: [],
    exists: false,
  });
});

test("membership meta lines live in the jsonl and stay invisible to message entries", async () => {
  const first = await appendEntry(OWNER, {
    from: OWNER,
    label: "Owner",
    text: "hello team",
    mentions: [`@session:${GUEST}`, "@human"],
    addMembers: [`@session:${GUEST}`, `@${GUEST}`, `@${OWNER}`],
  });
  assert.equal(first.entry.id, 1);
  assert.deepEqual(first.members, [OWNER, GUEST]);
  assert.deepEqual(first.invited, [GUEST]);

  const lines = fs.readFileSync(roomFilePath(OWNER), "utf8").trim().split(/\r?\n/);
  assert.equal(lines.length, 2);
  const meta = JSON.parse(lines[0]);
  assert.equal(meta._meta, "members");
  assert.deepEqual(meta.members, [OWNER, GUEST]);
  assert.equal(typeof meta.ts, "string");
  assert.equal(JSON.parse(lines[1]).id, 1);
  assert.equal(roomFilePath(OWNER), path.join(boardsDir, `${OWNER}.jsonl`));

  const info = getBoardInfo(OWNER);
  assert.equal(info.room, OWNER);
  assert.equal(info.exists, true);
  assert.deepEqual(info.members, [OWNER, GUEST]);
  assert.deepEqual(info.entries.map((e) => e.id), [1]);
  assert.equal(info.last_id, 1);
  assert.equal(typeof info.updated_at, "string");
  assert.equal(isMember(info, OWNER), true);
  assert.equal(isMember(info, GUEST), true);
  assert.equal(isMember(info, THIRD), false);
  assert.equal(isMember(info, ""), false);
  assert.equal(isMember(info, undefined), false);

  const read = readRoom(OWNER);
  assert.equal(read.room, OWNER);
  assert.equal(read.exists, true);
  assert.deepEqual(read.members, [OWNER, GUEST]);
  assert.equal(read.total, 1);
  assert.equal(read.last_id, 1);
  assert.equal(read.entries.length, 1);
  assert.equal(read.entries[0].text, "hello team");

  // Re-inviting existing members does not append another meta line.
  const again = await appendEntry(OWNER, {
    from: GUEST,
    text: "still here",
    addMembers: [GUEST, `@session:${OWNER}`],
  });
  assert.equal(again.entry.id, 2);
  assert.deepEqual(again.invited, []);
  assert.deepEqual(again.members, [OWNER, GUEST]);
  assert.equal(fs.readFileSync(roomFilePath(OWNER), "utf8").trim().split(/\r?\n/).length, 3);

  const invited = await appendEntry(OWNER, { from: OWNER, text: "welcome", addMembers: [THIRD] });
  assert.equal(invited.entry.id, 3);
  assert.deepEqual(invited.invited, [THIRD]);
  assert.deepEqual(invited.members, [OWNER, GUEST, THIRD]);
  const afterInvite = fs
    .readFileSync(roomFilePath(OWNER), "utf8")
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
  assert.equal(afterInvite.length, 5);
  assert.equal(afterInvite[3]._meta, "members");
  assert.deepEqual(afterInvite[3].members, [OWNER, GUEST, THIRD]);
  assert.equal(afterInvite[4].id, 3);

  // Membership survives a restart (fresh cache) and stays out of entries.
  _resetCache();
  const restarted = getBoardInfo(OWNER);
  assert.deepEqual(restarted.members, [OWNER, GUEST, THIRD]);
  assert.deepEqual(restarted.entries.map((e) => e.id), [1, 2, 3]);
  assert.deepEqual(readRoom(OWNER, { limit: 100 }).members, [OWNER, GUEST, THIRD]);
});

test("listBoardsForMember isolates boards and recommends a shared board when own is empty", async () => {
  const A = "ses_AlphaTree00000000000RootA";
  const B = "ses_BravoTree00000000000RootB";
  const C = "ses_CharlieTree00000000RootC";

  const posted = await appendEntry(A, { from: A, label: "Alpha", text: "hello from A", addMembers: [B] });
  assert.deepEqual(posted.invited, [B]);

  const boardA = getBoardInfo(A);
  assert.equal(isMember(boardA, A), true);
  assert.equal(isMember(boardA, B), true);
  assert.equal(isMember(boardA, C), false);

  const forB = listBoardsForMember(B);
  assert.equal(forB.root_session_id, B);
  assert.equal(forB.default_room, B);
  assert.equal(forB.recommended_room, A);
  assert.equal(forB.rooms.length, 2);
  assert.deepEqual(forB.rooms[0], { id: B, own: true, count: 0, last_id: 0, members: [B], updated_at: null });
  assert.equal(forB.rooms[1].id, A);
  assert.equal(forB.rooms[1].own, false);
  assert.equal(forB.rooms[1].count, 1);
  assert.equal(forB.rooms[1].last_id, 1);
  assert.deepEqual(forB.rooms[1].members, [A, B]);
  assert.equal(typeof forB.rooms[1].updated_at, "string");

  const forA = listBoardsForMember(A);
  assert.equal(forA.recommended_room, A);
  assert.deepEqual(forA.rooms.map((r) => r.id), [A]);
  assert.equal(forA.rooms[0].own, true);
  assert.equal(forA.rooms[0].count, 1);

  const forC = listBoardsForMember(C);
  assert.equal(forC.root_session_id, C);
  assert.equal(forC.default_room, C);
  assert.equal(forC.recommended_room, C);
  assert.deepEqual(forC.rooms, [{ id: C, own: true, count: 0, last_id: 0, members: [C], updated_at: null }]);

  // Once B posts on its own board, B stays on its own board and A never sees B's board.
  await appendEntry(B, { from: B, label: "Bravo", text: "B here" });
  const forBAfter = listBoardsForMember(B);
  assert.equal(forBAfter.recommended_room, B);
  assert.deepEqual(forBAfter.rooms.map((r) => r.id), [B, A]);
  assert.equal(forBAfter.rooms[0].count, 1);
  assert.deepEqual(forBAfter.rooms[0].members, [B]);
  assert.equal(forBAfter.rooms[1].count, 1);

  const forAAfter = listBoardsForMember(A);
  assert.deepEqual(forAAfter.rooms.map((r) => r.id), [A]);
  assert.equal(forAAfter.recommended_room, A);

  const forCAfter = listBoardsForMember(C);
  assert.deepEqual(forCAfter.rooms.map((r) => r.id), [C]);
});

test("listBoardsForMember sorts shared boards newest first and recommends the first with messages", () => {
  const M = "ses_MemberSort00000000000Memb";
  const NewestEmpty = "ses_shareNewestEmpty00000000X";
  const NewestWithMsg = "ses_shareNewestMsg0000000000X";
  const TieA = "ses_shareTieA000000000000000X";
  const TieB = "ses_shareTieB000000000000000X";
  const Old = "ses_shareOld0000000000000000X";
  const NoTs = "ses_shareNoTs000000000000000X";

  const write = (room, lines) => {
    fs.mkdirSync(boardsDir, { recursive: true });
    fs.writeFileSync(roomFilePath(room), lines.map((line) => JSON.stringify(line)).join("\n") + "\n", "utf8");
  };
  const meta = (ts) => (ts ? { _meta: "members", members: [M], ts } : { _meta: "members", members: [M] });
  const entry = (ts) => ({ id: 1, ts, from: M, text: "hi" });

  write(NewestEmpty, [meta("2026-04-01T00:00:00.000Z")]);
  write(NewestWithMsg, [meta("2026-03-01T00:00:00.000Z"), entry("2026-03-01T00:00:00.000Z")]);
  write(TieB, [meta("2026-02-01T00:00:00.000Z"), entry("2026-02-01T00:00:00.000Z")]);
  write(TieA, [meta("2026-02-01T00:00:00.000Z"), entry("2026-02-01T00:00:00.000Z")]);
  write(Old, [
    meta("2026-01-01T00:00:00.000Z"),
    entry("2026-01-01T00:00:00.000Z"),
    { id: 2, ts: "2026-01-02T00:00:00.000Z", from: M, text: "second" },
  ]);
  write(NoTs, [meta()]);

  const forM = listBoardsForMember(M);
  assert.deepEqual(forM.rooms.map((r) => r.id), [M, NewestEmpty, NewestWithMsg, TieA, TieB, Old, NoTs]);
  assert.equal(forM.rooms[0].own, true);
  assert.equal(forM.rooms[0].count, 0);
  assert.equal(forM.recommended_room, NewestWithMsg);
  assert.equal(forM.rooms.find((r) => r.id === NoTs).updated_at, null);
  assert.equal(forM.rooms.find((r) => r.id === Old).count, 2);
  assert.equal(forM.rooms.find((r) => r.id === Old).last_id, 2);
  assert.equal(forM.rooms.find((r) => r.id === Old).updated_at, "2026-01-02T00:00:00.000Z");

  // When no shared board has messages yet, recommended_room falls back to the first shared one.
  const M2 = "ses_MemberSortTwo000000000M2";
  const EmptyShared = "ses_shareEmptyOnly000000000X";
  write(EmptyShared, [{ _meta: "members", members: [M2], ts: "2026-05-01T00:00:00.000Z" }]);
  const forM2 = listBoardsForMember(M2);
  assert.deepEqual(forM2.rooms.map((r) => r.id), [M2, EmptyShared]);
  assert.equal(forM2.recommended_room, EmptyShared);
});

test("15 concurrent appends get monotonic ids 1..15 with no corrupted lines", async () => {
  _resetCache();
  const results = await Promise.all(
    Array.from({ length: 15 }, (_, i) => appendEntry("concurrent", { from: `ses_${i}`, label: `A${i}`, text: `msg ${i}` })),
  );
  assert.deepEqual(
    results.map((r) => r.entry.id),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
  );

  const lines = fs
    .readFileSync(roomFilePath("concurrent"), "utf8")
    .split(/\r?\n/)
    .filter(Boolean);
  assert.equal(lines.length, 15);
  const parsed = lines.map((line) => JSON.parse(line));
  assert.deepEqual(
    parsed.map((e) => e.id),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
  );
  assert.deepEqual(
    parsed.map((e) => e.text).sort(),
    Array.from({ length: 15 }, (_, i) => `msg ${i}`).sort(),
  );
});

test("recovers max id from disk after _resetCache and across external writes", async () => {
  _resetCache();
  const next = await appendEntry("concurrent", { from: "ses_cold", text: "sixteen" });
  assert.equal(next.entry.id, 16);

  // Simulate another plugin instance appending #17 directly to disk.
  fs.appendFileSync(
    roomFilePath("concurrent"),
    JSON.stringify({ id: 17, ts: new Date().toISOString(), from: "ses_other", text: "seventeen" }) + "\n",
    "utf8",
  );
  const afterExternal = await appendEntry("concurrent", { from: "ses_cold", text: "eighteen" });
  assert.equal(afterExternal.entry.id, 18);

  const room = readRoom("concurrent", { limit: 50 });
  assert.equal(room.total, 18);
  assert.equal(room.last_id, 18);
  assert.equal(room.exists, true);
  assert.deepEqual(room.members, []);
});

test("malformed jsonl lines are skipped on read and max id recovery", async () => {
  await appendEntry("dirty", { from: "human", text: "one" });
  await appendEntry("dirty", { from: "human", text: "two" });
  fs.appendFileSync(
    roomFilePath("dirty"),
    [
      "",
      "not json",
      '{"id":"not-a-number","text":"bad"}',
      "[1,2,3]",
      "null",
      '{"id":7,"ts":"2026-01-01T00:00:00.000Z","from":"human","text":"manual seven"}',
      '{"id":8,"text":truncated',
      "",
    ].join("\n"),
    "utf8",
  );

  const listing = readRoom("dirty", { limit: 100 });
  assert.deepEqual(
    listing.entries.map((e) => e.id),
    [1, 2, 7],
  );
  assert.equal(listing.total, 3);
  assert.equal(listing.last_id, 7);
  assert.equal(listing.exists, true);
  assert.deepEqual(listing.members, []);

  _resetCache();
  const next = await appendEntry("dirty", { from: "human", text: "after malformed" });
  assert.equal(next.entry.id, 8);

  const filtered = readRoom("dirty", { since_id: 2, limit: 100 });
  assert.deepEqual(
    filtered.entries.map((e) => e.id),
    [7, 8],
  );
  assert.equal(filtered.last_id, 8);

  // Malformed or non-string membership lines are ignored without corrupting valid members.
  const dirtySes = "ses_DirtySession000000000Dirty";
  await appendEntry(dirtySes, { from: dirtySes, text: "first" });
  fs.appendFileSync(
    roomFilePath(dirtySes),
    [
      '{"_meta":"members","members":"nope"}',
      '{"_meta":"members","members":[null,42,"","  ","ses_ManualInvite000000000InvX"]}',
      "not json",
      "",
    ].join("\n"),
    "utf8",
  );
  const sesInfo = getBoardInfo(dirtySes);
  assert.deepEqual(sesInfo.entries.map((e) => e.id), [1]);
  assert.equal(sesInfo.last_id, 1);
  assert.deepEqual(sesInfo.members, [dirtySes, "ses_ManualInvite000000000InvX"]);
  assert.equal(isMember(sesInfo, "ses_ManualInvite000000000InvX"), true);
});

test("readRoom filters by since_id and returns the newest limit entries", async () => {
  for (const text of ["one", "two", "three", "four", "five"]) {
    await appendEntry("filters", { from: "human", text });
  }

  let res = readRoom("filters");
  assert.equal(res.exists, true);
  assert.deepEqual(res.members, []);
  assert.equal(res.total, 5);
  assert.deepEqual(res.entries.map((e) => e.id), [1, 2, 3, 4, 5]);

  res = readRoom("filters", { since_id: 2 });
  assert.deepEqual(res.entries.map((e) => e.id), [3, 4, 5]);
  assert.equal(res.total, 3);
  assert.equal(res.last_id, 5);

  res = readRoom("filters", { limit: 2 });
  assert.deepEqual(res.entries.map((e) => e.id), [4, 5]);
  assert.equal(res.total, 5);
  assert.equal(res.last_id, 5);

  res = readRoom("filters", { since_id: 2, limit: 2 });
  assert.deepEqual(res.entries.map((e) => e.id), [4, 5]);
  assert.equal(res.total, 3);
  assert.equal(res.last_id, 5);

  res = readRoom("filters", { since_id: 5 });
  assert.deepEqual(res.entries, []);
  assert.equal(res.total, 0);
  assert.equal(res.last_id, 5);
});

test("clearRoom archives and resets ids and drops shared membership", async () => {
  await appendEntry("Clear Me", { from: "human", text: "before clear" });
  await appendEntry("Clear Me", { from: "human", text: "second" });

  assert.deepEqual(await clearRoom("no-such-room"), { room: "no-such-room", archived_to: null });

  const cleared = await clearRoom("Clear Me");
  assert.equal(cleared.room, "Clear-Me");
  assert.match(cleared.archived_to, /^Clear-Me\.archive-\d{8}T\d{6}Z(?:-\d+)?\.jsonl$/);
  assert.equal(fs.existsSync(roomFilePath("Clear Me")), false);
  assert.equal(fs.existsSync(path.join(boardsDir, cleared.archived_to)), true);

  const archived = fs
    .readFileSync(path.join(boardsDir, cleared.archived_to), "utf8")
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
  assert.deepEqual(archived.map((e) => e.id), [1, 2]);

  assert.deepEqual(getBoardInfo("Clear Me"), {
    room: "Clear-Me",
    exists: false,
    entries: [],
    members: [],
    last_id: 0,
    updated_at: null,
  });
  assert.equal(readRoom("Clear Me").last_id, 0);
  assert.equal(readRoom("Clear Me").entries.length, 0);

  const fresh = await appendEntry("Clear Me", { from: "human", text: "fresh" });
  assert.equal(fresh.entry.id, 1);

  const clearedAgain = await clearRoom("Clear Me");
  assert.notEqual(clearedAgain.archived_to, cleared.archived_to);
  assert.equal(fs.existsSync(path.join(boardsDir, clearedAgain.archived_to)), true);
  assert.equal(fs.existsSync(path.join(boardsDir, cleared.archived_to)), true);

  // Archives are ignored by board discovery and clearing drops invite-only access.
  const clearedSes = "ses_ClearSession00000000000X";
  await appendEntry(clearedSes, { from: clearedSes, text: "temp", addMembers: [THIRD] });
  const before = listBoardsForMember(THIRD);
  assert.ok(before.rooms.some((r) => r.id === clearedSes));
  const sesCleared = await clearRoom(clearedSes);
  assert.equal(sesCleared.room, clearedSes);
  assert.match(sesCleared.archived_to, /^ses_ClearSession00000000000X\.archive-\d{8}T\d{6}Z(?:-\d+)?\.jsonl$/);
  const after = listBoardsForMember(THIRD);
  assert.equal(after.rooms.some((r) => r.id === clearedSes), false);
  assert.deepEqual(getBoardInfo(clearedSes), {
    room: clearedSes,
    exists: false,
    entries: [],
    members: [clearedSes],
    last_id: 0,
    updated_at: null,
  });
});

test("BoardRpc exposes the private-board RPC schema", () => {
  assert.equal(BoardRpcDefault, BoardRpc);
  assert.equal(BoardRpc.id, "board");
  assert.deepEqual(Object.keys(BoardRpc.methods), ["list_rooms", "read", "post", "clear"]);
  assert.deepEqual(BoardRpc.methods.list_rooms.input.properties, { session_id: { type: "string" } });
  assert.deepEqual(BoardRpc.methods.list_rooms.output.required, [
    "root_session_id",
    "default_room",
    "recommended_room",
    "rooms",
  ]);
  assert.deepEqual(BoardRpc.methods.read.input.properties.session_id, { type: "string" });
  assert.deepEqual(BoardRpc.methods.read.output.required, ["room", "entries", "total", "last_id", "members"]);
  assert.deepEqual(BoardRpc.methods.post.input.required, ["text"]);
  assert.deepEqual(BoardRpc.methods.post.output.required, ["room", "entry", "members", "notified"]);
  assert.deepEqual(BoardRpc.methods.clear.output.required, ["room", "archived_to"]);
  assert.deepEqual(BoardRpc.events.posted.schema.required, ["room", "entry", "members"]);
  assert.deepEqual(BoardRpc.events.cleared.schema.required, ["room", "archived_to"]);
});
