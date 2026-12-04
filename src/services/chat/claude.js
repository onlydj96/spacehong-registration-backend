/**
 * Claude API 호출 (@anthropic-ai/sdk, 스트리밍)
 *
 * - 모델 기본값 claude-opus-5-5 (CHAT_MODEL 로 변경). 이 모델은 thinking 을 끌 수 없고
 *   output_config.effort 로 깊이를 조절한다 — 짧은 안내라 기본 low.
 * - temperature/top_p/top_k 는 보내지 않는다 (API 2026-10-21 부터 400, SDK 1.x 기본 버전).
 * - 거절(stop_reason: refusal) 대비: fallbacks: 'default' + beta 'server-side-fallback-2026-07-01'.
 *   안전 분류기가 요청을 거절하면 서버가 같은 요청을 권장 대체 모델로 다시 실행한다.
 *   CHAT_FALLBACKS=false 로 끌 수 있다.
 */
import Anthropic from '@anthropic-ai/sdk';

export const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

let client = null;
let clientKey = null;

export function getAnthropicClient() {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!client || clientKey !== apiKey) {
    // 일시적 과부하(429/529)는 SDK 가 한 번만 재시도하고, 그 뒤에는 사용자에게 다시 시도 안내를 보낸다
    client = new Anthropic({ apiKey, maxRetries: 1, timeout: 60_000 });
    clientKey = apiKey;
  }
  return client;
}

/**
 * @param {{ system: Array, messages: Array, config: ReturnType<import('./config.js').getChatConfig> }} params
 */
export function buildRequest({ system, messages, config }) {
  const request = {
    model: config.model,
    max_tokens: config.maxTokens,
    system,
    messages,
  };
  if (config.effort) request.output_config = { effort: config.effort };
  if (config.fallbacks) {
    request.betas = [FALLBACK_BETA];
    request.fallbacks = 'default';
  }
  return request;
}

/** 스트림을 연다 — beta 기능(fallbacks)을 쓰면 beta 엔드포인트로 보낸다 */
export function openAnswerStream(request) {
  const anthropic = getAnthropicClient();
  return request.betas ? anthropic.beta.messages.stream(request) : anthropic.messages.stream(request);
}

/** 응답 본문(text 블록)을 이어 붙인다 */
export function collectText(content = []) {
  return content
    .filter((block) => block?.type === 'text')
    .map((block) => block.text)
    .join('')
    .trim();
}

/**
 * 화면에 보여 줄 오류 종류
 *  - busy: 잠시 후 다시 시도하면 될 가능성이 높음 (과부하·요청 한도·네트워크)
 *  - unavailable: 설정·요청 문제 (API 키, 잘못된 요청 등) — 연락처 안내
 */
export function classifyError(err) {
  if (err instanceof Anthropic.RateLimitError) return 'busy';
  if (err instanceof Anthropic.APIConnectionError) return 'busy'; // 시간 초과 포함
  if (err instanceof Anthropic.InternalServerError) return 'busy';
  if (err instanceof Anthropic.APIError && (err.status === 529 || err.status === 503)) return 'busy';
  return 'unavailable';
}

export { Anthropic };
