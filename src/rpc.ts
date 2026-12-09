import { Rpc } from "@opencode/plugin/rpc"

export const RouterRPC = Rpc.define({
  id: "model-router",
  methods: {
    reroute: {
      input: { type: "object", properties: { sessionID: { type: "string" } }, required: ["sessionID"], additionalProperties: false },
      output: { type: "object", properties: { enabled: { type: "boolean" } }, required: ["enabled"], additionalProperties: false },
    },
    snapshot: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" }, compact: { type: "boolean" } },
        additionalProperties: false,
      },
      output: { type: "object", additionalProperties: true },
    },
  },
  events: {
    changed: {
      schema: { type: "object", properties: { sessionID: { type: "string" } }, required: ["sessionID"], additionalProperties: false },
    },
  },
})
