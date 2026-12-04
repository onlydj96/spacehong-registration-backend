/**
 * 하이브리드 검색 경로 — 임베딩 API(Voyage) → Supabase RPC(match_kb_chunks) → RRF 결합
 * 네트워크는 fetch 스텁으로 대신한다 (supabase-js 도 전역 fetch 를 쓴다).
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

const requests = [];
let rpcMode = 'ok';
const originalFetch = globalThis.fetch;

before(() => {
  Object.assign(process.env, {
    NODE_ENV: 'production',
    LOG_LEVEL: 'silent',
    SUPABASE_URL: 'http://supabase.test',
    SUPABASE_SERVICE_KEY: 'test-service-key',
    VOYAGE_API_KEY: 'voyage-test',
  });
  delete process.env.EMBEDDING_PROVIDER;
  delete process.env.OPENAI_API_KEY;

  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    const body = init.body ? JSON.parse(init.body) : null;
    requests.push({ url, body, headers: init.headers });
    if (url === 'https://api.voyageai.com/v1/embeddings') {
      const vector = Array.from({ length: 1024 }, (_, i) => (i === 0 ? 3 : i === 1 ? 4 : 0));
      return new Response(JSON.stringify({ data: body.input.map((_, index) => ({ embedding: vector, index })), usage: { total_tokens: 5 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.startsWith('http://supabase.test/rest/v1/rpc/match_kb_chunks')) {
      if (rpcMode === 'missing') {
        return new Response(JSON.stringify({ code: 'PGRST202', message: 'Could not find the function public.match_kb_chunks' }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify([
          { id: 'kb-15-faq#q-주차가-가능한가요', similarity: 0.81 },
          { id: 'kb-99-removed#old', similarity: 0.7 }, // 문서에서 사라진 조각 → 무시
          { id: 'kb-02-location#주차-안내', similarity: 0.66 },
          { id: 'kb-13-bar#bar-개요', similarity: 0.05 }, // 유사도 낮음 → 무시
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    throw new Error(`예상하지 못한 요청: ${url}`);
  };
});

after(() => {
  globalThis.fetch = originalFetch;
});

test('임베딩 → RPC → RRF: 두 검색 모두에 있는 조각이 위로', async () => {
  const { retrieveChunks } = await import('../../src/services/chat/retriever.js');
  const { chunks, mode } = await retrieveChunks({ message: 'Is there parking? 주차 돼요?', topK: 6 });
  assert.equal(mode, 'hybrid');
  const ids = chunks.map((c) => c.id);
  assert.ok(!ids.includes('kb-99-removed#old'));
  assert.ok(!ids.includes('kb-13-bar#bar-개요'));
  assert.ok(ids.slice(0, 2).includes('kb-02-location#주차-안내'), ids.join(', '));
  assert.ok(ids.slice(0, 3).includes('kb-15-faq#q-주차가-가능한가요'), ids.join(', '));

  const embed = requests.find((r) => r.url.includes('voyageai'));
  assert.deepEqual(
    { model: embed.body.model, input_type: embed.body.input_type, output_dimension: embed.body.output_dimension },
    { model: 'voyage-4', input_type: 'query', output_dimension: 1024 },
  );
  assert.equal(new Headers(embed.headers).get('authorization'), 'Bearer voyage-test');

  const rpc = requests.find((r) => r.url.includes('/rpc/match_kb_chunks'));
  assert.equal(rpc.body.query_embedding.length, 1024);
  assert.ok(Math.abs(rpc.body.query_embedding[0] - 0.6) < 1e-9, '정규화된 벡터를 보낸다');
  assert.equal(rpc.body.match_count, 20);
  assert.equal(rpc.body.p_embedding_model, 'voyage:voyage-4:1024');
});

test('RPC 가 없거나 실패하면 키워드 검색만으로 계속한다', async () => {
  rpcMode = 'missing';
  const { retrieveChunks } = await import('../../src/services/chat/retriever.js');
  const { chunks, mode, vectorError } = await retrieveChunks({ message: '주차 돼요?', topK: 6 });
  assert.equal(mode, 'lexical');
  assert.match(vectorError, /match_kb_chunks/);
  assert.equal(chunks[0].id, 'kb-02-location#주차-안내');
});
