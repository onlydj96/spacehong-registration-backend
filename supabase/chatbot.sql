-- =====================================================================
-- 스페이스홍 RAG 챗봇 — 벡터 저장소(pgvector) + 대화 로그
-- Supabase SQL Editor 에서 한 번 실행한다. 다시 실행해도 안전하다 (if not exists / or replace).
--
-- 보안: 프론트 번들에 anon key 가 공개되어 있으므로 두 테이블 모두 RLS 를 켜고 정책을 만들지 않는다.
--       → anon/authenticated 는 읽기·쓰기 불가, 백엔드(service_role)만 접근한다.
-- 벡터 차원 1024 는 백엔드 src/services/chat/config.js 의 EMBEDDING_DIM 과 같아야 한다.
-- =====================================================================

create schema if not exists extensions;
create extension if not exists vector with schema extensions;

-- ---------------------------------------------------------------------
-- 1) 지식 조각 벡터 — 본문은 백엔드 저장소 knowledge/*.md 에 있고, 여기에는 id 와 벡터만 둔다
--    채우기: 백엔드에서 `npm run kb:ingest`
-- ---------------------------------------------------------------------
create table if not exists public.kb_chunks (
  id              text primary key,              -- 'kb-04-pricing#일반기-1-9월-시간당-요금'
  doc_id          text not null,
  doc_title       text not null,
  section         text not null,
  url             text,
  content_hash    text not null,                 -- 본문이 바뀌면 다시 임베딩
  embedding_model text not null,                 -- 'openai:text-embedding-3-large:1024' — 다른 모델 벡터와 섞지 않는다
  embedding       extensions.vector(1024) not null,
  updated_at      timestamptz not null default now()
);

alter table public.kb_chunks enable row level security;

-- 조각이 수백 개 수준이라 인덱스 없이 전체 비교로 충분하다.
-- 수천 개 이상으로 늘면 아래 HNSW 인덱스를 추가한다.
-- create index if not exists kb_chunks_embedding_idx on public.kb_chunks
--   using hnsw (embedding extensions.vector_cosine_ops);

-- 질문 벡터와 가까운 조각 id (코사인 유사도 높은 순)
create or replace function public.match_kb_chunks(
  query_embedding   extensions.vector(1024),
  match_count       int default 20,
  p_embedding_model text default null
)
returns table (id text, similarity double precision)
language sql
stable
set search_path = public, extensions
as $$
  select c.id, 1 - (c.embedding <=> query_embedding) as similarity
  from public.kb_chunks c
  where p_embedding_model is null or c.embedding_model = p_embedding_model
  order by c.embedding <=> query_embedding
  limit least(greatest(match_count, 1), 50);
$$;

revoke all on function public.match_kb_chunks(extensions.vector, int, text) from public;
revoke all on function public.match_kb_chunks(extensions.vector, int, text) from anon, authenticated;
grant execute on function public.match_kb_chunks(extensions.vector, int, text) to service_role;

-- ---------------------------------------------------------------------
-- 2) 대화 로그 — 질문은 저장 전에 전화번호·이메일·계좌번호를 가린다 (백엔드 chatLog.js)
-- ---------------------------------------------------------------------
create table if not exists public.chat_messages (
  id                    uuid primary key,
  session_id            text not null,
  created_at            timestamptz not null default now(),
  lang                  text,
  page                  text,
  question              text not null,
  answer                text,
  chunk_ids             text[],
  retrieval             text,                   -- 'hybrid' | 'lexical'
  model                 text,
  stop_reason           text,
  input_tokens          integer,
  output_tokens         integer,
  cache_read_tokens     integer,
  cache_creation_tokens integer,
  latency_ms            integer,
  error                 text,
  feedback              smallint check (feedback in (-1, 1)),
  feedback_at           timestamptz
);

create index if not exists chat_messages_created_at_idx on public.chat_messages (created_at desc);
create index if not exists chat_messages_session_idx on public.chat_messages (session_id);

alter table public.chat_messages enable row level security;

-- ---------------------------------------------------------------------
-- 보존 기간 (권장 90일) — 필요할 때 수동 실행하거나 pg_cron 으로 예약한다
-- delete from public.chat_messages where created_at < now() - interval '90 days';
--
-- 자주 보는 조회
-- 최근 질문:      select created_at, question, answer, feedback from public.chat_messages order by created_at desc limit 50;
-- 👎 받은 답변:   select created_at, question, answer from public.chat_messages where feedback = -1 order by created_at desc;
-- 일별 토큰:      select created_at::date, count(*), sum(input_tokens), sum(output_tokens), sum(cache_read_tokens)
--                 from public.chat_messages group by 1 order by 1 desc;
-- ---------------------------------------------------------------------
