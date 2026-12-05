# 챗봇 지식 문서

문의 페이지 챗봇(`POST /api/chat`)이 답변 근거로 쓰는 문서입니다. 서버가 이 폴더의 `두자리번호_주제.md` 파일을 직접 읽습니다.
문서를 고쳐 main 에 반영(배포)하면 답변 본문은 바로 바뀌고, 벡터 검색은 `npm run kb:ingest` 를 실행해야 갱신됩니다.

## 작성 규칙

- 맨 위 frontmatter: `id`(고정), `title`(화면 "참고" 링크 이름), `url`(근거 페이지), `status`
  - `status: verified` 만 챗봇에 들어갑니다. 검수 전이면 `needs_review`.
  - `pinned: true` 문서(00_핵심요약)는 검색하지 않고 매 질문마다 시스템 프롬프트에 들어갑니다. 짧게 유지합니다.
- `## 제목` 하나가 검색 조각 하나입니다. 조각만 읽어도 이해되게 주어를 생략하지 않습니다.
- `**관련 질문:** …` 줄은 검색에만 쓰이고 답변 모델(OpenAI)에는 전달되지 않습니다. 고객이 쓸 법한 말투로 3~5개.
- 편집자 메모는 HTML 주석(`<!-- … -->`)으로 씁니다. 챗봇에 전달되지 않습니다.
- 확정되지 않은 내용에는 "(운영자 확인 필요)"를 붙입니다. 챗봇이 단정하지 않습니다.

## 코드와 같이 고칠 곳

요금·옵션·환불·계약서처럼 사이트 코드에도 같은 값이 있는 내용은 함께 고칩니다.

| 코드(원본) | 문서 |
|---|---|
| 프론트 `utils/constants/rentalPricing.js` | 00, 04, 10, 11, 12, 14 |
| 프론트 `utils/constants/index.js` 옵션 / 백엔드 `utils/helpers.js` | 04, 05, 06, 10, 11, 12 |
| `refundPolicy.js` (프론트·백엔드 공용) | 07, 14, 15 |
| `rentalContracts.js` (프론트·백엔드 공용) | 14, 06, 08, 오퍼레이터 인원(00·01·04·05·12·15) |
| 프론트 `utils/constants/siteInfo.js` | 00, 01, 02 |

## 확인

```bash
npm test                         # 문서 읽기·검색 품질 테스트 포함
npm run kb:ingest -- --dry-run   # 무엇이 다시 임베딩되는지 확인
npm run kb:ingest                # 벡터 갱신 (OPENAI_API_KEY, SUPABASE_* 필요)
npm run chat:eval                # 평가 질문(tests/eval/questions.json)을 실제 API 로 답해 보고 자동 검사 (OPENAI_API_KEY 필요, 질문당 입력 약 3,800·출력 약 100 토큰)
npm run chat:eval -- --only E1,E26 --out eval.json   # 일부만, 답변 전문을 파일로
```

평가 결과의 `autoCheckFailures` 는 숫자·금지 표현·서식만 본 기계 검사입니다. 답변 전문(`--out`)을 직접 읽고 문서와 맞는지 확인합니다.
