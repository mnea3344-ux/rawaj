/* Rawaj offline shell: network-first, cached copy when offline */
var CACHE = "rawaj-shell-v1";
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
  e.respondWith(
    fetch(e.request).then(function(res){
      if (res && res.ok && (e.request.mode === "navigate" || url.pathname === "/" || url.pathname === "/index.html")){
        var copy = res.clone();
        caches.open(CACHE).then(function(c){ c.put("/index.html", copy); });
      }
      return res;
    }).catch(function(){
      return caches.match(e.request).then(function(hit){
        return hit || caches.match("/index.html");
      });
    })
  );
});
