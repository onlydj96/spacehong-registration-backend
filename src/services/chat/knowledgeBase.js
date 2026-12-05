/**
 * 지식 문서(knowledge/*.md) 로더 — 챗봇이 답변 근거로 쓰는 본문의 단일 출처
 *
 * 문서 규칙 (knowledge/README.md)
 *  - 파일 이름: 두자리번호_주제.md, 맨 위 YAML frontmatter (id, title, url, status, pinned …)
 *  - H2(##) 하나 = 검색 조각(청크) 하나. H1 과 첫 H2 사이의 머리말은 "개요" 조각이 된다
 *  - "**관련 질문:** …" 줄은 검색에만 쓰고 답변 모델(OpenAI)에는 보내지 않는다
 *  - HTML 주석(<!-- -->)은 편집자 메모 — 검색·답변 어디에도 쓰지 않는다
 *  - pinned: true 문서는 검색하지 않고 시스템 프롬프트에 항상 넣는다 (00_핵심요약.md)
 *  - status 가 verified 가 아니면(needs_review, deprecated) 넣지 않는다
 *
 * 본문은 서버가 이 파일들에서 직접 읽는다. Supabase(kb_chunks)에는 같은 조각의 벡터만 저장한다
 * (scripts/kb-ingest.mjs) — 문서를 고쳐 배포하면 본문은 즉시 바뀌고, 벡터는 인제스트 때 갱신된다.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { buildLexicalIndex } from './lexicalSearch.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_KNOWLEDGE_DIR = path.resolve(HERE, '../../../knowledge');

const DOC_FILE = /^\d{2}_.+\.md$/;
const RELATED_LINE = /^\*\*관련 질문:\*\*\s*(.*)$/;
const ACTIVE_STATUSES = new Set(['verified']);

/** 'Q. 예약 확정은 언제 되나요?' → 'q-예약-확정은-언제-되나요' */
function slugify(text) {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^0-9a-z가-힣\s-]/g, ' ')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 80) || 'section';
}

function hash(text) {
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
}

function stripComments(text) {
  return text.replace(/<!--[\s\S]*?-->/g, '');
}

