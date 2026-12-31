// 우리집 가계부 서버. 로그인 대신 기기마다 발급한 긴 토큰으로 확인하므로 verify_jwt 를 끄고 여기서 직접 검사한다.
import postgres from "npm:postgres@3.4.5";
import webpush from "npm:web-push@3.6.7";

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { max: 3, prepare: false, idle_timeout: 20 });
const ORIGIN = "https://kimbadakorea-cmd.github.io";
type J = Record<string, any>;
class Err extends Error { constructor(public code: string, msg: string, public status = 400) { super(msg); } }

const hex = (b: ArrayBuffer | Uint8Array) => [...new Uint8Array(b as ArrayBuffer)].map((x) => x.toString(16).padStart(2, "0")).join("");
const sha = async (s: string) => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
const rnd = (n: number) => hex(crypto.getRandomValues(new Uint8Array(n)));
const pick = (abc: string, n: number) => { let o = ""; while (o.length < n) { const b = crypto.getRandomValues(new Uint8Array(1))[0]; if (b < 256 - (256 % abc.length)) o += abc[b % abc.length]; } return o; };
const text = (v: unknown, max: number, what: string) => { const s = String(v ?? "").replace(/[\u0000-\u001f]/g, " ").trim(); if (!s) throw new Err("bad", what + "을 적어 주세요."); return s.slice(0, max); };
const won = (n: unknown) => Number(n || 0).toLocaleString("ko-KR") + "원";

/* 시도 횟수 제한: 4자리 코드를 찍어서 맞히지 못하게 한다. 전체 한도는 IP를 바꿔 가며 시도하는 경우를 막는다 */
async function limit(ip: string, kind: string, mine: number, all: number, mins: number) {
  await sql`delete from gb.tries where at < now() - interval '1 day'`;
  const [{ id }] = await sql`insert into gb.tries(ip,kind) values(${ip},${kind}) returning id`;
  const [c] = await sql`select count(*)::int as a, count(*) filter (where ip=${ip})::int as m from gb.tries where kind=${kind} and at > now() - make_interval(mins => ${mins})`;
  if (c.m > mine || c.a > all) throw new Err("limit", "너무 여러 번 시도했어요. 잠시 뒤 다시 해 주세요.", 429);
  return () => sql`delete from gb.tries where id=${id}`;
}
async function famBy(ip: string, raw: unknown) {
  const c = String(raw ?? "").toUpperCase().replace(/[^0-9A-Z]/g, "");
  const ok = await limit(ip, "code", 6, 40, 30);
  const [f] = c.length === 4
    ? await sql`select f.id, f.name from gb.code c join gb.fam f on f.id=c.fam where c.c=${c} and c.exp > now()`
    : c.length === 16 ? await sql`select id, name from gb.fam where rec=${await sha(c)}` : [];
  if (!f) throw new Err("code", "맞는 코드가 없어요. 코드는 만든 지 30분이 지나면 쓸 수 없어요.");
  await ok();
  return f;
}
async function auth(t: unknown) {
  const [m] = typeof t === "string" && t.length === 64
    ? await sql`select m.*, f.name as fname, f.v from gb.ses s join gb.mem m on m.id=s.mem join gb.fam f on f.id=m.fam where s.h=${await sha(t)} and m.active` : [];
  if (!m) throw new Err("out", "다시 들어와 주세요.", 401);
  return m;
}
const session = async (mem: string) => { const t = rnd(32); await sql`insert into gb.ses(h,mem) values(${await sha(t)},${mem})`; return t; };
const bump = async (fam: string) => Number((await sql`update gb.fam set v=v+1 where id=${fam} returning v`)[0].v);
const newMem = async (q: any, fam: string, name: string, joined: boolean, owner = false) => { const id = "m" + rnd(6); await q`insert into gb.mem(id,fam,name,joined,owner) values(${id},${fam},${name},${joined},${owner})`; return id; };

