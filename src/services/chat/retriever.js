/**
 * 질문에 맞는 지식 조각 찾기 — 벡터 검색(Supabase pgvector) + 키워드 검색(BM25)을 RRF 로 합친다
 *
 * - 벡터 검색: 질문을 OpenAI 임베딩으로 바꾼 뒤 RPC match_kb_chunks 로 가까운 조각 id 를 받는다 (supabase/chatbot.sql)
 * - 키워드 검색: 서버 메모리의 색인으로 바로 계산한다 (lexicalSearch.js)
 * - 임베딩을 못 쓰거나, 테이블이 비었거나, API 가 실패하면 키워드 결과만으로 진행한다 (mode: 'lexical')
 * - 조각 본문은 항상 knowledge/*.md 에서 읽은 최신 본문을 쓴다. DB 에는 id·벡터만 있다
 */
import { getKnowledgeBase } from './knowledgeBase.js';
import { lexicalSearch } from './lexicalSearch.js';
import { embedTexts } from './embeddings.js';
import { getEmbeddingConfig } from './config.js';
import { logger } from '../../middleware/logger.js';

const RRF_K = 60;
export const CANDIDATES = 20;
/** 이보다 유사도가 낮은 벡터 결과는 버린다 (관계없는 질문에 억지 근거를 붙이지 않도록) */
export const MIN_VECTOR_SIMILARITY = 0.2;
/** 질문 임베딩·RPC 시간 제한 — 넘으면 키워드 검색만으로 답한다 */
const EMBED_TIMEOUT_MS = 5000;
const RPC_TIMEOUT_MS = 4000;

/**
 * Reciprocal Rank Fusion — 순위 목록 여러 개를 하나로 합친다
 * @param {Array<Array<{id: string}>>} rankings
 * @returns {Array<{id: string, score: number}>}
 */
export function fuseRankings(rankings) {
  const scores = new Map();
  for (const list of rankings) {
    list.forEach((item, rank) => {
      scores.set(item.id, (scores.get(item.id) || 0) + 1 / (RRF_K + rank + 1));
    });
  }
  return [...scores.entries()]
    .map(([id, score]) => ({ id, score }))
    .sort((a, b) => b.score - a.score);
}

/** 짧은 후속 질문("성수기는요?")도 앞 질문의 맥락으로 찾을 수 있게 직전 사용자 질문을 덧붙인다 */
export function buildSearchQueries(message, history = []) {
  const previousUser = [...history].reverse().find((m) => m.role === 'user')?.content || '';
  return {
    lexical: previousUser ? `${message}\n${message}\n${previousUser}` : message,
    vector: previousUser ? `${previousUser}\n${message}` : message,
  };
}

/** 기본 벡터 검색: 질문 임베딩 → Supabase RPC. 재시도 없이 짧게 끝내고 실패는 호출한 쪽이 키워드 검색으로 처리한다 */
export async function supabaseVectorSearch(text, config) {
  const { supabase } = await import('../supabase.js');
  const [embedding] = await embedTexts([text], { timeoutMs: EMBED_TIMEOUT_MS, maxRetries: 0, config });
  const { data, error } = await supabase
    .rpc('match_kb_chunks', {
      query_embedding: embedding,
      match_count: CANDIDATES,
      p_embedding_model: config.label,
    })
    .abortSignal(AbortSignal.timeout(RPC_TIMEOUT_MS));
  if (error) throw new Error(`match_kb_chunks 실패: ${error.message}`);
  return data || [];
}

/** 마지막 검색 결과 — /api/chat/status 에서 벡터 검색이 실제로 쓰이는지 확인용 */
let lastRetrieval = null;
export function getLastRetrieval() {
  return lastRetrieval;
}

let lastVectorWarningAt = 0;
/** 같은 경고가 질문마다 쌓이지 않도록 10분에 한 번만 남긴다 */
function warnVector(detail, message) {
  if (Date.now() - lastVectorWarningAt < 10 * 60 * 1000) return;
  lastVectorWarningAt = Date.now();
  logger.warn(detail, message);
}

/**
 * @param {{ message: string, history?: Array<{role: string, content: string}>, topK?: number,
 *           vectorSearch?: (text: string, config: object) => Promise<Array<{id: string, similarity: number}>> }} params
 *   vectorSearch 는 평가 스크립트가 Supabase 대신 로컬 벡터 검색을 끼울 때만 준다
 * @returns {Promise<{ chunks: object[], mode: 'hybrid'|'lexical', vectorError?: string, vectorScores: Map<string, number> }>}
 *   vectorScores: 조각 id → 질문과의 벡터 유사도 (참고 링크 고르기에 쓴다)
 */
export async function retrieveChunks({ message, history = [], topK = 6, vectorSearch = supabaseVectorSearch }) {
  const kb = getKnowledgeBase();
  const queries = buildSearchQueries(message, history);
  const lexical = lexicalSearch(kb.lexicalIndex, queries.lexical, CANDIDATES);

  let vector = [];
  let vectorError;
  const embeddingConfig = getEmbeddingConfig();
  if (embeddingConfig) {
    try {
      const rows = await vectorSearch(queries.vector, embeddingConfig);
      if (rows.length === 0) {
        // RPC 는 유사도와 관계없이 상위 조각을 돌려준다 → 0개면 이 모델로 적재된 벡터가 없다
        vectorError = 'no_rows';
        warnVector(
          { embeddingModel: embeddingConfig.label },
          '[chat] kb_chunks 에 현재 임베딩 모델의 벡터가 없습니다 — npm run kb:ingest 를 실행하세요 (키워드 검색만 사용)',
        );
      }
      // 유사도가 너무 낮은 것, DB 에는 있지만 현재 문서에서 사라진 조각(인제스트 전)은 건너뛴다
      vector = rows.filter((row) => row.similarity >= MIN_VECTOR_SIMILARITY && kb.chunkById.has(row.id));
    } catch (err) {
      vectorError = err.message;
      warnVector({ err: err.message }, '[chat] 벡터 검색 실패 — 키워드 검색만 사용');
    }
  }

  const fused = vector.length ? fuseRankings([vector, lexical]) : lexical;
  const chunks = fused
    .slice(0, topK)
    .map((item) => kb.chunkById.get(item.id))
    .filter(Boolean);

  const mode = vector.length ? 'hybrid' : 'lexical';
  lastRetrieval = { mode, vectorError: vectorError ?? null, at: new Date().toISOString() };
  return {
    chunks,
    mode,
    vectorError,
    vectorScores: new Map(vector.map((row) => [row.id, row.similarity])),
  };
}
