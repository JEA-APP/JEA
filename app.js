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
 * - Sin señal se pueden ver los últimos datos descargados. Movimientos y conteos
 *   hechos sin señal se guardan en el teléfono y se envían solos al volver la señal;
 *   lo demás (productos, entradas, ajustes) necesita señal.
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
  var LECTURAS = { datosBase: true, listarProductos: true, listarUbicaciones: true, existencias: true, existenciasTodas: true, historialLote: true, listarLotes: true, listarMinimos: true };
  var B = window.JEABusqueda;
  var ESPERA_MS = 30000;
  // Versión de la pantalla. Al publicar una nueva, súbela aquí y en sw.js (VERSION_APP).
  var VERSION_APP = '7';

  // gen: cambia cada vez que se abre una pantalla. Lo que llega tarde del servidor
  // para una pantalla que ya se cerró se ignora (antes eso daba errores en rojo).
  var estado = { api: null, token: null, caduca: 0, usuario: null, productos: [], ubicaciones: [], permisos: null, versionServidor: '',
    vista: 'existencias', sinSenal: false, listo: false, gen: 0, lotes: {},
    // verComo: { rol, vendedor_id, nombre } cuando el administrador ve la app como otro perfil ("Ver como").
    // categorias: [{ id, nombre, abrev, activo }]; minimos: { producto_id: [pieza, caja] } para quien vende.
    verComo: null, categorias: [], minimos: null,
    // ex: existencias en memoria ({ fecha (ms), datos del servidor }); repintar: lo que la pantalla actual hace cuando llegan datos nuevos.
    ex: null, repintar: null, indiceProductos: null };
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
    return 'jea_cache:' + (estado.usuario ? estado.usuario.id : '') + (estado.verComo ? '@' + textoVerComo() : '') + ':' + accion + ':' + JSON.stringify(datos || {});
  }

  // ---------- "Ver como" (solo el administrador) ----------
  //
  // El administrador elige un perfil y la app se comporta como ese perfil: el servidor
  // aplica los permisos de ese perfil (nunca más de los del administrador). Lo que se
  // guarda queda a nombre del administrador, con la marca del perfil que estaba viendo.

  /** Lo que se manda al servidor: 'ALMACEN', 'ADMINISTRATIVO', 'VENDEDOR' o 'VENDEDOR:<id>'. */
  function textoVerComo() {
    var v = estado.verComo;
    if (!v) return '';
    return v.rol + (v.vendedor_id ? ':' + v.vendedor_id : '');
  }
  function claveVerComo() { return 'jea_vercomo:' + (estado.usuario ? estado.usuario.id : ''); }
  /** Perfil con el que se ve la app ahora (el real, o el de "Ver como"). */
  function rolEf() { return estado.verComo ? estado.verComo.rol : (estado.usuario ? estado.usuario.rol : ''); }
  function esAdminReal() { return !!estado.usuario && estado.usuario.rol === 'ADMIN'; }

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
      body: JSON.stringify(estado.verComo && accion !== 'login' ? { accion: accion, datos: datos, token: estado.token, ver_como: textoVerComo() } : { accion: accion, datos: datos, token: estado.token }),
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
      // "Ver como" ya no se puede usar (ya no eres administrador o ese vendedor ya no existe): se vuelve a tu perfil.
      if (r && estado.verComo && /Ver como|vendedor elegido/i.test(r.error || '')) { setTimeout(function () { cambiarVerComo(null); }, 0); }
      if (r && r.codigo === 'CAMBIAR_PIN') pantallaCambiarPin();
      throw Object.assign(new Error((r && r.error) || 'Error desconocido.'), { servidor: true, codigo: r && r.codigo, actual: r && r.actual });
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

  /** v7: aviso con botón "Deshacer" (10 segundos) para cambios delicados como los permisos. */
  function avisarConDeshacer(texto, deshacer) {
    var a = document.getElementById('aviso');
    a.textContent = texto;
    var b = document.createElement('button');
    b.type = 'button'; b.className = 'enlace-aviso'; b.id = 'avisoDeshacer'; b.textContent = 'Deshacer';
    b.onclick = function () { a.className = 'aviso oculto'; deshacer(); };
    a.appendChild(b);
    a.className = 'aviso';
    clearTimeout(temporizador);
    temporizador = setTimeout(function () { a.className = 'aviso oculto'; }, 10000);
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
      Object.keys(localStorage).forEach(function (k) { if (k.indexOf('jea_cache:') === 0 || k.indexOf('jea_borrador:') === 0 || k.indexOf('jea_vercomo:') === 0 || k === 'jea_sesion') localStorage.removeItem(k); });
    } catch (e) {}
  }

  function puede(roles) { return !!estado.usuario && roles.split(',').indexOf(rolEf()) >= 0; }

  // Permisos del perfil (los manda el servidor). Si un servidor viejo no los manda, se usan los de siempre.
  var NIVEL = { NADA: 0, VER: 1, EDITAR: 2 };
  var PERMISOS_INICIO = {
    ALMACEN: { productos: 'EDITAR', registrar_conteo: 'EDITAR', mover: 'EDITAR', contar: 'EDITAR', entradas: 'EDITAR', costos: 'NADA', minimos: 'NADA', almacenes: 'VER', usuarios: 'NADA', borrar: 'NADA' },
    VENDEDOR: { productos: 'VER', registrar_conteo: 'NADA', mover: 'NADA', contar: 'NADA', entradas: 'NADA', costos: 'NADA', minimos: 'VER', almacenes: 'VER', usuarios: 'NADA', borrar: 'NADA' },
    ADMINISTRATIVO: { productos: 'EDITAR', registrar_conteo: 'NADA', mover: 'NADA', contar: 'NADA', entradas: 'EDITAR', costos: 'VER', minimos: 'VER', almacenes: 'VER', usuarios: 'NADA', borrar: 'NADA' }
  };
  /** ¿El usuario tiene al menos `minimo` (VER o EDITAR) en `accion`? Solo para mostrar u ocultar: el servidor decide. */
  function puedeP(accion, minimo) {
    if (!estado.usuario) return false;
    var rol = rolEf();
    if (rol === 'ADMIN') return true;
    var tabla = estado.permisos || PERMISOS_INICIO[rol] || {};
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

  /** Opciones del selector de producto. Con búsqueda: los más parecidos primero (máximo 60). */
  function opcionesProductos(valor, q) {
    var lista = buscarProductos(q).filter(function (p) { return p.activo === 'SI'; });
    if (String(q || '').trim()) {
      lista = lista.slice(0, 60);
      var elegido = productoPorId(valor);
      if (elegido && lista.indexOf(elegido) < 0) lista.unshift(elegido);
    }
    return opciones(lista.map(function (p) {
      return { valor: p.id, texto: p.nombre + ' · ' + p.sku };
    }), valor, 'Elige un producto');
  }

  /**
   * Al escanear en un selector de producto, elige ese producto (si está activo).
   * Acepta código de pieza, de caja, anteriores y GS1; alElegir(info) recibe lote y caducidad si el código los trae.
   * Un código que nadie tiene: siNoExiste(codigo) o, si no se da, la ventana "Código nuevo".
   */
  function elegirPorCodigo(idSelect, codigo, alElegir, siNoExiste) {
    var sel = document.getElementById(idSelect);
    if (!sel) return;
    function elegir(info) {
      var p = info.p;
      if (p.activo !== 'SI') return avisar(p.nombre + ' está inactivo en el catálogo.', true);
      if (!sel.isConnected) return;
      if (!Array.prototype.some.call(sel.options, function (o) { return o.value === p.id; })) sel.innerHTML = opcionesProductos(p.id);
      sel.value = p.id;
      avisar(p.nombre + (info.tipo === 'caja' ? ' (código de caja)' : ''));
      if (alElegir) alElegir(info);
    }
    var info = codigoInfo(codigo);
    if (info) return elegir(info);
    if (siNoExiste) { avisar('Ningún producto tiene el código ' + codigoParaGuardar(codigo) + '.', true); siNoExiste(codigo); return; }
    codigoDesconocido(codigo, { alResolver: elegir });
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

  function nombreUbicacion(id) {
    var u = estado.ubicaciones.filter(function (x) { return x.id === id; })[0];
    return u ? u.nombre : '';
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
      usarBase(r);
      return [r.productos, r.ubicaciones];
    }, function (e) {
      // Sin señal y sin esta llamada guardada todavía (o servidor anterior): las dos llamadas de antes.
      if (e && e.servidor && !/Acción desconocida/.test(e.message)) throw e;
      return Promise.all([llamar('listarProductos'), llamar('listarUbicaciones')]);
    }).then(function (r) { usarListas(r[0], r[1]); });
  }

  function usarBase(r) {
    estado.permisos = r.permisos || null;
    estado.versionServidor = r.version || '';
    if (r.aviso_privacidad && typeof r.aviso_privacidad === 'object') estado.avisoPriv = r.aviso_privacidad;
    // El servidor confirma quién eres (si cambió tu perfil o tu nombre, se actualiza aquí).
    if (r.usuario && estado.usuario && r.usuario.id === estado.usuario.id) { estado.usuario = r.usuario; guardarSesion(); }
    if (Array.isArray(r.categorias)) estado.categorias = r.categorias;
    // El servidor no reconoce "Ver como" (servidor anterior o ya no eres administrador): se quita.
    if (estado.verComo && (!esAdminReal() || ('ver_como' in r && !r.ver_como))) { estado.verComo = null; escribir(claveVerComo(), null); pintarVerComo(); }
    revisarVersion();
  }

  function usarListas(productos, ubicaciones) {
    estado.productos = productos.slice().sort(function (a, b) { return a.nombre.localeCompare(b.nombre); });
    var orden = { GENERAL: 0, FIJO: 1, CAMIONETA: 2 };
    estado.ubicaciones = ubicaciones.slice().sort(function (a, b) { return a.tipo === b.tipo ? a.nombre.localeCompare(b.nombre) : (orden[a.tipo] || 0) - (orden[b.tipo] || 0); });
  }

  // ---------- productos por código de barras ----------

  // v7: cada producto tiene código de pieza (codigo_barras) y, si se maneja por caja, de caja (codigo_caja).
  // Los códigos que se cambiaron quedan en codigos_viejos ("P:…;C:…") y se siguen reconociendo.

  /** Para comparar códigos: los numéricos se rellenan con ceros a 14 (EAN-13, UPC-A y GTIN-14 del mismo producto coinciden). */
  function claveCodigo(c) {
    var s = String(c === null || c === undefined ? '' : c).trim().toUpperCase();
    return /^\d{8,14}$/.test(s) ? ('00000000000000' + s).slice(-14) : s;
  }

  /** Códigos de un producto: [{ c (para comparar), tipo: 'pieza' | 'caja', actual }]. */
  function codigosProducto(p) {
    var r = [];
    if (!p) return r;
    if (p.codigo_barras) r.push({ c: claveCodigo(p.codigo_barras), tipo: 'pieza', actual: true });
    if (p.codigo_caja) r.push({ c: claveCodigo(p.codigo_caja), tipo: Number(p.piezas_caja) > 1 ? 'caja' : 'pieza', actual: true });
    String(p.codigos_viejos || '').split(';').forEach(function (x) {
      var m = /^([PC]):(.+)$/.exec(x.trim());
      if (m) r.push({ c: claveCodigo(m[2]), tipo: m[1] === 'C' && Number(p.piezas_caja) > 1 ? 'caja' : 'pieza', actual: false });
    });
    return r;
  }

  /**
   * Lee un código GS1 (DataMatrix, QR o GS1-128 de medicamentos y material de curación):
   * (01) GTIN, (17) caducidad AAMMDD, (10) lote, (21) serie. Devuelve null si no es GS1.
   * Llega con separadores invisibles (GS) o escrito con paréntesis: (01)07501234567890(17)271231(10)AB12.
   */
  var AI_FIJOS = { '00': 18, '01': 14, '02': 14, '11': 6, '12': 6, '13': 6, '15': 6, '16': 6, '17': 6, '20': 2 };
  function leerGS1(raw) {
    var s = String(raw || '').replace(/^\]([CdQe])\d/, '');
    var r = {}, partes;
    if (/^\(\d{2,4}\)/.test(s)) {
      partes = s.match(/\((\d{2,4})\)([^(]*)/g) || [];
      partes.forEach(function (x) { var m = /^\((\d{2,4})\)(.*)$/.exec(x); if (m) r[m[1]] = m[2].trim(); });
    } else {
      if (!/^(01|02)\d{14}/.test(s) || s.length <= 16) return null;
      var i = 0, vueltas = 0;
      while (i < s.length && vueltas++ < 20) {
        if (s.charAt(i) === '\u001d') { i++; continue; }
        var ai = s.substr(i, 2);
        if (AI_FIJOS[ai]) { r[ai] = s.substr(i + 2, AI_FIJOS[ai]); i += 2 + AI_FIJOS[ai]; continue; }
        if (ai === '10' || ai === '21' || ai === '22' || ai === '30' || ai === '37' || ai === '91' || ai === '92') {
          var fin = s.indexOf('\u001d', i + 2);
          if (fin < 0) fin = s.length;
          r[ai] = s.slice(i + 2, fin);
          i = fin;
          continue;
        }
        break; // otro identificador: lo que sigue no se usa
      }
    }
    var gtin = r['01'] || r['02'] || '';
    if (!/^\d{14}$/.test(gtin)) return null;
    var cad = '';
    var f = r['17'] || r['15'];
    if (/^\d{6}$/.test(f || '')) {
      var y = 2000 + Number(f.slice(0, 2)), mes = Number(f.slice(2, 4)), d = Number(f.slice(4, 6));
      if (mes >= 1 && mes <= 12) {
        var ultimo = new Date(y, mes, 0).getDate();
        if (!d) d = ultimo; // día 00 = último día del mes
        if (d <= ultimo) cad = y + '-' + ('0' + mes).slice(-2) + '-' + ('0' + d).slice(-2);
      }
    }
    var lote = String(r['10'] || '').replace(/[^0-9A-Za-z\-\/.]/g, '').slice(0, 40);
    // El código que se guarda: el GTIN sin el 0 de relleno (EAN-13), como lo trae la etiqueta lineal.
    var codigo = gtin.charAt(0) === '0' ? gtin.slice(1) : gtin;
    return { gtin: gtin, codigo: codigo, lote: lote, caducidad: cad };
  }

  /**
   * ¿De qué producto es este código? Acepta código de pieza, de caja, los anteriores, la clave (SKU)
   * y códigos GS1 con lote y caducidad. Devuelve { p, tipo: 'pieza' | 'caja', codigo, lote, caducidad } o null.
   * Un código desconocido devuelve null.
   */
  function codigoInfo(codigo) {
    codigo = String(codigo || '').trim();
    if (!codigo) return null;
    var gs1 = leerGS1(codigo);
    var buscado = claveCodigo(gs1 ? gs1.gtin : codigo);
    var clave = codigo.toUpperCase();
    var mejor = null;
    estado.productos.some(function (p) {
      var x = codigosProducto(p).filter(function (k) { return k.c === buscado; })[0];
      if (x && (!mejor || (x.actual && !mejor.actual))) mejor = { p: p, tipo: x.tipo, actual: x.actual };
      return mejor && mejor.actual;
    });
    if (!mejor && !gs1) {
      var porClave = estado.productos.filter(function (p) { return String(p.sku || '').toUpperCase() === clave; })[0];
      if (porClave) mejor = { p: porClave, tipo: 'pieza', actual: true };
    }
    if (!mejor) return null;
    return { p: mejor.p, tipo: mejor.tipo, codigo: gs1 ? gs1.codigo : codigo, lote: gs1 ? gs1.lote : '', caducidad: gs1 ? gs1.caducidad : '' };
  }

  /** El código que se guarda en el catálogo (de un GS1, solo el GTIN). */
  function codigoParaGuardar(codigo) {
    var gs1 = leerGS1(codigo);
    return gs1 ? gs1.codigo : String(codigo || '').trim();
  }

  /** Busca el producto con ese código de barras (pieza, caja o anterior) o clave. */
  function productoPorCodigo(codigo) {
    var i = codigoInfo(codigo);
    return i ? i.p : null;
  }

  var porIdCache = { lista: null, mapa: null };
  function productoPorId(id) {
    if (porIdCache.lista !== estado.productos || porIdCache.n !== estado.productos.length) {
      porIdCache = { lista: estado.productos, n: estado.productos.length, mapa: Object.create(null) };
      estado.productos.forEach(function (p) { porIdCache.mapa[p.id] = p; });
    }
    return porIdCache.mapa[id] || null;
  }

  /**
   * Búsqueda flexible en el catálogo (ver busqueda.js): tolera acentos y errores
   * de escritura, los más parecidos primero; un código de barras busca exacto.
   */
  function buscarProductos(q) {
    var ind = estado.indiceProductos;
    if (!ind || ind.lista !== estado.productos || ind.n !== estado.productos.length) {
      ind = estado.indiceProductos = { lista: estado.productos, n: estado.productos.length, i: B.indice(estado.productos, function (p) {
        var codigos = [p.codigo_barras, p.codigo_caja].concat(String(p.codigos_viejos || '').split(';').map(function (x) { return x.replace(/^[PC]:/, ''); })).filter(Boolean);
        return { texto: [p.nombre, p.sku, p.presentacion, p.categoria, p.marca, p.sustancia].join(' '), nombre: p.nombre, codigo: codigos, clave: p.sku };
      }) };
    }
    return B.buscar(ind.i, q);
  }

  // ---------- escáner de código de barras (se usa en todo lo que tenga que ver con producto) ----------
  //
  // Usa el lector de códigos que trae Chrome en Android (BarcodeDetector): funciona sin señal
  // y sin descargar nada. Donde no existe (o no hay permiso de cámara) se escribe el código a mano.
  // Uso: botonEscaner('id') en el HTML y luego conEscaner('id', function (codigo) { ... }).

  // v7: también DataMatrix y QR (los GS1 de medicamentos traen lote y caducidad).
  var FORMATOS_CODIGO = ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128', 'data_matrix', 'qr_code', 'itf'];
  var escaner = { abierto: false, flujo: null, detector: null, alLeer: null, reloj: null };
  // Para quitar un paso del historial sin cambiar de pantalla (escáner o ventana que se cierra).
  var ignorarPop = 0, despuesPop = null;
  function volverSilencioso(despues) {
    ignorarPop++;
    despuesPop = despues || null;
    history.back();
  }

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
    history.pushState(Object.assign({}, history.state, { escaner: true, n: nivel() + 1 }), '');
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
      volverSilencioso(despues);
    } else if (despues) {
      despues();
    }
  }

  function prepararEscaner() {
    document.getElementById('escCerrar').onclick = function () { cerrarEscaner(true); };
    document.getElementById('fEsc').onsubmit = function (ev) {
      ev.preventDefault();
      var codigo = document.getElementById('escCodigo').value.trim();
      if (!/^[0-9A-Za-z-]{3,40}$/.test(codigo) && !leerGS1(codigo)) return mensajeEscaner('Escribe el código completo (solo números y letras).');
      leido(codigo);
    };
  }

  // ---------- navegación con el botón Atrás ----------
  //
  // Existencias es el inicio. Desde cualquier pestaña (Catálogo, Mover, Conteo,
  // Entradas, Ajustes), Atrás regresa a Existencias; desde Existencias, Atrás sale.
  // Una pantalla hija (historial del lote) o una ventana se cierran primero.
  // Cada paso del historial lleva n = qué tan lejos está del inicio
  // (Existencias 0, pestaña 1, pantalla hija o ventana +1).

  var navPendiente = null; // qué hacer en el próximo popstate en vez de mostrar

  function nivel() { var st = history.state; return st && typeof st.n === 'number' ? st.n : 0; }

  function mostrar(st) {
    st = st && st.p ? st : { p: 'existencias', n: 0 };
    cerrarVentanaUI();
    estado.vista = st.p;
    estado.gen++;
    estado.repintar = null;
    var pestana = { historial: 'existencias' }[st.p] || st.p;
    Array.prototype.forEach.call(document.querySelectorAll('#menu button'), function (b) { b.classList.toggle('activo', b.dataset.vista === pestana); });
    if (st.p === 'historial') return verHistorial(st.lote);
    ({ existencias: vistaExistencias, catalogo: vistaCatalogo, mover: vistaMover, conteo: vistaConteo, entradas: vistaEntradas, revisar: vistaRevisar, ajustes: vistaAjustes }[st.p] || vistaExistencias)(st);
  }

  /** Abre una pantalla hija (historial del lote): Atrás regresa a donde estabas. */
  function abrir(st) {
    st.n = nivel() + 1;
    history.pushState(st, '');
    mostrar(st);
  }

  /** Cambia de pestaña. Las pestañas no se apilan: Atrás siempre lleva a Existencias. */
  function ir(vista) {
    var n = nivel();
    if (vista === 'existencias') {
      if (n > 0) { history.go(-n); return; } // al regresar se ve con sus filtros
      return mostrar(history.state && history.state.p === 'existencias' ? history.state : { p: 'existencias', n: 0 });
    }
    var st = { p: vista, n: 1 };
    if (n === 0) { history.pushState(st, ''); return mostrar(st); }
    if (n === 1) { history.replaceState(st, ''); return mostrar(st); }
    navPendiente = function () { history.replaceState(st, ''); mostrar(st); };
    history.go(-(n - 1));
  }

  /** Desde una pantalla de detalle, vuelve a la anterior. */
  function regresar(defecto) {
    if ((history.state || {}).p === 'historial') history.back();
    else ir(defecto);
  }

  /** Recuerda filtros de la pantalla actual, para que Atrás la deje como estaba. */
  function recordar(cambios) {
    var actual = history.state;
    if (!actual || actual.escaner || actual.modal) return;
    history.replaceState(Object.assign({}, actual, cambios), '');
  }

  window.addEventListener('popstate', function (ev) {
    if (ignorarPop > 0) {
      ignorarPop--;
      var despues = despuesPop; despuesPop = null;
      if (despues) despues();
      return;
    }
    if (escaner.abierto) { cerrarEscaner(false); return; }
    if (ventanaActual) { pedirCerrar(true); return; }
    if (navPendiente) { var f = navPendiente; navPendiente = null; f(); return; }
    if (!estado.listo) return;
    mostrar(ev.state);
  });

  // ---------- ventanas (editar sin salir de la pantalla) ----------
  //
  // No ocupan toda la pantalla. Se cierran con Cancelar, con la X, tocando afuera
  // o con Atrás; si hay cambios sin guardar, primero pregunta "¿Descartar cambios?".

  var ventanaActual = null;

  /**
   * op: { titulo, html, hayCambios(): bool, alDescartar(), alCerrar() }.
   * Devuelve el elemento del cuerpo para conectar el formulario.
   */
  function ventana(op) {
    cerrarVentanaUI();
    var cont = document.createElement('div');
    cont.className = 'ventana';
    cont.id = 'ventana';
    cont.setAttribute('role', 'dialog');
    cont.setAttribute('aria-modal', 'true');
    cont.innerHTML = '<div class="ventana-caja"><div class="ventana-cab"><h2>' + esc(op.titulo) + '</h2>' +
      '<button type="button" class="ventana-x" id="ventanaX" aria-label="Cerrar">×</button></div>' +
      '<div class="ventana-cuerpo" id="ventanaCuerpo">' + op.html + '</div>' +
      '</div>' +
      // v7: "¿Descartar cambios?" flota al centro, encima de la ventana.
      '<div class="ventana-pregunta oculto" id="ventanaPregunta" role="alertdialog" aria-modal="true" aria-label="¿Descartar cambios?"><div class="pregunta-caja">' +
      '<p><strong>¿Descartar cambios?</strong></p>' +
      '<p class="sub">Lo que escribiste no se ha guardado.</p>' +
      '<div class="fila"><button type="button" class="btn sec" id="ventanaSeguir">Seguir editando</button>' +
      '<button type="button" class="btn peligro" id="ventanaDescartar">Descartar</button></div></div></div>';
    document.body.appendChild(cont);
    ventanaActual = { el: cont, op: op, n: nivel() + 1 };
    history.pushState(Object.assign({}, history.state, { modal: true, escaner: false, n: ventanaActual.n }), '');
    ajustarAlTeclado();
    // Tocar afuera de la caja la cierra.
    cont.addEventListener('click', function (ev) {
      if (ev.target === cont) pedirCerrar(false);
      // Tocar afuera del aviso es como "Seguir editando".
      else if (ev.target && ev.target.id === 'ventanaPregunta') ev.target.classList.add('oculto');
    });
    document.getElementById('ventanaX').onclick = function () { pedirCerrar(false); };
    document.getElementById('ventanaSeguir').onclick = function () { document.getElementById('ventanaPregunta').classList.add('oculto'); };
    document.getElementById('ventanaDescartar').onclick = function () {
      var v = ventanaActual;
      if (v && v.op.alDescartar) v.op.alDescartar();
      cerrarVentana();
    };
    return document.getElementById('ventanaCuerpo');
  }

  /** El usuario quiere cerrar (afuera, X, Cancelar, Atrás). Con cambios, pregunta. */
  function pedirCerrar(desdeAtras) {
    var v = ventanaActual;
    if (!v) return;
    if (!v.el.isConnected) { cerrarVentanaUI(); return; }
    if (v.op.hayCambios && v.op.hayCambios()) {
      var pregunta = document.getElementById('ventanaPregunta');
      if (desdeAtras) {
        // v7: un segundo Atrás con "¿Descartar cambios?" abierto cierra la ventana sin guardar ni borrar:
        // el borrador se queda y al abrirla otra vez sale "Borrador recuperado".
        if (!pregunta.classList.contains('oculto')) {
          if (v.op.alGuardarBorrador) v.op.alGuardarBorrador();
          cerrarVentana(true);
          avisar('Cerré sin guardar. Tu borrador se queda 30 minutos: al abrirlo otra vez lo recuperas.');
          return;
        }
        // Atrás ya quitó el paso de la ventana: se regresa a él (hacia adelante, sin crear pasos nuevos;
        // un paso nuevo sin tocar la pantalla Chrome lo salta y el siguiente Atrás sacaba de la app).
        volverAVentana(v);
      }
      pregunta.classList.remove('oculto');
      return;
    }
    if (v.op.alDescartar) v.op.alDescartar();
    cerrarVentana(desdeAtras);
  }

  /** Regresa al paso del historial de la ventana abierta después de un Atrás. */
  function volverAVentana(v) {
    var paso = v.n - nivel();
    if (paso <= 0) return;
    ignorarPop++;
    history.go(paso);
    // Si el navegador no pudo ir hacia adelante, se pone el paso otra vez (como antes).
    setTimeout(function () {
      if (ventanaActual !== v || nivel() >= v.n) return;
      if (ignorarPop > 0) ignorarPop--;
      history.pushState(Object.assign({}, history.state, { modal: true, escaner: false, n: v.n }), '');
    }, 600);
  }

  /** Con el teclado abierto, la ventana se acomoda al espacio que queda visible. */
  function ajustarAlTeclado() {
    var vv = window.visualViewport;
    var raiz = document.documentElement;
    if (!vv) return;
    raiz.style.setProperty('--alto-visible', Math.round(vv.height) + 'px');
    if (!ajustarAlTeclado.puesto) {
      ajustarAlTeclado.puesto = true;
      vv.addEventListener('resize', function () {
        raiz.style.setProperty('--alto-visible', Math.round(vv.height) + 'px');
        var activo = document.activeElement;
        if (ventanaActual && activo && ventanaActual.el.contains(activo) && activo.scrollIntoView) activo.scrollIntoView({ block: 'center' });
      });
    }
  }

  /** Cierra la ventana (después de guardar o de descartar). */
  function cerrarVentana(yaSinHistorial, despues) {
    var v = ventanaActual;
    if (!v) { if (despues) despues(); return; }
    cerrarVentanaUI();
    if (!yaSinHistorial && history.state && history.state.modal) volverSilencioso(despues);
    else if (despues) despues();
  }

  function cerrarVentanaUI() {
    var v = ventanaActual;
    if (!v) return;
    ventanaActual = null;
    if (v.el.parentNode) v.el.parentNode.removeChild(v.el);
    if (v.op.alCerrar) v.op.alCerrar();
  }

  // ---------- borradores (lo escrito en una ventana no se pierde si se cierra sin querer) ----------
  //
  // Se guardan en este teléfono, por usuario, 30 minutos. Cancelar o guardar los borra.
  // Nunca se guardan precios mínimos ni costos.

  var BORRADOR_MS = 30 * 60000;

  function claveBorrador(tipo, id) {
    return 'jea_borrador:' + (estado.usuario ? estado.usuario.id : '') + ':' + tipo + ':' + (id || 'nuevo');
  }

  function leerBorrador(tipo, id) {
    var b = leer(claveBorrador(tipo, id));
    if (!b || !b.valores) return null;
    if (Date.now() - (Number(b.t) || 0) > BORRADOR_MS) { escribir(claveBorrador(tipo, id), null); return null; }
    return b;
  }

  function guardarBorrador(tipo, id, base, valores) { escribir(claveBorrador(tipo, id), { t: Date.now(), base: base || '', valores: valores }); }
  function borrarBorrador(tipo, id) { escribir(claveBorrador(tipo, id), null); }

  /** Valores con nombre de un formulario (sin los de `fuera`). */
  function valoresForm(f, fuera) {
    var v = {};
    Array.prototype.forEach.call(f.elements, function (el) {
      if (!el.name || (fuera && fuera.indexOf(el.name) >= 0)) return;
      v[el.name] = el.value;
    });
    return v;
  }

  function ponerValores(f, valores) {
    Object.keys(valores || {}).forEach(function (k) {
      var el = f.elements.namedItem ? f.elements.namedItem(k) : f.querySelector('[name="' + k + '"]');
      if (!el || el.type === 'hidden' || el.disabled || el.readOnly) return;
      // Una lista que no tiene ese valor (por ejemplo, una categoría que ya no está) lo agrega para no perderlo.
      if (el.tagName === 'SELECT' && valores[k] !== '' && !Array.prototype.some.call(el.options, function (o) { return o.value === String(valores[k]); })) {
        var o = document.createElement('option');
        o.value = String(valores[k]); o.textContent = String(valores[k]) + ' (no está en la lista)';
        el.appendChild(o);
      }
      el.value = valores[k];
    });
  }

  function haceCuanto(ms) {
    var min = Math.max(0, Math.round((Date.now() - ms) / 60000));
    if (min < 1) return 'hace un momento';
    if (min < 60) return 'hace ' + min + ' min';
    var h = Math.round(min / 60);
    if (h < 24) return 'hace ' + h + ' h';
    var d = Math.round(h / 24);
    return 'hace ' + d + (d === 1 ? ' día' : ' días');
  }

  /**
   * Conecta un formulario de ventana con su borrador: lo recupera al abrir (con aviso),
   * lo guarda al escribir y dice si hay cambios. `actual` es el dato guardado ahora
   * (para avisar si cambió mientras el borrador esperaba).
   * campos: [{ k, texto }] para mostrar las dos versiones.
   */
  function conBorrador(f, tipo, id, actual, campos, fuera, refrescar) {
    var base = (actual && actual.actualizado) || '';
    var inicial = valoresForm(f, fuera);
    var caja = f.querySelector('.borrador-aviso');
    var b = leerBorrador(tipo, id);
    var r = {
      base: base,
      hayCambios: function () { var v = valoresForm(f, fuera); return Object.keys(v).some(function (k) { return String(v[k]) !== String(inicial[k]); }); },
      borrar: function () { borrarBorrador(tipo, id); },
      guardar: function () { if (r.hayCambios()) guardarBorrador(tipo, id, r.base, valoresForm(f, fuera)); else borrarBorrador(tipo, id); }
    };
    /** El dato cambió mientras el borrador esperaba: se muestran las dos versiones antes de guardar. */
    function avisarCambio(ahora) {
      var nueva = (ahora && ahora.actualizado) || '';
      if (!caja || !f.isConnected || !b.base || !nueva || b.base === nueva) return;
      var donde = caja.querySelector('.conflicto-caja');
      if (!donde) return;
      r.base = b.base; // si guarda sin decidir, el servidor también avisa
      mostrarConflicto(donde, 'Esto cambió desde que empezaste el borrador. Revisa antes de guardar.',
        valoresForm(f, fuera), ahora, campos, function (opcion) {
          if (opcion === 'mio') { r.base = nueva; r.guardar(); return; }
          borrarBorrador(tipo, id);
          r.base = nueva;
          ponerValores(f, aValoresForm(ahora, campos));
          inicial = valoresForm(f, fuera);
          caja.innerHTML = '';
          f.dispatchEvent(new Event('input'));
        }, 'Seguir con mi borrador');
    }
    if (b) {
      ponerValores(f, b.valores);
      if (caja) {
        caja.innerHTML = '<div class="nota-caja">Borrador recuperado (' + esc(haceCuanto(b.t)) + ').' +
          ' <button type="button" class="enlace" data-borrador="descartar">Descartar borrador</button><div class="conflicto-caja"></div></div>';
        caja.querySelector('[data-borrador=descartar]').onclick = function () {
          borrarBorrador(tipo, id);
          r.base = base;
          ponerValores(f, inicial);
          caja.innerHTML = '';
          f.dispatchEvent(new Event('input'));
        };
      }
      if (id) {
        avisarCambio(actual);
        // Lo que hay en el teléfono puede ser viejo: se pregunta al servidor si cambió.
        if (refrescar) refrescar().then(avisarCambio, function () {});
      }
    }
    f.addEventListener('input', r.guardar);
    f.addEventListener('change', r.guardar);
    return r;
  }

  function aValoresForm(dato, campos) {
    var v = {};
    campos.forEach(function (c) { v[c.k] = dato && dato[c.k] !== undefined && dato[c.k] !== null ? String(dato[c.k]) : ''; });
    return v;
  }

  /** Tabla con "Lo tuyo" y "Guardado ahora" (solo lo que es distinto) y dos botones. */
  function mostrarConflicto(caja, mensaje, mio, guardado, campos, alElegir, textoMio) {
    if (!caja) return;
    var distintos = campos.filter(function (c) {
      return mio[c.k] !== undefined && String(mio[c.k] === null ? '' : mio[c.k]).trim() !== String(guardado && guardado[c.k] !== undefined && guardado[c.k] !== null ? guardado[c.k] : '').trim();
    });
    function ver(c, v) { v = v === undefined || v === null ? '' : String(v); return c.ver ? c.ver(v) : v; }
    caja.innerHTML = '<div class="conflicto" role="alert"><strong>' + esc(mensaje) + '</strong>' +
      (distintos.length ? '<div class="tabla-scroll"><table><tr><th></th><th>Lo tuyo</th><th>Guardado ahora</th></tr>' + distintos.map(function (c) {
        return '<tr><td>' + esc(c.texto) + '</td><td>' + esc(ver(c, mio[c.k])) + '</td><td>' + esc(ver(c, guardado ? guardado[c.k] : '')) + '</td></tr>';
      }).join('') + '</table></div>' : '<p class="sub">Los campos que editas quedaron iguales.</p>') +
      '<div class="fila"><button type="button" class="btn" data-conflicto="mio">' + esc(textoMio || 'Guardar lo mío') + '</button>' +
      '<button type="button" class="btn sec" data-conflicto="guardado">Usar lo guardado</button></div></div>';
    Array.prototype.forEach.call(caja.querySelectorAll('[data-conflicto]'), function (b) {
      b.onclick = function () { var op = b.dataset.conflicto; caja.innerHTML = ''; alElegir(op); };
    });
  }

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
    // Lo guardado sin señal se perdería: primero hay que enviarlo.
    if (!silencioso && estado.usuario && pendientes().length) {
      avisar('Tienes movimientos guardados sin señal. Conéctate para enviarlos antes de salir.', true);
      enviarPendientes();
      return;
    }
    if (estado.token && !silencioso) llamar('logout').catch(function () {});
    estado.ex = null; estado.repintar = null; exPedido = null; estado.gen++;
    cerrarVentanaUI();
    estado.token = null; estado.usuario = null; estado.caduca = 0; estado.listo = false; estado.verComo = null;
    pintarVerComo();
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

  /** Nombre del perfil que se está viendo ("Vendedor · Juan" en "Ver como"). */
  function nombreVerComo() {
    var v = estado.verComo;
    if (!v) return '';
    return (NOMBRE_ROL[v.rol] || v.rol) + (v.nombre ? ' · ' + v.nombre : (v.rol === 'VENDEDOR' ? ' sin camioneta' : ''));
  }

  /** Franja fija "Viendo como …  [Volver a Admin]" mientras dura "Ver como". */
  function pintarVerComo() {
    var f = document.getElementById('verComoFranja');
    if (!estado.verComo || !estado.usuario) { if (f) f.parentNode.removeChild(f); return; }
    if (!f) {
      f = document.createElement('div');
      f.id = 'verComoFranja';
      f.className = 'ver-como';
      f.setAttribute('role', 'status');
      var menu = document.getElementById('menu');
      menu.parentNode.insertBefore(f, menu);
    }
    f.innerHTML = '<span>Viendo como <strong>' + esc(nombreVerComo()) + '</strong></span><button type="button" id="verComoSalir">Volver a Admin</button>';
    document.getElementById('verComoSalir').onclick = function () { cambiarVerComo(null); };
  }

  /** Entra o sale de "Ver como" y vuelve a cargar la app con ese perfil. v: { rol, vendedor_id, nombre } o null. */
  function cambiarVerComo(v) {
    if (v && !esAdminReal()) return;
    estado.verComo = v || null;
    escribir(claveVerComo(), estado.verComo);
    estado.permisos = null; estado.ex = null; estado.minimos = null; estado.lotes = {}; estado.indiceProductos = null;
    exPedido = null; estado.gen++;
    cerrarVentanaUI();
    pintarVerComo();
    avisar(v ? 'Ahora ves la app como ' + nombreVerComo() + '.' : 'Volviste a tu perfil de administrador.');
    iniciar();
  }

  function iniciar() {
    estado.listo = false;
    if (estado.usuario.debe_cambiar === 'SI') return pantallaCambiarPin();
    // "Ver como" se recuerda en este teléfono (solo si eres administrador).
    estado.verComo = esAdminReal() ? leer(claveVerComo()) : null;
    if (estado.verComo && !/^(ALMACEN|VENDEDOR|ADMINISTRATIVO)$/.test(estado.verComo.rol || '')) estado.verComo = null;
    pintarVerComo();
    function arriba() {
      var rol = rolEf();
      document.getElementById('quien').textContent = estado.usuario.nombre + ' · ' + (estado.verComo ? 'viendo como ' : '') + (NOMBRE_ROL[rol] || rol);
      document.getElementById('menu').classList.remove('oculto');
      pintarMenu();
    }
    function abrirInicio() {
      estado.listo = true;
      history.replaceState({ p: 'existencias', n: 0 }, '');
      mostrar({ p: 'existencias', n: 0 });
      // La primera vez que esta persona entra en este teléfono ve el aviso de privacidad.
      if (avisoPendiente() && !ventanaActual) mostrarAviso();
    }
    arriba();
    // Arranque rápido: con lo último guardado en el teléfono se entra al instante
    // y los datos se actualizan solos en cuanto responde el servidor.
    var guardado = leer(claveCache('datosBase', {}));
    if (guardado && guardado.data && guardado.data.productos) {
      usarBase(guardado.data);
      usarListas(guardado.data.productos, guardado.data.ubicaciones || []);
      arriba();
      abrirInicio();
      cargarBase().then(function () {
        if (!estado.token) return;
        if (estado.usuario.debe_cambiar === 'SI') return pantallaCambiarPin();
        arriba();
        if (estado.repintar) estado.repintar();
        enviarPendientes();
      }).catch(function () {});
      return;
    }
    // La tarjeta de entrada se quita de inmediato; mientras llegan los datos se ve "Cargando…".
    $vista.innerHTML = '<div class="panel"><p>Cargando…</p></div>';
    cargarBase().then(function () {
      arriba();
      abrirInicio();
      enviarPendientes();
    }).catch(function (e) {
      if (!estado.token) return;
      $vista.innerHTML = '<div class="panel"><p>' + esc(errorTexto(e)) + '</p><button class="btn" type="button" id="reintentar">Intentar de nuevo</button></div>';
      document.getElementById('reintentar').onclick = iniciar;
    });
  }

  // ---------- existencias en memoria (rápidas y también sin señal) ----------
  //
  // Se piden todas de una vez en formato compacto (existenciasTodas) y se guardan en el
  // teléfono. Al abrir la app aparecen de inmediato las últimas guardadas, con aviso de
  // qué tan viejas son, y se actualizan solas en cuanto hay señal.

  var EX_FRESCA_MS = 60000;
  var exPedido = null;

  /** Respuesta compacta del servidor → una fila por lote y ubicación. */
  function desplegarExistencias(d) {
    var lotes = (d && d.lotes) || [], ubic = (d && d.ubic) || [];
    var filas = [];
    ((d && d.filas) || []).forEach(function (f) {
      var l = lotes[f[1]];
      if (!l) return;
      var F = Number(f[2]) || 0, NF = Number(f[3]) || 0;
      if (!F && !NF) return;
      filas.push({ ubicacion_id: ubic[f[0]], lote_id: l[0], producto_id: l[1], lote: l[2], caducidad: l[3] || '', F: F, NF: NF });
    });
    return filas;
  }

  function usarExistencias(d, t) {
    estado.ex = { t: Number(t) || Date.now(), filas: desplegarExistencias(d), alDia: 0 };
    estado.ex.filas.forEach(function (e) { estado.lotes[e.lote_id] = { lote: e.lote, caducidad: e.caducidad, producto_id: e.producto_id }; });
  }

  /** Lo último guardado en el teléfono (si aún no está en memoria). */
  function existenciasGuardadas() {
    if (estado.ex) return estado.ex;
    var g = leer(claveCache('existenciasTodas', {}));
    if (g && g.data) usarExistencias(g.data, g.fecha);
    return estado.ex;
  }

  /** Pide existencias al servidor (una sola vez aunque varias pantallas las pidan). */
  function cargarExistencias(forzar) {
    existenciasGuardadas();
    if (!forzar && estado.ex && estado.ex.alDia && Date.now() - estado.ex.alDia < EX_FRESCA_MS) return Promise.resolve(estado.ex);
    if (exPedido) return exPedido;
    exPedido = llamar('existenciasTodas').then(function (d) {
      exPedido = null;
      // Sin señal, llamar devuelve lo guardado: se queda lo que ya había, con su fecha.
      if (estado.sinSenal && estado.ex) return estado.ex;
      usarExistencias(d, Date.now());
      estado.ex.alDia = Date.now();
      // Hay un producto que este teléfono no conoce (lo dio de alta otra persona): se actualiza el catálogo.
      var desconocido = estado.ex.filas.some(function (e) { return !productoPorId(e.producto_id); });
      if (desconocido) return cargarBase().then(function () { return estado.ex; }, function () { return estado.ex; });
      return estado.ex;
    }, function (e) { exPedido = null; throw e; });
    return exPedido;
  }

  /** Productos con existencia mínima que ya están en ella o abajo (sumando todos los almacenes y camionetas). */
  function porResurtir() {
    if (!estado.ex) return [];
    var tot = {};
    estado.ex.filas.forEach(function (e) { tot[e.producto_id] = (tot[e.producto_id] || 0) + e.F + e.NF; });
    return estado.productos.filter(function (p) {
      return p.activo === 'SI' && Number(p.existencia_min) > 0 && (tot[p.id] || 0) <= Number(p.existencia_min);
    }).map(function (p) {
      return { p: p, total: tot[p.id] || 0, min: Number(p.existencia_min) };
    }).sort(function (a, b) { return a.total / a.min - b.total / b.min || a.p.nombre.localeCompare(b.p.nombre); });
  }

  // ---------- movimientos y conteos sin señal ----------
  //
  // Si no hay señal se guardan en el teléfono y se envían solos al volver.
  // Cada uno lleva un id (cliente_id) para que el servidor no lo aplique dos veces.
  // Si el servidor lo rechaza (por ejemplo, dejaría existencia negativa) se avisa en Existencias.

  var NOMBRE_PENDIENTE = { traspasar: 'Movimiento', registrarConteo: 'Conteo' };
  var enviandoCola = false;

  function claveCola() { return 'jea_pendientes:' + (estado.usuario ? estado.usuario.id : ''); }
  function claveProblemas() { return 'jea_problemas:' + (estado.usuario ? estado.usuario.id : ''); }
  function pendientes() { return leer(claveCola()) || []; }
  function problemas() { return leer(claveProblemas()) || []; }

  function nuevoClienteId() {
    var a = new Uint8Array(6);
    crypto.getRandomValues(a);
    return 'Q-' + Array.prototype.map.call(a, function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
  }

  /** Guarda con señal; sin señal lo deja en el teléfono. Devuelve { r } o { pendiente: true }. */
  function guardarOEncolar(accion, datos, resumen) {
    datos.cliente_id = datos.cliente_id || nuevoClienteId();
    return llamar(accion, datos).then(function (r) { return { r: r }; }, function (e) {
      if (!e || !e.local) throw e;
      var cola = pendientes();
      cola.push({ accion: accion, datos: datos, t: Date.now(), resumen: resumen || '' });
      escribir(claveCola(), cola);
      return { pendiente: true };
    });
  }

  /** Envía lo pendiente, en orden. Para en cuanto falta la señal. */
  function enviarPendientes() {
    if (enviandoCola || !estado.token || !pendientes().length) return Promise.resolve();
    enviandoCola = true;
    var enviados = 0;
    function siguiente() {
      var cola = pendientes();
      if (!cola.length) return Promise.resolve();
      var x = cola[0];
      return llamar(x.accion, x.datos).then(function () {
        enviados++;
        escribir(claveCola(), pendientes().slice(1));
        return siguiente();
      }, function (e) {
        if (e && e.local) return; // sin señal otra vez: se queda para después
        if (e && e.codigo === 'SESION') return;
        escribir(claveCola(), pendientes().slice(1));
        var lista = problemas();
        lista.push({ t: x.t, que: NOMBRE_PENDIENTE[x.accion] || 'Movimiento', resumen: x.resumen || '', mensaje: errorTexto(e) });
        escribir(claveProblemas(), lista.slice(-20));
        return siguiente();
      });
    }
    return siguiente().then(function () {
      enviandoCola = false;
      if (enviados) {
        avisar(enviados === 1 ? 'Se envió 1 movimiento guardado sin señal.' : 'Se enviaron ' + enviados + ' movimientos guardados sin señal.');
        return cargarExistencias(true).catch(function () {});
      }
    }, function () { enviandoCola = false; }).then(function () { if (estado.repintar) estado.repintar(); });
  }

  /** Aviso de pendientes y problemas (arriba de Existencias). */
  function pintarPendientes(caja) {
    if (!caja) return;
    var n = pendientes().length, prob = problemas();
    caja.innerHTML = (n ? '<div class="nota-caja">' + (n === 1 ? '1 movimiento guardado sin señal' : n + ' movimientos guardados sin señal') +
      ': se envían solos al volver la señal. Todavía no se ven en la lista.</div>' : '') +
      (prob.length ? '<div class="conflicto" role="alert"><strong>' + (prob.length === 1 ? 'Un movimiento hecho sin señal no se pudo aplicar' : prob.length + ' movimientos hechos sin señal no se pudieron aplicar') + '</strong>' +
        '<ul class="lista">' + prob.map(function (p) {
          return '<li>' + esc(p.que) + ' del ' + esc(fechaHora(fechaLocal(p.t))) + (p.resumen ? ': ' + esc(p.resumen) : '') + '<div class="sub">' + esc(p.mensaje) + '</div></li>';
        }).join('') + '</ul><p class="sub">Revisa las existencias y vuelve a capturarlo si hace falta.</p>' +
        '<button type="button" class="btn sec" id="probEntendido">Entendido</button></div>' : '');
    var b = document.getElementById('probEntendido');
    if (b) b.onclick = function () { escribir(claveProblemas(), null); pintarPendientes(caja); };
  }

  /** Milisegundos → "AAAA-MM-DDTHH:MM" en hora del teléfono. */
  function fechaLocal(ms) {
    var d = new Date(Number(ms) || 0);
    function dos(n) { return ('0' + n).slice(-2); }
    return d.getFullYear() + '-' + dos(d.getMonth() + 1) + '-' + dos(d.getDate()) + 'T' + dos(d.getHours()) + ':' + dos(d.getMinutes());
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

  // Cuántas tarjetas se dibujan a la vez (el resto al bajar).
  var BLOQUE = 40;

  /** Cantidad en piezas, y si el producto viene en caja, también en cajas + sueltas. */
  function cantidadTexto(n, producto) {
    var pc = Number(producto && producto.piezas_caja) || 1;
    if (pc <= 1 || n < pc) return String(n);
    var cajas = Math.floor(n / pc), sueltas = n % pc;
    return n + ' <span class="sub">(' + cajas + (cajas === 1 ? ' caja' : ' cajas') + (sueltas ? ' + ' + sueltas : '') + ')</span>';
  }

  /**
   * Dibuja una lista larga por bloques: los primeros al instante y el resto al bajar
   * (o con "Mostrar más"). `tarjeta(item)` devuelve el HTML de un elemento.
   */
  function listaPorBloques(ul, mas, items, tarjeta, vacio, alDibujar) {
    var hechos = 0;
    var observador = null;
    function dibujar() {
      var hasta = Math.min(items.length, hechos + BLOQUE);
      var html = '';
      for (var i = hechos; i < hasta; i++) html += tarjeta(items[i]);
      if (hechos === 0) ul.innerHTML = items.length ? html : '<li>' + esc(vacio) + '</li>';
      else ul.insertAdjacentHTML('beforeend', html);
      hechos = hasta;
      if (alDibujar) alDibujar();
      var faltan = items.length - hechos;
      mas.innerHTML = faltan > 0 ? '<button type="button" class="btn sec mas">Mostrar más (' + faltan + ')</button>' : '';
      if (faltan > 0) {
        var b = mas.querySelector('button');
        b.onclick = dibujar;
        if (typeof IntersectionObserver === 'function') {
          if (observador) observador.disconnect();
          observador = new IntersectionObserver(function (ent) {
            if (ent.some(function (x) { return x.isIntersecting; }) && b.isConnected) { observador.disconnect(); dibujar(); }
          }, { rootMargin: '400px' });
          observador.observe(b);
        }
      } else if (observador) observador.disconnect();
    }
    dibujar();
  }

  function vistaExistencias(st) {
    st = st || {};
    var gen = estado.gen;
    var tramo = TRAMOS.some(function (t) { return t.id === st.tramo; }) ? st.tramo : 'todos';
    var conResurtir = !!estado.usuario && rolEf() !== 'VENDEDOR';
    var verResurtir = !!st.resurtir;
    $vista.innerHTML =
      '<h2>Existencias</h2><div id="exEstado" class="sub estado-datos" role="status"></div><div id="exPend"></div><div class="panel">' +
      buscador('exBus', 'exEsc', st.q) +
      '<label for="exUb">Ubicación</label><select id="exUb">' + opcionesUbicaciones(st.ub || '').replace('>Elige<', '>Todas<') + '</select>' +
      '<div id="exTramos" class="tramos" role="group" aria-label="Filtrar por caducidad"></div></div>' +
      (conResurtir ? '<section id="exResurtir" aria-label="Por resurtir"></section>' : '') +
      '<h3 id="exTitulo" class="ex-titulo oculto">Existencias por lote</h3>' +
      '<ul id="exLista" class="lista"><li>Cargando…</li></ul><div id="exMas"></div>';

    function pintarEstado() {
      var el = document.getElementById('exEstado');
      if (!el || !vigente(gen)) return;
      var t = '';
      if (estado.ex) {
        var viejo = Date.now() - estado.ex.t > 2 * 60000;
        t = viejo || estado.sinSenal ? 'Existencias de ' + haceCuanto(estado.ex.t) : 'Existencias al día';
      }
      if (exPedido) t = (t ? t + ' · ' : '') + 'Actualizando…';
      el.textContent = t;
    }

    function pintarResurtir() {
      var caja = document.getElementById('exResurtir');
      if (!caja) return;
      var lista = porResurtir();
      var titulo = document.getElementById('exTitulo');
      if (titulo) titulo.classList.toggle('oculto', !lista.length);
      if (!lista.length) { caja.innerHTML = ''; caja.className = ''; return; }
      // Apartado propio en naranja, con contador: no se confunde con la lista de Existencias.
      caja.className = 'resurtir-sec';
      caja.innerHTML = '<button type="button" class="resurtir' + (verResurtir ? ' activo' : '') + '" id="exResBtn" aria-expanded="' + verResurtir + '">' +
        '<span>⚠ Por resurtir</span> <span class="contador">' + lista.length + '</span> <span class="flecha">' + (verResurtir ? 'Ocultar' : 'Ver lista') + '</span></button>' +
        (verResurtir ? '<div class="caja-desliza"><ul class="lista" id="exResLista">' + lista.map(function (x) {
          return '<li><strong>' + esc(x.p.nombre) + '</strong> <span class="sub">' + esc(x.p.sku) + '</span><div class="cant"><span>Hay: <b>' + cantidadTexto(x.total, x.p) + '</b></span><span>Mínimo: <b>' + cantidadTexto(x.min, x.p) + '</b></span></div></li>';
        }).join('') + '</ul></div><p class="sub">Ya llegaron a su existencia mínima (sumando almacenes y camionetas).</p>' : '');
      document.getElementById('exResBtn').onclick = function () { verResurtir = !verResurtir; recordar({ resurtir: verResurtir }); pintarResurtir(); };
    }

    function pintar() {
      if (!vigente(gen)) return;
      pintarEstado();
      pintarPendientes(document.getElementById('exPend'));
      if (!estado.ex) return;
      pintarResurtir();
      var ub = document.getElementById('exUb').value;
      var q = document.getElementById('exBus').value.trim();
      var nombresUb = {};
      estado.ubicaciones.forEach(function (u) { nombresUb[u.id] = u.nombre; });
      var filas = estado.ex.filas.filter(function (e) { return !ub || e.ubicacion_id === ub; });
      var rango = null;
      if (q) {
        // Búsqueda flexible: los productos más parecidos primero.
        rango = {};
        buscarProductos(q).forEach(function (p, i) { rango[p.id] = i; });
        filas = filas.filter(function (e) { return rango[e.producto_id] !== undefined; });
      }
      document.getElementById('exTramos').innerHTML = TRAMOS.map(function (t) {
        var n = 0;
        filas.forEach(function (e) { if (t.entra(diasParaCaducar(e.caducidad))) n++; });
        return '<button type="button" class="tramo tramo-' + t.id + (t.id === tramo ? ' activo' : '') + '" data-tramo="' + t.id + '" aria-pressed="' + (t.id === tramo) + '">' +
          esc(t.texto) + ' <b>' + n + '</b></button>';
      }).join('');
      Array.prototype.forEach.call(document.querySelectorAll('#exTramos button'), function (b) {
        b.onclick = function () { tramo = b.dataset.tramo; recordar({ tramo: tramo }); pintar(); };
      });
      var def = TRAMOS.filter(function (t) { return t.id === tramo; })[0];
      filas = filas.filter(function (e) { return def.entra(diasParaCaducar(e.caducidad)); });
      var ordenUb = {};
      estado.ubicaciones.forEach(function (u, i) { ordenUb[u.id] = i; });
      function nombre(e) { var p = productoPorId(e.producto_id); return p ? p.nombre : ''; }
      filas.sort(function (a, b) {
        // En un tramo, primero lo que caduca antes; con búsqueda, lo más parecido.
        if (tramo !== 'todos' && a.caducidad !== b.caducidad) return a.caducidad < b.caducidad ? -1 : 1;
        if (rango && rango[a.producto_id] !== rango[b.producto_id]) return rango[a.producto_id] - rango[b.producto_id];
        var na = nombre(a), nb = nombre(b);
        if (na !== nb) return na.localeCompare(nb);
        if (a.ubicacion_id !== b.ubicacion_id) return (ordenUb[a.ubicacion_id] || 0) - (ordenUb[b.ubicacion_id] || 0);
        return a.caducidad < b.caducidad ? -1 : (a.caducidad > b.caducidad ? 1 : 0);
      });
      listaPorBloques(document.getElementById('exLista'), document.getElementById('exMas'), filas, function (e) {
        var p = productoPorId(e.producto_id);
        return '<li class="clic" data-lote="' + esc(e.lote_id) + '"><strong>' + esc(p ? p.nombre : 'Producto') + '</strong> <span class="sub">' + esc(p ? p.sku : '') + '</span>' +
          '<div class="sub">' + esc(nombresUb[e.ubicacion_id] || '') + ' · Lote ' + esc(e.lote) + ' ' + etiquetaCaducidad(e.caducidad) + '</div>' +
          '<div class="cant"><span>Facturado: <b>' + cantidadTexto(e.F, p) + '</b></span><span>No facturado: <b>' + cantidadTexto(e.NF, p) + '</b></span></div></li>';
      }, 'No hay existencias con ese filtro.', function () {
        Array.prototype.forEach.call(document.querySelectorAll('#exLista li[data-lote]'), function (li) {
          if (!li.onclick) li.onclick = function () { abrir({ p: 'historial', lote: li.dataset.lote }); };
        });
      });
    }

    estado.repintar = pintar;
    document.getElementById('exUb').onchange = function () { recordar({ ub: this.value }); pintar(); };
    document.getElementById('exBus').oninput = function () { recordar({ q: this.value }); pintar(); };
    conEscaner('exEsc', function (codigo) {
      if (!vigente(gen)) return;
      var p = productoPorCodigo(codigo);
      var caja = document.getElementById('exBus');
      caja.value = p ? String(p.codigo_barras || p.codigo_caja || p.sku) : codigoParaGuardar(codigo);
      recordar({ q: caja.value });
      pintar();
      if (!p) avisar('Ningún producto tiene el código ' + codigo + '.', true);
    });
    existenciasGuardadas();
    pintar();
    // Al abrir Existencias siempre se piden las del momento (lo guardado ya se ve mientras tanto).
    var pedido = cargarExistencias(true);
    pintarEstado();
    pedido.then(function () { if (vigente(gen)) pintar(); }).catch(function (e) {
      if (!vigente(gen)) return;
      pintarEstado();
      if (estado.ex) return avisarError(e);
      document.getElementById('exLista').innerHTML = '<li>' + esc(errorTexto(e)) + '<button class="btn sec" type="button" id="exOtraVez">Intentar de nuevo</button></li>';
      document.getElementById('exOtraVez').onclick = function () { mostrar(history.state); };
    });
    enviarPendientes();
  }

  var TIPO_MOV = { CONTEO: 'Conteo', TRASPASO: 'Traspaso', DEVOLUCION: 'Devolución', ENTRADA: 'Entrada', CAMBIO_LOTE: 'Lote asignado' };

  function conSigno(n) { n = Number(n) || 0; return n > 0 ? '+' + n : (n < 0 ? '−' + Math.abs(n) : '0'); }

  /** Una tarjeta por movimiento: tipo y fecha, de dónde a dónde, cantidades y quién. */
  function tarjetaMovimiento(m) {
    var conteo = m.tipo === 'CONTEO' || m.tipo === 'CAMBIO_LOTE';
    var donde = m.origen && m.destino ? esc(m.origen) + ' → ' + esc(m.destino) : 'En: ' + esc(m.destino || m.origen || '—');
    var f = conteo ? conSigno(m.cant_facturada) : String(Number(m.cant_facturada) || 0);
    var nf = conteo ? conSigno(m.cant_no_facturada) : String(Number(m.cant_no_facturada) || 0);
    return '<li class="mov"><div class="mov-cab"><strong>' + esc(TIPO_MOV[m.tipo] || m.tipo) + '</strong><span class="sub">' + esc(fechaHora(m.fecha)) + '</span></div>' +
      '<div>' + donde + '</div>' +
      '<div class="cant"><span>Facturado: <b>' + esc(f) + '</b></span><span>No facturado: <b>' + esc(nf) + '</b></span></div>' +
      (m.tipo === 'CONTEO' ? '<div class="sub">En el conteo se guarda la diferencia contra lo que había.</div>' : '') +
      '<div class="sub">Quién: ' + esc(m.usuario || '—') + (m.nota ? ' · ' + esc(m.nota) : '') + '</div></li>';
  }

  function verHistorial(loteId) {
    var gen = estado.gen;
    var info = estado.lotes[loteId];
    var p = info ? productoPorId(info.producto_id) : null;
    $vista.innerHTML = '<h2>Historial del lote</h2><button class="btn sec" id="volver" type="button">Volver</button>' +
      (info ? '<div class="panel"><strong>' + esc(p ? p.nombre : 'Producto') + '</strong> <span class="sub">' + esc(p ? p.sku : '') + '</span><div class="sub">Lote ' + esc(info.lote) + ' ' + etiquetaCaducidad(info.caducidad) + '</div></div>' : '') +
      '<ul id="hist" class="lista"><li>Cargando…</li></ul><div id="histMas"></div>';
    document.getElementById('volver').onclick = function () { regresar('existencias'); };
    function pintar(r) {
      listaPorBloques(document.getElementById('hist'), document.getElementById('histMas'), r, tarjetaMovimiento, 'Sin movimientos.');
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

  // Unidades de la lista (igual que el servidor). Lo de versiones anteriores (PZA, CAJA…) se lleva a la lista.
  var UNIDADES = ['pieza', 'caja', 'paquete', 'frasco', 'sobre', 'rollo', 'ampolleta', 'par', 'litro', 'mililitro'];
  var UNIDADES_VIEJAS = { PZA: 'pieza', PZ: 'pieza', PIEZA: 'pieza', PIEZAS: 'pieza', CAJA: 'caja', CJ: 'caja', PAQUETE: 'paquete', PAQ: 'paquete',
    FRASCO: 'frasco', SOBRE: 'sobre', ROLLO: 'rollo', AMPOLLETA: 'ampolleta', AMP: 'ampolleta', PAR: 'par', LITRO: 'litro', LT: 'litro', L: 'litro',
    MILILITRO: 'mililitro', ML: 'mililitro' };
  function unidadDeLista(u) {
    var s = String(u || '').trim();
    if (!s) return 'pieza';
    if (UNIDADES.indexOf(s.toLowerCase()) >= 0) return s.toLowerCase();
    return UNIDADES_VIEJAS[s.toUpperCase()] || 'pieza';
  }
  // Días que un producto se marca "Precio actualizado" después de un cambio de precio.
  var DIAS_PRECIO_ACTUALIZADO = 7;

  function precioReciente(p) {
    var t = p && p.precio_actualizado ? new Date(String(p.precio_actualizado)).getTime() : NaN;
    return !isNaN(t) && Date.now() - t < DIAS_PRECIO_ACTUALIZADO * 86400000;
  }

  function categoriasActivas() {
    return (estado.categorias || []).filter(function (c) { return c.activo !== 'NO'; })
      .slice().sort(function (a, b) { return String(a.nombre).localeCompare(String(b.nombre)); });
  }

  /** Abreviatura de la categoría para la clave (GEN si no tiene). */
  function abrevCategoria(nombre) {
    var c = (estado.categorias || []).filter(function (x) { return x.nombre === nombre; })[0];
    return c ? c.abrev : 'GEN';
  }

  /** La clave que se generará al guardar: JEA + abreviatura + consecutivo (el servidor la confirma). */
  function claveSiguiente(abrev) {
    var re = new RegExp('^JEA-' + abrev + '-(\\d+)$'), max = 0;
    estado.productos.forEach(function (p) { var m = re.exec(String(p.sku || '').trim().toUpperCase()); if (m) max = Math.max(max, Number(m[1])); });
    var n = String(max + 1);
    while (n.length < 4) n = '0' + n;
    return 'JEA-' + abrev + '-' + n;
  }

  /** Costo + margen = precio mínimo (hacia arriba al centavo), igual que el servidor. */
  function minimoSugerido(costo, margen, pc) {
    costo = Number(costo) || 0;
    var m = Number(margen) || 0;
    pc = Math.max(1, Math.floor(Number(pc) || 1));
    if (costo <= 0) return null;
    function arriba(x) { return Math.ceil(Math.round(x * 1000000) / 10000) / 100; }
    return { pieza: arriba(costo * (1 + m / 100)), caja: pc > 1 ? arriba(costo * pc * (1 + m / 100)) : 0 };
  }

  /** Precios mínimos para quien vende (sin costos). Se guardan para verlos sin señal. */
  function cargarMinimos() {
    if (!puedeP('minimos', 'VER') && !puedeP('costos', 'VER')) return Promise.resolve(null);
    return llamar('listarMinimos').then(function (r) { estado.minimos = (r && r.minimos) || {}; return estado.minimos; }, function () {
      var g = leer(claveCache('listarMinimos', {}));
      estado.minimos = g && g.data ? g.data.minimos || {} : estado.minimos;
      return estado.minimos;
    });
  }

  function vistaCatalogo(st) {
    st = st || {};
    var gen = estado.gen;
    var editar = puedeP('productos', 'EDITAR');
    var verMinimos = puedeP('minimos', 'VER') || puedeP('costos', 'VER');
    var soloActualizados = !!st.actualizados;
    // Código escaneado que no es de ningún producto: "Agregar producto" lo pone solo.
    var codigoNuevo = '';
    $vista.innerHTML = '<h2>Catálogo</h2>' +
      '<div class="panel">' + buscador('catBus', 'catEsc', st.q) + '<div id="catChips" class="chips"></div><div id="catNuevoCod"></div></div>' +
      (editar ? '<button class="btn" id="nuevoP" type="button">Agregar producto</button>' : '') +
      '<ul id="catLista" class="lista"></ul><div id="catMas"></div>';
    function pintarChips() {
      var n = estado.productos.filter(function (p) { return p.activo === 'SI' && precioReciente(p); }).length;
      var caja = document.getElementById('catChips');
      if (!n) { soloActualizados = false; caja.innerHTML = ''; return; }
      caja.innerHTML = '<button type="button" class="chip' + (soloActualizados ? ' activo' : '') + '" id="catActualizados" aria-pressed="' + soloActualizados + '">Precio actualizado <b>' + n + '</b></button>';
      document.getElementById('catActualizados').onclick = function () { soloActualizados = !soloActualizados; recordar({ actualizados: soloActualizados }); pintar(); };
    }
    function pintarNuevoCodigo() {
      var caja = document.getElementById('catNuevoCod');
      if (!caja) return;
      caja.innerHTML = codigoNuevo && editar ? '<div class="nota-caja">Ningún producto tiene el código <b>' + esc(codigoNuevo) + '</b>. ' +
        '<button type="button" class="btn-chico" id="catAgregarCod">Agregar con este código</button></div>' : '';
      if (codigoNuevo && editar) document.getElementById('catAgregarCod').onclick = function () { nuevoProducto(); };
    }
    function nuevoProducto() {
      formProducto('', codigoNuevo ? { inicial: { codigo_barras: codigoNuevo } } : {});
    }
    function pintar() {
      if (!vigente(gen)) return;
      pintarChips();
      pintarNuevoCodigo();
      var lista = buscarProductos(document.getElementById('catBus').value);
      if (soloActualizados) lista = lista.filter(precioReciente);
      listaPorBloques(document.getElementById('catLista'), document.getElementById('catMas'), lista, function (p) {
        var pc = Number(p.piezas_caja) || 1;
        var min = verMinimos && estado.minimos ? estado.minimos[p.id] : null;
        return '<li' + (editar ? ' class="clic" data-id="' + esc(p.id) + '"' : '') + '><strong>' + esc(p.nombre) + '</strong> <span class="sub">' + esc(p.sku) + '</span>' +
          (precioReciente(p) ? '<span class="marca-precio" title="El precio cambió ' + esc(fechaHora(p.precio_actualizado)) + '">Precio actualizado</span>' : '') +
          '<div class="sub">' + esc([p.presentacion, p.categoria, pc > 1 ? pc + ' piezas por caja' : ''].filter(Boolean).join(' · ')) + (p.activo === 'SI' ? '' : ' · <b>Inactivo</b>') + '</div>' +
          (Number(p.precio_general) || Number(p.precio_caja_general) ? '<div class="sub">Precio: ' + esc(dinero(p.precio_general)) + ' pieza' + (pc > 1 && Number(p.precio_caja_general) ? ' · ' + esc(dinero(p.precio_caja_general)) + ' caja' : '') + '</div>' : '') +
          (min && (Number(min[0]) || Number(min[1])) ? '<div class="sub">Mínimo: ' + esc(dinero(min[0])) + ' pieza' + (pc > 1 && Number(min[1]) ? ' · ' + esc(dinero(min[1])) + ' caja' : '') + '</div>' : '') + '</li>';
      }, soloActualizados ? 'Ningún producto con precio actualizado en esa búsqueda.' : 'No hay productos con esa búsqueda.', function () {
        Array.prototype.forEach.call(document.querySelectorAll('#catLista li[data-id]'), function (li) {
          if (!li.onclick) li.onclick = function () { formProducto(li.dataset.id); };
        });
      });
    }
    estado.repintar = pintar;
    if (editar) document.getElementById('nuevoP').onclick = nuevoProducto;
    document.getElementById('catBus').oninput = function () {
      if (codigoNuevo && this.value.trim() !== codigoNuevo) codigoNuevo = '';
      recordar({ q: this.value }); pintar();
    };
    conEscaner('catEsc', function (codigo) {
      if (!vigente(gen)) return;
      var p = productoPorCodigo(codigo);
      var caja = document.getElementById('catBus');
      caja.value = p ? String(p.codigo_barras || p.codigo_caja || p.sku) : codigoParaGuardar(codigo);
      codigoNuevo = p ? '' : codigoParaGuardar(codigo);
      recordar({ q: caja.value });
      pintar();
      if (!p && !editar) avisar('Ningún producto tiene el código ' + codigoNuevo + '.', true);
      // v7: código que nadie tiene: "Producto nuevo" o "Ligar a uno existente".
      if (!p && editar) codigoDesconocido(codigo, { alResolver: function (info) {
        if (!vigente(gen)) return;
        codigoNuevo = '';
        var c = document.getElementById('catBus');
        if (c) { c.value = info.p.sku || info.p.nombre; recordar({ q: c.value }); }
        pintar();
      } });
    });
    pintar();
    // Los mínimos (sin costos) para quien vende: lo guardado se ve de inmediato y luego se actualiza.
    if (verMinimos) {
      var g = leer(claveCache('listarMinimos', {}));
      if (g && g.data && !estado.minimos) { estado.minimos = g.data.minimos || {}; pintar(); }
      cargarMinimos().then(function () { if (vigente(gen)) pintar(); });
    }
  }

  /** Revisa los precios mientras se escriben (el servidor vuelve a revisar al guardar). */
  function revisarPreciosForm(f) {
    function n(nombre) { var el = f.querySelector('[name=' + nombre + ']'); return el && !el.disabled ? Number(el.value) || 0 : null; }
    var porCaja = f.querySelector('#fpPorCaja');
    var pc = porCaja && !porCaja.checked ? 1 : Math.max(1, Math.floor(Number(f.querySelector('[name=piezas_caja]').value) || 1));
    var gp = n('precio_general'), gc = pc > 1 ? n('precio_caja_general') : 0;
    var mp = n('precio_min_pieza'), mc = pc > 1 ? n('precio_min_caja') : null;
    var errores = [], avisos = [];
    if (mp !== null && gp && mp > gp) errores.push('El mínimo por pieza no puede ser mayor que el precio general por pieza.');
    if (mc !== null && gc && mc > gc) errores.push('El mínimo por caja no puede ser mayor que el precio general por caja.');
    if (pc > 1 && gp && gc && gc / pc > gp) avisos.push('Ojo: en caja sale a ' + dinero(gc / pc) + ' por pieza, más caro que la pieza suelta (' + dinero(gp) + ').');
    return { errores: errores, avisos: avisos, piezas: pc };
  }

  var SI_NO = { SI: 'Sí', NO: 'No' };
  // Campos del producto que se comparan si otra persona lo cambió mientras lo editabas.
  var CAMPOS_PRODUCTO = [
    { k: 'sku', texto: 'Clave' }, { k: 'nombre', texto: 'Nombre' }, { k: 'codigo_barras', texto: 'Código de la pieza' },
    { k: 'codigo_caja', texto: 'Código de la caja' },
    { k: 'presentacion', texto: 'Presentación' }, { k: 'unidad', texto: 'Unidad' }, { k: 'categoria', texto: 'Categoría' },
    { k: 'piezas_caja', texto: 'Piezas por caja' }, { k: 'existencia_min', texto: 'Existencia mínima' },
    { k: 'precio_general', texto: 'Precio por pieza' }, { k: 'precio_caja_general', texto: 'Precio por caja' },
    { k: 'precio_sugerido', texto: 'Precio sugerido' },
    { k: 'marca', texto: 'Marca' }, { k: 'sustancia', texto: 'Sustancia activa' }, { k: 'concentracion', texto: 'Concentración' }, { k: 'forma', texto: 'Forma' },
    { k: 'requiere_lote', texto: 'Lleva lote', ver: function (v) { return SI_NO[v] || v; } },
    { k: 'activo', texto: 'Activo', ver: function (v) { return SI_NO[v] || v; } }
  ];
  var TEXTO_PRESENTACION = 'Presentación (cómo viene: frasco 500 ml, caja con 100 piezas)';
  // v7: datos opcionales en "Más detalles" (qué campos ve cada categoría se decide después).
  var CAMPOS_DETALLE = [
    { k: 'marca', texto: 'Marca', ej: 'Ej.: Tempra' }, { k: 'sustancia', texto: 'Sustancia activa', ej: 'Ej.: paracetamol' },
    { k: 'concentracion', texto: 'Concentración', ej: 'Ej.: 500 mg' }, { k: 'forma', texto: 'Forma', ej: 'Ej.: tabletas' }
  ];

  /** Lista para autocompletar un campo de texto con lo que ya está escrito en otros productos. */
  function listaAutocompletar(id, campo) {
    var vistos = Object.create(null), lista = [];
    estado.productos.forEach(function (p) {
      var v = String(p[campo] || '').trim();
      var k = v.toLowerCase();
      if (v && !vistos[k] && lista.length < 300) { vistos[k] = true; lista.push(v); }
    });
    lista.sort(function (a, b) { return a.localeCompare(b); });
    return '<datalist id="' + esc(id) + '">' + lista.map(function (v) { return '<option value="' + esc(v) + '">'; }).join('') + '</datalist>';
  }

  /** Lista de categorías para un formulario (con la que ya tenía, aunque no esté en la lista). */
  function opcionesCategoria(valor) {
    var lista = categoriasActivas().map(function (c) { return { valor: c.nombre, texto: c.nombre + ' (' + c.abrev + ')' }; });
    if (valor && !lista.some(function (o) { return o.valor === valor; })) lista.unshift({ valor: valor, texto: valor + ' (no está en la lista)' });
    return opciones(lista, valor || '', 'Elige');
  }

  function opcionesUnidad(valor) {
    return opciones(UNIDADES.map(function (u) { return { valor: u, texto: u }; }), unidadDeLista(valor));
  }

  function redondea(x) { return Math.round((Number(x) || 0) * 100) / 100; }

  /**
   * Alta o edición de un producto en una ventana. op: { inicial: valores para uno nuevo,
   * alGuardar(producto) }. Con permiso, también el costo, el margen y los precios mínimos (se piden aparte).
   * v7: obligatorios solo nombre, un código y el precio; lo demás va en "Más detalles".
   */
  function formProducto(id, op) {
    op = op || {};
    var p = productoPorId(id) || Object.assign({ requiere_lote: 'SI', activo: 'SI', unidad: 'pieza', piezas_caja: 1 }, op.inicial || {});
    if (!id) id = '';
    var sn = [{ valor: 'SI', texto: 'Sí' }, { valor: 'NO', texto: 'No' }];
    var verCostos = puedeP('costos', 'VER'), editarCostos = puedeP('costos', 'EDITAR');
    var desactivar = puedeP('borrar', 'EDITAR');
    var editarP = puedeP('productos', 'EDITAR');
    var pc = Number(p.piezas_caja) || 1;
    var unidad = unidadDeLista(p.unidad);
    // "¿También se maneja por caja?": marcada si ya tiene piezas por caja, código de caja o si la unidad es caja o paquete.
    var porCajaInicial = pc > 1 || !!p.codigo_caja || !!p.porCaja || unidad === 'caja' || unidad === 'paquete';
    var minimosListos = !verCostos || !id;
    // "Más detalles" se abre solo si ya trae algo ahí que no sea lo de siempre.
    var detallesAbiertos = !!(id && (p.categoria === '' || p.presentacion || p.marca || p.sustancia || p.concentracion || p.forma || Number(p.existencia_min)));
    function precio(nombre, valor, extra) { return '<input name="' + nombre + '" type="number" min="0" step="0.01" inputmode="decimal" value="' + esc(Number(valor) ? Number(valor) : '') + '"' + (extra || '') + '>'; }
    var cuerpo = ventana({
      titulo: id ? 'Editar producto' : 'Nuevo producto',
      html: '<form id="fProd" novalidate>' +
        '<div class="borrador-aviso"></div><div id="fpConflicto"></div>' +
        '<input type="hidden" name="id" value="' + esc(p.id || '') + '">' +
        '<label for="fpNombre">Nombre <span class="obligatorio">*</span></label><input id="fpNombre" name="nombre" required maxlength="120" value="' + esc(p.nombre || '') + '">' +
        '<label for="fpCodigo">Código de barras de la pieza <span class="obligatorio">*</span></label><div class="buscador"><input id="fpCodigo" name="codigo_barras" inputmode="numeric" autocomplete="off" maxlength="40" value="' + esc(p.codigo_barras || '') + '">' + botonEscaner('fpEsc') + '</div>' +
        '<div id="fpCodAviso" class="sub"></div>' +
        '<label class="casilla" for="fpPorCaja"><input type="checkbox" id="fpPorCaja"' + (porCajaInicial ? ' checked' : '') + '> ¿También se maneja por caja?</label>' +
        '<div class="solo-caja" id="fpCajaCaja"><div class="fila"><div><label for="fpPiezas">Piezas por caja</label><input id="fpPiezas" name="piezas_caja" type="number" min="1" step="1" inputmode="numeric" value="' + esc(pc > 1 ? pc : '') + '" placeholder="Ej.: 100"></div></div>' +
          '<label for="fpCodCaja">Código de barras de la caja</label><div class="buscador"><input id="fpCodCaja" name="codigo_caja" inputmode="numeric" autocomplete="off" maxlength="40" value="' + esc(p.codigo_caja || '') + '">' + botonEscaner('fpEscCaja') + '</div>' +
          '<div id="fpCodCajaAviso" class="sub">Al escanear el código de la caja se suman las piezas de una caja.</div></div>' +
        '<h3>Precios</h3>' +
        '<div class="fila"><div><label>General por pieza <span class="obligatorio">*</span></label>' + precio('precio_general', p.precio_general) + '</div>' +
        '<div class="solo-caja solo-caja-precio"><label>General por caja <span class="obligatorio">*</span></label>' + precio('precio_caja_general', p.precio_caja_general) + '</div></div>' +
        '<div class="fila"><div><label for="fpSugeridoP">Precio sugerido (referencia)</label><input id="fpSugeridoP" name="precio_sugerido" type="number" min="0" step="0.01" inputmode="decimal" value="' + esc(Number(p.precio_sugerido) ? Number(p.precio_sugerido) : '') + '" placeholder="El impreso en el empaque"></div><div></div></div>' +
        (verCostos ? '<div class="fila"><div><label for="fpCosto">Costo por pieza</label><input id="fpCosto" name="costo" type="number" min="0" step="0.01" inputmode="decimal" disabled placeholder="Cargando…"></div>' +
          '<div><label for="fpMargen">Margen mínimo (%)</label><input id="fpMargen" name="margen_min" type="number" min="0" max="1000" step="0.1" inputmode="decimal" disabled placeholder="Cargando…"></div></div>' +
          '<div class="fila"><div><label>Mínimo por pieza</label><input name="precio_min_pieza" type="number" min="0" step="0.01" inputmode="decimal" disabled placeholder="Cargando…"></div>' +
          '<div class="solo-caja solo-caja-precio"><label>Mínimo por caja</label><input name="precio_min_caja" type="number" min="0" step="0.01" inputmode="decimal" disabled placeholder="Cargando…"></div></div>' +
          '<div id="fpSugerido"></div>' +
          '<p class="sub">El mínimo se calcula solo con cada cambio de costo o margen: costo + margen mínimo (el del producto o, si lo dejas vacío, el general de Ajustes). Si lo cambias a mano, ya no se mueve solo. Es lo más bajo que un vendedor puede dar; los vendedores lo ven, pero nunca el costo.</p>' : '') +
        '<div id="fpPrecios" class="sub"></div>' +
        '<details id="fpMas"' + (detallesAbiertos ? ' open' : '') + '><summary>Más detalles</summary>' +
          '<label for="fpCategoria">Categoría</label><select id="fpCategoria" name="categoria">' + opcionesCategoria(p.categoria || '') + '</select>' +
          '<label for="fpSku">Clave (SKU)</label><input id="fpSku" name="sku" maxlength="40" autocapitalize="characters" value="' + esc(p.sku || '') + '" placeholder="Se genera sola">' +
          '<div id="fpSkuAuto" class="clave-auto"></div>' +
          '<label for="fpPresentacion">' + esc(TEXTO_PRESENTACION) + '</label><input id="fpPresentacion" name="presentacion" maxlength="80" list="dlPresentacion" value="' + esc(p.presentacion || '') + '" placeholder="Ej.: caja con 100 piezas">' +
          listaAutocompletar('dlPresentacion', 'presentacion') +
          '<div class="fila fila-alineada"><div><label for="fpUnidad">Unidad</label><select id="fpUnidad" name="unidad">' + opcionesUnidad(unidad) + '</select></div>' +
          '<div><label for="fpMin">Mínimo (piezas)</label><input id="fpMin" name="existencia_min" type="number" min="0" step="1" inputmode="numeric" value="' + esc(Number(p.existencia_min) ? Number(p.existencia_min) : '') + '" placeholder="Sin alerta"></div></div>' +
          '<p class="sub">Las existencias se guardan en piezas. Con mínimo, avisa "Por resurtir" cuando el total de almacenes y camionetas llega a él.</p>' +
          '<div class="fila fila-alineada"><div><label>Lleva lote y caducidad</label><select name="requiere_lote">' + opciones(sn, p.requiere_lote) + '</select></div>' +
          // La casilla "Activo" solo al editar: un producto nuevo siempre empieza activo.
          (id && (desactivar || p.activo !== 'SI') ? '<div><label>Activo</label><select name="activo"' + (desactivar ? '' : ' disabled') + '>' + opciones(sn, p.activo) + '</select></div>' : '<div></div>') + '</div>' +
          CAMPOS_DETALLE.map(function (c) {
            return '<label for="fp_' + c.k + '">' + esc(c.texto) + '</label><input id="fp_' + c.k + '" name="' + c.k + '" maxlength="80" list="dl_' + c.k + '" autocomplete="off" value="' + esc(p[c.k] || '') + '" placeholder="' + esc(c.ej) + '">' +
              listaAutocompletar('dl_' + c.k, c.k);
          }).join('') +
        '</details>' +
        '<div class="fila botones"><button class="btn sec" type="button" id="cancelar">Cancelar</button>' +
        (id && editarP ? '<button class="btn sec" type="button" id="fpDuplicar">Duplicar</button>' : '') +
        '<button class="btn" type="submit">Guardar</button></div></form>',
      hayCambios: function () { return br.hayCambios() || costosCambiados() || porCaja.checked !== porCajaInicial; },
      alDescartar: function () { br.borrar(); }
    });
    var f = cuerpo.querySelector('#fProd');
    var porCaja = f.querySelector('#fpPorCaja');
    // Costo, margen y mínimos: se cargan aparte y nunca van al borrador.
    var SECRETOS = ['costo', 'margen_min', 'precio_min_pieza', 'precio_min_caja'];
    var costosIniciales = {};
    var margenGeneral = 0;
    function campo(n) { return f.querySelector('[name=' + n + ']'); }
    function costosCambiados() {
      return SECRETOS.some(function (k) { var el = campo(k); return el && !el.disabled && !el.readOnly && String(el.value) !== String(costosIniciales[k] || ''); });
    }
    var br = conBorrador(f, 'producto', id, id ? p : null, CAMPOS_PRODUCTO, SECRETOS.concat(['id']),
      function () { return cargarBase().then(function () { return productoPorId(id); }); });
    document.getElementById('cancelar').onclick = function () { pedirCerrar(false); };

    // v7: qué precios se calculan solos. Un campo deja de moverse solo cuando alguien lo escribe a mano
    // (si lo borras, vuelve a calcularse). Al editar, cuenta como automático si coincide con el cálculo.
    var auto = { caja: true, minPieza: true, minCaja: true };
    var sugDescartada = '';
    function piezas() { return revisarPreciosForm(f).piezas; }
    function margenActual() { var m = campo('margen_min'); return !m || m.value === '' ? margenGeneral : Number(m.value); }
    function valor(n) { var el = campo(n); return el ? Number(el.value) || 0 : 0; }
    (function () {
      var gc = valor('precio_caja_general');
      auto.caja = !gc || gc === redondea(valor('precio_general') * pc);
    })();

    function pintarClave() {
      var aviso = document.getElementById('fpSkuAuto');
      var sku = document.getElementById('fpSku').value.trim();
      if (sku) { aviso.textContent = id ? '' : 'Usarás esta clave. Bórrala para que se genere sola.'; return; }
      if (id) { aviso.textContent = 'Si la dejas vacía, se queda la clave que tenía.'; return; }
      aviso.textContent = 'Se genera al guardar: ' + claveSiguiente(abrevCategoria(document.getElementById('fpCategoria').value)) + ' (JEA + categoría + número).';
    }

    function avisoCodigo(idCampo, idAviso, textoNormal) {
      var cod = document.getElementById(idCampo).value.trim();
      var info = cod ? codigoInfo(cod) : null;
      var el = document.getElementById(idAviso);
      if (info && info.p.id !== p.id) { el.textContent = 'Ese código ya es de ' + info.p.nombre + '.'; el.classList.add('error-txt'); return true; }
      el.textContent = textoNormal || '';
      el.classList.remove('error-txt');
      return false;
    }

    /** Ganancia a precio sugerido contra el margen mínimo (solo quien ve costos). */
    function avisoSugerido() {
      if (!verCostos || !minimosListos) return '';
      var sug = valor('precio_sugerido'), costo = valor('costo');
      if (!(sug > 0) || !(costo > 0)) return '';
      var ganancia = Math.round((sug - costo) / costo * 1000) / 10;
      var margen = margenActual();
      if (ganancia >= margen) return '';
      return 'A precio sugerido (' + dinero(sug) + ') la ganancia sería de ' + ganancia + ' %, abajo del margen mínimo (' + margen + ' %). Revisa el precio; se guarda igual y queda en "Por revisar".';
    }

    function actualizar() {
      var r = revisarPreciosForm(f);
      var pz = document.getElementById('fpPiezas');
      pz.disabled = !porCaja.checked;
      document.getElementById('fpCodCaja').disabled = !porCaja.checked;
      Array.prototype.forEach.call(f.querySelectorAll('.solo-caja'), function (el) {
        // "Piezas por caja" y el código de la caja se ven en cuanto marcas la casilla; los precios de caja, cuando ya hay más de una pieza.
        el.classList.toggle('oculto', el.classList.contains('solo-caja-precio') ? r.piezas <= 1 : !porCaja.checked);
      });
      var avisos = r.avisos.slice();
      var s = avisoSugerido();
      if (s) avisos.push(s);
      document.getElementById('fpPrecios').innerHTML = r.errores.concat(avisos).map(function (t) { return '<div>' + esc(t) + '</div>'; }).join('');
      document.getElementById('fpPrecios').classList.toggle('error-txt', r.errores.length > 0);
      avisoCodigo('fpCodigo', 'fpCodAviso', '');
      avisoCodigo('fpCodCaja', 'fpCodCajaAviso', 'Al escanear el código de la caja se suman las piezas de una caja.');
      pintarClave();
      return r;
    }

    /**
     * v7: recalcula lo automático con cada cambio. Precio por caja = precio por pieza × piezas por caja.
     * Mínimo por pieza = costo + margen; mínimo por caja = mínimo por pieza × piezas por caja.
     * Si el mínimo se escribió a mano y el costo o el margen cambian, pregunta: Actualizar / Dejar como está.
     */
    function recalcular(origen) {
      var n = piezas();
      if (n > 1 && auto.caja && valor('precio_general') > 0) campo('precio_caja_general').value = redondea(valor('precio_general') * n);
      var caja = document.getElementById('fpSugerido');
      if (caja && editarCostos && minimosListos) {
        var sug = minimoSugerido(campo('costo').value, margenActual(), n);
        var mp = campo('precio_min_pieza');
        if (auto.minPieza) {
          mp.value = sug ? sug.pieza : '';
          caja.innerHTML = sug ? '<div class="sub">Mínimo calculado: costo + ' + esc(margenActual()) + ' %.</div>' : '';
        } else if (sug && Number(mp.value) !== sug.pieza && (origen === 'costo' || origen === 'margen_min') && sugDescartada !== String(sug.pieza)) {
          caja.innerHTML = '<div class="nota-caja">Con este costo y ' + esc(margenActual()) + ' % de margen, el mínimo sería <b>' + esc(dinero(sug.pieza)) + '</b> por pieza' +
            (n > 1 ? ' y <b>' + esc(dinero(redondea(sug.pieza * n))) + '</b> por caja' : '') + '. Tú lo pusiste en ' + esc(dinero(mp.value)) + '.' +
            '<div class="fila"><button type="button" class="btn sec" id="fpSugNo">Dejar como está</button><button type="button" class="btn" id="fpSugSi">Actualizar</button></div></div>';
          document.getElementById('fpSugSi').onclick = function () { auto.minPieza = true; auto.minCaja = true; recalcular(''); actualizar(); };
          document.getElementById('fpSugNo').onclick = function () { sugDescartada = String(sug.pieza); caja.innerHTML = ''; };
        } else if (!sug || Number(mp.value) === sug.pieza) {
          caja.innerHTML = '';
        }
        var mc = campo('precio_min_caja');
        if (n > 1 && auto.minCaja) mc.value = Number(mp.value) > 0 ? redondea(Number(mp.value) * n) : '';
      }
    }

    f.addEventListener('input', function (ev) {
      var t = ev && ev.target ? ev.target.name : '';
      // Escribir a mano un precio que se calcula solo lo deja fijo; borrarlo lo vuelve automático.
      if (t === 'precio_caja_general') auto.caja = ev.target.value === '';
      if (t === 'precio_min_pieza') { auto.minPieza = ev.target.value === ''; if (auto.minPieza) auto.minCaja = true; }
      if (t === 'precio_min_caja') auto.minCaja = ev.target.value === '';
      if (['costo', 'margen_min', 'precio_general', 'piezas_caja', 'precio_min_pieza'].indexOf(t) >= 0) recalcular(t);
      actualizar();
    });
    f.addEventListener('change', function (ev) {
      if (ev && ev.target === porCaja) {
        var pzs = document.getElementById('fpPiezas');
        if (porCaja.checked && !(Number(pzs.value) > 1)) pzs.focus && pzs.focus();
        recalcular('piezas_caja');
        actualizar();
      }
    });
    document.getElementById('fpUnidad').onchange = function () {
      // Al elegir caja o paquete, se marca "¿También se maneja por caja?" (puedes quitarla).
      if ((this.value === 'caja' || this.value === 'paquete') && !porCaja.checked) { porCaja.checked = true; actualizar(); }
    };
    conEscaner('fpEsc', function (codigo) {
      if (!document.getElementById('fpCodigo')) return;
      document.getElementById('fpCodigo').value = codigoParaGuardar(codigo);
      f.dispatchEvent(new Event('input'));
    });
    conEscaner('fpEscCaja', function (codigo) {
      if (!document.getElementById('fpCodCaja')) return;
      document.getElementById('fpCodCaja').value = codigoParaGuardar(codigo);
      f.dispatchEvent(new Event('input'));
    });
    if (document.getElementById('fpDuplicar')) document.getElementById('fpDuplicar').onclick = function () {
      if (br.hayCambios() || costosCambiados()) return avisar('Guarda o cancela tus cambios antes de duplicar.', true);
      var copia = valoresForm(f, SECRETOS.concat(['id', 'sku', 'codigo_barras', 'codigo_caja', 'activo']));
      copia.porCaja = porCaja.checked;
      cerrarVentana(false, function () {
        formProducto('', { inicial: copia, alGuardar: op.alGuardar, duplicado: true });
        avisar('Copia lista: cambia el nombre, el código y lo que sea distinto.');
      });
    };
    if (op.duplicado) { var nom = document.getElementById('fpNombre'); if (nom && nom.select) nom.select(); }
    actualizar();

    // Costo, margen y mínimos se piden aparte (van cifrados y solo con permiso).
    if (verCostos) {
      var secretos = SECRETOS.map(campo);
      var listos = function (d) {
        d = d || {};
        margenGeneral = Number(d.margen_general) || 0;
        secretos.forEach(function (el) {
          var v = d[el.name];
          el.value = el.name === 'margen_min' ? (v === null || v === undefined || v === '' ? '' : Number(v)) : (Number(v) ? Number(v) : '');
          costosIniciales[el.name] = el.value;
          el.placeholder = el.name === 'margen_min' ? 'General: ' + margenGeneral + ' %' : '';
          // Sin permiso de editar costos se ven pero no se mandan.
          el.disabled = !editarCostos;
          el.readOnly = !editarCostos;
        });
        minimosListos = true;
        // Los mínimos guardados cuentan como automáticos si coinciden con el cálculo.
        var sug = minimoSugerido(campo('costo').value, margenActual(), piezas());
        var mpv = Number(campo('precio_min_pieza').value) || 0, mcv = Number(campo('precio_min_caja').value) || 0;
        auto.minPieza = !mpv || !!(sug && mpv === sug.pieza);
        auto.minCaja = !mcv || mcv === redondea(mpv * piezas());
        actualizar();
      };
      var pedido = id ? llamar('detalleProducto', { id: id }) : llamar('ajustesCostos').then(function (a) { return { margen_general: a && a.margen_general }; }, function () { return {}; });
      pedido.then(function (d) { if (f.isConnected) listos(d); }).catch(function (e) {
        if (!f.isConnected) return;
        // Si no llegan, no se mandan (así no se borran).
        secretos.forEach(function (el) { el.placeholder = 'No se pudo cargar'; });
        avisarError(e);
      });
    }

    /** Lo obligatorio: nombre, un código y el precio; con caja, también su precio y su mínimo. */
    function faltante() {
      if (!campo('nombre').value.trim()) return { el: campo('nombre'), t: 'Escribe el nombre del producto.' };
      var conCaja = porCaja.checked;
      if (!campo('codigo_barras').value.trim() && !(conCaja && campo('codigo_caja').value.trim())) return { el: campo('codigo_barras'), t: 'Falta el código de barras (escanéalo o escríbelo).' };
      if (!(valor('precio_general') > 0)) return { el: campo('precio_general'), t: 'Falta el precio general por pieza.' };
      if (conCaja && !(Number(document.getElementById('fpPiezas').value) > 1)) return { el: document.getElementById('fpPiezas'), t: 'Escribe cuántas piezas trae la caja (o quita "¿También se maneja por caja?").' };
      if (conCaja && !(valor('precio_caja_general') > 0)) return { el: campo('precio_caja_general'), t: 'Falta el precio general por caja.' };
      var mc = campo('precio_min_caja');
      if (conCaja && mc && editarCostos && minimosListos && valor('precio_min_pieza') > 0 && !(Number(mc.value) > 0)) return { el: mc, t: 'Falta el mínimo por caja.' };
      return null;
    }

    function enviar(forzar) {
      var r = actualizar();
      if (r.errores.length) return avisar(r.errores[0], true);
      var falta = faltante();
      if (falta) { if (falta.el && falta.el.focus) falta.el.focus(); return avisar(falta.t, true); }
      if (avisoCodigo('fpCodigo', 'fpCodAviso', '') || avisoCodigo('fpCodCaja', 'fpCodCajaAviso', '')) return avisar('Ese código ya es de otro producto.', true);
      var datos = formulario('fProd');
      if (!porCaja.checked) { datos.piezas_caja = 1; delete datos.precio_caja_general; datos.codigo_caja = ''; }
      // Solo se manda lo de costos que cambió (y solo con permiso de editarlos).
      SECRETOS.forEach(function (k) {
        if (!minimosListos || !editarCostos || String(datos[k]) === String(costosIniciales[k] || '')) delete datos[k];
      });
      if (!porCaja.checked && datos.precio_min_caja !== undefined) datos.precio_min_caja = 0;
      if (id) datos.base_actualizado = br.base;
      if (forzar) datos.forzar = true;
      var b = f.querySelector('button[type=submit]'); enviando(b, true);
      var guardado;
      llamar('guardarProducto', datos).then(function (g) {
        guardado = g;
        br.borrar();
        avisar((g && g.sku && !id ? 'Producto guardado con la clave ' + g.sku + '.' : 'Producto guardado.') + (g && g.avisos && g.avisos.length ? ' ' + g.avisos.join(' ') : ''));
        estado.minimos = null;
        return cargarBase();
      }).then(function () {
        cerrarVentana(false, function () {
          var nuevo = productoPorId(guardado && guardado.id) || guardado;
          if (op.alGuardar) op.alGuardar(nuevo);
          else if (estado.repintar) estado.repintar();
        });
      }).catch(function (e) {
        enviando(b, false);
        if (e && e.codigo === 'CONFLICTO' && f.isConnected) {
          // Otra persona lo guardó mientras lo editabas: se muestran las dos versiones.
          var caja = document.getElementById('fpConflicto');
          mostrarConflicto(caja, errorTexto(e), valoresForm(f), e.actual || {}, CAMPOS_PRODUCTO, function (opcion) {
            if (opcion === 'mio') return enviar(true);
            ponerValores(f, aValoresForm(e.actual || {}, CAMPOS_PRODUCTO));
            br.base = (e.actual && e.actual.actualizado) || br.base;
            br.borrar();
            actualizar();
          });
          caja.scrollIntoView && caja.scrollIntoView({ block: 'nearest' });
          return;
        }
        avisarError(e);
      });
    }
    f.onsubmit = function (ev) { ev.preventDefault(); enviar(false); };
    return f;
  }

  /**
   * v7: un código que nadie tiene. Pregunta si es de pieza o de caja y ofrece
   * "Producto nuevo" o "Ligar a uno existente". op: { alResolver(info) } con info como codigoInfo.
   * Sin permiso de productos solo avisa.
   */
  function codigoDesconocido(codigo, op) {
    op = op || {};
    var gs1 = leerGS1(codigo);
    var cod = codigoParaGuardar(codigo);
    if (!puedeP('productos', 'EDITAR')) {
      avisar('Ningún producto tiene el código ' + cod + '. Pide a quien lleva el catálogo que lo registre.', true);
      return;
    }
    var tipo = 'pieza';
    function listo(p) {
      if (!p || !op.alResolver) return;
      op.alResolver({ p: p, tipo: tipo === 'caja' && Number(p.piezas_caja) > 1 ? 'caja' : 'pieza', codigo: cod, lote: gs1 ? gs1.lote : '', caducidad: gs1 ? gs1.caducidad : '' });
    }
    var cuerpo = ventana({
      titulo: 'Código nuevo',
      html: '<p>Ningún producto tiene el código <b>' + esc(cod) + '</b>.</p>' +
        '<p class="sub">¿Es el código de una pieza o de una caja?</p>' +
        '<div class="opciones-dos" role="radiogroup"><button type="button" class="chip activo" data-tipo="pieza" aria-pressed="true">Pieza</button>' +
        '<button type="button" class="chip" data-tipo="caja" aria-pressed="false">Caja</button></div>' +
        '<div id="cdCuerpo"><div class="fila botones"><button type="button" class="btn sec" id="cdLigar">Ligar a uno existente</button>' +
        '<button type="button" class="btn" id="cdNuevo">Producto nuevo</button></div></div>'
    });
    Array.prototype.forEach.call(cuerpo.querySelectorAll('[data-tipo]'), function (b) {
      b.onclick = function () {
        tipo = b.dataset.tipo;
        Array.prototype.forEach.call(cuerpo.querySelectorAll('[data-tipo]'), function (x) { x.classList.toggle('activo', x === b); x.setAttribute('aria-pressed', String(x === b)); });
      };
    });
    document.getElementById('cdNuevo').onclick = function () {
      var inicial = tipo === 'caja' ? { codigo_caja: cod, porCaja: true } : { codigo_barras: cod };
      cerrarVentana(false, function () { formProducto('', { inicial: inicial, alGuardar: listo }); });
    };
    document.getElementById('cdLigar').onclick = function () {
      var caja = document.getElementById('cdCuerpo');
      caja.innerHTML = '<label for="cdBus">¿De qué producto es?</label>' + buscador('cdBus', 'cdEsc', '', 'Buscar producto') +
        '<ul id="cdLista" class="lista lista-elegir"></ul><div id="cdConfirma"></div>' +
        '<button type="button" class="btn sec" id="cdCancelar">Cancelar</button>';
      function pintar() {
        var q = document.getElementById('cdBus').value;
        var lista = q.trim() ? buscarProductos(q).filter(function (p) { return p.activo === 'SI'; }).slice(0, 30) : [];
        document.getElementById('cdLista').innerHTML = lista.length ? lista.map(function (p) {
          return '<li class="clic" data-id="' + esc(p.id) + '"><strong>' + esc(p.nombre) + '</strong> <span class="sub">' + esc(p.sku) + (p.presentacion ? ' · ' + esc(p.presentacion) : '') + '</span></li>';
        }).join('') : '<li class="sub">' + (q.trim() ? 'Nada parecido en el catálogo.' : 'Escribe para buscar en el catálogo.') + '</li>';
        Array.prototype.forEach.call(cuerpo.querySelectorAll('#cdLista li[data-id]'), function (li) { li.onclick = function () { confirmar(productoPorId(li.dataset.id)); }; });
      }
      function confirmar(p) {
        if (!p) return;
        var conf = document.getElementById('cdConfirma');
        if (tipo === 'caja' && !(Number(p.piezas_caja) > 1)) {
          conf.innerHTML = '<div class="nota-caja">' + esc(p.nombre) + ' no se maneja por caja. Edítalo, marca "¿También se maneja por caja?" con sus piezas por caja y vuelve a escanear.</div>';
          return;
        }
        var antes = tipo === 'caja' ? p.codigo_caja : p.codigo_barras;
        conf.innerHTML = '<div class="nota-caja">Ligar <b>' + esc(cod) + '</b> como código de ' + (tipo === 'caja' ? 'caja' : 'pieza') + ' de <b>' + esc(p.nombre) + '</b>.' +
          (antes ? ' Reemplaza al código ' + esc(antes) + ', que se guarda en su historial y se sigue reconociendo.' : '') +
          '<div class="fila botones"><button type="button" class="btn" id="cdSi">Ligar</button></div></div>';
        document.getElementById('cdSi').onclick = function () {
          var b = this; enviando(b, true);
          llamar('ligarCodigo', { producto_id: p.id, codigo: cod, tipo: tipo === 'caja' ? 'CAJA' : 'PIEZA' }).then(function (np) {
            return cargarBase().then(function () { return productoPorId(np.id) || np; }, function () { return np; });
          }).then(function (np) {
            avisar('Código ligado a ' + np.nombre + '.');
            cerrarVentana(false, function () { listo(np); });
          }).catch(function (e) { enviando(b, false); avisarError(e); });
        };
      }
      document.getElementById('cdBus').oninput = pintar;
      conEscaner('cdEsc', function (otro) {
        var i = codigoInfo(otro);
        if (i) { document.getElementById('cdBus').value = i.p.nombre; pintar(); confirmar(i.p); } else avisar('Ningún producto tiene el código ' + otro + '.', true);
      });
      document.getElementById('cdCancelar').onclick = function () { cerrarVentana(false); };
      pintar();
      document.getElementById('cdBus').focus();
    };
  }

  /**
   * v7: qué hacer con un código escaneado en cualquier pantalla. Si es de un producto,
   * alEncontrar(info); si no, ofrece registrarlo o ligarlo y luego alEncontrar(info).
   */
  function resolverCodigo(codigo, alEncontrar) {
    var info = codigoInfo(codigo);
    if (info) {
      if (info.p.activo !== 'SI') return avisar(info.p.nombre + ' está inactivo en el catálogo.', true);
      return alEncontrar(info);
    }
    codigoDesconocido(codigo, { alResolver: alEncontrar });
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
      // Los lotes salen de las existencias en memoria (al instante y también sin señal).
      function pintarLotes() {
        if (!vigente(gen) || document.getElementById('movProd').value !== prod || document.getElementById('movOrigen').value !== origen) return;
        var antes = sel.value;
        sel.innerHTML = '<option value="">Automático (primero el que caduca antes)</option>';
        var tf = 0, tnf = 0;
        estado.ex.filas.filter(function (e) { return e.ubicacion_id === origen && e.producto_id === prod; })
          .sort(function (a, b) { return (a.caducidad || '9999') < (b.caducidad || '9999') ? -1 : 1; })
          .forEach(function (e) {
            tf += e.F; tnf += e.NF;
            var o = document.createElement('option');
            o.value = e.lote_id;
            o.textContent = 'Lote ' + e.lote + ' · cad. ' + (e.caducidad || 's/f') + ' · F ' + e.F + ' / NF ' + e.NF;
            sel.appendChild(o);
          });
        if (antes && Array.prototype.some.call(sel.options, function (o) { return o.value === antes; })) sel.value = antes;
        document.getElementById('movDisp').textContent = 'Disponible en el origen: facturado ' + tf + ', no facturado ' + tnf + ' piezas' +
          (Date.now() - estado.ex.t > 2 * 60000 ? ' (existencias de ' + haceCuanto(estado.ex.t) + ').' : '.');
      }
      if (existenciasGuardadas()) pintarLotes();
      cargarExistencias(false).then(pintarLotes).catch(function (e) { if (vigente(gen) && !estado.ex) avisarError(e); });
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
      var prod = productoPorId(datos.producto_id);
      var resumen = (prod ? prod.nombre : 'Producto') + ': de ' + nombreUbicacion(datos.origen_id) + ' a ' + nombreUbicacion(datos.destino_id);
      guardarOEncolar('traspasar', datos, resumen).then(function (x) {
        if (!vigente(gen)) return;
        enviando(b, false);
        limpiarCantidades(f);
        if (x.pendiente) {
          avisar('Sin señal: se guardó en el teléfono y se envía solo al volver la señal.');
          document.getElementById('movRes').innerHTML = '<div class="nota-caja">Guardado en el teléfono (sin señal): ' + esc(resumen) + '. Se envía solo al volver la señal.</div>';
          return;
        }
        var r = x.r;
        avisar('Movimiento guardado.');
        document.getElementById('movRes').innerHTML = '<div class="resumen">Folio ' + esc(r.folio) + ':<br>' + (r.lineas || []).map(function (l) {
          return 'Lote ' + esc(l.lote) + ' (cad. ' + esc(l.caducidad || 's/f') + ') · F ' + esc(l.cant_facturada) + ' · NF ' + esc(l.cant_no_facturada);
        }).join('<br>') + '</div>';
        cargarExistencias(true).then(cargarLotes, function () {});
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
        '<label>Código de barras</label><input id="cnCodigo" value="' + esc(codigoParaGuardar(codigo)) + '" readonly>' +
        '<label for="cnTipo">Ese código es de</label><select id="cnTipo"><option value="PIEZA">Una pieza</option><option value="CAJA">Una caja</option></select>' +
        '<label for="cnNombre">Nombre</label><input id="cnNombre" maxlength="120">' +
        '<label for="cnCategoria">Categoría</label><select id="cnCategoria">' + opcionesCategoria('') + '</select>' +
        '<div id="cnClave" class="clave-auto"></div>' +
        '<label for="cnPres">' + esc(TEXTO_PRESENTACION) + ' (opcional)</label><input id="cnPres" maxlength="80" placeholder="Ej.: caja con 100 piezas">' +
        '<div class="fila"><div><label for="cnUnidad">Unidad</label><select id="cnUnidad">' + opcionesUnidad('pieza') + '</select></div>' +
        '<div><label for="cnPiezas">Piezas por caja</label><input id="cnPiezas" type="number" min="1" step="1" inputmode="numeric" value="1"></div></div>' +
        '<div class="fila">' +
        '<div><label for="cnLote">Lleva lote y caducidad</label><select id="cnLote">' + opciones(sn, 'SI') + '</select></div></div>' +
        '<button class="btn" type="button" id="cnGuardar">Guardar y volver al conteo</button>' +
        '<button class="btn sec" type="button" id="cnCancelar">Cancelar</button></div>';
      document.getElementById('cnNombre').focus();
      function clave() { document.getElementById('cnClave').textContent = 'Clave que se genera: ' + claveSiguiente(abrevCategoria(document.getElementById('cnCategoria').value)) + '.'; }
      document.getElementById('cnCategoria').onchange = clave;
      clave();
      document.getElementById('cnCancelar').onclick = function () { caja.innerHTML = ''; };
      document.getElementById('cnGuardar').onclick = function () {
        var nombre = document.getElementById('cnNombre').value.trim();
        if (!nombre) return avisar('Escribe el nombre del producto.', true);
        var b = this;
        var tipoCod = document.getElementById('cnTipo').value;
        if (tipoCod === 'CAJA' && !(Number(document.getElementById('cnPiezas').value) > 1)) return avisar('Escribe cuántas piezas trae la caja.', true);
        enviando(b, true);
        llamar('registrarProductoConteo', {
          codigo_barras: codigoParaGuardar(codigo), tipo_codigo: tipoCod, nombre: nombre, presentacion: document.getElementById('cnPres').value.trim(),
          categoria: document.getElementById('cnCategoria').value, unidad: document.getElementById('cnUnidad').value,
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

    // v7: con permiso de productos, un código nuevo abre "Producto nuevo" / "Ligar a uno existente";
    // sin él (solo "Registrar desde Conteo"), el registro rápido de aquí abajo. Un GS1 llena lote y caducidad.
    conEscaner('conEsc', function (codigo) {
      if (!vigente(gen)) return;
      elegirPorCodigo('conProd', codigo, function (info) {
        alElegir();
        if (info && info.lote) f.querySelector('[name=lote]').value = info.lote;
        if (info && info.caducidad) f.querySelector('[name=caducidad]').value = info.caducidad;
      }, puedeP('productos', 'EDITAR') ? null : noExiste);
    });
    f.onsubmit = function (ev) {
      ev.preventDefault();
      var b = f.querySelector('button[type=submit]'); enviando(b, true);
      var datos = formulario('fCon');
      var prod = productoPorId(datos.producto_id);
      var resumen = (prod ? prod.nombre : 'Producto') + (datos.lote ? ', lote ' + datos.lote : '') + ' en ' + nombreUbicacion(datos.ubicacion_id);
      guardarOEncolar('registrarConteo', datos, resumen).then(function (x) {
        if (!vigente(gen)) return;
        enviando(b, false);
        if (x.pendiente) avisar('Sin señal: el conteo se guardó en el teléfono y se envía solo al volver la señal.');
        else { avisar(x.r.sin_cambios ? 'Sin cambios: ya coincidía.' : 'Conteo guardado.'); cargarExistencias(true).catch(function () {}); }
        ['lote', 'caducidad', 'nota'].forEach(function (n) { f.querySelector('[name=' + n + ']').value = ''; });
        limpiarCantidades(f);
        alElegir();
      }).catch(function (e) { enviando(b, false); avisarError(e); });
    };
  }

  // ---------- entradas (mercancía que llega: factura XML o captura a mano) ----------
  //
  // Se lee la factura CFDI (XML) en el teléfono: proveedor, folio, conceptos, cantidades
  // y, si vienen en la descripción, lote y caducidad. Cada renglón se liga a un producto
  // del catálogo (o se da de alta ahí mismo). Al guardar, el servidor suma las piezas
  // al almacén elegido y no deja registrar dos veces la misma factura (por su UUID).
  // PDF o foto de la factura: todavía no (se captura a mano).

  var MAX_XML = 2 * 1024 * 1024;
  var entrada = null; // la entrada en captura (se conserva si cambias de pestaña)

  function entradaNueva() {
    var general = estado.ubicaciones.filter(function (u) { return u.tipo === 'GENERAL' && u.activo === 'SI'; })[0];
    return { factura: null, ubicacion_id: general ? general.id : '', clase: 'F', nota: '', lineas: [], yaRegistrada: null, ultimo: -1 };
  }

  var MES_NUM = { ENE: 1, JAN: 1, FEB: 2, MAR: 3, ABR: 4, APR: 4, MAY: 5, JUN: 6, JUL: 7, AGO: 8, AUG: 8, SEP: 9, SET: 9, OCT: 10, NOV: 11, DIC: 12, DEC: 12 };

  function fechaValida(y, m, d) {
    y = Number(y); m = Number(m);
    if (y < 100) y += 2000;
    if (!(y >= 2000 && y <= 2100 && m >= 1 && m <= 12)) return '';
    var ultimo = new Date(y, m, 0).getDate();
    d = d ? Number(d) : ultimo; // solo mes y año: hasta el último día del mes
    if (!(d >= 1 && d <= ultimo)) return '';
    return y + '-' + ('0' + m).slice(-2) + '-' + ('0' + d).slice(-2);
  }

  /** Lote y caducidad escritos en la descripción del concepto (cuando el proveedor los pone). */
  function loteYCaducidad(txt) {
    txt = String(txt || '').toUpperCase();
    var r = { lote: '', caducidad: '' };
    var l = /\bLOTE?\s*(?:NO\.?|N°|#)?\s*[:.\-]?\s*([A-Z0-9][A-Z0-9\-\/]{1,39})/.exec(txt);
    if (l && /\d/.test(l[1])) r.lote = l[1];
    var et = '(?:CAD(?:UCIDAD)?|F\\.?\\s*CAD|EXP(?:IRA)?|VENCE|VENC|VTO|VIG)\\.?\\s*[:.\\-]?\\s*';
    var m;
    if ((m = new RegExp(et + '(\\d{4})[\\/\\-.](\\d{1,2})(?:[\\/\\-.](\\d{1,2}))?').exec(txt))) r.caducidad = fechaValida(m[1], m[2], m[3]);
    else if ((m = new RegExp(et + '(\\d{1,2})[\\/\\-.](\\d{1,2})[\\/\\-.](\\d{2,4})').exec(txt))) r.caducidad = fechaValida(m[3], m[2], m[1]);
    else if ((m = new RegExp(et + '(\\d{1,2})[\\/\\-.](\\d{2,4})\\b').exec(txt))) r.caducidad = fechaValida(m[2], m[1]);
    else if ((m = new RegExp(et + '([A-Z]{3})[A-Z]*[\\/\\-.\\s]*(\\d{2,4})\\b').exec(txt)) && MES_NUM[m[1]]) r.caducidad = fechaValida(m[2], MES_NUM[m[1]]);
    return r;
  }

  /** Lee el XML de una factura CFDI (3.3 o 4.0). Lanza un error entendible si no es una. */
  function leerCfdi(texto) {
    function error(t) { return Object.assign(new Error(t), { local: true }); }
    var doc = new DOMParser().parseFromString(texto, 'application/xml');
    if (doc.getElementsByTagName('parsererror').length) throw error('El archivo no es un XML válido.');
    function uno(tag) { return doc.getElementsByTagNameNS('*', tag)[0] || null; }
    function at(el, nombre) { return el ? String(el.getAttribute(nombre) || '').trim() : ''; }
    var comp = uno('Comprobante');
    if (!comp) throw error('El archivo no es una factura CFDI.');
    var tipo = at(comp, 'TipoDeComprobante');
    if (tipo && tipo !== 'I') throw error('Esta factura no es de ingreso (puede ser nota de crédito, pago o traslado). No se usa para entradas.');
    var em = uno('Emisor'), tfd = uno('TimbreFiscalDigital');
    var conceptos = Array.prototype.filter.call(doc.getElementsByTagNameNS('*', 'Concepto'), function (c) {
      return c.parentNode && c.parentNode.localName === 'Conceptos';
    });
    if (!conceptos.length) throw error('La factura no trae conceptos.');
    return {
      uuid: at(tfd, 'UUID').toUpperCase(),
      serie_folio: [at(comp, 'Serie'), at(comp, 'Folio')].filter(Boolean).join('-'),
      fecha: at(comp, 'Fecha').slice(0, 10),
      total: at(comp, 'Total'),
      moneda: at(comp, 'Moneda'),
      emisor_rfc: at(em, 'Rfc').toUpperCase(),
      emisor_nombre: at(em, 'Nombre'),
      conceptos: conceptos.map(function (c) {
        return {
          noid: at(c, 'NoIdentificacion'), cantidad: Number(at(c, 'Cantidad')) || 0,
          clave_unidad: at(c, 'ClaveUnidad').toUpperCase(), unidad: at(c, 'Unidad'),
          descripcion: at(c, 'Descripcion'), valor: Number(at(c, 'ValorUnitario')) || 0
        };
      })
    };
  }

  /** ¿Qué producto es? Por clave o código exactos; si no, parecidos para elegir con un toque. */
  function ligarConcepto(c) {
    var p = c.noid ? productoPorCodigo(c.noid) : null;
    if (p && p.activo === 'SI') return { producto_id: p.id, sugeridos: [] };
    var palabras = B.normalizar(c.descripcion).split(' ').filter(function (w) { return w.length > 1 && !/\d/.test(w); });
    var sug = [];
    for (var n = Math.min(3, palabras.length); n >= 1 && !sug.length; n--) {
      sug = buscarProductos(palabras.slice(0, n).join(' ')).filter(function (x) { return x.activo === 'SI'; }).slice(0, 3);
    }
    return { producto_id: '', sugeridos: sug.map(function (x) { return x.id; }) };
  }

  function lineaDeConcepto(c) {
    var lc = loteYCaducidad(c.descripcion);
    var lig = ligarConcepto(c);
    var p = productoPorId(lig.producto_id);
    var enCaja = /^(XBX|BX|XCT)$/.test(c.clave_unidad) || /\bcaja/i.test(c.unidad);
    var n = Math.round(c.cantidad);
    return {
      producto_id: lig.producto_id, sugeridos: lig.sugeridos, descripcion: c.descripcion.slice(0, 200), noid: c.noid,
      lote: lc.lote.slice(0, 40), caducidad: lc.caducidad, cajas: enCaja ? n : 0, piezas: enCaja ? 0 : n, decimal: c.cantidad !== Math.round(c.cantidad),
      valor: c.valor, porCaja: enCaja, t: 0
    };
  }

  /** Piezas de un renglón: cajas × piezas por caja + piezas sueltas. */
  function piezasLinea(l) {
    var p = productoPorId(l.producto_id);
    var pc = Math.max(1, Number(p && p.piezas_caja) || 1);
    return (Number(l.cajas) || 0) * pc + (Number(l.piezas) || 0);
  }

  /** Costo por pieza (lo que dice la factura entre piezas por caja si vino en caja). */
  function costoPieza(l) {
    var p = productoPorId(l.producto_id);
    var pc = Number(p && p.piezas_caja) || 1;
    if (!l.valor) return 0;
    return Math.round((l.porCaja && pc > 1 ? l.valor / pc : l.valor) * 10000) / 10000;
  }

  function vistaEntradas() {
    var gen = estado.gen;
    if (!entrada) entrada = entradaNueva();
    var verCostos = puedeP('costos', 'VER');
    var altaProductos = puedeP('productos', 'EDITAR');
    var clases = [{ valor: 'F', texto: 'Facturado' }, { valor: 'NF', texto: 'No facturado' }];
    $vista.innerHTML = '<h2>Entradas</h2>' +
      '<div class="panel"><label for="enXml">Factura XML (CFDI)</label>' +
      '<input id="enXml" type="file" accept=".xml,text/xml,application/xml">' +
      '<p class="sub">Elige el archivo .xml que mandó el proveedor. PDF o foto de la factura todavía no; esos se capturan a mano abajo.</p>' +
      '<div id="enFactura"></div></div>' +
      '<div class="panel"><div class="fila"><div><label for="enUb">Entra a</label><select id="enUb">' + opcionesUbicaciones(entrada.ubicacion_id) + '</select></div>' +
      '<div><label for="enClase">Inventario</label><select id="enClase">' + opciones(clases, entrada.clase) + '</select></div></div>' +
      '<label for="enBus">Agregar producto a mano</label>' + buscador('enBus', 'enEsc', '', 'Buscar o escanear para agregar') +
      '<ul id="enSug" class="lista sugerencias"></ul></div>' +
      '<ul id="enLineas" class="lista"></ul>' +
      '<div class="panel"><label for="enNota">Nota (opcional)</label><input id="enNota" maxlength="200" value="' + esc(entrada.nota) + '">' +
      '<div id="enTotal" class="sub"></div>' +
      '<div class="fila botones"><button class="btn sec" type="button" id="enLimpiar">Empezar de nuevo</button><button class="btn" type="button" id="enGuardar">Guardar entrada</button></div>' +
      '<div id="enRes"></div></div>' +
      '<h3>Últimas entradas</h3><ul id="enUltimas" class="lista caja-desliza"><li>Cargando…</li></ul>';

    function pintarFactura() {
      var caja = document.getElementById('enFactura');
      var fa = entrada.factura;
      if (!fa) { caja.innerHTML = ''; return; }
      caja.innerHTML = '<div class="resumen"><strong>' + esc(fa.emisor_nombre || 'Proveedor') + '</strong> <span class="sub">' + esc(fa.emisor_rfc) + '</span>' +
        '<div class="sub">Factura ' + esc(fa.serie_folio || 's/folio') + ' · ' + esc(fechaHora(fa.fecha)) + ' · ' + fa.conceptos.length + (fa.conceptos.length === 1 ? ' concepto' : ' conceptos') +
        (verCostos && fa.total ? ' · Total ' + esc(dinero(fa.total)) + (fa.moneda && fa.moneda !== 'MXN' ? ' ' + esc(fa.moneda) : '') : '') + '</div></div>' +
        (entrada.yaRegistrada ? '<div class="conflicto" role="alert"><strong>Esta factura ya se registró' + (entrada.yaRegistrada.fecha ? ' el ' + esc(fechaHora(entrada.yaRegistrada.fecha)) : '') +
          (entrada.yaRegistrada.folio ? ' (folio ' + esc(entrada.yaRegistrada.folio) + ')' : '') + '.</strong> No se puede sumar dos veces.</div>' : '');
    }

    function pintarLineas() {
      if (!vigente(gen)) return;
      var ul = document.getElementById('enLineas');
      if (!entrada.lineas.length) { ul.innerHTML = '<li class="sub">Sin productos todavía. Carga una factura o agrega productos a mano.</li>'; pintarTotal(); return; }
      ul.innerHTML = entrada.lineas.map(function (l, i) {
        var p = productoPorId(l.producto_id);
        var pc = Number(p && p.piezas_caja) || 1;
        // Un producto que no se maneja por caja: las cajas de la factura cuentan como piezas.
        if (p && pc <= 1 && Number(l.cajas)) { l.piezas = (Number(l.piezas) || 0) + Number(l.cajas); l.cajas = 0; }
        var cantidades = pc > 1
          ? '<div class="fila"><div><label>Cajas de ' + pc + '</label><input data-i="' + i + '" data-campo="cajas" type="number" min="0" step="1" inputmode="numeric" value="' + esc(Number(l.cajas) || '') + '"></div>' +
            '<div><label>Piezas sueltas</label><input data-i="' + i + '" data-campo="piezas" type="number" min="0" step="1" inputmode="numeric" value="' + esc(Number(l.piezas) || '') + '"></div></div>'
          : '<div class="fila"><div><label>Piezas</label><input data-i="' + i + '" data-campo="piezas" type="number" min="0" step="1" inputmode="numeric" value="' + esc(Number(l.piezas) || '') + '"></div><div></div></div>';
        var sinLote = p && p.requiere_lote === 'SI' && !String(l.lote || '').trim();
        var sug = !p && l.sugeridos && l.sugeridos.length ? '<div class="sub">¿Es alguno de estos? ' + l.sugeridos.map(function (id) {
          var s = productoPorId(id);
          return s ? '<button type="button" class="enlace" data-i="' + i + '" data-usar="' + esc(id) + '">' + esc(s.nombre) + '</button>' : '';
        }).join(' · ') + '</div>' : '';
        return '<li class="renglon' + (p ? '' : ' falta') + (i === entrada.ultimo ? ' reciente' : '') + '" data-renglon="' + i + '"><div class="mov-cab"><strong>Renglón ' + (i + 1) + '</strong>' +
          '<span>' + (p ? '<button type="button" class="enlace" data-i="' + i + '" data-otro="1">Otro lote</button> · ' : '') +
          '<button type="button" class="enlace" data-i="' + i + '" data-quitar="1" aria-label="Quitar renglón ' + (i + 1) + '">Quitar</button></span></div>' +
          (l.descripcion ? '<div class="sub">Factura: ' + esc(l.descripcion) + (l.noid ? ' (' + esc(l.noid) + ')' : '') + '</div>' : '') +
          '<div class="producto-elegido">' + (p ? '<strong>' + esc(p.nombre) + '</strong> <span class="sub">' + esc(p.sku) + '</span>' : '<b class="error-txt">Falta elegir el producto</b>') +
          ' <button type="button" class="btn-chico" data-i="' + i + '" data-elegir="1">' + (p ? 'Cambiar' : 'Elegir producto') + '</button></div>' + sug +
          '<div class="fila"><div><label>Lote</label><input data-i="' + i + '" data-campo="lote" maxlength="40" value="' + esc(l.lote) + '" placeholder="' + (p && p.requiere_lote === 'NO' ? 'No lleva' : 'Opcional') + '"></div>' +
          '<div><label>Caducidad</label><input data-i="' + i + '" data-campo="caducidad" type="date" value="' + esc(l.caducidad) + '"></div></div>' +
          '<div class="sub" id="enSinLote' + i + '">' + (sinLote ? 'Sin lote: se guarda igual y queda en "Por revisar" para ponérselo después.' : '') + '</div>' +
          cantidades +
          '<div class="sub" id="enPz' + i + '">' + (pc > 1 ? '= ' + piezasLinea(l) + ' piezas' : '') + '</div>' +
          (l.decimal ? '<div class="sub error-txt">La factura trae una cantidad con decimales; revisa la cantidad.</div>' : '') +
          (verCostos && l.valor ? '<div class="sub">Costo en factura: ' + esc(dinero(costoPieza(l))) + ' por pieza</div>' : '') + '</li>';
      }).join('');
      Array.prototype.forEach.call(ul.querySelectorAll('[data-campo]'), function (el) {
        el.oninput = el.onchange = function () {
          var i = Number(el.dataset.i);
          var l = entrada.lineas[i];
          var numero = el.dataset.campo === 'cajas' || el.dataset.campo === 'piezas';
          l[el.dataset.campo] = numero ? Math.max(0, Math.floor(Number(el.value) || 0)) : el.value;
          if (numero) l.decimal = false;
          // Lo que se escanea después suma a este renglón.
          l.t = Date.now(); entrada.ultimo = i;
          var pz = document.getElementById('enPz' + i);
          var p = productoPorId(l.producto_id);
          if (pz) pz.textContent = p && Number(p.piezas_caja) > 1 ? '= ' + piezasLinea(l) + ' piezas' : '';
          var sl = document.getElementById('enSinLote' + i);
          if (sl && el.dataset.campo === 'lote') sl.textContent = p && p.requiere_lote === 'SI' && !String(l.lote || '').trim() ? 'Sin lote: se guarda igual y queda en "Por revisar" para ponérselo después.' : '';
          pintarTotal();
        };
      });
      Array.prototype.forEach.call(ul.querySelectorAll('[data-quitar]'), function (b) {
        b.onclick = function () { entrada.lineas.splice(Number(b.dataset.i), 1); entrada.ultimo = -1; pintarLineas(); };
      });
      // "Otro lote": un renglón nuevo del mismo producto, justo abajo, para el lote distinto.
      Array.prototype.forEach.call(ul.querySelectorAll('[data-otro]'), function (b) {
        b.onclick = function () {
          var i = Number(b.dataset.i), l = entrada.lineas[i];
          entrada.lineas.splice(i + 1, 0, { producto_id: l.producto_id, sugeridos: [], descripcion: l.descripcion, noid: l.noid, lote: '', caducidad: '', cajas: 0, piezas: 0, valor: l.valor, porCaja: l.porCaja, t: Date.now() });
          entrada.ultimo = i + 1;
          pintarLineas();
          var campoLote = ul.querySelector('li[data-renglon="' + (i + 1) + '"] [data-campo=lote]');
          if (campoLote) campoLote.focus();
        };
      });
      Array.prototype.forEach.call(ul.querySelectorAll('[data-usar]'), function (b) {
        b.onclick = function () { usarProducto(Number(b.dataset.i), b.dataset.usar); };
      });
      Array.prototype.forEach.call(ul.querySelectorAll('[data-elegir]'), function (b) {
        b.onclick = function () { elegirProducto(Number(b.dataset.i)); };
      });
      pintarTotal();
    }

    function pintarTotal() {
      var el = document.getElementById('enTotal');
      if (!el) return;
      var pz = 0, faltan = 0;
      entrada.lineas.forEach(function (l) { pz += piezasLinea(l); if (!l.producto_id) faltan++; });
      el.textContent = entrada.lineas.length ? entrada.lineas.length + (entrada.lineas.length === 1 ? ' renglón, ' : ' renglones, ') + pz + ' piezas' +
        (faltan ? '. Falta elegir producto en ' + faltan + '.' : '.') : '';
    }

    function usarProducto(i, id) {
      var l = entrada.lineas[i];
      var p = productoPorId(id);
      if (!l || !p) return;
      l.producto_id = p.id;
      l.sugeridos = [];
      pintarLineas();
    }

    /** Ventana para elegir el producto de un renglón: buscar, escanear o dar de alta. */
    function elegirProducto(i) {
      var l = entrada.lineas[i];
      var cuerpo = ventana({
        titulo: 'Elegir producto',
        html: (l.descripcion ? '<p class="sub">Factura: ' + esc(l.descripcion) + '</p>' : '') +
          buscador('epBus', 'epEsc', '') + '<ul id="epLista" class="lista lista-elegir"></ul>' +
          (altaProductos ? '<button type="button" class="btn sec" id="epAlta">Dar de alta un producto nuevo</button>' : '') +
          '<button type="button" class="btn sec" id="epCancelar">Cancelar</button>'
      });
      function pintar() {
        var q = document.getElementById('epBus').value;
        var lista = (q.trim() ? buscarProductos(q) : (l.sugeridos || []).map(productoPorId).filter(Boolean)).filter(function (p) { return p.activo === 'SI'; }).slice(0, 30);
        document.getElementById('epLista').innerHTML = lista.length ? lista.map(function (p) {
          return '<li class="clic" data-id="' + esc(p.id) + '"><strong>' + esc(p.nombre) + '</strong> <span class="sub">' + esc(p.sku) + (p.presentacion ? ' · ' + esc(p.presentacion) : '') + '</span></li>';
        }).join('') : '<li class="sub">' + (q.trim() ? 'Nada parecido en el catálogo.' : 'Escribe para buscar en el catálogo.') + '</li>';
        Array.prototype.forEach.call(cuerpo.querySelectorAll('#epLista li[data-id]'), function (li) {
          li.onclick = function () { cerrarVentana(false, function () { usarProducto(i, li.dataset.id); }); };
        });
      }
      document.getElementById('epBus').oninput = pintar;
      document.getElementById('epCancelar').onclick = function () { cerrarVentana(false); };
      conEscaner('epEsc', function (codigo) {
        var p = productoPorCodigo(codigo);
        if (p && p.activo === 'SI') return cerrarVentana(false, function () { usarProducto(i, p.id); });
        avisar('Ningún producto activo tiene el código ' + codigo + '.', true);
        document.getElementById('epBus').value = codigo;
        pintar();
      });
      if (altaProductos) document.getElementById('epAlta').onclick = function () {
        var cod = document.getElementById('epBus').value.trim();
        cerrarVentana(false, function () { altaDesdeLinea(i, B.esCodigo(cod) ? cod : ''); });
      };
      pintar();
      document.getElementById('epBus').focus();
    }

    /** Alta de producto con lo que trae la factura; al guardar queda elegido en el renglón. */
    function altaDesdeLinea(i, codigo) {
      var l = entrada.lineas[i];
      if (!l) return;
      formProducto('', {
        inicial: { nombre: l.descripcion ? l.descripcion.replace(/\bLOTE?\b.*$/i, '').trim().slice(0, 120) : '', sku: (l.noid || '').slice(0, 40), codigo_barras: codigo || (B.esCodigo(l.noid) ? l.noid : '') },
        alGuardar: function (p) { if (p && p.id && entrada.lineas[i]) usarProducto(i, p.id); }
      });
    }

    function lineaNueva(p, lote, caducidad) {
      entrada.lineas.push({ producto_id: p.id, sugeridos: [], descripcion: '', noid: '', lote: lote || '', caducidad: caducidad || '', cajas: 0, piezas: 0, valor: 0, porCaja: false, t: Date.now() });
      return entrada.lineas.length - 1;
    }

    function limpiarBusqueda() {
      document.getElementById('enBus').value = '';
      document.getElementById('enSug').innerHTML = '';
    }

    /** Agregar a mano con el buscador: si ya hay renglón de ese producto, lo marca para seguir ahí. */
    function agregar(p) {
      if (!p) return;
      if (p.activo !== 'SI') return avisar(p.nombre + ' está inactivo en el catálogo.', true);
      limpiarBusqueda();
      var i = renglonDe(p.id, '');
      if (i < 0) i = lineaNueva(p);
      else avisar(p.nombre + ' ya está en el renglón ' + (i + 1) + '. Para otro lote usa "Otro lote".');
      entrada.ultimo = i;
      entrada.lineas[i].t = Date.now();
      pintarLineas();
      var campoLote = document.querySelector('#enLineas li[data-renglon="' + i + '"] [data-campo=lote]');
      if (campoLote) campoLote.focus();
    }

    /** El renglón de ese producto donde suma lo que se escanea: el de ese lote, o el último que se usó. */
    function renglonDe(pid, lote) {
      var n = function (x) { return String(x || '').trim().toUpperCase(); };
      var mejor = -1;
      entrada.lineas.forEach(function (l, i) {
        if (l.producto_id !== pid) return;
        if (lote) {
          if (n(l.lote) === n(lote)) mejor = i;
          else if (mejor < 0 && !n(l.lote) && !piezasLinea(l)) mejor = i; // renglón recién agregado, sin lote ni cantidad
          return;
        }
        if (mejor < 0 || (l.t || 0) >= (entrada.lineas[mejor].t || 0)) mejor = i;
      });
      return mejor;
    }

    /**
     * v7: escanear suma al renglón del mismo producto (no crea otro): el código de la pieza suma
     * una pieza y el de la caja una caja. Un código GS1 con lote va al renglón de ese lote.
     */
    function sumarEscaneo(info) {
      if (!vigente(gen)) return;
      var p = info.p;
      limpiarBusqueda();
      var i = renglonDe(p.id, info.lote);
      if (i < 0) i = lineaNueva(p, info.lote, info.caducidad);
      var l = entrada.lineas[i];
      if (info.lote && !String(l.lote || '').trim()) l.lote = info.lote;
      if (info.caducidad && !l.caducidad) l.caducidad = info.caducidad;
      if (info.tipo === 'caja' && Number(p.piezas_caja) > 1) l.cajas = (Number(l.cajas) || 0) + 1;
      else l.piezas = (Number(l.piezas) || 0) + 1;
      l.t = Date.now();
      entrada.ultimo = i;
      pintarLineas();
      avisar(p.nombre + ': ' + piezasLinea(l) + ' piezas en el renglón ' + (i + 1) + '.');
    }
    document.getElementById('enBus').oninput = function () {
      var q = this.value;
      var lista = q.trim() ? buscarProductos(q).filter(function (p) { return p.activo === 'SI'; }).slice(0, 8) : [];
      document.getElementById('enSug').innerHTML = lista.map(function (p) {
        return '<li class="clic" data-id="' + esc(p.id) + '"><strong>' + esc(p.nombre) + '</strong> <span class="sub">' + esc(p.sku) + '</span></li>';
      }).join('') + (q.trim() && !lista.length ? '<li class="sub">Nada parecido en el catálogo.</li>' : '');
      Array.prototype.forEach.call(document.querySelectorAll('#enSug li[data-id]'), function (li) {
        li.onclick = function () { agregar(productoPorId(li.dataset.id)); };
      });
    };
    conEscaner('enEsc', function (codigo) {
      if (!vigente(gen)) return;
      resolverCodigo(codigo, sumarEscaneo);
    });

    document.getElementById('enUb').onchange = function () { entrada.ubicacion_id = this.value; };
    document.getElementById('enClase').onchange = function () { entrada.clase = this.value; };
    document.getElementById('enNota').oninput = function () { entrada.nota = this.value; };
    document.getElementById('enLimpiar').onclick = function () {
      entrada = entradaNueva();
      mostrar(history.state);
    };

    document.getElementById('enXml').onchange = function () {
      var archivo = this.files && this.files[0];
      this.value = '';
      if (!archivo) return;
      if (archivo.size > MAX_XML) return avisar('El archivo es muy grande para ser una factura XML.', true);
      var lector = new FileReader();
      lector.onload = function () {
        if (!vigente(gen)) return;
        var fa;
        try { fa = leerCfdi(String(lector.result || '')); } catch (e) { return avisarError(e); }
        entrada.factura = fa;
        entrada.yaRegistrada = null;
        entrada.clase = 'F';
        document.getElementById('enClase').value = 'F';
        entrada.lineas = fa.conceptos.map(lineaDeConcepto);
        pintarFactura();
        pintarLineas();
        var ligados = entrada.lineas.filter(function (l) { return l.producto_id; }).length;
        avisar('Factura leída: ' + ligados + ' de ' + entrada.lineas.length + ' renglones ya tienen producto.');
        if (fa.uuid) llamar('revisarFactura', { uuid: fa.uuid }).then(function (r) {
          if (!vigente(gen) || entrada.factura !== fa) return;
          entrada.yaRegistrada = r && r.registrada ? r : null;
          pintarFactura();
        }).catch(function () {});
      };
      lector.onerror = function () { avisar('No se pudo leer el archivo.', true); };
      lector.readAsText(archivo);
    };

    document.getElementById('enGuardar').onclick = function () {
      var b = this;
      if (!entrada.lineas.length) return avisar('Agrega al menos un producto.', true);
      if (entrada.yaRegistrada) return avisar('Esa factura ya se registró. No se puede sumar dos veces.', true);
      if (!entrada.ubicacion_id) return avisar('Elige a qué almacén entra.', true);
      for (var i = 0; i < entrada.lineas.length; i++) {
        var l = entrada.lineas[i], p = productoPorId(l.producto_id);
        if (!p) return avisar('Renglón ' + (i + 1) + ': falta elegir el producto.', true);
        if (!piezasLinea(l)) return avisar('Renglón ' + (i + 1) + ': falta la cantidad.', true);
      }
      var fa = entrada.factura || {};
      var lineas = entrada.lineas.map(function (l) {
        var p = productoPorId(l.producto_id);
        var pc = Number(p.piezas_caja) || 1;
        return { producto_id: l.producto_id, lote: String(l.lote || '').trim(), caducidad: l.caducidad || '', cajas: pc > 1 ? Number(l.cajas) || 0 : 0,
          piezas: (Number(l.piezas) || 0) + (pc > 1 ? 0 : Number(l.cajas) || 0), costo_unit: costoPieza(l), descripcion: l.descripcion || '' };
      });
      var datos = { ubicacion_id: entrada.ubicacion_id, clase: entrada.clase, nota: entrada.nota, lineas: JSON.stringify(lineas) };
      if (entrada.factura) {
        datos.uuid = fa.uuid; datos.serie_folio = fa.serie_folio; datos.fecha_factura = fa.fecha;
        datos.emisor_rfc = fa.emisor_rfc; datos.emisor_nombre = fa.emisor_nombre; datos.total = fa.total;
      }
      enviando(b, true);
      llamar('registrarEntrada', datos).then(function (r) {
        entrada = entradaNueva();
        cargarExistencias(true).catch(function () {});
        if (!vigente(gen)) { avisar('Entrada guardada. Folio ' + r.folio + '.'); return; }
        vistaEntradas();
        document.getElementById('enRes').innerHTML = '<div class="resumen">Entrada guardada. Folio ' + esc(r.folio) + ': ' + esc(r.renglones) + (r.renglones === 1 ? ' renglón, ' : ' renglones, ') +
          esc(r.piezas) + ' piezas' + (r.lotes_nuevos ? ', ' + esc(r.lotes_nuevos) + (r.lotes_nuevos === 1 ? ' lote nuevo' : ' lotes nuevos') : '') + '.' +
          (r.sin_lote ? ' ' + esc(r.sin_lote) + (r.sin_lote === 1 ? ' renglón quedó' : ' renglones quedaron') + ' sin lote: están en "Por revisar".' : '') + '</div>' +
          '<div id="enCostos"></div>';
        pintarCostosFactura(document.getElementById('enCostos'), r);
        avisar('Entrada guardada.');
      }).catch(function (e) { enviando(b, false); avisarError(e); });
    };

    pintarFactura();
    pintarLineas();
    estado.repintar = pintarLineas;
    llamar('listarEntradas').then(function (r) {
      if (!vigente(gen)) return;
      document.getElementById('enUltimas').innerHTML = r.length ? r.map(function (x) {
        return '<li><strong>Folio ' + esc(x.folio) + '</strong> <span class="sub">' + esc(fechaHora(x.fecha)) + '</span>' +
          '<div class="sub">' + esc(x.almacen) + ' · ' + (x.clase === 'NF' ? 'No facturado' : 'Facturado') + ' · ' + esc(x.renglones) + (Number(x.renglones) === 1 ? ' renglón' : ' renglones') +
          (x.serie_folio ? ' · Factura ' + esc(x.serie_folio) : (x.con_factura ? ' · Con factura' : ' · A mano')) + ' · ' + esc(x.usuario) + '</div></li>';
      }).join('') : '<li>Sin entradas todavía.</li>';
    }).catch(function (e) { if (vigente(gen)) document.getElementById('enUltimas').innerHTML = '<li>' + esc(errorTexto(e)) + '</li>'; });
  }

  /**
   * Después de guardar una entrada: si el costo de la factura es distinto al del catálogo,
   * pregunta si se actualiza (y si se recalcula el mínimo). Nada cambia sin confirmar.
   */
  function pintarCostosFactura(caja, r) {
    if (!caja) return;
    if (r.costos_distintos_n) {
      caja.innerHTML = '<div class="nota-caja">' + esc(r.costos_distintos_n) + (r.costos_distintos_n === 1 ? ' producto llegó' : ' productos llegaron') +
        ' con un costo distinto al del catálogo. Avisa a quien puede cambiar costos.</div>';
      return;
    }
    var lista = r.costos_distintos || [];
    if (!lista.length) { caja.innerHTML = ''; return; }
    caja.innerHTML = '<div class="nota-caja costo-factura"><h3>Costo distinto al del catálogo</h3>' +
      '<p class="sub">¿Actualizo el costo del catálogo con el de esta factura? Marca los que sí. El cambio queda registrado.</p>' +
      '<ul class="lista">' + lista.map(function (x, i) {
        var minNuevo = x.minimo_nuevo || {}, minAct = x.minimo_actual || {};
        var cambiaMin = minNuevo.pieza && (Number(minNuevo.pieza) !== Number(minAct.pieza) || Number(minNuevo.caja || 0) !== Number(minAct.caja || 0));
        return '<li><strong>' + esc(x.nombre) + '</strong> <span class="sub">' + esc(x.sku) + '</span>' +
          '<div class="cant"><span>Catálogo: <b>' + esc(dinero(x.costo_catalogo)) + '</b></span><span>Factura: <b>' + esc(dinero(x.costo_factura)) + '</b></span></div>' +
          '<label class="casilla"><input type="checkbox" data-costo="' + i + '" checked> Actualizar el costo</label>' +
          (cambiaMin ? '<label class="casilla"><input type="checkbox" data-minimo="' + i + '" checked> Recalcular el mínimo: ' + esc(dinero(minAct.pieza)) + ' → <b>' + esc(dinero(minNuevo.pieza)) + '</b> por pieza' +
            (minNuevo.caja ? ' (' + esc(dinero(minAct.caja)) + ' → ' + esc(dinero(minNuevo.caja)) + ' por caja)' : '') + ' con ' + esc(x.margen) + ' % de margen</label>' : '') + '</li>';
      }).join('') + '</ul>' +
      '<div class="fila"><button type="button" class="btn sec" id="enCostoNo">No, dejar como están</button><button type="button" class="btn" id="enCostoSi">Actualizar los marcados</button></div></div>';
    Array.prototype.forEach.call(caja.querySelectorAll('[data-costo]'), function (c) {
      c.onchange = function () {
        var m = caja.querySelector('[data-minimo="' + c.dataset.costo + '"]');
        if (m) { m.disabled = !c.checked; if (!c.checked) m.checked = false; }
      };
    });
    document.getElementById('enCostoNo').onclick = function () { caja.innerHTML = '<div class="sub">Los costos del catálogo se quedaron como estaban.</div>'; };
    document.getElementById('enCostoSi').onclick = function () {
      var cambios = [];
      lista.forEach(function (x, i) {
        var c = caja.querySelector('[data-costo="' + i + '"]');
        var m = caja.querySelector('[data-minimo="' + i + '"]');
        if (c && c.checked) cambios.push({ producto_id: x.producto_id, costo: x.costo_factura, recalcular: !!(m && m.checked) });
      });
      if (!cambios.length) { caja.innerHTML = '<div class="sub">Los costos del catálogo se quedaron como estaban.</div>'; return; }
      var b = this; enviando(b, true);
      llamar('actualizarCostos', { cambios: JSON.stringify(cambios), folio: r.folio }).then(function (u) {
        estado.minimos = null;
        cargarBase().catch(function () {});
        caja.innerHTML = '<div class="resumen">Costo actualizado en ' + esc(u.actualizados) + (u.actualizados === 1 ? ' producto' : ' productos') + '.' +
          (u.avisos && u.avisos.length ? ' ' + esc(u.avisos.join(' ')) : '') + '</div>';
        avisar('Costos actualizados.');
      }).catch(function (e) { enviando(b, false); avisarError(e); });
    };
  }

  // ---------- ajustes ----------

  // ---------- v7: Por revisar ----------
  //
  // Pendientes del inventario y del catálogo en subsecciones por tipo, cada una con su número.
  // Solo se muestran las que tienen algo. El servidor decide qué ve cada perfil
  // (lo de costos y márgenes, solo quien tiene permiso de costos).

  var SECCIONES_REVISAR = {
    lotes: { titulo: 'Lotes faltantes', ayuda: 'Piezas que entraron sin lote de un producto que lleva lote. Ponles su lote cuando lo tengas.' },
    incompletos: { titulo: 'Productos incompletos', ayuda: 'Productos activos a los que les falta un dato. Toca uno para completarlo.' },
    negativas: { titulo: 'Existencias negativas', ayuda: 'Quedaron abajo de cero (por algo enviado sin señal). Cuéntalos en Conteo para corregirlos.' },
    conteos: { titulo: 'Diferencias de conteo', ayuda: 'Conteos de los últimos 30 días que cambiaron la existencia.' },
    costos: { titulo: 'Costo de factura distinto', ayuda: 'El costo de la última factura no es el del catálogo.' },
    fotos: { titulo: 'Entradas por foto o PDF sin confirmar', ayuda: 'Entradas capturadas de una foto o PDF que falta confirmar.' },
    sugerido: { titulo: 'Precio sugerido con poca ganancia', ayuda: 'A precio sugerido la ganancia queda abajo del margen mínimo. Es solo un aviso: no limita el precio.' }
  };

  function vistaRevisar() {
    var gen = estado.gen;
    var editar = puedeP('revisar', 'EDITAR');
    var editarProd = puedeP('productos', 'EDITAR');
    var editarCostos = puedeP('costos', 'EDITAR');
    $vista.innerHTML = '<h2>Por revisar</h2><div id="rvCuerpo"><p>Cargando…</p></div>';
    var datos = null;
    function contador(total) {
      var b = document.querySelector('#menu button[data-vista=revisar]');
      if (b) b.textContent = total ? 'Revisar (' + total + ')' : 'Revisar';
    }
    function cargar() {
      return llamar('porRevisar').then(function (r) {
        if (!vigente(gen)) return;
        datos = r;
        contador(r.total);
        pintar();
      }).catch(function (e) {
        if (!vigente(gen)) return;
        document.getElementById('rvCuerpo').innerHTML = '<p class="error-txt">' + esc(errorTexto(e)) + '</p><button type="button" class="btn sec" id="rvOtraVez">Intentar otra vez</button>';
        document.getElementById('rvOtraVez').onclick = cargar;
      });
    }
    function piezasTxt(F, NF) { return 'Facturado ' + F + ' · No facturado ' + NF; }
    function item(tipo, x, i) {
      var acciones = '';
      var cuerpo = '';
      if (tipo === 'lotes') {
        cuerpo = '<strong>' + esc(x.nombre) + '</strong> <span class="sub">' + esc(x.sku) + '</span><div class="sub">' + esc(x.ubicacion) + ': ' + esc(piezasTxt(x.F, x.NF)) + ' sin lote</div>';
        if (editar) acciones = '<button type="button" class="btn-chico" data-accion="lote" data-i="' + i + '">Poner lote</button>';
      } else if (tipo === 'incompletos' || tipo === 'sugerido') {
        cuerpo = '<strong>' + esc(x.nombre) + '</strong> <span class="sub">' + esc(x.sku) + '</span>' +
          (tipo === 'incompletos' ? '<div class="sub">Falta: ' + esc(x.faltan.join(', ')) + '</div>'
            : '<div class="sub">Sugerido ' + esc(dinero(x.precio_sugerido)) + ' · costo ' + esc(dinero(x.costo)) + ' · ganancia ' + esc(x.ganancia) + ' % (mínimo ' + esc(x.margen) + ' %)</div>');
        if (editarProd) acciones = '<button type="button" class="btn-chico" data-accion="producto" data-i="' + i + '">Abrir</button>';
      } else if (tipo === 'negativas') {
        cuerpo = '<strong>' + esc(x.nombre) + '</strong><div class="sub">' + esc(x.ubicacion) + (x.lote ? ' · lote ' + esc(x.lote) : '') + ': ' + esc(piezasTxt(x.F, x.NF)) + '</div>';
      } else if (tipo === 'conteos') {
        cuerpo = '<strong>' + esc(x.nombre) + '</strong><div class="sub">' + esc(x.ubicacion) + (x.lote ? ' · lote ' + esc(x.lote) : '') + ': facturado ' + esc(conSigno(x.F)) + ', no facturado ' + esc(conSigno(x.NF)) + '</div>' +
          '<div class="sub">' + esc(fechaHora(x.fecha)) + (x.usuario ? ' · ' + esc(x.usuario) : '') + '</div>';
        if (editar) acciones = '<button type="button" class="btn-chico" data-accion="visto" data-i="' + i + '">Revisado</button>';
      } else if (tipo === 'costos') {
        cuerpo = '<strong>' + esc(x.nombre) + '</strong><div class="sub">Factura ' + esc(dinero(x.costo_factura)) + ' por pieza · catálogo ' + esc(dinero(x.costo_catalogo)) + ' · folio ' + esc(x.folio) + '</div>';
        acciones = (editarCostos ? '<button type="button" class="btn-chico" data-accion="costo" data-i="' + i + '">Usar costo de factura</button>' : '') +
          (editar ? '<button type="button" class="btn-chico" data-accion="visto" data-i="' + i + '">Dejar como está</button>' : '');
      } else {
        cuerpo = esc(x.nombre || '');
      }
      return '<li data-tipo="' + tipo + '" data-i="' + i + '">' + cuerpo + (acciones ? '<div class="acciones">' + acciones + '</div>' : '') + '</li>';
    }
    function pintar() {
      var caja = document.getElementById('rvCuerpo');
      if (!caja) return;
      var secciones = (datos && datos.secciones) || [];
      if (!secciones.length) { caja.innerHTML = '<div class="panel"><p>Todo en orden: no hay nada por revisar.</p></div>'; return; }
      caja.innerHTML = secciones.map(function (s) {
        var def = SECCIONES_REVISAR[s.tipo] || { titulo: s.tipo, ayuda: '' };
        return '<details class="panel revisar" data-seccion="' + esc(s.tipo) + '"' + (secciones.length === 1 ? ' open' : '') + '><summary><span>' + esc(def.titulo) + '</span> <b class="contador">' + esc(s.total) + '</b></summary>' +
          '<p class="sub">' + esc(def.ayuda) + '</p><ul class="lista">' + s.items.map(function (x, i) { return item(s.tipo, x, i); }).join('') + '</ul>' +
          (s.total > s.items.length ? '<p class="sub">Se muestran ' + s.items.length + ' de ' + s.total + '.</p>' : '') + '</details>';
      }).join('');
      Array.prototype.forEach.call(caja.querySelectorAll('[data-accion]'), function (b) {
        b.onclick = function () {
          var li = b.closest('li');
          var sec = secciones.filter(function (s) { return s.tipo === li.dataset.tipo; })[0];
          var x = sec && sec.items[Number(li.dataset.i)];
          if (!x) return;
          if (b.dataset.accion === 'producto') return formProducto(x.producto_id, { alGuardar: function () { if (vigente(gen)) cargar(); } });
          if (b.dataset.accion === 'lote') return ponerLote(x);
          if (b.dataset.accion === 'visto') {
            enviando(b, true, '…');
            return llamar('marcarRevisado', { clave: x.clave }).then(function () { if (vigente(gen)) cargar(); }).catch(function (e) { enviando(b, false); avisarError(e); });
          }
          if (b.dataset.accion === 'costo') {
            enviando(b, true, '…');
            return llamar('actualizarCostos', { cambios: JSON.stringify([{ producto_id: x.producto_id, costo: x.costo_factura, recalcular: true }]), folio: x.folio }).then(function (u) {
              avisar('Costo actualizado; el mínimo se recalculó.' + (u && u.avisos && u.avisos.length ? ' ' + u.avisos.join(' ') : ''));
              estado.minimos = null;
              if (vigente(gen)) cargar();
            }).catch(function (e) { enviando(b, false); avisarError(e); });
          }
        };
      });
    }
    /** Ventana para poner el lote a piezas que entraron sin él. */
    function ponerLote(x) {
      var p = productoPorId(x.producto_id) || {};
      var cuerpo = ventana({
        titulo: 'Poner lote',
        html: '<form id="fLote"><p><strong>' + esc(x.nombre) + '</strong><br><span class="sub">' + esc(x.ubicacion) + ': ' + esc(piezasTxt(x.F, x.NF)) + ' sin lote</span></p>' +
          '<div class="fila"><div><label for="plLote">Lote</label><input id="plLote" name="lote" maxlength="40" required></div>' +
          '<div><label for="plCad">Caducidad</label><input id="plCad" name="caducidad" type="date"' + (p.requiere_lote === 'SI' ? ' required' : '') + '></div></div>' +
          '<p class="sub">¿Cuántas piezas son de este lote? Si hay de varios lotes, pon este y luego el siguiente.</p>' +
          '<div class="fila"><div><label for="plF">Facturado</label><input id="plF" name="piezas_f" type="number" min="0" max="' + esc(x.F) + '" step="1" inputmode="numeric" value="' + esc(x.F) + '"></div>' +
          '<div><label for="plNF">No facturado</label><input id="plNF" name="piezas_nf" type="number" min="0" max="' + esc(x.NF) + '" step="1" inputmode="numeric" value="' + esc(x.NF) + '"></div></div>' +
          '<div class="fila botones"><button type="button" class="btn sec" id="plCancelar">Cancelar</button><button type="submit" class="btn">Guardar lote</button></div></form>',
        hayCambios: function () { return !!document.getElementById('plLote').value.trim(); }
      });
      var f = cuerpo.querySelector('#fLote');
      document.getElementById('plCancelar').onclick = function () { pedirCerrar(false); };
      f.onsubmit = function (ev) {
        ev.preventDefault();
        var d = formulario('fLote');
        if (!d.lote.trim()) return avisar('Escribe el número de lote.', true);
        if (p.requiere_lote === 'SI' && !d.caducidad) return avisar('Pon la caducidad del lote.', true);
        d.lote_id = x.lote_id; d.ubicacion_id = x.ubicacion_id;
        var b = f.querySelector('button[type=submit]'); enviando(b, true);
        llamar('asignarLote', d).then(function () {
          avisar('Lote guardado.');
          cargarExistencias(true).catch(function () {});
          cerrarVentana(false, function () { if (vigente(gen)) cargar(); });
        }).catch(function (e) { enviando(b, false); avisarError(e); });
      };
      document.getElementById('plLote').focus();
    }
    cargar();
  }

  function vistaAjustes() {
    var gen = estado.gen;
    var admin = puede('ADMIN');
    var verUb = puedeP('almacenes', 'VER'), editarUb = puedeP('almacenes', 'EDITAR');
    var verUs = puedeP('usuarios', 'VER'), editarUs = puedeP('usuarios', 'EDITAR');
    var rolesAlta = [{ valor: 'VENDEDOR', texto: 'Vendedor' }, { valor: 'ALMACEN', texto: 'Almacén' }, { valor: 'ADMINISTRATIVO', texto: 'Administrativo' }];
    if (admin) rolesAlta.push({ valor: 'ADMIN', texto: 'Admin' });
    $vista.innerHTML = '<h2>Ajustes</h2>' +
      '<div class="panel" id="ajVerPanel">' + htmlVersion('') + '</div>' +
      '<div class="panel"><h3>Aviso de privacidad</h3><p class="sub">Qué datos guarda la app, para qué se usan y cómo se cuidan.</p>' +
        '<button class="btn sec" type="button" id="avisoLeer">Leer aviso de privacidad</button>' +
        (admin ? '<p class="sub">Datos de la empresa que completan el aviso (los ven todos los usuarios). Te recomiendo que un abogado revise el texto antes de usarlo con clientes.</p>' +
          '<div id="avisoDatos"></div>' : '') + '</div>' +
      (esAdminReal() && !estado.verComo ? '<div class="panel"><h3>Ver como</h3><p class="sub">Prueba la app como la ve otro perfil: mismos permisos y mismas pantallas. Arriba verás una franja para volver a Admin. Lo que guardes queda a tu nombre, con la marca del perfil.</p>' +
        '<label for="vcRol">Perfil</label><select id="vcRol"><option value="">Elige</option><option value="VENDEDOR">Vendedor</option><option value="ALMACEN">Almacén</option><option value="ADMINISTRATIVO">Administrativo</option></select>' +
        '<div id="vcVendedorCaja" class="oculto"><label for="vcVendedor">¿Qué vendedor? (para ver su camioneta)</label><select id="vcVendedor"><option value="">Sin camioneta</option></select></div>' +
        '<button class="btn" type="button" id="vcEntrar">Ver como este perfil</button></div>' : '') +
      (admin ? '<div class="panel"><h3>Precio mínimo</h3><p class="sub">Margen mínimo general: el precio mínimo de cada producto = costo + este margen (si el producto no tiene uno propio). Solo lo ves tú; los vendedores ven el mínimo, nunca el costo.</p>' +
        '<form id="fMargen"><label for="mgGeneral">Margen mínimo general (%)</label><input id="mgGeneral" name="margen_general" type="number" min="0" max="1000" step="0.1" inputmode="decimal" disabled placeholder="Cargando…">' +
        '<button class="btn" type="submit">Guardar margen</button></form></div>' +
        '<div class="panel"><h3>Categorías</h3><p class="sub">Cada categoría tiene una abreviatura de 3 letras que arma la clave de sus productos: JEA-ABR-0001. Toca una para cambiarla. Las claves que ya existen no cambian.</p>' +
        '<ul class="lista caja-desliza" id="catgLista"></ul><button class="btn sec" type="button" id="catgNueva">Agregar categoría</button></div>' : '') +
      (verUb ? '<div class="panel"><h3>Almacenes</h3>' + (editarUb ? '<p class="sub">Toca uno para cambiarlo.</p>' : '') + '<ul class="lista" id="ubLista"></ul>' +
        (editarUb ? '<button class="btn sec" type="button" id="ubNuevo">Agregar almacén o camioneta</button>' : '') + '</div>' : '') +
      (admin ? '<div class="panel"><h3>Permisos</h3><p class="sub">Qué puede hacer cada perfil. El administrador siempre puede todo. Cada cambio queda registrado y aplica en la siguiente acción de esa persona. Toca una casilla para cambiar solo ese perfil en esa acción.</p>' +
        '<div id="permTabla">Cargando…</div><h3>Cambios recientes</h3><ul class="lista caja-desliza" id="permCambios"></ul></div>' : '') +
      (verUs ? '<div class="panel"><h3>Usuarios</h3><ul class="lista" id="usLista"><li>Cargando…</li></ul>' +
        (editarUs ? '<form id="fUs">' +
          '<div class="fila"><div><label>Usuario</label><input name="usuario" required autocapitalize="none"></div><div><label>Nombre</label><input name="nombre" required></div></div>' +
          '<div class="fila"><div><label>Perfil</label><select name="rol">' + opciones(rolesAlta, 'VENDEDOR') + '</select></div>' +
          '<div><label>PIN inicial (6 a 8 dígitos)</label><input name="pin" type="password" inputmode="numeric" required></div></div>' +
          '<button class="btn" type="submit">Agregar usuario</button></form>' : '') + '</div>' : '') +
      (admin ? '<div class="panel"><h3>Conectar otro teléfono</h3><p class="sub">Manda este enlace solo a tu equipo, por mensaje directo. Al abrirlo, el teléfono queda conectado al servidor.</p>' +
        '<button class="btn sec" type="button" id="copiarEnlace">Copiar enlace</button><input id="enlaceTel" class="oculto" readonly></div>' +
        '<div class="panel"><h3>Accesos recientes</h3><ul class="lista caja-desliza" id="acLista"><li>Cargando…</li></ul></div>' : '') +
      '<div class="panel"><h3>Cambiar mi PIN</h3><form id="fPin">' +
      '<label>PIN actual</label><input name="pin_actual" type="password" inputmode="numeric" required>' +
      '<label>PIN nuevo (6 a 8 dígitos)</label><input name="pin_nuevo" type="password" inputmode="numeric" required>' +
      '<button class="btn" type="submit">Cambiar PIN</button></form></div>' +
      '<button class="btn sec" id="salir" type="button">Salir</button>';

    // ----- versión y aviso de privacidad -----
    conectarVersion();
    document.getElementById('avisoLeer').onclick = function () { mostrarAviso(); };
    // v7: ya guardados, los datos se ven en gris en un recuadro con "Editar datos" (para no cambiarlos por error).
    function pintarAvisoDatos(editando) {
      var caja = document.getElementById('avisoDatos');
      if (!caja) return;
      var a = estado.avisoPriv || {};
      var hayDatos = !!(a.responsable || a.domicilio || a.contacto);
      if (hayDatos && !editando) {
        caja.innerHTML = '<div class="datos-guardados" id="avisoGuardados"><div><b>Razón social:</b> ' + esc(a.responsable || '—') + '</div>' +
          '<div><b>Domicilio:</b> ' + esc(a.domicilio || '—') + '</div><div><b>Contacto:</b> ' + esc(a.contacto || '—') + '</div></div>' +
          '<button class="btn sec" type="button" id="avisoEditar">Editar datos</button>';
        document.getElementById('avisoEditar').onclick = function () { pintarAvisoDatos(true); };
        return;
      }
      caja.innerHTML = '<form id="fAviso"><label for="avResp">Razón social</label><input id="avResp" name="responsable" maxlength="150" value="' + esc(a.responsable || '') + '">' +
        '<label for="avDom">Domicilio</label><input id="avDom" name="domicilio" maxlength="250" value="' + esc(a.domicilio || '') + '">' +
        '<label for="avCon">Contacto para dudas sobre los datos (correo o teléfono)</label><input id="avCon" name="contacto" maxlength="150" value="' + esc(a.contacto || '') + '">' +
        '<div class="fila botones">' + (hayDatos ? '<button class="btn sec" type="button" id="avisoCancelar">Cancelar</button>' : '') +
        '<button class="btn" type="submit">Guardar datos del aviso</button></div></form>';
      if (hayDatos) document.getElementById('avisoCancelar').onclick = function () { pintarAvisoDatos(false); };
      document.getElementById('fAviso').onsubmit = function (ev) {
        ev.preventDefault();
        var b = this.querySelector('button[type=submit]');
        enviando(b, true);
        llamar('guardarAvisoPrivacidad', formulario('fAviso')).then(function (r) {
          estado.avisoPriv = r;
          cargarBase().catch(function () {});
          avisar('Datos del aviso guardados.');
          if (vigente(gen)) pintarAvisoDatos(false);
        }).catch(function (e) { enviando(b, false); avisarError(e); });
      };
    }
    pintarAvisoDatos(false);

    // ----- ver como -----
    if (document.getElementById('vcRol')) {
      var vcRol = document.getElementById('vcRol');
      var vcLista = null;
      vcRol.onchange = function () {
        var esVen = vcRol.value === 'VENDEDOR';
        document.getElementById('vcVendedorCaja').classList.toggle('oculto', !esVen);
        if (esVen && !vcLista) {
          llamar('vendedores').then(function (r) {
            vcLista = r || [];
            if (!vigente(gen)) return;
            document.getElementById('vcVendedor').innerHTML = '<option value="">Sin camioneta</option>' + vcLista.map(function (v) {
              return '<option value="' + esc(v.id) + '">' + esc(v.nombre) + '</option>';
            }).join('');
          }, function () { vcLista = []; });
        }
      };
      document.getElementById('vcEntrar').onclick = function () {
        if (!vcRol.value) return avisar('Elige un perfil.', true);
        var vid = vcRol.value === 'VENDEDOR' ? document.getElementById('vcVendedor').value : '';
        var ven = (vcLista || []).filter(function (v) { return v.id === vid; })[0];
        cambiarVerComo({ rol: vcRol.value, vendedor_id: vid || '', nombre: ven ? ven.nombre : '' });
      };
    }

    // ----- margen general y categorías (solo administrador) -----
    if (admin) {
      var mg = document.getElementById('mgGeneral');
      llamar('ajustesCostos').then(function (a) {
        if (!vigente(gen)) return;
        mg.value = a && a.margen_general !== undefined ? a.margen_general : '';
        mg.placeholder = '';
        mg.disabled = false;
      }).catch(function (e) { if (vigente(gen)) { mg.placeholder = 'No se pudo cargar'; avisarError(e); } });
      document.getElementById('fMargen').onsubmit = function (ev) {
        ev.preventDefault();
        if (mg.disabled) return;
        var b = this.querySelector('button'); enviando(b, true);
        llamar('guardarMargen', { margen_general: mg.value }).then(function (a) {
          enviando(b, false);
          mg.value = a.margen_general;
          avisar('Margen guardado: ' + a.margen_general + ' %. Aplica a los mínimos que se calculen desde ahora.');
        }).catch(function (e) { enviando(b, false); avisarError(e); });
      };
      pintarCategorias();
      document.getElementById('catgNueva').onclick = function () { formCategoria(null); };
    }
    function pintarCategorias() {
      var ul = document.getElementById('catgLista');
      if (!ul || !vigente(gen)) return;
      var lista = (estado.categorias || []).slice().sort(function (a, b) { return String(a.nombre).localeCompare(String(b.nombre)); });
      ul.innerHTML = lista.length ? lista.map(function (c) {
        return '<li class="clic" data-id="' + esc(c.id) + '"><strong>' + esc(c.nombre) + '</strong> <span class="etq">' + esc(c.abrev) + '</span>' +
          (c.activo === 'NO' ? ' <span class="etq">Inactiva</span>' : '') + '<div class="sub">Claves: JEA-' + esc(c.abrev) + '-0001…</div></li>';
      }).join('') : '<li>Sin categorías.</li>';
      Array.prototype.forEach.call(ul.querySelectorAll('li[data-id]'), function (li) {
        li.onclick = function () { formCategoria(li.dataset.id); };
      });
    }
    /** Alta o edición de una categoría: nombre, abreviatura de 3 letras y activa. */
    function formCategoria(id) {
      var c = (estado.categorias || []).filter(function (x) { return x.id === id; })[0] || { nombre: '', abrev: '', activo: 'SI' };
      var inicial;
      var cuerpo = ventana({
        titulo: id ? 'Editar ' + c.nombre : 'Nueva categoría',
        html: '<form id="fCatg"><input type="hidden" name="id" value="' + esc(c.id || '') + '">' +
          '<label for="cgNombre">Nombre</label><input id="cgNombre" name="nombre" required maxlength="40" value="' + esc(c.nombre) + '">' +
          '<label for="cgAbrev">Abreviatura (3 letras)</label><input id="cgAbrev" name="abrev" required maxlength="3" autocapitalize="characters" value="' + esc(c.abrev) + '" placeholder="Ej.: CUR">' +
          '<div id="cgEjemplo" class="clave-auto"></div>' +
          (id ? '<label for="cgActivo">Activa</label><select id="cgActivo" name="activo">' + opciones([{ valor: 'SI', texto: 'Sí' }, { valor: 'NO', texto: 'No' }], c.activo === 'NO' ? 'NO' : 'SI') + '</select>' : '') +
          (id ? '<p class="sub">Si cambias el nombre, sus productos pasan al nombre nuevo. Si cambias la abreviatura, las claves que ya existen se quedan igual.</p>' : '') +
          '<div class="fila botones"><button class="btn sec" type="button" id="cgCancelar">Cancelar</button><button class="btn" type="submit">Guardar</button></div></form>',
        hayCambios: function () { var v = valoresForm(f); return Object.keys(v).some(function (k) { return String(v[k]) !== String(inicial[k]); }); }
      });
      var f = cuerpo.querySelector('#fCatg');
      inicial = valoresForm(f);
      function ejemplo() {
        var a = document.getElementById('cgAbrev').value.trim().toUpperCase();
        document.getElementById('cgEjemplo').textContent = /^[A-Z]{3}$/.test(a) ? 'Claves nuevas: JEA-' + a + '-0001, JEA-' + a + '-0002…' : 'Escribe 3 letras.';
      }
      f.addEventListener('input', ejemplo);
      ejemplo();
      document.getElementById('cgCancelar').onclick = function () { pedirCerrar(false); };
      f.onsubmit = function (ev) {
        ev.preventDefault();
        var b = f.querySelector('button[type=submit]'); enviando(b, true);
        llamar('guardarCategoria', formulario('fCatg')).then(function (lista) {
          if (Array.isArray(lista)) estado.categorias = lista;
          avisar('Categoría guardada.');
          return cargarBase().catch(function () {});
        }).then(function () {
          cerrarVentana(false, pintarCategorias);
        }).catch(function (e) { enviando(b, false); avisarError(e); });
      };
    }

    // ----- almacenes -----
    var vendedores = null;
    function pintarUbicaciones() {
      if (!verUb || !vigente(gen)) return;
      document.getElementById('ubLista').innerHTML = estado.ubicaciones.map(function (u) {
        var vehiculo = [u.modelo, u.placas ? 'placas ' + u.placas : ''].filter(Boolean).join(' · ');
        return '<li' + (editarUb ? ' class="clic" data-id="' + esc(u.id) + '"' : '') + '><strong>' + esc(u.nombre) + '</strong> <span class="etq">' + esc(NOMBRE_TIPO[u.tipo] || u.tipo) + '</span>' +
          (u.activo === 'SI' ? '' : ' <span class="etq">Inactivo</span>') + (vehiculo ? '<div class="sub">' + esc(vehiculo) + '</div>' : '') +
          (u.responsable ? '<div class="sub">Responsable: ' + esc(u.responsable) + '</div>' : '') + '</li>';
      }).join('');
      Array.prototype.forEach.call(document.querySelectorAll('#ubLista li[data-id]'), function (li) {
        li.onclick = function () { formUbicacion(li.dataset.id); };
      });
    }
    function conVendedores(listo) {
      if (vendedores) return listo();
      llamar('vendedores').then(function (r) { vendedores = r; if (vigente(gen)) listo(); }, function () { vendedores = []; if (vigente(gen)) listo(); });
    }
    var CAMPOS_UB = [
      { k: 'nombre', texto: 'Nombre' }, { k: 'modelo', texto: 'Modelo' }, { k: 'placas', texto: 'Placas' },
      { k: 'responsable_id', texto: 'Responsable', ver: function (v) { var x = (vendedores || []).filter(function (y) { return y.id === v; })[0]; return x ? x.nombre : (v ? 'Otro' : 'Sin asignar'); } },
      { k: 'activo', texto: 'Activo', ver: function (v) { return SI_NO[v] || v; } }
    ];
    /** Alta o edición de un almacén en una ventana: nombre, vendedor responsable (camionetas) y activo. */
    function formUbicacion(id) {
      var u = estado.ubicaciones.filter(function (x) { return x.id === id; })[0] || { tipo: 'CAMIONETA', nombre: '', responsable_id: '', activo: 'SI' };
      conVendedores(function () {
        var tipos = [{ valor: 'CAMIONETA', texto: 'Camioneta' }, { valor: 'FIJO', texto: 'Almacén fijo' }];
        var puedeDesactivar = puedeP('borrar', 'EDITAR') && u.tipo !== 'GENERAL';
        var br;
        var cuerpo = ventana({
          titulo: id ? 'Editar ' + u.nombre : 'Nuevo almacén',
          html: '<form id="fUb"><div class="borrador-aviso"></div><div id="ubConflicto"></div>' +
            '<input type="hidden" name="id" value="' + esc(u.id || '') + '">' +
            (id ? '<input type="hidden" name="tipo" value="' + esc(u.tipo) + '"><p class="sub">Tipo: ' + esc(NOMBRE_TIPO[u.tipo] || u.tipo) + '</p>'
              : '<label for="ubTipo">Tipo</label><select id="ubTipo" name="tipo">' + opciones(tipos, 'CAMIONETA') + '</select>') +
            '<label for="ubNombre">Nombre</label><input id="ubNombre" name="nombre" required maxlength="60" value="' + esc(u.nombre) + '" placeholder="Ej. Camioneta 3 o Bodega norte">' +
            // v7: placas y modelo aparte del nombre corto (solo camionetas).
            '<div id="ubVehiculo" class="fila"><div><label for="ubModelo">Modelo</label><input id="ubModelo" name="modelo" maxlength="60" value="' + esc(u.modelo || '') + '" placeholder="Ej.: Nissan NP300 2020"></div>' +
            '<div><label for="ubPlacas">Placas</label><input id="ubPlacas" name="placas" maxlength="15" autocapitalize="characters" value="' + esc(u.placas || '') + '" placeholder="Ej.: JAL-123-A"></div></div>' +
            '<div id="ubRespCaja"><label for="ubResp">Vendedor responsable</label><select id="ubResp" name="responsable_id"><option value="">Sin asignar</option>' +
            opciones(vendedores.map(function (v) { return { valor: v.id, texto: v.nombre }; }), u.responsable_id) + '</select></div>' +
            (id && (puedeDesactivar || u.activo !== 'SI') ? '<label for="ubActivo">Activo</label><select id="ubActivo" name="activo"' + (puedeDesactivar ? '' : ' disabled') + '>' +
              opciones([{ valor: 'SI', texto: 'Sí' }, { valor: 'NO', texto: 'No (desactivar)' }], u.activo) + '</select><p class="sub">Solo se desactiva si ya no tiene existencias.</p>' : '') +
            '<div class="fila botones"><button class="btn sec" type="button" id="ubCancelar">Cancelar</button><button class="btn" type="submit">Guardar</button></div></form>',
          hayCambios: function () { return br.hayCambios(); },
          alDescartar: function () { br.borrar(); }
        });
        var f = cuerpo.querySelector('#fUb');
        br = conBorrador(f, 'ubicacion', id, id ? u : null, CAMPOS_UB, ['id', 'tipo'],
          function () { return cargarBase().then(function () { return estado.ubicaciones.filter(function (x) { return x.id === id; })[0]; }); });
        function tipoActual() { return id ? u.tipo : document.getElementById('ubTipo').value; }
        function mostrarResp() {
          document.getElementById('ubRespCaja').classList.toggle('oculto', tipoActual() !== 'CAMIONETA');
          document.getElementById('ubVehiculo').classList.toggle('oculto', tipoActual() !== 'CAMIONETA');
        }
        if (!id) document.getElementById('ubTipo').onchange = mostrarResp;
        mostrarResp();
        document.getElementById('ubCancelar').onclick = function () { pedirCerrar(false); };
        function enviar(forzar) {
          var d = formulario('fUb');
          if (d.tipo !== 'CAMIONETA') { d.responsable_id = ''; delete d.placas; delete d.modelo; }
          if (!d.id) delete d.id;
          else d.base_actualizado = br.base;
          if (forzar) d.forzar = true;
          var b = f.querySelector('button[type=submit]'); enviando(b, true);
          llamar('guardarUbicacion', d).then(function () { br.borrar(); avisar(id ? 'Almacén guardado.' : 'Almacén agregado.'); return cargarBase(); })
            .then(function () { cerrarVentana(false, function () { if (vigente(gen)) pintarUbicaciones(); }); })
            .catch(function (e) {
              enviando(b, false);
              if (e && e.codigo === 'CONFLICTO' && f.isConnected) {
                mostrarConflicto(document.getElementById('ubConflicto'), errorTexto(e), valoresForm(f), e.actual || {}, CAMPOS_UB, function (opcion) {
                  if (opcion === 'mio') return enviar(true);
                  ponerValores(f, aValoresForm(e.actual || {}, CAMPOS_UB));
                  br.base = (e.actual && e.actual.actualizado) || br.base;
                  br.borrar();
                });
                return;
              }
              avisarError(e);
            });
        }
        f.onsubmit = function (ev) { ev.preventDefault(); enviar(false); };
      });
    }
    pintarUbicaciones();
    if (editarUb) document.getElementById('ubNuevo').onclick = function () { formUbicacion(''); };

    // ----- permisos (solo admin): v7: tocar una casilla edita solo ese perfil en esa acción -----
    var NIVELES = { NADA: 'Nada', VER: 'Ver', EDITAR: 'Editar' };
    var permisos = null;
    var ultimoPermiso = null; // { rol, accion }: la casilla que se acaba de cambiar se marca
    function pintarPermisos(d) {
      if (!vigente(gen)) return;
      permisos = d;
      document.getElementById('permTabla').innerHTML = '<div class="tabla-scroll"><table class="permisos"><tr><th>Acción</th>' + d.roles.map(function (r) { return '<th>' + esc(r.texto) + '</th>'; }).join('') + '</tr>' +
        d.acciones.map(function (a) {
          return '<tr data-accion="' + esc(a.clave) + '"><td>' + esc(a.texto) + '</td>' + d.roles.map(function (r) {
            var actual = d.matriz[r.rol][a.clave];
            var marcada = ultimoPermiso && ultimoPermiso.rol === r.rol && ultimoPermiso.accion === a.clave;
            return '<td class="nivel-' + esc(actual) + '" data-rol="' + esc(r.rol) + '"><button type="button" class="celda' + (marcada ? ' cambiada' : '') + '" data-accion="' + esc(a.clave) + '" data-rol="' + esc(r.rol) + '"' +
              ' aria-label="' + esc(r.texto + ', ' + a.texto + ': ' + (NIVELES[actual] || actual)) + '">' + esc(NIVELES[actual] || actual) + '</button></td>';
          }).join('') + '</tr>';
        }).join('') + '</table></div>';
      var nombres = {};
      d.roles.forEach(function (r) { nombres[r.rol] = r.texto; });
      var acciones = {};
      d.acciones.forEach(function (a) { acciones[a.clave] = a.texto; });
      document.getElementById('permCambios').innerHTML = d.cambios.length ? d.cambios.map(function (c) {
        return '<li><strong>' + esc(nombres[c.rol] || c.rol) + '</strong>: ' + esc(acciones[c.accion] || c.accion) + '<div class="sub">' + esc(NIVELES[c.antes] || c.antes) + ' → ' + esc(NIVELES[c.despues] || c.despues) +
          ' · ' + esc(c.quien) + ' · ' + esc(fechaHora(c.fecha)) + '</div></li>';
      }).join('') : '<li>Sin cambios todavía.</li>';
      Array.prototype.forEach.call(document.querySelectorAll('#permTabla button.celda'), function (b) {
        b.onclick = function () { formPermiso(b.dataset.accion, b.dataset.rol); };
      });
    }
    /** Cambia un permiso (un perfil en una acción) y ofrece "Deshacer" unos segundos. */
    function cambiarPermiso(rol, clave, antes, despues, forzar) {
      return llamar('guardarPermiso', { rol: rol, accion: clave, nivel: despues, nivel_base: antes, forzar: forzar === true }).then(function () {
        ultimoPermiso = { rol: rol, accion: clave };
        return llamar('listarPermisos');
      });
    }
    function textoPermiso(d, rol, clave) {
      var r = d.roles.filter(function (x) { return x.rol === rol; })[0] || { texto: rol };
      var a = d.acciones.filter(function (x) { return x.clave === clave; })[0] || { texto: clave };
      return r.texto + ' · ' + a.texto;
    }
    function formPermiso(clave, rolElegido) {
      var d = permisos;
      var a = d.acciones.filter(function (x) { return x.clave === clave; })[0];
      if (!a) return;
      // v7: solo el perfil de la casilla tocada.
      var roles = d.roles.filter(function (r) { return r.rol === rolElegido; });
      if (!roles.length) return;
      var rolTexto = roles[0].texto;
      // "actual" junta los niveles de la acción; si cambian mientras esperaba el borrador, se avisa.
      var actual = { actualizado: roles.map(function (r) { return d.matriz[r.rol][clave]; }).join('|') };
      roles.forEach(function (r) { actual[r.rol] = d.matriz[r.rol][clave]; });
      var campos = roles.map(function (r) { return { k: r.rol, texto: r.texto, ver: function (v) { return NIVELES[v] || v; } }; });
      var br;
      var cuerpo = ventana({
        titulo: rolTexto + ': ' + a.texto,
        html: '<form id="fPerm"><div class="borrador-aviso"></div><div id="permConflicto"></div><p class="sub">Solo cambia lo que puede hacer el perfil <b>' + esc(rolTexto) + '</b> en esta acción. Ahora: <b>' + esc(NIVELES[actual[rolElegido]] || actual[rolElegido]) + '</b>. El administrador siempre puede todo.</p>' +
          roles.map(function (r) {
            return '<label for="perm_' + esc(r.rol) + '">' + esc(r.texto) + '</label><select id="perm_' + esc(r.rol) + '" name="' + esc(r.rol) + '" data-rol="' + esc(r.rol) + '">' +
              opciones(a.niveles.map(function (n) { return { valor: n.nivel, texto: n.texto }; }), d.matriz[r.rol][clave]) + '</select>';
          }).join('') +
          '<div class="fila botones"><button class="btn sec" type="button" id="permCancelar">Cancelar</button><button class="btn" type="submit">Guardar</button></div></form>',
        hayCambios: function () { return br.hayCambios(); },
        alDescartar: function () { br.borrar(); }
      });
      var f = cuerpo.querySelector('#fPerm');
      br = conBorrador(f, 'permiso', clave + ':' + rolElegido, actual, campos, null, function () {
        return llamar('listarPermisos').then(function (nuevo) {
          var a2 = { actualizado: roles.map(function (r) { return nuevo.matriz[r.rol][clave]; }).join('|') };
          roles.forEach(function (r) { a2[r.rol] = nuevo.matriz[r.rol][clave]; });
          return a2;
        });
      });
      document.getElementById('permCancelar').onclick = function () { pedirCerrar(false); };
      function enviar(forzar) {
        var base = String(br.base || actual.actualizado).split('|');
        var c = { rol: rolElegido, nivel: f.elements[rolElegido].value, base: base[0] };
        if (c.nivel === actual[rolElegido]) { br.borrar(); return cerrarVentana(false); }
        var b = f.querySelector('button[type=submit]'); enviando(b, true);
        cambiarPermiso(c.rol, clave, c.base, c.nivel, forzar).then(function (nuevo) {
          br.borrar();
          cerrarVentana(false, function () {
            pintarPermisos(nuevo);
            // Que se vea claro qué cambió, con "Deshacer" por si fue un error.
            avisarConDeshacer(textoPermiso(nuevo, c.rol, clave) + ': ' + (NIVELES[c.base] || c.base) + ' → ' + (NIVELES[c.nivel] || c.nivel) + '.', function () {
              cambiarPermiso(c.rol, clave, c.nivel, c.base).then(function (otra) {
                pintarPermisos(otra);
                avisar('Se deshizo: ' + textoPermiso(otra, c.rol, clave) + ' quedó en ' + (NIVELES[c.base] || c.base) + '.');
              }).catch(avisarError);
            });
          });
        }).catch(function (e) {
          enviando(b, false);
          if (e && e.codigo === 'CONFLICTO' && f.isConnected) {
            llamar('listarPermisos').then(function (nuevo) {
              permisos = nuevo;
              pintarPermisos(nuevo);
              var guardado = {};
              roles.forEach(function (r) { guardado[r.rol] = nuevo.matriz[r.rol][clave]; });
              // Lo guardado ahora pasa a ser la base: "Guardar lo mío" ya lo vio.
              d = nuevo;
              Object.assign(actual, guardado);
              actual.actualizado = roles.map(function (r) { return guardado[r.rol]; }).join('|');
              br.base = actual.actualizado;
              mostrarConflicto(document.getElementById('permConflicto'), errorTexto(e), valoresForm(f), guardado, campos, function (opcion) {
                if (opcion === 'mio') return enviar(true);
                ponerValores(f, guardado);
                br.borrar();
              });
            }).catch(avisarError);
            return;
          }
          avisarError(e);
          llamar('listarPermisos').then(pintarPermisos).catch(function () {});
        });
      }
      f.onsubmit = function (ev) { ev.preventDefault(); enviar(false); };
    }

    if (admin) {
      llamar('listarPermisos').then(pintarPermisos).catch(function (e) { if (vigente(gen)) { document.getElementById('permTabla').textContent = errorTexto(e); } });

      llamar('listarAccesos').then(function (r) {
        if (!vigente(gen)) return;
        var nombres = { entrada: 'Entró', fallo: 'PIN incorrecto', permiso_negado: 'Sin permiso', pausa_global: 'Entrada en pausa' };
        document.getElementById('acLista').innerHTML = r.length ? r.slice(0, 100).map(function (x) {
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
      // Se entra de inmediato; datosBase confirma la sesión (si ya no sirve, regresa a Entrar).
      iniciar();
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
  window.addEventListener('online', function () {
    marcarSenal(false);
    if (!estado.listo) return;
    // Volvió la señal: se envía lo pendiente y se actualizan las existencias.
    enviarPendientes().then(function () { return cargarExistencias(true); }).then(function () { if (estado.repintar) estado.repintar(); }).catch(function () {});
  });
  window.addEventListener('offline', function () { marcarSenal(true); });


  // ---------- versión de la app y del servidor (v6) ----------
  //
  // En Ajustes: si la app y el servidor van iguales, un solo número ("JEA versión 6"); si no,
  // las dos y el botón Actualizar. Cuando el servidor es más nuevo que la app, arriba sale
  // "Hay versión nueva de JEA" con su botón. Actualizar pide a GitHub la pantalla nueva y
  // recarga sin cerrar la app; si GitHub todavía da la copia anterior (tarda unos minutos
  // en publicar), lo dice.

  var actualizando = false, recargandoApp = false;

  /** Número principal de una versión ('6.0' → 6). */
  function numVersion(v) { var n = parseInt(String(v || '').split('.')[0], 10); return isFinite(n) ? n : 0; }
  function servidorMasNuevo() { return !!estado.versionServidor && numVersion(estado.versionServidor) > numVersion(VERSION_APP); }

  function htmlVersion(mensaje) {
    var s = estado.versionServidor;
    var iguales = !!s && numVersion(s) === numVersion(VERSION_APP);
    var linea = iguales ? 'JEA versión ' + VERSION_APP
      : 'App: versión ' + VERSION_APP + ' · Servidor: ' + (s ? 'versión ' + numVersion(s) : 'sin revisar (sin señal)');
    var boton = s && !iguales ? '<button class="btn" type="button" id="ajActualizar">Actualizar</button>'
      : '<button class="btn sec" type="button" id="ajBuscar">Buscar actualización</button>';
    return '<h3>Versión</h3><p id="ajVersion">' + esc(linea) + '</p>' + boton + '<p class="sub" id="ajVerMsg" role="status">' + esc(mensaje || '') + '</p>';
  }

  function conectarVersion() {
    ['ajActualizar', 'ajBuscar'].forEach(function (id) {
      var b = document.getElementById(id);
      if (b) b.onclick = function () { actualizarApp(); };
    });
  }

  /** Vuelve a pintar el recuadro de versión de Ajustes (si está abierto), sin perder el mensaje. */
  function pintarVersionAjustes() {
    var p = document.getElementById('ajVerPanel');
    if (!p) return;
    var m = document.getElementById('ajVerMsg');
    p.innerHTML = htmlVersion(m ? m.textContent : '');
    conectarVersion();
  }

  /** Franja de arriba "Hay versión nueva de JEA [Actualizar]". */
  function franjaNueva() {
    var el = document.getElementById('actualiza');
    if (!el || actualizando) return;
    clearTimeout(franjaVersion.reloj);
    el.classList.remove('oculto', 'listo');
    el.onclick = null;
    el.innerHTML = '<span>Hay versión nueva de JEA.</span> <button type="button" class="btn-franja" id="franjaActualizar">Actualizar</button>';
    document.getElementById('franjaActualizar').onclick = function () { actualizarApp(); };
  }

  function revisarVersion() {
    pintarVersionAjustes();
    var el = document.getElementById('actualiza');
    if (servidorMasNuevo()) franjaNueva();
    else if (el && document.getElementById('franjaActualizar')) el.classList.add('oculto');
  }

  /** Mensaje de la búsqueda: en Ajustes, en su recuadro; en otra pantalla, en la franja de arriba. */
  function mensajeAct(texto, fin) {
    var m = document.getElementById('ajVerMsg');
    if (m) { m.textContent = texto; return; }
    franjaVersion(texto, !!fin);
  }

  function recargarApp() {
    if (recargandoApp) return;
    recargandoApp = true;
    location.reload();
  }

  /** Espera a que la pantalla nueva quede instalada y recarga (sin cerrar la app). */
  function esperarNueva(sw) {
    function revisar() { if (sw.state === 'activated' || sw.state === 'redundant') recargarApp(); }
    if (sw.addEventListener) sw.addEventListener('statechange', revisar);
    revisar();
    setTimeout(recargarApp, 20000);
  }

  function actualizarApp() {
    if (actualizando) return;
    if (navigator.onLine === false) return mensajeAct('Sin señal. Intenta cuando vuelva la señal.', true);
    actualizando = true;
    mensajeAct('Buscando versión nueva…');
    // Primero se pregunta al servidor su versión (por si ya cambió).
    var base = estado.token ? cargarBase().catch(function () {}) : Promise.resolve();
    base.then(function () {
      var sw = navigator.serviceWorker;
      if (!sw || !sw.getRegistration) { recargarApp(); return; }
      return sw.getRegistration().then(function (reg) {
        if (!reg) { recargarApp(); return; }
        return reg.update().then(function () {
          var nueva = reg.installing || reg.waiting;
          if (nueva) { mensajeAct('Actualizando…'); esperarNueva(nueva); return; }
          // GitHub dio la misma pantalla que ya tienes.
          actualizando = false;
          if (servidorMasNuevo()) mensajeAct('Se está publicando, intenta en unos minutos.', true);
          else if (estado.versionServidor && numVersion(VERSION_APP) > numVersion(estado.versionServidor)) mensajeAct('La app ya está en la versión ' + VERSION_APP + '; el servidor se está publicando. Intenta en unos minutos.', true);
          else mensajeAct('Ya tienes la versión más reciente.', true);
        });
      });
    }).catch(function () {
      actualizando = false;
      mensajeAct('No se pudo buscar la versión nueva. Intenta de nuevo.', true);
    });
  }

  // ---------- aviso de privacidad (v6) ----------
  //
  // Cada persona lo ve la primera vez que entra en este teléfono y siempre en Ajustes.
  // Si el texto cambia, sube AVISO_VERSION para que todos lo vean otra vez.

  var AVISO_VERSION = 1;

  function claveAviso() { return 'jea_privacidad:' + (estado.usuario ? estado.usuario.id : ''); }
  function avisoPendiente() { return !!estado.usuario && leer(claveAviso()) !== AVISO_VERSION; }

  function porLlenar(valor, que) {
    return valor ? esc(valor) : '<span class="por-llenar">[Por llenar: ' + esc(que) + ']</span>';
  }

  function htmlAviso() {
    var a = estado.avisoPriv || {};
    return '<div class="aviso-priv">' +
      '<p>Este aviso explica qué datos guarda JEA, para qué se usan y cómo se cuidan.</p>' +
      '<h3>Quién es responsable</h3>' +
      '<p>' + porLlenar(a.responsable, 'razón social') + ', con domicilio en ' + porLlenar(a.domicilio, 'domicilio') + '. ' +
      'Para dudas sobre los datos: ' + porLlenar(a.contacto, 'correo o teléfono de contacto') + '.</p>' +
      '<h3>Qué datos guarda</h3><ul>' +
      '<li>De clientes: nombre, RFC, datos de contacto, lo que compran, lo que deben y sus pagos.</li>' +
      '<li>De proveedores: nombre, RFC, datos de contacto, compras y pagos.</li>' +
      '<li>De quien usa la app: nombre, usuario, perfil, y la fecha y hora de cada entrada y de cada cambio.</li></ul>' +
      '<h3>Para qué se usan</h3>' +
      '<p>Solo para llevar el inventario, las ventas, los cobros y los pagos de la empresa. No se venden ni se comparten con nadie fuera de la empresa, salvo que la ley lo pida.</p>' +
      '<h3>Quién los ve</h3>' +
      '<p>Cada perfil ve solo lo que necesita para su trabajo. Costos y márgenes solo los ve quien tiene permiso.</p>' +
      '<h3>Cómo se cuidan</h3><ul>' +
      '<li>Se guardan en una hoja de cálculo de Google de la empresa.</li>' +
      '<li>Nombres y RFC de clientes y proveedores, costos y márgenes se guardan cifrados.</li>' +
      '<li>Se entra con usuario y PIN, y la sesión se cierra sola.</li>' +
      '<li>Cada cambio queda registrado con nombre, fecha y hora.</li>' +
      '<li>Este teléfono guarda una copia para trabajar sin señal; se borra al tocar Salir.</li></ul>' +
      '<h3>Lo que te toca a ti</h3>' +
      '<p>No compartas tu PIN. No mandes capturas ni copies datos de clientes fuera de la app. Si pierdes el teléfono, avisa al administrador para que cambie tu PIN y se cierre tu sesión.</p>' +
      '<h3>Derechos de las personas</h3>' +
      '<p>Cualquier persona cuyos datos estén aquí puede pedir verlos, corregirlos, borrarlos o que ya no se usen (derechos ARCO), escribiendo al contacto de arriba.</p>' +
      '</div>';
  }

  function mostrarAviso() {
    ventana({
      titulo: 'Aviso de privacidad',
      html: htmlAviso() + '<button class="btn" type="button" id="avisoOk">Entendido</button>',
      alCerrar: function () { if (estado.usuario) escribir(claveAviso(), AVISO_VERSION); }
    });
    document.getElementById('avisoOk').onclick = function () { cerrarVentana(); };
  }

  // ---------- versión nueva ----------
  //
  // Cuando llega una versión nueva de la pantalla se avisa arriba: "Actualizando a la versión N…"
  // y al terminar "Listo: ya tienes la versión N." (la versión se recuerda en este teléfono).

  function franjaVersion(texto, listo) {
    var el = document.getElementById('actualiza');
    if (!el) return;
    el.textContent = texto;
    el.onclick = null;
    el.classList.remove('oculto');
    el.classList.toggle('listo', !!listo);
    clearTimeout(franjaVersion.reloj);
    if (listo) franjaVersion.reloj = setTimeout(function () { if (servidorMasNuevo()) franjaNueva(); else el.classList.add('oculto'); }, 5000);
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
      function recargar() { recargando = true; recargarApp(); }
      if (actualizando || !escribiendo()) return recargar();
      franjaVersion('Hay una versión nueva. Toca aquí para usarla.');
      document.getElementById('actualiza').onclick = recargar;
    });
    navigator.serviceWorker.register('sw.js').catch(function () {});
  }
})();
