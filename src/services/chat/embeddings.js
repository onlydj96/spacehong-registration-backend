/**
 * 임베딩 (OpenAI Embeddings API, 답변과 같은 OPENAI_API_KEY)
 *
 * 기본 모델 text-embedding-3-large 를 dimensions: 1024 로 줄여 쓴다 (supabase/chatbot.sql 의 vector(1024)).
 * 벡터는 길이 1로 정규화해서 돌려준다 (코사인 유사도 = 내적).
 */
import { getEmbeddingConfig } from './config.js';
import { getOpenAIClient } from './llm.js';

/** 한 번에 보내는 최대 문장 수 (API 한도 2,048 보다 작게) */
export const EMBED_BATCH_SIZE = 64;

export function normalize(vector) {
  const norm = Math.sqrt(vector.reduce((sum, v) => sum + v * v, 0));
  return norm > 0 ? vector.map((v) => v / norm) : vector;
}

/**
 * @param {string[]} inputs
 * @param {{ timeoutMs?: number, maxRetries?: number, config?: object }} [options]
 *   maxRetries: SDK 재시도 횟수. 시간 제한은 시도마다 다시 걸리고 429 의 Retry-After 도 기다리므로,
 *   질문 검색처럼 빨리 키워드 검색으로 넘어가야 하는 곳은 0 으로 부른다
 * @returns {Promise<number[][]>} inputs 와 같은 순서의 정규화된 벡터
 */
export async function embedTexts(inputs, { timeoutMs = 8000, maxRetries = 1, config = getEmbeddingConfig() } = {}) {
  if (!config) throw new Error('임베딩을 쓸 수 없습니다 (OPENAI_API_KEY 없음 또는 CHAT_VECTOR_SEARCH=false).');
  if (inputs.length === 0) return [];

  const openai = getOpenAIClient();
  const results = [];
  for (let start = 0; start < inputs.length; start += EMBED_BATCH_SIZE) {
    const batch = inputs.slice(start, start + EMBED_BATCH_SIZE);
    const response = await openai.embeddings.create(
      { model: config.model, input: batch, dimensions: config.dim, encoding_format: 'float' },
      { timeout: timeoutMs, maxRetries },
    );
    const rows = [...(response.data || [])].sort((a, b) => a.index - b.index);
    if (rows.length !== batch.length) {
      throw new Error(`임베딩 응답 개수 불일치: 요청 ${batch.length}, 응답 ${rows.length}`);
    }
    for (const row of rows) {
      if (!Array.isArray(row.embedding) || row.embedding.length !== config.dim) {
        throw new Error(`임베딩 차원 불일치: 기대 ${config.dim}, 응답 ${row.embedding?.length}`);
      }
      results.push(normalize(row.embedding));
    }
  }
  return results;
}
