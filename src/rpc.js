// OpenCode v2 RPC contract for the board plugin (JSON Schema, zero dependencies).
const str = { type: "string" };
const num = { type: "number" };
const bool = { type: "boolean" };
const strOrNull = { type: ["string", "null"] };
const objRef = { type: "object" };
const arrObj = { type: "array", items: objRef };

const obj = (properties, required) => ({
  type: "object",
  properties,
  ...(required?.length ? { required } : {}),
  additionalProperties: false,
});

const method = (input, output) => ({ input, output });
const event = (schema) => ({ schema });

export const BoardRpc = {
  id: "board",
  methods: {
    board_read: method(
      obj({ session_id: str, since_id: num, limit: num }),
      obj(
        { root_session_id: str, entries: arrObj, total: num, last_id: num },
        ["root_session_id", "entries", "total", "last_id"],
      ),
    ),
    board_post: method(
      obj({ session_id: str, text: str, label: str }, ["text"]),
      obj({ root_session_id: str, entry: objRef }, ["root_session_id", "entry"]),
    ),
    board_clear: method(
      obj({ session_id: str }),
      obj({ root_session_id: str, archived_to: strOrNull }, ["root_session_id", "archived_to"]),
    ),
    dm_list: method(
      obj({ session_id: str }),
      obj({ root_session_id: str, threads: arrObj }, ["root_session_id", "threads"]),
    ),
    dm_read: method(
      obj({ session_id: str, peer: str, since_id: num, limit: num }, ["peer"]),
      obj(
        { peer: str, thread_id: str, entries: arrObj, total: num, last_id: num },
        ["peer", "thread_id", "entries", "total", "last_id"],
      ),
    ),
    dm_send: method(
      obj({ session_id: str, to: str, text: str, label: str }, ["to", "text"]),
      obj(
        { peer: str, entry: objRef, delivered: bool, error: strOrNull },
        ["peer", "entry", "delivered"],
      ),
    ),
    dm_clear: method(
      obj({ session_id: str, peer: str }, ["peer"]),
      obj({ peer: str, archived_to: strOrNull }, ["peer", "archived_to"]),
    ),
  },
  events: {
    board_posted: event(obj({ root_session_id: str, entry: objRef }, ["root_session_id", "entry"])),
    board_cleared: event(
      obj({ root_session_id: str, archived_to: strOrNull }, ["root_session_id", "archived_to"]),
    ),
    dm_posted: event(
      obj({ from_root: str, to_root: str, entry: objRef }, ["from_root", "to_root", "entry"]),
    ),
    dm_cleared: event(
      obj({ peer_a: str, peer_b: str, archived_to: strOrNull }, ["peer_a", "peer_b", "archived_to"]),
    ),
  },
};

export default BoardRpc;
