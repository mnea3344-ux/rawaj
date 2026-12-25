/* Rawaj offline shell: network-first, cached copy when offline */
var CACHE = "rawaj-shell-v12";
self.addEventListener("install", function(e){
  e.waitUntil(caches.open(CACHE).then(function(c){ return c.addAll(["/", "/index.html", "/favicon.svg"]); }).then(function(){ return self.skipWaiting(); }));
});
self.addEventListener("activate", function(e){
  e.waitUntil(caches.keys().then(function(keys){
    return Promise.all(keys.filter(function(k){ return k !== CACHE; }).map(function(k){ return caches.delete(k); }));
  }).then(function(){ return self.clients.claim(); }));
});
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
      if (res && res.status >= 502 && res.status <= 504){
        return caches.match(isShell ? "/index.html" : url.pathname).then(function(hit){ return hit || res; });
      }
      return res;
    }).catch(function(){
      if (e.request.mode !== "navigate") return caches.match(e.request);
      return caches.match(isShell ? "/index.html" : url.pathname).then(function(hit){
        return hit || (isShell ? undefined : caches.match("/index.html"));
      });
    })
  );
});
