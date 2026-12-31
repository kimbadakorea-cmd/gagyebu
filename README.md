# 우리집 가계부

가족이 함께 쓰는 모바일 가계부입니다. https://kimbadakorea-cmd.github.io/gagyebu/

- 화면: `index.html`, `sw.js`, `manifest.webmanifest` (GitHub Pages)
- 서버: `server/index.ts` (Supabase Edge Function `api`), `server/schema.sql`, `server/cron.sql`

가계부 내역과 비밀 키는 이 저장소에 없습니다. 모두 Supabase에만 저장됩니다.