/* 알림 */
const PREF: J = { rec: true, sum: true, fix: true, big: true, month: true, hour: 21, lim: 100000 };
const prefs = (p: J): J => ({ ...PREF, ...p });
let keys: J | null = null;
async function vapid(): Promise<J> {
  if (keys) return keys;
  await sql`insert into gb.kv values('vapid', ${sql.json(webpush.generateVAPIDKeys())}) on conflict do nothing`;
  return keys = (await sql`select v from gb.kv where k='vapid'`)[0].v as J;
}
const HOSTS = /^(fcm\.googleapis\.com|[\w.-]+\.push\.apple\.com|[\w.-]+\.push\.services\.mozilla\.com|[\w.-]+\.notify\.windows\.com)$/;
async function push(mem: string, title: string, body: string, tag = "") {
  const subs = await sql`select ep, k from gb.sub where mem=${mem}`;
  const k = await vapid();
  const r = await Promise.all(subs.map(async (s) => {
    try {
      const d = webpush.generateRequestDetails({ endpoint: s.ep, keys: s.k }, JSON.stringify({ title, body, tag }), { vapidDetails: { subject: ORIGIN + "/gagyebu/", publicKey: k.publicKey, privateKey: k.privateKey }, TTL: 86400, urgency: "high" });
      const res = await fetch(d.endpoint, { method: "POST", headers: d.headers as any, body: d.body as any, signal: AbortSignal.timeout(10000) });
      await res.body?.cancel();
      if (res.status === 404 || res.status === 410) await sql`delete from gb.sub where ep=${s.ep}`;
      if (!res.ok) console.error("push", res.status, new URL(s.ep).host);
      return res.ok;
    } catch (e) { console.error("push", (e as Error).message); return false; }
  }));
  return r.filter(Boolean).length;
}
const later = (p: Promise<unknown>) => { const q = p.catch((e) => console.error(e)); (globalThis as any).EdgeRuntime?.waitUntil?.(q); };
async function tellOthers(me: J, title: string, body: string, amt = 0) {
  for (const m of await sql`select id, prefs from gb.mem where fam=${me.fam} and active and joined and id<>${me.id}`) {
    const p = prefs(m.prefs), big = p.big && amt >= p.lim;
    if (p.rec || big) await push(m.id, big ? "큰 금액 · " + title : title, body);
  }
}

