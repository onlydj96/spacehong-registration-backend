/**
 * 임베딩 API 호출 (Voyage AI 또는 OpenAI) — SDK 없이 fetch 로 호출한다
 *
 * Voyage:  POST https://api.voyageai.com/v1/embeddings
 *          { input, model: 'voyage-4', input_type: 'query' | 'document', output_dimension: 1024 }
 * OpenAI:  POST https://api.openai.com/v1/embeddings
 *          { input, model: 'text-embedding-3-small', dimensions: 1024 }
 * 둘 다 응답은 { data: [{ embedding, index }], usage } 형태다.
 *
 * 벡터는 길이 1로 정규화해서 돌려준다 (코사인 유사도 = 내적).
 */
import { getEmbeddingConfig } from './config.js';

const ENDPOINTS = {
  voyage: 'https://api.voyageai.com/v1/embeddings',
  openai: 'https://api.openai.com/v1/embeddings',
};

/** 한 번에 보내는 최대 문장 수 (Voyage 1,000 / OpenAI 2,048 보다 작게) */
export const EMBED_BATCH_SIZE = 64;

export function normalize(vector) {
  const norm = Math.sqrt(vector.reduce((sum, v) => sum + v * v, 0));
  return norm > 0 ? vector.map((v) => v / norm) : vector;
}

function buildBody(config, inputs, inputType) {
  if (config.provider === 'voyage') {
    return { input: inputs, model: config.model, input_type: inputType, output_dimension: config.dim };
  }
  return { input: inputs, model: config.model, dimensions: config.dim };
}

/**
 * @param {string[]} inputs
 * @param {{ inputType?: 'query'|'document', timeoutMs?: number, config?: object }} [options]
 * @returns {Promise<number[][]>} inputs 와 같은 순서의 정규화된 벡터
 */
export async function embedTexts(inputs, { inputType = 'query', timeoutMs = 8000, config = getEmbeddingConfig() } = {}) {
  if (!config) throw new Error('임베딩 API 키가 설정되지 않았습니다 (VOYAGE_API_KEY 또는 OPENAI_API_KEY).');
  if (inputs.length === 0) return [];

  const results = [];
  for (let start = 0; start < inputs.length; start += EMBED_BATCH_SIZE) {
    const batch = inputs.slice(start, start + EMBED_BATCH_SIZE);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      response = await fetch(ENDPOINTS[config.provider], {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.apiKey}` },
        body: JSON.stringify(buildBody(config, batch, inputType)),
        signal: controller.signal,
      });
    } catch (err) {
      throw new Error(`임베딩 요청 실패 (${config.provider}): ${err.name === 'AbortError' ? '시간 초과' : err.message}`);
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).slice(0, 300);
      throw new Error(`임베딩 API 오류 (${config.provider} ${response.status}): ${detail}`);
    }
    const json = await response.json();
    const rows = [...(json.data || [])].sort((a, b) => a.index - b.index);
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
