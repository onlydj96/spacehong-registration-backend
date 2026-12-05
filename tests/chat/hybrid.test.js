/**
 * 하이브리드 검색 경로 — OpenAI 임베딩 → Supabase RPC(match_kb_chunks) → RRF 결합
 * 네트워크는 fetch 스텁으로 대신한다 (openai SDK 와 supabase-js 모두 전역 fetch 를 쓴다).
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

const requests = [];
let rpcMode = 'ok';
let embedMode = 'ok';
const originalFetch = globalThis.fetch;

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

before(() => {
  Object.assign(process.env, {
    NODE_ENV: 'production',
    LOG_LEVEL: 'silent',
    SUPABASE_URL: 'http://supabase.test',
    SUPABASE_SERVICE_KEY: 'test-service-key',
    OPENAI_API_KEY: 'openai-test',
  });
  for (const key of ['OPENAI_BASE_URL', 'OPENAI_EMBEDDING_MODEL', 'CHAT_VECTOR_SEARCH']) delete process.env[key];

  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const body = init.body ? JSON.parse(init.body) : null;
    requests.push({ url, body, headers: new Headers(init.headers) });
    if (url === 'https://api.openai.com/v1/embeddings') {
      if (embedMode === 'fail') return json({ error: { message: 'overloaded', type: 'server_error' } }, 500);
      const vector = Array.from({ length: 1024 }, (_, i) => (i === 0 ? 3 : i === 1 ? 4 : 0));
      return json({
        object: 'list',
        data: body.input.map((_, index) => ({ object: 'embedding', index, embedding: vector })),
        model: body.model,
        usage: { prompt_tokens: 5, total_tokens: 5 },
      });
    }
    if (url.startsWith('http://supabase.test/rest/v1/rpc/match_kb_chunks')) {
      if (rpcMode === 'missing') {
        return json({ code: 'PGRST202', message: 'Could not find the function public.match_kb_chunks' }, 404);
      }
      if (rpcMode === 'empty') return json([]);
      return json([
        { id: 'kb-15-faq#q-주차가-가능한가요', similarity: 0.81 },
        { id: 'kb-99-removed#old', similarity: 0.7 }, // 문서에서 사라진 조각 → 무시
        { id: 'kb-02-location#주차-안내', similarity: 0.66 },
        { id: 'kb-13-bar#bar-개요', similarity: 0.05 }, // 유사도 낮음 → 무시
      ]);
    }
    throw new Error(`예상하지 못한 요청: ${url}`);
  };
});

after(() => {
  globalThis.fetch = originalFetch;
});

test('임베딩 → RPC → RRF: 두 검색 모두에 있는 조각이 위로', async () => {
  const { retrieveChunks } = await import('../../src/services/chat/retriever.js');
  const { chunks, mode, vectorScores } = await retrieveChunks({ message: 'Is there parking? 주차 돼요?', topK: 6 });
  assert.equal(mode, 'hybrid');
  assert.equal(vectorScores.get('kb-15-faq#q-주차가-가능한가요'), 0.81, '참고 링크용 벡터 유사도');
  assert.ok(!vectorScores.has('kb-13-bar#bar-개요'), '유사도가 낮은 조각은 빠진다');
  const ids = chunks.map((c) => c.id);
  assert.ok(!ids.includes('kb-99-removed#old'));
  assert.ok(!ids.includes('kb-13-bar#bar-개요'));
  assert.ok(ids.slice(0, 2).includes('kb-02-location#주차-안내'), ids.join(', '));
  assert.ok(ids.slice(0, 3).includes('kb-15-faq#q-주차가-가능한가요'), ids.join(', '));

  const embed = requests.find((r) => r.url.includes('/v1/embeddings'));
  assert.deepEqual(
    { model: embed.body.model, dimensions: embed.body.dimensions, encoding_format: embed.body.encoding_format },
    { model: 'text-embedding-3-large', dimensions: 1024, encoding_format: 'float' },
  );
  assert.equal(embed.headers.get('authorization'), 'Bearer openai-test');

  const rpc = requests.find((r) => r.url.includes('/rpc/match_kb_chunks'));
  assert.equal(rpc.body.query_embedding.length, 1024);
  assert.ok(Math.abs(rpc.body.query_embedding[0] - 0.6) < 1e-9, '정규화된 벡터를 보낸다');
  assert.equal(rpc.body.match_count, 20);
  assert.equal(rpc.body.p_embedding_model, 'openai:text-embedding-3-large:1024');
});

test('RPC 가 없거나 실패하면 키워드 검색만으로 계속한다', async () => {
  rpcMode = 'missing';
  const { retrieveChunks } = await import('../../src/services/chat/retriever.js');
  const { chunks, mode, vectorError } = await retrieveChunks({ message: '주차 돼요?', topK: 6 });
  assert.equal(mode, 'lexical');
  assert.match(vectorError, /match_kb_chunks/);
  assert.equal(chunks[0].id, 'kb-02-location#주차-안내');
});

test('적재된 벡터가 없으면(인제스트 전) no_rows 로 알리고 키워드 검색만', async () => {
  rpcMode = 'empty';
  const { retrieveChunks } = await import('../../src/services/chat/retriever.js');
  const { chunks, mode, vectorError } = await retrieveChunks({ message: '주차 돼요?', topK: 6 });
  assert.equal(mode, 'lexical');
  assert.equal(vectorError, 'no_rows');
  assert.equal(chunks[0].id, 'kb-02-location#주차-안내');
  rpcMode = 'ok';
});

test('질문 임베딩이 실패하면 재시도 없이 바로 키워드 검색으로', async () => {
  embedMode = 'fail';
  const { retrieveChunks } = await import('../../src/services/chat/retriever.js');
  const before = requests.filter((r) => r.url.includes('/v1/embeddings')).length;
  const { mode, vectorError } = await retrieveChunks({ message: '주차 돼요?', topK: 6 });
  assert.equal(mode, 'lexical');
  assert.match(vectorError, /overloaded|500/);
  assert.equal(requests.filter((r) => r.url.includes('/v1/embeddings')).length - before, 1, '재시도하지 않는다');
  embedMode = 'ok';
});

test('평가용: 벡터 검색 함수를 바꿔 끼울 수 있다', async () => {
  const { retrieveChunks } = await import('../../src/services/chat/retriever.js');
  const { chunks, mode } = await retrieveChunks({
    message: '주차 돼요?',
    topK: 3,
    vectorSearch: async () => [{ id: 'kb-15-faq#q-주차가-가능한가요', similarity: 0.9 }],
  });
  assert.equal(mode, 'hybrid');
  assert.ok(chunks.map((c) => c.id).includes('kb-15-faq#q-주차가-가능한가요'));
});
