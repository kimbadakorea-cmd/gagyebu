# 우리집 가계부

가족이 함께 쓰는 모바일 가계부입니다. Cloudflare Workers + D1 에서 돌아갑니다.

- 화면: `public/`
- 서버: `server/worker.js`, `server/push.js` (알림), `schema.sql` (데이터베이스 구조)
- 설정: `wrangler.jsonc`. `main` 에 올리면 Cloudflare 가 자동으로 배포합니다.

가계부 내역과 비밀 키는 이 저장소에 없습니다.
