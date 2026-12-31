// 우리집 가계부 서버 (Cloudflare Worker + D1). 로그인 대신 기기마다 발급한 긴 토큰으로 확인한다.
import { makeKeys, send } from "./push.js";

const SUBJECT = "https://github.com/kimbadakorea-cmd/gagyebu";
class Err extends Error { constructor(code, msg, status = 400) { super(msg); this.code = code; this.status = status; } }
const bad = (m) => { throw new Err("bad", m); };
const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
const sha = async (s) => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
const rnd = (n) => hex(crypto.getRandomValues(new Uint8Array(n)));
const pick = (abc, n) => { let o = ""; while (o.length < n) { const b = crypto.getRandomValues(new Uint8Array(1))[0]; if (b < 256 - (256 % abc.length)) o += abc[b % abc.length]; } return o; };
const text = (v, max, what) => { const s = String(v ?? "").replace(/[\u0000-\u001f]/g, " ").trim(); if (!s) bad(what + "을 적어 주세요."); return s.slice(0, max); };
const won = (n) => Math.round(Number(n || 0)).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",") + "원";
const MIN = 60000, DAY = 1440 * MIN;

/* D1 도우미 */
const q = (db, s, ...a) => db.prepare(s).bind(...a);
const all = async (db, s, ...a) => (await q(db, s, ...a).all()).results;
const one = (db, s, ...a) => q(db, s, ...a).first();
const run = (db, s, ...a) => q(db, s, ...a).run();
const BUMP = "update fam set v=v+1 where id=? returning v";
const bump = async (db, fam) => (await one(db, BUMP, fam)).v;

/* 시도 횟수 제한: 4자리 코드를 찍어서 맞히지 못하게 한다. 전체 한도는 주소를 바꿔 가며 시도하는 경우를 막는다 */
async function limit(db, ip, kind, mine, total, mins) {
  const now = Date.now();
  const r = await db.batch([
    q(db, "delete from tries where at < ?", now - DAY),
    q(db, "insert into tries(ip,kind,at) values(?,?,?) returning id", ip, kind, now),
    q(db, "select count(*) as a, coalesce(sum(ip=?),0) as m from tries where kind=? and at > ?", ip, kind, now - mins * MIN),
  ]);
  const c = r[2].results[0];
  if (c.m > mine || c.a > total) throw new Err("limit", "너무 여러 번 시도했어요. 잠시 뒤 다시 해 주세요.", 429);
  return () => run(db, "delete from tries where id=?", r[1].results[0].id);
}
async function famBy(db, ip, raw) {
  const c = String(raw ?? "").toUpperCase().replace(/[^0-9A-Z]/g, ""), ok = await limit(db, ip, "code", 6, 40, 30);
  const f = c.length === 4 ? await one(db, "select f.id, f.name from code c join fam f on f.id=c.fam where c.c=? and c.exp > ?", c, Date.now())
    : c.length === 16 ? await one(db, "select id, name from fam where rec=?", await sha(c)) : null;
  if (!f) throw new Err("code", "맞는 코드가 없어요. 코드는 만든 지 30분이 지나면 쓸 수 없어요.");
  await ok(); return f;
}
async function auth(db, t) {
  const m = typeof t === "string" && t.length === 64 ? await one(db, "select m.*, f.name as fname, f.v, (select count(*) from noti n where n.mem=m.id and n.at>m.nseen) as un from ses s join mem m on m.id=s.mem join fam f on f.id=m.fam where s.h=? and m.active=1", await sha(t)) : null;
  if (!m) throw new Err("out", "다시 들어와 주세요.", 401);
  return m;
}
const session = async (db, mem) => { const t = rnd(32); await run(db, "insert into ses values(?,?,?)", await sha(t), mem, Date.now()); return t; };
const addMem = (db, id, fam, name, joined, owner) => q(db, "insert into mem(id,fam,name,joined,owner,n) values(?1,?2,?3,?4,?5,(select count(*) from mem where fam=?2))", id, fam, name, joined, owner);
const mems = async (db, fam) => (await all(db, "select id,name,active,joined,owner,pv from mem where fam=? order by n, id", fam)).map((m) => ({ ...m, active: !!m.active, joined: !!m.joined, owner: !!m.owner }));

