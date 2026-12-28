/*
 * v20: si la app no alcanza a abrir (un archivo llegó roto o algo falla al arrancar), en vez de quedarse en blanco
 * o en "Cargando…" sale un aviso claro con "Intentar otra vez". Va aparte y antes de app.js para que funcione
 * aunque app.js no pueda correr. No borra nada de lo guardado en el equipo.
 */
(function () {
  'use strict';
  var VERSION = '20', anotado = false, lista = false;

  /** El error se deja anotado como los demás: app.js se lo manda a Soporte en cuanto logra abrir. */
  function anotar(mensaje) {
    if (anotado) return;
    anotado = true;
    try {
      var l = JSON.parse(localStorage.getItem('jea_errores') || '[]') || [];
      if (l.length < 20) l.push({ mensaje: ('No abrió: ' + mensaje).slice(0, 300), donde: '', seccion: 'Al abrir', version: VERSION, veces: 1 });
      localStorage.setItem('jea_errores', JSON.stringify(l));
    } catch (e) { /* sin almacén no se anota */ }
  }

  function mostrar() {
    var v = document.getElementById('vista');
    // La marca data-abriendo la quita app.js cuando abrió completa: si sigue, no abrió.
    if (lista || !v || !v.querySelector('[data-abriendo]')) return;
    lista = true;
    anotar('la pantalla no terminó de cargar');
    v.innerHTML = '<div class="panel falla" role="alert"><h2>JEA no pudo abrir</h2><p>Revisa la señal e intenta otra vez. Lo que tengas guardado en este equipo no se borra.</p>' +
      '<p class="sub">Si sigue igual, avísale a Soporte.</p><button type="button" class="btn" id="faOtra">Intentar otra vez</button></div>';
    document.getElementById('faOtra').onclick = function () { location.reload(); };
  }

  window.addEventListener('error', function (ev) {
    var v = document.getElementById('vista');
    if (v && !v.querySelector('[data-abriendo]')) return;
    var t = ev && ev.target, archivo = t && t.src ? String(t.src).split('/').pop().split('?')[0] : '';
    anotar(archivo ? 'no cargó ' + archivo : String((ev && ev.message) || 'error al abrir'));
  }, true);
  // Al terminar de cargar la página, app.js ya corrió (o falló).
  window.addEventListener('load', function () { setTimeout(mostrar, 0); });
  setTimeout(mostrar, 20000);
})();
