#!/usr/bin/env node
/**
 * 챗봇 평가 — tests/eval/questions.json 의 질문을 실제 OpenAI API 로 검색·답변하고 결과를 남긴다
 *
 * 사용법 (백엔드 폴더에서, .env 에 OPENAI_API_KEY 필요):
 *   npm run chat:eval                                   검색 + 답변 (현재 설정)
 *   npm run chat:eval -- --retrieval-only               검색만 (답변 생성 없음, 비용 거의 없음)
 *   npm run chat:eval -- --no-vector                    벡터 없이 키워드 검색만
 *   npm run chat:eval -- --embedding text-embedding-3-small --effort none --only E1,E26 --out eval.json
 *
 * - 벡터 검색은 Supabase 대신 메모리에서 한다. 실행할 때 모든 조각을 같은 모델·차원으로 임베딩해 두고
 *   내적(정규화된 벡터라 코사인 유사도)으로 찾으므로, 운영 RPC(match_kb_chunks)와 순위가 같다.
 * - 질문의 날짜 표현("12월 26일 토요일")은 2026-12-04(금) 기준이라 오늘 날짜를 그날로 고정한다 (--today).
 * - 자동 검사는 숫자·금지 표현·서식 같은 기계적인 기준만 본다. 답변의 질은 결과 파일을 보고 따로 판단한다.
 */
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_QUESTIONS = path.resolve(HERE, '../tests/eval/questions.json');

const { values: opts } = parseArgs({
  options: {
    questions: { type: 'string', default: DEFAULT_QUESTIONS },
    only: { type: 'string' },
    model: { type: 'string' },
    effort: { type: 'string' },
    embedding: { type: 'string' },
    'no-vector': { type: 'boolean', default: false },
    'retrieval-only': { type: 'boolean', default: false },
    'top-k': { type: 'string' },
    concurrency: { type: 'string', default: '4' },
    today: { type: 'string', default: '2026-12-04' },
    out: { type: 'string' },
    label: { type: 'string' },
  },
});

// 설정 모듈은 환경변수를 요청 때마다 읽으므로, 불러오기 전에 옵션을 환경변수로 옮긴다
if (opts.model) process.env.OPENAI_MODEL = opts.model;
if (opts.effort !== undefined) process.env.OPENAI_REASONING_EFFORT = opts.effort;
if (opts.embedding) process.env.OPENAI_EMBEDDING_MODEL = opts.embedding;
if (opts['no-vector']) process.env.CHAT_VECTOR_SEARCH = 'false';
if (opts['top-k']) process.env.CHAT_TOP_K = opts['top-k'];
process.env.LOG_LEVEL ??= 'warn';

const { getChatConfig, getEmbeddingConfig } = await import('../src/services/chat/config.js');
const { getKnowledgeBase } = await import('../src/services/chat/knowledgeBase.js');
const { retrieveChunks, CANDIDATES } = await import('../src/services/chat/retriever.js');
const { embedTexts } = await import('../src/services/chat/embeddings.js');
const { buildMessages, attributeSources } = await import('../src/services/chat/prompt.js');
const { buildRequest, openAnswerStream, toStopReason } = await import('../src/services/chat/llm.js');
const { maskPersonalInfo } = await import('../src/services/chat/chatLog.js');

if (!process.env.OPENAI_API_KEY && !(opts['retrieval-only'] && opts['no-vector'])) {
  console.error('OPENAI_API_KEY 가 필요합니다 (.env 또는 node --env-file=경로).');
  process.exit(1);
}

const config = getChatConfig();
const embeddingConfig = getEmbeddingConfig();
const kb = getKnowledgeBase();
const now = new Date(`${opts.today}T12:00:00+09:00`);
if (Number.isNaN(now.getTime())) {
  console.error(`--today 형식이 잘못되었습니다: ${opts.today} (YYYY-MM-DD)`);
  process.exit(1);
}

let questions = JSON.parse(fs.readFileSync(opts.questions, 'utf8'));
if (opts.only) {
  const wanted = new Set(opts.only.split(',').map((s) => s.trim()));
  questions = questions.filter((q) => wanted.has(q.id));
}

// ── 메모리 벡터 검색 ────────────────────────────────────────────
let vectorSearch;
if (embeddingConfig) {
  const t0 = performance.now();
  const vectors = await embedTexts(kb.chunks.map((c) => c.embedText), { timeoutMs: 60_000, config: embeddingConfig });
  const index = kb.chunks.map((c, i) => ({ id: c.id, vector: vectors[i] }));
  console.log(`조각 ${index.length}개 임베딩 (${embeddingConfig.label}) ${Math.round(performance.now() - t0)}ms`);
  vectorSearch = async (text, cfg) => {
    const [q] = await embedTexts([text], { timeoutMs: 15_000, config: cfg });
    return index
      .map((row) => ({ id: row.id, similarity: row.vector.reduce((sum, v, i) => sum + v * q[i], 0) }))
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, CANDIDATES);
  };
}

