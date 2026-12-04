/**
 * 챗봇 설정 — 모든 값은 환경변수로 바꿀 수 있다 (Render 대시보드)
 *
 * 필수: ANTHROPIC_API_KEY (없으면 /api/chat 이 503 + 연락처 안내로 응답)
 * 선택: VOYAGE_API_KEY 또는 OPENAI_API_KEY (없으면 벡터 검색 없이 키워드 검색만 사용)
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

export function getChatConfig() {
  const env = process.env;
  return {
    /** 킬 스위치: CHAT_ENABLED=false 면 챗봇만 끈다 (나머지 API는 그대로) */
    enabled: env.CHAT_ENABLED !== 'false',
    hasApiKey: Boolean(env.ANTHROPIC_API_KEY),
    model: env.CHAT_MODEL || 'claude-opus-5-5',
    /** Claude Opus 5.5 는 thinking 을 끌 수 없고 effort 로만 조절한다 (기본 medium → 짧은 안내라 low) */
    effort: env.CHAT_EFFORT || 'low',
    /** 답변 1건의 출력 상한 (thinking 포함) — 비용 상한 역할 */
    maxTokens: toInt(env.CHAT_MAX_TOKENS, 4096, { min: 512, max: 16000 }),
    /** 거절(refusal) 시 서버 측 대체 모델로 재시도 (beta server-side-fallback-2026-07-01) */
    fallbacks: env.CHAT_FALLBACKS !== 'false',
    /** 질문당 근거로 붙이는 문서 조각 수 */
    topK: toInt(env.CHAT_TOP_K, 6, { min: 1, max: 12 }),
    /** 전체 하루 답변 상한 (한국 시간 자정 초기화, 서버 메모리 기준) */
    dailyLimit: toInt(env.CHAT_DAILY_LIMIT, 500, { min: 1 }),
    /** IP당 분·일 제한 */
    ratePerMinute: toInt(env.CHAT_RATE_PER_MINUTE, 10, { min: 1 }),
    ratePerDay: toInt(env.CHAT_RATE_PER_DAY, 60, { min: 1 }),
    /** 대화 로그(chat_messages) 저장 — Supabase 테이블을 만들기 전에는 false 로 둘 수 있다 */
    logEnabled: env.CHAT_LOG_ENABLED !== 'false',
  };
}

/**
 * 임베딩 공급자 — VOYAGE_API_KEY 가 있으면 Voyage, 없고 OPENAI_API_KEY 가 있으면 OpenAI.
 * EMBEDDING_PROVIDER 로 강제할 수 있다 (voyage | openai | none).
 * label 은 kb_chunks.embedding_model 에 저장되어, 다른 모델로 만든 벡터와 섞이지 않게 한다.
 */
export function getEmbeddingConfig() {
  const env = process.env;
  const forced = (env.EMBEDDING_PROVIDER || '').toLowerCase();
  let provider = null;
  if (forced === 'none') return null;
  if (forced === 'voyage' || forced === 'openai') provider = forced;
  else if (env.VOYAGE_API_KEY) provider = 'voyage';
  else if (env.OPENAI_API_KEY) provider = 'openai';
  if (!provider) return null;

  const apiKey = provider === 'voyage' ? env.VOYAGE_API_KEY : env.OPENAI_API_KEY;
  if (!apiKey) return null;
  const model = env.EMBEDDING_MODEL || (provider === 'voyage' ? 'voyage-4' : 'text-embedding-3-small');
  return { provider, model, apiKey, dim: EMBEDDING_DIM, label: `${provider}:${model}:${EMBEDDING_DIM}` };
}