/* 요약 계산: 화면과 같은 규칙으로 고정지출을 펼친다 */
const CAT: J = { food: "식비", cafe: "외식·카페", bus: "교통", home: "주거·관리", phone: "통신·구독", life: "생활용품", med: "의료", shop: "쇼핑", fun: "문화·여가", gift: "경조사", ins: "보험·금융", etc: "기타" };
const last = (m: string) => new Date(Date.UTC(+m.slice(0, 4), +m.slice(5), 0)).getUTCDate();
const addDay = (d: string, n: number) => new Date(Date.parse(d + "T00:00:00Z") + n * 864e5).toISOString().slice(0, 10);
const addMon = (m: string, n: number) => new Date(Date.UTC(+m.slice(0, 4), +m.slice(5) - 1 + n, 1)).toISOString().slice(0, 7);
async function month(fam: string, m: string): Promise<J[]> {
  const docs = await sql`select id, data from gb.doc where fam=${fam} and col=${"ledger/" + m + "/tx"}`;
  const out = docs.filter((d) => !d.data.skip).map((d) => d.data as J), has = new Set(docs.map((d) => d.id));
  for (const r of await sql`select id, data from gb.doc where fam=${fam} and col='fixed'`) {
    const x = r.data as J; if (has.has("fx-" + r.id) || (x.to && m >= x.to)) continue;
    const v = (x.vers || []).filter((v: J) => v.from <= m).sort((a: J, b: J) => a.from < b.from ? -1 : 1).pop();
    if (v) out.push({ ...v, memo: v.name, date: m + "-" + String(Math.min(v.day, last(m))).padStart(2, "0"), fixed: true });
  }
  for (const e of out) if (String(e.memo ?? "") === "") e.memo = null;
  return out;
}
export async function digest(mem: J, today: string, p: J): Promise<string[]> {
  const D = p.hour >= 12 ? today : addDay(today, -1), F = addDay(D, 1), lines: string[] = [];
  const names = Object.fromEntries((await sql`select id, name from gb.mem where fam=${mem.fam}`).map((r) => [r.id, r.name]));
  const [c] = await sql`select data from gb.doc where fam=${mem.fam} and col='conf' and id='home'`;
  const label = (id: string) => (c?.data?.out || []).find((x: J) => x.id === id)?.n || CAT[id] || "기타";
  const sum = (l: J[]) => l.reduce((s, e) => s + Number(e.amt || 0), 0);
  const by = (l: J[]) => { const g: J = {}; for (const e of l) g[e.who] = (g[e.who] || 0) + Number(e.amt || 0); return Object.entries(g).sort((a, b) => b[1] - a[1]).map(([w, n]) => `${names[w] || "?"} ${won(n)}`).join(", "); };
  const day = (await month(mem.fam, D.slice(0, 7))).filter((e) => e.type === "out" && e.date === D), when = p.hour >= 12 ? "오늘" : "어제";
  if (p.sum && day.length) lines.push(`${when} ${won(sum(day))} 썼어요. ${by(day)}`);
  if (p.big) { const b = day.filter((e) => Number(e.amt) >= p.lim); if (b.length) lines.push("큰 금액: " + b.slice(0, 3).map((e) => `${e.memo || label(e.cat)} ${won(e.amt)}`).join(", ")); }
  if (p.fix) { const f = (await month(mem.fam, F.slice(0, 7))).filter((e) => e.fixed && e.type === "out" && e.date === F); if (f.length) lines.push(`${p.hour >= 12 ? "내일" : "오늘"} 나갈 돈: ` + f.map((e) => `${e.memo} ${won(e.amt)}`).join(", ")); }
  if (p.month && today.endsWith("-01")) {
    const m1 = addMon(today.slice(0, 7), -1), o = (await month(mem.fam, m1)).filter((e) => e.type === "out"), t = sum(o), q = sum((await month(mem.fam, addMon(m1, -1))).filter((e) => e.type === "out"));
    if (t) { const g: J = {}; for (const e of o) g[e.cat] = (g[e.cat] || 0) + Number(e.amt); const top = Object.entries(g).sort((a, b) => b[1] - a[1])[0]; lines.push(`${+m1.slice(5)}월 결산 ${won(t)}${q ? ` (전달보다 ${won(Math.abs(t - q))} ${t > q ? "더" : "덜"})` : ""}. ${by(o)}. 가장 많이 쓴 곳은 ${label(top[0])}`); }
  }
  return lines;
}
async function cron() {
  const k = new Date(Date.now() + 9 * 36e5), today = k.toISOString().slice(0, 10), hour = k.getUTCHours(); let n = 0;
  for (const m of await sql`select distinct m.id, m.fam, m.prefs from gb.mem m join gb.sub s on s.mem=m.id where m.active`) {
    const p = prefs(m.prefs); if (p.hour !== hour) continue;
    if (!(await sql`insert into gb.sent values(${m.id},${today}) on conflict do nothing returning mem`).length) continue;
    try { const l = await digest(m, today, p); if (l.length) { await push(m.id, "우리집 가계부", l.join("\n"), "digest"); n++; } } catch (e) { console.error(e); }
  }
  await sql`delete from gb.sent where day < current_date - 7`; await sql`delete from gb.code where exp < now()`;
  return { n };
}