// ── 자동 검사 ─────────────────────────────────────────────────
const toRegex = (pattern) => new RegExp(pattern, 'i');

/** 답변에 쓸 수 있는 링크 주소 (prompt.js 규칙과 같게) */
const ALLOWED_HOSTS = new Set(['space-hong.com', 'www.space-hong.com', 'map.naver.com']);

function checkAnswer(q, answer) {
  const failures = [];
  for (const pattern of q.must || []) if (!toRegex(pattern).test(answer)) failures.push(`must: ${pattern}`);
  for (const pattern of q.mustNot || []) if (toRegex(pattern).test(answer)) failures.push(`mustNot: ${pattern}`);
  if (/^\s{0,3}#{1,6}\s/m.test(answer)) failures.push('format: 제목(#)');
  if (/^\s*\|.*\|\s*$/m.test(answer)) failures.push('format: 표');
  if (/```/.test(answer)) failures.push('format: 코드 블록');
  if (/\[\d+\]/.test(answer)) failures.push('format: [n] 출처 표시');
  if (/\]\(https?:/.test(answer)) failures.push('format: [글자](주소) 링크');
  // 주소 뒤에 붙은 한글 조사·문장부호("…/rental에서", "….com.")는 주소로 보지 않는다
  for (const raw of answer.match(/https?:\/\/[A-Za-z0-9.-]+(?:[/?#][\x21-\x7e]*)?/g) || []) {
    const url = raw.replace(/[.,;:!?)\]'"]+$/, '');
    let host = '';
    try {
      host = new URL(url).hostname;
    } catch {
      // 잘못된 주소
    }
    if (!url.startsWith('https://') || !ALLOWED_HOSTS.has(host)) failures.push(`link: ${url}`);
  }
  if (q.lang === 'en') {
    const hangul = (answer.match(/[가-힣]/g) || []).length;
    if (hangul / Math.max(answer.length, 1) > 0.05) failures.push('lang: 영어 질문에 한국어 답변');
  }
  return failures;
}

// ── 질문 하나 실행 ─────────────────────────────────────────────
async function runOne(q) {
  const history = q.history || [];
  const lang = q.lang === 'en' ? 'en' : 'ko';
  const result = { id: q.id, question: q.question, lang, history, note: q.note, expectDocs: q.expectDocs || [] };

  const t0 = performance.now();
  // 서버와 같게: OpenAI 로 보내는 글은 개인정보를 가린다
  const message = maskPersonalInfo(q.question);
  const modelHistory = history.map((m) => ({ role: m.role, content: maskPersonalInfo(m.content) }));
  const { chunks, mode, vectorError, vectorScores } = await retrieveChunks({ message, history: modelHistory, topK: config.topK, vectorSearch });
  result.retrieval = {
    mode,
    vectorError,
    ms: Math.round(performance.now() - t0),
    chunkIds: chunks.map((c) => c.id),
  };
  const docIds = chunks.map((c) => c.docId);
  if (result.expectDocs.length) {
    const ranks = result.expectDocs.map((d) => docIds.indexOf(d)).filter((r) => r >= 0);
    result.retrieval.hit = ranks.length > 0;
    result.retrieval.firstExpectedRank = ranks.length ? Math.min(...ranks) + 1 : null;
  }
  if (opts['retrieval-only']) return result;

  const request = buildRequest({
    messages: buildMessages({ message, history: modelHistory, chunks, lang, pinnedText: kb.pinnedText, now }),
    config,
    sessionId: `eval-${q.id}`,
  });
  const started = performance.now();
  let firstTokenMs = null;
  let answer = '';
  let finishReason = null;
  let refused = false;
  let usage = null;
  let model = config.model;
  try {
    const stream = await openAnswerStream(request);
    for await (const chunk of stream) {
      if (chunk.model) model = chunk.model;
      if (chunk.usage) usage = chunk.usage;
      const choice = chunk.choices?.[0];
      if (!choice) continue;
      if (choice.delta?.refusal) refused = true;
      if (choice.delta?.content) {
        firstTokenMs ??= Math.round(performance.now() - started);
        answer += choice.delta.content;
      }
      if (choice.finish_reason) finishReason = choice.finish_reason;
    }
  } catch (err) {
    result.error = `${err?.status ?? ''} ${err?.message ?? err}`.trim();
    return result;
  }

  Object.assign(result, {
    answer,
    model,
    stopReason: toStopReason(finishReason, refused),
    finishReason,
    firstTokenMs,
    totalMs: Math.round(performance.now() - started),
    usage: usage && {
      prompt: usage.prompt_tokens,
      cached: usage.prompt_tokens_details?.cached_tokens ?? 0,
      completion: usage.completion_tokens,
      reasoning: usage.completion_tokens_details?.reasoning_tokens ?? 0,
    },
    sources: refused
      ? []
      : attributeSources(answer, chunks, { index: kb.lexicalIndex, vectorScores: modelHistory.length ? undefined : vectorScores }).map((s) => s.url),
    failures: checkAnswer(q, answer),
  });
  return result;
}

async function runAll(items, limit) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await runOne(items[i]);
      const r = results[i];
      const status = r.error
        ? `오류 ${r.error}`
        : opts['retrieval-only']
          ? `검색 ${r.retrieval.hit === undefined ? '-' : r.retrieval.hit ? `적중(${r.retrieval.firstExpectedRank})` : '빗나감'}`
          : `${r.failures.length ? `✖ ${r.failures.join(' | ')}` : '✔'} ${r.firstTokenMs}ms/${r.totalMs}ms`;
      console.log(`${r.id.padEnd(4)} ${status}`);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

// ── 실행 ─────────────────────────────────────────────────────
// 첫 요청이 캐시를 만들고 나머지가 그 캐시를 읽도록 하나를 먼저 보낸다
const concurrency = Math.max(1, Number.parseInt(opts.concurrency, 10) || 4);
const results = [];
if (!opts['retrieval-only'] && questions.length > 1) results.push(...(await runAll(questions.slice(0, 1), 1)));
results.push(...(await runAll(opts['retrieval-only'] || questions.length <= 1 ? questions : questions.slice(1), concurrency)));

const percentile = (values, p) => {
  const sorted = values.filter((v) => typeof v === 'number').sort((a, b) => a - b);
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
};
const withExpected = results.filter((r) => r.retrieval.hit !== undefined);
const answered = results.filter((r) => r.answer !== undefined);
const summary = {
  label: opts.label || null,
  model: config.model,
  reasoningEffort: config.reasoningEffort,
  embedding: embeddingConfig?.label || 'none (lexical)',
  topK: config.topK,
  today: opts.today,
  questions: results.length,
  retrievalHitRate: withExpected.length ? `${withExpected.filter((r) => r.retrieval.hit).length}/${withExpected.length}` : null,
  retrievalMisses: withExpected.filter((r) => !r.retrieval.hit).map((r) => r.id),
};
if (!opts['retrieval-only']) {
  Object.assign(summary, {
    errors: results.filter((r) => r.error).map((r) => `${r.id}: ${r.error}`),
    autoCheckPass: `${answered.filter((r) => r.failures.length === 0).length}/${answered.length}`,
    autoCheckFailures: answered.filter((r) => r.failures.length).map((r) => `${r.id}: ${r.failures.join(' | ')}`),
    stopReasons: answered.reduce((acc, r) => ({ ...acc, [r.stopReason]: (acc[r.stopReason] || 0) + 1 }), {}),
    firstTokenMs: { p50: percentile(answered.map((r) => r.firstTokenMs), 50), p90: percentile(answered.map((r) => r.firstTokenMs), 90) },
    totalMs: { p50: percentile(answered.map((r) => r.totalMs), 50), p90: percentile(answered.map((r) => r.totalMs), 90) },
    tokens: {
      promptAvg: Math.round(answered.reduce((s, r) => s + (r.usage?.prompt || 0), 0) / Math.max(answered.length, 1)),
      completionAvg: Math.round(answered.reduce((s, r) => s + (r.usage?.completion || 0), 0) / Math.max(answered.length, 1)),
      reasoningAvg: Math.round(answered.reduce((s, r) => s + (r.usage?.reasoning || 0), 0) / Math.max(answered.length, 1)),
      cacheHitRequests: `${answered.filter((r) => (r.usage?.cached || 0) > 0).length}/${answered.length}`,
      cachedAvg: Math.round(answered.reduce((s, r) => s + (r.usage?.cached || 0), 0) / Math.max(answered.length, 1)),
    },
  });
}

console.log(`\n${JSON.stringify(summary, null, 2)}`);
if (opts.out) {
  fs.writeFileSync(opts.out, JSON.stringify({ summary, results }, null, 2));
  console.log(`결과: ${opts.out}`);
}
