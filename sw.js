/* Rawaj offline shell: network-first, cached copy when offline */
var CACHE = "rawaj-shell-v13";
self.addEventListener("install", function(e){
  e.waitUntil(caches.open(CACHE).then(function(c){ return c.addAll(["/", "/index.html", "/favicon.svg"]); }).then(function(){ return self.skipWaiting(); }));
});
self.addEventListener("activate", function(e){
  e.waitUntil(caches.keys().then(function(keys){
    return Promise.all(keys.filter(function(k){ return k !== CACHE; }).map(function(k){ return caches.delete(k); }));
  }).then(function(){ return self.clients.claim(); }));
});
function offlinePage(){
  return new Response("<!doctype html><html lang=\"ar\" dir=\"rtl\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>رواج</title></head><body style=\"font-family:system-ui,sans-serif;text-align:center;padding:48px 20px;background:#160a30;color:#f4f0ff\"><h1>رواج</h1><p>أنت بدون إنترنت حالياً. تحقق من الاتصال وحاول مرة أخرى.</p></body></html>",
    {status:503, headers:{"Content-Type":"text/html; charset=utf-8"}});
}
self.addEventListener("fetch", function(e){
  if (e.request.method !== "GET") return;
  var url = new URL(e.request.url);
  if (url.origin !== location.origin) return;
  var isShell = url.pathname === "/" || url.pathname === "/index.html";
  var isStaticAsset = url.pathname === "/favicon.svg" || url.pathname.endsWith(".html");
  e.respondWith(
    fetch(e.request).then(function(res){
      if (res && res.ok && (isShell || isStaticAsset)){
        var copy = res.clone();
        caches.open(CACHE).then(function(c){ c.put(isShell ? "/index.html" : url.pathname, copy); });
      }
      if (res && res.status >= 500 && res.status <= 504 && e.request.mode === "navigate"){
        return caches.match(isShell ? "/index.html" : url.pathname).then(function(hit){ return hit || res; });
      }
      return res;
    }).catch(function(){
      if (e.request.mode !== "navigate"){
        return caches.match(e.request).then(function(hit){
          return hit || new Response("", {status:503, statusText:"Offline"});
        });
      }
      /* لا نعرض الرئيسية مكان صفحة أخرى: النسخة المحفوظة لنفس الصفحة أو رسالة أوفلاين */
      return caches.match(isShell ? "/index.html" : url.pathname).then(function(hit){
        return hit || offlinePage();
      });
    })
  );
});
