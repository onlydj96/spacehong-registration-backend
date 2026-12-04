/**
 * 검색 품질 — 기획서 평가 질문 중 키워드 검색만으로(임베딩 없이) 찾아야 하는 것들
 * 정답 섹션이 상위 6개(실제로 Claude 에게 보내는 개수) 안에 있어야 한다.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadKnowledgeBase } from '../../src/services/chat/knowledgeBase.js';
import { lexicalSearch, tokenize } from '../../src/services/chat/lexicalSearch.js';
import { fuseRankings, buildSearchQueries } from '../../src/services/chat/retriever.js';

const kb = loadKnowledgeBase();

function topSections(query, k = 6) {
  return lexicalSearch(kb.lexicalIndex, query, k).map((hit) => {
    const c = kb.chunkById.get(hit.id);
    return `${c.docId} › ${c.section}`;
  });
}

const CASES = [
  ['주차 돼요?', /kb-02-location › 주차 안내/],
  ['한 달 전에 취소하면 환불돼요?', /kb-07-refund › 대관자 사유 취소 시 환불 비율/],
  ['12월 금요일 촬영 4시간 가능해요?', /kb-04-pricing › 성수기/],
  ['토요일에 공연 6시간 하면 얼마예요?', /kb-04-pricing › (견적|일반기)/],
  ['외부 음식 가져가도 돼요?', /케이터링·외부 음식|행사 음식/],
  ['인이어 있어요?', /퍼스널 모니터/],
  ['큐시트 언제까지 내요?', /kb-06-booking › 자료 제출/],
  ['우리 음향 엔지니어 데려가도 돼요?', /오퍼레이터/],
  ['보증금 언제 돌려받아요?', /kb-08-settlement/],
  ['드럼 옮길 수 있어요?', /드럼/],
  ['결제는 어떻게 해요? 영수증 돼요?', /결제/],
  ['촬영 대관도 오퍼레이터 있어요?', /kb-15-faq › Q\. 오퍼레이터/],
  ['BAR 신청은 언제까지 해야 하나요?', /kb-13-bar › 신청과 취소/],
  ['믹서 기종이 뭐예요?', /kb-03-equipment › 음향 시스템/],
  ['굿즈 팔아도 되나요?', /굿즈|운영 규정/],
  ['답사 여러 번 가능해요?', /kb-09-site-visit › 답사 시 유의사항/],
  ['최대 몇 시간까지 빌릴 수 있어요?', /최소·최대 대관 시간|운영 시간/],
  ['LED 스크린에 영상 띄울 수 있어요?', /LED 스크린 사용 방법|LED 스크린/],
  ['테크라이더가 뭐예요?', /테크라이더/],
  ['계약서 양도 가능한가요?', /제9조/],
];

for (const [query, expected] of CASES) {
  test(`검색: ${query}`, () => {
    const sections = topSections(query);
    assert.ok(sections.some((s) => expected.test(s)), `상위 6개: \n${sections.join('\n')}`);
  });
}

test('한글은 두 글자씩, 숫자의 천 단위 쉼표는 없앤다', () => {
  assert.deepEqual(tokenize('주차요금 130,000원 M32'), ['주차', '차요', '요금', '130000', '원', 'm32']);
  // 자주 쓰는 끝말은 제외
  assert.ok(!tokenize('가능한가요').includes('가요'));
});

test('RRF: 두 목록에 모두 있는 항목이 위로 온다', () => {
  const fused = fuseRankings([
    [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
    [{ id: 'c' }, { id: 'a' }],
  ]);
  assert.deepEqual(fused.map((x) => x.id), ['a', 'c', 'b']);
});

test('후속 질문은 직전 사용자 질문을 덧붙여 찾는다', () => {
  const q = buildSearchQueries('성수기는요?', [
    { role: 'user', content: '토요일 공연 요금 알려주세요' },
    { role: 'assistant', content: '...' },
  ]);
  assert.match(q.lexical, /토요일 공연 요금/);
  assert.equal(q.vector, '토요일 공연 요금 알려주세요\n성수기는요?');
  const hits = lexicalSearch(kb.lexicalIndex, q.lexical, 6).map((h) => h.id);
  assert.ok(hits.some((id) => id.startsWith('kb-04-pricing#성수기')), hits.join(', '));
});