/* 문서 저장 */
const COL = /^(ledger\/\d{4}-(0[1-9]|1[0-2])\/tx|fixed|asset|goal|conf)$/, ID = /^[\w-]{1,40}$/;
async function write(me: J, b: J) {
  if (!COL.test(b.col) || !ID.test(b.id)) throw new Err("bad", "저장할 수 없는 내용이에요.");
  const { col, id } = b, key = sql`fam=${me.fam} and col=${col} and id=${id}`;
  if (b.op === "del") { await sql`delete from gb.doc where ${key}`; return { v: await bump(me.fam), data: null }; }
  const data = b.data;
  if (!data || typeof data !== "object" || Array.isArray(data) || JSON.stringify(data).length > 16000) throw new Err("bad", "저장할 수 없는 내용이에요.");
  const [old] = await sql`select data from gb.doc where ${key}`;
  if (b.op === "upd") {
    if (!old) throw new Err("gone", "다른 가족이 이미 지운 내용이에요.");
    await sql`update gb.doc set data = data || ${sql.json(data)} where ${key}`;
  } else {
    if (!old && (await sql`select count(*)::int as n from gb.doc where fam=${me.fam}`)[0].n >= 60000) throw new Err("full", "저장 공간이 가득 찼어요.");
    await sql`insert into gb.doc values(${me.fam},${col},${id},${sql.json(data)}) on conflict (fam,col,id) do update set data=excluded.data`;
  }
  const v = await bump(me.fam), [now] = await sql`select data from gb.doc where ${key}`;
  if (col.startsWith("ledger/") && !old && !id.startsWith("fx-") && !data.skip) {
    const [w] = await sql`select name from gb.mem where id=${String(data.who)} and fam=${me.fam}`;
    const [c] = await sql`select data from gb.doc where fam=${me.fam} and col='conf' and id='home'`;
    const cat = [...(c?.data?.out || []), ...(c?.data?.in || [])].find((x: J) => x.id === data.cat)?.n || CAT[data.cat] || (data.type === "in" ? "수입" : "기타");
    later(tellOthers(me, `${me.name}님이 ${data.type === "in" ? "수입을" : "지출을"} 적었어요`, `${data.memo || cat} ${won(data.amt)}${w && w.name !== me.name ? ` · ${w.name} ${data.type === "in" ? "받음" : "결제"}` : ""}`, data.type === "out" ? Number(data.amt) : 0));
  } else if (col === "fixed" && !old) { const x = data.vers?.at(-1); if (x) later(tellOthers(me, `${me.name}님이 고정${x.type === "in" ? "수입" : "지출"}을 등록했어요`, `${x.name} 매달 ${x.day}일 ${won(x.amt)}`)); }
  else if (col === "goal" && old && "saved" in data) { const d = Number(data.saved) - Number(old.data.saved || 0); if (d) later(tellOthers(me, `${old.data.name}`, `${me.name}님이 ${won(Math.abs(d))} ${d > 0 ? "넣었어요" : "뺐어요"}. 모은 돈 ${won(data.saved)}`)); }
  else if (col === "goal" && !old) later(tellOthers(me, `${me.name}님이 저축 목표를 만들었어요`, `${data.name} ${won(data.target)}`));
  return { v, data: now?.data ?? null };
}

