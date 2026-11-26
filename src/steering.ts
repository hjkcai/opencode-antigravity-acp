import type { LanguageModelV3CallOptions, LanguageModelV3Message } from "@ai-sdk/provider"
import { randomUUID } from "node:crypto"

const USER_ID_TAG_OPTION = "acpUserIdTag"
const STEER_BOUNDARY_OPTION = "acpSteerBoundary"
export const STEER_BOUNDARY_SOURCE = "antigravity-acp.steer-boundary"

export interface AcpUserInput {
  readonly id: string
  readonly message: Extract<LanguageModelV3Message, { role: "user" }>
}

export function createAcpUserIdTag(options: Record<string, unknown>): string {
  const tag = `opencode-acp:${randomUUID()}:`
  options[USER_ID_TAG_OPTION] = tag
  return tag
}

export function markAcpSteerBoundary(options: Record<string, unknown>): void {
  options[STEER_BOUNDARY_OPTION] = true
}

export function readAcpUserInputs(options: LanguageModelV3CallOptions, providerID: string) {
  const providerOptions = options.providerOptions?.[providerID]
  const tag = providerOptions?.[USER_ID_TAG_OPTION]
  const boundary = providerOptions?.[STEER_BOUNDARY_OPTION] === true
  const users: AcpUserInput[] = []
  if (typeof tag !== "string" || !tag) return { prompt: options.prompt, users, boundary }

  const prompt = options.prompt.map((message) => {
    if (message.role !== "user") return message
    const last = message.content.at(-1)
    if (last?.type !== "text" || !last.text.startsWith(tag)) return message
    const clean = { ...message, content: message.content.slice(0, -1) }
    users.push({ id: last.text.slice(tag.length), message: clean })
    return clean
  })
  return { prompt, users, boundary }
}