/* 알림 */
const PREF = { rec: true, sum: true, fix: true, ev: true, big: true, month: true, hour: 21, lim: 100000 };
const prefs = (p) => ({ ...PREF, ...JSON.parse(p || "{}") });
let keys = null;
async function getKeys(db) {
  if (keys) return keys;
  let r = await one(db, "select v from kv where k='vapid'");
  if (!r) { await run(db, "insert or ignore into kv values('vapid',?)", JSON.stringify(await makeKeys())); r = await one(db, "select v from kv where k='vapid'"); }
  return keys = JSON.parse(r.v);
}
const HOSTS = /^(fcm\.googleapis\.com|([\w-]+\.)*push\.apple\.com|([\w-]+\.)*push\.services\.mozilla\.com|([\w-]+\.)*notify\.windows\.com)$/;
async function push(db, subs, title, body, tag = "") {
  if (!subs.length) return 0;
  const k = await getKeys(db), msg = JSON.stringify({ title, body: body.slice(0, 1200), tag });
  const r = await Promise.all(subs.map(async (s) => {
    try {
      const res = await send(k, { ep: s.ep, k: JSON.parse(s.k) }, msg, SUBJECT); await res.body?.cancel();
      if (res.status === 404 || res.status === 410) await run(db, "delete from sub where ep=?", s.ep);
      if (!res.ok) console.error("push", res.status, new URL(s.ep).host);
      return res.ok;
    } catch (e) { console.error("push", e.message); return false; }
  }));
  return r.filter(Boolean).length;
}
/* 알림 내역: 폰 알림을 켜지 않았어도 앱의 종 버튼에서 볼 수 있게 남긴다 */
const note = (db, mem, title, body, who = null) => db.batch([q(db, "insert into noti(mem,title,body,at,who) values(?,?,?,?,?)", mem, title, body.slice(0, 1200), Date.now(), who), q(db, "delete from noti where mem=?1 and id not in (select id from noti where mem=?1 order by id desc limit 100)", mem)]);
const mySubs = (db, mem) => all(db, "select ep,k from sub where mem=?", mem);
async function tellOthers(db, me, title, body, amt = 0) {
  const g = {}; for (const r of await all(db, "select m.id, m.prefs, s.ep, s.k from mem m left join sub s on s.mem=m.id where m.fam=? and m.active=1 and m.joined=1 and m.id<>?", me.fam, me.id)) (g[r.id] ||= []).push(r);
  for (const [id, l] of Object.entries(g)) { const p = prefs(l[0].prefs), big = p.big && amt >= p.lim; if (!p.rec && !big) continue; const t = big ? "큰 금액 · " + title : title; await note(db, id, t, body, me.id); await push(db, l.filter((x) => x.ep), t, body); }
}

