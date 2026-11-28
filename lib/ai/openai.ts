import { isMock, mockStream } from '@/lib/upstream'
import { streamChat } from '@/lib/ai/groq'
import { GROQ_SLOT_2, ANSWER_MAX_TOKENS } from '@/lib/ai/models'

export async function streamOpenAI(
  prompt: string,
  onChunk: (text: string) => void,
  signal?: AbortSignal
): Promise<{ content: string; durationMs: number }> {
  if (isMock()) return mockStream('qwen', prompt, onChunk, signal)
  const start = Date.now()
  let content = ''
  let inThinkBlock = false
  let buffer = ''

  await streamChat({
    model: GROQ_SLOT_2,
    prompt,
    maxTokens: ANSWER_MAX_TOKENS,
    signal,
    onAttempt: () => { content = ''; inThinkBlock = false; buffer = '' },
    onDelta: (delta) => {
      let forwarded = false
      buffer += delta
      // Strip <think>...</think> blocks. Text inside them is not forwarded to the user.
      while (true) {
        if (inThinkBlock) {
          const end = buffer.indexOf('</think>')
          if (end === -1) { buffer = ''; break }
          buffer = buffer.slice(end + 8)
          inThinkBlock = false
        } else {
          const start2 = buffer.indexOf('<think>')
          if (start2 === -1) {
            if (buffer) { content += buffer; onChunk(buffer); buffer = ''; forwarded = true }
            break
          }
          const before = buffer.slice(0, start2)
          if (before) { content += before; onChunk(before); forwarded = true }
          buffer = buffer.slice(start2 + 7)
          inThinkBlock = true
        }
      }
      return forwarded
    },
  })

  return { content, durationMs: Date.now() - start }
}
