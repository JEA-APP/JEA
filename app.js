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
  // Versión de la pantalla. Al publicar una nueva, súbela aquí y en sw.js (VERSION_APP).
  var VERSION_APP = '3';

  // gen: cambia cada vez que se abre una pantalla. Lo que llega tarde del servidor
  // para una pantalla que ya se cerró se ignora (antes eso daba errores en rojo).
  var estado = { api: null, token: null, caduca: 0, usuario: null, productos: [], ubicaciones: [], permisos: null, versionServidor: '',
    vista: 'existencias', sinSenal: false, listo: false, gen: 0, lotes: {} };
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
    if (!estado.api) return Promise.reject(Object.assign(new Error('Falta configurar el servidor.'), { local: true }));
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
      throw Object.assign(new Error(LECTURAS[accion] ? 'Sin señal y sin datos guardados de esta pantalla.' : 'Sin señal. Para guardar necesitas conexión.'), { local: true });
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

  /**
   * Texto para el usuario a partir de un error. Los del servidor y los de señal
   * ya vienen en español; un error interno de la pantalla (en inglés, técnico)
   * se cambia por uno entendible.
   */
  function errorTexto(e) {
    if (e && (e.servidor || e.local) && e.message) return e.message;
    return 'Algo falló en la pantalla. Intenta de nuevo; si se repite, cierra y vuelve a abrir la app.';
  }

  function avisarError(e) { avisar(errorTexto(e), true); }

  /** ¿Sigue abierta la pantalla que pidió los datos? */
  function vigente(gen) { return gen === estado.gen; }

  // Último recurso: ningún error técnico se muestra tal cual.
  window.addEventListener('error', function () { if (estado.listo) avisarError(null); });
  window.addEventListener('unhandledrejection', function (ev) { if (estado.listo) avisarError(ev && ev.reason); });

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

  // Permisos del perfil (los manda el servidor). Si un servidor viejo no los manda, se usan los de siempre.
  var NIVEL = { NADA: 0, VER: 1, EDITAR: 2 };
  var PERMISOS_INICIO = {
    ALMACEN: { productos: 'EDITAR', registrar_conteo: 'EDITAR', mover: 'EDITAR', contar: 'EDITAR', costos: 'NADA', almacenes: 'VER', usuarios: 'NADA', borrar: 'NADA' },
    VENDEDOR: { productos: 'VER', registrar_conteo: 'NADA', mover: 'NADA', contar: 'NADA', costos: 'NADA', almacenes: 'VER', usuarios: 'NADA', borrar: 'NADA' },
    ADMINISTRATIVO: { productos: 'EDITAR', registrar_conteo: 'NADA', mover: 'NADA', contar: 'NADA', costos: 'VER', almacenes: 'VER', usuarios: 'NADA', borrar: 'NADA' }
  };
  /** ¿El usuario tiene al menos `minimo` (VER o EDITAR) en `accion`? Solo para mostrar u ocultar: el servidor decide. */
  function puedeP(accion, minimo) {
    if (!estado.usuario) return false;
    if (estado.usuario.rol === 'ADMIN') return true;
    var tabla = estado.permisos || PERMISOS_INICIO[estado.usuario.rol] || {};
    return (NIVEL[tabla[accion]] || 0) >= NIVEL[minimo || 'VER'];
  }

  var NOMBRE_ROL = { ADMIN: 'Admin', ALMACEN: 'Almacén', VENDEDOR: 'Vendedor', ADMINISTRATIVO: 'Administrativo' };
  var NOMBRE_TIPO = { GENERAL: 'Almacén general', CAMIONETA: 'Camioneta', FIJO: 'Almacén fijo' };

  var MESES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
  /** "2026-12-12T10:30:00" → "12 dic 2026, 10:30". */
  function fechaHora(v) {
    var m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/.exec(String(v || ''));
    if (!m) return String(v || '');
    return Number(m[3]) + ' ' + MESES[Number(m[2]) - 1] + ' ' + m[1] + (m[4] ? ', ' + m[4] + ':' + m[5] : '');
  }

  function dinero(n) { return '$' + Number(n || 0).toFixed(2); }

  var ICONO_CAMARA = '<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" focusable="false"><path fill="currentColor" d="M9 3 7.2 5H4a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-3.2L15 3H9Zm3 5a5 5 0 1 1 0 10 5 5 0 0 1 0-10Zm0 2a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z"/></svg>';

  /** Buscador a lo ancho con la cámara adentro (mismo en Existencias, Catálogo, Mover y Conteo). */
  function buscador(idInput, idBoton, valor, texto) {
    return '<div class="buscador"><input id="' + esc(idInput) + '" type="search" autocomplete="off" placeholder="' + esc(texto || 'Buscar por nombre, clave o código') + '" aria-label="Buscar producto"' +
      (valor ? ' value="' + esc(valor) + '"' : '') + '>' +
      '<button type="button" class="btn-cam" id="' + esc(idBoton) + '" aria-label="Escanear código de barras" title="Escanear código de barras">' + ICONO_CAMARA + '</button></div>';
  }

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

  function opcionesProductos(valor, q) {
    q = String(q || '').trim().toLowerCase();
    return opciones(estado.productos.filter(function (p) {
      return p.activo === 'SI' && (!q || p.id === valor || textoBusqueda(p.nombre, p.sku, p.codigo_barras).indexOf(q) >= 0);
    }).map(function (p) {
      return { valor: p.id, texto: p.nombre + ' · ' + p.sku };
    }), valor, 'Elige un producto');
  }

  /** Al escanear en un selector de producto, elige ese producto (si está activo). */
  function elegirPorCodigo(idSelect, codigo, alElegir, siNoExiste) {
    var sel = document.getElementById(idSelect);
    if (!sel) return;
    var p = productoPorCodigo(codigo);
    if (!p) { avisar('Ningún producto tiene el código ' + codigo + '.', true); if (siNoExiste) siNoExiste(codigo); return; }
    if (p.activo !== 'SI') return avisar(p.nombre + ' está inactivo en el catálogo.', true);
    if (!Array.prototype.some.call(sel.options, function (o) { return o.value === p.id; })) sel.innerHTML = opcionesProductos(p.id);
    sel.value = p.id;
    avisar(p.nombre);
    if (alElegir) alElegir();
  }

  /**
   * Buscador arriba de un selector de producto (Mover y Conteo): al escribir
   * deja en la lista solo los que coinciden; si queda uno, lo elige.
   */
  function filtrarSelector(idInput, idSelect, alElegir) {
    var caja = document.getElementById(idInput);
    caja.oninput = function () {
      var sel = document.getElementById(idSelect);
      var antes = sel.value;
      sel.innerHTML = opcionesProductos(antes, caja.value);
      var reales = Array.prototype.filter.call(sel.options, function (o) { return o.value; });
      if (caja.value.trim() && reales.length === 1) sel.value = reales[0].value;
      else if (!reales.some(function (o) { return o.value === antes; })) sel.value = '';
      if (sel.value !== antes && alElegir) alElegir();
    };
  }

  function opcionesUbicaciones(valor, filtro) {
    return opciones(estado.ubicaciones.filter(function (u) { return u.activo === 'SI' && (!filtro || filtro(u)); }).map(function (u) {
      return { valor: u.id, texto: u.nombre };
    }), valor, 'Elige');
  }

  function formulario(id) {
    var f = document.getElementById(id);
    var datos = {};
    Array.prototype.forEach.call(f.elements, function (el) { if (el.name && !el.disabled) datos[el.name] = el.value; });
    return datos;
  }

  function enviando(boton, si, texto) { boton.disabled = si; boton.dataset.texto = boton.dataset.texto || boton.textContent; boton.textContent = si ? (texto || 'Guardando…') : boton.dataset.texto; }

  /** Catálogo y almacenes en una sola llamada. */
  function cargarBase() {
    return llamar('datosBase').then(function (r) {
      estado.permisos = r.permisos || null;
      estado.versionServidor = r.version || '';
      return [r.productos, r.ubicaciones];
    }, function (e) {
      // Sin señal y sin esta llamada guardada todavía (o servidor anterior): las dos llamadas de antes.
      if (e && e.servidor && !/Acción desconocida/.test(e.message)) throw e;
      return Promise.all([llamar('listarProductos'), llamar('listarUbicaciones')]);
    }).then(function (r) {
      estado.productos = r[0].sort(function (a, b) { return a.nombre.localeCompare(b.nombre); });
      var orden = { GENERAL: 0, FIJO: 1, CAMIONETA: 2 };
      estado.ubicaciones = r[1].sort(function (a, b) { return a.tipo === b.tipo ? a.nombre.localeCompare(b.nombre) : (orden[a.tipo] || 0) - (orden[b.tipo] || 0); });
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
    return '<button type="button" class="btn-cam" id="' + esc(id) + '" aria-label="Escanear código de barras" title="Escanear código de barras">' + ICONO_CAMARA + '</button>';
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
    estado.gen++;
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
      }).catch(function (e) { enviando(b, false); avisarError(e); });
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
        .catch(function (e) { enviando(b, false); avisarError(e); });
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

  /** Muestra solo las pestañas que el perfil puede usar (data-permiso="accion:NIVEL"). */
  function pintarMenu() {
    Array.prototype.forEach.call(document.querySelectorAll('#menu button'), function (b) {
      var req = (b.dataset.permiso || '').split(':');
      b.classList.toggle('oculto', !!req[0] && !puedeP(req[0], req[1] || 'VER'));
      b.onclick = function () { if (estado.listo) ir(b.dataset.vista); };
    });
    pintarPie();
  }

  function pintarPie() {
    var pie = document.getElementById('pie');
    if (pie) pie.textContent = 'JEA · versión ' + VERSION_APP;
  }

  function iniciar() {
    estado.listo = false;
    if (estado.usuario.debe_cambiar === 'SI') return pantallaCambiarPin();
    document.getElementById('quien').textContent = estado.usuario.nombre + ' · ' + (NOMBRE_ROL[estado.usuario.rol] || estado.usuario.rol);
    var menu = document.getElementById('menu');
    menu.classList.remove('oculto');
    pintarMenu();
    // La tarjeta de entrada se quita de inmediato; mientras llegan los datos se ve "Cargando…".
    $vista.innerHTML = '<div class="panel"><p>Cargando…</p></div>';
    cargarBase().then(function () {
      pintarMenu();
      estado.listo = true;
      history.replaceState({ p: 'existencias' }, '');
      mostrar({ p: 'existencias' });
    }).catch(function (e) {
      if (!estado.token) return;
      $vista.innerHTML = '<div class="panel"><p>' + esc(errorTexto(e)) + '</p><button class="btn" type="button" id="reintentar">Intentar de nuevo</button></div>';
      document.getElementById('reintentar').onclick = iniciar;
    });
  }

  // ---------- existencias ----------

  // Tramos de caducidad para Existencias (días que faltan; los colores de las etiquetas no cambian).
  var TRAMOS = [
    { id: 'todos', texto: 'Todos', entra: function () { return true; } },
    { id: 'caducados', texto: 'Caducados', entra: function (d) { return d !== null && d < 0; } },
    { id: 'd30', texto: '30 días o menos', entra: function (d) { return d !== null && d >= 0 && d <= 30; } },
    { id: 'd60', texto: '31 a 60 días', entra: function (d) { return d !== null && d > 30 && d <= 60; } },
    { id: 'd90', texto: '61 a 90 días', entra: function (d) { return d !== null && d > 60 && d <= 90; } }
  ];

  /** Cantidad en piezas, y si el producto viene en caja, también en cajas + sueltas. */
  function cantidadTexto(n, producto) {
    var pc = Number(producto && producto.piezas_caja) || 1;
    if (pc <= 1 || n < pc) return String(n);
    var cajas = Math.floor(n / pc), sueltas = n % pc;
    return n + ' <span class="sub">(' + cajas + (cajas === 1 ? ' caja' : ' cajas') + (sueltas ? ' + ' + sueltas : '') + ')</span>';
  }

  function vistaExistencias(st) {
    st = st || {};
    var gen = estado.gen;
    var tramo = TRAMOS.some(function (t) { return t.id === st.tramo; }) ? st.tramo : 'todos';
    $vista.innerHTML =
      '<h2>Existencias</h2><div class="panel">' +
      buscador('exBus', 'exEsc', st.q) +
      '<label for="exUb">Ubicación</label><select id="exUb">' + opcionesUbicaciones(st.ub || '').replace('>Elige<', '>Todas<') + '</select>' +
      '<div id="exTramos" class="tramos" role="group" aria-label="Filtrar por caducidad"></div></div>' +
      '<ul id="exLista" class="lista"><li>Cargando…</li></ul>';
    var datos = null;
    function pintar() {
      if (!datos || !vigente(gen)) return;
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
        var p = productoPorId(e.producto_id);
        return '<li class="clic" data-lote="' + esc(e.lote_id) + '"><strong>' + esc(e.producto) + '</strong> <span class="sub">' + esc(e.sku) + '</span>' +
          '<div class="sub">' + esc(e.ubicacion) + ' · Lote ' + esc(e.lote) + ' ' + etiquetaCaducidad(e.caducidad) + '</div>' +
          '<div class="cant"><span>Facturado: <b>' + cantidadTexto(Number(e.cant_facturada) || 0, p) + '</b></span><span>No facturado: <b>' + cantidadTexto(Number(e.cant_no_facturada) || 0, p) + '</b></span></div></li>';
      }).join('') : '<li>No hay existencias con ese filtro.</li>';
      Array.prototype.forEach.call(document.querySelectorAll('#exLista li[data-lote]'), function (li) {
        li.onclick = function () { abrir({ p: 'historial', lote: li.dataset.lote }); };
      });
    }
    function cargar() {
      var ub = document.getElementById('exUb').value;
      recordar({ ub: ub });
      llamar('existencias', { ubicacion_id: ub }).then(function (r) {
        if (!vigente(gen)) return;
        datos = r;
        // Para que el historial muestre de inmediato de qué lote se trata.
        r.forEach(function (e) { estado.lotes[e.lote_id] = { producto: e.producto, sku: e.sku, lote: e.lote, caducidad: e.caducidad, producto_id: e.producto_id }; });
        pintar();
      }).catch(function (e) { if (vigente(gen)) avisarError(e); });
    }
    document.getElementById('exUb').onchange = cargar;
    document.getElementById('exBus').oninput = function () { recordar({ q: this.value }); pintar(); };
    conEscaner('exEsc', function (codigo) {
      if (!vigente(gen)) return;
      var p = productoPorCodigo(codigo);
      var caja = document.getElementById('exBus');
      caja.value = p && p.codigo_barras ? String(p.codigo_barras) : codigo;
      recordar({ q: caja.value });
      pintar();
      if (!p) avisar('Ningún producto tiene el código ' + codigo + '.', true);
    });
    cargar();
  }

  var TIPO_MOV = { CONTEO: 'Conteo', TRASPASO: 'Traspaso', DEVOLUCION: 'Devolución' };

  function conSigno(n) { n = Number(n) || 0; return n > 0 ? '+' + n : (n < 0 ? '−' + Math.abs(n) : '0'); }

  /** Una tarjeta por movimiento: tipo y fecha, de dónde a dónde, cantidades y quién. */
  function tarjetaMovimiento(m) {
    var conteo = m.tipo === 'CONTEO';
    var donde = m.origen && m.destino ? esc(m.origen) + ' → ' + esc(m.destino) : 'En: ' + esc(m.destino || m.origen || '—');
    var f = conteo ? conSigno(m.cant_facturada) : String(Number(m.cant_facturada) || 0);
    var nf = conteo ? conSigno(m.cant_no_facturada) : String(Number(m.cant_no_facturada) || 0);
    return '<li class="mov"><div class="mov-cab"><strong>' + esc(TIPO_MOV[m.tipo] || m.tipo) + '</strong><span class="sub">' + esc(fechaHora(m.fecha)) + '</span></div>' +
      '<div>' + donde + '</div>' +
      '<div class="cant"><span>Facturado: <b>' + esc(f) + '</b></span><span>No facturado: <b>' + esc(nf) + '</b></span></div>' +
      (conteo ? '<div class="sub">En el conteo se guarda la diferencia contra lo que había.</div>' : '') +
      '<div class="sub">Quién: ' + esc(m.usuario || '—') + (m.nota ? ' · ' + esc(m.nota) : '') + '</div></li>';
  }

  function verHistorial(loteId) {
    var gen = estado.gen;
    var info = estado.lotes[loteId];
    $vista.innerHTML = '<h2>Historial del lote</h2><button class="btn sec" id="volver" type="button">Volver</button>' +
      (info ? '<div class="panel"><strong>' + esc(info.producto) + '</strong> <span class="sub">' + esc(info.sku) + '</span><div class="sub">Lote ' + esc(info.lote) + ' ' + etiquetaCaducidad(info.caducidad) + '</div></div>' : '') +
      '<ul id="hist" class="lista"><li>Cargando…</li></ul>';
    document.getElementById('volver').onclick = function () { regresar('existencias'); };
    function pintar(r) {
      document.getElementById('hist').innerHTML = r.length ? r.map(tarjetaMovimiento).join('') : '<li>Sin movimientos.</li>';
    }
    // Lo último que se vio de este lote aparece de inmediato; luego se actualiza.
    var guardado = leer(claveCache('historialLote', { lote_id: loteId }));
    if (guardado && guardado.data) pintar(guardado.data);
    function cargar() {
      llamar('historialLote', { lote_id: loteId }).then(function (r) { if (vigente(gen)) pintar(r); }).catch(function (e) {
        if (!vigente(gen)) return;
        if (guardado && guardado.data) return avisarError(e);
        document.getElementById('hist').innerHTML = '<li>' + esc(errorTexto(e)) + '<button class="btn sec" type="button" id="histOtraVez">Intentar de nuevo</button></li>';
        document.getElementById('histOtraVez').onclick = function () { document.getElementById('hist').innerHTML = '<li>Cargando…</li>'; cargar(); };
      });
    }
    cargar();
  }

  // ---------- catálogo ----------

  function vistaCatalogo(st) {
    st = st || {};
    var gen = estado.gen;
    var editar = puedeP('productos', 'EDITAR');
    $vista.innerHTML = '<h2>Catálogo</h2>' +
      '<div class="panel">' + buscador('catBus', 'catEsc', st.q) + '</div>' +
      (editar ? '<button class="btn" id="nuevoP" type="button">Agregar producto</button>' : '') +
      '<ul id="catLista" class="lista"></ul>';
    function pintar() {
      if (!vigente(gen)) return;
      var q = document.getElementById('catBus').value.trim().toLowerCase();
      var lista = estado.productos.filter(function (p) { return !q || textoBusqueda(p.nombre, p.sku, p.codigo_barras).indexOf(q) >= 0; });
      document.getElementById('catLista').innerHTML = lista.length ? lista.map(function (p) {
        var pc = Number(p.piezas_caja) || 1;
        return '<li' + (editar ? ' class="clic" data-id="' + esc(p.id) + '"' : '') + '><strong>' + esc(p.nombre) + '</strong> <span class="sub">' + esc(p.sku) + '</span>' +
          '<div class="sub">' + esc([p.presentacion, p.categoria, pc > 1 ? pc + ' piezas por caja' : ''].filter(Boolean).join(' · ')) + (p.activo === 'SI' ? '' : ' · <b>Inactivo</b>') + '</div>' +
          (Number(p.precio_general) || Number(p.precio_caja_general) ? '<div class="sub">Precio: ' + esc(dinero(p.precio_general)) + ' pieza' + (pc > 1 && Number(p.precio_caja_general) ? ' · ' + esc(dinero(p.precio_caja_general)) + ' caja' : '') + '</div>' : '') + '</li>';
      }).join('') : '<li>No hay productos con esa búsqueda.</li>';
      Array.prototype.forEach.call(document.querySelectorAll('#catLista li[data-id]'), function (li) {
        li.onclick = function () { abrir({ p: 'producto', id: li.dataset.id }); };
      });
    }
    if (editar) document.getElementById('nuevoP').onclick = function () { abrir({ p: 'producto', id: '' }); };
    document.getElementById('catBus').oninput = function () { recordar({ q: this.value }); pintar(); };
    conEscaner('catEsc', function (codigo) {
      if (!vigente(gen)) return;
      var p = productoPorCodigo(codigo);
      var caja = document.getElementById('catBus');
      caja.value = p && p.codigo_barras ? String(p.codigo_barras) : codigo;
      recordar({ q: caja.value });
      pintar();
      if (!p) avisar('Ningún producto tiene el código ' + codigo + '.', true);
    });
    pintar();
  }

  /** Revisa los precios mientras se escriben (el servidor vuelve a revisar al guardar). */
  function revisarPreciosForm(f) {
    function n(nombre) { var el = f.querySelector('[name=' + nombre + ']'); return el && !el.disabled ? Number(el.value) || 0 : null; }
    var pc = Math.max(1, Math.floor(Number(f.querySelector('[name=piezas_caja]').value) || 1));
    var gp = n('precio_general'), gc = pc > 1 ? n('precio_caja_general') : 0;
    var mp = n('precio_min_pieza'), mc = pc > 1 ? n('precio_min_caja') : null;
    var errores = [], avisos = [];
    if (mp !== null && gp && mp > gp) errores.push('El mínimo por pieza no puede ser mayor que el precio general por pieza.');
    if (mc !== null && gc && mc > gc) errores.push('El mínimo por caja no puede ser mayor que el precio general por caja.');
    if (pc > 1 && gp && gc && gc / pc > gp) avisos.push('Ojo: en caja sale a ' + dinero(gc / pc) + ' por pieza, más caro que la pieza suelta (' + dinero(gp) + ').');
    return { errores: errores, avisos: avisos, piezas: pc };
  }

  function formProducto(id) {
    var gen = estado.gen;
    var p = estado.productos.filter(function (x) { return x.id === id; })[0] || { requiere_lote: 'SI', activo: 'SI', unidad: 'PZA', piezas_caja: 1 };
    var sn = [{ valor: 'SI', texto: 'Sí' }, { valor: 'NO', texto: 'No' }];
    var verCostos = puedeP('costos', 'VER'), editarCostos = puedeP('costos', 'EDITAR');
    var desactivar = puedeP('borrar', 'EDITAR');
    var pc = Number(p.piezas_caja) || 1;
    function precio(nombre, valor) { return '<input name="' + nombre + '" type="number" min="0" step="0.01" inputmode="decimal" value="' + esc(Number(valor) ? Number(valor) : '') + '">'; }
    $vista.innerHTML = '<h2>' + (id ? 'Editar producto' : 'Nuevo producto') + '</h2><form id="fProd" class="panel">' +
      '<input type="hidden" name="id" value="' + esc(p.id || '') + '">' +
      '<label>Clave (SKU)</label><input name="sku" required value="' + esc(p.sku || '') + '">' +
      '<label>Nombre</label><input name="nombre" required value="' + esc(p.nombre || '') + '">' +
      '<label for="fpCodigo">Código de barras (uno por producto)</label><div class="buscador"><input id="fpCodigo" name="codigo_barras" inputmode="numeric" autocomplete="off" maxlength="40" value="' + esc(p.codigo_barras || '') + '">' + botonEscaner('fpEsc') + '</div>' +
      '<div id="fpCodAviso" class="sub"></div>' +
      '<label>Presentación</label><input name="presentacion" value="' + esc(p.presentacion || '') + '">' +
      '<div class="fila"><div><label>Unidad</label><input name="unidad" value="' + esc(p.unidad || '') + '"></div>' +
      '<div><label>Categoría</label><input name="categoria" value="' + esc(p.categoria || '') + '"></div></div>' +
      '<label for="fpPiezas">Piezas por caja</label><input id="fpPiezas" name="piezas_caja" type="number" min="1" step="1" inputmode="numeric" value="' + esc(pc) + '">' +
      '<p class="sub">Las existencias se guardan en piezas. Si viene en caja, al mover o contar puedes poner cajas y piezas sueltas.</p>' +
      '<h3>Precios</h3>' +
      '<div class="fila"><div><label>General por pieza</label>' + precio('precio_general', p.precio_general) + '</div>' +
      '<div class="solo-caja"><label>General por caja</label>' + precio('precio_caja_general', p.precio_caja_general) + '</div></div>' +
      (verCostos ? '<div class="fila"><div><label>Mínimo por pieza</label><input name="precio_min_pieza" type="number" min="0" step="0.01" inputmode="decimal" disabled placeholder="Cargando…"></div>' +
        '<div class="solo-caja"><label>Mínimo por caja</label><input name="precio_min_caja" type="number" min="0" step="0.01" inputmode="decimal" disabled placeholder="Cargando…"></div></div>' +
        '<p class="sub">El mínimo es lo más bajo que un vendedor puede dar. Solo lo ve quien tiene permiso.</p>' : '') +
      '<div id="fpPrecios" class="sub"></div>' +
      '<div class="fila"><div><label>Lleva lote y caducidad</label><select name="requiere_lote">' + opciones(sn, p.requiere_lote) + '</select></div>' +
      (desactivar || p.activo !== 'SI' ? '<div><label>Activo</label><select name="activo"' + (desactivar ? '' : ' disabled') + '>' + opciones(sn, p.activo) + '</select></div>' : '') + '</div>' +
      '<button class="btn" type="submit">Guardar</button><button class="btn sec" type="button" id="cancelar">Cancelar</button></form>';
    var f = document.getElementById('fProd');
    document.getElementById('cancelar').onclick = function () { regresar('catalogo'); };

    function actualizar() {
      var r = revisarPreciosForm(f);
      Array.prototype.forEach.call(f.querySelectorAll('.solo-caja'), function (el) { el.classList.toggle('oculto', r.piezas <= 1); });
      document.getElementById('fpPrecios').innerHTML = r.errores.concat(r.avisos).map(function (t) { return '<div>' + esc(t) + '</div>'; }).join('');
      document.getElementById('fpPrecios').classList.toggle('error-txt', r.errores.length > 0);
      var cod = document.getElementById('fpCodigo').value.trim();
      var otro = cod ? productoPorCodigo(cod) : null;
      document.getElementById('fpCodAviso').textContent = otro && otro.id !== p.id && otro.codigo_barras ? 'Ese código ya es de ' + otro.nombre + '.' : '';
      return r;
    }
    f.oninput = actualizar;
    conEscaner('fpEsc', function (codigo) { if (!vigente(gen)) return; document.getElementById('fpCodigo').value = codigo; actualizar(); });
    actualizar();

    // Los mínimos se piden aparte (van cifrados y solo con permiso).
    if (verCostos) {
      var mins = f.querySelectorAll('[name=precio_min_pieza], [name=precio_min_caja]');
      var listos = function (d) {
        Array.prototype.forEach.call(mins, function (el) {
          el.value = d && Number(d[el.name]) ? Number(d[el.name]) : '';
          el.placeholder = '';
          // Sin permiso de editar costos se ven pero no se mandan.
          el.disabled = !editarCostos;
          el.readOnly = !editarCostos;
        });
        actualizar();
      };
      if (!id) listos(null);
      else llamar('detalleProducto', { id: id }).then(function (d) { if (vigente(gen)) listos(d); }).catch(function (e) {
        if (!vigente(gen)) return;
        // Si no llegan, no se mandan (así no se borran).
        Array.prototype.forEach.call(mins, function (el) { el.placeholder = 'No se pudo cargar'; });
        avisarError(e);
      });
    }

    f.onsubmit = function (ev) {
      ev.preventDefault();
      var r = actualizar();
      if (r.errores.length) return avisar(r.errores[0], true);
      var b = f.querySelector('button[type=submit]'); enviando(b, true);
      llamar('guardarProducto', formulario('fProd')).then(function (g) {
        avisar(g && g.avisos && g.avisos.length ? 'Producto guardado. ' + g.avisos.join(' ') : 'Producto guardado.');
        return cargarBase();
      }).then(function () { if (vigente(gen)) regresar('catalogo'); }).catch(function (e) { enviando(b, false); avisarError(e); });
    };
  }

  /**
   * Campos de cantidad para Mover y Conteo. Si el producto viene en caja:
   * cajas + piezas sueltas, y abajo el total en piezas.
   */
  function camposCantidad(pref, etiquetas) {
    function bloque(tipo, texto) {
      return '<div class="cantidades"><label>' + esc(texto) + '</label><div class="fila">' +
        '<div class="en-caja oculto"><input name="cajas_' + tipo + '" type="number" min="0" step="1" inputmode="numeric" value="0" disabled aria-label="' + esc(texto) + ' en cajas"><span class="sub">cajas</span></div>' +
        '<div><input name="cant_' + tipo + '" type="number" min="0" step="1" inputmode="numeric" value="0" aria-label="' + esc(texto) + ' en piezas"><span class="sub unidad-pz">piezas</span></div></div>' +
        '<div class="sub total-pz" id="' + pref + 'Tot_' + tipo + '"></div></div>';
    }
    return '<div class="fila">' + bloque('facturada', etiquetas[0]) + bloque('no_facturada', etiquetas[1]) + '</div>';
  }

  /** Ajusta los campos de cantidad al producto elegido. */
  function ajustarCantidades(form, pref, producto) {
    var pc = Number(producto && producto.piezas_caja) || 1;
    Array.prototype.forEach.call(form.querySelectorAll('.en-caja'), function (el) {
      el.classList.toggle('oculto', pc <= 1);
      var inp = el.querySelector('input');
      inp.disabled = pc <= 1;
      if (pc <= 1) inp.value = 0;
    });
    Array.prototype.forEach.call(form.querySelectorAll('.unidad-pz'), function (el) { el.textContent = pc > 1 ? 'piezas sueltas' : 'piezas'; });
    ['facturada', 'no_facturada'].forEach(function (t) {
      var cajas = form.querySelector('[name=cajas_' + t + ']');
      var piezas = form.querySelector('[name=cant_' + t + ']');
      var total = (pc > 1 ? (Number(cajas.value) || 0) * pc : 0) + (Number(piezas.value) || 0);
      document.getElementById(pref + 'Tot_' + t).textContent = pc > 1 ? '= ' + total + ' piezas (caja de ' + pc + ')' : '';
    });
  }

  function limpiarCantidades(form) {
    Array.prototype.forEach.call(form.querySelectorAll('.cantidades input'), function (el) { el.value = 0; });
  }

  // ---------- mover (entre almacenes, a camionetas y devoluciones) ----------

  function vistaMover() {
    var gen = estado.gen;
    var general = estado.ubicaciones.filter(function (u) { return u.tipo === 'GENERAL'; })[0];
    $vista.innerHTML = '<h2>Mover producto</h2><form id="fMov" class="panel">' +
      '<div class="fila"><div><label for="movOrigen">De</label><select id="movOrigen" name="origen_id" required>' + opcionesUbicaciones(general ? general.id : '') + '</select></div>' +
      '<div><label for="movDestino">A</label><select id="movDestino" name="destino_id" required>' + opcionesUbicaciones('') + '</select></div></div>' +
      '<label for="movBus">Producto</label>' + buscador('movBus', 'movEsc', '') +
      '<select name="producto_id" id="movProd" required aria-label="Producto">' + opcionesProductos('') + '</select>' +
      '<label>Lote</label><select name="lote_id" id="movLote"><option value="">Automático (primero el que caduca antes)</option></select>' +
      camposCantidad('mov', ['Facturado', 'No facturado']) +
      '<label>Nota (opcional)</label><input name="nota" maxlength="200">' +
      '<div id="movDisp" class="sub"></div>' +
      '<button class="btn" type="submit">Mover</button></form><div id="movRes"></div>';
    var f = document.getElementById('fMov');

    function cargarLotes() {
      if (!vigente(gen)) return;
      var prod = document.getElementById('movProd').value;
      var origen = document.getElementById('movOrigen').value;
      var sel = document.getElementById('movLote');
      ajustarCantidades(f, 'mov', productoPorId(prod));
      sel.innerHTML = '<option value="">Automático (primero el que caduca antes)</option>';
      document.getElementById('movDisp').textContent = '';
      if (!prod || !origen) return;
      llamar('existencias', { ubicacion_id: origen, producto_id: prod }).then(function (r) {
        if (!vigente(gen)) return;
        var tf = 0, tnf = 0;
        r.forEach(function (e) {
          tf += e.cant_facturada; tnf += e.cant_no_facturada;
          var o = document.createElement('option');
          o.value = e.lote_id;
          o.textContent = 'Lote ' + e.lote + ' · cad. ' + (e.caducidad || 's/f') + ' · F ' + e.cant_facturada + ' / NF ' + e.cant_no_facturada;
          sel.appendChild(o);
        });
        document.getElementById('movDisp').textContent = 'Disponible en el origen: facturado ' + tf + ', no facturado ' + tnf + ' piezas.';
      }).catch(function (e) { if (vigente(gen)) avisarError(e); });
    }
    ['movOrigen', 'movProd'].forEach(function (id) { document.getElementById(id).onchange = cargarLotes; });
    f.querySelector('.cantidades').parentNode.oninput = function () { ajustarCantidades(f, 'mov', productoPorId(document.getElementById('movProd').value)); };
    filtrarSelector('movBus', 'movProd', cargarLotes);
    conEscaner('movEsc', function (codigo) { if (vigente(gen)) elegirPorCodigo('movProd', codigo, cargarLotes); });
    ajustarCantidades(f, 'mov', null);

    f.onsubmit = function (ev) {
      ev.preventDefault();
      var datos = formulario('fMov');
      if (!datos.origen_id || !datos.destino_id) return avisar('Elige de dónde y a dónde.', true);
      if (datos.origen_id === datos.destino_id) return avisar('El origen y el destino son el mismo.', true);
      var b = f.querySelector('button[type=submit]'); enviando(b, true);
      llamar('traspasar', datos).then(function (r) {
        if (!vigente(gen)) return;
        enviando(b, false);
        avisar('Movimiento guardado.');
        document.getElementById('movRes').innerHTML = '<div class="resumen">Folio ' + esc(r.folio) + ':<br>' + r.lineas.map(function (l) {
          return 'Lote ' + esc(l.lote) + ' (cad. ' + esc(l.caducidad || 's/f') + ') · F ' + esc(l.cant_facturada) + ' · NF ' + esc(l.cant_no_facturada);
        }).join('<br>') + '</div>';
        limpiarCantidades(f);
        cargarLotes();
      }).catch(function (e) { enviando(b, false); avisarError(e); });
    };
  }

  // ---------- conteo físico ----------

  function vistaConteo() {
    var gen = estado.gen;
    var registrar = puedeP('registrar_conteo', 'EDITAR');
    $vista.innerHTML = '<h2>Conteo físico</h2><p class="sub">Escribe lo que hay físicamente de un lote en una ubicación. El sistema guarda la diferencia como movimiento.</p>' +
      '<form id="fCon" class="panel">' +
      '<label>Ubicación</label><select name="ubicacion_id" required>' + opcionesUbicaciones('') + '</select>' +
      '<label for="conBus">Producto</label>' + buscador('conBus', 'conEsc', '') +
      '<select name="producto_id" id="conProd" required aria-label="Producto">' + opcionesProductos('') + '</select>' +
      '<div id="conNuevo"></div>' +
      '<div class="fila"><div><label>Lote</label><input name="lote" maxlength="40"></div>' +
      '<div><label>Caducidad</label><input name="caducidad" type="date"></div></div>' +
      camposCantidad('con', ['Facturado contado', 'No facturado contado']) +
      '<label>Nota (opcional)</label><input name="nota" maxlength="200">' +
      '<button class="btn" type="submit">Guardar conteo</button></form>';
    var f = document.getElementById('fCon');
    function alElegir() { if (vigente(gen)) { ajustarCantidades(f, 'con', productoPorId(document.getElementById('conProd').value)); document.getElementById('conNuevo').innerHTML = ''; } }
    document.getElementById('conProd').onchange = alElegir;
    f.querySelector('.cantidades').parentNode.oninput = function () { ajustarCantidades(f, 'con', productoPorId(document.getElementById('conProd').value)); };
    filtrarSelector('conBus', 'conProd', alElegir);
    ajustarCantidades(f, 'con', null);

    /** El código escaneado no está en el catálogo: ofrece registrarlo aquí mismo. */
    function noExiste(codigo) {
      if (!vigente(gen)) return;
      var caja = document.getElementById('conNuevo');
      if (!registrar) {
        caja.innerHTML = '<div class="nota-caja">Ningún producto tiene el código ' + esc(codigo) + '. Pide a quien lleva el catálogo que lo registre.</div>';
        return;
      }
      caja.innerHTML = '<div class="nota-caja">Ningún producto tiene el código <b>' + esc(codigo) + '</b>.' +
        '<button class="btn" type="button" id="conRegistrar">Registrar producto</button></div>';
      document.getElementById('conRegistrar').onclick = function () { formularioNuevo(codigo); };
    }

    function formularioNuevo(codigo) {
      var sn = [{ valor: 'SI', texto: 'Sí' }, { valor: 'NO', texto: 'No' }];
      // Va fuera del formulario del conteo (no se puede meter un form dentro de otro).
      var caja = document.getElementById('conNuevo');
      caja.innerHTML = '<div class="nota-caja"><h3>Registrar producto</h3>' +
        '<label>Código de barras</label><input id="cnCodigo" value="' + esc(codigo) + '" readonly>' +
        '<label for="cnNombre">Nombre</label><input id="cnNombre" maxlength="120">' +
        '<label for="cnPres">Presentación (opcional)</label><input id="cnPres" maxlength="80" placeholder="Ej. Caja 100 pzas">' +
        '<div class="fila"><div><label for="cnPiezas">Piezas por caja</label><input id="cnPiezas" type="number" min="1" step="1" inputmode="numeric" value="1"></div>' +
        '<div><label for="cnLote">Lleva lote y caducidad</label><select id="cnLote">' + opciones(sn, 'SI') + '</select></div></div>' +
        '<button class="btn" type="button" id="cnGuardar">Guardar y volver al conteo</button>' +
        '<button class="btn sec" type="button" id="cnCancelar">Cancelar</button></div>';
      document.getElementById('cnNombre').focus();
      document.getElementById('cnCancelar').onclick = function () { caja.innerHTML = ''; };
      document.getElementById('cnGuardar').onclick = function () {
        var nombre = document.getElementById('cnNombre').value.trim();
        if (!nombre) return avisar('Escribe el nombre del producto.', true);
        var b = this; enviando(b, true);
        llamar('registrarProductoConteo', {
          codigo_barras: codigo, nombre: nombre, presentacion: document.getElementById('cnPres').value.trim(),
          piezas_caja: document.getElementById('cnPiezas').value, requiere_lote: document.getElementById('cnLote').value
        }).then(function (p) {
          if (!vigente(gen)) return;
          estado.productos.push(p);
          estado.productos.sort(function (a, c) { return a.nombre.localeCompare(c.nombre); });
          var sel = document.getElementById('conProd');
          sel.innerHTML = opcionesProductos(p.id);
          sel.value = p.id;
          document.getElementById('conBus').value = '';
          alElegir();
          avisar('Producto registrado: ' + p.nombre + '. Sigue con el conteo.');
        }).catch(function (e) { enviando(b, false); avisarError(e); });
      };
    }

    conEscaner('conEsc', function (codigo) { if (vigente(gen)) elegirPorCodigo('conProd', codigo, alElegir, noExiste); });
    f.onsubmit = function (ev) {
      ev.preventDefault();
      var b = f.querySelector('button[type=submit]'); enviando(b, true);
      llamar('registrarConteo', formulario('fCon')).then(function (r) {
        if (!vigente(gen)) return;
        enviando(b, false);
        avisar(r.sin_cambios ? 'Sin cambios: ya coincidía.' : 'Conteo guardado.');
        ['lote', 'caducidad', 'nota'].forEach(function (n) { f.querySelector('[name=' + n + ']').value = ''; });
        limpiarCantidades(f);
        alElegir();
      }).catch(function (e) { enviando(b, false); avisarError(e); });
    };
  }

  // ---------- ajustes ----------

  function vistaAjustes() {
    var gen = estado.gen;
    var admin = puede('ADMIN');
    var verUb = puedeP('almacenes', 'VER'), editarUb = puedeP('almacenes', 'EDITAR');
    var verUs = puedeP('usuarios', 'VER'), editarUs = puedeP('usuarios', 'EDITAR');
    var rolesAlta = [{ valor: 'VENDEDOR', texto: 'Vendedor' }, { valor: 'ALMACEN', texto: 'Almacén' }, { valor: 'ADMINISTRATIVO', texto: 'Administrativo' }];
    if (admin) rolesAlta.push({ valor: 'ADMIN', texto: 'Admin' });
    $vista.innerHTML = '<h2>Ajustes</h2>' +
      '<div class="panel"><h3>Versión</h3><p id="ajVersion">App: versión ' + esc(VERSION_APP) + (estado.versionServidor ? ' · Servidor: versión ' + esc(estado.versionServidor) : '') + '</p></div>' +
      (verUb ? '<div class="panel"><h3>Almacenes</h3>' + (editarUb ? '<p class="sub">Toca uno para cambiarlo.</p>' : '') + '<ul class="lista" id="ubLista"></ul>' +
        (editarUb ? '<button class="btn sec" type="button" id="ubNuevo">Agregar almacén o camioneta</button>' : '') + '<div id="ubForm"></div></div>' : '') +
      (admin ? '<div class="panel"><h3>Permisos</h3><p class="sub">Qué puede hacer cada perfil. El administrador siempre puede todo. Cada cambio queda registrado y aplica en la siguiente acción de esa persona.</p>' +
        '<div id="permTabla">Cargando…</div><h3>Cambios recientes</h3><ul class="lista" id="permCambios"></ul></div>' : '') +
      (verUs ? '<div class="panel"><h3>Usuarios</h3><ul class="lista" id="usLista"><li>Cargando…</li></ul>' +
        (editarUs ? '<form id="fUs">' +
          '<div class="fila"><div><label>Usuario</label><input name="usuario" required autocapitalize="none"></div><div><label>Nombre</label><input name="nombre" required></div></div>' +
          '<div class="fila"><div><label>Perfil</label><select name="rol">' + opciones(rolesAlta, 'VENDEDOR') + '</select></div>' +
          '<div><label>PIN inicial (6 a 8 dígitos)</label><input name="pin" type="password" inputmode="numeric" required></div></div>' +
          '<button class="btn" type="submit">Agregar usuario</button></form>' : '') + '</div>' : '') +
      (admin ? '<div class="panel"><h3>Conectar otro teléfono</h3><p class="sub">Manda este enlace solo a tu equipo, por mensaje directo. Al abrirlo, el teléfono queda conectado al servidor.</p>' +
        '<button class="btn sec" type="button" id="copiarEnlace">Copiar enlace</button><input id="enlaceTel" class="oculto" readonly></div>' +
        '<div class="panel"><h3>Accesos recientes</h3><ul class="lista" id="acLista"><li>Cargando…</li></ul></div>' : '') +
      '<div class="panel"><h3>Cambiar mi PIN</h3><form id="fPin">' +
      '<label>PIN actual</label><input name="pin_actual" type="password" inputmode="numeric" required>' +
      '<label>PIN nuevo (6 a 8 dígitos)</label><input name="pin_nuevo" type="password" inputmode="numeric" required>' +
      '<button class="btn" type="submit">Cambiar PIN</button></form></div>' +
      '<button class="btn sec" id="salir" type="button">Salir</button>';

    // ----- almacenes -----
    var vendedores = null;
    function pintarUbicaciones() {
      if (!verUb || !vigente(gen)) return;
      document.getElementById('ubLista').innerHTML = estado.ubicaciones.map(function (u) {
        return '<li' + (editarUb ? ' class="clic" data-id="' + esc(u.id) + '"' : '') + '><strong>' + esc(u.nombre) + '</strong> <span class="etq">' + esc(NOMBRE_TIPO[u.tipo] || u.tipo) + '</span>' +
          (u.activo === 'SI' ? '' : ' <span class="etq">Inactivo</span>') + (u.responsable ? '<div class="sub">Responsable: ' + esc(u.responsable) + '</div>' : '') + '</li>';
      }).join('');
      Array.prototype.forEach.call(document.querySelectorAll('#ubLista li[data-id]'), function (li) {
        li.onclick = function () { formUbicacion(li.dataset.id); };
      });
    }
    function conVendedores(listo) {
      if (vendedores) return listo();
      llamar('vendedores').then(function (r) { vendedores = r; if (vigente(gen)) listo(); }, function () { vendedores = []; if (vigente(gen)) listo(); });
    }
    /** Alta o edición de un almacén: nombre, vendedor responsable (camionetas) y activo. */
    function formUbicacion(id) {
      var u = estado.ubicaciones.filter(function (x) { return x.id === id; })[0] || { tipo: 'CAMIONETA', nombre: '', responsable_id: '', activo: 'SI' };
      conVendedores(function () {
        var tipos = [{ valor: 'CAMIONETA', texto: 'Camioneta' }, { valor: 'FIJO', texto: 'Almacén fijo' }];
        var puedeDesactivar = puedeP('borrar', 'EDITAR') && u.tipo !== 'GENERAL';
        document.getElementById('ubForm').innerHTML = '<form id="fUb" class="sub-panel"><h3>' + (id ? 'Editar ' + esc(u.nombre) : 'Nuevo almacén') + '</h3>' +
          '<input type="hidden" name="id" value="' + esc(u.id || '') + '">' +
          (id ? '<input type="hidden" name="tipo" value="' + esc(u.tipo) + '"><p class="sub">Tipo: ' + esc(NOMBRE_TIPO[u.tipo] || u.tipo) + '</p>'
            : '<label for="ubTipo">Tipo</label><select id="ubTipo" name="tipo">' + opciones(tipos, 'CAMIONETA') + '</select>') +
          '<label for="ubNombre">Nombre</label><input id="ubNombre" name="nombre" required maxlength="60" value="' + esc(u.nombre) + '" placeholder="Ej. Camioneta 3 o Bodega norte">' +
          '<div id="ubRespCaja"><label for="ubResp">Vendedor responsable</label><select id="ubResp" name="responsable_id"><option value="">Sin asignar</option>' +
          opciones(vendedores.map(function (v) { return { valor: v.id, texto: v.nombre }; }), u.responsable_id) + '</select></div>' +
          (id && (puedeDesactivar || u.activo !== 'SI') ? '<label for="ubActivo">Activo</label><select id="ubActivo" name="activo"' + (puedeDesactivar ? '' : ' disabled') + '>' +
            opciones([{ valor: 'SI', texto: 'Sí' }, { valor: 'NO', texto: 'No (desactivar)' }], u.activo) + '</select><p class="sub">Solo se desactiva si ya no tiene existencias.</p>' : '') +
          '<button class="btn" type="submit">Guardar</button><button class="btn sec" type="button" id="ubCancelar">Cancelar</button></form>';
        var f = document.getElementById('fUb');
        function tipoActual() { return id ? u.tipo : document.getElementById('ubTipo').value; }
        function mostrarResp() { document.getElementById('ubRespCaja').classList.toggle('oculto', tipoActual() !== 'CAMIONETA'); }
        if (!id) document.getElementById('ubTipo').onchange = mostrarResp;
        mostrarResp();
        document.getElementById('ubCancelar').onclick = function () { document.getElementById('ubForm').innerHTML = ''; };
        f.onsubmit = function (ev) {
          ev.preventDefault();
          var d = formulario('fUb');
          if (d.tipo !== 'CAMIONETA') d.responsable_id = '';
          if (!d.id) delete d.id;
          var b = f.querySelector('button[type=submit]'); enviando(b, true);
          llamar('guardarUbicacion', d).then(function () { avisar(id ? 'Almacén guardado.' : 'Almacén agregado.'); return cargarBase(); })
            .then(function () { if (vigente(gen)) ir('ajustes'); }).catch(function (e) { enviando(b, false); avisarError(e); });
        };
        f.scrollIntoView && f.scrollIntoView({ block: 'nearest' });
      });
    }
    pintarUbicaciones();
    if (editarUb) document.getElementById('ubNuevo').onclick = function () { formUbicacion(''); };

    // ----- permisos (solo admin) -----
    function pintarPermisos(d) {
      if (!vigente(gen)) return;
      var html = '<div class="tabla-scroll"><table class="permisos"><tr><th>Acción</th>' + d.roles.map(function (r) { return '<th>' + esc(r.texto) + '</th>'; }).join('') + '</tr>' +
        d.acciones.map(function (a) {
          return '<tr><td>' + esc(a.texto) + '</td>' + d.roles.map(function (r) {
            var actual = d.matriz[r.rol][a.clave];
            return '<td><select class="perm-sel nivel-' + esc(actual) + '" data-rol="' + esc(r.rol) + '" data-accion="' + esc(a.clave) + '" aria-label="' + esc(r.texto + ': ' + a.texto) + '">' +
              opciones(a.niveles.map(function (n) { return { valor: n.nivel, texto: n.texto }; }), actual) + '</select></td>';
          }).join('') + '</tr>';
        }).join('') + '</table></div>';
      document.getElementById('permTabla').innerHTML = html;
      var nombres = {};
      d.roles.forEach(function (r) { nombres[r.rol] = r.texto; });
      var acciones = {};
      d.acciones.forEach(function (a) { acciones[a.clave] = a.texto; });
      var niveles = { NADA: 'Nada', VER: 'Ver', EDITAR: 'Editar' };
      document.getElementById('permCambios').innerHTML = d.cambios.length ? d.cambios.map(function (c) {
        return '<li><strong>' + esc(nombres[c.rol] || c.rol) + '</strong>: ' + esc(acciones[c.accion] || c.accion) + '<div class="sub">' + esc(niveles[c.antes] || c.antes) + ' → ' + esc(niveles[c.despues] || c.despues) +
          ' · ' + esc(c.quien) + ' · ' + esc(fechaHora(c.fecha)) + '</div></li>';
      }).join('') : '<li>Sin cambios todavía.</li>';
      Array.prototype.forEach.call(document.querySelectorAll('#permTabla select'), function (sel) {
        sel.onchange = function () {
          sel.disabled = true;
          llamar('guardarPermiso', { rol: sel.dataset.rol, accion: sel.dataset.accion, nivel: sel.value }).then(function () {
            avisar('Permiso guardado.');
            return llamar('listarPermisos');
          }).then(pintarPermisos).catch(function (e) { avisarError(e); if (vigente(gen)) llamar('listarPermisos').then(pintarPermisos).catch(function () {}); });
        };
      });
    }

    if (admin) {
      llamar('listarPermisos').then(pintarPermisos).catch(function (e) { if (vigente(gen)) { document.getElementById('permTabla').textContent = errorTexto(e); } });

      llamar('listarAccesos').then(function (r) {
        if (!vigente(gen)) return;
        var nombres = { entrada: 'Entró', fallo: 'PIN incorrecto', permiso_negado: 'Sin permiso', pausa_global: 'Entrada en pausa' };
        document.getElementById('acLista').innerHTML = r.length ? r.slice(0, 30).map(function (x) {
          return '<li><strong>' + esc(nombres[x.resultado] || x.resultado) + '</strong> <span class="sub">' + esc(x.usuario) + ' · ' + esc(fechaHora(x.fecha)) + '</span>' +
            (x.detalle ? '<div class="sub">' + esc(x.detalle) + '</div>' : '') + '</li>';
        }).join('') : '<li>Sin accesos todavía.</li>';
      }).catch(function (e) { if (vigente(gen)) avisarError(e); });

      document.getElementById('copiarEnlace').onclick = function () {
        var enlace = location.origin + location.pathname + '#api=' + estado.api;
        var caja = document.getElementById('enlaceTel');
        function mostrarCaja() { caja.value = enlace; caja.classList.remove('oculto'); caja.select(); avisar('Copia el enlace de la caja.'); }
        if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(enlace).then(function () { avisar('Enlace copiado.'); }, mostrarCaja);
        else mostrarCaja();
      };
    }

    if (verUs) {
      llamar('listarUsuarios').then(function (r) {
        if (!vigente(gen)) return;
        document.getElementById('usLista').innerHTML = r.map(function (u) {
          return '<li><strong>' + esc(u.nombre) + '</strong> <span class="sub">' + esc(u.usuario) + '</span> <span class="etq">' + esc(NOMBRE_ROL[u.rol] || u.rol) + '</span>' + (u.activo === 'SI' ? '' : ' <span class="etq">Inactivo</span>') + '</li>';
        }).join('');
      }).catch(function (e) { if (vigente(gen)) avisarError(e); });
      if (editarUs) document.getElementById('fUs').onsubmit = function (ev) {
        ev.preventDefault();
        var b = ev.target.querySelector('button'); enviando(b, true);
        llamar('guardarUsuario', formulario('fUs')).then(function () { avisar('Usuario agregado.'); if (vigente(gen)) ir('ajustes'); })
          .catch(function (e) { enviando(b, false); avisarError(e); });
      };
    }

    document.getElementById('fPin').onsubmit = function (ev) {
      ev.preventDefault();
      var b = ev.target.querySelector('button'); enviando(b, true);
      cambiarPin('fPin', function () { enviando(b, false); ev.target.reset(); avisar('PIN cambiado. Se cerró tu sesión en otros teléfonos.'); })
        .catch(function (e) { enviando(b, false); avisarError(e); });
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
        .catch(function (e) { if (estado.sinSenal && estado.token) iniciar(); else if (!estado.token) avisarError(e); else salir(true); });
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

  // ---------- versión nueva ----------
  //
  // Cuando llega una versión nueva de la pantalla se avisa arriba: "Actualizando a la versión N…"
  // y al terminar "Listo: ya tienes la versión N." (la versión se recuerda en este teléfono).

  function franjaVersion(texto, listo) {
    var el = document.getElementById('actualiza');
    if (!el) return;
    el.textContent = texto;
    el.classList.remove('oculto');
    el.classList.toggle('listo', !!listo);
    clearTimeout(franjaVersion.reloj);
    if (listo) franjaVersion.reloj = setTimeout(function () { el.classList.add('oculto'); }, 5000);
  }

  /** ¿Hay algo escrito a medias? Entonces no se recarga sola la pantalla. */
  function escribiendo() {
    var a = document.activeElement;
    return !!a && /^(INPUT|SELECT|TEXTAREA)$/.test(a.tagName) && a.id !== 'escCodigo';
  }

  var versionAnterior = leer('jea_version');
  // Un teléfono que ya usaba la app (versión 2 no guardaba su número) también ve el aviso.
  if (versionAnterior !== VERSION_APP && (versionAnterior || leer('jea_api'))) {
    franjaVersion('Actualizando a la versión ' + VERSION_APP + '…');
    setTimeout(function () { franjaVersion('Listo: ya tienes la versión ' + VERSION_APP + '.', true); }, 1500);
  }
  escribir('jea_version', VERSION_APP);
  pintarPie();

  if ('serviceWorker' in navigator) {
    var habiaControl = !!navigator.serviceWorker.controller;
    var recargando = false;
    navigator.serviceWorker.addEventListener('message', function (ev) {
      var d = ev.data || {};
      if (d.tipo === 'actualizando' && /^[0-9.]{1,10}$/.test(String(d.version || '')) && String(d.version) !== VERSION_APP) {
        franjaVersion('Actualizando a la versión ' + d.version + '…');
      }
    });
    // La versión nueva ya tomó el control: se recarga para usarla (si no estás escribiendo).
    navigator.serviceWorker.addEventListener('controllerchange', function () {
      if (!habiaControl || recargando) return;
      function recargar() { recargando = true; location.reload(); }
      if (!escribiendo()) return recargar();
      franjaVersion('Hay una versión nueva. Toca aquí para usarla.');
      document.getElementById('actualiza').onclick = recargar;
    });
    navigator.serviceWorker.register('sw.js').catch(function () {});
  }
})();
