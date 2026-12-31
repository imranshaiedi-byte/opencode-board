// OpenCode v2 RPC contract for the board plugin (JSON Schema, zero dependencies).
export const BoardRpc = {
  id: "board",
  methods: {
    list_rooms: {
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
          default_room: { type: "string" },
          recommended_room: { type: "string" },
          rooms: { type: "array", items: { type: "object" } },
        },
        required: ["root_session_id", "default_room", "recommended_room", "rooms"],
        additionalProperties: false,
      },
    },
    read: {
      input: {
        type: "object",
        properties: {
          session_id: { type: "string" },
          room: { type: "string" },
          since_id: { type: "number" },
          limit: { type: "number" },
        },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          room: { type: "string" },
          entries: { type: "array", items: { type: "object" } },
          total: { type: "number" },
          last_id: { type: "number" },
          members: { type: "array", items: { type: "string" } },
        },
        required: ["room", "entries", "total", "last_id", "members"],
        additionalProperties: false,
      },
    },
    post: {
      input: {
        type: "object",
        properties: {
          session_id: { type: "string" },
          room: { type: "string" },
          text: { type: "string" },
          label: { type: "string" },
          mentions: { type: "array", items: { type: "string" } },
          notify: { type: "boolean" },
        },
        required: ["text"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          room: { type: "string" },
          entry: { type: "object" },
          members: { type: "array", items: { type: "string" } },
          invited: { type: "array", items: { type: "string" } },
          notified: { type: "array", items: { type: "string" } },
          notify_errors: { type: "array", items: { type: "string" } },
        },
        required: ["room", "entry", "members", "notified"],
        additionalProperties: false,
      },
    },
    clear: {
      input: {
        type: "object",
        properties: {
          session_id: { type: "string" },
          room: { type: "string" },
        },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          room: { type: "string" },
          archived_to: { type: ["string", "null"] },
        },
        required: ["room", "archived_to"],
        additionalProperties: false,
      },
    },
  },
  events: {
    posted: {
      schema: {
        type: "object",
        properties: {
          room: { type: "string" },
          entry: { type: "object" },
          members: { type: "array", items: { type: "string" } },
        },
        required: ["room", "entry", "members"],
        additionalProperties: false,
      },
    },
    cleared: {
      schema: {
        type: "object",
        properties: {
          room: { type: "string" },
          archived_to: { type: ["string", "null"] },
        },
        required: ["room", "archived_to"],
        additionalProperties: false,
      },
    },
  },
};

export default BoardRpc;
