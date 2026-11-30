/**
 * The extraction model port, wired to DSH's public LLM service.
 *
 * Extraction is an auxiliary call: it declares its own purpose, carries a hard
 * output cap, and forwards cancellation. It never pretends to be a user turn and
 * never writes back into the conversation that triggered it.
 *
 * @module memory/llm-extractor
 */

import type { ExtractorModel } from './extraction.ts'

/**
 * The model route this adapter calls.
 *
 * Declared locally rather than imported from `@deepseek-ai/dsh-agent`: pulling
 * that package's types into this program also pulls
 * `@deepseek-ai/dsh-session-projection`, whose `declare module` augmentation of
 * Cordis `Context` collides with the ambient declaration the #116 suite makes.
 * Only these three fields are read, so the local shape is the honest one.
 */
export interface ExtractionRoute {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string | undefined
}

/** Purpose stamped on extraction requests so adapters can mark them as auxiliary. */
export const EXTRACTION_PURPOSE = 'dsh-memory-extraction'

/** The slice of the LLM service this adapter uses. */
export interface LlmStreamLike {
  stream(options: {
    provider: string
    model: string
    messages: readonly { role: 'user'; content: readonly { type: 'text'; text: string }[] }[]
    system?: string
    maxTokens?: number
    purpose?: string
    signal?: AbortSignal
  }): AsyncIterable<{ type: string; text?: string }>
}

/** Options for {@link LlmExtractor}. */
export interface LlmExtractorOptions {
  /** The service, read through the Agent's own scoped context. */
  readonly llm: LlmStreamLike
  /**
   * The route to call. A cancelled or unselected session yields `undefined`,
   * and the extractor then declines rather than guessing a provider.
   */
  readonly selection: () => Readonly<ExtractionRoute> | undefined
  /** Hard output cap; a runaway reply must not become a long bill. */
  readonly maxTokens?: number
}

/**
 * An {@link ExtractorModel} backed by the real LLM runtime.
 */
export class LlmExtractor implements ExtractorModel {
  readonly #options: LlmExtractorOptions

  constructor(options: LlmExtractorOptions) {
    this.#options = options
  }

  /**
   * Ask the model, returning only its text.
   * @param input - system prompt, user prompt, and cancellation.
   * @returns concatenated text deltas.
   * @throws when there is no route to call.
   */
  async complete(input: {
    system: string
    user: string
    maxTokens: number
    signal?: AbortSignal
  }): Promise<string> {
    const selection = this.#options.selection()
    if (selection === undefined) throw new Error('no model route available for extraction')
    const parts: string[] = []
    const stream = this.#options.llm.stream({
      provider: selection.provider,
      model: selection.model,
      ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
      system: input.system,
      messages: [{ role: 'user', content: [{ type: 'text', text: input.user }] }],
      maxTokens: Math.min(input.maxTokens, this.#options.maxTokens ?? input.maxTokens),
      purpose: EXTRACTION_PURPOSE,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    })
    for await (const chunk of stream) {
      if (chunk.type === 'error') throw new Error('extraction model request failed')
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') parts.push(chunk.text)
    }
    return parts.join('')
  }
}
