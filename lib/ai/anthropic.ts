import { isMock, mockStream, mockJudge, mockVerdict } from '@/lib/upstream'
import { streamChat } from '@/lib/ai/groq'
import { completeGemini } from '@/lib/ai/gemini'
import { GROQ_SLOT_1, ANSWER_MAX_TOKENS, SYNTHESIS_MAX_TOKENS, VERDICT_MAX_TOKENS } from '@/lib/ai/models'

// Returned when the verdict JSON could not be parsed. The route compares against this so
// a degraded verdict is never written to the cache.
export const VERDICT_FALLBACK_REASON = 'Could not determine verdict.'

export async function streamClaude(
  prompt: string,
  onChunk: (text: string) => void,
  signal?: AbortSignal
): Promise<{ content: string; durationMs: number }> {
  if (isMock()) return mockStream('gpt-oss', prompt, onChunk, signal)
  const start = Date.now()
  let content = ''
  await streamChat({
    model: GROQ_SLOT_1,
    prompt,
    maxTokens: ANSWER_MAX_TOKENS,
    signal,
    onAttempt: () => { content = '' },
    onDelta: (delta) => { content += delta; onChunk(delta) },
  })
  return { content, durationMs: Date.now() - start }
}

export async function judgeWithClaude(
  query: string,
  responses: { modelId: string; modelName?: string; content: string }[],
  signal?: AbortSignal
): Promise<{ synthesis: string; agreementScore: number }> {
  if (isMock()) return mockJudge(query, signal)
  const prompt = `You are an expert AI synthesis engine. Multiple AI models answered the same query. Your job is to synthesize the BEST possible answer.

Query: "${query}"

Model Responses:
${responses.map((r) => `=== ${r.modelName ?? r.modelId} ===\n${r.content}`).join('\n\n')}

Rules:
- Write a synthesis that is BETTER than any individual response
- Use clear markdown formatting: ## headers, bullet points (- item), **bold** for key terms
- Structure it with a brief intro, then organized sections with bullets
- Be direct and concrete, not wishy-washy
- Highlight where models agreed AND where they diverged with different perspectives
- Refer to models only by the exact names in the === headers above, never by any other name

Return ONLY a raw JSON object, no backticks, no markdown wrapper, starting with { and ending with }:
{"synthesis": "## Your Title Here\\n\\nIntro paragraph...\\n\\n## Key Points\\n- Point one\\n- Point two\\n\\n## Conclusion\\nFinal take.", "agreementScore": <0-100>}`

  const text = await completeGemini({ prompt, maxTokens: SYNTHESIS_MAX_TOKENS, signal })

  try {
    const jsonMatch = text.match(/\{[\s\S]*\}/)
    if (!jsonMatch) throw new Error('No JSON')
    const parsed = JSON.parse(jsonMatch[0])
    return {
      synthesis: parsed.synthesis || '',
      agreementScore: Math.min(100, Math.max(0, parsed.agreementScore || 50)),
    }
  } catch {
    return { synthesis: text, agreementScore: 50 }
  }
}

export async function getJudgeVerdict(
  query: string,
  responses: { modelId: string; modelName: string; content: string }[],
  signal?: AbortSignal
): Promise<{
  best: string
  reasoning: string
  scores: { modelId: string; score: number; critique: string }[]
}> {
  if (isMock()) return mockVerdict(responses, signal)
  const validIds = responses.map(r => r.modelId)

  const prompt = `You are a strict but fair AI judge. Three AI models answered the same query. Evaluate each response and pick the best one.

Query: "${query}"

Responses:
${responses.map((r) => `=== ${r.modelName} (modelId: ${r.modelId}) ===\n${r.content}`).join('\n\n')}

Score each model 1-10. Consider: accuracy, depth, clarity, and usefulness.

CRITICAL: You MUST use these exact modelId values in the JSON fields: ${validIds.join(', ')}
In your reasoning and critiques, refer to each model by its display name (the text before "(modelId"), never by its modelId.

Return ONLY a raw JSON object, no backticks, no extra text:
{"best": "<one of the modelIds above>", "reasoning": "<2-3 sentences on why that model won>", "scores": [{"modelId": "<exact modelId>", "score": <1-10>, "critique": "<one punchy sentence>"}, {"modelId": "<exact modelId>", "score": <1-10>, "critique": "<one punchy sentence>"}, {"modelId": "<exact modelId>", "score": <1-10>, "critique": "<one punchy sentence>"}]}`

  const text = await completeGemini({ prompt, maxTokens: VERDICT_MAX_TOKENS, signal })

  try {
    const jsonMatch = text.match(/\{[\s\S]*\}/)
    if (!jsonMatch) throw new Error('No JSON')
    const parsed = JSON.parse(jsonMatch[0])

    // Force valid modelIds in case the judge hallucinated
    parsed.scores = (parsed.scores || []).map((s: any, i: number) => ({
      ...s,
      modelId: validIds.includes(s.modelId) ? s.modelId : validIds[i] || validIds[0],
    }))

    // Ensure all 3 models are scored
    validIds.forEach((id, i) => {
      if (!parsed.scores.find((s: any) => s.modelId === id)) {
        parsed.scores.push({ modelId: id, score: 7, critique: 'No critique available.' })
      }
    })

    if (!validIds.includes(parsed.best)) parsed.best = validIds[0]

    return parsed
  } catch {
    return {
      best: responses[0].modelId,
      reasoning: VERDICT_FALLBACK_REASON,
      scores: responses.map(r => ({ modelId: r.modelId, score: 7, critique: 'No critique available.' }))
    }
  }
}