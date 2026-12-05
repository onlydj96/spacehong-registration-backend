/**
 * OpenAI 호출 (공식 SDK `openai`) — 답변은 Chat Completions 스트리밍
 *
 * - 모델 기본값 gpt-5.6-luna (OPENAI_MODEL). 추론 모델이라 temperature 는 보내지 않고,
 *   출력 상한은 max_completion_tokens(추론 토큰 포함), 추론 강도는 reasoning_effort 로 준다.
 * - 프롬프트 캐시: OpenAI 가 앞부분이 같은 요청(1,024 토큰 이상)을 자동으로 캐시한다.
 *   시스템 메시지(규칙 + 핵심 요약)를 항상 맨 앞에 같은 글자로 두고, prompt_cache_key 로 같은 캐시를 쓰게 한다.
 * - 사용자 식별: safety_identifier 에 세션 id 의 해시만 보낸다 (개인정보 아님).
 */
import crypto from 'node:crypto';
import OpenAI from 'openai';

export const PROMPT_CACHE_KEY = 'spacehong-chat-v1';

let client = null;
let clientKey = null;

export function getOpenAIClient() {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!client || clientKey !== apiKey) {
    // 일시적 오류(429·5xx·연결)는 SDK 가 한 번만 재시도하고, 그 뒤에는 사용자에게 다시 시도 안내를 보낸다.
    // timeout 은 스트리밍에서 응답 헤더까지만 적용된다(보통 1~2초). 헤더 뒤 멈춤은 라우트의 CHAT_STREAM_IDLE_MS 가 막는다
    client = new OpenAI({ apiKey, maxRetries: 1, timeout: 30_000 });
    clientKey = apiKey;
  }
  return client;
}

export function hashSessionId(sessionId) {
  return crypto.createHash('sha256').update(String(sessionId)).digest('hex').slice(0, 32);
}

/**
 * @param {{ messages: Array, config: ReturnType<import('./config.js').getChatConfig>, sessionId?: string }} params
 */
export function buildRequest({ messages, config, sessionId }) {
  const request = {
    model: config.model,
    messages,
    max_completion_tokens: config.maxTokens,
    stream: true,
    stream_options: { include_usage: true },
    prompt_cache_key: PROMPT_CACHE_KEY,
  };
  if (config.reasoningEffort) request.reasoning_effort = config.reasoningEffort;
  if (sessionId) request.safety_identifier = hashSessionId(sessionId);
  return request;
}

/**
 * 스트림을 연다 — 반환값은 for await 로 읽는 Stream (stream.controller.abort() 로 중단)
 * @param {object} request buildRequest() 결과
 * @param {{ signal?: AbortSignal }} [options] signal 을 중단하면 헤더 대기·재시도 대기·스트림이 모두 멈춘다
 */
export function openAnswerStream(request, options = {}) {
  return getOpenAIClient().chat.completions.create(request, options);
}

/**
 * OpenAI finish_reason → 화면이 쓰는 stopReason
 *  stop → end_turn / length → max_tokens (잘림 안내) / content_filter → refusal (안내 문구로 대체)
 */
export function toStopReason(finishReason, refused = false) {
  if (refused || finishReason === 'content_filter') return 'refusal';
  if (finishReason === 'length') return 'max_tokens';
  return 'end_turn';
}

/** 크레딧·예산 소진 — 기다려도 풀리지 않는다 */
export function isQuotaError(err) {
  return err instanceof OpenAI.RateLimitError && (err.code === 'insufficient_quota' || err.type === 'insufficient_quota');
}

/**
 * 화면에 보여 줄 오류 종류
 *  - busy: 잠시 후 다시 시도하면 될 가능성이 높음 (요청 한도·과부하·네트워크·시간 초과·답변 도중 끊김)
 *  - unavailable: 설정·계정 문제 (API 키, 모델 이름, 크레딧 소진, 잘못된 요청 등) — 연락처 안내
 */
export function classifyError(err) {
  if (isQuotaError(err)) return 'unavailable';
  if (err instanceof OpenAI.RateLimitError) return 'busy';
  if (err instanceof OpenAI.APIConnectionError) return 'busy'; // 시간 초과 포함
  if (err instanceof OpenAI.InternalServerError) return 'busy';
  // 스트림 도중 OpenAI 가 보낸 오류 이벤트 (상태 코드 없음): 대부분 일시적인 서버 오류
  if (err instanceof OpenAI.APIError && err.status === undefined) return 'busy';
  // 스트림 도중 연결이 끊김 (undici: 'terminated', 'fetch failed')
  if (err instanceof TypeError && /terminated|fetch failed|socket/i.test(err.message)) return 'busy';
  return 'unavailable';
}

export { OpenAI };
