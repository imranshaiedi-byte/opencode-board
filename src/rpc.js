// OpenCode v2 RPC contract for the board plugin (JSON Schema, zero dependencies).
export const BoardRpc = {
  id: "board",
  methods: {
    board_read: {
      input: {
        type: "object",
        properties: {
          session_id: { type: "string" },
          since_id: { type: "number" },
          limit: { type: "number" },
        },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          root_session_id: { type: "string" },
          entries: { type: "array", items: { type: "object" } },
          total: { type: "number" },
          last_id: { type: "number" },
        },
        required: ["root_session_id", "entries", "total", "last_id"],
        additionalProperties: false,
      },
    },
    board_post: {
      input: {
        type: "object",
        properties: {
          session_id: { type: "string" },
          text: { type: "string" },
          label: { type: "string" },
        },
        required: ["text"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          root_session_id: { type: "string" },
          entry: { type: "object" },
        },
        required: ["root_session_id", "entry"],
        additionalProperties: false,
      },
    },
    board_clear: {
      input: {
        type: "object",
        properties: {
          session_id: { type: "string" },
        },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          root_session_id: { type: "string" },
          archived_to: { type: ["string", "null"] },
        },
        required: ["root_session_id", "archived_to"],
        additionalProperties: false,
      },
    },
    dm_list: {
      input: {
        type: "object",
        properties: {
          session_id: { type: "string" },
        },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          root_session_id: { type: "string" },
          threads: { type: "array", items: { type: "object" } },
        },
        required: ["root_session_id", "threads"],
        additionalProperties: false,
      },
    },
    dm_read: {
      input: {
        type: "object",
        properties: {
          session_id: { type: "string" },
          peer: { type: "string" },
          since_id: { type: "number" },
          limit: { type: "number" },
        },
        required: ["peer"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          peer: { type: "string" },
          thread_id: { type: "string" },
          entries: { type: "array", items: { type: "object" } },
          total: { type: "number" },
          last_id: { type: "number" },
        },
        required: ["peer", "thread_id", "entries", "total", "last_id"],
        additionalProperties: false,
      },
    },
    dm_send: {
      input: {
        type: "object",
        properties: {
          session_id: { type: "string" },
          to: { type: "string" },
          text: { type: "string" },
          label: { type: "string" },
        },
        required: ["to", "text"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          peer: { type: "string" },
          entry: { type: "object" },
          delivered: { type: "boolean" },
          error: { type: ["string", "null"] },
        },
        required: ["peer", "entry", "delivered"],
        additionalProperties: false,
      },
    },
    dm_clear: {
      input: {
        type: "object",
        properties: {
          session_id: { type: "string" },
          peer: { type: "string" },
        },
        required: ["peer"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          peer: { type: "string" },
          archived_to: { type: ["string", "null"] },
        },
        required: ["peer", "archived_to"],
        additionalProperties: false,
      },
    },
  },
  events: {
    board_posted: {
      schema: {
        type: "object",
        properties: {
          root_session_id: { type: "string" },
          entry: { type: "object" },
        },
        required: ["root_session_id", "entry"],
        additionalProperties: false,
      },
    },
    board_cleared: {
      schema: {
        type: "object",
        properties: {
          root_session_id: { type: "string" },
          archived_to: { type: ["string", "null"] },
        },
        required: ["root_session_id", "archived_to"],
        additionalProperties: false,
      },
    },
    dm_posted: {
      schema: {
        type: "object",
        properties: {
          from_root: { type: "string" },
          to_root: { type: "string" },
          entry: { type: "object" },
        },
        required: ["from_root", "to_root", "entry"],
        additionalProperties: false,
      },
    },
    dm_cleared: {
      schema: {
        type: "object",
        properties: {
          peer_a: { type: "string" },
          peer_b: { type: "string" },
          archived_to: { type: ["string", "null"] },
        },
        required: ["peer_a", "peer_b", "archived_to"],
        additionalProperties: false,
      },
    },
  },
};

export default BoardRpc;