/* 요약: 화면과 같은 규칙으로 고정지출을 펼친다 */
const CAT = { food: "식비", cafe: "외식·카페", bus: "교통", home: "주거·관리", phone: "통신·구독", life: "생활용품", med: "의료", shop: "쇼핑", fun: "문화·여가", gift: "경조사", ins: "보험·금융", etc: "기타" };
const lastDay = (m) => new Date(Date.UTC(+m.slice(0, 4), +m.slice(5), 0)).getUTCDate();
const addDay = (d, n) => new Date(Date.parse(d + "T00:00:00Z") + n * DAY).toISOString().slice(0, 10);
const addMon = (m, n) => new Date(Date.UTC(+m.slice(0, 4), +m.slice(5) - 1 + n, 1)).toISOString().slice(0, 7);
export async function digest(db, fam, today, p) {
  const D = p.hour >= 12 ? today : addDay(today, -1), F = addDay(D, 1), end = p.month && today.endsWith("-01"), m1 = addMon(today.slice(0, 7), -1), m2 = addMon(m1, -1);
  const ms = [...new Set([D.slice(0, 7), F.slice(0, 7), ...(end ? [m1, m2] : [])])], cols = ["fixed", "conf", "event", ...ms.map((m) => `ledger/${m}/tx`)];
  const [a, b] = await db.batch([q(db, "select id,name from mem where fam=?", fam), q(db, `select col,id,data from doc where fam=? and col in (${cols.map(() => "?").join()})`, fam, ...cols)]);
  const names = Object.fromEntries(a.results.map((r) => [r.id, r.name])), docs = {}; for (const r of b.results) (docs[r.col] ||= {})[r.id] = JSON.parse(r.data);
  const label = (id) => (docs.conf?.home?.out || []).find((x) => x.id === id)?.n || CAT[id] || "기타";
  const month = (m) => {
    const L = docs[`ledger/${m}/tx`] || {}, out = Object.entries(L).filter(([, d]) => !d.skip).map(([id, d]) => ({ ...d, fixed: id.startsWith("fx-") }));
    for (const [id, x] of Object.entries(docs.fixed || {})) {
      if (L["fx-" + id] || (x.to && m >= x.to)) continue;
      const v = (x.vers || []).filter((v) => v.from <= m).sort((a, b) => a.from < b.from ? -1 : 1).pop();
      if (v) out.push({ ...v, memo: v.name, date: m + "-" + String(Math.min(v.day, lastDay(m))).padStart(2, "0"), fixed: true });
    }
    return out.filter((e) => e.type === "out");
  };
  const sum = (l) => l.reduce((s, e) => s + Number(e.amt || 0), 0), who = (l) => { const g = {}; for (const e of l) g[e.who] = (g[e.who] || 0) + Number(e.amt || 0); return Object.entries(g).sort((a, b) => b[1] - a[1]).map(([w, n]) => `${names[w] || "?"} ${won(n)}`).join(", "); };
  const lines = [], day = month(D.slice(0, 7)).filter((e) => e.date === D), late = p.hour >= 12;
  if (p.sum && day.length) lines.push(`${late ? "오늘" : "어제"} ${won(sum(day))} 썼어요. ${who(day)}`);
  if (p.big) { const l = day.filter((e) => Number(e.amt) >= p.lim); if (l.length) lines.push("큰 금액: " + l.slice(0, 3).map((e) => `${e.memo || label(e.cat)} ${won(e.amt)}`).join(", ")); }
  if (p.fix) { const l = month(F.slice(0, 7)).filter((e) => e.fixed && e.date === F); if (l.length) lines.push(`${late ? "내일" : "오늘"} 나갈 돈: ` + l.map((e) => `${e.memo || label(e.cat)} ${won(e.amt)}`).join(", ")); }
  if (p.ev) { const l = Object.values(docs.event || {}).filter((e) => e.from === F); if (l.length) lines.push(`${late ? "내일" : "오늘"} 일정: ` + l.slice(0, 5).map((e) => (e.time ? e.time + " " : "") + e.title).join(", ")); }
  if (end) {
    const o = month(m1), t = sum(o), y = sum(month(m2));
    if (t) { const g = {}; for (const e of o) g[e.cat] = (g[e.cat] || 0) + Number(e.amt); const top = Object.entries(g).sort((a, b) => b[1] - a[1])[0]; lines.push(`${+m1.slice(5)}월 결산 ${won(t)}${y ? ` (전달보다 ${won(Math.abs(t - y))} ${t > y ? "더" : "덜"})` : ""}. ${who(o)}. 가장 많이 쓴 곳은 ${label(top[0])}`); }
  }
  return lines;
}
async function hourly(db, time) {
  const k = new Date(time + 9 * 60 * MIN), today = k.toISOString().slice(0, 10), hour = k.getUTCHours(), g = {};
  for (const r of await all(db, "select m.id, m.fam, m.prefs, s.ep, s.k from mem m left join sub s on s.mem=m.id where m.active=1 and m.joined=1 and coalesce(json_extract(m.prefs,'$.hour'),21)=? and not exists (select 1 from sent x where x.mem=m.id and x.day=?)", hour, today)) (g[r.id] ||= []).push(r);
  for (const [id, l] of Object.entries(g)) {
    if (!(await one(db, "insert or ignore into sent values(?,?) returning mem", id, today))) continue;
    try { const x = await digest(db, l[0].fam, today, prefs(l[0].prefs)); if (x.length) { await note(db, id, "오늘의 가계부", x.join("\n")); await push(db, l.filter((x) => x.ep), "우리집 가계부", x.join("\n"), "digest"); } } catch (e) { console.error(e); }
  }
  if (hour === 4) await db.batch([q(db, "delete from sent where day < ?", addDay(today, -7)), q(db, "delete from code where exp < ?", time)]);
}

