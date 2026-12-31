// 화면 파일은 먼저 네트워크에서, 안 되면 저장해 둔 것으로 연다. 가계부 데이터 요청은 건드리지 않는다.
const N='gb-7', FILES=['./','manifest.webmanifest','icon-192.png','icon-180.png'];
self.addEventListener('install',e=>e.waitUntil(caches.open(N).then(c=>c.addAll(FILES)).then(()=>self.skipWaiting())));
self.addEventListener('activate',e=>e.waitUntil(caches.keys().then(k=>Promise.all(k.filter(x=>x.startsWith('gb-')&&x!==N).map(x=>caches.delete(x)))).then(()=>self.clients.claim())));
self.addEventListener('fetch',e=>{
  const u=new URL(e.request.url); if(e.request.method!=='GET'||u.origin!==location.origin)return;
  e.respondWith(fetch(e.request).then(r=>{if(r.ok){const c=r.clone();e.waitUntil(caches.open(N).then(x=>x.put(e.request,c)))}return r}).catch(()=>caches.match(e.request,{ignoreSearch:true}).then(r=>r||(e.request.mode==='navigate'?caches.match('./'):Response.error()))));
});
self.addEventListener('push',e=>{
  let d={};try{d=e.data.json()}catch{}
  e.waitUntil(Promise.all([self.registration.showNotification(d.title||'우리집 가계부',{body:d.body||'',icon:'icon-192.png',badge:'badge.png',tag:d.tag||undefined,lang:'ko'}),
    self.clients.matchAll({type:'window'}).then(l=>l.forEach(c=>c.postMessage('sync')))]));
});
self.addEventListener('notificationclick',e=>{e.notification.close();e.waitUntil(self.clients.matchAll({type:'window',includeUncontrolled:true}).then(l=>{const c=l.find(x=>x.url.startsWith(self.registration.scope));return c?c.focus():self.clients.openWindow('./')}))});
