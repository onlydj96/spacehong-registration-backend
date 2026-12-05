/**
 * 지식 조각 ↔ Supabase(kb_chunks) 동기화 계획 — 무엇을 새로 임베딩하고 무엇을 지울지 계산한다
 * (실행은 scripts/kb-ingest.mjs)
 */

/**
 * @param {Array<{id: string, content_hash: string, embedding_model: string}>} existingRows DB 의 현재 행
 * @param {Array<{id: string, contentHash: string}>} chunks 현재 문서에서 만든 조각
 * @param {string} modelLabel 이번에 쓸 임베딩 모델 ('openai:text-embedding-3-large:1024')
 * @param {{ force?: boolean }} [options] force 면 전부 다시 임베딩
 * @returns {{ toEmbed: object[], unchanged: number, toDelete: string[] }}
 */
export function planSync(existingRows, chunks, modelLabel, { force = false } = {}) {
  const existing = new Map(existingRows.map((row) => [row.id, row]));
  const current = new Set(chunks.map((c) => c.id));

  const toEmbed = [];
  let unchanged = 0;
  for (const chunk of chunks) {
    const row = existing.get(chunk.id);
    const same = row && row.content_hash === chunk.contentHash && row.embedding_model === modelLabel;
    if (same && !force) unchanged += 1;
    else toEmbed.push(chunk);
  }
  const toDelete = existingRows.map((row) => row.id).filter((id) => !current.has(id));
  return { toEmbed, unchanged, toDelete };
}

/** kb_chunks 에 넣을 행 */
export function toRow(chunk, embedding, modelLabel) {
  return {
    id: chunk.id,
    doc_id: chunk.docId,
    doc_title: chunk.docTitle,
    section: chunk.section,
    url: chunk.url,
    content_hash: chunk.contentHash,
    embedding_model: modelLabel,
    embedding,
    updated_at: new Date().toISOString(),
  };
}
