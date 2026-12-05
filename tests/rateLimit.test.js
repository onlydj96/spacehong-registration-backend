/**
 * 공용 요청 제한 (src/app.js) — 폼 제출은 방문자 IP 별로 15분에 10회
 * 예전 코드는 ipKeyGenerator(req, res) 로 요청 객체를 키로 써서 제한이 한 번도 걸리지 않았다.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

let server;
let baseUrl;

before(async () => {
  Object.assign(process.env, {
    NODE_ENV: 'production', // development 면 폼 제출 제한을 건너뛴다
    LOG_LEVEL: 'silent',
    SUPABASE_URL: 'http://127.0.0.1:9',
    SUPABASE_SERVICE_KEY: 'test-service-key',
  });
  const { default: app } = await import('../src/app.js');
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(() => server?.close());

const submit = (ip) =>
  fetch(`${baseUrl}/api/site-visits`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip },
    body: JSON.stringify({}),
  });

test('폼 제출: 같은 방문자는 10회 뒤 429, 다른 방문자는 영향 없음', async () => {
  const statuses = [];
  for (let i = 0; i < 11; i++) {
    const res = await submit('198.51.100.20');
    statuses.push(res.status);
    await res.arrayBuffer();
  }
  assert.ok(statuses.slice(0, 10).every((s) => s !== 429), statuses.join(','));
  assert.equal(statuses[10], 429, '11번째는 제한');

  const other = await submit('198.51.100.21');
  assert.notEqual(other.status, 429, '다른 방문자는 따로 센다');
  await other.arrayBuffer();
});
