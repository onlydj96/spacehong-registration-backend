#!/usr/bin/env node
/**
 * 지식 문서 → 임베딩 → Supabase(kb_chunks) 적재
 *
 * 사용법 (백엔드 폴더에서):
 *   npm run kb:ingest              바뀐 조각만 임베딩하고, 문서에서 사라진 조각은 지운다
 *   npm run kb:ingest -- --dry-run 무엇이 바뀌는지만 보여 준다 (API·DB 쓰기 없음)
 *   npm run kb:ingest -- --force   전부 다시 임베딩한다 (임베딩 모델을 바꿨을 때)
 *
 * 필요한 환경변수 (.env): SUPABASE_URL, SUPABASE_SERVICE_KEY, VOYAGE_API_KEY(또는 OPENAI_API_KEY)
 * 먼저 supabase/chatbot.sql 을 Supabase SQL Editor 에서 실행해 테이블을 만들어 둔다.
 */
import 'dotenv/config';
import { createClient } from '@supabase/supabase-js';
import { loadKnowledgeBase, DEFAULT_KNOWLEDGE_DIR } from '../src/services/chat/knowledgeBase.js';
import { getEmbeddingConfig } from '../src/services/chat/config.js';
import { embedTexts } from '../src/services/chat/embeddings.js';
import { planSync, toRow } from '../src/services/chat/kbSync.js';

const args = new Set(process.argv.slice(2));
const dryRun = args.has('--dry-run');
const force = args.has('--force');

function fail(message) {
  console.error(`\n✖ ${message}\n`);
  process.exit(1);
}

const kb = loadKnowledgeBase(process.env.CHAT_KNOWLEDGE_DIR || DEFAULT_KNOWLEDGE_DIR);
console.log(`지식 문서 ${kb.docs.length}개 → 검색 조각 ${kb.chunks.length}개 (고정 문서는 시스템 프롬프트로만 사용)`);
if (kb.skipped.length) console.log(`제외(검수 전·폐기): ${kb.skipped.join(', ')}`);

const embedding = getEmbeddingConfig();
if (!embedding) fail('임베딩 API 키가 없습니다. .env 에 VOYAGE_API_KEY(권장) 또는 OPENAI_API_KEY 를 넣어 주세요.');
if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) fail('SUPABASE_URL / SUPABASE_SERVICE_KEY 가 필요합니다.');

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);

const { data: existingRows, error: readError } = await supabase
  .from('kb_chunks')
  .select('id, content_hash, embedding_model');
if (readError) fail(`kb_chunks 를 읽지 못했습니다: ${readError.message}\n  supabase/chatbot.sql 을 먼저 실행했는지 확인하세요.`);

const plan = planSync(existingRows, kb.chunks, embedding.label, { force });
console.log(`임베딩 모델: ${embedding.label}`);
console.log(`새로 임베딩 ${plan.toEmbed.length}개 · 그대로 ${plan.unchanged}개 · 삭제 ${plan.toDelete.length}개`);
for (const chunk of plan.toEmbed.slice(0, 20)) console.log(`  + ${chunk.id}`);
if (plan.toEmbed.length > 20) console.log(`  … 외 ${plan.toEmbed.length - 20}개`);
for (const id of plan.toDelete) console.log(`  - ${id}`);

if (dryRun) {
  console.log('\n--dry-run: 아무것도 바꾸지 않았습니다.');
  process.exit(0);
}

if (plan.toEmbed.length > 0) {
  const vectors = await embedTexts(plan.toEmbed.map((c) => c.embedText), {
    inputType: 'document',
    timeoutMs: 60_000,
    config: embedding,
  });
  const rows = plan.toEmbed.map((chunk, i) => toRow(chunk, vectors[i], embedding.label));
  for (let i = 0; i < rows.length; i += 50) {
    const { error } = await supabase.from('kb_chunks').upsert(rows.slice(i, i + 50), { onConflict: 'id' });
    if (error) fail(`kb_chunks 저장 실패: ${error.message}`);
  }
}

if (plan.toDelete.length > 0) {
  const { error } = await supabase.from('kb_chunks').delete().in('id', plan.toDelete);
  if (error) fail(`kb_chunks 삭제 실패: ${error.message}`);
}

console.log('\n✔ 완료');
