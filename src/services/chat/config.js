/**
 * 챗봇 설정 — 모든 값은 환경변수로 바꿀 수 있다 (Render 대시보드)
 *
 * 필수: OPENAI_API_KEY — 답변(Chat Completions)과 벡터 검색용 임베딩 모두 이 키 하나로 쓴다.
 *       없으면 /api/chat 이 503 + 연락처 안내로 응답한다 (다른 API 는 영향 없음).
 *
 * 값은 요청 때마다 읽는다 — 테스트에서 환경변수를 바꿔 끼울 수 있고, 모듈 로드 순서에 영향받지 않는다.
 */

function toInt(value, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

/** pgvector 컬럼 차원 — supabase/chatbot.sql 의 vector(1024) 와 같아야 한다 */
export const EMBEDDING_DIM = 1024;

export const DEFAULT_CHAT_MODEL = 'gpt-5.6-luna';
export const DEFAULT_EMBEDDING_MODEL = 'text-embedding-3-large';

const REASONING_EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

export function getChatConfig() {
  const env = process.env;
  const effort = (env.OPENAI_REASONING_EFFORT ?? 'low').trim();
  return {
    /** 킬 스위치: CHAT_ENABLED=false 면 챗봇만 끈다 */
    enabled: env.CHAT_ENABLED !== 'false',
    hasApiKey: Boolean(env.OPENAI_API_KEY),
    model: (env.OPENAI_MODEL || DEFAULT_CHAT_MODEL).trim(),
    /**
     * 추론 강도 — gpt-5.6-luna 는 none·low·medium(기본)·high·xhigh·max.
     * 짧은 안내라 low. 빈 값('')이면 보내지 않는다 (추론 모델이 아닌 모델을 쓸 때)
     */
    reasoningEffort: REASONING_EFFORTS.has(effort) ? effort : null,
    /** 답변 1건의 출력 상한 (추론 토큰 포함) — 비용 상한 역할 */
    maxTokens: toInt(env.CHAT_MAX_TOKENS, 4096, { min: 512, max: 16000 }),
    /**
     * 답변 스트림이 이 시간 동안 아무것도 보내지 않으면 끊고 "잠시 후 다시" 안내 (밀리초).
     * SDK 시간 제한(30초, 1회 재시도 — llm.js)은 응답 헤더까지만이라, 헤더 뒤에 멈춘 스트림은 이 값이 막는다
     */
    streamIdleMs: toInt(env.CHAT_STREAM_IDLE_MS, 45_000, { min: 100, max: 300_000 }),
    /** 질문당 근거로 붙이는 문서 조각 수 */
    topK: toInt(env.CHAT_TOP_K, 6, { min: 1, max: 12 }),
    /** 전체 하루 답변 상한 (한국 시간 자정 초기화, 서버 메모리 기준) */
    dailyLimit: toInt(env.CHAT_DAILY_LIMIT, 500, { min: 1 }),
    /** IP당 분·일 제한 */
    ratePerMinute: toInt(env.CHAT_RATE_PER_MINUTE, 10, { min: 1 }),
    ratePerDay: toInt(env.CHAT_RATE_PER_DAY, 60, { min: 1 }),
    /** 대화 로그(chat_messages) 저장 */
    logEnabled: env.CHAT_LOG_ENABLED !== 'false',
  };
}

/**
 * 임베딩 설정 — OPENAI_API_KEY 가 있으면 OpenAI 임베딩으로 벡터 검색을 켠다.
 * CHAT_VECTOR_SEARCH=false 면 끄고 키워드 검색만 쓴다.
 * label 은 kb_chunks.embedding_model 에 저장되어, 다른 모델로 만든 벡터와 섞이지 않게 한다.
 */
export function getEmbeddingConfig() {
  const env = process.env;
  if (env.CHAT_VECTOR_SEARCH === 'false' || !env.OPENAI_API_KEY) return null;
  const model = (env.OPENAI_EMBEDDING_MODEL || DEFAULT_EMBEDDING_MODEL).trim();
  return { provider: 'openai', model, dim: EMBEDDING_DIM, label: `openai:${model}:${EMBEDDING_DIM}` };
}
