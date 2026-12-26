/** AI Studio's OpenAI-compatible prefix may remain after switching to Gemini Native. */
export function geminiApiBase(base: string): string {
  const { origin, pathname } = new URL(base);
  const path = pathname.replace(/\/+$/, '').replace(/\/v1beta\/openai(?:\/v1)?$/, '/v1beta');
  return origin + (/\/v\d+[a-z0-9]*$/i.test(path) ? path : `${path}/v1beta`);
}
