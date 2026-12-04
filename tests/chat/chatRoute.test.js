/**
 * /api/chat 통합 테스트 — 실제 @anthropic-ai/sdk 를 Messages API 흉내 서버(SSE)에 연결한다
 * (ANTHROPIC_BASE_URL). 실제 API 키·Supabase·임베딩 없이 검색 → 요청 조립 → 스트리밍 → 인용 → 종료까지 확인.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SESSION = 'b6f0c9a2-1d2e-4f50-9a7b-0c1d2e3f4a5b';

// ── Messages API 흉내 서버 ─────────────────────────────────────────────
const calls = [];
const mock = http.createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const body = raw ? JSON.parse(raw) : {};
  const call = { url: req.url, headers: req.headers, body, aborted: false };
  calls.push(call);
  res.on('close', () => {
    if (!res.writableFinished) call.aborted = true;
  });

  const lastUser = body.messages.at(-1);
  const question = lastUser.content.at(-1).text;

  if (question.includes('OVERLOAD')) {
    res.writeHead(529, { 'content-type': 'application/json', 'retry-after-ms': '1' });
    res.end(JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }));
    return;
  }

  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const ev = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  ev('message_start', {
    message: {
      id: 'msg_test', type: 'message', role: 'assistant', model: body.model, content: [],
      stop_reason: null, stop_sequence: null,
      usage: { input_tokens: 900, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 2500 },
    },
  });

  if (question.includes('REFUSE')) {
    ev('message_delta', { delta: { stop_reason: 'refusal', stop_sequence: null }, usage: { output_tokens: 0 } });
    ev('message_stop', {});
    res.end();
    return;
  }

  // Opus 5.5: thinking 블록(표시 생략 → 빈 문자열)이 먼저 온다
  ev('content_block_start', { index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } });
  ev('content_block_delta', { index: 0, delta: { type: 'signature_delta', signature: 'sig' } });
  ev('content_block_stop', { index: 0 });

  const first = lastUser.content.find((b) => b.type === 'search_result');
  ev('content_block_start', { index: 1, content_block: { type: 'text', text: '', citations: [] } });
  if (first) {
    ev('content_block_delta', {
      index: 1,
      delta: {
        type: 'citations_delta',
        citation: {
          type: 'search_result_location', source: first.source, title: first.title,
          cited_text: first.content[0].text.slice(0, 20), search_result_index: 0, start_block_index: 0, end_block_index: 1,
        },
      },
    });
  }
  const slow = question.includes('SLOW');
  const pieces = slow ? Array.from({ length: 40 }, (_, i) => `조각${i} `) : ['근거: ', first ? first.title : '없음', '.'];
  for (const text of pieces) {
    if (res.destroyed) return;
    ev('content_block_delta', { index: 1, delta: { type: 'text_delta', text } });
    if (slow) await sleep(50);
  }
  ev('content_block_stop', { index: 1 });
  ev('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 42 } });
  ev('message_stop', {});
  res.end();
});

// ── 앱 ────────────────────────────────────────────────────────────────
let server;
let baseUrl;
let resetUsageGuard;

before(async () => {
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  Object.assign(process.env, {
    NODE_ENV: 'production', // pino-pretty 전송 스레드 없이
    LOG_LEVEL: 'silent',
    SUPABASE_URL: 'http://127.0.0.1:9',
    SUPABASE_SERVICE_KEY: 'test-service-key',
    ANTHROPIC_API_KEY: 'test-key',
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${mock.address().port}`,
    EMBEDDING_PROVIDER: 'none',
    CHAT_LOG_ENABLED: 'false',
    CHAT_RATE_PER_MINUTE: '100',
    CHAT_RATE_PER_DAY: '1000',
  });
  const { default: app } = await import('../../src/app.js');
  ({ resetUsageGuard } = await import('../../src/services/chat/usageGuard.js'));
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server?.close();
  mock.close();
});

function parseEvents(text) {
  return text
    .split('\n\n')
    .map((block) => block.split('\n').filter((l) => !l.startsWith(':')))
    .filter((lines) => lines.length)
    .map((lines) => ({
      event: lines.find((l) => l.startsWith('event: '))?.slice(7),
      data: JSON.parse(lines.find((l) => l.startsWith('data: '))?.slice(6) ?? 'null'),
    }))
    .filter((e) => e.event);
}

function postChat(body, init = {}) {
  return fetch(`${baseUrl}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Accept-Encoding': 'gzip, deflate, br' },
    body: JSON.stringify({ sessionId: SESSION, lang: 'ko', page: '/contact', ...body }),
    ...init,
  });
}

test('질문 → 근거 검색 → Claude 스트리밍 → 참고 링크', async () => {
  const before = calls.length;
  const res = await postChat({ message: '주차 돼요?' });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  assert.equal(res.headers.get('content-encoding'), null, 'SSE 는 압축하지 않는다');

  const events = parseEvents(await res.text());
  assert.equal(events[0].event, 'meta');
  assert.match(events[0].data.messageId, /^[0-9a-f-]{36}$/);
  const text = events.filter((e) => e.event === 'delta').map((e) => e.data.text).join('');
  const done = events.at(-1);
  assert.equal(done.event, 'done');
  assert.equal(done.data.stopReason, 'end_turn');
  assert.equal(done.data.messageId, events[0].data.messageId);
  assert.deepEqual(done.data.sources, [{ title: '위치·교통·주차·연락처', url: 'https://www.space-hong.com/contact' }]);
  assert.equal(text, '근거: 위치·교통·주차·연락처 › 주차 안내.');

  // Claude 로 보낸 요청
  assert.equal(calls.length, before + 1);
  const call = calls.at(-1);
  assert.match(call.url, /^\/v1\/messages(\?|$)/);
  assert.equal(call.headers.authorization, 'Bearer test-key'); // SDK 1.x 는 API 키를 Bearer 로 보낸다
  assert.equal(call.headers['anthropic-version'], '2026-10-21');
  assert.match(call.headers['anthropic-beta'], /server-side-fallback-2026-07-01/);
  const body = call.body;
  assert.equal(body.model, 'claude-opus-5-5');
  assert.equal(body.max_tokens, 4096);
  assert.equal(body.stream, true);
  assert.equal(body.fallbacks, 'default');
  assert.deepEqual(body.output_config, { effort: 'low' });
  for (const key of ['temperature', 'top_p', 'top_k', 'betas']) assert.ok(!(key in body), key);
  assert.equal(body.system.length, 2);
  assert.deepEqual(body.system[1].cache_control, { type: 'ephemeral' });
  const content = body.messages.at(-1).content;
  const results = content.filter((b) => b.type === 'search_result');
  assert.ok(results.length >= 3 && results.length <= 6, `근거 ${results.length}개`);
  assert.ok(results.every((r) => r.citations?.enabled === true));
  assert.equal(results[0].source, 'https://www.space-hong.com/contact');
  assert.match(content.at(-1).text, /^\[참고\] 오늘 날짜\(한국 시간\): \d{4}-\d{2}-\d{2} \(.\)/);
  assert.match(content.at(-1).text, /주차 돼요\?$/);
});

test('이전 대화는 평문으로 함께 보낸다', async () => {
  const res = await postChat({
    message: '성수기는요?',
    history: [
      { role: 'user', content: '토요일 공연 요금 알려주세요' },
      { role: 'assistant', content: '일반기 토요일은 시간당 180,000원입니다.' },
    ],
  });
  await res.text();
  const msgs = calls.at(-1).body.messages;
  assert.equal(msgs.length, 3);
  assert.deepEqual(msgs[0], { role: 'user', content: '토요일 공연 요금 알려주세요' });
  assert.deepEqual(msgs[1], { role: 'assistant', content: '일반기 토요일은 시간당 180,000원입니다.' });
  const titles = msgs[2].content.filter((b) => b.type === 'search_result').map((b) => b.title);
  assert.ok(titles.some((t) => t.includes('성수기')), titles.join(' | '));
});

test('거절(refusal)이면 done 의 stopReason 으로 알린다', async () => {
  const events = parseEvents(await (await postChat({ message: 'REFUSE 테스트' })).text());
  const done = events.at(-1);
  assert.equal(done.event, 'done');
  assert.equal(done.data.stopReason, 'refusal');
  assert.deepEqual(done.data.sources, []);
});

test('API 과부하(529)는 한 번 재시도 후 error: busy', async () => {
  const before = calls.length;
  const events = parseEvents(await (await postChat({ message: 'OVERLOAD 테스트' })).text());
  assert.deepEqual(events.at(-1), { event: 'error', data: { code: 'busy' } });
  assert.equal(calls.length - before, 2, 'SDK maxRetries: 1');
});

test('사용자가 연결을 끊으면 Claude 스트림도 중단한다', async () => {
  const controller = new AbortController();
  const res = await postChat({ message: 'SLOW 테스트' }, { signal: controller.signal });
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (!buffer.includes('event: delta')) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
  }
  controller.abort();
  const call = calls.at(-1);
  for (let i = 0; i < 40 && !call.aborted; i++) await sleep(50);
  assert.equal(call.aborted, true, '흉내 서버 쪽 연결이 끊겨야 한다');
});

test('입력 검증 실패는 400 JSON', async () => {
  const res = await postChat({ message: '' });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).code, 'invalid_request');
  const noSession = await fetch(`${baseUrl}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: '안녕하세요' }),
  });
  assert.equal(noSession.status, 400);
});

test('API 키가 없거나 꺼져 있으면 503 + 연락처 안내', async () => {
  const key = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = '';
  let res = await postChat({ message: '주차 돼요?' });
  assert.equal(res.status, 503);
  const json = await res.json();
  assert.equal(json.code, 'chat_unavailable');
  assert.match(json.errors[0], /010-3909-2443/);
  process.env.ANTHROPIC_API_KEY = key;

  process.env.CHAT_ENABLED = 'false';
  res = await postChat({ message: '주차 돼요?' });
  assert.equal(res.status, 503);
  await res.json();
  delete process.env.CHAT_ENABLED;
});

test('피드백: 잘못된 값 400, DB 가 없으면 success:false', async () => {
  let res = await fetch(`${baseUrl}/api/chat/feedback`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messageId: 'nope', sessionId: SESSION, rating: 1 }),
  });
  assert.equal(res.status, 400);
  await res.json();
  res = await fetch(`${baseUrl}/api/chat/feedback`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messageId: SESSION, sessionId: SESSION, rating: -1 }),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { success: false });
});

test('상태 확인', async () => {
  const json = await (await fetch(`${baseUrl}/api/chat/status`)).json();
  assert.equal(json.data.enabled, true);
  assert.equal(json.data.retrieval, 'lexical');
  assert.ok(json.data.knowledge.chunks > 100);
});

test('하루 상한을 넘으면 429 daily_limit', async () => {
  process.env.CHAT_DAILY_LIMIT = '1';
  const res = await postChat({ message: '주차 돼요?' });
  assert.equal(res.status, 429);
  assert.equal((await res.json()).code, 'daily_limit');
  delete process.env.CHAT_DAILY_LIMIT;
  resetUsageGuard();
});

test('IP당 분당 제한을 넘으면 429 rate_limited', async () => {
  process.env.CHAT_RATE_PER_MINUTE = '1';
  const res = await postChat({ message: '주차 돼요?' });
  assert.equal(res.status, 429);
  assert.equal((await res.json()).code, 'rate_limited');
  process.env.CHAT_RATE_PER_MINUTE = '100';
});
