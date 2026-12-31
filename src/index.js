import {
  sanitizeRoom,
  normalizeSessionRef,
  parseMentions,
  shortSession,
  formatEntries,
  getBoardInfo,
  isMember,
  listBoardsForMember,
  readRoom,
  appendEntry,
  clearRoom,
} from "./store.js";
import { BoardRpc } from "./rpc.js";

const RECENT_WINDOW_MS = 5 * 60 * 1000;

const BOARD_INSTRUCTIONS = [
  "## Shared Board (`board_post` / `board_read`)",
  "- Each session tree has its own private board. Solo work: ignore it. Parallel subagents: stay quiet (`notify: false`), post only material coordination updates, and call `board_read` when a `[board...]` notice appears or before shared edits.",
  "- Cross-session: pass `mentions` (e.g. from `@session:ses_...`) + `notify: true` to invite another session into this board and wake it with a 1-line nudge. Never reply to pure acknowledgments.",
].join("\n");

export default {
  id: "opencode-board",

  async setup(plugin) {
    const rootCache = new Map();
    const sessionCursor = new Map();
    const lastNotifiedId = new Map();
    let rpcReg;

    const norm = (value) => (value == null ? "" : normalizeSessionRef(value));
    const cursorKey = (sessionID, room) => `${sessionID}:${room}`;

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

    const normalizeMentions = (mentions, text, autoParseFromText = false) => {
      const out = [];
      const seen = new Set();
      const add = (raw) => {
        if (typeof raw !== "string") return;
        const id = norm(raw);
        if (id && !seen.has(id)) {
          seen.add(id);
          out.push(id);
        }
      };
      if (Array.isArray(mentions)) for (const mention of mentions) add(mention);
      if (autoParseFromText) for (const mention of parseMentions(text || "")) add(mention);
      return out;
    };

    const resolveAccessibleRoom = (requestedRoom, callerRoot, { allowCreateCustom = false } = {}) => {
      if (!requestedRoom) {
        if (!callerRoot) throw new Error("No active session");
        return sanitizeRoom(callerRoot);
      }
      const room = sanitizeRoom(requestedRoom);
      const info = getBoardInfo(room);
      if (isMember(info, callerRoot)) return room;
      if (allowCreateCustom && !room.startsWith("ses_") && !info.exists) return room;
      throw new Error("Board not found");
    };

    const seedCursor = (sessionID, room, entries) => {
      const cutoff = Date.now() - RECENT_WINDOW_MS;
      let cursor = 0;
      for (const entry of entries) {
        const ts = Date.parse(entry.ts);
        if (!Number.isNaN(ts) && ts < cutoff && entry.id > cursor) cursor = entry.id;
      }
      sessionCursor.set(cursorKey(sessionID, room), cursor);
      return cursor;
    };

    const markRead = (sessionID, room, lastId) => {
      if (!sessionID) return;
      const key = cursorKey(sessionID, room);
      sessionCursor.set(key, lastId);
      lastNotifiedId.set(key, lastId);
    };

    const resetCursors = (room) => {
      const suffix = `:${room}`;
      for (const map of [sessionCursor, lastNotifiedId]) {
        for (const key of map.keys()) {
          if (key.endsWith(suffix)) map.delete(key);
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

    const dispatchWakeups = async (room, entry, notify) => {
      const result = { notified: [], notify_errors: [] };
      if (!notify || !entry.mentions?.length) return result;

      const sender = entry.label || shortSession(entry.from);
      const nudge = `[board #${entry.id}] from ${sender} — call board_read(since_id: ${entry.id - 1}, room: "${room}")`;
      const delivery = entry.from === "human" ? "steer" : "queue";

      for (const target of entry.mentions) {
        if (target === entry.from) continue;
        try {
          await plugin.session.prompt({ sessionID: target, text: nudge, delivery });
          result.notified.push(target);
        } catch (err) {
          result.notify_errors.push(`${target}: ${err?.message || String(err)}`);
        }
      }
      return result;
    };

    const postAndBroadcast = async (room, { from, callerRoot, label, text, mentions, notify }) => {
      const addMembers = callerRoot ? [callerRoot] : [];
      for (const mention of mentions) {
        const root = await resolveRootSession(mention);
        if (root) addMembers.push(root);
      }

      const { entry, members, invited } = await appendEntry(room, {
        from,
        label,
        text,
        mentions,
        addMembers,
      });
      await emitEvent("posted", { room, entry, members });
      const { notified, notify_errors } = await dispatchWakeups(room, entry, notify);
      return { room, entry, members, invited, notified, notify_errors };
    };

    const callerRootFrom = async (input) =>
      input?.session_id ? await resolveRootSession(input.session_id) : "";

    rpcReg = await plugin.rpc.register(BoardRpc, {
      list_rooms: async (input = {}) => {
        const callerRoot = await callerRootFrom(input);
        return listBoardsForMember(callerRoot);
      },

      read: async (input = {}) => {
        const callerRoot = await callerRootFrom(input);
        const room = resolveAccessibleRoom(input.room, callerRoot);
        const res = readRoom(room, {
          since_id: input.since_id,
          limit: input.limit ?? 100,
        });
        return {
          room: res.room,
          entries: res.entries,
          total: res.total,
          last_id: res.last_id,
          members: res.members,
        };
      },

      post: async (input = {}) => {
        const callerRoot = await callerRootFrom(input);
        const room = resolveAccessibleRoom(input.room, callerRoot, { allowCreateCustom: true });
        const text = input.text ?? "";
        const mentions = normalizeMentions(input.mentions, text, true);
        const notify = input.notify ?? mentions.length > 0;
        return postAndBroadcast(room, {
          from: "human",
          callerRoot,
          label: input.label || "you",
          text,
          mentions,
          notify,
        });
      },

      clear: async (input = {}) => {
        const callerRoot = await callerRootFrom(input);
        const room = resolveAccessibleRoom(input.room, callerRoot);
        const res = await clearRoom(room);
        resetCursors(res.room);
        await emitEvent("cleared", res);
        return res;
      },
    });

    const toolReg = await plugin.tool.transform((editor) => {
      editor.add({
        name: "board_post",
        description:
          "Post a concise coordination message to your session tree's private board or a shared board. Quiet by default (notify: false); pass mentions (e.g. @session:ses_...) with notify: true only when another session must wake up and act.",
        input: {
          type: "object",
          properties: {
            text: { type: "string", description: "Message text." },
            label: { type: "string", description: "Optional short sender label." },
            mentions: {
              type: "array",
              items: { type: "string" },
              description: "Session IDs or @session:ses_... mentions.",
            },
            notify: { type: "boolean", default: false, description: "Wake mentioned sessions." },
            room: {
              type: "string",
              description: "Optional room name; defaults to your session tree's board.",
            },
          },
          required: ["text"],
          additionalProperties: false,
        },
        execute: async (input = {}, toolContext = {}) => {
          const callerRoot = await resolveRootSession(toolContext.sessionID);
          const room = resolveAccessibleRoom(input.room, callerRoot, { allowCreateCustom: true });
          const mentions = normalizeMentions(input.mentions, input.text, true);
          const notify = input.notify === true;
          const { entry, invited, notified, notify_errors } = await postAndBroadcast(room, {
            from: toolContext.sessionID,
            callerRoot,
            label: input.label,
            text: input.text,
            mentions,
            notify,
          });
          let content = `Posted #${entry.id} to ${room}`;
          const newlyInvited = (invited || []).filter((id) => id !== callerRoot);
          if (newlyInvited.length) content += `, invited: ${newlyInvited.join(", ")}`;
          if (notified.length) content += `, nudged: ${notified.join(", ")}`;
          if (notify_errors.length) content += `, notify_errors: ${notify_errors.join("; ")}`;
          return { content };
        },
      });

      editor.add({
        name: "board_read",
        description: "Read recent messages from your private board or a shared board you belong to.",
        input: {
          type: "object",
          properties: {
            since_id: { type: "number", description: "Only entries with a higher id." },
            limit: { type: "number", default: 30, description: "Maximum entries to return." },
            room: { type: "string", description: "Optional room name; defaults to your board." },
          },
          additionalProperties: false,
        },
        execute: async (input = {}, toolContext = {}) => {
          const callerRoot = await resolveRootSession(toolContext.sessionID);
          const room = resolveAccessibleRoom(input.room, callerRoot);
          const res = readRoom(room, {
            since_id: input.since_id,
            limit: input.limit ?? 30,
          });
          markRead(toolContext.sessionID, res.room, res.last_id);
          return {
            content: `[board:${res.room} last_id=${res.last_id} showing=${res.entries.length}/${res.total}]\n${formatEntries(res.entries)}`,
          };
        },
      });

      editor.add({
        name: "board_clear",
        description: "Archive a board room JSONL file and reset it.",
        input: {
          type: "object",
          properties: {
            room: { type: "string", description: "Optional room name; defaults to your board." },
          },
          additionalProperties: false,
        },
        execute: async (input = {}, toolContext = {}) => {
          const callerRoot = await resolveRootSession(toolContext.sessionID);
          const room = resolveAccessibleRoom(input.room, callerRoot);
          const res = await clearRoom(room);
          resetCursors(res.room);
          await emitEvent("cleared", res);
          return {
            content: res.archived_to
              ? `Cleared ${res.room} (archived to ${res.archived_to})`
              : `Board ${res.room} was already empty`,
          };
        },
      });
    });

    // Passive activity notice: append a 1-line hint when peers post mid-task.
    const toolHookReg =
      typeof plugin.tool?.hook === "function"
        ? await plugin.tool.hook("execute.after", async (event) => {
            if (
              event.status !== "completed" ||
              event.codemode ||
              !event.sessionID ||
              String(event.tool || "").startsWith("board_")
            ) {
              return;
            }
            const callerRoot = await resolveRootSession(event.sessionID);
            if (!callerRoot) return;
            const { rooms } = listBoardsForMember(callerRoot);
            const notices = [];

            for (const board of rooms || []) {
              if (!board?.id || !(board.last_id > 0)) continue;
              const res = readRoom(board.id, { limit: 200 });
              if (!res.entries.length) continue;
              const key = cursorKey(event.sessionID, board.id);
              const cursor = sessionCursor.has(key)
                ? sessionCursor.get(key)
                : seedCursor(event.sessionID, board.id, res.entries);
              const unread = res.entries.filter((e) => e.id > cursor && e.from !== event.sessionID);
              if (!unread.length) continue;
              const newestId = unread[unread.length - 1].id;
              if (newestId <= (lastNotifiedId.get(key) ?? 0)) continue;
              lastNotifiedId.set(key, newestId);

              notices.push(
                board.own
                  ? `[board: ${unread.length} new — call board_read(since_id: ${cursor})]`
                  : `[board:${board.id}: ${unread.length} new — call board_read(since_id: ${cursor}, room: "${board.id}")]`,
              );
            }

            if (!notices.length) return;
            const notice = notices.join("\n");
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

    const contextReg =
      typeof plugin.session?.hook === "function"
        ? await plugin.session.hook("context", (event) => {
            event.system.push({ type: "text", text: BOARD_INSTRUCTIONS });
          })
        : null;

    return () => {
      toolHookReg?.dispose?.();
      contextReg?.dispose?.();
      toolReg?.dispose?.();
      rpcReg?.dispose?.();
    };
  },
};
