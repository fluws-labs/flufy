import type { ChatMessage } from "../state/agent"
import type { ModelRef } from "./opencode"

export function completedSummary(message: ChatMessage): boolean {
  const info = message.info
  return info.role === "assistant" && info.summary === true && !info.error
    && !!info.time.completed && info.finish === "stop"
}

export function adaptiveContextAnchor(messages: ChatMessage[], model: ModelRef, limit: number): string | null {
  if (!Number.isFinite(limit) || limit <= 0) return null
  const last = messages.at(-1)?.info
  if (!last || last.role !== "assistant" || last.summary || last.error || !last.time.completed || last.finish !== "stop"
    || last.providerID !== model.providerID || last.modelID !== model.modelID) return null

  const tail = messages.slice(messages.findLastIndex(completedSummary) + 1)
  const closed = new Set(tail.flatMap(({ info }) => info.role === "assistant" && !info.summary
    && !info.error && info.time.completed && info.finish === "stop" ? [info.parentID] : []))
  if (closed.size < 6 || tail.some(({ parts }) => parts.some(part => part.type === "tool"
    && (part.state.status === "pending" || part.state.status === "running")))) return null

  const tokens = last.tokens
  const input = tokens.input + (tokens.cache?.read ?? 0) + (tokens.cache?.write ?? 0)
  return input >= Math.min(24_000, Math.ceil(limit * 0.25)) ? last.id : null
}
