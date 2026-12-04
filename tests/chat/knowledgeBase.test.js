import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadKnowledgeBase, parseDocument, buildChunks } from '../../src/services/chat/knowledgeBase.js';

const kb = loadKnowledgeBase();

test('knowledge 폴더의 문서를 모두 읽고, 고정 문서와 검색 조각을 나눈다', () => {
  assert.equal(kb.docs.length, 16);
  assert.ok(kb.chunks.length >= 100, `조각 수 ${kb.chunks.length}`);
  assert.equal(kb.chunkById.size, kb.chunks.length, '조각 id 는 고유해야 한다');
  assert.ok(kb.chunks.every((c) => !c.docId.startsWith('kb-00')), '고정 문서는 검색 대상이 아니다');
  assert.match(kb.pinnedText, /010-3909-2443/);
  assert.match(kb.pinnedText, /spacehongCS@gmail\.com/);
});

test('Claude 에게 보내는 본문에는 관련 질문 줄·편집자 메모가 없다', () => {
  for (const chunk of kb.chunks) {
    assert.ok(!chunk.text.includes('**관련 질문:**'), chunk.id);
    assert.ok(!chunk.text.includes('<!--'), chunk.id);
    assert.ok(chunk.url.startsWith('https://www.space-hong.com/'), chunk.id);
  }
  assert.ok(!kb.pinnedText.includes('편집자 메모'));
  // 관련 질문은 검색용 본문에만 남는다
  const parking = kb.chunks.find((c) => c.section === '주차 안내');
  assert.match(parking.related, /주차 돼요/);
  assert.match(parking.indexText, /주차 돼요/);
});

test('frontmatter 가 없거나 필수 키가 빠지면 어느 파일인지 알려 준다', () => {
  assert.throws(() => parseDocument('# 제목\n\n## 섹션\n본문', '99_test.md'), /99_test\.md: frontmatter/);
  assert.throws(() => parseDocument('---\nid: x\n---\n## 섹션\n본문', '98_test.md'), /title/);
});

test('머리말은 개요 조각, 같은 제목은 번호를 붙여 구분한다', () => {
  const doc = parseDocument(
    '---\nid: kb-t\ntitle: 테스트\nurl: https://www.space-hong.com/x\n---\n# 테스트\n\n> 머리말 안내 문장입니다. 충분히 긴 문장.\n\n## 같은 제목\n가\n\n## 같은 제목\n나\n\n**관련 질문:** 질문1 / 질문2\n',
    't.md',
  );
  const chunks = buildChunks(doc);
  assert.deepEqual(chunks.map((c) => c.id), ['kb-t#개요', 'kb-t#같은-제목', 'kb-t#같은-제목-2']);
  assert.equal(chunks[0].text, '머리말 안내 문장입니다. 충분히 긴 문장.');
  assert.equal(chunks[2].text, '나');
  assert.equal(chunks[2].related, '질문1 / 질문2');
});

test('status 가 verified 가 아닌 문서는 넣지 않는다', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-'));
  const write = (name, status) =>
    fs.writeFileSync(
      path.join(dir, name),
      `---\nid: ${name}\ntitle: t\nurl: https://www.space-hong.com/\nstatus: ${status}\n---\n## 섹션\n본문 내용\n`,
    );
  write('01_a.md', 'verified');
  write('02_b.md', 'needs_review');
  const local = loadKnowledgeBase(dir);
  assert.equal(local.docs.length, 1);
  assert.deepEqual(local.skipped, ['02_b.md (status: needs_review)']);
  fs.rmSync(dir, { recursive: true, force: true });
});
