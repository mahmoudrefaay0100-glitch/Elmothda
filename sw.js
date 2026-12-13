const CACHE='elmothda-v1';
self.addEventListener('install',e=>e.waitUntil(caches.open(CACHE).then(c=>c.addAll(['./','./index.html','./manifest.json']))));
self.addEventListener('activate',e=>e.waitUntil(self.clients.claim()));
self.addEventListener('fetch',e=>e.respondWith(caches.match(e.request).then(r=>r||fetch(e.request))));
self.addEventListener('push',event=>{
    let data={};
    try { data=event.data ? event.data.json() : {}; } catch (_) {}
    const title=String(data.title || 'المتحدة للرتان والأثاث');
    const options={
        body:String(data.body || 'لديك تحديث جديد من المتجر.'),
        icon:'/icon-192.png',
        badge:'/icon-192.png',
        tag:String(data.tag || 'elmothda-update'),
        data:{url:String(data.url || '/')}
    };
    event.waitUntil(self.registration.showNotification(title,options));
});
self.addEventListener('notificationclick',event=>{
    event.notification.close();
    const target=new URL(event.notification.data?.url || '/',self.location.origin).href;
    event.waitUntil(clients.matchAll({type:'window',includeUncontrolled:true}).then(windowClients=>{
        for (const client of windowClients) {
            if (client.url.startsWith(self.location.origin) && 'focus' in client) {
                return client.focus();
            }
        }
        return clients.openWindow(target);
    }));
});
