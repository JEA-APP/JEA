/*
 * Service worker de JEA: guarda la pantalla para que abra sin señal.
 * Solo guarda archivos de este sitio. Nunca guarda respuestas del servidor
 * (los datos los maneja app.js y se borran al salir).
 * Al publicar una versión nueva, cambia VERSION (caché) y VERSION_APP (la que
 * ve el usuario, igual que en app.js) para que los teléfonos la tomen y avisen.
 */
'use strict';
var VERSION = 'jea-v22';
var VERSION_APP = '17';
var ESPERA_RED = 2500;
importScripts('compartido.js');
var ARCHIVOS = ['./', 'index.html', 'estilos.css', 'config.js', 'busqueda.js', 'compartido.js', 'app.js', 'manifest.webmanifest', 'icono-192.png', 'icono-512.png', 'icono-mascara-192.png', 'icono-mascara-512.png', 'logo-barra.svg', 'logo-barra-ancha.svg', 'logo-completo.svg'];

/** Avisa a las pantallas abiertas que se está instalando una versión nueva. */
function avisarPantallas() {
  return self.clients.matchAll({ includeUncontrolled: true, type: 'window' }).then(function (lista) {
    lista.forEach(function (c) { c.postMessage({ tipo: 'actualizando', version: VERSION_APP }); });
  }).catch(function () {});
}

self.addEventListener('install', function (ev) {
  ev.waitUntil(avisarPantallas().then(function () { return caches.open(VERSION); })
    .then(function (c) { return c.addAll(ARCHIVOS.map(function (a) { return new Request(a, { cache: 'reload' }); })); }).then(function () { return self.skipWaiting(); }));
});

self.addEventListener('activate', function (ev) {
  ev.waitUntil(caches.keys().then(function (claves) {
    return Promise.all(claves.filter(function (k) { return k !== VERSION; }).map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});

/** Solo los archivos de la lista, y solo de este sitio. */
function esArchivoPropio(url) {
  if (url.origin !== self.location.origin) return false;
  var base = new URL('./', self.location.href).pathname;
  if (url.pathname.indexOf(base) !== 0) return false;
  var nombre = url.pathname.slice(base.length);
  return nombre === '' || ARCHIVOS.indexOf(nombre) >= 0;
}

self.addEventListener('fetch', function (ev) {
  var req = ev.request;
  var url = new URL(req.url);
  // v14: un archivo compartido desde WhatsApp u otra app (Android): se guarda cifrado un rato y se abre en Entradas.
  if (req.method === 'POST' && url.origin === self.location.origin && url.pathname === new URL('./compartir', self.location.href).pathname) {
    ev.respondWith(req.formData().then(function (f) {
      return self.JEACompartido.guardar(f.getAll('archivos').filter(function (x) { return x && typeof x === 'object' && x.size; }));
    }).then(function (n) { return n ? '1' : 'nada'; }, function () { return 'error'; }).then(function (r) { return Response.redirect('./?compartido=' + r, 303); }));
    return;
  }
  if (req.method !== 'GET') return;
  if (!esArchivoPropio(url)) return;
  // Primero la red (para tomar cambios); sin señal, lo guardado. v13: con señal lenta no se espera más de
  // 2.5 segundos: se abre lo guardado y lo que llegue de la red queda listo para la próxima vez.
  var deRed = fetch(req).then(function (resp) {
    if (resp.ok && resp.type === 'basic') { var copia = resp.clone(); caches.open(VERSION).then(function (c) { c.put(url.pathname, copia); }).catch(function () {}); }
    return resp;
  });
  function guardado() { return caches.open(VERSION).then(function (c) { return c.match(url.pathname); }); }
  ev.waitUntil(deRed.catch(function () {}));
  ev.respondWith(new Promise(function (ok, mal) {
    var listo = false;
    function dar(r) { if (!listo && r) { listo = true; ok(r); } }
    setTimeout(function () { if (!listo) guardado().then(dar, function () {}); }, ESPERA_RED);
    deRed.then(dar, function (e) {
      guardado().then(function (r) { return r || caches.match('index.html'); }).then(function (r) { if (r) dar(r); else mal(e); }, mal);
    });
  }));
});
