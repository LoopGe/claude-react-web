// OpenAI Chat Completions wire helpers shared by the native wire adapter,
// the auxiliary LLM caller and the connection probe. Neutral: imports nothing.

/** Resolve the Chat Completions endpoint from a profile baseUrl. The API root
 *  usually already ends in `/v1` (https://api.openai.com/v1); a bare host
 *  (https://api.openai.com) gets `/v1` appended so both spellings work. */
export function openAIChatEndpoint(baseUrl: string): string {
  const root = baseUrl.replace(/\/+$/, '')
  return root.endsWith('/v1') ? `${root}/chat/completions` : `${root}/v1/chat/completions`
}