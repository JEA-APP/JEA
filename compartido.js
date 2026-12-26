/*
 * Archivos que alguien comparte con JEA desde otra app (por ejemplo, una factura desde WhatsApp en Android).
 * El service worker los guarda aquí y la app los toma en cuanto hay una sesión abierta. Traen costos y datos de
 * proveedores, así que esperan cifrados, solo en este teléfono, máximo 30 minutos, y se borran al tomarlos.
 */
(function (raiz) {
  'use strict';
  var BASE = 'jea_compartido', DURA_MS = 30 * 60000, MAX_ARCHIVOS = 10, MAX_BYTES = 5 * 1024 * 1024;

  function abrir() {
    return new Promise(function (bien, mal) {
      if (!raiz.indexedDB || !raiz.crypto || !raiz.crypto.subtle) return mal(new Error('sin soporte'));
      var p = raiz.indexedDB.open(BASE, 1);
      p.onupgradeneeded = function () { p.result.createObjectStore('archivos', { autoIncrement: true }); p.result.createObjectStore('clave'); };
      p.onsuccess = function () { bien(p.result); };
      p.onerror = function () { mal(p.error); };
    });
  }
  /** hacer(store) devuelve una petición (o nada); se resuelve con su resultado al terminar la transacción. */
  function con(db, almacen, modo, hacer) {
    return new Promise(function (bien, mal) {
      var t = db.transaction(almacen, modo), r = hacer(t.objectStore(almacen));
      t.oncomplete = function () { bien(r && r.result); };
      t.onerror = t.onabort = function () { mal(t.error); };
    });
  }
  /** Llave de este teléfono: no se puede exportar. */
  function llave(db) {
    return con(db, 'clave', 'readonly', function (s) { return s.get('k'); }).then(function (k) {
      if (k) return k;
      return raiz.crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']).then(function (n) {
        return con(db, 'clave', 'readwrite', function (s) { s.put(n, 'k'); }).then(function () { return n; });
      });
    });
  }
  function cifrar(k, bytes) {
    var iv = raiz.crypto.getRandomValues(new Uint8Array(12));
    return raiz.crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv }, k, bytes).then(function (d) { return { iv: iv, d: d }; });
  }
  function abrirCaja(k, x) { return raiz.crypto.subtle.decrypt({ name: 'AES-GCM', iv: x.iv }, k, x.d); }

  /** Guarda los archivos (File). Lo que hubiera sin tomar se reemplaza. Devuelve cuántos quedaron. */
  function guardar(archivos) {
    archivos = archivos || [];
    if (archivos.length > MAX_ARCHIVOS || archivos.some(function (a) { return a.size > MAX_BYTES; })) return Promise.reject(new Error('tamaño'));
    if (!archivos.length) return Promise.resolve(0);
    return abrir().then(function (db) {
      return llave(db).then(function (k) {
        return Promise.all(archivos.map(function (a) {
          return a.arrayBuffer().then(function (b) {
            return Promise.all([cifrar(k, b), cifrar(k, new TextEncoder().encode(String(a.name || 'archivo').slice(0, 120)))]);
          }).then(function (r) { return { t: Date.now(), dato: r[0], nombre: r[1] }; });
        }));
      }).then(function (l) {
        return con(db, 'archivos', 'readwrite', function (s) { s.clear(); l.forEach(function (x) { s.add(x); }); }).then(function () { return l.length; });
      }).finally(function () { db.close(); });
    });
  }

  /** Toma lo que esperaba y lo borra: [{ nombre, buf }]. Lo de hace más de 30 minutos se borra sin abrirlo. */
  function sacar() {
    if (!raiz.indexedDB) return Promise.resolve([]);
    return abrir().then(function (db) {
      var lista = [];
      return con(db, 'archivos', 'readwrite', function (s) { var r = s.getAll(); r.onsuccess = function () { lista = r.result || []; s.clear(); }; }).then(function () {
        lista = lista.filter(function (x) { return Date.now() - x.t < DURA_MS; });
        if (!lista.length) return [];
        return llave(db).then(function (k) {
          return Promise.all(lista.map(function (x) {
            return Promise.all([abrirCaja(k, x.dato), abrirCaja(k, x.nombre)]).then(function (r) { return { nombre: new TextDecoder().decode(r[1]), buf: r[0] }; });
          }));
        });
      }).finally(function () { db.close(); });
    });
  }

  function borrar() {
    if (!raiz.indexedDB) return Promise.resolve();
    return abrir().then(function (db) { return con(db, 'archivos', 'readwrite', function (s) { s.clear(); }).finally(function () { db.close(); }); });
  }

  raiz.JEACompartido = { guardar: guardar, sacar: sacar, borrar: borrar };
})(typeof self !== 'undefined' ? self : this);
