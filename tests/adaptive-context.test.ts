import assert from "node:assert/strict"
import { test } from "node:test"
import { adaptiveContextAnchor } from "../src/lib/adaptive-context.ts"
import type { ChatMessage } from "../src/state/agent.ts"

const model = { providerID: "provider", modelID: "model" }
const turn = (i: number, patch: object = {}, parts: object[] = []) => ({
  info: { ...model, role: "assistant", id: `assistant-${i}`, parentID: `user-${i}`, time: { completed: 1 },
    finish: "stop", tokens: { input: 19000, cache: { read: 4000, write: 2000 } }, ...patch },
  parts,
} as ChatMessage)
const long = Array.from({ length: 6 }, (_, i) => turn(i))

test("compacts a long closed history, including cached context in the threshold", () => {
  assert.equal(adaptiveContextAnchor(long, model, 128000), "assistant-5")
  assert.equal(adaptiveContextAnchor(long.slice(1), model, 128000), null)
  assert.equal(adaptiveContextAnchor([...long.slice(0, 5), turn(5, { tokens: { input: 2000 } })], model, 128000), null)
})

test("does not compact an open turn, pending tools, or history just summarized", () => {
  assert.equal(adaptiveContextAnchor([...long, turn(6, { time: {} })], model, 128000), null)
  assert.equal(adaptiveContextAnchor([...long, turn(6, {}, [{ type: "tool", state: { status: "pending" } }])], model, 128000), null)
  assert.equal(adaptiveContextAnchor([...long, turn(6, { summary: true }), turn(7)], model, 128000), null)
  assert.equal(adaptiveContextAnchor(long, { ...model, modelID: "other" }, 128000), null)
})
