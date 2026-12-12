/*
 * JEA: pantalla (app instalable). Vive en GitHub Pages y habla con el servidor
 * de Apps Script por HTTP. Reglas:
 * - Todo lo que viene del servidor se escapa antes de mostrarse (esc).
 * - La dirección del servidor no está en este código: llega una sola vez por
 *   el enlace que manda el administrador (#api=...) y solo se acepta si su
 *   huella SHA-256 coincide con la de config.js. Así nadie puede mandar un
 *   enlace falso que envíe los PIN a otro servidor.
 * - El servidor revisa la sesión y el rol en cada llamada; esconder botones
 *   aquí es solo comodidad, no seguridad.
 * - Sin señal se pueden ver los últimos datos descargados; guardar necesita señal.
 */
(function () {
  'use strict';

  // No se deja abrir dentro de otra página (evita que la tapen para robar clics).
  if (window.top !== window.self) {
    document.documentElement.textContent = '';
    return;
  }

  var CONFIG = window.JEA_CONFIG || {};
  var FORMATO_URL = /^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]{20,120}\/exec$/;
  var LECTURAS = { datosBase: true, listarProductos: true, listarUbicaciones: true, existencias: true, historialLote: true, listarLotes: true };
  var ESPERA_MS = 30000;

  var estado = { api: null, token: null, caduca: 0, usuario: null, productos: [], ubicaciones: [], vista: 'existencias', sinSenal: false, listo: false };
  var $vista = document.getElementById('vista');

  // ---------- utilidades ----------

  function esc(v) {
    return String(v === null || v === undefined ? '' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function leer(clave) { try { return JSON.parse(localStorage.getItem(clave)); } catch (e) { return null; } }
  function escribir(clave, valor) { try { if (valor === null) localStorage.removeItem(clave); else localStorage.setItem(clave, JSON.stringify(valor)); } catch (e) {} }

  function huella(texto) {
    var bytes = new TextEncoder().encode(texto);
    return crypto.subtle.digest('SHA-256', bytes).then(function (h) {
      return Array.prototype.map.call(new Uint8Array(h), function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
    });
  }

  /** Acepta una dirección de servidor solo si tiene el formato y la huella esperados. */
  function servidorValido(url) {
    if (typeof url !== 'string' || !FORMATO_URL.test(url) || !/^[0-9a-f]{64}$/.test(CONFIG.apiSha256 || '')) return Promise.resolve(false);
    return huella(url).then(function (h) { return h === CONFIG.apiSha256; });
  }

  function claveCache(accion, datos) {
    return 'jea_cache:' + (estado.usuario ? estado.usuario.id : '') + ':' + accion + ':' + JSON.stringify(datos || {});
  }

  function marcarSenal(sin) {
    estado.sinSenal = sin;
    document.getElementById('senal').classList.toggle('oculto', !sin);
  }

  function llamar(accion, datos) {
    datos = datos || {};
    if (!estado.api) return Promise.reject(new Error('Falta configurar el servidor.'));
    var control = typeof AbortController === 'function' ? new AbortController() : null;
    var reloj = control ? setTimeout(function () { control.abort(); }, ESPERA_MS) : null;
    return fetch(estado.api, {
      method: 'POST',
      // text/plain evita la consulta previa de CORS, que Apps Script no contesta.
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ accion: accion, datos: datos, token: estado.token }),
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'follow',
      referrerPolicy: 'no-referrer',
      signal: control ? control.signal : undefined
    }).then(function (resp) {
      if (!resp.ok) throw new Error('red');
      return resp.json();
    }).then(function (r) {
      if (reloj) clearTimeout(reloj);
      marcarSenal(false);
      if (r && r.ok) {
        if (LECTURAS[accion]) escribir(claveCache(accion, datos), { fecha: Date.now(), data: r.data });
        return r.data;
      }
      if (r && r.codigo === 'SESION' && accion !== 'login') salir(true);
      if (r && r.codigo === 'CAMBIAR_PIN') pantallaCambiarPin();
      throw Object.assign(new Error((r && r.error) || 'Error desconocido.'), { servidor: true });
    }, function () {
      if (reloj) clearTimeout(reloj);
      marcarSenal(true);
      var guardado = LECTURAS[accion] ? leer(claveCache(accion, datos)) : null;
      if (guardado) return guardado.data;
      throw new Error(LECTURAS[accion] ? 'Sin señal y sin datos guardados de esta pantalla.' : 'Sin señal. Para guardar necesitas conexión.');
    });
  }

  var temporizador;
  function avisar(texto, esError) {
    var a = document.getElementById('aviso');
    a.textContent = texto;
    a.className = 'aviso' + (esError ? ' error' : '');
    clearTimeout(temporizador);
    temporizador = setTimeout(function () { a.className = 'aviso oculto'; }, esError ? 6000 : 3500);
  }

  function guardarSesion() {
    escribir('jea_sesion', estado.token ? { token: estado.token, caduca: estado.caduca, usuario: estado.usuario } : null);
  }

  /** Borra todo lo guardado en este teléfono menos la dirección del servidor. */
  function borrarDatosLocales() {
    try {
      Object.keys(localStorage).forEach(function (k) { if (k.indexOf('jea_cache:') === 0 || k === 'jea_sesion') localStorage.removeItem(k); });
    } catch (e) {}
  }

  function puede(roles) { return estado.usuario && roles.split(',').indexOf(estado.usuario.rol) >= 0; }

  /** Fecha AAAA-MM-DD del teléfono (hora local, no UTC) más `dias`. */
  function hoyMas(dias) {
    var d = new Date(); d.setDate(d.getDate() + dias);
    return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2);
  }

  /** Días que faltan para la caducidad (negativo si ya caducó); null si no tiene. */
  function diasParaCaducar(cad) {
    if (!cad || !/^\d{4}-\d{2}-\d{2}/.test(cad)) return null;
    return Math.round((Date.parse(String(cad).slice(0, 10)) - Date.parse(hoyMas(0))) / 86400000);
  }

  function etiquetaCaducidad(cad) {
    if (!cad) return '<span class="etq">Sin caducidad</span>';
    var clase = cad < hoyMas(0) ? 'caduca' : (cad <= hoyMas(90) ? 'pronto' : '');
    return '<span class="etq ' + clase + '">Cad. ' + esc(cad) + '</span>';
  }

  function opciones(lista, valor, vacio) {
    return (vacio ? '<option value="">' + esc(vacio) + '</option>' : '') + lista.map(function (o) {
      return '<option value="' + esc(o.valor) + '"' + (o.valor === valor ? ' selected' : '') + '>' + esc(o.texto) + '</option>';
    }).join('');
  }

  function opcionesProductos(valor) {
    return opciones(estado.productos.filter(function (p) { return p.activo === 'SI'; }).map(function (p) {
      return { valor: p.id, texto: p.nombre + ' · ' + p.sku };
    }), valor, 'Elige un producto');
  }

  /** Al escanear en un selector de producto, elige ese producto (si está activo). */
  function elegirPorCodigo(idSelect, codigo, alElegir) {
    var sel = document.getElementById(idSelect);
    if (!sel) return;
    var p = productoPorCodigo(codigo);
    if (!p) return avisar('Ningún producto tiene el código ' + codigo + '.', true);
    if (p.activo !== 'SI') return avisar(p.nombre + ' está inactivo en el catálogo.', true);
    sel.value = p.id;
    avisar(p.nombre);
    if (alElegir) alElegir();
  }

  function opcionesUbicaciones(valor, filtro) {
    return opciones(estado.ubicaciones.filter(function (u) { return u.activo === 'SI' && (!filtro || filtro(u)); }).map(function (u) {
      return { valor: u.id, texto: u.nombre };
    }), valor, 'Elige');
  }

  function formulario(id) {
    var f = document.getElementById(id);
    var datos = {};
    Array.prototype.forEach.call(f.elements, function (el) { if (el.name) datos[el.name] = el.value; });
    return datos;
  }

  function enviando(boton, si, texto) { boton.disabled = si; boton.dataset.texto = boton.dataset.texto || boton.textContent; boton.textContent = si ? (texto || 'Guardando…') : boton.dataset.texto; }

  /** Catálogo y almacenes en una sola llamada. */
  function cargarBase() {
    return llamar('datosBase').then(function (r) { return [r.productos, r.ubicaciones]; }, function (e) {
      // Sin señal y sin esta llamada guardada todavía (o servidor anterior): las dos llamadas de antes.
      if (e && e.servidor && !/Acción desconocida/.test(e.message)) throw e;
      return Promise.all([llamar('listarProductos'), llamar('listarUbicaciones')]);
    }).then(function (r) {
      estado.productos = r[0].sort(function (a, b) { return a.nombre.localeCompare(b.nombre); });
      estado.ubicaciones = r[1].sort(function (a, b) { return a.tipo === b.tipo ? a.nombre.localeCompare(b.nombre) : (a.tipo === 'GENERAL' ? -1 : 1); });
    });
  }

  // ---------- productos por código de barras ----------

  /** Busca el producto con ese código de barras (o clave). Acepta EAN-13 y UPC-A (12 dígitos) del mismo producto. */
  function productoPorCodigo(codigo) {
    codigo = String(codigo || '').trim();
    if (!codigo) return null;
    var opciones = [codigo];
    if (/^\d{12}$/.test(codigo)) opciones.push('0' + codigo);
    if (/^0\d{12}$/.test(codigo)) opciones.push(codigo.slice(1));
    var clave = codigo.toUpperCase();
    return estado.productos.filter(function (p) {
      return (p.codigo_barras && opciones.indexOf(String(p.codigo_barras).trim()) >= 0) || String(p.sku || '').toUpperCase() === clave;
    })[0] || null;
  }

  function productoPorId(id) { return estado.productos.filter(function (p) { return p.id === id; })[0] || null; }

  /** Texto en el que busca el buscador: nombre, clave y código de barras. */
  function textoBusqueda(nombre, sku, codigo) { return (nombre + ' ' + sku + ' ' + (codigo || '')).toLowerCase(); }

  // ---------- escáner de código de barras (se usa en todo lo que tenga que ver con producto) ----------
  //
  // Usa el lector de códigos que trae Chrome en Android (BarcodeDetector): funciona sin señal
  // y sin descargar nada. Donde no existe (o no hay permiso de cámara) se escribe el código a mano.
  // Uso: botonEscaner('id') en el HTML y luego conEscaner('id', function (codigo) { ... }).

  var FORMATOS_CODIGO = ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128'];
  var escaner = { abierto: false, flujo: null, detector: null, alLeer: null, reloj: null, despues: null };
  var ignorarPop = 0;

  function botonEscaner(id) {
    return '<button type="button" class="btn-esc" id="' + esc(id) + '" aria-label="Escanear código de barras">Escanear</button>';
  }

  function conEscaner(idBoton, alLeer) {
    var b = document.getElementById(idBoton);
    if (b) b.onclick = function () { abrirEscaner(alLeer); };
  }

  function camaraDisponible() {
    return typeof window.BarcodeDetector === 'function' && !!navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function';
  }

  function mensajeEscaner(texto) { document.getElementById('escMsg').textContent = texto; }

  function abrirEscaner(alLeer) {
    if (escaner.abierto) return;
    escaner.abierto = true;
    escaner.alLeer = alLeer;
    // El botón Atrás del teléfono cierra el escáner en vez de salir de la pantalla.
    history.pushState(Object.assign({}, history.state, { escaner: true }), '');
    document.getElementById('escaner').classList.remove('oculto');
    document.getElementById('escCamara').classList.add('oculto');
    document.getElementById('escCodigo').value = '';
    if (!camaraDisponible()) {
      mensajeEscaner('Este navegador no puede leer códigos con la cámara. Escribe el código.');
      return;
    }
    mensajeEscaner('Abriendo la cámara…');
    var BD = window.BarcodeDetector;
    Promise.resolve(typeof BD.getSupportedFormats === 'function' ? BD.getSupportedFormats() : FORMATOS_CODIGO).then(function (soportados) {
      var formatos = FORMATOS_CODIGO.filter(function (f) { return soportados.indexOf(f) >= 0; });
      if (!formatos.length) throw new Error('formatos');
      escaner.detector = new BD({ formats: formatos });
      return navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
    }).then(function (flujo) {
      if (!escaner.abierto) { flujo.getTracks().forEach(function (t) { t.stop(); }); return; }
      escaner.flujo = flujo;
      var video = document.getElementById('escVideo');
      video.srcObject = flujo;
      document.getElementById('escCamara').classList.remove('oculto');
      mensajeEscaner('Apunta la cámara al código de barras.');
      return Promise.resolve(video.play()).then(buscarCodigo);
    }).catch(function (e) {
      if (!escaner.abierto) return;
      document.getElementById('escCamara').classList.add('oculto');
      mensajeEscaner(e && e.name === 'NotAllowedError'
        ? 'No hay permiso para usar la cámara. Escribe el código, o da permiso de cámara a esta página en el navegador.'
        : 'No se pudo abrir la cámara. Escribe el código.');
    });
  }

  function buscarCodigo() {
    if (!escaner.abierto || !escaner.detector) return;
    var video = document.getElementById('escVideo');
    function otraVez() { if (escaner.abierto) escaner.reloj = setTimeout(buscarCodigo, 200); }
    if (video.readyState < 2) return otraVez();
    escaner.detector.detect(video).then(function (r) {
      var codigo = (r || []).map(function (x) { return String(x.rawValue || '').trim(); }).filter(Boolean)[0];
      if (codigo) leido(codigo); else otraVez();
    }, otraVez);
  }

  function leido(codigo) {
    if (!escaner.abierto) return;
    if (navigator.vibrate) { try { navigator.vibrate(80); } catch (e) {} }
    var fn = escaner.alLeer;
    cerrarEscaner(true, function () { fn(codigo); });
  }

  /** Cierra el escáner. Con regresar=true quita también su paso del historial y después llama a `despues`. */
  function cerrarEscaner(regresar, despues) {
    if (!escaner.abierto) return;
    escaner.abierto = false;
    clearTimeout(escaner.reloj);
    if (escaner.flujo) escaner.flujo.getTracks().forEach(function (t) { t.stop(); });
    escaner.flujo = null; escaner.detector = null; escaner.alLeer = null;
    var video = document.getElementById('escVideo');
    if (video.srcObject) { try { video.pause(); } catch (e) {} video.srcObject = null; }
    document.getElementById('escaner').classList.add('oculto');
    if (regresar && history.state && history.state.escaner) {
      escaner.despues = despues || null;
      ignorarPop++;
      history.back();
    } else if (despues) {
      despues();
    }
  }

  function prepararEscaner() {
    document.getElementById('escCerrar').onclick = function () { cerrarEscaner(true); };
    document.getElementById('fEsc').onsubmit = function (ev) {
      ev.preventDefault();
      var codigo = document.getElementById('escCodigo').value.trim();
      if (!/^[0-9A-Za-z-]{3,40}$/.test(codigo)) return mensajeEscaner('Escribe el código completo (solo números y letras).');
      leido(codigo);
    };
  }

  // ---------- navegación con el botón Atrás ----------
  //
  // Cada pantalla queda en el historial del navegador: Atrás regresa a la anterior
  // dentro de la app y solo sale desde la primera (Existencias).

  function mostrar(st) {
    st = st && st.p ? st : { p: 'existencias' };
    estado.vista = st.p;
    var pestana = { historial: 'existencias', producto: 'catalogo' }[st.p] || st.p;
    Array.prototype.forEach.call(document.querySelectorAll('#menu button'), function (b) { b.classList.toggle('activo', b.dataset.vista === pestana); });
    if (st.p === 'historial') return verHistorial(st.lote);
    if (st.p === 'producto') return formProducto(st.id);
    ({ existencias: vistaExistencias, catalogo: vistaCatalogo, mover: vistaMover, conteo: vistaConteo, ajustes: vistaAjustes }[st.p] || vistaExistencias)(st);
  }

  /** Abre una pantalla nueva y la agrega al historial (si no es la que ya está). */
  function abrir(st) {
    var actual = history.state || {};
    if (actual.p !== st.p || actual.lote !== st.lote || actual.id !== st.id) history.pushState(st, '');
    mostrar(st);
  }

  function ir(vista) { abrir({ p: vista }); }

  /** Desde una pantalla de detalle, vuelve a la anterior. */
  function regresar(defecto) {
    var actual = history.state || {};
    if (actual.p === 'historial' || actual.p === 'producto') history.back();
    else ir(defecto);
  }

  /** Recuerda filtros de la pantalla actual, para que Atrás la deje como estaba. */
  function recordar(cambios) {
    var actual = history.state;
    if (!actual || actual.escaner) return;
    history.replaceState(Object.assign({}, actual, cambios), '');
  }

  window.addEventListener('popstate', function (ev) {
    if (ignorarPop > 0) {
      ignorarPop--;
      var despues = escaner.despues; escaner.despues = null;
      if (despues) despues();
      return;
    }
    if (escaner.abierto) { cerrarEscaner(false); return; }
    if (!estado.listo) return;
    mostrar(ev.state);
  });

  // ---------- servidor y sesión ----------

  function pantallaSinServidor() {
    document.getElementById('menu').classList.add('oculto');
    $vista.innerHTML = '<div class="panel"><h2>Falta conectar este teléfono</h2>' +
      '<p>Abre el enlace que te mandó el administrador de JEA. Solo se hace una vez por teléfono.</p></div>';
  }

  function pantallaLogin() {
    document.getElementById('menu').classList.add('oculto');
    document.getElementById('quien').textContent = '';
    $vista.innerHTML =
      '<div class="panel"><h2>Entrar</h2><form id="fLogin">' +
      '<label for="lgUsuario">Usuario</label><input id="lgUsuario" name="usuario" autocomplete="username" autocapitalize="none" maxlength="30" required>' +
      '<label for="lgPin">PIN</label><input id="lgPin" name="pin" type="password" inputmode="numeric" autocomplete="current-password" maxlength="8" required>' +
      '<button class="btn" type="submit">Entrar</button></form></div>';
    document.getElementById('fLogin').onsubmit = function (ev) {
      ev.preventDefault();
      var b = ev.target.querySelector('button'); enviando(b, true, 'Entrando…');
      llamar('login', formulario('fLogin')).then(function (r) {
        estado.token = r.token; estado.caduca = r.caduca; estado.usuario = r.usuario; guardarSesion();
        $vista.innerHTML = '<div class="panel"><p>Cargando…</p></div>';
        iniciar();
      }).catch(function (e) { enviando(b, false); avisar(e.message, true); });
    };
  }

  /** Guarda la sesión nueva que da el servidor al cambiar el PIN. */
  function cambiarPin(form, listo) {
    return llamar('cambiarPin', formulario(form)).then(function (r) {
      estado.token = r.token; estado.caduca = r.caduca; estado.usuario = r.usuario; guardarSesion();
      listo();
    });
  }

  /** Con PIN temporal (usuario nuevo o PIN puesto por el admin) primero hay que cambiarlo. */
  function pantallaCambiarPin() {
    document.getElementById('menu').classList.add('oculto');
    $vista.innerHTML =
      '<div class="panel"><h2>Cambia tu PIN</h2><p class="sub">Tu PIN es temporal. Elige uno nuevo que solo tú sepas.</p><form id="fPinNuevo">' +
      '<label for="pnActual">PIN temporal</label><input id="pnActual" name="pin_actual" type="password" inputmode="numeric" autocomplete="current-password" maxlength="8" required>' +
      '<label for="pnNuevo">PIN nuevo (6 a 8 dígitos)</label><input id="pnNuevo" name="pin_nuevo" type="password" inputmode="numeric" autocomplete="new-password" maxlength="8" required>' +
      '<button class="btn" type="submit">Guardar PIN</button></form>' +
      '<button class="btn sec" type="button" id="salirPin">Salir</button></div>';
    document.getElementById('fPinNuevo').onsubmit = function (ev) {
      ev.preventDefault();
      var b = ev.target.querySelector('button'); enviando(b, true);
      cambiarPin('fPinNuevo', function () { avisar('PIN guardado.'); iniciar(); })
        .catch(function (e) { enviando(b, false); avisar(e.message, true); });
    };
    document.getElementById('salirPin').onclick = function () { salir(false); };
  }

  function salir(silencioso) {
    if (estado.token && !silencioso) llamar('logout').catch(function () {});
    estado.token = null; estado.usuario = null; estado.caduca = 0; estado.listo = false;
    if (escaner.abierto) cerrarEscaner(false);
    borrarDatosLocales();
    pantallaLogin();
  }

  function iniciar() {
    estado.listo = false;
    if (estado.usuario.debe_cambiar === 'SI') return pantallaCambiarPin();
    document.getElementById('quien').textContent = estado.usuario.nombre + ' · ' + estado.usuario.rol;
    var menu = document.getElementById('menu');
    menu.classList.remove('oculto');
    Array.prototype.forEach.call(menu.querySelectorAll('button'), function (b) {
      b.classList.toggle('oculto', !!b.dataset.roles && !puede(b.dataset.roles));
      b.onclick = function () { if (estado.listo) ir(b.dataset.vista); };
    });
    // La tarjeta de entrada se quita de inmediato; mientras llegan los datos se ve "Cargando…".
    $vista.innerHTML = '<div class="panel"><p>Cargando…</p></div>';
    cargarBase().then(function () {
      estado.listo = true;
      history.replaceState({ p: 'existencias' }, '');
      mostrar({ p: 'existencias' });
    }).catch(function (e) {
      if (!estado.token) return;
      $vista.innerHTML = '<div class="panel"><p>' + esc(e.message) + '</p><button class="btn" type="button" id="reintentar">Intentar de nuevo</button></div>';
      document.getElementById('reintentar').onclick = iniciar;
    });
  }

  // ---------- existencias ----------

  // Tramos de caducidad para Existencias (días que faltan; los colores de las etiquetas no cambian).
  var TRAMOS = [
    { id: 'caducados', texto: 'Caducados', entra: function (d) { return d !== null && d < 0; } },
    { id: 'd30', texto: '30 días o menos', entra: function (d) { return d !== null && d >= 0 && d <= 30; } },
    { id: 'd60', texto: '31 a 60 días', entra: function (d) { return d !== null && d > 30 && d <= 60; } },
    { id: 'd90', texto: '61 a 90 días', entra: function (d) { return d !== null && d > 60 && d <= 90; } },
    { id: 'todos', texto: 'Todos', entra: function () { return true; } }
  ];

  function vistaExistencias(st) {
    st = st || {};
    var tramo = TRAMOS.some(function (t) { return t.id === st.tramo; }) ? st.tramo : 'todos';
    $vista.innerHTML =
      '<h2>Existencias</h2><div class="panel"><div class="fila">' +
      '<div><label for="exUb">Ubicación</label><select id="exUb">' + opcionesUbicaciones(st.ub || '').replace('>Elige<', '>Todas<') + '</select></div>' +
      '<div><label for="exBus">Buscar</label><div class="con-esc"><input id="exBus" placeholder="Nombre, clave o código"' + (st.q ? ' value="' + esc(st.q) + '"' : '') + '>' + botonEscaner('exEsc') + '</div></div></div>' +
      '<div id="exTramos" class="tramos" role="group" aria-label="Filtrar por caducidad"></div></div>' +
      '<ul id="exLista" class="lista"><li>Cargando…</li></ul>';
    var datos = null;
    function pintar() {
      if (!datos) return;
      var q = document.getElementById('exBus').value.trim().toLowerCase();
      var buscadas = datos.filter(function (e) {
        var p = productoPorId(e.producto_id);
        return !q || textoBusqueda(e.producto, e.sku, p && p.codigo_barras).indexOf(q) >= 0;
      });
      // Conteo de lotes en cada tramo (con la ubicación y la búsqueda actuales).
      document.getElementById('exTramos').innerHTML = TRAMOS.map(function (t) {
        var n = buscadas.filter(function (e) { return t.entra(diasParaCaducar(e.caducidad)); }).length;
        return '<button type="button" class="tramo tramo-' + t.id + (t.id === tramo ? ' activo' : '') + '" data-tramo="' + t.id + '" aria-pressed="' + (t.id === tramo) + '">' +
          esc(t.texto) + ' <b>' + n + '</b></button>';
      }).join('');
      Array.prototype.forEach.call(document.querySelectorAll('#exTramos button'), function (b) {
        b.onclick = function () { tramo = b.dataset.tramo; recordar({ tramo: tramo }); pintar(); };
      });
      var def = TRAMOS.filter(function (t) { return t.id === tramo; })[0];
      var filas = buscadas.filter(function (e) { return def.entra(diasParaCaducar(e.caducidad)); });
      // En un tramo, primero lo que caduca antes.
      if (tramo !== 'todos') filas.sort(function (a, b) {
        if (a.caducidad !== b.caducidad) return a.caducidad < b.caducidad ? -1 : 1;
        return a.producto.localeCompare(b.producto);
      });
      document.getElementById('exLista').innerHTML = filas.length ? filas.map(function (e) {
        return '<li class="clic" data-lote="' + esc(e.lote_id) + '"><strong>' + esc(e.producto) + '</strong> <span class="sub">' + esc(e.sku) + '</span>' +
          '<div class="sub">' + esc(e.ubicacion) + ' · Lote ' + esc(e.lote) + ' ' + etiquetaCaducidad(e.caducidad) + '</div>' +
          '<div class="cant"><span>Facturado: <b>' + esc(e.cant_facturada) + '</b></span><span>No facturado: <b>' + esc(e.cant_no_facturada) + '</b></span></div></li>';
      }).join('') : '<li>No hay existencias con ese filtro.</li>';
      Array.prototype.forEach.call(document.querySelectorAll('#exLista li[data-lote]'), function (li) {
        li.onclick = function () { abrir({ p: 'historial', lote: li.dataset.lote }); };
      });
    }
    function cargar() {
      var ub = document.getElementById('exUb').value;
      recordar({ ub: ub });
      llamar('existencias', { ubicacion_id: ub }).then(function (r) { datos = r; pintar(); })
        .catch(function (e) { avisar(e.message, true); });
    }
    document.getElementById('exUb').onchange = cargar;
    document.getElementById('exBus').oninput = function () { recordar({ q: this.value }); pintar(); };
    conEscaner('exEsc', function (codigo) {
      var p = productoPorCodigo(codigo);
      var caja = document.getElementById('exBus');
      if (!caja) return;
      caja.value = p && p.codigo_barras ? String(p.codigo_barras) : codigo;
      recordar({ q: caja.value });
      pintar();
      if (!p) avisar('Ningún producto tiene el código ' + codigo + '.', true);
    });
    cargar();
  }

  function verHistorial(loteId) {
    $vista.innerHTML = '<h2>Historial del lote</h2><button class="btn sec" id="volver">Volver</button><div id="hist" class="panel">Cargando…</div>';
    document.getElementById('volver').onclick = function () { regresar('existencias'); };
    llamar('historialLote', { lote_id: loteId }).then(function (r) {
      document.getElementById('hist').innerHTML = r.length ? '<table><tr><th>Fecha</th><th>Tipo</th><th>De → a</th><th>F</th><th>NF</th><th>Quién</th></tr>' + r.map(function (m) {
        return '<tr><td>' + esc(m.fecha.replace('T', ' ')) + '</td><td>' + esc(m.tipo) + '</td><td>' + esc((m.origen || '—') + ' → ' + (m.destino || '—')) + '</td><td>' + esc(m.cant_facturada) + '</td><td>' + esc(m.cant_no_facturada) + '</td><td>' + esc(m.usuario) + '</td></tr>';
      }).join('') + '</table>' : 'Sin movimientos.';
    }).catch(function (e) { avisar(e.message, true); });
  }

  // ---------- catálogo ----------

  function vistaCatalogo(st) {
    st = st || {};
    var editar = puede('ADMIN,ALMACEN');
    $vista.innerHTML = '<h2>Catálogo</h2>' +
      (editar ? '<button class="btn" id="nuevoP">Agregar producto</button>' : '') +
      '<div class="panel"><div class="con-esc"><input id="catBus" placeholder="Buscar por nombre, clave o código" aria-label="Buscar producto"' + (st.q ? ' value="' + esc(st.q) + '"' : '') + '>' + botonEscaner('catEsc') + '</div></div><ul id="catLista" class="lista"></ul>';
    function pintar() {
      var q = document.getElementById('catBus').value.trim().toLowerCase();
      var lista = estado.productos.filter(function (p) { return !q || textoBusqueda(p.nombre, p.sku, p.codigo_barras).indexOf(q) >= 0; });
      document.getElementById('catLista').innerHTML = lista.length ? lista.map(function (p) {
        return '<li' + (editar ? ' class="clic" data-id="' + esc(p.id) + '"' : '') + '><strong>' + esc(p.nombre) + '</strong> <span class="sub">' + esc(p.sku) + '</span>' +
          '<div class="sub">' + esc([p.presentacion, p.unidad, p.categoria].filter(Boolean).join(' · ')) + (p.activo === 'SI' ? '' : ' · <b>Inactivo</b>') + '</div></li>';
      }).join('') : '<li>No hay productos todavía.</li>';
      Array.prototype.forEach.call(document.querySelectorAll('#catLista li[data-id]'), function (li) {
        li.onclick = function () { abrir({ p: 'producto', id: li.dataset.id }); };
      });
    }
    if (editar) document.getElementById('nuevoP').onclick = function () { abrir({ p: 'producto', id: '' }); };
    document.getElementById('catBus').oninput = function () { recordar({ q: this.value }); pintar(); };
    conEscaner('catEsc', function (codigo) {
      var p = productoPorCodigo(codigo);
      var caja = document.getElementById('catBus');
      if (!caja) return;
      caja.value = p && p.codigo_barras ? String(p.codigo_barras) : codigo;
      recordar({ q: caja.value });
      pintar();
      if (!p) avisar('Ningún producto tiene el código ' + codigo + '.', true);
    });
    pintar();
  }

  function formProducto(id) {
    var p = estado.productos.filter(function (x) { return x.id === id; })[0] || { requiere_lote: 'SI', activo: 'SI', unidad: 'PZA' };
    var sn = [{ valor: 'SI', texto: 'Sí' }, { valor: 'NO', texto: 'No' }];
    $vista.innerHTML = '<h2>' + (id ? 'Editar producto' : 'Nuevo producto') + '</h2><form id="fProd" class="panel">' +
      '<input type="hidden" name="id" value="' + esc(p.id || '') + '">' +
      '<label>Clave (SKU)</label><input name="sku" required value="' + esc(p.sku || '') + '">' +
      '<label>Nombre</label><input name="nombre" required value="' + esc(p.nombre || '') + '">' +
      '<label>Presentación</label><input name="presentacion" value="' + esc(p.presentacion || '') + '">' +
      '<div class="fila"><div><label>Unidad</label><input name="unidad" value="' + esc(p.unidad || '') + '"></div>' +
      '<div><label>Categoría</label><input name="categoria" value="' + esc(p.categoria || '') + '"></div></div>' +
      '<div class="fila"><div><label>Lleva lote y caducidad</label><select name="requiere_lote">' + opciones(sn, p.requiere_lote) + '</select></div>' +
      '<div><label>Activo</label><select name="activo">' + opciones(sn, p.activo) + '</select></div></div>' +
      '<button class="btn" type="submit">Guardar</button><button class="btn sec" type="button" id="cancelar">Cancelar</button></form>';
    document.getElementById('cancelar').onclick = function () { regresar('catalogo'); };
    document.getElementById('fProd').onsubmit = function (ev) {
      ev.preventDefault();
      var b = ev.target.querySelector('button[type=submit]'); enviando(b, true);
      llamar('guardarProducto', formulario('fProd')).then(function () {
        avisar('Producto guardado.');
        return cargarBase();
      }).then(function () { regresar('catalogo'); }).catch(function (e) { enviando(b, false); avisar(e.message, true); });
    };
  }

  // ---------- mover (traspaso y devolución) ----------

  function vistaMover() {
    $vista.innerHTML = '<h2>Mover producto</h2><form id="fMov" class="panel">' +
      '<label>Movimiento</label><select id="movTipo"><option value="T">Del almacén general a una camioneta</option><option value="D">Devolver de una camioneta al general</option></select>' +
      '<label>Camioneta</label><select id="movCam" required>' + opcionesUbicaciones('', function (u) { return u.tipo === 'CAMIONETA'; }) + '</select>' +
      '<label for="movProd">Producto</label><div class="con-esc"><select name="producto_id" id="movProd" required>' + opcionesProductos('') + '</select>' + botonEscaner('movEsc') + '</div>' +
      '<label>Lote</label><select name="lote_id" id="movLote"><option value="">Automático (primero el que caduca antes)</option></select>' +
      '<div class="fila"><div><label>Facturado</label><input name="cant_facturada" type="number" min="0" step="1" inputmode="numeric" value="0"></div>' +
      '<div><label>No facturado</label><input name="cant_no_facturada" type="number" min="0" step="1" inputmode="numeric" value="0"></div></div>' +
      '<label>Nota (opcional)</label><input name="nota" maxlength="200">' +
      '<div id="movDisp" class="sub"></div>' +
      '<button class="btn" type="submit">Mover</button></form><div id="movRes"></div>';
    var general = estado.ubicaciones.filter(function (u) { return u.tipo === 'GENERAL'; })[0];

    function origenDestino() {
      var cam = document.getElementById('movCam').value;
      var tipo = document.getElementById('movTipo').value;
      return tipo === 'T' ? { origen: general && general.id, destino: cam } : { origen: cam, destino: general && general.id };
    }
    function cargarLotes() {
      var prod = document.getElementById('movProd').value;
      var od = origenDestino();
      var sel = document.getElementById('movLote');
      sel.innerHTML = '<option value="">Automático (primero el que caduca antes)</option>';
      document.getElementById('movDisp').textContent = '';
      if (!prod || !od.origen) return;
      llamar('existencias', { ubicacion_id: od.origen, producto_id: prod }).then(function (r) {
        var tf = 0, tnf = 0;
        r.forEach(function (e) {
          tf += e.cant_facturada; tnf += e.cant_no_facturada;
          var o = document.createElement('option');
          o.value = e.lote_id;
          o.textContent = 'Lote ' + e.lote + ' · cad. ' + (e.caducidad || 's/f') + ' · F ' + e.cant_facturada + ' / NF ' + e.cant_no_facturada;
          sel.appendChild(o);
        });
        document.getElementById('movDisp').textContent = 'Disponible en el origen: facturado ' + tf + ', no facturado ' + tnf + '.';
      }).catch(function (e) { avisar(e.message, true); });
    }
    ['movTipo', 'movCam', 'movProd'].forEach(function (id) { document.getElementById(id).onchange = cargarLotes; });
    conEscaner('movEsc', function (codigo) { elegirPorCodigo('movProd', codigo, cargarLotes); });

    document.getElementById('fMov').onsubmit = function (ev) {
      ev.preventDefault();
      var datos = formulario('fMov');
      var od = origenDestino();
      if (!od.origen || !od.destino) return avisar('Elige la camioneta.', true);
      datos.origen_id = od.origen; datos.destino_id = od.destino;
      var b = ev.target.querySelector('button[type=submit]'); enviando(b, true);
      llamar('traspasar', datos).then(function (r) {
        enviando(b, false);
        avisar('Movimiento guardado.');
        document.getElementById('movRes').innerHTML = '<div class="resumen">Folio ' + esc(r.folio) + ':<br>' + r.lineas.map(function (l) {
          return 'Lote ' + esc(l.lote) + ' (cad. ' + esc(l.caducidad || 's/f') + ') · F ' + esc(l.cant_facturada) + ' · NF ' + esc(l.cant_no_facturada);
        }).join('<br>') + '</div>';
        ev.target.querySelector('[name=cant_facturada]').value = 0;
        ev.target.querySelector('[name=cant_no_facturada]').value = 0;
        cargarLotes();
      }).catch(function (e) { enviando(b, false); avisar(e.message, true); });
    };
  }

  // ---------- conteo físico ----------

  function vistaConteo() {
    $vista.innerHTML = '<h2>Conteo físico</h2><p class="sub">Escribe lo que hay físicamente de un lote en una ubicación. El sistema guarda la diferencia como movimiento.</p>' +
      '<form id="fCon" class="panel">' +
      '<label>Ubicación</label><select name="ubicacion_id" required>' + opcionesUbicaciones('') + '</select>' +
      '<label for="conProd">Producto</label><div class="con-esc"><select name="producto_id" id="conProd" required>' + opcionesProductos('') + '</select>' + botonEscaner('conEsc') + '</div>' +
      '<div class="fila"><div><label>Lote</label><input name="lote" maxlength="40"></div>' +
      '<div><label>Caducidad</label><input name="caducidad" type="date"></div></div>' +
      '<div class="fila"><div><label>Facturado contado</label><input name="cant_facturada" type="number" min="0" step="1" inputmode="numeric" value="0"></div>' +
      '<div><label>No facturado contado</label><input name="cant_no_facturada" type="number" min="0" step="1" inputmode="numeric" value="0"></div></div>' +
      '<label>Nota (opcional)</label><input name="nota" maxlength="200">' +
      '<button class="btn" type="submit">Guardar conteo</button></form>';
    conEscaner('conEsc', function (codigo) { elegirPorCodigo('conProd', codigo); });
    document.getElementById('fCon').onsubmit = function (ev) {
      ev.preventDefault();
      var b = ev.target.querySelector('button[type=submit]'); enviando(b, true);
      llamar('registrarConteo', formulario('fCon')).then(function (r) {
        enviando(b, false);
        avisar(r.sin_cambios ? 'Sin cambios: ya coincidía.' : 'Conteo guardado.');
        ['lote', 'caducidad', 'nota'].forEach(function (n) { ev.target.querySelector('[name=' + n + ']').value = ''; });
        ['cant_facturada', 'cant_no_facturada'].forEach(function (n) { ev.target.querySelector('[name=' + n + ']').value = 0; });
      }).catch(function (e) { enviando(b, false); avisar(e.message, true); });
    };
  }

  // ---------- ajustes ----------

  function vistaAjustes() {
    var admin = puede('ADMIN');
    $vista.innerHTML = '<h2>Ajustes</h2>' +
      '<div class="panel"><h3>Almacenes</h3><ul class="lista" id="ubLista"></ul>' +
      (admin ? '<form id="fUb"><label>Nueva camioneta</label><input name="nombre" placeholder="Ej. Camioneta 2" required>' +
        '<label>Vendedor responsable (opcional)</label><select name="responsable_id" id="ubResp"><option value="">Sin asignar</option></select>' +
        '<button class="btn" type="submit">Agregar camioneta</button></form>' : '') + '</div>' +
      (admin ? '<div class="panel"><h3>Usuarios</h3><ul class="lista" id="usLista"></ul><form id="fUs">' +
        '<div class="fila"><div><label>Usuario</label><input name="usuario" required autocapitalize="none"></div><div><label>Nombre</label><input name="nombre" required></div></div>' +
        '<div class="fila"><div><label>Rol</label><select name="rol"><option value="VENDEDOR">Vendedor</option><option value="ALMACEN">Almacén</option><option value="ADMIN">Admin</option></select></div>' +
        '<div><label>PIN inicial (6 a 8 dígitos)</label><input name="pin" type="password" inputmode="numeric" required></div></div>' +
        '<button class="btn" type="submit">Agregar usuario</button></form></div>' +
        '<div class="panel"><h3>Conectar otro teléfono</h3><p class="sub">Manda este enlace solo a tu equipo, por mensaje directo. Al abrirlo, el teléfono queda conectado al servidor.</p>' +
        '<button class="btn sec" type="button" id="copiarEnlace">Copiar enlace</button><input id="enlaceTel" class="oculto" readonly></div>' +
        '<div class="panel"><h3>Accesos recientes</h3><ul class="lista" id="acLista"><li>Cargando…</li></ul></div>' : '') +
      '<div class="panel"><h3>Cambiar mi PIN</h3><form id="fPin">' +
      '<label>PIN actual</label><input name="pin_actual" type="password" inputmode="numeric" required>' +
      '<label>PIN nuevo (6 a 8 dígitos)</label><input name="pin_nuevo" type="password" inputmode="numeric" required>' +
      '<button class="btn" type="submit">Cambiar PIN</button></form></div>' +
      '<button class="btn sec" id="salir">Salir</button>';

    var usuarios = [];
    function pintarUbicaciones() {
      document.getElementById('ubLista').innerHTML = estado.ubicaciones.map(function (u) {
        var resp = usuarios.filter(function (x) { return x.id === u.responsable_id; })[0];
        return '<li><strong>' + esc(u.nombre) + '</strong> <span class="etq">' + esc(u.tipo === 'GENERAL' ? 'General' : 'Camioneta') + '</span>' +
          (u.activo === 'SI' ? '' : ' <span class="etq">Inactiva</span>') + (resp ? '<div class="sub">Responsable: ' + esc(resp.nombre) + '</div>' : '') + '</li>';
      }).join('');
    }
    pintarUbicaciones();

    if (admin) {
      llamar('listarUsuarios').then(function (r) {
        usuarios = r;
        document.getElementById('usLista').innerHTML = r.map(function (u) {
          return '<li><strong>' + esc(u.nombre) + '</strong> <span class="sub">' + esc(u.usuario) + '</span> <span class="etq">' + esc(u.rol) + '</span>' + (u.activo === 'SI' ? '' : ' <span class="etq">Inactivo</span>') + '</li>';
        }).join('');
        document.getElementById('ubResp').innerHTML = '<option value="">Sin asignar</option>' + opciones(r.filter(function (u) { return u.rol === 'VENDEDOR' && u.activo === 'SI'; }).map(function (u) { return { valor: u.id, texto: u.nombre }; }), '');
        pintarUbicaciones();
      }).catch(function (e) { avisar(e.message, true); });

      llamar('listarAccesos').then(function (r) {
        var nombres = { entrada: 'Entró', fallo: 'PIN incorrecto', permiso_negado: 'Sin permiso', pausa_global: 'Entrada en pausa' };
        document.getElementById('acLista').innerHTML = r.length ? r.slice(0, 30).map(function (x) {
          return '<li><strong>' + esc(nombres[x.resultado] || x.resultado) + '</strong> <span class="sub">' + esc(x.usuario) + ' · ' + esc(String(x.fecha).replace('T', ' ')) + '</span>' +
            (x.detalle ? '<div class="sub">' + esc(x.detalle) + '</div>' : '') + '</li>';
        }).join('') : '<li>Sin accesos todavía.</li>';
      }).catch(function (e) { avisar(e.message, true); });

      document.getElementById('copiarEnlace').onclick = function () {
        var enlace = location.origin + location.pathname + '#api=' + estado.api;
        var caja = document.getElementById('enlaceTel');
        function mostrar() { caja.value = enlace; caja.classList.remove('oculto'); caja.select(); avisar('Copia el enlace de la caja.'); }
        if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(enlace).then(function () { avisar('Enlace copiado.'); }, mostrar);
        else mostrar();
      };

      document.getElementById('fUb').onsubmit = function (ev) {
        ev.preventDefault();
        var d = formulario('fUb'); d.tipo = 'CAMIONETA';
        var b = ev.target.querySelector('button'); enviando(b, true);
        llamar('guardarUbicacion', d).then(function () { avisar('Camioneta agregada.'); return cargarBase(); })
          .then(function () { ir('ajustes'); }).catch(function (e) { enviando(b, false); avisar(e.message, true); });
      };
      document.getElementById('fUs').onsubmit = function (ev) {
        ev.preventDefault();
        var b = ev.target.querySelector('button'); enviando(b, true);
        llamar('guardarUsuario', formulario('fUs')).then(function () { avisar('Usuario agregado.'); ir('ajustes'); })
          .catch(function (e) { enviando(b, false); avisar(e.message, true); });
      };
    }

    document.getElementById('fPin').onsubmit = function (ev) {
      ev.preventDefault();
      var b = ev.target.querySelector('button'); enviando(b, true);
      cambiarPin('fPin', function () { enviando(b, false); ev.target.reset(); avisar('PIN cambiado. Se cerró tu sesión en otros teléfonos.'); })
        .catch(function (e) { enviando(b, false); avisar(e.message, true); });
    };
    document.getElementById('salir').onclick = function () { salir(false); };
  }

  // ---------- arranque ----------

  function arrancar() {
    var s = leer('jea_sesion');
    if (s && s.token && s.caduca > Date.now() && s.usuario) {
      estado.token = s.token; estado.caduca = s.caduca; estado.usuario = s.usuario;
      // Con señal se confirma la sesión; sin señal se entra con los últimos datos guardados.
      llamar('sesion').then(function (u) { estado.usuario = u; guardarSesion(); iniciar(); })
        .catch(function (e) { if (estado.sinSenal && estado.token) iniciar(); else if (!estado.token) avisar(e.message, true); else salir(true); });
    } else {
      if (s) borrarDatosLocales();
      pantallaLogin();
    }
  }

  // La dirección del servidor llega una vez por el enlace (#api=...) y se borra de la barra.
  var enlace = /(?:^#|&)api=([^&]+)/.exec(location.hash || '');
  var propuesta = null;
  if (enlace) {
    try { propuesta = decodeURIComponent(enlace[1]); } catch (e) { propuesta = null; }
    history.replaceState(null, '', location.pathname + location.search);
  }
  var guardada = leer('jea_api');

  Promise.all([servidorValido(propuesta), servidorValido(guardada)]).then(function (ok) {
    if (ok[0]) { escribir('jea_api', propuesta); estado.api = propuesta; }
    else if (ok[1]) estado.api = guardada;
    else { if (guardada) escribir('jea_api', null); }
    if (propuesta && !ok[0]) avisar('Ese enlace no es del servidor de JEA. No se usó.', true);
    if (!estado.api) return pantallaSinServidor();
    arrancar();
  }).catch(function () { pantallaSinServidor(); });

  prepararEscaner();
  window.addEventListener('online', function () { marcarSenal(false); });
  window.addEventListener('offline', function () { marcarSenal(true); });

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch(function () {});
  }
})();
