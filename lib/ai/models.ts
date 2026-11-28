// The one place that says which model answers in each slot, and with how many tokens. The cache key
// (lib/upstream.ts) is built from this, so changing a model here can never serve answers cached from
// the old one.
//
// Slots keep their old internal ids ('claude-sonnet-4-20250514', 'gpt-4o', 'gemini-2.0-flash') because
// those ids are stored in saved history and in cache keys. Only the model behind each id and the
// display name (types/index.ts) change.
//
// The judge (synthesis and verdict) runs on Gemini, not Groq: Groq's free tier gives GPT-OSS 120B only
// 8,000 tokens a minute, shared by the answer and both judge calls, and Groq counts the max_tokens you
// ask for. Gemini has its own, separate quota.
//
// Gemini and the Groq models "think" before answering, and that thinking counts against max tokens, so
// a limit that is too small can cut an answer off. Raise these if answers or verdict JSON get truncated.

export const GROQ_SLOT_1 = 'openai/gpt-oss-120b' // id 'claude-sonnet-4-20250514'
export const GROQ_SLOT_2 = 'qwen/qwen3.8-27b' // id 'gpt-4o' (preview model at Groq)

export const geminiModel = (): string => process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite'

export const ANSWER_MAX_TOKENS = 2048
export const SYNTHESIS_MAX_TOKENS = 3072
export const VERDICT_MAX_TOKENS = 1536