async function run(b: J, ip: string): Promise<J> {
  if (b.op === "cron") { const [k] = await sql`select v #>> '{}' as v from gb.kv where k='cron'`; if (!k || b.key !== k.v) throw new Err("out", "no", 401); return cron(); }
  if (b.op === "create") {
    const fam = text(b.fam, 20, "가족 이름"), name = text(b.name, 10, "내 이름"), others = (Array.isArray(b.others) ? b.others : []).map((x: unknown) => String(x ?? "").trim().slice(0, 10)).filter(Boolean).slice(0, 7);
    if (new Set([name, ...others]).size !== others.length + 1) throw new Err("bad", "이름이 겹치지 않게 적어 주세요.");
    await limit(ip, "create", 5, 60, 60 * 24);
    const mem = await sql.begin(async (q) => { const [f] = await q`insert into gb.fam(name) values(${fam}) returning id`; const m = await newMem(q, f.id, name, true, true); for (const o of others) await newMem(q, f.id, o, false); return m; });
    return { t: await session(mem) };
  }
  if (b.op === "peek") { const f = await famBy(ip, b.code); return { fam: f.name, members: await sql`select id, name, joined from gb.mem where fam=${f.id} and active order by at, id` }; }
  if (b.op === "join") {
    const f = await famBy(ip, b.code); let id: string;
    if (b.mem) { const [m] = await sql`update gb.mem set joined=true where id=${String(b.mem)} and fam=${f.id} and active returning id`; if (!m) throw new Err("bad", "이름을 다시 골라 주세요."); id = m.id; }
    else { const name = text(b.name, 10, "이름"), a = await sql`select name from gb.mem where fam=${f.id} and active`; if (a.some((x) => x.name === name)) throw new Err("bad", "이미 있는 이름이에요. 위에서 골라 주세요."); if (a.length >= 8) throw new Err("bad", "가족은 8명까지 들어올 수 있어요."); id = await newMem(sql, f.id, name, true); }
    await bump(f.id); const [m] = await sql`select * from gb.mem where id=${id}`;
    later((async () => { for (const o of await sql`select id from gb.mem where fam=${f.id} and active and joined and id<>${id}`) await push(o.id, "가족 가계부", `${m.name}님이 새 기기로 들어왔어요`); })());
    return { t: await session(id) };
  }
  const me = await auth(b.t), fam = me.fam;
  switch (b.op) {
    case "me": return { v: +me.v, me: me.id, owner: me.owner, fam: me.fname, prefs: prefs(me.prefs), vapid: (await vapid()).publicKey, members: await sql`select id, name, active, joined, owner from gb.mem where fam=${fam} order by at, id` };
    case "ver": return { v: +me.v };
    case "pull": {
      const cols = (Array.isArray(b.cols) ? b.cols : []).filter((c: unknown) => typeof c === "string" && COL.test(c)).slice(0, 80), docs: J = Object.fromEntries(cols.map((c: string) => [c, {}]));
      for (const r of await sql`select col, id, data from gb.doc where fam=${fam} and col = any(${cols})`) docs[r.col][r.id] = r.data;
      return { v: +me.v, docs };
    }
    case "set": case "upd": case "del": return write(me, b);
    case "name": { const n = text(b.name, 10, "이름"); const id = String(b.mem || me.id); const [x] = await sql`select joined from gb.mem where id=${id} and fam=${fam} and active`; if (!x || (id !== me.id && x.joined)) throw new Err("bad", "본인 이름만 바꿀 수 있어요."); if ((await sql`select 1 from gb.mem where fam=${fam} and active and name=${n} and id<>${id}`).length) throw new Err("bad", "이미 있는 이름이에요."); await sql`update gb.mem set name=${n} where id=${id}`; return { v: await bump(fam) }; }
    case "fam": await sql`update gb.fam set name=${text(b.name, 20, "가족 이름")} where id=${fam}`; return { v: await bump(fam) };
    case "prefs": { const p: J = {}, x = b.prefs || {}; for (const k of ["rec", "sum", "fix", "big", "month"]) p[k] = !!x[k]; p.hour = Math.min(23, Math.max(0, Math.trunc(+x.hour) || 0)); p.lim = Math.max(1, Math.trunc(+x.lim) || PREF.lim); await sql`update gb.mem set prefs=${sql.json(p)} where id=${me.id}`; return { prefs: p }; }
    case "addm": { const n = text(b.name, 10, "이름"), a = await sql`select name from gb.mem where fam=${fam} and active`; if (a.length >= 8) throw new Err("bad", "가족은 8명까지예요."); if (a.some((x) => x.name === n)) throw new Err("bad", "이미 있는 이름이에요."); await newMem(sql, fam, n, false); return { v: await bump(fam) }; }
    case "invite": {
      await sql`delete from gb.code where fam=${fam} or exp < now()`;
      for (let i = 0; i < 20; i++) { const r = await sql`insert into gb.code values(${pick("0123456789", 4)},${fam},now() + interval '30 minutes') on conflict do nothing returning c, exp`; if (r.length) return { code: r[0].c, exp: r[0].exp }; }
      throw new Err("busy", "지금은 코드를 만들 수 없어요. 잠시 뒤 다시 해 주세요.");
    }
    case "rec": { const c = pick("ABCDEFGHJKMNPQRSTUVWXYZ23456789", 16); await sql`update gb.fam set rec=${await sha(c)} where id=${fam}`; return { code: c.match(/.{4}/g)!.join("-") }; }
    case "sub": {
      const s = b.sub || {}; let u: URL; try { u = new URL(s.endpoint); } catch { throw new Err("bad", "알림을 켤 수 없는 브라우저예요."); }
      if (u.protocol !== "https:" || u.port || !HOSTS.test(u.hostname) || !s.keys?.p256dh || !s.keys?.auth) throw new Err("bad", "알림을 켤 수 없는 브라우저예요.");
      await sql`insert into gb.sub(ep,mem,k) values(${u.href},${me.id},${sql.json({ p256dh: String(s.keys.p256dh), auth: String(s.keys.auth) })}) on conflict (ep) do update set mem=excluded.mem, k=excluded.k`;
      await sql`delete from gb.sub where mem=${me.id} and ep not in (select ep from gb.sub where mem=${me.id} order by at desc limit 5)`; return {};
    }
    case "unsub": await sql`delete from gb.sub where ep=${String(b.ep)} and mem=${me.id}`; return {};
    case "test": return { n: await push(me.id, "우리집 가계부", "알림이 잘 와요. 이제 가족이 적으면 알려드릴게요.", "test") };
    case "kick": case "leave": {
      const id = b.op === "leave" ? me.id : String(b.mem);
      if (b.op === "kick" && (!me.owner || id === me.id)) throw new Err("bad", "가족을 만든 사람만 내보낼 수 있어요.");
      const others = await sql`select id from gb.mem where fam=${fam} and active and joined and id<>${id} order by at, id`;
      if (b.op === "leave" && !others.length) { if (!b.wipe) throw new Err("last", "마지막 구성원이에요."); await sql`delete from gb.fam where id=${fam}`; return { wiped: true }; }
      await sql.begin(async (q) => {
        const r = await q`update gb.mem set active=false, joined=false, owner=false where id=${id} and fam=${fam} and active returning id`; if (!r.length) throw new Err("bad", "이미 나간 구성원이에요.");
        await q`delete from gb.ses where mem=${id}`; await q`delete from gb.sub where mem=${id}`; await q`delete from gb.code where fam=${fam}`; await q`update gb.fam set rec=null where id=${fam}`;
        if (id === me.id && me.owner) await q`update gb.mem set owner=true where id=${others[0].id}`;
      });
      return { v: await bump(fam) };
    }
  }
  throw new Err("bad", "알 수 없는 요청이에요.");
}

Deno.serve(async (req) => {
  const o = req.headers.get("origin") || "", H = { "Content-Type": "application/json", "Cache-Control": "no-store", "Vary": "Origin", "Access-Control-Allow-Origin": Deno.env.get("DEV_ORIGIN") === o && o ? o : ORIGIN, "Access-Control-Allow-Headers": "content-type" };
  if (req.method === "OPTIONS") return new Response(null, { headers: H });
  try {
    if (req.method !== "POST") throw new Err("bad", "POST", 405);
    const raw = await req.text(); if (raw.length > 64000) throw new Err("bad", "너무 커요.", 413);
    let b: J; try { b = JSON.parse(raw); } catch { throw new Err("bad", "형식이 달라요."); }
    const ip = (req.headers.get("cf-connecting-ip") || req.headers.get("x-forwarded-for")?.split(",")[0] || "?").trim().slice(0, 60);
    return new Response(JSON.stringify(await run(b, ip)), { headers: H });
  } catch (e) {
    if (e instanceof Err) return new Response(JSON.stringify({ code: e.code, msg: e.message }), { status: e.status, headers: H });
    console.error(e); return new Response(JSON.stringify({ code: "unavailable", msg: "" }), { status: 500, headers: H });
  }
});