/* 문서 저장 */
const COL = /^(ledger\/\d{4}-(0[1-9]|1[0-2])\/tx|fixed|asset|goal|conf|event)$/, ID = /^[\w-]{1,40}$/;
async function write(db, me, b, later) {
  if (!COL.test(b.col) || !ID.test(b.id)) bad("저장할 수 없는 내용이에요.");
  const { col, id, data } = b, fam = me.fam, K = [fam, col, id];
  if (b.op === "del") { const r = await db.batch([q(db, "delete from doc where fam=? and col=? and id=?", ...K), q(db, BUMP, fam)]); return { v: r[1].results[0].v, data: null }; }
  const s = data && typeof data === "object" && !Array.isArray(data) ? JSON.stringify(data) : ""; if (!s || s.length > 16000) bad("저장할 수 없는 내용이에요.");
  const row = await one(db, "select data from doc where fam=? and col=? and id=?", ...K), old = row && JSON.parse(row.data);
  if (b.op === "upd" && !old) throw new Err("gone", "다른 가족이 이미 지운 내용이에요.");
  const r = await db.batch([
    b.op === "upd" ? q(db, "update doc set data=json_patch(data,?) where fam=? and col=? and id=?", s, ...K) : q(db, "insert into doc values(?,?,?,?) on conflict do update set data=excluded.data", ...K, s),
    q(db, BUMP, fam), q(db, "select data from doc where fam=? and col=? and id=?", ...K)]);
  const now = r[2].results[0], out = { v: r[1].results[0].v, data: now ? JSON.parse(now.data) : null };
  const tell = (t, x, amt) => later(tellOthers(db, me, t, x, amt));
  if (col.startsWith("ledger/") && !old && !id.startsWith("fx-") && !data.skip) later((async () => {
    const w = await one(db, "select name from mem where id=? and fam=?", String(data.who), fam), c = await one(db, "select data from doc where fam=? and col='conf' and id='home'", fam), h = c ? JSON.parse(c.data) : {}, inn = data.type === "in";
    const cat = [...(h.out || []), ...(h.in || [])].find((x) => x.id === data.cat)?.n || CAT[data.cat] || (inn ? "수입" : "기타");
    await tellOthers(db, me, `${me.name}님이 ${inn ? "수입" : "지출"}을 적었어요`, `${data.memo || cat} ${won(data.amt)}${w && w.name !== me.name ? ` · ${w.name} ${inn ? "받음" : "결제"}` : ""}`, inn ? 0 : Number(data.amt));
  })());
  else if (col === "fixed" && !old) { const x = data.vers?.at(-1); if (x) tell(`${me.name}님이 고정${x.type === "in" ? "수입" : "지출"}을 등록했어요`, `${x.name} 매달 ${x.day}일 ${won(x.amt)}`); }
  else if (col === "event" && !old) tell(`${me.name}님이 일정을 추가했어요`, `${data.title} · ${String(data.from).slice(5).replace("-", "/")}${data.to !== data.from ? " ~ " + String(data.to).slice(5).replace("-", "/") : ""}${data.time ? " " + data.time : ""}`);
  else if (col === "goal" && old && "saved" in data) { const d = Number(data.saved) - Number(old.saved || 0); if (d) tell(old.name, `${me.name}님이 ${won(Math.abs(d))} ${d > 0 ? "넣었어요" : "뺐어요"}. 모은 돈 ${won(data.saved)}`); }
  else if (col === "goal" && !old) tell(`${me.name}님이 저축 목표를 만들었어요`, `${data.name} ${won(data.target)}`);
  return out;
}

