import fs from "node:fs";
import { fileURLToPath } from "node:url";
import {
  normalizeSessionRef,
  shortSession,
  formatBoardEntries,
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
    if (!hit) continue;
    let value = hit[2].trim();
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
      value = value.slice(1, -1);
    }
    data[hit[1]] = value;
  }
  return { data, content: raw.slice(match[0].length) };
}

const BOARD_INSTRUCTIONS = [
  "## Swarm Board (`board_post` / `board_read`) & Cross-Session DMs (`session_send`)",
  "- Swarm board is private to this session and its subagents. Solo work: ignore it. Parallel subagents: post concise mid-task findings, decisions, or blockers with `board_post` (set `wake: true` only for blockers or design decisions that need the main coordinator to step in now), and call `board_read` when a `[board: ...]` notice appears or before shared edits.",
  "- Cross-session: use `session_send({ to, text })` to message another session directly (e.g. from `@session:ses_...`). Never reply to pure acknowledgments.",
  "- Orchestrating parallel subagents: load the `swarm` skill (bundled with this plugin when you have no own copy) for parallelization, exclusive write ownership, and wave planning.",
].join("\n");

export default {
  id: "opencode-board",

  async setup(plugin) {
    const rootCache = new Map();
    const sessionCursor = new Map();
    const lastNotifiedId = new Map();
    let rpcReg;
    let toolReg;
    let toolHookReg;
    let contextReg;
    let skillReg;

    const norm = (value) => (value == null ? "" : normalizeSessionRef(value));

    const resolveRootSession = async (sessionID) => {
      const id = norm(sessionID);
      if (!id || id === "human") return id;
      if (rootCache.has(id)) return rootCache.get(id);

      const chain = [];
      const visited = new Set();
      let cur = id;
      let fullyResolved = true;

      for (let hop = 0; hop < 16; hop += 1) {
        if (!cur || visited.has(cur)) break;
        visited.add(cur);
        chain.push(cur);

        if (typeof plugin.session?.get !== "function") {
          fullyResolved = false;
          break;
        }
        let info;
        try {
          info = await plugin.session.get({ sessionID: cur });
        } catch {
          fullyResolved = false;
          break;
        }
        const parent = norm(info?.parentID ?? info?.data?.parentID);
        if (!parent || visited.has(parent)) break;
        cur = parent;
      }

      if (fullyResolved) {
        for (const visitedID of chain) rootCache.set(visitedID, cur);
      }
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
      for (const entry of entries) {
        const ts = Date.parse(entry.ts);
        if (!Number.isNaN(ts) && ts < cutoff && entry.id > cursor) cursor = entry.id;
      }
      sessionCursor.set(sessionID, cursor);
      return cursor;
    };

    const markRead = (sessionID, lastId) => {
      if (!sessionID) return;
      sessionCursor.set(sessionID, lastId);
      lastNotifiedId.set(sessionID, lastId);
    };

    const resetCursors = (root) => {
      if (!root) return;
      const inTree = (sessionID) => sessionID === root || rootCache.get(sessionID) === root;
      for (const map of [sessionCursor, lastNotifiedId]) {
        for (const key of [...map.keys()]) {
          if (inTree(key)) map.delete(key);
        }
      }
    };

    const emitEvent = async (name, data) => {
      try {
        await rpcReg?.events?.emit?.(name, data);
      } catch {
        // Event listeners must never fail a board mutation.
      }
    };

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
        from,
        from_root: callerRoot,
        to: target,
        to_root: toRoot,
        label,
        text,
      });
      await emitEvent("dm_posted", { from_root: callerRoot, to_root: toRoot, entry });

      let promptText;
      if (from === "human") {
        const sender = label || "you";
        promptText = `[DM from ${sender} (via @session:${callerRoot})]: ${entry.text}`;
      } else {
        const title = await sessionTitle(callerRoot);
        const sender = title || label || shortSession(from);
        promptText = `[DM from ${sender} (@session:${from})]: ${entry.text}`;
      }

      let delivered = false;
      let error = null;
      try {
        if (typeof plugin.session?.synthetic === "function") {
          await plugin.session.synthetic({
            sessionID: target,
            text: promptText,
            delivery,
            metadata: {
              opencode_board: {
                kind: "dm",
                id: entry.id,
                from,
                from_root: callerRoot,
              },
            },
          });
        } else {
          await plugin.session.prompt({ sessionID: target, text: promptText, delivery });
        }
        delivered = true;
      } catch (err) {
        error = err?.message || String(err);
      }
      return { peer: toRoot, entry, delivered, error };
    };

    const callerRootFrom = async (input = {}) =>
      input?.session_id ? await resolveRootSession(input.session_id) : "";

    rpcReg = await plugin.rpc.register(BoardRpc, {
      board_read: async (input = {}) => {
        const callerRoot = await callerRootFrom(input);
        if (!callerRoot) return { root_session_id: "", entries: [], total: 0, last_id: 0 };
        return readBoard(callerRoot, {
          since_id: input.since_id,
          limit: input.limit ?? 200,
        });
      },

      board_post: async (input = {}) => {
        const callerRoot = await callerRootFrom(input);
        if (!callerRoot) throw new Error("No active session");
        const entry = await appendBoard(callerRoot, {
          from: "human",
          label: input.label || "you",
          text: input.text,
        });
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

      dm_list: async (input = {}) => {
        const callerRoot = await callerRootFrom(input);
        return listDmThreads(callerRoot);
      },

      dm_read: async (input = {}) => {
        const callerRoot = await callerRootFrom(input);
        const peerRoot = await resolveRootSession(input.peer);
        if (!callerRoot) throw new Error("No active session");
        if (!peerRoot) throw new Error("Target session ID is required");
        return readDm(callerRoot, peerRoot, {
          since_id: input.since_id,
          limit: input.limit ?? 200,
        });
      },

      dm_send: async (input = {}) => {
        const callerRoot = await callerRootFrom(input);
        return sendDm({
          from: "human",
          callerRoot,
          to: input.to,
          label: input.label || "you",
          text: input.text,
          delivery: "steer",
        });
      },

      dm_clear: async (input = {}) => {
        const callerRoot = await callerRootFrom(input);
        const peerRoot = await resolveRootSession(input.peer);
        const res = await clearDm(callerRoot, peerRoot);
        await emitEvent("dm_cleared", {
          peer_a: callerRoot,
          peer_b: peerRoot,
          archived_to: res.archived_to,
        });
        return res;
      },
    });

    toolReg = await plugin.tool.transform((editor) => {
      editor.add({
        name: "board_post",
        description:
          "Post a concise coordination update to this session tree's private swarm board. Quiet by default; set wake: true only for blockers or design decisions that need the main coordinator to step in now.",
        input: {
          type: "object",
          properties: {
            text: { type: "string", description: "Message text." },
            label: {
              type: "string",
              description: "Optional short sender label (e.g. backend, qa).",
            },
            wake: {
              type: "boolean",
              default: false,
              description:
                "Silently wake the main coordinator session (queued). Use only for blockers or decisions that cannot wait.",
            },
          },
          required: ["text"],
          additionalProperties: false,
        },
        execute: async (input = {}, toolContext = {}) => {
          const callerRoot = await resolveRootSession(toolContext.sessionID);
          if (!callerRoot) throw new Error("No active session");
          const entry = await appendBoard(callerRoot, {
            from: toolContext.sessionID,
            label: input.label,
            text: input.text,
          });
          await emitEvent("board_posted", { root_session_id: callerRoot, entry });

          if (input.wake === true && toolContext.sessionID && toolContext.sessionID !== callerRoot) {
            const sender = entry.label || shortSession(toolContext.sessionID);
            const wakeText = `[board escalation #${entry.id} from ${sender} (@session:${toolContext.sessionID})]: ${entry.text}`;
            try {
              if (typeof plugin.session?.synthetic === "function") {
                await plugin.session.synthetic({
                  sessionID: callerRoot,
                  text: wakeText,
                  delivery: "queue",
                  metadata: {
                    opencode_board: {
                      kind: "board_wake",
                      id: entry.id,
                      from: toolContext.sessionID,
                      root_session_id: callerRoot,
                    },
                  },
                });
              } else {
                await plugin.session.prompt({
                  sessionID: callerRoot,
                  text: wakeText,
                  delivery: "queue",
                });
              }
              lastNotifiedId.set(
                callerRoot,
                Math.max(lastNotifiedId.get(callerRoot) ?? 0, entry.id),
              );
              return { content: `Posted #${entry.id}, woke coordinator` };
            } catch (err) {
              return {
                content: `Posted #${entry.id}, wake failed: ${err?.message || String(err)}`,
              };
            }
          }

          return { content: `Posted #${entry.id}` };
        },
      });

      editor.add({
        name: "board_read",
        description: "Read recent messages from this session tree's private swarm board.",
        input: {
          type: "object",
          properties: {
            since_id: { type: "number", description: "Only entries with a higher id." },
            limit: { type: "number", default: 30, description: "Maximum entries to return." },
          },
          additionalProperties: false,
        },
        execute: async (input = {}, toolContext = {}) => {
          const callerRoot = await resolveRootSession(toolContext.sessionID);
          if (!callerRoot) throw new Error("No active session");
          const res = readBoard(callerRoot, {
            since_id: input.since_id,
            limit: input.limit ?? 30,
          });
          markRead(toolContext.sessionID, res.last_id);
          return {
            content: `[board last_id=${res.last_id} showing=${res.entries.length}/${res.total}]\n${formatBoardEntries(res.entries)}`,
          };
        },
      });

      editor.add({
        name: "board_clear",
        description: "Archive and reset this session tree's private swarm board.",
        input: { type: "object", properties: {}, additionalProperties: false },
        execute: async (input = {}, toolContext = {}) => {
          const callerRoot = await resolveRootSession(toolContext.sessionID);
          if (!callerRoot) throw new Error("No active session");
          const res = await clearBoard(callerRoot);
          resetCursors(callerRoot);
          await emitEvent("board_cleared", res);
          return {
            content: res.archived_to
              ? `Cleared board (archived to ${res.archived_to})`
              : "Board was already empty",
          };
        },
      });

      editor.add({
        name: "session_send",
        description:
          "Send a direct message to another session (e.g. from @session:ses_...). Queued by default; set steer: true only for urgent interruptions.",
        input: {
          type: "object",
          properties: {
            to: {
              type: "string",
              description: "Target session ID or @session:ses_... reference.",
            },
            text: { type: "string", description: "Concise direct message text." },
            steer: {
              type: "boolean",
              default: false,
              description: "Interrupt target mid-turn instead of queuing.",
            },
          },
          required: ["to", "text"],
          additionalProperties: false,
        },
        execute: async (input = {}, toolContext = {}) => {
          const callerRoot = await resolveRootSession(toolContext.sessionID);
          const res = await sendDm({
            from: toolContext.sessionID,
            callerRoot,
            to: input.to,
            text: input.text,
            delivery: input.steer === true ? "steer" : "queue",
          });
          return {
            content: res.delivered
              ? `Sent DM #${res.entry.id} to ${res.entry.to}`
              : `Logged DM #${res.entry.id} to ${res.entry.to}, delivery failed: ${res.error}`,
          };
        },
      });
    });

    // Passive activity notice: append a 1-line hint when peers post mid-task.
    toolHookReg =
      typeof plugin.tool?.hook === "function"
        ? await plugin.tool.hook("execute.after", async (event) => {
            if (
              event.status !== "completed" ||
              event.codemode ||
              !event.sessionID ||
              /^(?:board_|session_send$)/.test(String(event.tool || ""))
            ) {
              return;
            }
            const callerRoot = await resolveRootSession(event.sessionID);
            if (!callerRoot) return;
            const res = readBoard(callerRoot, { limit: 200 });
            if (!res.entries.length) return;
            const cursor = sessionCursor.has(event.sessionID)
              ? sessionCursor.get(event.sessionID)
              : seedCursor(event.sessionID, res.entries);
            const unread = res.entries.filter(
              (e) => e.id > cursor && e.from !== event.sessionID,
            );
            if (!unread.length) return;
            const newestId = unread[unread.length - 1].id;
            if (newestId <= (lastNotifiedId.get(event.sessionID) ?? 0)) return;
            lastNotifiedId.set(event.sessionID, newestId);

            const notice = `[board: ${unread.length} new — call board_read(since_id: ${cursor})]`;
            if (typeof event.result?.content === "string") {
              event.result = {
                ...event.result,
                content: event.result.content ? `${event.result.content}\n\n${notice}` : notice,
              };
            } else if (Array.isArray(event.result?.content)) {
              event.result = {
                ...event.result,
                content: [...event.result.content, { type: "text", text: `\n${notice}` }],
              };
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
