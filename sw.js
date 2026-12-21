/*
 * Service worker de JEA: guarda la pantalla para que abra sin señal.
 * Solo guarda archivos de este sitio. Nunca guarda respuestas del servidor
 * (los datos los maneja app.js y se borran al salir).
 * Al publicar una versión nueva, cambia VERSION (caché) y VERSION_APP (la que
 * ve el usuario, igual que en app.js) para que los teléfonos la tomen y avisen.
 */
'use strict';
var VERSION = 'jea-v11';
var VERSION_APP = '10';
var ARCHIVOS = ['./', 'index.html', 'estilos.css', 'config.js', 'busqueda.js', 'app.js', 'manifest.webmanifest', 'icono-192.png', 'icono-512.png'];

/** Avisa a las pantallas abiertas que se está instalando una versión nueva. */
function avisarPantallas() {
  return self.clients.matchAll({ includeUncontrolled: true, type: 'window' }).then(function (lista) {
    lista.forEach(function (c) { c.postMessage({ tipo: 'actualizando', version: VERSION_APP }); });
  }).catch(function () {});
}

self.addEventListener('install', function (ev) {
  ev.waitUntil(avisarPantallas().then(function () { return caches.open(VERSION); })
    .then(function (c) { return c.addAll(ARCHIVOS); }).then(function () { return self.skipWaiting(); }));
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
  if (req.method !== 'GET') return;
  var url = new URL(req.url);
  if (!esArchivoPropio(url)) return;
  // Primero la red (para tomar cambios); sin señal, lo guardado.
  ev.respondWith(fetch(req).then(function (resp) {
    if (resp.ok && resp.type === 'basic') { var copia = resp.clone(); caches.open(VERSION).then(function (c) { c.put(url.pathname, copia); }); }
    return resp;
  }).catch(function () {
    return caches.match(url.pathname).then(function (r) { return r || caches.match('index.html'); });
  }));
});