async function handle(db, b, ip, later) {
  if (b.op === "create") {
    const fname = text(b.fam, 20, "가족 이름"), name = text(b.name, 10, "내 이름"), others = (Array.isArray(b.others) ? b.others : []).map((x) => String(x ?? "").trim().slice(0, 10)).filter(Boolean).slice(0, 7);
    if (new Set([name, ...others]).size !== others.length + 1) bad("이름이 겹치지 않게 적어 주세요.");
    await limit(db, ip, "create", 5, 60, 1440);
    const fam = "f" + rnd(12), id = "m" + rnd(6);
    await db.batch([q(db, "insert into fam(id,name,at) values(?,?,?)", fam, fname, Date.now()), addMem(db, id, fam, name, 1, 1), ...others.map((o) => addMem(db, "m" + rnd(6), fam, o, 0, 0))]);
    return { t: await session(db, id) };
  }
  if (b.op === "peek") { const f = await famBy(db, ip, b.code); return { fam: f.name, members: (await mems(db, f.id)).filter((m) => m.active).map(({ id, name, joined }) => ({ id, name, joined })) }; }
  if (b.op === "join") {
    const f = await famBy(db, ip, b.code), l = (await mems(db, f.id)).filter((m) => m.active); let id, name;
    if (b.mem) { const m = l.find((m) => m.id === b.mem); if (!m) bad("이름을 다시 골라 주세요."); ({ id, name } = m); await run(db, "update mem set joined=1 where id=?", id); }
    else { name = text(b.name, 10, "이름"); if (l.some((x) => x.name === name)) bad("이미 있는 이름이에요. 위에서 골라 주세요."); if (l.length >= 8) bad("가족은 8명까지 들어올 수 있어요."); id = "m" + rnd(6); await addMem(db, id, f.id, name, 1, 0).run(); }
    await bump(db, f.id); later(tellOthers(db, { fam: f.id, id }, "가족 가계부", `${name}님이 새 기기로 들어왔어요`));
    return { t: await session(db, id) };
  }
  const me = await auth(db, b.t), fam = me.fam, active = async () => (await mems(db, fam)).filter((m) => m.active);
  switch (b.op) {
    case "me": return { v: me.v, un: me.un, me: me.id, owner: !!me.owner, fam: me.fname, prefs: prefs(me.prefs), vapid: (await getKeys(db)).pub, members: await mems(db, fam) };
    case "ver": return { v: me.v, un: me.un };
    case "noti": { const [l] = await db.batch([q(db, "select title,body,at,who from noti where mem=? order by id desc limit 100", me.id), q(db, "update mem set nseen=? where id=?", Date.now(), me.id)]); return { seen: me.nseen, list: l.results }; }
    case "pull": {
      const cols = (Array.isArray(b.cols) ? b.cols : []).filter((c) => typeof c === "string" && COL.test(c)).slice(0, 80), docs = Object.fromEntries(cols.map((c) => [c, {}]));
      if (cols.length) for (const r of await all(db, `select col,id,data from doc where fam=? and col in (${cols.map(() => "?").join()})`, fam, ...cols)) docs[r.col][r.id] = JSON.parse(r.data);
      return { v: me.v, docs };
    }
    case "evs": { const X = "json_extract(data,'$.ev')"; return { s: Object.fromEntries((await all(db, `select ${X} as e, sum(case when json_extract(data,'$.type')='out' then json_extract(data,'$.amt') else 0 end) as o, count(*) as n from doc where fam=? and ${X} is not null group by e`, fam)).map((r) => [r.e, { out: r.o, n: r.n }])) }; }
    case "evlist": { const X = "json_extract(data,'$.ev')"; return { list: (await all(db, `select col,id,data from doc where fam=? and ${X} is not null and ${X}=? limit 1000`, fam, String(b.id))).map((r) => ({ m: r.col.split("/")[1], id: r.id, data: JSON.parse(r.data) })) }; }
    case "set": case "upd": case "del": return write(db, me, b, later);
    case "name": { const n = text(b.name, 10, "이름"), l = await active(), id = me.id; if (l.some((x) => x.name === n && x.id !== id)) bad("이미 있는 이름이에요."); await run(db, "update mem set name=? where id=?", n, id); return { v: await bump(db, fam) }; }
    case "pic": {
      const d = b.data; if (d !== null && !(typeof d === "string" && d.length < 60000 && /^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]+={0,2}$/.test(d))) bad("이 사진은 쓸 수 없어요.");
      const r = await db.batch([d ? q(db, "insert into pic values(?,?) on conflict do update set data=excluded.data", me.id, d) : q(db, "delete from pic where mem=?", me.id), q(db, "update mem set pv=? where id=?", d ? Date.now() : 0, me.id), q(db, BUMP, fam)]);
      return { v: r[2].results[0].v };
    }
    case "pics": { const ids = (Array.isArray(b.ids) ? b.ids : []).slice(0, 20).map(String); return { pics: ids.length ? Object.fromEntries((await all(db, `select p.mem, p.data from pic p join mem m on m.id=p.mem where m.fam=? and p.mem in (${ids.map(() => "?").join()})`, fam, ...ids)).map((x) => [x.mem, x.data])) : {} }; }
    case "fam": await run(db, "update fam set name=? where id=?", text(b.name, 20, "가족 이름"), fam); return { v: await bump(db, fam) };
    case "prefs": { const p = {}, x = b.prefs || {}; for (const k of ["rec", "sum", "fix", "ev", "big", "month"]) p[k] = !!x[k]; p.hour = Math.min(23, Math.max(0, Math.trunc(+x.hour) || 0)); p.lim = Math.max(1, Math.trunc(+x.lim) || PREF.lim); await run(db, "update mem set prefs=? where id=?", JSON.stringify(p), me.id); return { prefs: p }; }
    case "addm": { const n = text(b.name, 10, "이름"), l = await active(); if (l.length >= 8) bad("가족은 8명까지예요."); if (l.some((x) => x.name === n)) bad("이미 있는 이름이에요."); await addMem(db, "m" + rnd(6), fam, n, 0, 0).run(); return { v: await bump(db, fam) }; }
    case "invite": {
      const now = Date.now(), exp = now + 30 * MIN; await run(db, "delete from code where fam=? or exp < ?", fam, now);
      for (let i = 0; i < 20; i++) { const r = await one(db, "insert or ignore into code values(?,?,?) returning c", pick("0123456789", 4), fam, exp); if (r) return { code: r.c, exp }; }
      throw new Err("busy", "지금은 코드를 만들 수 없어요. 잠시 뒤 다시 해 주세요.");
    }
    case "rec": { const c = pick("ABCDEFGHJKMNPQRSTUVWXYZ23456789", 16); await run(db, "update fam set rec=? where id=?", await sha(c), fam); return { code: c.match(/.{4}/g).join("-") }; }
    case "sub": {
      const s = b.sub || {}, no = "이 브라우저에서는 알림을 켤 수 없어요."; let u; try { u = new URL(s.endpoint); } catch { bad(no); }
      if (u.protocol !== "https:" || u.port || !HOSTS.test(u.hostname) || !/^[\w-]{87}=?$/.test(s.keys?.p256dh) || !/^[\w-]{22}(==)?$/.test(s.keys?.auth)) bad(no);
      await db.batch([q(db, "insert into sub values(?,?,?,?) on conflict do update set mem=excluded.mem, k=excluded.k, at=excluded.at", u.href, me.id, JSON.stringify({ p256dh: s.keys.p256dh, auth: s.keys.auth }), Date.now()),
        q(db, "delete from sub where mem=?1 and ep not in (select ep from sub where mem=?1 order by at desc limit 5)", me.id)]); return {};
    }
    case "test": return { n: await push(db, await mySubs(db, me.id), "우리집 가계부", "알림이 잘 와요. 이제 가족이 적으면 알려드릴게요.", "test") };
    case "kick": case "leave": {
      const out = b.op === "leave", id = out ? me.id : String(b.mem), l = await active(), rest = l.filter((m) => m.joined && m.id !== id);
      if (!out && (!me.owner || id === me.id)) bad("가족을 만든 사람만 내보낼 수 있어요."); if (!l.some((m) => m.id === id)) bad("이미 나간 구성원이에요.");
      if (out && !rest.length) { if (!b.wipe) throw new Err("last", "마지막 구성원이에요."); await run(db, "delete from fam where id=?", fam); return { wiped: true }; }
      const r = await db.batch([q(db, "update mem set active=0, joined=0, owner=0, pv=0 where id=?", id), q(db, "delete from pic where mem=?", id), q(db, "delete from ses where mem=?", id), q(db, "delete from sub where mem=?", id), q(db, "delete from code where fam=?", fam),
        q(db, "update fam set rec=null where id=?", fam), ...(out && me.owner ? [q(db, "update mem set owner=1 where id=?", rest[0].id)] : []), q(db, BUMP, fam)]);
      return { v: r.at(-1).results[0].v };
    }
  }
  bad("알 수 없는 요청이에요.");
}

const json = (x, status = 200) => new Response(JSON.stringify(x), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
export default {
  async fetch(req, env, ctx) {
    const u = new URL(req.url); if (u.pathname !== "/api") return env.ASSETS.fetch(req);
    try {
      const o = req.headers.get("Origin"); if (req.method !== "POST" || (o && o !== u.origin)) throw new Err("bad", "", 403);
      const raw = await req.text(); if (raw.length > 64000) throw new Err("bad", "너무 커요.", 413);
      let b; try { b = JSON.parse(raw); } catch {} if (!b || typeof b !== "object") bad("형식이 달라요.");
      return json(await handle(env.DB, b, (req.headers.get("CF-Connecting-IP") || "?").slice(0, 60), (p) => ctx.waitUntil(p.catch((e) => console.error(e)))));
    } catch (e) { if (e instanceof Err) return json({ code: e.code, msg: e.message }, e.status); console.error(e); return json({ code: "unavailable", msg: "" }, 500); }
  },
  async scheduled(ev, env) { await hourly(env.DB, ev.scheduledTime); },
};