/** 앞뒤 빈 줄 제거 + 3줄 이상 빈 줄을 하나로 */
function tidy(text) {
  return text.replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * 마크다운 문서 하나를 frontmatter / 제목 / 머리말 / H2 섹션으로 나눈다
 * @returns {{ meta: object, title: string, preamble: string, sections: Array<{heading: string, body: string}> }}
 */
export function parseDocument(raw, fileName = '(unknown)') {
  const text = raw.replace(/\r\n?/g, '\n').replace(/^﻿/, '');
  const fm = text.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!fm) throw new Error(`[knowledge] ${fileName}: frontmatter(---)가 없습니다.`);

  let meta;
  try {
    meta = YAML.parse(fm[1]) || {};
  } catch (err) {
    throw new Error(`[knowledge] ${fileName}: frontmatter YAML 오류 — ${err.message}`);
  }
  for (const key of ['id', 'title', 'url']) {
    if (!meta[key]) throw new Error(`[knowledge] ${fileName}: frontmatter에 ${key}가 없습니다.`);
  }

  const body = stripComments(text.slice(fm[0].length));
  const lines = body.split('\n');
  // 화면·인용에 쓰는 제목은 frontmatter title (본문 H1 은 사람이 읽기 위한 제목)
  const title = String(meta.title);
  const preambleLines = [];
  const sections = [];
  let current = null;

  for (const line of lines) {
    const h2 = line.match(/^##\s+(.+?)\s*$/);
    if (h2) {
      current = { heading: h2[1], lines: [] };
      sections.push(current);
      continue;
    }
    if (!current && /^#\s+/.test(line)) continue; // H1
    if (current) current.lines.push(line);
    else preambleLines.push(line);
  }

  return {
    meta,
    title,
    preamble: tidy(preambleLines.join('\n')),
    sections: sections.map((s) => ({ heading: s.heading, body: tidy(s.lines.join('\n')) })),
  };
}

/** 섹션 본문에서 "**관련 질문:**" 줄을 떼어 낸다 */
function splitRelated(body) {
  const kept = [];
  const related = [];
  for (const line of body.split('\n')) {
    const m = line.match(RELATED_LINE);
    if (m) related.push(m[1].trim());
    else kept.push(line);
  }
  return { text: tidy(kept.join('\n')), related: related.join(' / ') };
}

/** 머리말의 인용 기호(>)를 떼어 일반 문장으로 */
function unquote(text) {
  return tidy(text.split('\n').map((l) => l.replace(/^>\s?/, '')).join('\n'));
}

/**
 * 문서 하나 → 검색 조각 목록
 * 조각마다 답변 모델에 보낼 본문(text), 검색용 본문(indexText), 임베딩용 본문(embedText)을 따로 둔다.
 */
export function buildChunks(doc) {
  const { meta, title } = doc;
  const venueTypes = Array.isArray(meta.venue_types) ? meta.venue_types : [];
  const raw = [];
  const preamble = unquote(doc.preamble);
  if (preamble.length >= 20) raw.push({ heading: '개요', body: preamble });
  raw.push(...doc.sections);

  const usedSlugs = new Set();
  return raw
    .map(({ heading, body }) => {
      const { text, related } = splitRelated(body);
      if (!text) return null;
      let slug = slugify(heading);
      for (let i = 2; usedSlugs.has(slug); i++) slug = `${slugify(heading)}-${i}`;
      usedSlugs.add(slug);

      const embedText = `${title} › ${heading}\n\n${text}${related ? `\n\n관련 질문: ${related}` : ''}`;
      return {
        id: `${meta.id}#${slug}`,
        docId: meta.id,
        docTitle: title,
        url: meta.url,
        category: meta.category || '',
        venueTypes,
        section: heading,
        text,
        related,
        // 섹션 제목을 두 번 넣어 제목 일치에 가중치를 준다
        indexText: `${heading}\n${heading}\n${title}\n${text}\n${related}`,
        embedText,
        contentHash: hash(embedText),
      };
    })
    .filter(Boolean);
}

/** pinned 문서 → 시스템 프롬프트에 넣을 본문 (머리말 제외, 섹션 제목 유지, 관련 질문 줄 제외) */
function buildPinnedText(doc) {
  return doc.sections
    .map(({ heading, body }) => {
      const { text } = splitRelated(body);
      return text ? `## ${heading}\n${text}` : '';
    })
    .filter(Boolean)
    .join('\n\n');
}

/**
 * knowledge 폴더 전체를 읽어 검색 색인까지 만든다
 * @returns {{ dir, docs, chunks, chunkById: Map, pinnedText: string, lexicalIndex, version: string, skipped: string[] }}
 */
export function loadKnowledgeBase(dir = DEFAULT_KNOWLEDGE_DIR) {
  const files = fs.readdirSync(dir).filter((f) => DOC_FILE.test(f)).sort();
  if (files.length === 0) throw new Error(`[knowledge] ${dir} 에 문서가 없습니다.`);

  const docs = [];
  const skipped = [];
  const ids = new Set();
  for (const file of files) {
    const doc = parseDocument(fs.readFileSync(path.join(dir, file), 'utf8'), file);
    if (ids.has(doc.meta.id)) throw new Error(`[knowledge] ${file}: 문서 id(${doc.meta.id})가 중복됩니다.`);
    ids.add(doc.meta.id);
    const status = doc.meta.status || 'verified';
    if (!ACTIVE_STATUSES.has(status)) {
      skipped.push(`${file} (status: ${status})`);
      continue;
    }
    docs.push({ ...doc, file });
  }

  const pinnedDocs = docs.filter((d) => d.meta.pinned === true);
  const searchDocs = docs.filter((d) => d.meta.pinned !== true);
  const chunks = searchDocs.flatMap((d) => buildChunks(d));
  const chunkById = new Map(chunks.map((c) => [c.id, c]));
  if (chunkById.size !== chunks.length) throw new Error('[knowledge] 조각 id가 중복됩니다.');

  const pinnedText = pinnedDocs.map(buildPinnedText).join('\n\n');
  const version = hash(pinnedText + chunks.map((c) => c.contentHash).join(''));

  return {
    dir,
    docs,
    chunks,
    chunkById,
    pinnedText,
    lexicalIndex: buildLexicalIndex(chunks),
    version,
    skipped,
  };
}

let cached = null;

/** 서버 수명 동안 한 번만 읽는다 (문서 수정은 재배포로 반영) */
export function getKnowledgeBase() {
  if (!cached) cached = loadKnowledgeBase(process.env.CHAT_KNOWLEDGE_DIR || DEFAULT_KNOWLEDGE_DIR);
  return cached;
}

/** 테스트용 — 다음 호출 때 다시 읽게 한다 */
export function resetKnowledgeBaseCache() {
  cached = null;
}
