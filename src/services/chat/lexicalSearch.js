/**
 * 키워드 검색 — 한글은 두 글자씩(2-gram), 영문·숫자는 단어 단위로 자른 뒤 BM25 로 점수를 매긴다.
 *
 * 한국어는 조사가 붙어 단어가 바뀌므로("주차는", "주차가") 띄어쓰기 단위 검색은 잘 맞지 않는다.
 * 두 글자 단위로 자르면 "주차"가 어느 형태에서도 일치한다. 벡터 검색(임베딩)이 없거나 실패해도
 * 이것만으로 답변 근거를 찾을 수 있고, "M32", "P16" 같은 장비명 일치를 보완한다.
 */

/** 질문 끝말·자주 쓰는 표현에서 나오는 2-gram — 어느 문서에나 있어 검색에 도움이 안 된다 */
const STOP_GRAMS = new Set([
  '나요', '있나', '하나', '되나', '인가', '가요', '어요', '해요', '세요', '주세', '니다', '습니',
  '있어', '수있', '할수', '어떻', '떻게', '뭐예', '예요', '에요', '이에', '건가', '는지', '은지',
]);

const K1 = 1.2;
const B = 0.75;

/**
 * @param {string} text
 * @returns {string[]} 토큰 목록 (중복 포함)
 */
export function tokenize(text) {
  const norm = String(text || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/(\d),(?=\d{3})/g, '$1'); // 130,000 → 130000
  const tokens = [];
  for (const m of norm.matchAll(/[가-힣]+|[a-z0-9]+/g)) {
    const word = m[0];
    if (/^[가-힣]+$/.test(word)) {
      if (word.length === 1) {
        tokens.push(word);
        continue;
      }
      for (let i = 0; i < word.length - 1; i++) {
        const gram = word.slice(i, i + 2);
        if (!STOP_GRAMS.has(gram)) tokens.push(gram);
      }
    } else {
      tokens.push(word);
    }
  }
  return tokens;
}

/**
 * @param {Array<{id: string, indexText: string}>} chunks
 */
export function buildLexicalIndex(chunks) {
  const docs = chunks.map((chunk) => {
    const tf = new Map();
    const tokens = tokenize(chunk.indexText);
    for (const t of tokens) tf.set(t, (tf.get(t) || 0) + 1);
    return { id: chunk.id, tf, length: tokens.length };
  });
  const df = new Map();
  for (const d of docs) for (const t of d.tf.keys()) df.set(t, (df.get(t) || 0) + 1);
  const avgLength = docs.reduce((sum, d) => sum + d.length, 0) / Math.max(docs.length, 1);
  return { docs, df, avgLength, size: docs.length };
}

function idf(index, term) {
  const n = index.df.get(term) || 0;
  return Math.log(1 + (index.size - n + 0.5) / (n + 0.5));
}

/**
 * @returns {Array<{id: string, score: number}>} 점수 높은 순, 0점 제외
 */
export function lexicalSearch(index, query, limit = 10) {
  const terms = [...new Set(tokenize(query))];
  if (terms.length === 0) return [];
  const scored = [];
  for (const d of index.docs) {
    let score = 0;
    for (const term of terms) {
      const f = d.tf.get(term);
      if (!f) continue;
      const norm = f + K1 * (1 - B + B * (d.length / index.avgLength));
      score += idf(index, term) * ((f * (K1 + 1)) / norm);
    }
    if (score > 0) scored.push({ id: d.id, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit);
}
