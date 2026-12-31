import fs from "node:fs";
import { fileURLToPath } from "node:url";
import {
  normalizeSessionRef,
  shortSession,
  formatBoardEntries,
  boardStamp,
  readBoard,
  appendBoard,
  clearBoard,
  listDmThreads,
  readDm,
  appendDm,
  clearDm,
} from "./store.js";
import { BoardRpc } from "./rpc.js";

const RECENT_WINDOW_MS = 5 * 60 * 1000;
const SKILL_ID = "swarm";
const SKILL_FILE = fileURLToPath(new URL("../skills/swarm/SKILL.md", import.meta.url));

function parseFrontMatter(text) {
  const raw = String(text ?? "").replace(/^\uFEFF/, "");
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw);
  if (!match) return { data: {}, content: raw };
  const data = {};
  for (const line of match[1].split(/\r?\n/)) {
    const hit = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (hit) data[hit[1]] = hit[2].trim().replace(/^(['"])(.*)\1$/, "$2");
  }
  return { data, content: raw.slice(match[0].length) };
}

const BOARD_INSTRUCTIONS = [
  "## Swarm Board (`board_post` / `board_read`) & Cross-Session DMs (`session_send`)",
  "- Swarm board is private to this session and its subagents. Solo work: ignore it. Parallel subagents: post concise mid-task findings, decisions, or blockers with `board_post` (set `wake: true` only for blockers or design decisions that need the main coordinator to step in now), and call `board_read` when a `[board: ...]` notice appears or before shared edits.",
  "- Cross-session: use `session_send({ to, text })` to message another session directly (e.g. from `@session:ses_...`). Never reply to pure acknowledgments.",
  "- Orchestrating parallel subagents: load the `swarm` skill (bundled with this plugin when you have no own copy) for parallelization, exclusive write ownership, and wave planning.",
].join("\n");

const schema = (properties, required) => ({
  type: "object",
  properties,
  ...(required ? { required } : {}),
  additionalProperties: false,
});

export default {
  id: "opencode-board",

  async setup(plugin) {
    const rootCache = new Map();
    const sessionCursor = new Map();
    const lastNotifiedId = new Map();
    const lastCheckedStamp = new Map();
    let rpcReg, toolReg, toolHookReg, contextReg, skillReg;

    const norm = (value) => (value == null ? "" : normalizeSessionRef(value));

    const resolveRootSession = async (sessionID) => {
      const id = norm(sessionID);
      if (!id || id === "human") return id;
      if (rootCache.has(id)) return rootCache.get(id);

      const chain = [];
      const visited = new Set();
      let cur = id;
      let fullyResolved = true;
      for (let hop = 0; hop < 16 && cur && !visited.has(cur); hop += 1) {
        visited.add(cur);
        chain.push(cur);
        try {
          const info = await plugin.session.get({ sessionID: cur });
          const parent = norm(info?.parentID ?? info?.data?.parentID);
          if (!parent || visited.has(parent)) break;
          cur = parent;
        } catch {
          fullyResolved = false;
          break;
        }
      }
      if (fullyResolved) for (const visitedID of chain) rootCache.set(visitedID, cur);
      return cur;
    };

    const sessionTitle = async (sessionID) => {
      try {
        const info = await plugin.session?.get?.({ sessionID });
        const title = info?.title ?? info?.data?.title;
        return typeof title === "string" ? title.trim() : "";
      } catch {
        return "";
      }
    };

    const seedCursor = (sessionID, entries) => {
      const cutoff = Date.now() - RECENT_WINDOW_MS;
      let cursor = 0;
      for (const { ts, id } of entries) {
        const time = Date.parse(ts);
        if (!Number.isNaN(time) && time < cutoff && id > cursor) cursor = id;
      }
      sessionCursor.set(sessionID, cursor);
      return cursor;
    };

    const markRead = (sessionID, lastId, callerRoot) => {
      if (!sessionID) return;
      sessionCursor.set(sessionID, lastId);
      lastNotifiedId.set(sessionID, lastId);
      if (callerRoot) lastCheckedStamp.set(sessionID, boardStamp(callerRoot));
    };

    const resetCursors = (root) => {
      if (!root) return;
      const inTree = (sessionID) => sessionID === root || rootCache.get(sessionID) === root;
      for (const map of [sessionCursor, lastNotifiedId, lastCheckedStamp]) {
        for (const key of [...map.keys()]) if (inTree(key)) map.delete(key);
      }
    };

    const emitEvent = async (name, data) => {
      try {
        await rpcReg?.events?.emit?.(name, data);
      } catch {
        // Event listeners must never fail a board mutation.
      }
    };

    const deliverSynthetic = (sessionID, { text, delivery, metadata }) =>
      typeof plugin.session?.synthetic === "function"
        ? plugin.session.synthetic({ sessionID, text, delivery, metadata })
        : plugin.session.prompt({ sessionID, text, delivery });

    const sendDm = async ({ from, callerRoot, to, label, text, delivery }) => {
      const target = normalizeSessionRef(to);
      if (!target) throw new Error("Target session ID is required");
      if (!callerRoot) throw new Error("No active session");
      if (target === from) throw new Error("Cannot send a DM to yourself");
      const toRoot = await resolveRootSession(target);
      if (toRoot === callerRoot) {
        throw new Error("Target is in your own session tree; use board_post instead");
      }
      const entry = await appendDm(callerRoot, toRoot, {
        from, from_root: callerRoot, to: target, to_root: toRoot, label, text,
      });
      await emitEvent("dm_posted", { from_root: callerRoot, to_root: toRoot, entry });
      const title = from === "human" ? "" : await sessionTitle(callerRoot);
      const sender =
        from === "human"
          ? `DM from ${label || "you"} (via @session:${callerRoot})`
          : `DM from ${title || label || shortSession(from)} (@session:${from})`;
      try {
        await deliverSynthetic(target, {
          text: `[${sender}]: ${entry.text}`,
          delivery,
          metadata: { opencode_board: { kind: "dm", id: entry.id, from, from_root: callerRoot } },
        });
        return { peer: toRoot, entry, delivered: true, error: null };
      } catch (err) {
        return { peer: toRoot, entry, delivered: false, error: err?.message || String(err) };
      }
    };

    const callerRootFrom = async (input = {}) =>
      input?.session_id ? await resolveRootSession(input.session_id) : "";

    rpcReg = await plugin.rpc.register(BoardRpc, {
      board_read: async (input = {}) => {
        const callerRoot = await callerRootFrom(input);
        if (!callerRoot) return { root_session_id: "", entries: [], total: 0, last_id: 0 };
        return readBoard(callerRoot, { since_id: input.since_id, limit: input.limit ?? 200 });
      },
      board_post: async (input = {}) => {
        const callerRoot = await callerRootFrom(input);
        if (!callerRoot) throw new Error("No active session");
        const entry = await appendBoard(callerRoot, { from: "human", label: input.label || "you", text: input.text });
        await emitEvent("board_posted", { root_session_id: callerRoot, entry });
        return { root_session_id: callerRoot, entry };
      },
      board_clear: async (input = {}) => {
        const callerRoot = await callerRootFrom(input);
        if (!callerRoot) throw new Error("No active session");
        const res = await clearBoard(callerRoot);
        resetCursors(callerRoot);
        await emitEvent("board_cleared", res);
        return res;
      },
      dm_list: async (input = {}) => listDmThreads(await callerRootFrom(input)),
      dm_read: async (input = {}) => {
        const callerRoot = await callerRootFrom(input);
        const peerRoot = await resolveRootSession(input.peer);
        if (!callerRoot) throw new Error("No active session");
        if (!peerRoot) throw new Error("Target session ID is required");
        return readDm(callerRoot, peerRoot, { since_id: input.since_id, limit: input.limit ?? 200 });
      },
      dm_send: async (input = {}) =>
        sendDm({
          from: "human", callerRoot: await callerRootFrom(input), to: input.to,
          label: input.label || "you", text: input.text, delivery: "steer",
        }),
      dm_clear: async (input = {}) => {
        const callerRoot = await callerRootFrom(input);
        const peerRoot = await resolveRootSession(input.peer);
        const res = await clearDm(callerRoot, peerRoot);
        await emitEvent("dm_cleared", { peer_a: callerRoot, peer_b: peerRoot, archived_to: res.archived_to });
        return res;
      },
    });

    toolReg = await plugin.tool.transform((editor) => {
      editor.add({
        name: "board_post",
        description:
          "Post a concise coordination update to this session tree's private swarm board. Quiet by default; set wake: true only for blockers or design decisions that need the main coordinator to step in now.",
        input: schema(
          {
            text: { type: "string", description: "Message text." },
            label: { type: "string", description: "Optional short sender label (e.g. backend, qa)." },
            wake: { type: "boolean", default: false, description: "Silently wake the main coordinator session (queued). Use only for blockers or decisions that cannot wait." },
          },
          ["text"],
        ),
        execute: async (input = {}, toolContext = {}) => {
          const callerRoot = await resolveRootSession(toolContext.sessionID);
          if (!callerRoot) throw new Error("No active session");
          const entry = await appendBoard(callerRoot, {
            from: toolContext.sessionID, label: input.label, text: input.text,
          });
          await emitEvent("board_posted", { root_session_id: callerRoot, entry });
          const wake =
            input.wake === true &&
            Boolean(toolContext.sessionID) &&
            toolContext.sessionID !== callerRoot;
          if (!wake) return { content: `Posted #${entry.id}` };
          const sender = entry.label || shortSession(toolContext.sessionID);
          const text = `[board escalation #${entry.id} from ${sender} (@session:${toolContext.sessionID})]: ${entry.text}`;
          try {
            await deliverSynthetic(callerRoot, {
              text,
              delivery: "queue",
              metadata: { opencode_board: { kind: "board_wake", id: entry.id, from: toolContext.sessionID, root_session_id: callerRoot } },
            });
            lastNotifiedId.set(callerRoot, Math.max(lastNotifiedId.get(callerRoot) ?? 0, entry.id));
            return { content: `Posted #${entry.id}, woke coordinator` };
          } catch (err) {
            return { content: `Posted #${entry.id}, wake failed: ${err?.message || String(err)}` };
          }
        },
      });

      editor.add({
        name: "board_read",
        description: "Read recent messages from this session tree's private swarm board.",
        input: schema({
          since_id: { type: "number", description: "Only entries with a higher id." },
          limit: { type: "number", default: 30, description: "Maximum entries to return." },
        }),
        execute: async (input = {}, toolContext = {}) => {
          const callerRoot = await resolveRootSession(toolContext.sessionID);
          if (!callerRoot) throw new Error("No active session");
          const res = readBoard(callerRoot, { since_id: input.since_id, limit: input.limit ?? 30 });
          markRead(toolContext.sessionID, res.last_id, callerRoot);
          return {
            content: `[board last_id=${res.last_id} showing=${res.entries.length}/${res.total}]\n${formatBoardEntries(res.entries)}`,
          };
        },
      });

      editor.add({
        name: "session_send",
        description:
          "Send a direct message to another session (e.g. from @session:ses_...). Queued by default; set steer: true only for urgent interruptions.",
        input: schema(
          {
            to: { type: "string", description: "Target session ID or @session:ses_... reference." },
            text: { type: "string", description: "Concise direct message text." },
            steer: { type: "boolean", default: false, description: "Interrupt target mid-turn instead of queuing." },
          },
          ["to", "text"],
        ),
        execute: async (input = {}, toolContext = {}) => {
          const res = await sendDm({
            from: toolContext.sessionID,
            callerRoot: await resolveRootSession(toolContext.sessionID),
            to: input.to,
            text: input.text,
            delivery: input.steer === true ? "steer" : "queue",
          });
          const content = res.delivered
            ? `Sent DM #${res.entry.id} to ${res.entry.to}`
            : `Logged DM #${res.entry.id} to ${res.entry.to}, delivery failed: ${res.error}`;
          return { content };
        },
      });
    });

    // Passive activity notice: append a 1-line hint when peers post mid-task.
    toolHookReg =
      typeof plugin.tool?.hook === "function"
        ? await plugin.tool.hook("execute.after", async (event) => {
            if (event.status !== "completed" || event.codemode || !event.sessionID) return;
            if (/^(?:board_|session_send$)/.test(String(event.tool || ""))) return;
            const callerRoot = await resolveRootSession(event.sessionID);
            if (!callerRoot) return;
            const stamp = boardStamp(callerRoot);
            if (!stamp || lastCheckedStamp.get(event.sessionID) === stamp) return;
            lastCheckedStamp.set(event.sessionID, stamp);
            const res = readBoard(callerRoot, { limit: 200 });
            if (!res.entries.length) return;
            const cursor = sessionCursor.get(event.sessionID) ?? seedCursor(event.sessionID, res.entries);
            const unread = res.entries.filter((e) => e.id > cursor && e.from !== event.sessionID);
            if (!unread.length) return;
            const newestId = unread[unread.length - 1].id;
            if (newestId <= (lastNotifiedId.get(event.sessionID) ?? 0)) return;
            lastNotifiedId.set(event.sessionID, newestId);

            const notice = `[board: ${unread.length} new — call board_read(since_id: ${cursor})]`;
            const content = event.result?.content;
            if (typeof content === "string") {
              event.result = { ...event.result, content: content ? `${content}\n\n${notice}` : notice };
            } else if (Array.isArray(content)) {
              event.result = { ...event.result, content: [...content, { type: "text", text: `\n${notice}` }] };
            }
          })
        : null;

    contextReg =
      typeof plugin.session?.hook === "function"
        ? await plugin.session.hook("context", (event) => {
            event.system.push({ type: "text", text: BOARD_INSTRUCTIONS });
          })
        : null;

    skillReg =
      typeof plugin.skill?.transform === "function" && fs.existsSync(SKILL_FILE)
        ? await plugin.skill.transform((editor) => {
            if (editor.get(SKILL_ID)) return;
            const { data, content } = parseFrontMatter(fs.readFileSync(SKILL_FILE, "utf8"));
            editor.add({
              id: SKILL_ID,
              name: data.name || "Swarm",
              ...(data.description ? { description: data.description } : {}),
              path: SKILL_FILE,
              content,
            });
          })
        : null;

    return () => {
      skillReg?.dispose?.();
      toolHookReg?.dispose?.();
      contextReg?.dispose?.();
      toolReg?.dispose?.();
      rpcReg?.dispose?.();
    };
  },
};
