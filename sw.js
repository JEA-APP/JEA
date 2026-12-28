/*
 * Service worker de JEA: guarda la pantalla para que abra sin señal.
 * Solo guarda archivos de este sitio. Nunca guarda respuestas del servidor
 * (los datos los maneja app.js y se borran al salir).
 * Al publicar una versión nueva, cambia VERSION (caché) y VERSION_APP (la que
 * ve el usuario) para que los teléfonos la tomen y avisen. VERSION_APP va igual en
 * app.js, en index.html (data-version) y en la primera línea de estilos.css: si no
 * coinciden, la versión no se instala.
 *
 * v19: la app abre con lo guardado, sin esperar a la red. La versión nueva se baja
 * completa por detrás a su propia caché y espera; se usa toda junta cuando la pantalla
 * lo pide ('usar'), así que nunca se mezclan archivos de dos versiones.
 */
'use strict';
var VERSION = 'jea-v28';
var VERSION_APP = '21';
importScripts('compartido.js');
var ARCHIVOS = ['./', 'index.html', 'estilos.css', 'falla.js', 'config.js', 'busqueda.js', 'compartido.js', 'app.js', 'manifest.webmanifest', 'icono-192.png', 'icono-512.png', 'icono-mascara-192.png', 'icono-mascara-512.png', 'logo-barra.svg', 'logo-barra-ancha.svg', 'logo-completo.svg'];

/** Avisa a las pantallas abiertas que se está instalando una versión nueva. */
function avisarPantallas() {
  return self.clients.matchAll({ includeUncontrolled: true, type: 'window' }).then(function (lista) {
    lista.forEach(function (c) { c.postMessage({ tipo: 'actualizando', version: VERSION_APP }); });
  }).catch(function () {});
}

/** Baja todos los archivos y los guarda solo si son todos de esta versión. */
var MARCAS = { 'index.html': 'data-version="' + VERSION_APP + '"', 'app.js': "VERSION_APP = '" + VERSION_APP + "'", 'estilos.css': '/* JEA ' + VERSION_APP + ' */' };
function llenar() {
  return Promise.all(ARCHIVOS.map(function (a) {
    return fetch(new Request(a, { cache: 'reload' })).then(function (r) {
      if (!r.ok) throw new Error('No se pudo bajar ' + a);
      // Se lee completo aquí: una respuesta sin leer ocupa su conexión y las demás se quedarían esperando.
      return r.arrayBuffer().then(function (b) {
        var marca = MARCAS[a === './' ? 'index.html' : a];
        if (marca && new TextDecoder().decode(b).indexOf(marca) < 0) throw new Error(a + ' es de otra versión');
        return [a, new Response(b, { headers: { 'Content-Type': r.headers.get('Content-Type') || 'application/octet-stream' } })];
      });
    });
  })).then(function (l) {
    return caches.open(VERSION).then(function (c) { return Promise.all(l.map(function (x) { return c.put(new URL(x[0], self.location.href).pathname, x[1]); })); });
  });
}

self.addEventListener('install', function (ev) {
  ev.waitUntil(caches.keys().then(function (claves) {
    // Hasta la 18 la pantalla no sabe pedir la versión nueva: ahí entra sola, como antes.
    var vieja = claves.some(function (k) { var m = /^jea-v(\d+)$/.exec(k); return m && Number(m[1]) < 25; });
    return (vieja ? avisarPantallas() : Promise.resolve()).then(llenar).then(function () { if (vieja) return self.skipWaiting(); });
  }));
});
// La pantalla ya puede cambiar de versión (nadie está escribiendo, o la persona tocó Actualizar).
self.addEventListener('message', function (ev) {
  if (ev.data && ev.data.tipo === 'usar') ev.waitUntil(self.skipWaiting());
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
  // v19: primero lo guardado de esta versión. Si el teléfono borró la caché, se toma de la red y se vuelve a llenar.
  ev.respondWith(caches.open(VERSION).then(function (c) { return c.match(url.pathname); }).catch(function () {}).then(function (r) {
    if (r) return r;
    if (req.mode === 'navigate') ev.waitUntil(llenar().catch(function () {}));
    return fetch(req);
  }));
});
