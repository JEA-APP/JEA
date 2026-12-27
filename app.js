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
  var LECTURAS = { datosBase: true, listarProductos: true, listarUbicaciones: true, existencias: true, existenciasTodas: true, historialLote: true, listarLotes: true, listarMinimos: true,
    // v8: ventas (se ven sin señal con lo último guardado).
    datosVentas: true, listarVentas: true, listarPedidos: true, estadoCuenta: true, detalleVenta: true,
    // v11: Por revisar, cargas de camioneta y entradas por recibir también se ven al instante con lo guardado.
    porRevisar: true, listarCargas: true, listarPorRecibir: true };
  // v13: estas solo se recuerdan mientras la app está abierta (traen costos o usuarios: no se guardan en el teléfono).
  var EN_MEMORIA = { cierreMes: true, detalleCierreProducto: true, listarEntradas: true, detalleEntrada: true, resurtirProveedores: true, propuestaSurtir: true, listarUsuarios: true, accesosRecientes: true, tablero: true, listarProveedores: true, cuentasProveedores: true, cuentaProveedor: true };
  var memoria = {};
  LECTURAS.cierreRuta = LECTURAS.listarSolicitudes = LECTURAS.conteosAbiertos = LECTURAS.verConteo = true;
  var B = window.JEABusqueda;
  var ESPERA_MS = 30000;
  // Versión de la pantalla. Al publicar una nueva, súbela aquí y en sw.js (VERSION_APP).
  var VERSION_APP = '17';

  // gen: cambia cada vez que se abre una pantalla. Lo que llega tarde del servidor
  // para una pantalla que ya se cerró se ignora (antes eso daba errores en rojo).
  var estado = { api: null, token: null, caduca: 0, usuario: null, productos: [], ubicaciones: [], permisos: null, versionServidor: '',
    vista: '', sinSenal: false, listo: false, gen: 0, lotes: {},
    // verComo: { rol, vendedor_id, nombre } cuando el administrador ve la app como otro perfil ("Ver como").
    // categorias: [{ id, nombre, abrev, activo }]; minimos: { producto_id: [pieza, caja] } para quien vende.
    verComo: null, categorias: [], minimos: null,
    // ex: existencias en memoria ({ fecha (ms), datos del servidor }); repintar: lo que la pantalla actual hace cuando llegan datos nuevos.
    ex: null, repintar: null, indiceProductos: null,
    // v8: dv = datos de ventas (clientes, condiciones, series de folios, apartados); carrito = la venta en curso.
    dv: null, carrito: null };
  var $vista = document.getElementById('vista');

  // ---------- v12: vista para computadora ----------
  //
  // Una sola app: desde 1024 px de ancho (computadora o tableta acostada) el menú va a la izquierda con todas las
  // secciones, las listas salen en cuadrícula y Productos y Caducidades salen en tabla. El teléfono no cambia.
  var ANCHO_ESCRITORIO = '(min-width: 1024px)';
  function esEscritorio() {
    try { return !!(window.matchMedia && window.matchMedia(ANCHO_ESCRITORIO).matches); } catch (e) { return false; }
  }
  // Pantallas con formulario: en computadora se quedan a un ancho cómodo de leer (las demás usan todo el ancho).
  var VISTAS_FORMULARIO = { fventa: 1, fcobrar: 1, facil: 1, camioneta: 1, mover: 1, conteo: 1, entradas: 1, surtir: 1, descargar: 1, recibir: 1 };
  function anchoDeVista(st) {
    if (VISTAS_FORMULARIO[st.p] || (st.p === 'ventas' && (st.sub || '') === 'vender')) return 'form';
    return 'ancha';
  }
  function menuVisible(si) {
    if (!si) pintarToken(false);
    document.getElementById('menu').classList.toggle('oculto', !si);
    document.body.classList.toggle('con-menu', !!si);
    document.getElementById('engrane').classList.toggle('oculto', !si);
    if (!si) pintarFranja(null);
  }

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

  /** Usuario y perfil con los que se está viendo la app: si cambian mientras llega una respuesta, esa respuesta ya no se usa. */
  function quienVe() { return (estado.usuario ? estado.usuario.id : '') + '@' + textoVerComo(); }

  /** como: perfil de "Ver como" con el que se hizo (lo pendiente sin señal se envía con el perfil con que se capturó). */
  // v13: cuándo se mandó (o contestó) lo último que cambia lo que deben los clientes.
  var saldosMovidos = 0;
  function llamar(accion, datos, como) {
    datos = datos || {};
    var perfil = typeof como === 'string' ? como : textoVerComo();
    var antes = quienVe();
    if (!estado.api) return Promise.reject(Object.assign(new Error('Falta configurar el servidor.'), { local: true }));
    var control = typeof AbortController === 'function' ? new AbortController() : null;
    var reloj = control ? setTimeout(function () { control.abort(); }, accion === 'subirArchivo' || accion === 'verArchivo' ? 4 * ESPERA_MS : ESPERA_MS) : null;
    var mueveSaldo = /^(registrarVenta|registrarAbono|pagarPedido|cancelar|resolver|confirmar)/.test(accion);
    if (mueveSaldo) saldosMovidos = Date.now();
    return fetch(estado.api, {
      method: 'POST',
      // text/plain evita la consulta previa de CORS, que Apps Script no contesta.
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(perfil && accion !== 'login' ? { accion: accion, datos: datos, token: estado.token, ver_como: perfil } : { accion: accion, datos: datos, token: estado.token }),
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
      if (mueveSaldo) saldosMovidos = Date.now();
      // v13: llegó tarde, ya con otro usuario o perfil: no se guarda ni se muestra.
      if (LECTURAS[accion] && antes !== quienVe()) throw cambioDePerfil();
      if (r && r.ok) {
        if (accion === 'listarPedidos') estado.faltantesPedidos = (r.data && r.data.faltantes) || [];
        if (accion === 'porRevisar') { estado.revisarTotal = r.data.total; pintarRevisar(); }
        if (LECTURAS[accion]) guardarCopia(claveCache(accion, datos), { fecha: Date.now(), data: accion === 'porRevisar' ? sinCostos(r.data) : r.data });
        else if (EN_MEMORIA[accion]) memoria[claveCache(accion, datos)] = { fecha: Date.now(), txt: JSON.stringify(r.data) };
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
      if (LECTURAS[accion] && antes !== quienVe()) throw cambioDePerfil();
      var guardado = LECTURAS[accion] ? leer(claveCache(accion, datos)) : null;
      if (guardado) return guardado.data;
      throw Object.assign(new Error(LECTURAS[accion] || EN_MEMORIA[accion] ? 'Sin señal y sin datos guardados de esta pantalla.' : 'Sin señal. Para guardar necesitas conexión.'), { local: true });
    });
  }

  /**
   * v17: lo que varias pantallas juntan de más de una consulta se toma de lo guardado al abrir la app, no hasta que
   * contesta el servidor: si no, un contador abre con un número viejo (10) y luego cambia al que ya se sabía (11).
   */
  function usarGuardado() {
    if (!estado.usuario) return;
    var g;
    if (!estado.dv && (g = guardadoDe('datosVentas', {})) && g.data) { estado.dv = g.data; estado.dvViejo = true; }
    if (!estado.minimos) estado.minimos = minimosGuardados();
    if (!estado.faltantesPedidos && (g = guardadoDe('listarPedidos', {})) && g.data) estado.faltantesPedidos = g.data.faltantes || [];
    if (estado.revisarTotal === undefined && (g = guardadoDe('porRevisar', {})) && g.data) estado.revisarTotal = totalRevisar(g.data);
  }
  /** Los precios mínimos llegan por dos consultas: vale la más reciente. */
  function minimosGuardados() {
    var a = guardadoDe('listarMinimos', {}), b = guardadoDe('datosVentas', {});
    if (b && !(b.data && b.data.minimos)) b = null;
    var x = a && b ? (Number(a.fecha) >= Number(b.fecha) ? a : b) : (a || b);
    return x && x.data ? x.data.minimos || null : null;
  }
  /** El saldo recién sabido de un cliente también se corrige en la copia del teléfono. */
  function guardarSaldo(c) {
    var k = claveCache('datosVentas', {}), g = leer(k), x = g && g.data && (g.data.clientes || []).filter(function (y) { return y.id === c.id; })[0];
    if (!x || x.saldo === undefined || c.saldo === undefined || (x.saldo === c.saldo && x.vencido === c.vencido)) return;
    x.saldo = c.saldo; x.vencido = c.vencido;
    guardarCopia(k, g);
  }
  /** Una nota ya enviada entra a las listas guardadas que la incluyen: al volver a abrir la app sale desde el principio. */
  function guardarNotaEnListas(v) {
    var ini = claveCache('listarVentas', { desde: '~' }).split('~')[0], hoy = String(v.fecha || '').slice(0, 10), fila = Object.assign({}, v);
    delete fila.envio; delete fila.enviando;
    try {
      Object.keys(localStorage).forEach(function (k) {
        if (k.indexOf(ini) !== 0) return;
        var q = JSON.parse(k.slice(k.indexOf(':listarVentas:') + 14)), g = leer(k);
        if (!g || !g.data || !Array.isArray(g.data.ventas) || (q.desde && q.desde > hoy) || (q.hasta && q.hasta < hoy) || g.data.ventas.some(function (x) { return x.id === fila.id || x.folio === fila.folio; })) return;
        g.data.ventas.unshift(fila); g.data.total = (Number(g.data.total) || 0) + 1;
        guardarCopia(k, g);
      });
    } catch (e) { /* se actualiza al contestar el servidor */ }
  }
  function totalRevisar(d) { return d.total_real !== undefined ? d.total_real : d.total; }

  /** v13: la lista de Revisar se guarda sin las partes que traen costos (la copia del teléfono no va cifrada). */
  function sinCostos(d) {
    if (!d || !d.secciones) return d;
    var s = d.secciones.filter(function (x) { return ['autorizaciones', 'costos', 'costo_iva', 'sugerido'].indexOf(x.tipo) < 0; });
    return { secciones: s, total: s.reduce(function (n, x) { return n + x.total; }, 0), total_real: d.total };
  }

  /** Guarda una copia de consulta; si ya no cabe, suelta las más viejas y vuelve a intentar. */
  function guardarCopia(clave, valor) {
    var t = JSON.stringify(valor);
    try { localStorage.setItem(clave, t); return; } catch (e) { /* sin espacio */ }
    podarCopias(0);
    try { localStorage.setItem(clave, t); } catch (e) { /* se sigue sin copia */ }
  }
  /** Copias que se van juntando (una por nota, por cliente, por día): se tiran las de más de `dias` días. */
  function podarCopias(dias) {
    var limite = Date.now() - dias * 86400000;
    try {
      Object.keys(localStorage).forEach(function (k) {
        if (!/^jea_cache:.*:(detalleVenta|estadoCuenta|cierreRuta|listarVentas|historialLote):/.test(k)) return;
        var g = leer(k);
        if (!g || !(g.fecha > limite)) localStorage.removeItem(k);
      });
    } catch (e) { /* nada */ }
  }

  /** Lo último que se supo de una consulta: { fecha, data }, o null. */
  function guardadoDe(accion, datos) {
    var k = claveCache(accion, datos), g = EN_MEMORIA[accion] ? memoria[k] : leer(k);
    return g ? { fecha: g.fecha, data: g.txt !== undefined ? JSON.parse(g.txt) : g.data } : null;
  }

  /** Rótulo de "guardado de hace…" sobre una lista o un cuadro (texto vacío: se quita). Mientras está, los botones de dinero y mercancía esperan. */
  function rotuloViejo(el, texto, bloquear) {
    if (!el) return;
    var ant = el._rotulo;
    if (ant && ant.parentNode) ant.parentNode.removeChild(ant);
    el._rotulo = null;
    Array.prototype.forEach.call(el.querySelectorAll('[data-espera]'), function (b) { b.disabled = false; b.removeAttribute('data-espera'); });
    if (!texto) return;
    var d = document.createElement('div');
    d.className = 'sub estado-datos rotulo-viejo'; d.setAttribute('role', 'status'); d.textContent = texto;
    if (el.tagName === 'UL') el.parentNode.insertBefore(d, el); else el.insertBefore(d, el.firstChild);
    el._rotulo = d;
    if (bloquear) Array.prototype.forEach.call(el.querySelectorAll(el.dataset.bloquea ? 'input, select, button' : '[data-fresco], form button[type=submit]'), function (b) { if (!b.disabled) { b.disabled = true; b.setAttribute('data-espera', '1'); } });
  }

  /**
   * v13: enseña al instante lo último que se supo y lo actualiza por detrás (antes: "Cargando…").
   * caja: función que da el elemento donde se pinta (null si esa pantalla ya se cerró). pintar(datos, viejo).
   * Si lo que llega es igual a lo que ya se ve, no se vuelve a dibujar (no se borra lo escrito).
   */
  function alInstante(accion, datos, caja, pintar, alFallar) {
    var g = guardadoDe(accion, datos), antes = '';
    if (g) {
      antes = JSON.stringify(g.data);
      try { pintar(g.data, true); rotuloViejo(caja(), 'Guardado de ' + haceCuanto(g.fecha) + ' · actualizando…', true); } catch (e) { g = null; }
    }
    return llamar(accion, datos).then(function (r) {
      var el = caja();
      if (!el) return r;
      if (!g || JSON.stringify(r) !== antes) pintar(r, false);
      rotuloViejo(caja(), estado.sinSenal && g ? 'Sin señal: datos de ' + haceCuanto(g.fecha) + '.' : '');
      return r;
    }, function (e) {
      if (!caja() || (e && e.codigo === 'CAMBIO')) return;
      if (g) rotuloViejo(caja(), 'No se pudo actualizar (' + errorTexto(e) + ') Datos de ' + haceCuanto(g.fecha) + '.', true);
      else alFallar(e);
    });
  }
  /** caja() de una pantalla: el elemento con ese id mientras la pantalla siga abierta. */
  function cajaDe(id, gen) { return function () { return vigente(gen) ? document.getElementById(id) : null; }; }
  function cajaVentana(cuerpo) { return function () { return cuerpo.isConnected ? cuerpo : null; }; }

  function cambioDePerfil() { return Object.assign(new Error('Cambió el usuario.'), { servidor: true, codigo: 'CAMBIO' }); }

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

  function avisarError(e) { if (!e || e.codigo !== 'CAMBIO') avisar(errorTexto(e), true); }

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
      Object.keys(localStorage).forEach(function (k) { if (k.indexOf('jea_cache:') === 0 || k.indexOf('jea_borrador:') === 0 || k.indexOf('jea_vercomo:') === 0 || k.indexOf('jea_carrito:') === 0 || k === 'jea_sesion') localStorage.removeItem(k); });
    } catch (e) {}
  }

  function puede(roles) { return !!estado.usuario && roles.split(',').indexOf(rolEf()) >= 0; }

  // Permisos del perfil (los manda el servidor). Si un servidor viejo no los manda, se usan los de siempre.
  var NIVEL = { NADA: 0, VER: 1, EDITAR: 2 };
  var PERMISOS_INICIO = {
    ALMACEN: { productos: 'EDITAR', registrar_conteo: 'EDITAR', mover: 'EDITAR', contar: 'EDITAR', entradas: 'EDITAR', costos: 'NADA', minimos: 'NADA', almacenes: 'VER', usuarios: 'NADA', borrar: 'NADA',
      ventas: 'VER', pedidos: 'EDITAR', clientes: 'VER', cuentas: 'NADA', cobrar: 'NADA', credito: 'NADA', aprobar: 'NADA', facturar: 'NADA', cierre_ruta: 'EDITAR' },
    VENDEDOR: { productos: 'VER', registrar_conteo: 'NADA', mover: 'NADA', contar: 'NADA', entradas: 'NADA', costos: 'NADA', minimos: 'VER', almacenes: 'VER', usuarios: 'NADA', borrar: 'NADA',
      ventas: 'EDITAR', pedidos: 'EDITAR', clientes: 'EDITAR', cuentas: 'VER', cobrar: 'EDITAR', credito: 'NADA', aprobar: 'NADA', facturar: 'NADA', cierre_ruta: 'NADA' },
    ADMINISTRATIVO: { productos: 'EDITAR', registrar_conteo: 'NADA', mover: 'NADA', contar: 'NADA', entradas: 'EDITAR', costos: 'VER', minimos: 'VER', almacenes: 'VER', usuarios: 'NADA', borrar: 'NADA',
      ventas: 'VER', pedidos: 'VER', clientes: 'EDITAR', cuentas: 'VER', cobrar: 'EDITAR', credito: 'NADA', aprobar: 'NADA', facturar: 'EDITAR', cierre_ruta: 'VER', autoriza_minimo: 'EDITAR', autoriza_costo: 'NADA', confirmar_pagos: 'EDITAR' },
    // v14
    FACTURACION: { productos: 'VER', almacenes: 'VER', revisar: 'EDITAR', ventas: 'VER', pedidos: 'VER', clientes: 'EDITAR', cuentas: 'VER', facturar: 'EDITAR', cierre_ruta: 'VER' }
  };
  /** ¿El usuario tiene al menos `minimo` (VER o EDITAR) en `accion`? Solo para mostrar u ocultar: el servidor decide. */
  function puedeP(accion, minimo) {
    if (!estado.usuario) return false;
    var rol = rolEf();
    if (rol === 'ADMIN') return true;
    var tabla = estado.permisos || PERMISOS_INICIO[rol] || {};
    return (NIVEL[tabla[accion]] || 0) >= NIVEL[minimo || 'VER'];
  }

  var NOMBRE_ROL = { ADMIN: 'Admin', ALMACEN: 'Almacén', VENDEDOR: 'Vendedor', ADMINISTRATIVO: 'Administrativo', DIRECCION: 'Dirección', FACTURACION: 'Facturación' };
  var NOMBRE_TIPO = { GENERAL: 'Almacén general', CAMIONETA: 'Camioneta', FIJO: 'Almacén fijo' };

  var MESES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
  /** "2026-12-12T10:30:00" → "12 dic 2026, 10:30". */
  function fechaHora(v) {
    var m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/.exec(String(v || ''));
    if (!m) return String(v || '');
    return Number(m[3]) + ' ' + MESES[Number(m[2]) - 1] + ' ' + m[1] + (m[4] ? ', ' + m[4] + ':' + m[5] : '');
  }

  function dinero(n) { n = Number(n || 0); return (n < -0.004 ? '-$' : '$') + Math.abs(n).toFixed(2); }

  /** v15: un solo juego de íconos (dibujados aquí: iguales en cualquier teléfono, sin emojis). */
  var ICONOS = {
    imprimir: '<path d="M7 9V3.5h10V9M7 17H4V9h16v8h-3"/><path d="M7 14h10v6.5H7Z"/>',
    inicio: '<path d="M4 11.5 12 4l8 7.5V20h-5.5v-5h-5v5H4Z"/>',
    camioneta: '<path d="M2.5 6.5h11.5v10H2.5ZM14 10h4l3.5 3.5v3H14Z"/><circle cx="7" cy="17.5" r="2"/><circle cx="17.5" cy="17.5" r="2"/>',
    vender: '<path d="M3 4h2.5l2.3 11h10.7L21 7.5H6.3"/><circle cx="9" cy="19" r="1.6"/><circle cx="17" cy="19" r="1.6"/>',
    notas: '<path d="M6 3h12v18l-3-2-3 2-3-2-3 2Z"/><path d="M9 8h6M9 12h6"/>',
    clientes: '<circle cx="9" cy="8.5" r="3.5"/><path d="M2.5 20c.6-3.7 3.2-5.5 6.5-5.5s5.9 1.8 6.5 5.5M16 5.3a3.5 3.5 0 0 1 0 6.4M18 14.8c1.9.7 3.1 2.3 3.5 4.7"/>',
    cliente: '<circle cx="12" cy="8" r="4"/><path d="M4.5 20.5c.8-4 3.8-6 7.5-6s6.7 2 7.5 6"/>',
    pedidos: '<rect x="5" y="4.5" width="14" height="16.5" rx="2"/><path d="M9 3h6v3H9ZM8.5 11h7M8.5 15h5"/>',
    facturar: '<path d="M6 3h8l4 4v14H6Z"/><path d="M14 3v4h4M9 12h6M9 16h4"/>',
    facturacion: '<path d="M8 3h7l4 4v11H8Z"/><path d="M15 3v4h4M5 7v14h10"/>',
    mes: '<rect x="3.5" y="5" width="17" height="15.5" rx="2"/><path d="M3.5 9.5h17M8 3v4M16 3v4M9 15l2 2 4-4"/>',
    ruta: '<circle cx="6" cy="6" r="2.5"/><circle cx="18" cy="18" r="2.5"/><path d="M8.5 6H15a3 3 0 0 1 0 6H9a3 3 0 0 0 0 6h6.5"/>',
    ventas: '<circle cx="12" cy="12" r="9"/><path d="M15 9.3C14.5 8.3 13.4 7.9 12 7.9c-1.7 0-3 .8-3 2.05 0 2.9 6 1.3 6 4.1 0 1.25-1.3 2.05-3 2.05-1.5 0-2.7-.5-3.1-1.6M12 6.2v11.6"/>',
    productos: '<path d="m12 3 8.5 4.5v9L12 21l-8.5-4.5v-9Z"/><path d="M3.7 7.6 12 12l8.3-4.4M12 12v9M7.8 5.3l8.3 4.4"/>',
    lotes: '<circle cx="12" cy="13" r="8"/><path d="M12 8.5V13l3 2M9 2.5h6"/>',
    almacenes: '<path d="M3 20V9l9-5 9 5v11"/><path d="M7 20v-8h10v8M7 16h10"/>',
    comprar: '<path d="M5 3.5h11l3 3V20.5H5Z"/><path d="M8.5 9h7M8.5 13h4M12.5 18l4.5-4.5"/>',
    mover: '<path d="M4 8.5h15l-4-4M20 15.5H5l4 4"/>',
    entradas: '<path d="M12 3v11M7.5 9.5 12 14l4.5-4.5M4 15v5h16v-5"/>',
    conteo: '<rect x="4" y="3.5" width="16" height="17" rx="2"/><path d="M8 8h1.5M12 8h4M8 12h1.5M12 12h4M8 16h1.5M12 16h4"/>',
    revisar: '<path d="M12 4 2.8 19.5h18.4Z"/><path d="M12 10v4.5M12 17v.01"/>',
    ajustes: '<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>',
    mas: '<path d="M4 6.5h16M4 12h16M4 17.5h16"/>',
    agregar: '<path d="M6 12h12M12 6v12"/>',
    menos: '<path d="M6 12h12"/>',
    billete: '<rect x="2.5" y="6" width="19" height="12" rx="2"/><circle cx="12" cy="12" r="2.8"/>',
    telefono: '<rect x="7" y="2.5" width="10" height="19" rx="2"/><path d="M10 7.5h4M12 5.5l2 2-2 2M11 18.5h2"/>',
    tarjeta: '<rect x="2.5" y="5" width="19" height="14" rx="2"/><path d="M2.5 9.5h19M6 15h4"/>',
    calendario: '<rect x="3.5" y="5" width="17" height="15.5" rx="2"/><path d="M3.5 9.5h17M8 3v4M16 3v4"/>',
    caja_dinero: '<path d="M3 10h18v10H3ZM6 10l1.5-6h9L18 10M10 15h4"/>',
    lupa: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m15.5 15.5 5 5"/>',
    gasolina: '<path d="M4 20.5V5a1.5 1.5 0 0 1 1.5-1.5h7A1.5 1.5 0 0 1 14 5v15.5M3 20.5h12M7 7.5h4v3H7ZM14 11h2a1.5 1.5 0 0 1 1.5 1.5V16a1.5 1.5 0 0 0 3 0V9l-3-3"/>',
    capsula: '<rect x="2.5" y="7.5" width="19" height="9" rx="4.5" transform="rotate(-45 12 12)"/><path d="m8.8 8.8 6.4 6.4"/>',
    tableta: '<circle cx="12" cy="12" r="8"/><path d="M6.5 12h11"/>',
    suero: '<path d="M8 3h8v3l2 2v7a3 3 0 0 1-3 3H9a3 3 0 0 1-3-3V8l2-2Z"/><path d="M6 11h12M12 18v3.5"/>',
    jeringa: '<path d="m17 3 4 4M19 5l-3 3M9.5 7.5l7 7M15 6.5 7 14.5V17h2.5l8-8M7 17l-4 4M11 10l2 2"/>',
    curacion: '<rect x="4" y="4" width="16" height="16" rx="3"/><path d="M12 8.5v7M8.5 12h7"/>',
    equipo: '<path d="M6 3v5a4 4 0 0 0 8 0V3M10 12v3a4.5 4.5 0 0 0 9 0v-1.5"/><circle cx="19" cy="11.5" r="2"/>',
    escudo: '<path d="M12 3 4.5 6v5.5c0 4.5 3 7.5 7.5 9.5 4.5-2 7.5-5 7.5-9.5V6Z"/><path d="m9 12 2 2 4-4"/>',
    x: '<path d="M6 6l12 12M18 6 6 18"/>',
    // v17
    cobranza: '<path d="M5 3h14v18l-3-2-2 2-2-2-2 2-2-2-3 2Z"/><path d="M14.3 8.6c-.4-.7-1.2-1-2.3-1-1.3 0-2.2.6-2.2 1.5 0 2.2 4.6 1 4.6 3.2 0 .9-1 1.5-2.3 1.5-1.2 0-2-.4-2.4-1.2M12 6.3v8.7"/>',
    proveedores: '<path d="M4 21V9.5L12 4l8 5.5V21M4 21h16M9 21v-6h6v6"/><path d="M9 11h.01M15 11h.01"/>',
    // v16
    llave: '<circle cx="8" cy="15.5" r="4.5"/><path d="M11.3 12.2 20 3.5M16 7.5l3 3M13.5 10l2 2"/>',
    amplia: '<path d="M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5"/>',
    puntos: '<path stroke-width="3.4" d="M9 5.5v.01M15 5.5v.01M9 12v.01M15 12v.01M9 18.5v.01M15 18.5v.01"/>',
    tam: '<rect x="3.5" y="6" width="17" height="12" rx="2"/><path d="M12 6v12"/>',
    candado: '<rect x="5" y="10.5" width="14" height="10" rx="2"/><path d="M8 10.5V8a4 4 0 0 1 8 0v2.5"/>',
    usuarios: '<circle cx="10" cy="8" r="4"/><path d="M2.5 20.5c.8-4 3.6-6 7.5-6 1.1 0 2.1.2 3 .5"/><circle cx="18" cy="17" r="2.6"/><path d="M18 12.8v1.6M18 19.6v1.6M14.4 14.9l1.4.8M20.2 18.3l1.4.8M14.4 19.1l1.4-.8M20.2 15.7l1.4-.8"/>'
  };
  function ico(n) { return ICONOS[n] ? '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true" focusable="false">' + ICONOS[n] + '</svg>' : ''; }
  /** v16: ícono en su cuadro del color de la sección. */
  function sello(n, clase) { return '<span class="sello' + (clase ? ' ' + clase : '') + '" aria-hidden="true">' + ico(n) + '</span>'; }

  var ICONO_CAMARA = '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M9 4 7.4 6.5H4.5A1.5 1.5 0 0 0 3 8v10.5A1.5 1.5 0 0 0 4.5 20h15a1.5 1.5 0 0 0 1.5-1.5V8a1.5 1.5 0 0 0-1.5-1.5h-2.9L15 4Z"/><circle cx="12" cy="13" r="3.6"/></svg>';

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
    return '<span class="etq ' + clase + '">Cad. ' + esc(fechaDMA(cad)) + '</span>';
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

  /**
   * v17: si solo hay una opción de verdad, no se pregunta: se pone sola y se ve escrita. Con dos o más vuelve la lista.
   * No se usa donde "vacío" también es una respuesta (Sin asignar, Dirección, Todas…).
   */
  function unaOpcion(sel, texto) {
    if (!sel) return false;
    var antes = sel.parentNode.querySelector('[data-unico="' + sel.dataset.unicoId + '"]');
    if (sel.dataset.unicoId && antes) antes.parentNode.removeChild(antes);
    var hay = Array.prototype.filter.call(sel.options, function (o) { return o.value !== '' && !o.disabled; }), una = hay.length === 1;
    sel.classList.toggle('oculto', una);
    if (!una) return false;
    if (texto !== 'automatico') sel.value = hay[0].value;
    if (!sel.dataset.unicoId) sel.dataset.unicoId = 'u' + (++unicos);
    var d = document.createElement('div');
    d.className = 'fijo'; d.setAttribute('data-unico', sel.dataset.unicoId);
    d.innerHTML = '<strong>' + esc(hay[0].textContent) + '</strong>';
    sel.parentNode.insertBefore(d, sel.nextSibling);
    return true;
  }
  var unicos = 0;

  /** v17: un dato de Ajustes que se ve fijo; el lápiz lo abre y solo entonces sale "Guardar". */
  function datoConLapiz(o) {
    var caja = document.getElementById(o.caja);
    if (!caja) return;
    function fijo() {
      var v = o.valor();
      caja.innerHTML = '<div class="dato-fijo"><div><span class="sub">' + esc(o.etiqueta) + '</span><b id="' + o.campo + 'Fijo">' + (v === '' || v === undefined || v === null ? (o.falla ? 'No se pudo cargar' : 'Cargando…') : esc(o.texto(v))) + '</b></div>' +
        (v === '' || v === undefined || v === null ? '' : lapiz(o.campo + 'Editar', 'Cambiar ' + o.etiqueta.toLowerCase())) + '</div>';
      var b = document.getElementById(o.campo + 'Editar');
      if (b) b.onclick = editar;
    }
    function editar() {
      caja.innerHTML = '<form id="' + o.form + '"><label for="' + o.campo + '">' + esc(o.etiqueta) + (o.unidad ? ' (' + esc(o.unidad) + ')' : '') + '</label><input id="' + o.campo + '" type="number" min="' + o.min + '" max="' + o.max + '" step="' + o.paso + '" inputmode="' + (o.paso === '1' ? 'numeric' : 'decimal') + '" required value="' + esc(o.valor()) + '">' +
        '<div class="fila botones"><button type="button" class="btn sec" data-no="1">Cancelar</button><button type="submit" class="btn">' + esc(o.boton) + '</button></div></form>';
      var i = document.getElementById(o.campo); i.focus(); i.select();
      caja.querySelector('[data-no]').onclick = fijo;
      document.getElementById(o.form).onsubmit = function (ev) {
        ev.preventDefault();
        var b = this.querySelector('button[type=submit]'); enviando(b, true);
        o.guardar(i.value).then(function () { if (caja.isConnected) fijo(); }, function (e) { enviando(b, false); avisarError(e); });
      };
    }
    fijo();
    return fijo;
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
    estado.vistaSencilla = !!r.vista_sencilla; // v14: vendedor con letra grande y todo por pasos
    if (r.aviso_privacidad && typeof r.aviso_privacidad === 'object') estado.avisoPriv = r.aviso_privacidad;
    // El servidor confirma quién eres (si cambió tu perfil o tu nombre, se actualiza aquí).
    if (r.usuario && estado.usuario && r.usuario.id === estado.usuario.id) { estado.usuario = r.usuario; guardarSesion(); }
    if (Array.isArray(r.categorias)) estado.categorias = r.categorias;
    // v10: botones de la barra y logo de la empresa.
    if (typeof r.mi_barra === 'string') estado.miBarra = r.mi_barra;
    if (typeof r.mi_tablero === 'string' && !tableroPorGuardar) estado.miTablero = r.mi_tablero; // v16
    if (r.barras_perfil && typeof r.barras_perfil === 'object') estado.barrasPerfil = r.barras_perfil;
    if (r.controlados_piden !== undefined) estado.controladosPiden = r.controlados_piden !== false; // v15
    if ('logo_ver' in r) revisarLogo(r.logo_ver || '');
    // v12: último respaldo de la hoja (el servidor solo lo manda al administrador).
    if ('respaldo' in r) {
      estado.respaldo = r.respaldo && typeof r.respaldo === 'object' ? r.respaldo : null;
      var rp = document.getElementById('ajRespaldo');
      if (rp) rp.innerHTML = htmlRespaldo();
    }
    // El servidor no reconoce "Ver como" (servidor anterior o ya no eres administrador): se quita.
    if (estado.verComo && (!esAdminReal() || ('ver_como' in r && !r.ver_como))) { estado.verComo = null; escribir(claveVerComo(), null); pintarVerComo(); }
    revisarVersion();
  }

  function usarListas(productos, ubicaciones) {
    estado.conBase = true;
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
  var escaner = { abierto: false, flujo: null, detector: null, alLeer: null, reloj: null,
    // v10: zoom (real del teléfono o recortando la imagen) y linterna.
    zoom: 2, zoomReal: null, luz: false, lienzo: null };
  // Para quitar un paso del historial sin cambiar de pantalla (escáner o ventana que se cierra).
  var ignorarPop = 0, despuesPop = null;
  function volverSilencioso(despues) {
    ignorarPop++;
    despuesPop = despues || null;
    history.back();
  }
  /**
   * Cambiar de pantalla mientras el teléfono todavía regresa (al cerrar una ventana) deja la pantalla vieja: en Safari
   * el regreso tarda más. Lo que se pida mientras tanto se hace, en orden, en cuanto termina.
   */
  var trasPop = [], relojPop = null;
  function trasRegreso(hacer) {
    trasPop.push(hacer);
    clearTimeout(relojPop);
    // Si el aviso del regreso nunca llega, no se queda esperando.
    relojPop = setTimeout(function () { ignorarPop = 0; soltarTrasPop(); }, 1500);
  }
  function soltarTrasPop() {
    clearTimeout(relojPop);
    var l = trasPop; trasPop = [];
    l.forEach(function (hacer) { hacer(); });
  }

  function botonEscaner(id) {
    return '<button type="button" class="btn-cam" id="' + esc(id) + '" aria-label="Escanear código de barras" title="Escanear código de barras">' + ICONO_CAMARA + '</button>';
  }

  function conEscaner(idBoton, alLeer, op) {
    op = op || {};
    var b = document.getElementById(idBoton);
    if (!b) return;
    b.onclick = function () { abrirEscaner(alLeer); };
    // v10: lector Bluetooth (funciona como teclado): escribe el código en el buscador y da Enter.
    // Enter no envía el formulario: si lo escrito es un código, se usa como si se hubiera escaneado.
    var caja = b.parentNode && b.parentNode.querySelector('input');
    if (caja) caja.addEventListener('keydown', function (ev) {
      if (ev.key !== 'Enter') return;
      ev.preventDefault();
      var v = caja.value.trim();
      if (!esCodigoLeido(v)) return;
      // Donde el código agrega algo (Vender, Entradas) la caja se limpia para el siguiente.
      if (op.limpiar) { caja.value = ''; caja.dispatchEvent(new Event('input')); }
      alLeer(v);
    });
    // El buscador de la pantalla (no el de una ventana) recibe lo que el lector escriba sin tocar ninguna caja.
    if (caja && caja.type === 'search' && !(b.closest && b.closest('.ventana'))) estado.alLector = alLeer;
  }

  /** ¿Parece un código de barras (lector o escrito)? Números/letras sin espacios, o GS1 con lote y caducidad. */
  function esCodigoLeido(v) {
    v = String(v || '').trim();
    if (!v || /\s/.test(v)) return !!leerGS1(v);
    if (productoPorCodigo(v)) return true;
    return /^[0-9]{6,20}$/.test(v) || (/^[0-9A-Za-z-]{6,40}$/.test(v) && /[0-9]/.test(v)) || !!leerGS1(v);
  }

  function camaraDisponible() {
    return typeof window.BarcodeDetector === 'function' && !!navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function';
  }

  function mensajeEscaner(texto) { document.getElementById('escMsg').textContent = texto; }

  function abrirEscaner(alLeer) {
    if (escaner.abierto) return;
    escaner.abierto = true;
    escaner.alLeer = alLeer;
    escaner.zoom = ZOOM_INICIO; escaner.zoomReal = null; escaner.luz = false;
    // El botón Atrás del teléfono cierra el escáner en vez de salir de la pantalla.
    history.pushState(Object.assign({}, history.state, { escaner: true, n: nivel() + 1 }), '');
    document.getElementById('escaner').classList.remove('oculto');
    fondoQuieto(document.getElementById('escaner'));
    document.getElementById('escCamara').classList.add('oculto');
    document.getElementById('escControles').classList.add('oculto');
    document.getElementById('escCodigo').value = '';
    if (!camaraDisponible()) {
      // iPhone (Safari) no trae el lector de códigos: se usa el lector Bluetooth o se escribe.
      mensajeEscaner('Este teléfono no lee códigos con la cámara. Escribe el código o usa el lector Bluetooth.');
      try { document.getElementById('escCodigo').focus(); } catch (e) { /* nada */ }
      return;
    }
    mensajeEscaner('Abriendo la cámara…');
    var BD = window.BarcodeDetector;
    Promise.resolve(typeof BD.getSupportedFormats === 'function' ? BD.getSupportedFormats() : FORMATOS_CODIGO).then(function (soportados) {
      var formatos = FORMATOS_CODIGO.filter(function (f) { return soportados.indexOf(f) >= 0; });
      if (!formatos.length) throw new Error('formatos');
      escaner.detector = new BD({ formats: formatos });
      return navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } }, audio: false });
    }).then(function (flujo) {
      if (!escaner.abierto) { flujo.getTracks().forEach(function (t) { t.stop(); }); return; }
      escaner.flujo = flujo;
      var video = document.getElementById('escVideo');
      video.srcObject = flujo;
      document.getElementById('escCamara').classList.remove('oculto');
      mensajeEscaner('Apunta la cámara al código de barras.');
      return Promise.resolve(video.play()).then(function () { prepararZoom(); buscarCodigo(); });
    }).catch(function (e) {
      if (!escaner.abierto) return;
      document.getElementById('escCamara').classList.add('oculto');
      mensajeEscaner(e && e.name === 'NotAllowedError'
        ? 'No hay permiso para usar la cámara. Escribe el código, o da permiso de cámara a esta página en el navegador.'
        : 'No se pudo abrir la cámara. Escribe el código.');
    });
  }

  // ---------- zoom y linterna (v10, como en NODO) ----------
  //
  // Abre en 2x. Si el teléfono da zoom de verdad (la mayoría de los Android), se usa ese; si no, la app
  // recorta el centro de la imagen y lo amplía (en pantalla y para leer el código). La linterna solo sale
  // si el teléfono la permite.

  var ZOOM_INICIO = 2, ZOOM_PASOS = [1, 1.5, 2, 3, 4, 5];

  function pistaVideo() { return escaner.flujo ? escaner.flujo.getVideoTracks()[0] : null; }

  function prepararZoom() {
    var t = pistaVideo();
    var caps = {};
    try { caps = t && typeof t.getCapabilities === 'function' ? t.getCapabilities() || {} : {}; } catch (e) { caps = {}; }
    escaner.zoomReal = caps.zoom && Number(caps.zoom.max) > Number(caps.zoom.min || 1) ? { min: Number(caps.zoom.min) || 1, max: Number(caps.zoom.max) } : null;
    document.getElementById('escControles').classList.remove('oculto');
    var luz = document.getElementById('escLuz');
    luz.classList.toggle('oculto', !caps.torch);
    luz.setAttribute('aria-pressed', 'false');
    aplicarZoom(ZOOM_INICIO);
  }

  function maxZoom() { return escaner.zoomReal ? Math.min(escaner.zoomReal.max, 10) : 4; }
  function minZoom() { return escaner.zoomReal ? Math.max(1, escaner.zoomReal.min) : 1; }

  function aplicarZoom(z) {
    z = Math.max(minZoom(), Math.min(maxZoom(), z));
    escaner.zoom = z;
    var video = document.getElementById('escVideo');
    var t = pistaVideo();
    if (escaner.zoomReal && t && typeof t.applyConstraints === 'function') {
      video.style.transform = '';
      t.applyConstraints({ advanced: [{ zoom: z }] }).catch(function () {
        // El teléfono dijo que tenía zoom pero no lo aceptó: se recorta la imagen.
        escaner.zoomReal = null; aplicarZoom(z);
      });
    } else {
      video.style.transform = z > 1 ? 'scale(' + z + ')' : '';
    }
    var txt = (Math.round(z * 10) / 10) + 'x';
    document.getElementById('escZoom').textContent = txt;
    document.getElementById('escMenos').disabled = z <= minZoom() + 0.01;
    document.getElementById('escMas').disabled = z >= maxZoom() - 0.01;
  }

  function pasoZoom(dir) {
    var z = escaner.zoom;
    var pasos = ZOOM_PASOS.filter(function (x) { return x >= minZoom() - 0.01 && x <= maxZoom() + 0.01; });
    var sig = dir > 0 ? pasos.filter(function (x) { return x > z + 0.01; })[0] : pasos.filter(function (x) { return x < z - 0.01; }).pop();
    if (sig !== undefined) aplicarZoom(sig);
  }

  function cambiarLuz() {
    var t = pistaVideo();
    if (!t || typeof t.applyConstraints !== 'function') return;
    var on = !escaner.luz;
    t.applyConstraints({ advanced: [{ torch: on }] }).then(function () {
      escaner.luz = on;
      document.getElementById('escLuz').setAttribute('aria-pressed', String(on));
    }).catch(function () { avisar('Este teléfono no deja prender la linterna desde la app.', true); document.getElementById('escLuz').classList.add('oculto'); });
  }

  /** Lo que se le da al lector: el video completo, o con zoom recortado, solo el centro ampliado. */
  function imagenParaLeer(video) {
    if (escaner.zoomReal || escaner.zoom <= 1.01 || !video.videoWidth) return video;
    var z = escaner.zoom, w = Math.round(video.videoWidth / z), h = Math.round(video.videoHeight / z);
    var c = escaner.lienzo || (escaner.lienzo = document.createElement('canvas'));
    if (c.width !== w) c.width = w;
    if (c.height !== h) c.height = h;
    var ctx = c.getContext('2d');
    if (!ctx) return video;
    ctx.drawImage(video, Math.round((video.videoWidth - w) / 2), Math.round((video.videoHeight - h) / 2), w, h, 0, 0, w, h);
    return c;
  }

  function buscarCodigo() {
    if (!escaner.abierto || !escaner.detector) return;
    var video = document.getElementById('escVideo');
    function otraVez() { if (escaner.abierto) escaner.reloj = setTimeout(buscarCodigo, 200); }
    if (video.readyState < 2) return otraVez();
    var img;
    try { img = imagenParaLeer(video); } catch (e) { img = video; }
    escaner.detector.detect(img).then(function (r) {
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
    if (escaner.luz) { try { pistaVideo().applyConstraints({ advanced: [{ torch: false }] }); } catch (e) { /* nada */ } }
    if (escaner.flujo) escaner.flujo.getTracks().forEach(function (t) { t.stop(); });
    escaner.flujo = null; escaner.detector = null; escaner.alLeer = null; escaner.luz = false;
    var video = document.getElementById('escVideo');
    video.style.transform = '';
    if (video.srcObject) { try { video.pause(); } catch (e) {} video.srcObject = null; }
    document.getElementById('escaner').classList.add('oculto');
    fondoQuieto(ventanaActual ? ventanaActual.el : null);
    document.getElementById('escControles').classList.add('oculto');
    if (regresar && history.state && history.state.escaner) {
      volverSilencioso(despues);
    } else if (despues) {
      despues();
    }
  }

  function prepararEscaner() {
    document.getElementById('escCerrar').onclick = function () { cerrarEscaner(true); };
    document.getElementById('escMenos').onclick = function () { pasoZoom(-1); };
    document.getElementById('escMas').onclick = function () { pasoZoom(1); };
    document.getElementById('escLuz').onclick = cambiarLuz;
    // Lector Bluetooth sin tocar ninguna caja: teclas muy seguidas que terminan en Enter = un código.
    var lector = { txt: '', t: 0 };
    document.addEventListener('keydown', function (ev) {
      var a = ev.target;
      if (!estado.listo || escaner.abierto || ventanaActual || ev.ctrlKey || ev.metaKey || ev.altKey) return;
      if (a && (/^(INPUT|SELECT|TEXTAREA)$/.test(a.tagName) || a.isContentEditable)) return;
      var ahora = Date.now();
      if (ahora - lector.t > 80) lector.txt = '';
      lector.t = ahora;
      if (ev.key === 'Enter') {
        var v = lector.txt; lector.txt = '';
        if (v.length >= 6 && estado.alLector && esCodigoLeido(v)) { ev.preventDefault(); estado.alLector(v); }
        return;
      }
      if (ev.key && ev.key.length === 1) lector.txt += ev.key;
    });
    // v12 (computadora): Esc cierra el escáner o la ventana abierta (con cambios, pregunta como siempre).
    document.addEventListener('keydown', function (ev) {
      if (ev.key !== 'Escape' && ev.key !== 'Esc') return;
      if (escaner.abierto) { ev.preventDefault(); cerrarEscaner(true); return; }
      if (!ventanaActual) return;
      ev.preventDefault();
      var preg = document.getElementById('ventanaPregunta');
      if (preg && !preg.classList.contains('oculto')) preg.classList.add('oculto');
      else pedirCerrar(false);
    });
    // v12: si la ventana cruza el ancho de computadora (se agranda o se achica), Productos se vuelve a dibujar en tabla o en tarjetas.
    try {
      var mq = window.matchMedia ? window.matchMedia(ANCHO_ESCRITORIO) : null;
      var alCambiarAncho = function () {
        if (!estado.listo || estado.vista !== 'productos' || ventanaActual || escaner.abierto || escribiendo()) return;
        mostrar(history.state);
      };
      if (mq && mq.addEventListener) mq.addEventListener('change', alCambiarAncho);
      else if (mq && mq.addListener) mq.addListener(alCambiarAncho);
    } catch (e) { /* sin matchMedia: se queda como teléfono */ }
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
  var yendoInicio = false; // se pidió ir al inicio y el teléfono todavía no regresa

  function nivel() { var st = history.state; return st && typeof st.n === 'number' ? st.n : 0; }

  /** v10: las pantallas viejas (Existencias y Catálogo) ahora viven en Productos. */
  function normalizarSt(st) {
    if (!st || !st.p) return null;
    if (st.p === 'existencias') return Object.assign({}, st, { p: 'productos', modo: 'lotes' });
    if (st.p === 'catalogo') return Object.assign({}, st, { p: 'productos', modo: '' });
    if (st.p === 'ventas' && st.sub === 'clientes') { st = Object.assign({}, st, { p: 'clientes' }); delete st.sub; return st; } // v17: sección propia
    if (st.p === 'ventas' && (st.sub === 'facturar' || st.sub === 'mes')) return Object.assign({}, st, { p: 'facturacion' });
    return st;
  }

  /** v15: en el teléfono, el apartado activo de la franja azul siempre queda a la vista. */
  function verTramoActivo() {
    var a = $vista.querySelector('.ve-secciones .activo, .fa-secciones .activo, .modos .activo, .tb-tabs .activo'), c = a && a.parentNode;
    if (c && c.scrollWidth > c.clientWidth) c.scrollLeft = Math.max(0, a.offsetLeft - c.offsetLeft - (c.clientWidth - a.offsetWidth) / 2);
  }
  function mostrar(st) {
    pintarPantalla(st); verTramoActivo();
    if (subir) { subir = false; alTope(); setTimeout(alTope, 60); } // otra vez: al regresar al inicio, el navegador repone la altura vieja
  }
  /** Al abrir otra sección se ve desde arriba; con Atrás se queda donde estabas. */
  var subir = false;
  function alTope() { window.scrollTo(0, 0); }
  function pintarPantalla(st) {
    st = normalizarSt(st) || Object.assign({}, stInicio(), { n: 0 });
    // v14: la vista sencilla es solo del teléfono (si se gira o se agranda la pantalla, sigue la normal).
    if (/^(facil|fventa|fcobrar)$/.test(st.p) && !esFacil()) st = Object.assign({}, st.p === 'fventa' && st.n ? { p: 'ventas', sub: 'vender' } : stInicio(), { n: st.n || 0 });
    // Si cambiaron los botones, el inicio (nivel 0) es el primero de la barra nueva.
    if (!st.n && estado.usuario && !esInicio(st)) { st = Object.assign({}, stInicio(), { n: 0 }); try { history.replaceState(st, ''); } catch (e) { /* nada */ } }
    cerrarVentanaUI();
    if (!esDeVender(st)) borradorAlSalir(true);
    estado.vista = st.p;
    $vista.setAttribute('data-p', st.p);
    $vista.setAttribute('data-ancho', anchoDeVista(st));
    estado.gen++;
    estado.tocado = false;
    estado.repintar = null;
    estado.alLector = null;
    estado.alSoltar = null;
    estado.alPaso = null;
    pintarFacil(st);
    marcarBarra(st);
    ponerColor(st);
    dibujar(st);
    ponerIcono(st);
    recordarSeccion(st);
  }

  // v17: al recargar se regresa a la sección donde estabas (cada persona la suya, en este teléfono).
  // Después de un rato cerrada, abre en su inicio. No se guardan búsquedas ni nombres.
  var SECCION_MS = 60 * 60000;
  var volverASeccion = false; // solo al cargar la página, no al entrar con PIN ni al usar "Ver como"
  function claveSeccion() { return 'jea_seccion:' + estado.usuario.id + ':' + rolEf(); }
  function recordarSeccion(st) {
    if (!estado.usuario || !estado.listo) return;
    var antes = leer(claveSeccion()) || {}, g = antes.st;
    if (st && st.p === 'facil') g = null;
    if (st && DESTINOS.some(function (d) { return mismoDestino(d.st, st); })) {
      g = {};
      ['p', 'sub', 'modo', 'tramo', 'f', 'partes'].forEach(function (k) { if (st[k] !== undefined && st[k] !== null && st[k] !== '') g[k] = st[k]; });
    }
    escribir(claveSeccion(), { st: g || null, t: Date.now() });
  }
  function alOcultar() { if (estado.usuario && estado.listo) recordarSeccion(ventanaActual || escaner.abierto ? null : history.state); }
  ['input', 'change'].forEach(function (t) { $vista.addEventListener(t, function () { estado.tocado = true; }, true); });
  window.addEventListener('pagehide', alOcultar);
  document.addEventListener('visibilitychange', function () { if (document.hidden) alOcultar(); });
  /** ¿Se puede volver a donde estaba? { st } con la sección guardada (o null), si todavía es reciente. */
  function seccionGuardada() {
    var x = volverASeccion ? leer(claveSeccion()) : null;
    volverASeccion = false;
    if (!x || !(Date.now() - x.t < SECCION_MS) || x.t > Date.now() + 60000) return null;
    return { st: x.st && permitida(x.st) ? x.st : null };
  }
  /** Lo que su perfil ya no puede ver no se vuelve a abrir. */
  function permitida(st) {
    var d = DESTINOS.filter(function (y) { return mismoDestino(y.st, normalizarSt(st)); });
    return !d.length || d.some(function (y) { return y.ver(); });
  }
  function dibujar(st) {
    if (st.p === 'historial') return verHistorial(st.lote);
    ({ productos: vistaProductos, almacenes: vistaAlmacenes, almacen: vistaAlmacen, mover: vistaMover, conteo: vistaConteo, entradas: vistaEntradas,
      revisar: vistaRevisar, ajustes: vistaAjustes, usuarios: vistaUsuarios, ventas: vistaVentas, mas: vistaMas,
      // v11
      clientes: vistaClientes, cobranza: vistaCobranza, proveedores: vistaProveedores, // v17
      facturacion: vistaFacturacion, surtir: vistaSurtir, descargar: vistaDescargar, recibir: vistaRecibir, pedidosprov: vistaPedidosProveedor,
      // v14
      inicio: vistaInicio, facil: vistaFacil, fventa: vistaFacilVenta, fcobrar: vistaFacilCobrar, camioneta: vistaCamioneta, importar: vistaImportar }[st.p] || vistaProductos)(st);
  }

  /** Abre una pantalla hija (historial del lote, un almacén, mover desde un almacén…): Atrás regresa a donde estabas. */
  function abrir(st) {
    if (ignorarPop > 0) return trasRegreso(function () { abrir(st); });
    subir = true;
    st.n = nivel() + 1;
    history.pushState(st, '');
    mostrar(st);
  }

  /**
   * Cambia de pestaña (un botón de la barra o de "Más"). Las pestañas no se apilan: Atrás siempre lleva
   * al inicio de tu perfil (el primer botón de tu barra); desde el inicio, Atrás sale.
   * x: id de un botón ('vender', 'mover'…), nombre de pantalla o el estado ({ p, sub, modo }).
   */
  function ir(x) {
    if (ignorarPop > 0) return trasRegreso(function () { ir(x); });
    var st = typeof x === 'string' ? stDe(x) : normalizarSt(x);
    var n = nivel();
    subir = true;
    if (mismoDestino(st, stInicio())) {
      if (n > 0) { navPendiente = null; yendoInicio = true; history.go(-n); return; } // al regresar se ve con sus filtros
      var actual = history.state;
      if (!(actual && mismoDestino(normalizarSt(actual) || {}, st))) { actual = Object.assign({}, st, { n: 0 }); history.replaceState(actual, ''); }
      return mostrar(actual);
    }
    st = Object.assign({}, st, { n: 1 });
    // Tocó otra pestaña mientras regresaba al inicio: se abre en cuanto llegue.
    if (yendoInicio) { navPendiente = function () { history.pushState(st, ''); mostrar(st); }; return; }
    if (n === 0) { history.pushState(st, ''); return mostrar(st); }
    if (n === 1) { history.replaceState(st, ''); return mostrar(st); }
    navPendiente = function () { history.replaceState(st, ''); mostrar(st); };
    history.go(-(n - 1));
  }

  /** Desde una pantalla de detalle, vuelve a la anterior. */
  function regresar(defecto) {
    if (nivel() > 1 || (history.state || {}).p === 'historial') history.back();
    else ir(defecto);
  }

  // ---------- v13: avisos de lo que espera a quien autoriza ----------
  //
  // Con la app abierta se pregunta cada 30 segundos si hay precios por autorizar o transferencias por confirmar.
  // La franja amarilla se queda hasta revisarlos. Sonido, vibración y notificación, solo si la persona los prende.

  var AVISOS_MS = 30000;
  var avisosPrevios = null, relojAvisos = null;
  function recibeAvisos() { return !!estado.usuario && !!estado.token && (puedeP('autoriza_minimo', 'EDITAR') || puedeP('autoriza_costo', 'EDITAR') || puedeP('confirmar_pagos', 'EDITAR')) && puedeP('revisar', 'VER'); }
  /** "Juan quiere vender un controlado" / "… abajo del mínimo". */
  function queAutoriza(x) { return x.controlado ? 'vender un controlado' + (x.nivel === 'COSTO' ? ' abajo del costo' : (x.nivel === 'MINIMO' ? ' abajo del mínimo' : '')) : 'vender abajo del ' + (x.nivel === 'COSTO' ? 'costo' : 'mínimo'); }
  function pintarFranja(a) {
    var f = document.getElementById('franjaAvisos');
    if (!f) return;
    var n = a ? a.autorizaciones.length : 0, t = a ? a.transferencias : 0;
    f.classList.toggle('oculto', !n && !t);
    f.classList.toggle('urgente', !!(a && (n || a.vencidas)));
    if (!n && !t) return;
    f.textContent = [n ? (n === 1 ? a.autorizaciones[0].vendedor + ' espera que autorices ' + (a.autorizaciones[0].controlado ? 'un controlado' : 'un precio') : n + (a.autorizaciones.some(function (x) { return x.controlado; }) ? ' ventas por autorizar' : ' precios por autorizar')) : '',
      t ? t + (t === 1 ? ' transferencia por confirmar' : ' transferencias por confirmar') + (a.vencidas ? ' (' + a.vencidas + (a.vencidas === 1 ? ' pasó' : ' pasaron') + ' del límite)' : '') : ''].filter(Boolean).join(' · ') + ' · Ver';
    f.onclick = function () { abrirSiListo(n ? 'autorizaciones' : 'transferencias'); };
  }
  function abrirSiListo(seccion) { if (!estado.listo) return; if (ventanaActual) return pedirCerrar(false); ir({ p: 'revisar', seccion: seccion }); }
  function pedirAvisos() {
    clearTimeout(relojAvisos);
    relojAvisos = setTimeout(pedirAvisos, AVISOS_MS);
    if (!recibeAvisos()) { avisosPrevios = null; return pintarFranja(null); }
    if ((document.hidden && !leer('jea_avisos')) || estado.sinSenal || !estado.listo) return;
    var quien = quienVe();
    llamar('avisos').then(function (a) {
      if (quien !== quienVe() || !a || !a.autorizaciones) return;
      var ya = avisosPrevios;
      avisosPrevios = { ids: a.autorizaciones.map(function (x) { return x.id; }), t: a.transferencias };
      pintarFranja(a);
      if (!ya) return;
      var nuevas = a.autorizaciones.filter(function (x) { return ya.ids.indexOf(x.id) < 0; });
      if (nuevas.length) alertar(nuevas[0].vendedor + ' pide autorizar ' + (nuevas[0].controlado ? 'un controlado' : 'un precio'), nuevas[0].cliente ? 'Cliente: ' + nuevas[0].cliente : '');
      else if (a.transferencias > ya.t) alertar('Transferencia por confirmar', 'Revisa en el banco si ya llegó.');
      else return;
      if (estado.vista === 'revisar' && estado.repintar && !ventanaActual) estado.repintar();
    }, function () { /* se vuelve a intentar en la siguiente */ });
  }
  /** Suena, vibra y, si la app no está a la vista, sale como notificación (solo si se prendió en Ajustes). */
  function alertar(titulo, texto) {
    avisar(titulo + '.');
    if (!leer('jea_avisos')) return;
    try { if (navigator.vibrate) navigator.vibrate([200, 100, 200]); } catch (e) { /* nada */ }
    try {
      var AC = window.AudioContext || window.webkitAudioContext, ac = alertar.ac || (AC && (alertar.ac = new AC()));
      if (ac) [0, 0.25].forEach(function (t) { var o = ac.createOscillator(), g = ac.createGain(); o.frequency.value = 880; g.gain.value = 0.15; o.connect(g); g.connect(ac.destination); o.start(ac.currentTime + t); o.stop(ac.currentTime + t + 0.15); });
    } catch (e) { /* sin sonido */ }
    try {
      if (document.hidden && window.Notification && Notification.permission === 'granted' && navigator.serviceWorker) navigator.serviceWorker.ready.then(function (r) { return r.showNotification(titulo, { body: texto, icon: 'icono-192.png', tag: 'jea-avisos' }); }).catch(function () {});
    } catch (e) { /* nada */ }
  }

  // ---------- v16: un color por sección ----------
  //
  // Azul: ventas y lo general. Turquesa: mercancía. Violeta: clientes. Marino: facturación.
  // El ámbar es solo para lo que pide atención (y controlados) y el rojo solo para errores y caducados.

  var COLOR_BARRA = { 'c-ven': '#003fbb', 'c-pro': '#066b7d', 'c-cli': '#6b2fb3', 'c-fac': '#002060' };
  var MERCANCIA = { productos: 1, historial: 1, almacenes: 1, almacen: 1, mover: 1, conteo: 1, entradas: 1, surtir: 1, descargar: 1, recibir: 1, pedidosprov: 1, importar: 1, camioneta: 1, proveedores: 1 };
  function colorDe(st) {
    if (!st) return 'c-ven';
    if (st.p === 'facturacion') return 'c-fac';
    if (st.p === 'clientes' || st.p === 'cobranza') return 'c-cli';
    return MERCANCIA[st.p] ? 'c-pro' : 'c-ven';
  }
  function ponerColor(st) {
    var c = colorDe(st);
    Object.keys(COLOR_BARRA).forEach(function (k) { document.body.classList.toggle(k, k === c); });
    var m = document.querySelector('meta[name="theme-color"]');
    if (m) m.setAttribute('content', COLOR_BARRA[c]);
  }
  /** El ícono de la sección junto a su título. */
  function ponerIcono(st) {
    var h = $vista.firstElementChild, d = null;
    if (!h || h.tagName !== 'H2' || h.querySelector('.ic') || esFacil()) return;
    DESTINOS.forEach(function (x) { if (!d && mismoDestino(x.st, st)) d = x; });
    if (!d) DESTINOS.forEach(function (x) { if (!d && x.st.p === st.p) d = x; });
    var i = st.p === 'mas' ? 'mas' : (st.p === 'historial' ? 'lotes' : (st.p === 'productos' ? 'productos' : d && d.ico));
    if (i) h.insertAdjacentHTML('afterbegin', ico(i));
  }

  // ---------- barra de abajo (v10) ----------
  //
  // Como en NODO: 4 botones abajo y lo demás en "Más". El administrador elige los 4 de cada perfil
  // (Usuarios > Botones de cada perfil) y cada quien puede cambiar los suyos ("Más" > Cambiar mis botones).
  // El primer botón es donde abre la app. Cada quien ve solo lo que su perfil permite.

  var DESTINOS = [
    // v14: tablero de Dirección o "Mi día" del vendedor (en la computadora es lo primero que ve).
    { id: 'inicio', get texto() { return rolEf() === 'VENDEDOR' ? 'Mi día' : 'Tablero'; }, ico: 'inicio', c: 'c-ven', g: 10, st: { p: 'inicio' }, ver: function () { return esDir() || (rolEf() === 'VENDEDOR' && !esFacil()); } },
    { id: 'camioneta', texto: 'Mi camioneta', ico: 'camioneta', c: 'c-pro', g: 10, st: { p: 'camioneta' }, ver: function () { return rolEf() === 'VENDEDOR'; } },
    { id: 'vender', texto: 'Vender', ico: 'vender', c: 'c-ven', g: 21, st: { p: 'ventas', sub: 'vender' }, ver: function () { return puedeP('ventas', 'EDITAR'); } },
    { id: 'notas', texto: 'Notas', ico: 'notas', c: 'c-ven', g: 21, st: { p: 'ventas', sub: 'notas' }, ver: function () { return puedeP('ventas', 'VER'); } },
    { id: 'clientes', texto: 'Clientes', ico: 'clientes', c: 'c-cli', g: 41, st: { p: 'clientes' }, ver: function () { return puedeP('clientes', 'VER'); } },
    // v17: lo que deben los clientes, y lo que se debe a los proveedores.
    { id: 'cobranza', texto: 'Cobranza', ico: 'cobranza', c: 'c-cli', g: 41, st: { p: 'cobranza' }, ver: function () { return puedeP('cuentas', 'VER') || puedeP('cobrar', 'EDITAR'); } },
    { id: 'proveedores', texto: 'Proveedores', ico: 'proveedores', c: 'c-pro', g: 31, st: { p: 'proveedores' }, ver: function () { return puedeP('proveedores', 'VER'); } },
    { id: 'pedidos', texto: 'Pedidos', ico: 'pedidos', c: 'c-ven', g: 21, st: { p: 'ventas', sub: 'pedidos' }, ver: function () { return puedeP('pedidos', 'VER'); } },
    { id: 'facturar', texto: 'Por facturar', ico: 'facturar', c: 'c-fac', g: 51, st: { p: 'facturacion', sub: 'facturar' }, ver: function () { return puedeP('facturar', 'VER'); } },
    // v11: Facturación aparte de Ventas (Por facturar y Cierre de mes), solo para quien factura.
    { id: 'facturacion', texto: 'Facturación', ico: 'facturacion', c: 'c-fac', g: 51, st: { p: 'facturacion' }, ver: function () { return puedeP('facturar', 'VER'); } },
    { id: 'mes', texto: 'Cierre de mes', ico: 'mes', c: 'c-fac', g: 51, st: { p: 'facturacion', sub: 'mes' }, ver: function () { return puedeP('facturar', 'VER'); } },
    { id: 'ruta', texto: 'Cierre de ruta', ico: 'ruta', c: 'c-ven', g: 21, st: { p: 'ventas', sub: 'ruta' }, ver: function () { return puedeP('cierre_ruta', 'VER') || !!miCamioneta(); } },
    { id: 'ventas', texto: 'Ventas', ico: 'ventas', c: 'c-ven', g: 21, st: { p: 'ventas' }, ver: function () { return seccionesVentas().length > 0; } },
    { id: 'productos', texto: 'Productos', ico: 'productos', c: 'c-pro', g: 31, st: { p: 'productos' }, ver: function () { return true; } },
    { id: 'lotes', texto: 'Caducidades', ico: 'lotes', c: 'c-pro', g: 31, st: { p: 'productos', modo: 'lotes' }, ver: function () { return true; } },
    { id: 'almacenes', texto: 'Almacenes', ico: 'almacenes', c: 'c-pro', g: 31, st: { p: 'almacenes' }, ver: function () { return puedeP('almacenes', 'VER') || puedeP('mover', 'EDITAR') || puedeP('contar', 'EDITAR') || puedeP('entradas', 'EDITAR'); } },
    { id: 'comprar', texto: 'Pedir a proveedor', ico: 'comprar', c: 'c-pro', g: 31, st: { p: 'pedidosprov' }, ver: function () { return puedeP('pedir_proveedor', 'EDITAR'); } },
    { id: 'mover', texto: 'Mover', ico: 'mover', c: 'c-pro', g: 31, st: { p: 'mover' }, ver: function () { return puedeP('mover', 'EDITAR'); } },
    { id: 'entradas', texto: 'Entradas', ico: 'entradas', c: 'c-pro', g: 31, st: { p: 'entradas' }, ver: function () { return puedeP('entradas', 'EDITAR'); } },
    { id: 'conteo', texto: 'Conteo', ico: 'conteo', c: 'c-pro', g: 31, st: { p: 'conteo' }, ver: function () { return puedeP('contar', 'EDITAR'); } },
    { id: 'revisar', texto: 'Revisar', ico: 'revisar', c: 'c-ven', g: 61, st: { p: 'revisar' }, ver: function () { return puedeP('revisar', 'VER'); } },
    // v16: usuarios, permisos, botones de cada perfil, conectar un teléfono y accesos (antes, regados en Ajustes).
    { id: 'usuarios', texto: 'Usuarios', ico: 'usuarios', c: 'c-ven', g: 61, st: { p: 'usuarios' }, ver: function () { return esDir() || puedeP('usuarios', 'VER'); } },
    { id: 'ajustes', texto: 'Ajustes', ico: 'ajustes', c: 'c-ven', g: 61, st: { p: 'ajustes' }, ver: function () { return true; } }
  ];
  // Los de siempre de cada perfil, mientras el administrador no elija otros.
  var BARRA_INICIO = {
    VENDEDOR: ['vender', 'clientes', 'productos', 'notas'],
    ALMACEN: ['almacenes', 'productos', 'entradas', 'conteo'],
    ADMINISTRATIVO: ['ventas', 'clientes', 'productos', 'facturar'],
    ADMIN: ['ventas', 'productos', 'almacenes', 'revisar'],
    DIRECCION: ['inicio', 'comprar', 'ruta', 'almacenes'],
    FACTURACION: ['facturar', 'notas', 'mes', 'clientes']
  };
  var ORDEN_RELLENO = ['ventas', 'vender', 'productos', 'almacenes', 'clientes', 'notas', 'facturacion', 'revisar', 'ajustes'];

  function destinoPorId(id) { return DESTINOS.filter(function (d) { return d.id === id; })[0] || null; }
  function stDe(x) {
    var d = destinoPorId(x);
    if (d) return Object.assign({}, d.st);
    return normalizarSt({ p: x });
  }
  function mismoDestino(a, b) {
    a = a || {}; b = b || {};
    if (a.p !== b.p) return false;
    if (a.p === 'ventas' || a.p === 'facturacion') return (a.sub || '') === (b.sub || '');
    if (a.p === 'productos') return (a.modo || '') === (b.modo || '');
    return true;
  }
  /** ¿Es la pantalla de inicio (aunque se hayan cambiado sus apartados)? */
  function esInicio(st) {
    var ini = stInicio();
    if (!st || st.p !== ini.p) return false;
    if (ini.p === 'ventas' || ini.p === 'facturacion') return true; // los apartados se cambian ahí mismo
    return true; // Productos: cambiar entre "Productos y precios" y "Caducidades" se hace ahí mismo
  }
  function lista(v) { return String(v || '').split(',').map(function (x) { return x.trim(); }).filter(Boolean); }

  /** Los 4 botones de esta persona: los suyos, o los de su perfil, o los de siempre; sin lo que no puede usar. */
  function miBarra() {
    var rol = rolEf();
    var perfil = (estado.barrasPerfil || {})[rol] || [];
    var propios = estado.verComo ? [] : lista(estado.miBarra);
    var base = propios.length ? propios : (perfil.length ? perfil : (BARRA_INICIO[rol] || BARRA_INICIO.ADMIN));
    // v14: en la computadora, el vendedor abre en "Mi día" (llega a cerrar su ruta).
    if (rol === 'VENDEDOR' && !propios.length && esEscritorio()) base = ['inicio'].concat(base);
    var r = [];
    base.concat(BARRA_INICIO[rol] || [], ORDEN_RELLENO).forEach(function (id) {
      var d = destinoPorId(id);
      if (r.length < 4 && d && r.indexOf(id) < 0 && d.ver()) r.push(id);
    });
    return r;
  }

  /** Donde abre la app: el primer botón de la barra. */
  function stInicio() {
    if (estado.usuario && esFacil()) return { p: 'facil' };
    var b = estado.usuario ? miBarra() : [];
    return b.length ? stDe(b[0]) : { p: 'productos' };
  }

  // v16: en la computadora el menú va por secciones (el orden y los títulos los acomoda el estilo; aquí solo se dice a cuál va cada uno).
  var GRUPOS_MENU = [[20, 21, 'Ventas', 'c-ven'], [30, 31, 'Mercancía', 'c-pro'], [40, 41, 'Clientes', 'c-cli'], [50, 51, 'Facturación', 'c-fac'], [60, 61, 'Lo demás', 'c-ven']];
  // Lo que se abre desde adentro de otro botón.
  var ADENTRO = { ventas: ['vender', 'notas', 'pedidos', 'ruta'], productos: ['lotes'], lotes: ['productos'], almacenes: ['mover', 'entradas', 'conteo'],
    facturacion: ['facturar', 'mes'], facturar: ['facturacion', 'mes'], mes: ['facturacion', 'facturar'] };

  /**
   * v16: lo que va en "Más": solo lo que no se abre desde los botones de abajo. Si alguien quita Ventas o Almacenes de su barra,
   * sus partes vuelven a salir aquí. "Ventas" nunca sale junto a sus partes, ni Facturación.
   */
  function destinosMas() {
    var barra = esFacil() ? ['clientes', 'camioneta'] : miBarra(), se = esFacil() ? { cobranza: true } : {}; // en la vista sencilla, "Cobrar" ya está en el inicio
    barra.forEach(function (b) { se[b] = true; (ADENTRO[b] || []).forEach(function (x) { se[x] = true; }); });
    return DESTINOS.filter(function (d) { return !se[d.id] && d.id !== 'ventas' && d.id !== 'facturar' && d.id !== 'mes' && d.ver(); });
  }

  function pintarBarra() {
    var menu = document.getElementById('menu');
    if (!menu || !estado.usuario) return;
    var barra = miBarra();
    var otros = DESTINOS.filter(function (d) { return barra.indexOf(d.id) < 0 && d.ver(); });
    function boton(d, oculto) {
      return '<button type="button" class="' + d.c + ' o-' + d.g + (!oculto && (d.id === 'ventas' || d.id === 'facturacion') && barra.indexOf(d.id) < 0 ? ' de-grupo' : '') + (oculto ? ' oculto' : '') + '" data-destino="' + d.id + '" data-vista="' + esc(d.st.p === 'productos' && d.st.modo === 'lotes' ? 'existencias' : d.st.p) + '"' + (oculto ? ' tabindex="-1" aria-hidden="true"' : '') + '>' +
        '<span class="ico" aria-hidden="true">' + ico(d.ico) + '</span><span class="txt">' + esc(d.texto) + '</span></button>';
    }
    var sinPermiso = DESTINOS.filter(function (d) { return barra.indexOf(d.id) < 0 && !d.ver(); });
    menu.innerHTML = barra.map(function (id) { return boton(destinoPorId(id)); }).join('') +
      // Lo que no está en la barra (se usa desde "Más") va escondido; lo que el perfil no puede usar, marcado como oculto.
      '<span class="menu-otros">' + otros.map(function (d) { return boton(d); }).join('') + sinPermiso.map(function (d) { return boton(d, true); }).join('') +
      GRUPOS_MENU.filter(function (g) { return DESTINOS.some(function (d) { return d.g === g[1] && d.ver(); }); }).map(function (g) { return '<span class="grupo-menu ' + g[3] + ' o-' + g[0] + '">' + g[2] + '</span>'; }).join('') + '</span>' +
      '<button type="button" class="c-ven o-61" data-vista="mas" id="menuMas"><span class="ico" aria-hidden="true">' + ico('mas') + '</span><span class="txt">Más</span></button>';
    Array.prototype.forEach.call(menu.querySelectorAll('button'), function (b) {
      b.onclick = function () { if (estado.listo) ir(b.dataset.destino || b.dataset.vista); };
    });
    marcarBarra(history.state && history.state.p ? normalizarSt(history.state) : null);
    pintarRevisar();
  }

  /** Cuántos pendientes hay en Revisar (v17: desde lo guardado, sin tener que entrar primero). */
  function pintarRevisar() {
    var b = document.querySelector('#menu button[data-vista=revisar], #menu button[data-destino=revisar]');
    if (b) (b.querySelector('.txt') || b).textContent = estado.revisarTotal ? 'Revisar (' + estado.revisarTotal + ')' : 'Revisar';
  }

  /** Marca el botón de la pantalla actual (o "Más" si no está en la barra). */
  function marcarBarra(st) {
    var menu = document.getElementById('menu');
    if (!menu) return;
    var botones = Array.prototype.slice.call(menu.querySelectorAll('button[data-destino]:not(.oculto)')).filter(function (b) { return !b.closest || !b.closest('.menu-otros'); });
    var activo = null, escondido = null;
    if (st) Array.prototype.forEach.call(menu.querySelectorAll('.menu-otros button[data-destino]:not(.oculto)'), function (b) {
      if (!escondido && mismoDestino(destinoPorId(b.dataset.destino).st, st)) escondido = b;
    });
    if (st) {
      var padre = { historial: { p: 'productos' }, almacen: { p: 'almacenes' }, surtir: { p: 'almacenes' }, descargar: { p: 'almacenes' }, recibir: { p: 'almacenes' }, pedidosprov: { p: 'productos' }, importar: { p: 'ajustes' } }[st.p];
      botones.forEach(function (b) { if (!activo && mismoDestino(destinoPorId(b.dataset.destino).st, st)) activo = b; });
      if (!activo && st.p === 'ventas') botones.forEach(function (b) { if (!activo && b.dataset.destino === 'ventas') activo = b; });
      if (!activo && st.p === 'facturacion') botones.forEach(function (b) { if (!activo && (b.dataset.destino === 'facturacion' || b.dataset.destino === 'facturar')) activo = b; });
      if (!activo && (st.p === 'mover' || st.p === 'entradas' || st.p === 'conteo') && st.ub) padre = { p: 'almacenes' };
      if (!activo && padre) botones.forEach(function (b) { if (!activo && mismoDestino(destinoPorId(b.dataset.destino).st, padre)) activo = b; });
      if (!activo && st.p !== 'historial') activo = document.getElementById('menuMas');
    }
    // v12: en computadora lo de "Más" también está en el menú: ahí se marca ese botón y no "Más".
    var mm = document.getElementById('menuMas');
    if (mm) mm.classList.toggle('por-otro', !!(escondido && activo === mm));
    Array.prototype.forEach.call(menu.querySelectorAll('button'), function (b) {
      b.classList.toggle('activo', b === activo || b === escondido);
      // v13: en computadora se ve el botón de esta pantalla: no se marca además "Ventas".
      if (b !== mm) b.classList.toggle('por-otro', !!(escondido && b === activo && b !== escondido));
      if (b === activo) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
    });
  }

  /** "Más": lo que no está en la barra, y cambiar mis botones. */
  function vistaMas() {
    var facil = esFacil();
    $vista.innerHTML = '<h2>Más</h2><div class="mas-lista">' + destinosMas().map(function (d) {
      return '<button type="button" class="mas-item ' + d.c + '" data-destino="' + d.id + '"><span class="ico" aria-hidden="true">' + ico(d.ico) + '</span>' + esc(d.texto) + '</button>';
    }).join('') + '</div>' + (facil ? '' :
      '<div class="panel"><h3>Mis botones de abajo</h3><p class="sub">Elige los 4 botones que ves abajo. El primero es donde abre la app.</p>' +
      (estado.verComo ? '<p class="sub">Estás viendo la app como otro perfil: ves sus botones. Para cambiarlos usa Usuarios &gt; Botones de cada perfil.</p>'
        : '<button type="button" class="btn sec" id="masBarra">Cambiar mis botones</button>') + '</div>');
    Array.prototype.forEach.call(document.querySelectorAll('.mas-item'), function (b) { b.onclick = function () { ir(b.dataset.destino); }; });
    var mb = document.getElementById('masBarra');
    if (mb) mb.onclick = function () { editarBarra(null); };
  }

  /** Ventana para elegir 4 botones. rol null = los míos; un rol = los de ese perfil (administrador). */
  function editarBarra(rol, alGuardar) {
    var actual = rol ? (((estado.barrasPerfil || {})[rol] || []).length ? estado.barrasPerfil[rol] : BARRA_INICIO[rol]) : miBarra();
    // Para mí, solo lo que puedo usar; para un perfil, todo (la app esconde lo que ese perfil no puede usar).
    var opcionesD = DESTINOS.filter(function (d) { return rol ? true : d.ver(); });
    function sel(i) {
      return '<label for="brB' + i + '">' + (i === 0 ? 'Botón 1 (donde abre la app)' : 'Botón ' + (i + 1)) + '</label><select id="brB' + i + '">' +
        (i ? '<option value="">(ninguno)</option>' : '') + opcionesD.map(function (d) {
          return '<option value="' + d.id + '"' + (actual[i] === d.id ? ' selected' : '') + '>' + esc(d.texto) + '</option>';
        }).join('') + '</select>';
    }
    var cuerpo = ventana({
      titulo: rol ? 'Botones de ' + (NOMBRE_ROL[rol] || rol) : 'Mis botones de abajo',
      html: '<form id="fBarra"><p class="sub">' + (rol ? 'Con estos 4 arranca cada persona de este perfil. Cada quien puede cambiar los suyos. Si el perfil no tiene permiso para uno, no le sale y se pone otro.'
        : 'Lo demás queda en "Más".') + '</p>' + [0, 1, 2, 3].map(sel).join('') +
        '<div class="fila botones"><button type="button" class="btn sec" id="brSiempre">' + (rol ? 'Volver a los de inicio' : 'Volver a los de siempre') + '</button>' +
        '<button type="submit" class="btn">Guardar</button></div></form>',
      hayCambios: function () { return false; }
    });
    function guardar(botones) {
      var b = cuerpo.querySelector('button[type=submit]'); enviando(b, true);
      var pedido = rol ? llamar('guardarBarraPerfil', { rol: rol, botones: botones.join(',') }) : llamar('guardarMiBarra', { botones: botones.join(',') });
      pedido.then(function (r) {
        if (rol) estado.barrasPerfil = r.barras_perfil || estado.barrasPerfil;
        else estado.miBarra = r.mi_barra || '';
        recordarBarra();
        avisar(botones.length ? 'Botones guardados.' : 'Listo: volviste a los botones de siempre.');
        pintarBarra();
        cerrarVentana(false, alGuardar);
      }).catch(function (e) { enviando(b, false); avisarError(e); });
    }
    document.getElementById('brSiempre').onclick = function () { guardar([]); };
    cuerpo.querySelector('#fBarra').onsubmit = function (ev) {
      ev.preventDefault();
      var botones = [0, 1, 2, 3].map(function (i) { return document.getElementById('brB' + i).value; }).filter(Boolean);
      if (botones.some(function (x, i) { return botones.indexOf(x) !== i; })) return avisar('Un botón está repetido.', true);
      guardar(botones);
    };
  }

  /** Lo de la barra se guarda con lo demás de datosBase (para abrir igual sin señal). */
  function recordarBarra() {
    var g = leer(claveCache('datosBase', {}));
    if (g && g.data) { g.data.mi_barra = estado.miBarra || ''; g.data.barras_perfil = estado.barrasPerfil || {}; escribir(claveCache('datosBase', {}), g); }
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
      if (!ignorarPop && trasPop.length) soltarTrasPop();
      return;
    }
    yendoInicio = false;
    if (escaner.abierto) { cerrarEscaner(false); return; }
    if (ventanaActual) { pedirCerrar(true); return; }
    if (navPendiente) { var f = navPendiente; navPendiente = null; f(); return; }
    if (!estado.listo) return;
    // v17: Atrás entre los pasos de Vender no vuelve a dibujar la pantalla.
    if (estado.alPaso && ev.state && ev.state.p === 'ventas' && (ev.state.sub || '') === estado.alPaso.sub) { estado.alPaso(Number(ev.state.paso) || 1); return; }
    mostrar(ev.state);
  });

  // ---------- ventanas (editar sin salir de la pantalla) ----------
  //
  // No ocupan toda la pantalla. Se cierran con Cancelar, con la X, tocando afuera
  // o con Atrás; si hay cambios sin guardar, primero pregunta "¿Descartar cambios?".

  var ventanaActual = null;

  /**
   * op: { titulo, html, hayCambios(): bool, alDescartar(), alCerrar(), color (c-ven, c-pro, c-cli, c-fac), clase }.
   * Devuelve el elemento del cuerpo para conectar el formulario.
   */
  function ventana(op) {
    cerrarVentanaUI();
    var cont = document.createElement('div');
    cont.className = 'ventana' + (op.clase ? ' ' + op.clase : '') + (op.color ? ' ' + op.color : '');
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
    fondoQuieto(cont);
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

  /** v13: con algo encima (ventana, escáner), la pantalla de atrás no se mueve. */
  function fondoQuieto(el) {
    document.documentElement.classList.toggle('con-encima', !!el || !document.getElementById('escaner').classList.contains('oculto'));
    if (!el || el._quieto) return;
    el._quieto = true;
    var y0 = 0;
    el.addEventListener('touchstart', function (ev) { if (ev.touches.length === 1) y0 = ev.touches[0].clientY; }, { passive: true });
    el.addEventListener('touchmove', function (ev) {
      if (ev.touches.length !== 1) return;
      var dy = ev.touches[0].clientY - y0, x = ev.target;
      // Se deja mover solo lo que de verdad se puede desplazar en esa dirección.
      while (x && x !== el.parentNode && x.nodeType === 1) {
        if (x.type === 'range') return;
        if (x.scrollHeight > x.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(x).overflowY) && (dy > 0 ? x.scrollTop > 0 : x.scrollTop + x.clientHeight < x.scrollHeight - 1)) return;
        if (x.scrollWidth > x.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(x).overflowX)) return;
        x = x.parentNode;
      }
      if (ev.cancelable) ev.preventDefault();
    }, { passive: false });
  }

  // ---------- v13: fechas día/mes/año ----------
  //
  // El campo de fecha del navegador se ve según el idioma del teléfono (en inglés sale mes/día). Aquí cada campo de
  // fecha se muestra siempre como dd/mm/aaaa, con su calendario. El campo original sigue ahí, escondido, y guarda
  // AAAA-MM-DD como siempre: el resto de la app no cambia. Lo mismo con los de mes.

  var MESES_LARGO = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
  function dos(n) { return ('0' + n).slice(-2); }
  /** '5/1/27', '05-01-2027', '05012027' → '2027-01-05' ('' si no es una fecha que exista). */
  function isoDeTexto(t) {
    t = String(t || '').trim();
    var m = /^(\d{1,2})[\/\-. ](\d{1,2})[\/\-. ](\d{4}|\d{2})$/.exec(t) || /^(\d{2})(\d{2})(\d{4})$/.exec(t);
    if (!m) return '';
    var a = Number(m[3]) < 100 ? 2000 + Number(m[3]) : Number(m[3]), me = Number(m[2]), d = Number(m[1]);
    var f = new Date(Date.UTC(a, me - 1, d));
    return a >= 2000 && a <= 2100 && f.getUTCMonth() === me - 1 && f.getUTCDate() === d ? a + '-' + dos(me) + '-' + dos(d) : '';
  }

  /** Vigila el valor del campo escondido, también cuando lo cambia la app. */
  function vigilarValor(el, alCambiar) {
    var base = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
    Object.defineProperty(el, 'value', { configurable: true, get: function () { return base.get.call(el); }, set: function (v) { base.set.call(el, v); alCambiar(); } });
  }
  function cambioEn(el, valor) {
    if (el.value === valor) return;
    el.value = valor;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }
  /** La etiqueta apunta al campo que se ve. */
  function pasarEtiqueta(el, visible) {
    var l = el.id ? document.querySelector('label[for="' + el.id + '"]') : null;
    if (!l && el.previousElementSibling && el.previousElementSibling.tagName === 'LABEL') l = el.previousElementSibling;
    if (l) { visible.id = (el.id || 'f' + (++pasarEtiqueta.n)) + '_txt'; l.setAttribute('for', visible.id); }
    else visible.setAttribute('aria-label', el.getAttribute('aria-label') || 'Fecha');
  }
  pasarEtiqueta.n = 0;

  function campoFecha(el) {
    if (el._dma) return;
    el._dma = true;
    var caja = document.createElement('span');
    caja.className = 'fecha-campo';
    caja.innerHTML = '<input type="text" class="fecha-txt" inputmode="numeric" placeholder="dd/mm/aaaa" maxlength="10" autocomplete="off"><button type="button" class="fecha-cal" aria-label="Abrir calendario"><svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="currentColor" d="M19 4h-1V2h-2v2H8V2H6v2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2zm0 16H5V9h14v11z"/></svg></button>';
    var txt = caja.firstChild, bot = caja.lastChild, cal = null;
    if (el.required) { txt.required = true; el.required = false; }
    txt.disabled = bot.disabled = el.disabled;
    el.classList.add('oculto');
    pasarEtiqueta(el, txt);
    el.parentNode.insertBefore(caja, el);
    function mostrarla() { if (document.activeElement !== txt || isoDeTexto(txt.value) !== el.value) txt.value = fechaDMA(el.value); txt.setCustomValidity(''); }
    vigilarValor(el, mostrarla);
    mostrarla();
    if (el.form) el.form.addEventListener('reset', function () { setTimeout(mostrarla, 0); });
    txt.addEventListener('input', function (ev) {
      ev.stopPropagation();
      // Las diagonales se ponen solas al escribir los números.
      var solo = txt.value.replace(/\D/g, '');
      if (!/[^\d\/]/.test(txt.value) && ev.inputType !== 'deleteContentBackward' && txt.selectionStart === txt.value.length && !/\/\d?\/|^\d\//.test(txt.value)) txt.value = solo.length > 4 ? solo.slice(0, 2) + '/' + solo.slice(2, 4) + '/' + solo.slice(4, 8) : (solo.length > 2 ? solo.slice(0, 2) + '/' + solo.slice(2) : solo);
      txt.setCustomValidity('');
      var iso = /\d{4}$/.test(txt.value) ? isoDeTexto(txt.value) : '';
      if (iso) cambioEn(el, iso);
    });
    txt.addEventListener('change', function (ev) {
      ev.stopPropagation();
      if (!txt.value.trim()) { txt.setCustomValidity(''); return cambioEn(el, ''); }
      var iso = isoDeTexto(txt.value);
      if (iso) { txt.value = fechaDMA(iso); txt.setCustomValidity(''); return cambioEn(el, iso); }
      txt.setCustomValidity('Escribe la fecha como día/mes/año, por ejemplo 05/01/2027.');
      avisar('Escribe la fecha como día/mes/año, por ejemplo 05/01/2027.', true);
    });
    function cerrar() { if (cal) { cal.parentNode.removeChild(cal); cal = null; } }
    bot.onclick = function () {
      if (cal) return cerrar();
      var ver = (el.value || hoyMas(0)).slice(0, 7), min = el.min || '', max = el.max || '';
      cal = document.createElement('div');
      cal.className = 'calendario';
      caja.parentNode.insertBefore(cal, caja.nextSibling);
      function pintar() {
        var a = Number(ver.slice(0, 4)), m = Number(ver.slice(5, 7));
        var primero = (new Date(Date.UTC(a, m - 1, 1)).getUTCDay() + 6) % 7, dias = new Date(Date.UTC(a, m, 0)).getUTCDate(), hoy = hoyMas(0), anos = [];
        var y0 = Math.min(a, Number(hoy.slice(0, 4)) - 5), y1 = Math.max(a, Number(hoy.slice(0, 4)) + 12);
        for (var y = y0; y <= y1; y++) anos.push(y);
        var h = '<div class="cal-cab"><button type="button" data-mes="-1" aria-label="Mes anterior">‹</button><select aria-label="Mes">' + MESES_LARGO.map(function (x, i) { return '<option value="' + (i + 1) + '"' + (i + 1 === m ? ' selected' : '') + '>' + x + '</option>'; }).join('') + '</select>' +
          '<select aria-label="Año">' + anos.map(function (x) { return '<option' + (x === a ? ' selected' : '') + '>' + x + '</option>'; }).join('') + '</select><button type="button" data-mes="1" aria-label="Mes siguiente">›</button></div><div class="cal-dias">' +
          ['L', 'M', 'M', 'J', 'V', 'S', 'D'].map(function (x) { return '<span class="cal-sem">' + x + '</span>'; }).join('');
        for (var i = 0; i < primero; i++) h += '<span></span>';
        for (var d = 1; d <= dias; d++) { var iso = ver + '-' + dos(d); h += '<button type="button" data-dia="' + iso + '"' + ((min && iso < min) || (max && iso > max) ? ' disabled' : '') + ' class="' + (iso === el.value ? 'elegido' : '') + (iso === hoy ? ' hoy' : '') + '">' + d + '</button>'; }
        cal.innerHTML = h + '</div><div class="cal-pie"><button type="button" class="enlace" data-hoy="1">Hoy</button>' + (txt.required ? '' : '<button type="button" class="enlace" data-borrar="1">Borrar</button>') + '<button type="button" class="enlace" data-cerrar="1">Cerrar</button></div>';
        var sel = cal.querySelectorAll('select');
        function ir(aa, mm) { while (mm < 1) { mm += 12; aa--; } while (mm > 12) { mm -= 12; aa++; } ver = aa + '-' + dos(mm); pintar(); }
        sel[0].onchange = sel[1].onchange = function (ev) { ev.stopPropagation(); ir(Number(sel[1].value), Number(sel[0].value)); };
        Array.prototype.forEach.call(cal.querySelectorAll('[data-mes]'), function (b) { b.onclick = function () { ir(a, m + Number(b.dataset.mes)); }; });
        Array.prototype.forEach.call(cal.querySelectorAll('[data-dia]'), function (b) { b.onclick = function () { var v = b.dataset.dia; cerrar(); cambioEn(el, v); mostrarla(); }; });
        cal.querySelector('[data-hoy]').onclick = function () { cerrar(); cambioEn(el, hoyMas(0)); mostrarla(); };
        cal.querySelector('[data-cerrar]').onclick = cerrar;
        var bb = cal.querySelector('[data-borrar]'); if (bb) bb.onclick = function () { cerrar(); cambioEn(el, ''); mostrarla(); };
      }
      pintar();
      if (cal.scrollIntoView) cal.scrollIntoView({ block: 'nearest' });
    };
  }

  function campoMes(el) {
    if (el._dma) return;
    el._dma = true;
    var caja = document.createElement('span'), hoy = Number(hoyMas(0).slice(0, 4));
    caja.className = 'fecha-campo';
    var anos = []; for (var y = 2024; y <= hoy; y++) anos.push(y);
    caja.innerHTML = '<select aria-label="Mes">' + MESES_LARGO.map(function (x, i) { return '<option value="' + dos(i + 1) + '">' + x + '</option>'; }).join('') + '</select><select aria-label="Año">' + anos.map(function (x) { return '<option>' + x + '</option>'; }).join('') + '</select>';
    var m = caja.firstChild, a = caja.lastChild;
    el.classList.add('oculto');
    pasarEtiqueta(el, m);
    el.parentNode.insertBefore(caja, el);
    function mostrarlo() { m.value = el.value.slice(5, 7); a.value = el.value.slice(0, 4); }
    vigilarValor(el, mostrarlo);
    mostrarlo();
    m.onchange = a.onchange = function (ev) { ev.stopPropagation(); cambioEn(el, a.value + '-' + m.value); };
  }

  function arreglarFechas(raiz) {
    if (!raiz || raiz.nodeType !== 1) return;
    var lista = raiz.matches && raiz.matches('input[type=date], input[type=month]') ? [raiz] : [];
    Array.prototype.forEach.call(raiz.querySelectorAll('input[type=date], input[type=month]'), function (x) { lista.push(x); });
    lista.forEach(function (x) { if (x.type === 'month' || x.getAttribute('type') === 'month') campoMes(x); else campoFecha(x); });
  }
  if (window.MutationObserver) new MutationObserver(function (cambios) {
    cambios.forEach(function (c) { Array.prototype.forEach.call(c.addedNodes, arreglarFechas); });
  }).observe(document.body, { childList: true, subtree: true });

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
    fondoQuieto(null);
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
    menuVisible(false);
    $vista.innerHTML = '<div class="panel"><h2>Falta conectar este teléfono</h2>' +
      '<p>Abre el enlace que te mandó el administrador de JEA. Solo se hace una vez por teléfono.</p>' +
      // En iPhone, la app instalada no comparte lo guardado en Safari: el enlace se pega aquí.
      '<form id="fEnlace"><label for="enPegar">¿Instalaste JEA en el iPhone? Copia el enlace y pégalo aquí</label><input id="enPegar" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" maxlength="400" required placeholder="Pega el enlace">' +
      '<button class="btn" type="submit">Conectar</button></form></div>';
    document.getElementById('fEnlace').onsubmit = function (ev) {
      ev.preventDefault();
      var url = direccionDe(document.getElementById('enPegar').value), b = ev.target.querySelector('button');
      enviando(b, true, 'Conectando…');
      servidorValido(url).then(function (bien) {
        enviando(b, false);
        if (!bien) return avisar('Ese enlace no es del servidor de JEA. Cópialo completo y pégalo otra vez.', true);
        escribir('jea_api', url); estado.api = url;
        arrancar();
      }).catch(function () { enviando(b, false); avisar('No se pudo revisar el enlace. Intenta otra vez.', true); });
    };
  }
  /** La dirección del servidor que trae un enlace pegado (el enlace completo, aunque venga dentro de un mensaje, o solo la dirección). */
  function direccionDe(texto) {
    var m = /[#&]api=([^&\s]+)/.exec(String(texto || ''));
    try { return m ? decodeURIComponent(m[1]) : String(texto || '').trim(); } catch (e) { return ''; }
  }

  function pantallaLogin() {
    volverASeccion = false;
    menuVisible(false);
    ponerColor(null);
    document.getElementById('quien').textContent = '';
    $vista.innerHTML =
      '<div class="panel"><img class="logo-entrar" src="logo-completo.svg" width="300" height="180" alt="JEA Distribuidora"><h2>Entrar</h2><form id="fLogin">' +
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
    menuVisible(false);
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

  /**
   * v13: quita de la memoria del teléfono los datos del usuario o perfil anterior (clientes, mínimos, permisos,
   * existencias, venta en curso…). Antes se quedaban hasta recargar y los podía ver quien entrara después.
   */
  function olvidarDatos(deUsuario) {
    estado.ex = null; estado.repintar = null; exPedido = null; estado.gen++;
    estado.dv = null; estado.carrito = null; estado.permisos = null; estado.minimos = null;
    estado.lotes = {}; estado.indiceProductos = null; estado.faltantesPedidos = null; estado.dvViejo = false; estado.revisarTotal = undefined;
    vendedores = null;
    cuentasMs = 0; avisosPrevios = null;
    recienHechas = []; notasVistas = {}; memoria = {}; estado.comprobante = null;
    if (!deUsuario) return;
    estado.conBase = false;
    estado.productos = []; estado.ubicaciones = []; estado.categorias = [];
    estado.miBarra = ''; estado.miTablero = ''; clearTimeout(tableroPorGuardar); tableroPorGuardar = null; estado.barrasPerfil = {}; estado.respaldo = null;
    entrada = null; porCargar = null; estado.importar = null; estado.cobro = null; estado.vistaSencilla = false;
    porIdCache = { lista: null, mapa: null };
  }

  function salir(silencioso) {
    // Lo guardado sin señal se perdería: primero hay que enviarlo.
    if (!silencioso && estado.usuario && pendientes().length) {
      avisar('Tienes movimientos guardados sin señal. Conéctate para enviarlos antes de salir.', true);
      enviarPendientes();
      return;
    }
    if (estado.token && !silencioso) llamar('logout').catch(function () {});
    borradorAlSalir(); // v17: la venta a medias espera a que esta persona vuelva a entrar
    olvidarDatos(true);
    cerrarVentanaUI();
    estado.token = null; estado.usuario = null; estado.caduca = 0; estado.listo = false; estado.verComo = null;
    pintarVerComo();
    if (escaner.abierto) cerrarEscaner(false);
    borrarDatosLocales();
    // Si se cerró la sesión a propósito, tampoco se queda lo que alguien compartió desde otra app.
    if (!silencioso && window.JEACompartido) window.JEACompartido.borrar().catch(function () {});
    pantallaLogin();
  }

  /** Muestra solo las pestañas que el perfil puede usar (data-permiso="accion:NIVEL"). */
  function pintarMenu() {
    pintarBarra();
    pintarToken();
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
    borradorAlSalir();
    estado.verComo = v || null;
    escribir(claveVerComo(), estado.verComo);
    olvidarDatos(false);
    cerrarVentanaUI();
    pintarVerComo();
    subir = true;
    avisar(v ? 'Ahora ves la app como ' + nombreVerComo() + '.' : 'Volviste a tu perfil de administrador.');
    iniciar();
  }

  function iniciar() {
    estado.listo = false;
    document.getElementById('engrane').onclick = function () { if (estado.listo) ir('ajustes'); };
    if (estado.usuario.debe_cambiar === 'SI') return pantallaCambiarPin();
    // "Ver como" se recuerda en este teléfono (solo si eres administrador).
    estado.verComo = esAdminReal() ? leer(claveVerComo()) : null;
    if (estado.verComo && !/^(ALMACEN|VENDEDOR|ADMINISTRATIVO|DIRECCION|FACTURACION)$/.test(estado.verComo.rol || '')) estado.verComo = null;
    pintarVerComo();
    function arriba() {
      var rol = rolEf();
      document.getElementById('quien').textContent = estado.usuario.nombre + ' · ' + (estado.verComo ? 'viendo como ' : '') + (NOMBRE_ROL[rol] || rol);
      menuVisible(true);
      pintarMenu();
    }
    function abrirInicio() {
      estado.listo = true;
      var ini = Object.assign({}, stInicio(), { n: 0 }), era = history.state, rec = seccionGuardada(), guardada = rec && rec.st, st;
      if (rec && era && era.p && era.n > 0 && !/^(facil|fcobrar)$/.test(era.p) && permitida(era)) {
        // Se recargó la página: el navegador conserva el camino de regreso; se queda en el mismo escalón.
        st = Object.assign({}, era); delete st.modal; delete st.escaner;
        history.replaceState(st, '');
        mostrar(st);
      } else {
        history.replaceState(ini, '');
        if (guardada && !mismoDestino(guardada, ini)) { st = Object.assign({}, guardada, { n: 1 }); history.pushState(st, ''); mostrar(st); } // Atrás lleva a su inicio
        else mostrar(guardada && !esFacil() ? Object.assign({}, guardada, { n: 0 }) : ini);
      }
      setTimeout(pedirAvisos, 1500);
      // El número de Revisar, al día aunque todavía no se entre ahí.
      var quien = quienVe();
      setTimeout(function () { if (quien === quienVe() && estado.listo && estado.vista !== 'revisar' && !estado.sinSenal && puedeP('revisar', 'VER')) llamar('porRevisar').catch(function () {}); }, 4000);
      // La primera vez que esta persona entra en este teléfono ve el aviso de privacidad.
      if (avisoPendiente() && !ventanaActual) mostrarAviso();
      revisarCompartido();
    }
    arriba();
    // Arranque rápido: con lo último guardado en el teléfono se entra al instante
    // y los datos se actualizan solos en cuanto responde el servidor.
    var guardado = leer(claveCache('datosBase', {}));
    if (guardado && guardado.data && guardado.data.productos) {
      usarBase(guardado.data);
      usarListas(guardado.data.productos, guardado.data.ubicaciones || []);
      usarGuardado();
      arriba();
      abrirInicio();
      cargarBase().then(function () {
        if (!estado.token) return;
        if (estado.usuario.debe_cambiar === 'SI') return pantallaCambiarPin();
        arriba();
        // v14: si le activaron o quitaron la vista sencilla, se abre su inicio de ahora.
        if (!nivel() && !ventanaActual && !esInicio(history.state)) mostrar(null);
        else if (estado.repintar) estado.repintar();
        // v17: las pantallas que no se vuelven a dibujar solas (Ajustes, Mover…) tampoco se quedan con lo de antes, si aún no se toca nada.
        else if (!estado.tocado && !ventanaActual && !escaner.abierto) mostrar(history.state);
        enviarPendientes();
      }).catch(function () {});
      return;
    }
    // La tarjeta de entrada se quita de inmediato; mientras llegan los datos se ve "Cargando…".
    $vista.innerHTML = '<div class="panel"><p>Cargando…</p></div>';
    // v13: se piden a la vez (antes, uno detrás de otro).
    if (stInicio().p === 'ventas') { cargarDatosVentas().catch(function () {}); cargarExistencias(false).catch(function () {}); }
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
      if (desconocido && estado.conBase) return cargarBase().then(function () { return estado.ex; }, function () { return estado.ex; });
      return estado.ex;
    }, function (e) { exPedido = null; throw e; });
    return exPedido;
  }

  /** Productos con existencia mínima que ya están en ella o abajo (sumando todos los almacenes y camionetas). */
  function porResurtir() {
    if (!estado.ex) return [];
    var tot = {};
    // v14: lo ya caducado no cuenta: no se puede vender.
    estado.ex.filas.forEach(function (e) { if (!yaCaduco(e.caducidad)) tot[e.producto_id] = (tot[e.producto_id] || 0) + e.F + e.NF; });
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

  var NOMBRE_PENDIENTE = { traspasar: 'Movimiento', registrarConteo: 'Conteo', registrarVenta: 'Venta', registrarAbono: 'Abono', guardarCliente: 'Cliente', registrarPedido: 'Pedido', subirCaptura: 'Foto o captura', pagarPedido: 'Pago de pedido', registrarGasto: 'Gasto en ruta', registrarCompraRuta: 'Compra en ruta' };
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

  /**
   * Guarda con señal; sin señal lo deja en el teléfono. Devuelve { r } o { pendiente: true }.
   * campo: dónde va el id que evita repetirlo (cliente_id en movimientos y conteos; envio_id en ventas,
   * abonos y clientes, donde cliente_id es el cliente). extra: datos para la pantalla (total, pagado).
   */
  function guardarOEncolar(accion, datos, resumen, campo, extra) {
    campo = campo || 'cliente_id';
    datos[campo] = datos[campo] || nuevoClienteId();
    return llamar(accion, datos).then(function (r) { return { r: r }; }, function (e) {
      if (!e || !e.local) throw e;
      var cola = pendientes();
      // El servidor sabe que se hizo sin señal: lo registra aunque ya no cuadre y lo marca para revisar.
      if (campo === 'envio_id') { datos.sin_senal = true; if (!datos.fecha_tel) datos.fecha_tel = horaTelefono(); }
      cola.push(Object.assign({ accion: accion, datos: datos, t: Date.now(), resumen: resumen || '', como: textoVerComo() }, extra || {}));
      if (!guardarCola(cola)) throw Object.assign(new Error('El teléfono ya no tiene espacio para guardar sin señal. Conéctate para enviar lo pendiente.'), { local: true });
      return { pendiente: true };
    });
  }

  /** Guarda la cola y confirma que de verdad quedó. Sin espacio, primero suelta las copias de consulta (se vuelven a pedir). */
  function guardarCola(cola) {
    var t = JSON.stringify(cola), k = claveCola();
    for (var i = 0; i < 2; i++) {
      try { localStorage.setItem(k, t); if (localStorage.getItem(k) === t) return true; } catch (e) { /* sin espacio */ }
      if (!i) try { Object.keys(localStorage).forEach(function (x) { if (x.indexOf('jea_cache:') === 0 && x.indexOf(':datosBase:') < 0 && x.indexOf(':datosVentas:') < 0 && x.indexOf(':existenciasTodas:') < 0) localStorage.removeItem(x); }); } catch (e) { /* nada */ }
    }
    return false;
  }
  function ponerEnCola(x) { return guardarCola(pendientes().concat([x])); }

  /**
   * v13: guarda en el teléfono y envía por detrás: la nota sale al instante. No es una venta "sin señal":
   * solo se marca así si de verdad no hubo señal, o si el servidor encontró un problema cuando la nota ya se entregó
   * (entonces se registra igual y se avisa en Revisar).
   */
  function enviarDetras(accion, datos, resumen, extra) {
    datos.envio_id = datos.envio_id || nuevoClienteId();
    if (!ponerEnCola(Object.assign({ accion: accion, datos: datos, t: Date.now(), resumen: resumen || '', como: textoVerComo(), detras: true }, extra || {}))) return false;
    setTimeout(enviarPendientes, 0);
    return true;
  }

  /** Envía lo pendiente, en orden. Para en cuanto falta la señal. */
  function enviarPendientes() {
    if (enviandoCola || !estado.token || !pendientes().length) return Promise.resolve();
    enviandoCola = true;
    var enviados = 0, detras = 0;
    function cambiarCola(x) { var q = pendientes(); if (q.length) { q[0] = x; guardarCola(q); } }
    function siguiente() {
      var cola = pendientes();
      if (!cola.length) return Promise.resolve();
      var x = cola[0];
      if (x.detras && x.accion !== 'subirCaptura' && estado.sinSenal && !x.datos.sin_senal) { x.datos.sin_senal = true; cambiarCola(x); }
      // v13: qué hora tiene el teléfono al enviar: si su reloj está mal, el servidor corrige la hora de lo capturado.
      if (x.datos.sin_senal) x.datos.ahora_tel = horaTelefono();
      return llamar(x.accion, x.datos, x.como || '').then(function (r) {
        if (x.detras) detras++; else enviados++;
        escribir(claveCola(), pendientes().slice(1));
        if (x.accion === 'registrarVenta' && r) ventaEnviada(x, r);
        // v8: una venta hecha sin señal pudo quedar con otro folio o con algo que revisar: se avisa.
        if (x.accion === 'registrarVenta' && r) {
          anotarFolio(r.folio);
          var notas = [];
          if (r.folio_cambiado) notas.push('quedó con el folio ' + r.folio + ' (el ' + (x.datos.folio || '') + ' ya estaba usado)');
          if (r.alertas && r.alertas.length) notas.push(r.alertas.join(' '));
          else if (x.problema) notas.push(x.problema);
          if (notas.length) {
            var lista = problemas();
            lista.push({ t: x.t, que: 'Venta', resumen: x.resumen || '', mensaje: 'Se registró, pero ' + notas.join('; ') });
            escribir(claveProblemas(), lista.slice(-20));
          }
        }
        return siguiente();
      }, function (e) {
        if (e && e.local) { // sin señal: se queda para después
          if (x.detras && x.accion !== 'subirCaptura') { x.datos.sin_senal = true; x.detras = false; cambiarCola(x); ventaEnEspera(x); }
          return;
        }
        if (e && e.codigo === 'SESION') return;
        // La nota ya se entregó: se registra igual y queda marcada para revisar.
        if (x.detras && !x.datos.sin_senal && x.accion !== 'subirCaptura') { x.datos.sin_senal = true; x.problema = errorTexto(e); cambiarCola(x); return siguiente(); }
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
        if (estado.dv) cargarDatosVentas().catch(function () {});
        return cargarExistencias(true).catch(function () {});
      }
      // v11: solo se vuelve a dibujar si de verdad se envió algo (antes, cada toque con algo en la cola recargaba la pantalla).
    }, function () { enviandoCola = false; }).then(function () {
      if (detras && !enviados) { cargarExistencias(true).catch(function () {}); if (estado.dv) cargarDatosVentas().catch(function () {}); }
      if ((enviados || detras) && estado.repintar) estado.repintar();
    });
  }

  // v13: notas recién hechas en este teléfono: salen en Notas al instante, aunque el servidor todavía no las mande.
  var recienHechas = [];
  var notasVistas = {}; // id → renglón de la lista: al tocar una nota se pinta de inmediato con eso
  function ventaEnviada(x, r) {
    recienHechas.forEach(function (v) { if (v.envio === x.datos.envio_id) { v.id = r.venta_id; v.folio = r.folio; v.enviando = false; guardarNotaEnListas(v); } });
    if (miCamioneta()) llamar('cierreRuta', { mia: true, dia: hoyMas(0) }).catch(function () {}); // "Hoy has vendido" y el cierre
    anotarFolio(r.folio);
    if (r.folio_cambiado) avisar('La nota ' + (x.datos.folio || '') + ' quedó con el folio ' + r.folio + '.');
    var f = document.getElementById('ntEnviando');
    if (f && f.dataset.envio === x.datos.envio_id) f.innerHTML = r.folio_cambiado ? 'Guardada con el folio <b>' + esc(r.folio) + '</b>. Vuelve a mandarla si ya la enviaste.' : 'Guardada ✓';
  }

  /** v13: se fue la señal justo al mandarla: la nota abierta lo dice. */
  function ventaEnEspera(x) {
    var f = document.getElementById('ntEnviando');
    if (f && f.dataset.envio === x.datos.envio_id) { f.className = 'nota-caja'; f.textContent = 'Sin señal: se guardó en el teléfono y se envía sola al volver la señal. Ya puedes mandarla al cliente.'; }
  }

  /** Aviso de pendientes y problemas (arriba de Existencias). */
  function pintarPendientes(caja) {
    if (!caja) return;
    var n = pendientes().filter(function (x) { return !x.detras; }).length, prob = problemas();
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

  /** Hora del teléfono con segundos. */
  function horaTelefono() { return fechaLocal(Date.now()) + ':' + ('0' + new Date().getSeconds()).slice(-2); }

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
    // v12: en una tabla (tbody) cada elemento es un renglón; en una lista, tarjetas (en computadora, en cuadrícula).
    var enTabla = ul.tagName === 'TBODY';
    if (!enTabla) ul.classList.add('tarjetas');
    // v16: si esta lista ya mostraba más de un bloque, al repintarla se muestran los mismos (la página no brinca hacia arriba).
    var primero = Math.max(BLOQUE, ul._hechos || 0);
    function dibujar() {
      var hasta = Math.min(items.length, hechos + (hechos ? BLOQUE : primero));
      var html = '';
      for (var i = hechos; i < hasta; i++) html += tarjeta(items[i]);
      if (hechos === 0) ul.innerHTML = items.length ? html : (enTabla ? '<tr><td colspan="20" class="vacio">' + esc(vacio) + '</td></tr>' : '<li>' + esc(vacio) + '</li>');
      else ul.insertAdjacentHTML('beforeend', html);
      hechos = ul._hechos = hasta;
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

  /**
   * v16: repinta sin que se mueva lo que se está viendo: el primer renglón a la vista se queda a la misma altura
   * aunque arriba de él aparezca o se quite algo. Así, llegar datos nuevos no cambia el lugar de la página.
   */
  function sinBrincar(raiz, hacer) {
    var marcas = '[data-id], [data-lote], [data-cat], [data-cli], [data-tar]', y = window.scrollY || 0;
    function clave(e) { return ['id', 'lote', 'k', 'cat', 'cli', 'tar'].map(function (k) { return e.dataset[k] || ''; }).join('|'); }
    var visto = !raiz || y < 5 ? null : Array.prototype.filter.call(raiz.querySelectorAll(marcas), function (e) { var c = e.getBoundingClientRect(); return c.height > 0 && c.bottom > 130 && c.top < window.innerHeight; })[0];
    var k = visto && clave(visto), arriba = visto && visto.getBoundingClientRect().top;
    hacer();
    if (!visto) return;
    var otra = Array.prototype.filter.call(raiz.querySelectorAll(marcas), function (e) { return clave(e) === k; })[0];
    var d = otra ? otra.getBoundingClientRect().top - arriba : 0;
    if (otra && Math.abs(d) > 1) window.scrollBy(0, d); else if (!otra && Math.abs((window.scrollY || 0) - y) > 1) window.scrollTo(0, y);
  }

  /** v16: los recuadros que se abren y cierran (details) conservan lo que la persona dejó abierto al llegar datos nuevos. */
  function conAbiertos(caja, hacer) {
    function clave(d) { return ((d.querySelector('summary') || {}).textContent || '').replace(/[(\d].*$/, '').trim(); }
    var antes = {};
    Array.prototype.forEach.call(caja.querySelectorAll('details'), function (d) { antes[clave(d)] = d.open; });
    hacer();
    Array.prototype.forEach.call(caja.querySelectorAll('details'), function (d) { var k = clave(d); if (k in antes) d.open = antes[k]; });
  }

  /** Apartado "Por resurtir" (en #exResurtir; #exTitulo se muestra si hay algo). */
  function pintarSeccionResurtir() {
    var caja = document.getElementById('exResurtir');
    if (!caja) return;
    var filas = filasResurtir(), n = filas.length;
    // Si ya está ampliado, lo que va llegando (existencias, faltantes de pedidos) también entra ahí.
    var amplia = document.getElementById('rsLista');
    if (amplia && amplia._html !== filas.join('')) {
      amplia.innerHTML = amplia._html = filas.join('');
      document.querySelector('#ventana h2').textContent = 'Por resurtir (' + n + ')';
    }
    var titulo = document.getElementById('exTitulo');
    if (titulo) titulo.classList.toggle('oculto', !n);
    if (!n) { caja.innerHTML = ''; caja.className = ''; return; }
    var html = filas.join('');
    var ya = document.getElementById('exResLista');
    if (ya && ya._html === html) return; // nada cambió: no se mueve lo que se iba viendo
    var alto = ya ? ya.scrollTop : 0;
    // v16: cinco a la vista; se desliza ahí mismo y al llegar al final sigue bajando la página. "Ampliar" lo abre completo.
    caja.className = 'rs';
    caja.innerHTML = '<div class="rs-cab"><b>' + ico('revisar') + 'Por resurtir <span class="contador">' + n + '</span></b><button type="button" id="exResBtn">' + ico('amplia') + 'Ampliar</button></div>' +
      '<ul class="rs-caja" id="exResLista" tabindex="0" aria-label="Lo que hay que resurtir">' + html + '</ul>' +
      '<div class="rs-pie"><span>' + (n > 5 ? 'Desliza para ver los ' + n : 'Primero lo más urgente') + '</span>' + (puedeP('pedir_proveedor', 'EDITAR') ? '<button type="button" class="btn-chico" id="exPedirProv">Pedir a proveedores</button>' : '') + '</div>';
    ya = document.getElementById('exResLista');
    ya._html = html;
    // Alto justo para cinco renglones completos, midan lo que midan (nombres largos, letra grande).
    var quinto = ya.children[4], hasta = quinto ? quinto.getBoundingClientRect().bottom - ya.getBoundingClientRect().top + ya.scrollTop : 0;
    if (hasta > 0) ya.style.maxHeight = Math.ceil(hasta) + 'px';
    ya.scrollTop = alto;
    document.getElementById('exResBtn').onclick = ampliarResurtir;
    var pp = document.getElementById('exPedirProv');
    if (pp) pp.onclick = function () { abrir({ p: 'pedidosprov' }); };
  }

  /**
   * Lo que hay que resurtir, un renglón por producto: lo que llegó a su mínimo y lo que falta para pedidos de clientes.
   * Lo usan Productos, Caducidades, Ampliar y el Tablero, para que en todos salga el mismo número.
   */
  function itemsResurtir() {
    var ped = {}, l = porResurtir();
    (estado.faltantesPedidos || []).forEach(function (f) { ped[f.producto_id || f.nombre] = f; });
    l.forEach(function (x) { if (ped[x.p.id]) { x.pedido = ped[x.p.id]; delete ped[x.p.id]; } });
    return l.concat((estado.faltantesPedidos || []).filter(function (f) { return ped[f.producto_id || f.nombre]; }).map(function (f) { return { p: { nombre: f.nombre }, pedido: f, soloPedido: true }; }));
  }
  /** Trae lo que falta para pedidos; vuelve a dibujar si cambió. */
  function cargarFaltantes(gen, pintar) {
    if (!puedeP('pedidos', 'VER')) return;
    var antes = JSON.stringify(estado.faltantesPedidos || []);
    llamar('listarPedidos', {}).then(function (r) {
      estado.faltantesPedidos = (r && r.faltantes) || [];
      if (vigente(gen) && JSON.stringify(estado.faltantesPedidos) !== antes) pintar();
    }).catch(function () {});
  }
  /** Los renglones de Por resurtir, por urgencia: lo agotado, luego lo más lejos de su mínimo, y al final lo que falta solo para pedidos. */
  function filasResurtir() {
    return itemsResurtir().map(function (x) {
      var f = x.pedido, pide = f ? '<span class="rs-hay">Para pedidos: ' + esc(f.pedidos.join(', ')) + (x.soloPedido ? '' : ' (faltan ' + esc(f.faltan) + ')') + '</span>' : '';
      if (x.soloPedido) return '<li class="rs-fila"><div><b>' + esc(f.nombre) + '</b>' + pide + '</div><div class="falta-n">Faltan<b>' + esc(f.faltan) + '</b></div></li>';
      return '<li class="rs-fila"><div><b>' + esc(x.p.nombre) + '</b><span class="rs-hay">' + (x.total > 0 ? 'Hay ' + cantidadTexto(x.total, x.p) : '<span class="etq">Agotado</span>') + ' · mínimo ' + cantidadTexto(x.min, x.p) + '</span>' + pide + '</div>' +
        '<div class="falta-n">' + (x.min > x.total ? 'Faltan<b>' + (x.min - x.total) + '</b>' : 'En su<b>mínimo</b>') + '</div></li>';
    });
  }

  /** v16: Por resurtir a pantalla completa, con "Pedir a proveedores" siempre a la mano. */
  function ampliarResurtir() {
    var filas = filasResurtir(), pedir = puedeP('pedir_proveedor', 'EDITAR');
    ventana({ titulo: 'Por resurtir (' + filas.length + ')', color: 'c-pro', clase: 'completa',
      html: '<p class="rs-orden">Primero lo agotado, después lo que está más lejos de su mínimo. Suma almacenes y camionetas.</p><ul class="rs-lista" id="rsLista">' + filas.join('') + '</ul>' +
        (pedir ? '<div class="rs-abajo"><button type="button" class="btn" id="rsPedir">Pedir a proveedores</button></div>' : '') });
    document.getElementById('rsLista')._html = filas.join('');
    if (pedir) document.getElementById('rsPedir').onclick = function () { cerrarVentana(false, function () { abrir({ p: 'pedidosprov' }); }); };
  }


  // ---------- Productos (v10: junta Existencias y Catálogo) ----------
  //
  // "Productos y precios": buscas un producto y ves su precio, dónde hay y cuánto queda; tocarlo abre su
  // detalle (lotes de cada almacén) y, con permiso, "Editar producto". "Caducidades y lotes" es la lista
  // por lote de siempre, con los filtros por caducidad.

  function vistaProductos(st) {
    st = st || {};
    if (st.modo === 'lotes') return vistaExistencias(st);
    return vistaCatalogo(st);
  }

  function cabeceraProductos(modo) {
    return '<h2>Productos</h2><div class="tramos modos" role="group" aria-label="Cómo ver los productos">' +
      '<button type="button" class="tramo' + (modo !== 'lotes' ? ' activo' : '') + '" data-modo="" aria-pressed="' + (modo !== 'lotes') + '">Productos y precios</button>' +
      '<button type="button" class="tramo' + (modo === 'lotes' ? ' activo' : '') + '" data-modo="lotes" aria-pressed="' + (modo === 'lotes') + '">Caducidades y lotes</button></div>';
  }

  function conectarModos() {
    Array.prototype.forEach.call(document.querySelectorAll('.modos button'), function (b) {
      b.onclick = function () {
        var st = Object.assign({}, history.state, { modo: b.dataset.modo, q: (document.querySelector('#exBus, #catBus') || {}).value || '' });
        history.replaceState(st, '');
        mostrar(st);
      };
    });
  }

  /** Existencias por producto: { producto_id: { total, ub: { ubicacion_id: piezas } } } (se arma una vez por descarga). */
  function resumenPorProducto() {
    if (!estado.ex) return null;
    if (estado.ex.resumen) return estado.ex.resumen;
    var r = {};
    estado.ex.filas.forEach(function (e) {
      var n = (Number(e.F) || 0) + (Number(e.NF) || 0);
      if (!n) return;
      var x = r[e.producto_id] || (r[e.producto_id] = { total: 0, ub: {}, mal: 0 });
      if (yaCaduco(e.caducidad)) { x.mal += n; return; } // v14: lo caducado se dice aparte
      x.total += n;
      x.ub[e.ubicacion_id] = (x.ub[e.ubicacion_id] || 0) + n;
    });
    estado.ex.resumen = r;
    return r;
  }

  function textoCaducadas(x) { return x && x.mal ? '<div class="error-txt mini">' + (x.mal === 1 ? '1 pieza caducada' : x.mal + ' piezas caducadas') + ', no se cuenta' + (x.mal === 1 ? '' : 'n') + '</div>' : ''; }

  /** "Almacén general 40 · R1 12" (las ubicaciones en su orden). */
  function textoDondeHay(x) {
    if (!x) return '';
    return estado.ubicaciones.filter(function (u) { return x.ub[u.id]; }).map(function (u) { return u.nombre + ' ' + x.ub[u.id]; }).join(' · ');
  }

  /** Detalle de un producto: precios, dónde hay y sus lotes (tocar un lote abre su historial); "Editar" con permiso. */
  function detalleProducto(id) {
    var p = productoPorId(id);
    if (!p) return;
    var editar = puedeP('productos', 'EDITAR');
    var pc = Number(p.piezas_caja) || 1;
    var min = (puedeP('minimos', 'VER') || puedeP('costos', 'VER')) && estado.minimos ? estado.minimos[p.id] : null;
    var filas = estado.ex ? estado.ex.filas.filter(function (e) { return e.producto_id === id && ((Number(e.F) || 0) + (Number(e.NF) || 0)); }) : [];
    var porUb = {};
    filas.forEach(function (e) { (porUb[e.ubicacion_id] = porUb[e.ubicacion_id] || []).push(e); });
    var mal = 0, total = filas.reduce(function (t, e) { var n = (Number(e.F) || 0) + (Number(e.NF) || 0); if (yaCaduco(e.caducidad)) { mal += n; return t; } return t + n; }, 0);
    var dondeHtml = estado.ubicaciones.filter(function (u) { return porUb[u.id]; }).map(function (u) {
      var ls = porUb[u.id].sort(function (a, b) { return (a.caducidad || '9999') < (b.caducidad || '9999') ? -1 : 1; });
      var t = ls.reduce(function (s2, e) { return yaCaduco(e.caducidad) ? s2 : s2 + (Number(e.F) || 0) + (Number(e.NF) || 0); }, 0);
      return '<h4 class="dp-ub">' + esc(u.nombre) + ': ' + cantidadTexto(t, p) + '</h4><ul class="lista">' + ls.map(function (e) {
        return '<li class="clic" data-lote="' + esc(e.lote_id) + '"><div class="sub">Lote ' + esc(e.lote) + ' ' + etiquetaCaducidad(e.caducidad) + '</div>' +
          '<div class="cant"><span>Facturado: <b>' + cantidadTexto(e.F, p) + '</b></span><span>No facturado: <b>' + cantidadTexto(e.NF, p) + '</b></span></div></li>';
      }).join('') + '</ul>';
    }).join('');
    var cuerpo = ventana({
      color: 'c-pro', titulo: p.nombre,
      html: (editar ? '<div class="lapiz-der">' + lapiz('dpEditar', 'Editar producto') + '</div>' : '') + '<div class="sub"><span class="sku">' + esc(p.sku) + '</span>' + [p.presentacion, p.categoria, pc > 1 ? pc + ' piezas por caja' : ''].filter(Boolean).map(function (x) { return ' · ' + esc(x); }).join('') + (p.activo === 'SI' ? '' : ' · <b>Inactivo</b>') + etqControlado(p) + '</div>' +
        '<div class="cant dp-precios"><span>Precio pieza: <b>' + esc(dinero(p.precio_general)) + '</b></span>' + (pc > 1 && Number(p.precio_caja_general) ? '<span>Precio caja: <b>' + esc(dinero(p.precio_caja_general)) + '</b></span>' : '') + '</div>' +
        (min && (Number(min[0]) || Number(min[1])) ? '<div class="sub">Mínimo: ' + esc(dinero(min[0])) + ' pieza' + (pc > 1 && Number(min[1]) ? ' · ' + esc(dinero(min[1])) + ' caja' : '') + '</div>' : '') +
        (p.codigo_barras || p.codigo_caja ? '<div class="sub">Código: ' + [p.codigo_barras ? 'pieza ' + p.codigo_barras : '', p.codigo_caja ? 'caja ' + p.codigo_caja : ''].filter(Boolean).map(function (x) { return '<span class="sku">' + esc(x) + '</span>'; }).join(' · ') + '</div>' : '') +
        '<h3>Dónde hay: ' + (total ? cantidadTexto(total, p) : '0') + '</h3>' + textoCaducadas({ mal: mal }) +
        (estado.ex ? (dondeHtml || '<p class="sub">No hay existencias de este producto.</p>') + (Date.now() - estado.ex.t > 2 * 60000 ? '<p class="sub">Existencias de ' + esc(haceCuanto(estado.ex.t)) + '.</p>' : '') : '<p class="sub">Cargando existencias…</p>') +
        '<div class="fila botones"><button type="button" class="btn sec" id="dpCerrar">Cerrar</button></div>'
    });
    document.getElementById('dpCerrar').onclick = function () { cerrarVentana(); };
    if (editar) document.getElementById('dpEditar').onclick = function () { cerrarVentana(false, function () { formProducto(id); }); };
    Array.prototype.forEach.call(cuerpo.querySelectorAll('li[data-lote]'), function (li) {
      li.onclick = function () { cerrarVentana(false, function () { abrir({ p: 'historial', lote: li.dataset.lote }); }); };
    });
  }

  /** v16: "17/11/26" con su color, para las columnas de lotes. */
  function cadCorta(cad) {
    if (!cad) return '<span class="cad">Sin fecha</span>';
    return '<span class="cad ' + (cad < hoyMas(0) ? 'caduca' : (cad <= hoyMas(90) ? 'pronto' : '')) + '">' + esc(fechaDMA(cad).replace(/\/\d\d(\d\d)$/, '/$1')) + '</span>';
  }

  /** v16: nombre de almacén que cabe en una columna del teléfono: "General", "Cam. 1". Si dos quedarían iguales, va el nombre completo. */
  function ubCorta(id) {
    function corto(u) {
      if (u.tipo === 'GENERAL') return 'General';
      if (u.tipo !== 'CAMIONETA') return u.nombre;
      var n = /(\d+)\s*$/.exec(u.nombre);
      return n ? 'Cam. ' + n[1] : u.nombre.replace(/^camioneta\s+(de\s+)?/i, '');
    }
    var u = estado.ubicaciones.filter(function (x) { return x.id === id; })[0];
    if (!u) return '';
    var c = corto(u);
    return estado.ubicaciones.some(function (x) { return x.id !== id && corto(x) === c; }) ? u.nombre : c;
  }

  function vistaExistencias(st) {
    st = st || {};
    var gen = estado.gen;
    var tramo = TRAMOS.some(function (t) { return t.id === st.tramo; }) ? st.tramo : 'todos';
    var conResurtir = !!estado.usuario && rolEf() !== 'VENDEDOR';
    var tabla = esEscritorio(), lote = ''; // v16: el renglón abierto
    $vista.innerHTML =
      cabeceraProductos('lotes') + '<div id="exEstado" class="sub estado-datos" role="status"></div><div id="exPend"></div><div class="panel">' +
      buscador('exBus', 'exEsc', st.q) +
      '<label for="exUb">Ubicación</label><select id="exUb">' + opcionesUbicaciones(st.ub || '').replace('>Elige<', '>Todas<') + '</select>' +
      '<div id="exTramos" class="tramos" role="group" aria-label="Filtrar por caducidad"></div></div>' +
      (conResurtir ? '<section id="exResurtir" aria-label="Por resurtir"></section>' : '') +
      '<h3 id="exTitulo" class="ex-titulo oculto">Existencias por lote</h3>' +
      // v12: en computadora, tabla (un renglón por lote y ubicación).
      // v16: columnas fijas (almacén, lote, caducidad y piezas siempre en el mismo lugar) y el código completo en una línea.
      (tabla ? '<div class="tabla-scroll tabla-marco"><table class="tabla-datos lt-pc"><colgroup><col><col class="lt-c1"><col class="lt-c2"><col class="lt-c3"><col class="lt-c4"><col class="lt-c5"><col class="lt-c5"><col class="lt-c5"></colgroup><thead><tr><th>Producto</th><th>Código</th><th>Almacén</th><th>Lote</th><th>Caducidad</th>' +
        '<th class="num">Facturado</th><th class="num">No facturado</th><th class="num">Piezas</th></tr></thead><tbody id="exLista"><tr><td colspan="8">Cargando…</td></tr></tbody></table></div><div id="exMas"></div>'
        : '<div class="lt"><div class="lt-cab" aria-hidden="true"><span>Almacén</span><span>Lote</span><span>Caduca</span><span>Piezas</span></div><ul id="exLista" class="lista lt-lista"><li class="lt-vacio">Cargando…</li></ul></div><div id="exMas"></div>');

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

    function pintar() { if (vigente(gen)) sinBrincar(document.getElementById('exLista'), pintarTodo); }
    function pintarTodo() {
      pintarEstado();
      pintarPendientes(document.getElementById('exPend'));
      if (!estado.ex) return;
      if (conResurtir) pintarSeccionResurtir();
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
        var nomUb = nombresUb[e.ubicacion_id] || '', clave = e.lote_id + '|' + e.ubicacion_id, total = (Number(e.F) || 0) + (Number(e.NF) || 0);
        if (tabla) return '<tr class="clic" data-lote="' + esc(e.lote_id) + '"><td><strong>' + esc(p ? p.nombre : 'Producto') + '</strong>' + etqControlado(p) + '</td><td class="sku">' + esc(p ? p.sku : '') + '</td>' +
          '<td title="' + esc(nomUb) + '">' + esc(nomUb) + '</td><td title="' + esc(e.lote) + '">' + esc(e.lote) + '</td><td>' + cadCorta(e.caducidad) + '</td>' +
          '<td class="num">' + cantidadTexto(e.F, p) + '</td><td class="num">' + cantidadTexto(e.NF, p) + '</td><td class="num"><b>' + cantidadTexto(total, p) + '</b></td></tr>';
        return '<li data-lote="' + esc(e.lote_id) + '" data-k="' + esc(clave) + '"><button type="button" class="lt-fila" aria-expanded="' + (lote === clave) + '"><span class="lt-nom"><b>' + esc(p ? p.nombre : 'Producto') + etqControlado(p) + '</b><span class="sku">' + esc(p ? p.sku : '') + '</span></span>' +
          '<span class="lt-col"><span>' + esc(ubCorta(e.ubicacion_id)) + '</span><span>' + esc(e.lote) + '</span>' + cadCorta(e.caducidad) + '<span><b>' + total + '</b></span></span></button>' +
          (lote === clave ? '<div class="lt-mas"><b>' + esc(nomUb) + '</b><br>Lote ' + esc(e.lote) + '<br>' + etiquetaCaducidad(e.caducidad) + '<br>Facturado: <b>' + cantidadTexto(e.F, p) + '</b> · No facturado: <b>' + cantidadTexto(e.NF, p) + '</b><br><button type="button" class="btn-chico" data-historial="' + esc(e.lote_id) + '">Ver historial del lote</button></div>' : '') + '</li>';
      }, 'No hay existencias con ese filtro.', function () {
        // En la computadora ya se ve todo: tocar abre el historial. En el teléfono, tocar muestra el almacén completo y lo facturado.
        Array.prototype.forEach.call(document.querySelectorAll('#exLista [data-lote]'), function (li) {
          if (li.onclick) return;
          if (tabla) { li.onclick = function () { abrir({ p: 'historial', lote: li.dataset.lote }); }; return; }
          li.onclick = function (ev) {
            if (ev.target && ev.target.closest('.lt-mas')) { if (ev.target.dataset.historial) abrir({ p: 'historial', lote: ev.target.dataset.historial }); return; }
            lote = lote === li.dataset.k ? '' : li.dataset.k; pintar();
            var b = Array.prototype.filter.call(document.querySelectorAll('#exLista li'), function (x) { return x.dataset.k === li.dataset.k; })[0]; if (b) b.querySelector('.lt-fila').focus({ preventScroll: true });
          };
        });
      });
    }

    conectarModos();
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
    if (conResurtir) cargarFaltantes(gen, pintar);
    // Al abrir Existencias siempre se piden las del momento (lo guardado ya se ve mientras tanto).
    var pedido = cargarExistencias(true);
    pintarEstado();
    pedido.then(function () { if (vigente(gen)) pintar(); }).catch(function (e) {
      if (!vigente(gen)) return;
      pintarEstado();
      if (estado.ex) return avisarError(e);
      document.getElementById('exLista').innerHTML = (tabla ? '<tr><td colspan="8">' : '<li>') + esc(errorTexto(e)) + '<button class="btn sec" type="button" id="exOtraVez">Intentar de nuevo</button>' + (tabla ? '</td></tr>' : '</li>');
      document.getElementById('exOtraVez').onclick = function () { mostrar(history.state); };
    });
    enviarPendientes();
  }

  var TIPO_MOV = { CONTEO: 'Conteo', TRASPASO: 'Traspaso', DEVOLUCION: 'Devolución', ENTRADA: 'Entrada', CAMBIO_LOTE: 'Lote asignado',
    VENTA: 'Venta', CANCELA_VENTA: 'Venta cancelada', DEV_CLIENTE: 'Devolución de cliente', MERMA: 'Baja (merma)' };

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
      (info ? '<div class="panel"><strong>' + esc(p ? p.nombre : 'Producto') + '</strong> <span class="sub sku">' + esc(p ? p.sku : '') + '</span><div class="sub">Lote ' + esc(info.lote) + ' ' + etiquetaCaducidad(info.caducidad) + '</div></div>' : '') +
      '<ul id="hist" class="lista"><li>Cargando…</li></ul><div id="histMas"></div>';
    document.getElementById('volver').onclick = function () { regresar('productos'); };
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
      estado.minimos = minimosGuardados() || estado.minimos;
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
    var conResurtir = !!estado.usuario && rolEf() !== 'VENDEDOR';
    var abiertos = {}; // v16: categorías abiertas (se quedan así al llegar datos nuevos y al regresar con Atrás)
    (st.abiertas || []).forEach(function (k) { abiertos[k] = true; });
    // v12: en computadora, tabla con una columna por almacén, columnas para ordenar y filtro de categoría.
    var tabla = esEscritorio();
    var orden = String(st.orden || '');
    var catFiltro = String(st.cat || '');
    var categoriasHay = [];
    estado.productos.forEach(function (p) { if (p.categoria && categoriasHay.indexOf(p.categoria) < 0) categoriasHay.push(p.categoria); });
    categoriasHay.sort(function (a, b) { return a.localeCompare(b); });
    $vista.innerHTML = cabeceraProductos('') + '<div id="exEstado" class="sub estado-datos" role="status"></div>' +
      '<div class="panel' + (tabla ? ' filtros-escritorio' : '') + '"><div class="filtro-busca">' + buscador('catBus', 'catEsc', st.q) + '</div>' +
      (tabla ? '<div class="filtro-cat"><label for="catCat">Categoría</label><select id="catCat"><option value="">Todas</option>' + categoriasHay.map(function (c) {
        return '<option' + (c === catFiltro ? ' selected' : '') + '>' + esc(c) + '</option>'; }).join('') + '<option value="-"' + (catFiltro === '-' ? ' selected' : '') + '>Sin categoría</option></select></div>' : '') +
      '<div id="catChips" class="chips"></div><div id="catNuevoCod"></div></div>' +
      (conResurtir ? '<section id="exResurtir" aria-label="Por resurtir"></section>' : '') +
      (editar ? '<button class="btn' + (tabla ? ' btn-angosto' : '') + '" id="nuevoP" type="button">Agregar producto</button>' : '') +
      (tabla ? '<div class="tabla-scroll tabla-marco"><table class="tabla-datos" id="catTabla"><thead id="catCab"></thead><tbody id="catLista"></tbody></table></div><div id="catMas"></div>'
        : '<ul id="catLista" class="lista"></ul><div id="catMas"></div>');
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
    function pintar() { if (vigente(gen)) sinBrincar(document.getElementById('catLista'), pintarTodo); }
    function pintarTodo() {
      pintarChips();
      pintarNuevoCodigo();
      var lista = buscarProductos(document.getElementById('catBus').value);
      if (soloActualizados) lista = lista.filter(precioReciente);
      if (!editar) lista = lista.filter(function (p) { return p.activo === 'SI'; });
      if (conResurtir) pintarSeccionResurtir();
      var est = document.getElementById('exEstado');
      if (est) est.textContent = estado.ex ? (Date.now() - estado.ex.t > 2 * 60000 || estado.sinSenal ? 'Existencias de ' + haceCuanto(estado.ex.t) : '') : 'Cargando existencias…';
      var res = resumenPorProducto();
      if (tabla) return pintarTabla(lista, res);
      // v11: sin buscar, un catálogo grande se ve agrupado por categoría (grupos cerrados). Buscar y escanear buscan en todos.
      var agrupar = !document.getElementById('catBus').value.trim() && !soloActualizados && lista.length > AGRUPAR_DESDE;
      (agrupar ? listaAgrupada : listaPorBloques)(document.getElementById('catLista'), document.getElementById('catMas'), lista, function (p) {
        var pc = Number(p.piezas_caja) || 1;
        var min = verMinimos && estado.minimos ? estado.minimos[p.id] : null;
        var x = res ? res[p.id] : null;
        var hay = !res ? '' : (x ? '<div class="cant"><span>Hay: <b>' + cantidadTexto(x.total, p) + '</b></span>' + (editar ? '<button type="button" class="btn-chico" data-lotes="' + esc(p.id) + '">Ver lotes</button>' : '') + '</div>' +
          '<div class="sub donde">' + esc(textoDondeHay(x)) + '</div>' + textoCaducadas(x) : '<div class="sub">Sin existencias</div>');
        return '<li class="clic" data-id="' + esc(p.id) + '"><strong>' + esc(p.nombre) + '</strong>' + etqControlado(p) + ' <span class="sub sku">' + esc(p.sku) + '</span>' +
          (precioReciente(p) ? '<span class="marca-precio" title="El precio cambió ' + esc(fechaHora(p.precio_actualizado)) + '">Precio actualizado</span>' : '') +
          '<div class="sub">' + esc([p.presentacion, p.categoria, pc > 1 ? pc + ' piezas por caja' : ''].filter(Boolean).join(' · ')) + (p.activo === 'SI' ? '' : ' · <b>Inactivo</b>') + '</div>' +
          (Number(p.precio_general) || Number(p.precio_caja_general) ? '<div class="sub">Precio: ' + esc(dinero(p.precio_general)) + ' pieza' + (pc > 1 && Number(p.precio_caja_general) ? ' · ' + esc(dinero(p.precio_caja_general)) + ' caja' : '') + '</div>' : '') +
          (min && (Number(min[0]) || Number(min[1])) ? '<div class="sub">Mínimo: ' + esc(dinero(min[0])) + ' pieza' + (pc > 1 && Number(min[1]) ? ' · ' + esc(dinero(min[1])) + ' caja' : '') + '</div>' : '') + hay + '</li>';
      }, soloActualizados ? 'Ningún producto con precio actualizado en esa búsqueda.' : 'No hay productos con esa búsqueda.', conectarRenglones, abiertos);
    }
    function conectarRenglones() {
      Array.prototype.forEach.call(document.querySelectorAll('#catLista [data-id]'), function (li) {
        // Quien edita el catálogo: tocar abre el formulario ("Ver lotes" abre el detalle). Los demás ven el detalle.
        if (!li.onclick) li.onclick = function (ev) {
          if (ev && ev.target && ev.target.dataset && ev.target.dataset.lotes) return detalleProducto(ev.target.dataset.lotes);
          if (editar) formProducto(li.dataset.id); else detalleProducto(li.dataset.id);
        };
      });
    }
    /** v12: catálogo en tabla (computadora). Tocar el título de una columna ordena; otra vez, al revés. */
    function pintarTabla(lista, res) {
      if (catFiltro) lista = lista.filter(function (p) { return catFiltro === '-' ? !p.categoria : p.categoria === catFiltro; });
      var verMin = verMinimos && !!estado.minimos;
      // Una columna por almacén o camioneta con existencias (si son muchas, una sola columna "Dónde hay").
      var ubs = !res ? [] : estado.ubicaciones.filter(function (u) { return Object.keys(res).some(function (id) { return res[id].ub[u.id]; }); });
      var porColumna = ubs.length && ubs.length <= 6;
      function hayDe(p) { var x = res ? res[p.id] : null; return x ? x.total : 0; }
      var campo = orden.replace(/^-/, ''), alReves = orden.charAt(0) === '-';
      var valor = { nombre: function (p) { return String(p.nombre || '').toLowerCase(); }, sku: function (p) { return String(p.sku || ''); },
        categoria: function (p) { return String(p.categoria || '~'); }, precio: function (p) { return Number(p.precio_general) || 0; }, hay: hayDe }[campo];
      if (valor) lista = lista.slice().sort(function (a, b) {
        var va = valor(a), vb = valor(b);
        var r = typeof va === 'number' ? va - vb : String(va).localeCompare(String(vb));
        return alReves ? -r : r;
      });
      function th(id, texto, clase) {
        var activo = campo === id;
        return '<th class="ordenar' + (clase ? ' ' + clase : '') + (activo ? ' activo' : '') + '" data-orden="' + id + '" aria-sort="' + (activo ? (alReves ? 'descending' : 'ascending') : 'none') + '"><button type="button">' +
          esc(texto) + (activo ? (alReves ? ' ▼' : ' ▲') : '') + '</button></th>';
      }
      document.getElementById('catCab').innerHTML = '<tr>' + th('sku', 'Clave') + th('nombre', 'Producto') + th('categoria', 'Categoría') + th('precio', 'Precio pieza', 'num') +
        '<th class="num">Precio caja</th>' + (verMin ? '<th class="num">Mínimo pieza</th>' : '') + th('hay', 'Hay', 'num') +
        (porColumna ? ubs.map(function (u) { return '<th class="num ub">' + esc(u.nombre) + '</th>'; }).join('') : (res ? '<th>Dónde hay</th>' : '')) +
        (editar && res ? '<th><span class="sr">Lotes</span></th>' : '') + '</tr>';
      Array.prototype.forEach.call(document.querySelectorAll('#catCab th[data-orden] button'), function (b) {
        b.onclick = function () {
          var id = b.parentNode.dataset.orden;
          orden = campo === id ? (alReves ? '' : '-' + id) : id;
          recordar({ orden: orden });
          pintar();
        };
      });
      listaPorBloques(document.getElementById('catLista'), document.getElementById('catMas'), lista, function (p) {
        var pc = Number(p.piezas_caja) || 1;
        var min = verMin ? estado.minimos[p.id] : null;
        var x = res ? res[p.id] : null;
        return '<tr class="clic' + (p.activo === 'SI' ? '' : ' inactivo') + '" data-id="' + esc(p.id) + '"><td class="sku">' + esc(p.sku) + '</td>' +
          '<td><strong>' + esc(p.nombre) + '</strong>' + etqControlado(p) + (precioReciente(p) ? '<span class="marca-precio" title="El precio cambió ' + esc(fechaHora(p.precio_actualizado)) + '">Precio actualizado</span>' : '') +
          '<div class="sub">' + esc([p.presentacion, pc > 1 ? pc + ' piezas por caja' : ''].filter(Boolean).join(' · ')) + (p.activo === 'SI' ? '' : ' · <b>Inactivo</b>') + '</div></td>' +
          '<td>' + esc(p.categoria || '') + '</td>' +
          '<td class="num">' + (Number(p.precio_general) ? esc(dinero(p.precio_general)) : '') + '</td>' +
          '<td class="num">' + (pc > 1 && Number(p.precio_caja_general) ? esc(dinero(p.precio_caja_general)) : '') + '</td>' +
          (verMin ? '<td class="num">' + (min && Number(min[0]) ? esc(dinero(min[0])) : '') + '</td>' : '') +
          '<td class="num">' + (!res ? '' : (x ? '<b>' + cantidadTexto(x.total, p) + '</b>' + textoCaducadas(x) : '<span class="sub">0</span>')) + '</td>' +
          (porColumna ? ubs.map(function (u) { var n = x ? x.ub[u.id] || 0 : 0; return '<td class="num">' + (n ? n : '<span class="sub">·</span>') + '</td>'; }).join('')
            : (res ? '<td class="sub">' + esc(textoDondeHay(x)) + '</td>' : '')) +
          (editar && res ? '<td>' + (x ? '<button type="button" class="btn-chico" data-lotes="' + esc(p.id) + '">Ver lotes</button>' : '') + '</td>' : '') + '</tr>';
      }, soloActualizados ? 'Ningún producto con precio actualizado en esa búsqueda.' : 'No hay productos con esa búsqueda.', conectarRenglones);
    }
    estado.repintar = pintar;
    conectarModos();
    if (tabla) document.getElementById('catCat').onchange = function () { catFiltro = this.value; recordar({ cat: catFiltro }); pintar(); };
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
      if (!estado.minimos && (estado.minimos = minimosGuardados())) pintar();
      cargarMinimos().then(function () { if (vigente(gen)) pintar(); });
    }
    // v10: dónde hay y cuánto queda (lo guardado se ve al instante y luego se actualiza).
    if (existenciasGuardadas()) pintar();
    cargarExistencias(false).then(function () { if (vigente(gen)) pintar(); }).catch(function (e) { if (vigente(gen) && !estado.ex) avisarError(e); });
    if (conResurtir) cargarFaltantes(gen, pintar);
    enviarPendientes();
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
    { k: 'iva', texto: 'IVA', ver: function (v) { return v ? textoIva(v) : 'El de su categoría'; } },
    { k: 'controlado', texto: 'Controlado', ver: function (v) { return v === 'SI' ? 'Sí' : 'No'; } },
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
      color: 'c-pro', titulo: id ? 'Editar producto' : 'Nuevo producto',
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
        // v14: el IVA (los precios ya lo incluyen; vacío = el de su categoría) y si es controlado se deciden aquí, a la vista.
        '<div class="fila fila-alineada"><div><label for="fpIva">IVA</label><select id="fpIva" name="iva">' + opcionesIva(p.iva || '', p.categoria || '') + '</select></div>' +
        '<div><label for="fpControlado">Medicamento controlado</label><select id="fpControlado" name="controlado">' + opciones([{ valor: '', texto: 'No' }, { valor: 'SI', texto: 'Sí' }], p.controlado === 'SI' ? 'SI' : '') + '</select></div></div>' +
        '<p class="sub" id="fpIvaAyuda">Los precios ya incluyen IVA. Confírmalo con tu contador: medicamentos suelen ir en 0 % y material de curación en 16 %.</p>' +
        (verCostos ? '<div class="fila"><div><label for="fpCosto">Costo por pieza (con IVA)</label><input id="fpCosto" name="costo" type="number" min="0" step="0.01" inputmode="decimal" disabled placeholder="Cargando…"></div>' +
          '<div><label for="fpMargen">Margen mínimo (%)</label><input id="fpMargen" name="margen_min" type="number" min="0" max="1000" step="0.1" inputmode="decimal" disabled placeholder="Cargando…"></div></div>' +
          '<div class="fila"><div><label>Mínimo por pieza</label><input name="precio_min_pieza" type="number" min="0" step="0.01" inputmode="decimal" disabled placeholder="Cargando…"></div>' +
          '<div class="solo-caja solo-caja-precio"><label>Mínimo por caja</label><input name="precio_min_caja" type="number" min="0" step="0.01" inputmode="decimal" disabled placeholder="Cargando…"></div></div>' +
          '<div id="fpCostoIva"></div><div id="fpSugerido"></div>' +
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
    // v14: la opción "El de su categoría" dice cuál es, también si se cambia la categoría.
    document.getElementById('fpCategoria').onchange = function () { var s = document.getElementById('fpIva'); s.innerHTML = opcionesIva(s.value, this.value); };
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
        // v15: producto nuevo desde una factura: ya trae su costo con IVA.
        var propuesto = !id && editarCostos && op.inicial && Number(op.inicial.costo) > 0 ? redondea(op.inicial.costo) : 0;
        if (Number(d.costo) > 0 && d.con_iva === false && Number(d.iva) > 0) document.getElementById('fpCostoIva').innerHTML = '<div class="nota-caja">Este costo se guardó antes de la versión 15: confirma que ya incluye el IVA. Si no, corrígelo.</div>';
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
        if (propuesto) campo('costo').value = propuesto;
        // Los mínimos guardados cuentan como automáticos si coinciden con el cálculo.
        var sug = minimoSugerido(campo('costo').value, margenActual(), piezas());
        var mpv = Number(campo('precio_min_pieza').value) || 0, mcv = Number(campo('precio_min_caja').value) || 0;
        auto.minPieza = !mpv || !!(sug && mpv === sug.pieza);
        auto.minCaja = !mcv || mcv === redondea(mpv * piezas());
        if (propuesto) recalcular('costo');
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
      if (datos.costo !== undefined) datos.costo_con_iva = true;
      if (id) datos.base_actualizado = br.base;
      if (forzar) datos.forzar = true;
      var b = f.querySelector('button[type=submit]'); enviando(b, true);
      var guardado;
      llamar('guardarProducto', datos).then(function (g) {
        guardado = g;
        br.borrar();
        avisar((g && g.sku && !id ? 'Producto guardado con la clave ' + g.sku + '.' : 'Producto guardado.') + (g && g.avisos && g.avisos.length ? ' ' + g.avisos.join(' ') : ''));
        estado.minimos = null;
        cargarMinimos();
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
      color: 'c-pro', titulo: 'Código nuevo',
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
          return '<li class="clic" data-id="' + esc(p.id) + '"><strong>' + esc(p.nombre) + '</strong> <span class="sub"><span class="sku">' + esc(p.sku) + '</span>' + (p.presentacion ? ' · ' + esc(p.presentacion) : '') + '</span></li>';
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
  /** vacio: los campos empiezan vacíos (en Conteo, vacío = no lo conté). */
  function camposCantidad(pref, etiquetas, vacio) {
    var ini = vacio ? '' : '0', mas = vacio ? ' data-vacio="1" placeholder="Sin contar"' : '';
    function bloque(tipo, texto) {
      return '<div class="cantidades"><label>' + esc(texto) + '</label><div class="fila">' +
        '<div class="en-caja oculto"><input name="cajas_' + tipo + '" type="number" min="0" step="1" inputmode="numeric" value="' + ini + '"' + mas + ' disabled aria-label="' + esc(texto) + ' en cajas"><span class="sub">cajas</span></div>' +
        '<div><input name="cant_' + tipo + '" type="number" min="0" step="1" inputmode="numeric" value="' + ini + '"' + mas + ' aria-label="' + esc(texto) + ' en piezas"><span class="sub unidad-pz">piezas</span></div></div>' +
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
      if (pc <= 1) inp.value = inp.dataset.vacio ? '' : 0;
    });
    Array.prototype.forEach.call(form.querySelectorAll('.unidad-pz'), function (el) { el.textContent = pc > 1 ? 'piezas sueltas' : 'piezas'; });
    ['facturada', 'no_facturada'].forEach(function (t) {
      var cajas = form.querySelector('[name=cajas_' + t + ']');
      var piezas = form.querySelector('[name=cant_' + t + ']');
      var total = (pc > 1 ? (Number(cajas.value) || 0) * pc : 0) + (Number(piezas.value) || 0);
      document.getElementById(pref + 'Tot_' + t).textContent = piezas.dataset.vacio && cajas.value === '' && piezas.value === '' ? 'Sin contar: se queda como está.' : (pc > 1 ? '= ' + total + ' piezas (caja de ' + pc + ')' : '');
    });
  }

  function limpiarCantidades(form) {
    Array.prototype.forEach.call(form.querySelectorAll('.cantidades input'), function (el) { el.value = el.dataset.vacio ? '' : 0; });
  }

  // ---------- Almacenes (v10: antes "Mover") ----------
  //
  // Lista de almacenes y camionetas. Al entrar a uno: Mover productos, Entradas y Conteo (según el perfil),
  // lo que hay ahí y, para el administrador, editar sus datos. Agregar almacén o camioneta también va aquí.

  function vistaAlmacenes(st) {
    var gen = estado.gen;
    var editarUb = puedeP('almacenes', 'EDITAR');
    $vista.innerHTML = '<h2>Almacenes</h2><div id="exEstado" class="sub estado-datos" role="status"></div><div id="almPend"></div>' +
      '<ul id="almLista" class="lista almacenes"></ul>' +
      (editarUb ? '<button class="btn sec" type="button" id="almNuevo">Agregar almacén o camioneta</button>' : '');
    function pintar() {
      if (!vigente(gen)) return;
      pintarPendientes(document.getElementById('almPend'));
      var cuenta = {};
      if (estado.ex) estado.ex.filas.forEach(function (e) {
        var n = (Number(e.F) || 0) + (Number(e.NF) || 0);
        if (!n) return;
        var c = cuenta[e.ubicacion_id] || (cuenta[e.ubicacion_id] = { piezas: 0, prods: {} });
        c.piezas += n; c.prods[e.producto_id] = 1;
      });
      var est = document.getElementById('exEstado');
      if (est) est.textContent = estado.ex && (Date.now() - estado.ex.t > 2 * 60000 || estado.sinSenal) ? 'Existencias de ' + haceCuanto(estado.ex.t) : '';
      var lista = estado.ubicaciones.filter(function (u) { return u.activo === 'SI' || editarUb; });
      document.getElementById('almLista').innerHTML = lista.length ? lista.map(function (u) {
        var c = cuenta[u.id];
        var vehiculo = [u.modelo, u.placas ? 'placas ' + u.placas : ''].filter(Boolean).join(' · ');
        return '<li class="clic" data-id="' + esc(u.id) + '"><div class="con-sello">' + sello(u.tipo === 'CAMIONETA' ? 'camioneta' : 'almacenes') + '<div><strong>' + esc(u.nombre) + '</strong> <span class="etq">' + esc(NOMBRE_TIPO[u.tipo] || u.tipo) + '</span>' +
          (u.activo === 'SI' ? '' : ' <span class="etq">Inactivo</span>') + (vehiculo ? '<div class="sub">' + esc(vehiculo) + '</div>' : '') +
          (u.responsable ? '<div class="sub">Responsable: ' + esc(u.responsable) + '</div>' : '') +
          (estado.ex ? '<div class="sub">' + (c ? Object.keys(c.prods).length + ' productos · ' + c.piezas + ' piezas' : 'Sin existencias') + '</div>' : '') + '</div></div></li>';
      }).join('') : '<li>No tienes almacenes asignados.</li>';
      Array.prototype.forEach.call(document.querySelectorAll('#almLista li[data-id]'), function (li) {
        li.onclick = function () { abrir({ p: 'almacen', id: li.dataset.id }); };
      });
    }
    estado.repintar = pintar;
    if (editarUb) document.getElementById('almNuevo').onclick = function () { formUbicacion('', function () { if (vigente(gen)) pintar(); }); };
    existenciasGuardadas();
    pintar();
    cargarExistencias(false).then(function () { if (vigente(gen)) pintar(); }).catch(function (e) { if (vigente(gen) && !estado.ex) avisarError(e); });
    enviarPendientes();
  }

  /** Un almacén o camioneta: Mover productos, Entradas, Conteo y lo que hay ahí. */
  function vistaAlmacen(st) {
    var gen = estado.gen;
    var u = estado.ubicaciones.filter(function (x) { return x.id === st.id; })[0];
    if (!u) { $vista.innerHTML = '<div class="panel"><p>Ese almacén ya no está en tu lista.</p><button class="btn sec" type="button" id="volver">Volver</button></div>'; document.getElementById('volver').onclick = function () { regresar('almacenes'); }; return; }
    var acciones = [
      { id: 'mover', texto: 'Mover productos', ayuda: 'De este almacén a otro o a una camioneta', ver: puedeP('mover', 'EDITAR') },
      { id: 'entradas', texto: 'Entradas', ayuda: 'Mercancía que llega (factura XML o a mano)', ver: puedeP('entradas', 'EDITAR') },
      { id: 'conteo', texto: 'Conteo', ayuda: 'Lo que hay físicamente de un lote', ver: puedeP('contar', 'EDITAR') }
    ].filter(function (a) { return a.ver; });
    // v11: camioneta: surtirla (Almacén) y descargarla (su vendedor o Almacén).
    var esCam = u.tipo === 'CAMIONETA';
    var esPropia = esCam && !!miCamioneta() && miCamioneta().id === u.id && !/^(ADMIN|DIRECCION|ALMACEN)$/.test(rolEf());
    if (esCam && (puedeP('mover', 'EDITAR') || (esPropia && puedeP('surtir_propia', 'EDITAR')))) acciones.push({ id: 'surtir', texto: 'Surtir camioneta', ayuda: 'Lo vendido desde la última carga y lo que está bajo su mínimo' });
    if (esCam && (esPropia || puedeP('mover', 'EDITAR'))) acciones.push({ id: 'descargar', texto: 'Descargar camioneta', ayuda: 'Escanea lo que deja en el almacén; el almacén lo recibe' });
    var vehiculo = [u.modelo, u.placas ? 'placas ' + u.placas : ''].filter(Boolean).join(' · ');
    $vista.innerHTML = '<button class="btn-chico volver-chico" id="volver" type="button">← Almacenes</button>' +
      '<div class="titulo-lapiz"><h2>' + esc(u.nombre) + '</h2>' + (puedeP('almacenes', 'EDITAR') ? lapiz('almEditar', 'Editar datos de ' + u.nombre) : '') + '</div><div class="sub">' + esc([NOMBRE_TIPO[u.tipo] || u.tipo, vehiculo].filter(Boolean).join(' · ')) + '</div>' +
      (esCam ? (puedeP('almacenes', 'EDITAR') ? '<button type="button" class="renglon-vendedor" id="almVendedor">Vendedor: <strong>' + esc(u.responsable || 'sin asignar') + '</strong></button>' : '<div class="sub">Vendedor: ' + esc(u.responsable || 'sin asignar') + '</div>') : '') +
      '<div class="alm-acciones">' + acciones.map(function (a) {
        return '<button type="button" class="alm-accion" data-accion="' + a.id + '"><strong>' + esc(a.texto) + '</strong><span class="sub">' + esc(a.ayuda) + '</span></button>';
      }).join('') + '</div>' +
      '<div id="almPendientes"></div>' +
      '<h3>Lo que hay aquí</h3><div class="panel">' + buscador('almBus', 'almEsc', st.q || '', 'Buscar en este almacén') + '</div>' +
      '<ul id="almProd" class="lista"><li>Cargando…</li></ul><div id="almMas"></div>';
    document.getElementById('volver').onclick = function () { regresar('almacenes'); };
    Array.prototype.forEach.call(document.querySelectorAll('.alm-accion'), function (b) {
      b.onclick = function () { abrir(b.dataset.accion === 'surtir' || b.dataset.accion === 'descargar' ? { p: b.dataset.accion, id: u.id } : { p: b.dataset.accion, ub: u.id }); };
    });
    pintarPendientesAlmacen(u, gen, esPropia);
    var be = document.getElementById('almEditar');
    if (be) be.onclick = function () { formUbicacion(u.id, function () { if (vigente(gen)) mostrar(history.state); }); };
    var bv = document.getElementById('almVendedor');
    if (bv) bv.onclick = function () { formUbicacion(u.id, function () { if (vigente(gen)) mostrar(history.state); }, 'ubResp'); };
    function pintar() {
      if (!vigente(gen) || !estado.ex) return;
      var q = document.getElementById('almBus').value.trim();
      var porProd = {};
      estado.ex.filas.forEach(function (e) {
        if (e.ubicacion_id !== u.id) return;
        var n = (Number(e.F) || 0) + (Number(e.NF) || 0);
        if (!n) return;
        var x = porProd[e.producto_id] || (porProd[e.producto_id] = { F: 0, NF: 0 });
        x.F += Number(e.F) || 0; x.NF += Number(e.NF) || 0;
      });
      var prods = (q ? buscarProductos(q) : estado.productos).filter(function (p) { return porProd[p.id]; });
      listaPorBloques(document.getElementById('almProd'), document.getElementById('almMas'), prods, function (p) {
        var x = porProd[p.id];
        return '<li class="clic" data-id="' + esc(p.id) + '"><strong>' + esc(p.nombre) + '</strong>' + etqControlado(p) + ' <span class="sub sku">' + esc(p.sku) + '</span>' +
          '<div class="cant"><span>Facturado: <b>' + cantidadTexto(x.F, p) + '</b></span><span>No facturado: <b>' + cantidadTexto(x.NF, p) + '</b></span></div></li>';
      }, q ? 'Nada con esa búsqueda en este almacén.' : 'No hay existencias aquí.', function () {
        Array.prototype.forEach.call(document.querySelectorAll('#almProd li[data-id]'), function (li) {
          if (!li.onclick) li.onclick = function () { detalleProducto(li.dataset.id); };
        });
      });
    }
    estado.repintar = pintar;
    document.getElementById('almBus').oninput = function () { recordar({ q: this.value }); pintar(); };
    conEscaner('almEsc', function (codigo) {
      if (!vigente(gen)) return;
      var p = productoPorCodigo(codigo);
      var caja = document.getElementById('almBus');
      caja.value = p ? String(p.codigo_barras || p.codigo_caja || p.sku) : codigoParaGuardar(codigo);
      recordar({ q: caja.value });
      pintar();
      if (!p) avisar('Ningún producto tiene el código ' + codigo + '.', true);
    });
    existenciasGuardadas();
    pintar();
    cargarExistencias(false).then(function () { if (vigente(gen)) pintar(); }).catch(function (e) {
      if (!vigente(gen)) return;
      if (!estado.ex) document.getElementById('almProd').innerHTML = '<li>' + esc(errorTexto(e)) + '</li>';
    });
  }

  /** Encabezado de Mover, Entradas o Conteo cuando se abren desde un almacén. */
  function desdeAlmacen(st) {
    if (!st || !st.ub || nivel() < 2) return '';
    return '<button class="btn-chico volver-chico" id="volverAlm" type="button">← ' + esc(nombreUbicacion(st.ub)) + '</button>';
  }
  function conectarDesdeAlmacen() {
    var b = document.getElementById('volverAlm');
    if (b) b.onclick = function () { history.back(); };
  }

  // ---------- mover (entre almacenes, a camionetas y devoluciones) ----------

  function vistaMover(st) {
    st = st || {};
    var gen = estado.gen;
    var general = estado.ubicaciones.filter(function (u) { return u.tipo === 'GENERAL'; })[0];
    var origen0 = st.ub && estado.ubicaciones.some(function (u) { return u.id === st.ub; }) ? st.ub : (general ? general.id : '');
    $vista.innerHTML = desdeAlmacen(st) + '<h2>Mover productos</h2><form id="fMov" class="panel">' +
      '<div class="fila"><div><label for="movOrigen">De</label><select id="movOrigen" name="origen_id" required>' + opcionesUbicaciones(origen0) + '</select></div>' +
      '<div><label for="movDestino">A</label><select id="movDestino" name="destino_id" required>' + opcionesUbicaciones('') + '</select></div></div>' +
      '<label for="movBus">Producto</label>' + buscador('movBus', 'movEsc', '') +
      '<select name="producto_id" id="movProd" required aria-label="Producto">' + opcionesProductos('') + '</select>' +
      '<label>Lote</label><select name="lote_id" id="movLote"><option value="">Automático (primero el que caduca antes)</option></select>' +
      camposCantidad('mov', ['Facturado', 'No facturado']) +
      '<label>Nota (opcional)</label><input name="nota" maxlength="200">' +
      '<div id="movDisp" class="sub"></div>' +
      '<button class="btn" type="submit">Mover</button></form><div id="movRes"></div>';
    var f = document.getElementById('fMov');
    conectarDesdeAlmacen();

    function cargarLotes() {
      if (!vigente(gen)) return;
      var prod = document.getElementById('movProd').value;
      var origen = document.getElementById('movOrigen').value;
      var sel = document.getElementById('movLote');
      ajustarCantidades(f, 'mov', productoPorId(prod));
      sel.innerHTML = '<option value="">Automático (primero el que caduca antes)</option>'; unaOpcion(sel, 'automatico');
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
            o.textContent = 'Lote ' + e.lote + ' · cad. ' + (fechaDMA(e.caducidad) || 's/f') + ' · F ' + e.F + ' / NF ' + e.NF;
            sel.appendChild(o);
          });
        if (antes && Array.prototype.some.call(sel.options, function (o) { return o.value === antes; })) sel.value = antes;
        unaOpcion(sel, 'automatico'); // v17: un solo lote se ve escrito; el servidor lo toma solo
        document.getElementById('movDisp').textContent = 'Disponible en el origen: facturado ' + tf + ', no facturado ' + tnf + ' piezas' +
          (Date.now() - estado.ex.t > 2 * 60000 ? ' (existencias de ' + haceCuanto(estado.ex.t) + ').' : '.');
      }
      if (existenciasGuardadas()) pintarLotes();
      cargarExistencias(false).then(pintarLotes).catch(function (e) { if (vigente(gen) && !estado.ex) avisarError(e); });
    }
    // v17: a dónde va no ofrece el mismo lugar; si solo queda uno, se pone solo.
    function destinos() {
      var d = document.getElementById('movDestino'), o = document.getElementById('movOrigen').value;
      d.innerHTML = opcionesUbicaciones(d.value === o ? '' : d.value, function (u) { return u.id !== o; });
      unaOpcion(d);
    }
    unaOpcion(document.getElementById('movOrigen')); destinos();
    document.getElementById('movProd').onchange = cargarLotes;
    document.getElementById('movOrigen').onchange = function () { destinos(); cargarLotes(); };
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
        if (!vigente(gen)) { // ya cambió de pantalla: de todos modos se avisa y se actualizan las existencias
          avisar(x.pendiente ? 'Sin señal: se guardó en el teléfono y se envía solo al volver la señal.' : 'Movimiento guardado: ' + resumen + '.');
          if (!x.pendiente) cargarExistencias(true).catch(function () {});
          return;
        }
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
          return 'Lote ' + esc(l.lote) + ' (cad. ' + esc(fechaDMA(l.caducidad) || 's/f') + ') · F ' + esc(l.cant_facturada) + ' · NF ' + esc(l.cant_no_facturada);
        }).join('<br>') + '</div>';
        cargarExistencias(true).then(cargarLotes, function () {});
      }).catch(function (e) { enviando(b, false); avisarError(e); });
    };
  }

  // ---------- conteo físico ----------

  function formularioNuevo(codigo, gen, alElegir) {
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
      '<div class="fila"><div><label for="cnIva">IVA</label><select id="cnIva">' + opcionesIva('', '') + '</select></div>' +
      '<div><label for="cnControlado">Medicamento controlado</label><select id="cnControlado">' + opciones([{ valor: '', texto: 'No' }, { valor: 'SI', texto: 'Sí' }], '') + '</select></div></div>' +
      '<button class="btn" type="button" id="cnGuardar">Guardar y volver al conteo</button>' +
      '<button class="btn sec" type="button" id="cnCancelar">Cancelar</button></div>';
    document.getElementById('cnNombre').focus();
    function clave() { document.getElementById('cnClave').textContent = 'Clave que se genera: ' + claveSiguiente(abrevCategoria(document.getElementById('cnCategoria').value)) + '.'; }
    document.getElementById('cnCategoria').onchange = function () { clave(); var s = document.getElementById('cnIva'); s.innerHTML = opcionesIva(s.value, this.value); };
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
        piezas_caja: document.getElementById('cnPiezas').value, requiere_lote: document.getElementById('cnLote').value,
        iva: document.getElementById('cnIva').value, controlado: document.getElementById('cnControlado').value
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

  // ---------- v15: conteo por partes (por estante o en varios días) ----------

  function modoConteo(partes) {
    return '<div class="seg modo-conteo" role="group" aria-label="Forma de contar"><button type="button" class="chip' + (partes ? '' : ' activo') + '" data-partes="" aria-pressed="' + !partes + '">Un producto</button><button type="button" class="chip' + (partes ? ' activo' : '') + '" data-partes="1" aria-pressed="' + !!partes + '">Por partes</button></div>';
  }
  function conectarModoConteo(st) {
    Array.prototype.forEach.call(document.querySelectorAll('.modo-conteo button'), function (b) {
      b.onclick = function () {
        var x = Object.assign({}, st, { partes: b.dataset.partes ? 1 : 0, cp: '', n: nivel() });
        if (!!st.partes === !!x.partes) return;
        history.replaceState(x, ''); mostrar(x);
      };
    });
  }
  var conteoEstante = ''; // el estante se queda puesto entre un producto y otro
  function partesEnCola(id) { return pendientes().filter(function (x) { return x.accion === 'agregarParteConteo' && x.datos.conteo_id === id; }); }

  function vistaConteoPartes(st) {
    if (st.cp) return vistaUnConteo(st);
    var gen = estado.gen;
    $vista.innerHTML = desdeAlmacen(st) + '<h2>Conteo físico</h2>' + modoConteo(true) +
      '<p class="sub">Cuenta por estante o en varios días. Lo contado se va guardando y las existencias no cambian hasta que termines. Lo que no cuentes se queda como está.</p>' +
      '<ul class="lista" id="cpAbiertos"><li>Cargando…</li></ul>' +
      '<form class="panel" id="fCp"><h3>Empezar un conteo</h3><label for="cpUb">Ubicación</label><select id="cpUb" required>' + opcionesUbicaciones(st.ub || '') + '</select>' +
      '<label for="cpNom">Nombre (opcional)</label><input id="cpNom" maxlength="60" placeholder="Ej. Conteo de enero"><button type="submit" class="btn">Empezar</button></form>';
    conectarDesdeAlmacen(); conectarModoConteo(st); unaOpcion(document.getElementById('cpUb'));
    function entrar(c) { conteoEstante = ''; abrir({ p: 'conteo', partes: 1, cp: c.id, cpn: c.nombre, cpu: c.ubicacion_id }); }
    document.getElementById('fCp').onsubmit = function (ev) {
      ev.preventDefault();
      var ub = document.getElementById('cpUb').value, b = this.querySelector('button[type=submit]');
      if (!ub) return avisar('Elige la ubicación.', true);
      enviando(b, true);
      llamar('iniciarConteo', { ubicacion_id: ub, nombre: document.getElementById('cpNom').value.trim() }).then(function (c) { if (vigente(gen)) entrar(c); }).catch(function (e) { enviando(b, false); avisarError(e); });
    };
    alInstante('conteosAbiertos', {}, cajaDe('cpAbiertos', gen), function (l) {
      var ul = document.getElementById('cpAbiertos');
      ul.innerHTML = l.length ? l.map(function (c, i) {
        return '<li class="clic" data-cp="' + i + '"><div class="mov-cab"><strong>' + esc(c.nombre) + '</strong><span class="etq pronto">Abierto</span></div><div class="sub">' + esc(c.ubicacion) + ' · empezó el ' + esc(fechaHora(c.creado)) + (c.quien ? ' · ' + esc(c.quien) : '') + '</div><div class="cant"><span>Contados: <b>' + cuantas(c.productos, 'producto') + '</b></span>' + (c.estantes ? '<span>En <b>' + cuantas(c.estantes, 'estante') + '</b></span>' : '') + '</div></li>';
      }).join('') : '<li class="sub">No hay conteos abiertos.</li>';
      Array.prototype.forEach.call(ul.querySelectorAll('[data-cp]'), function (li) { li.onclick = function () { entrar(l[Number(li.dataset.cp)]); }; });
    }, function (e) { document.getElementById('cpAbiertos').innerHTML = '<li class="error-txt">' + esc(errorTexto(e)) + '</li>'; });
  }

  function vistaUnConteo(st) {
    var gen = estado.gen, datos = null, codigoNuevo = '';
    $vista.innerHTML = '<button class="btn-chico volver-chico" id="volver" type="button">← Conteos</button><h2>' + esc(st.cpn || 'Conteo') + '</h2><p class="sub">' + esc(nombreUbicacion(st.cpu)) + '. Si un producto está en dos estantes, cuéntalo en el mismo conteo: se suma.</p>' +
      '<form id="fParte" class="panel"><label for="cpEst">Estante o lugar (opcional)</label><input id="cpEst" name="estante" maxlength="40" value="' + esc(conteoEstante) + '" placeholder="Ej. Estante 3">' +
      '<label for="conBus">Producto</label>' + buscador('conBus', 'conEsc', '') + '<select name="producto_id" id="conProd" required aria-label="Producto">' + opcionesProductos('') + '</select>' +
      '<div id="conNuevo"></div><div id="cpCodigos"></div>' +
      '<div class="fila"><div><label for="cpLote">Lote</label><input id="cpLote" name="lote" maxlength="40"></div><div><label for="cpCad">Caducidad</label><input id="cpCad" name="caducidad" type="date"></div></div>' +
      camposCantidad('cp', ['Facturado contado', 'No facturado contado'], true) + '<p class="sub">Lo vacío no se cambia; si contaste y no hay, escribe 0.</p>' +
      '<button class="btn" type="submit">Agregar al conteo</button></form>' +
      '<div id="cpPend"></div><h3>Contado hasta ahora</h3><ul class="lista" id="cpPartes"><li>Cargando…</li></ul>' +
      '<div class="fila botones"><button type="button" class="btn sec" id="cpCancelar">Cancelar conteo</button><button type="button" class="btn" id="cpTerminar">Revisar y terminar</button></div>';
    document.getElementById('volver').onclick = function () { regresar('conteo'); };
    var f = document.getElementById('fParte');
    function elegido() { return productoPorId(document.getElementById('conProd').value); }
    function alElegir() {
      if (!vigente(gen)) return;
      ajustarCantidades(f, 'cp', elegido());
      if (!codigoNuevo) document.getElementById('conNuevo').innerHTML = '';
      pintarCodigos();
    }
    document.getElementById('conProd').onchange = alElegir;
    document.getElementById('cpEst').oninput = function () { conteoEstante = this.value; };
    f.querySelector('.cantidades').parentNode.oninput = function () { ajustarCantidades(f, 'cp', elegido()); };
    filtrarSelector('conBus', 'conProd', alElegir);
    ajustarCantidades(f, 'cp', null);

    /** El producto elegido no tiene código de pieza o de caja: se escanea y se guarda aquí mismo. */
    function pintarCodigos() {
      var caja = document.getElementById('cpCodigos'), p = elegido();
      if (!p) { caja.innerHTML = codigoNuevo ? '<div class="nota-caja">Elige arriba de qué producto es el código <b>' + esc(codigoNuevo) + '</b>.</div>' : ''; return; }
      var faltan = [];
      if (!p.codigo_barras) faltan.push(['PIEZA', 'de la pieza']);
      if (Number(p.piezas_caja) > 1 && !p.codigo_caja) faltan.push(['CAJA', 'de la caja de ' + p.piezas_caja]);
      if (!faltan.length) { caja.innerHTML = codigoNuevo ? '<div class="nota-caja">' + esc(p.nombre) + ' ya tiene sus códigos. El código ' + esc(codigoNuevo) + ' no se guardó.</div>' : ''; return; }
      caja.innerHTML = '<div class="nota-caja"><b>Le falta el código de barras.</b> Escanéalo ahora y queda guardado.' + faltan.map(function (x) {
        return '<label for="cpC' + x[0] + '">Código ' + esc(x[1]) + '</label><div class="con-boton"><div class="buscador"><input id="cpC' + x[0] + '" autocomplete="off" maxlength="40" value="' + esc(codigoNuevo) + '">' + botonEscaner('cpE' + x[0]) + '</div><button type="button" class="btn-chico" data-codigo="' + x[0] + '">Guardar código</button></div>';
      }).join('') + '</div>';
      faltan.forEach(function (x) { conEscaner('cpE' + x[0], function (cod) { var el = document.getElementById('cpC' + x[0]); if (el) el.value = codigoParaGuardar(cod); }); });
      Array.prototype.forEach.call(caja.querySelectorAll('[data-codigo]'), function (b) {
        b.onclick = function () {
          var cod = codigoParaGuardar(document.getElementById('cpC' + b.dataset.codigo).value);
          if (!cod) return avisar('Escanea o escribe el código.', true);
          var de = codigoInfo(cod);
          if (de && de.p.id !== p.id) return avisar('Ese código ya es de ' + de.p.nombre + '.', true);
          enviando(b, true, '…');
          llamar('codigoDesdeConteo', { producto_id: p.id, codigo: cod, tipo: b.dataset.codigo }).then(function () { return cargarBase(); }).then(function () {
            avisar('Código guardado en ' + p.nombre + '.');
            codigoNuevo = '';
            if (vigente(gen)) alElegir();
          }).catch(function (e) { enviando(b, false); avisarError(e); });
        };
      });
    }
    conEscaner('conEsc', function (codigo) {
      if (!vigente(gen)) return;
      codigoNuevo = '';
      elegirPorCodigo('conProd', codigo, function (info) {
        document.getElementById('conBus').value = '';
        alElegir();
        if (info && info.lote) f.querySelector('[name=lote]').value = info.lote;
        if (info && info.caducidad) f.querySelector('[name=caducidad]').value = info.caducidad;
      }, function (cod) {
        var alta = puedeP('productos', 'EDITAR'), rapido = puedeP('registrar_conteo', 'EDITAR');
        document.getElementById('conBus').value = '';
        document.getElementById('conNuevo').innerHTML = '<div class="nota-caja">Código leído, no está en tu catálogo: <b>' + esc(codigoParaGuardar(cod)) + '</b><div class="acciones"><button type="button" class="btn-chico" id="cpEsDe">Es de un producto del catálogo</button>' + (alta || rapido ? '<button type="button" class="btn-chico" id="cpEsNuevo">Es un producto nuevo</button>' : '') + '</div></div>';
        document.getElementById('cpEsDe').onclick = function () { codigoNuevo = codigoParaGuardar(cod); document.getElementById('conNuevo').innerHTML = ''; document.getElementById('conProd').value = ''; pintarCodigos(); document.getElementById('conBus').focus(); };
        var n = document.getElementById('cpEsNuevo');
        if (n) n.onclick = function () {
          if (!alta) return formularioNuevo(cod, gen, alElegir);
          formProducto('', { inicial: { codigo_barras: codigoParaGuardar(cod) }, alGuardar: function (p) {
            if (!p || !vigente(gen)) return;
            var sel = document.getElementById('conProd'); sel.innerHTML = opcionesProductos(p.id); sel.value = p.id; alElegir();
          } });
        };
      });
    });
    f.onsubmit = function (ev) {
      ev.preventDefault();
      var d = formulario('fParte'), p = elegido();
      if (!p) return avisar('Elige el producto.', true);
      if (p.requiere_lote === 'SI' && (!d.lote.trim() || !d.caducidad)) return avisar('Escribe el lote y la caducidad de la etiqueta.', true);
      if (!['cajas_facturada', 'cant_facturada', 'cajas_no_facturada', 'cant_no_facturada'].some(function (k) { return d[k] !== undefined && d[k] !== ''; })) return avisar('Escribe cuántas piezas contaste (0 si no hay).', true);
      d.conteo_id = st.cp;
      d.fecha_tel = horaTelefono();
      var b = f.querySelector('button[type=submit]'); enviando(b, true);
      guardarOEncolar('agregarParteConteo', d, 'Conteo: ' + p.nombre + (d.lote ? ', lote ' + d.lote : ''), 'envio_id').then(function (x) {
        avisar(x.pendiente ? 'Sin señal: quedó guardado en el teléfono y se envía solo.' : 'Agregado: ' + p.nombre + '.');
        if (!vigente(gen)) return;
        enviando(b, false);
        ['lote', 'caducidad'].forEach(function (n) { f.querySelector('[name=' + n + ']').value = ''; });
        limpiarCantidades(f);
        var sel = document.getElementById('conProd'); sel.innerHTML = opcionesProductos(''); sel.value = ''; document.getElementById('conBus').value = '';
        codigoNuevo = ''; alElegir(); cargar();
      }).catch(function (e) { enviando(b, false); avisarError(e); });
    };

    function dePiezas(x) { return [x.F !== '' ? x.F + ' facturadas' : '', x.NF !== '' ? x.NF + ' no facturadas' : ''].filter(Boolean).join(' y '); }
    function pintarPartes() {
      var ul = document.getElementById('cpPartes');
      pintarPend();
      ul.innerHTML = datos && datos.partes.length ? datos.partes.map(function (x) {
        return '<li><div class="mov-cab"><strong>' + esc(x.nombre) + '</strong><button type="button" class="enlace" data-quitar="' + esc(x.id) + '" aria-label="Quitar ' + esc(x.nombre) + '">Quitar</button></div><div class="sub">' + esc([x.estante, x.lote ? 'Lote ' + x.lote : 'Sin lote', x.caducidad ? 'cad. ' + fechaDMA(x.caducidad) : ''].filter(Boolean).join(' · ')) + '</div><div>' + esc(dePiezas(x)) + '</div><div class="sub">' + esc(fechaHora(x.fecha)) + (x.quien ? ' · ' + esc(x.quien) : '') + '</div></li>';
      }).join('') : '<li class="sub">Todavía no hay nada contado.</li>';
      Array.prototype.forEach.call(ul.querySelectorAll('[data-quitar]'), function (b) {
        b.onclick = function () { enviando(b, true, '…'); llamar('quitarParteConteo', { id: b.dataset.quitar }).then(cargar).catch(function (e) { enviando(b, false); avisarError(e); }); };
      });
    }
    function pintarPend() {
      var n = partesEnCola(st.cp).length;
      document.getElementById('cpPend').innerHTML = n ? '<div class="nota-caja">' + (n === 1 ? '1 renglón' : n + ' renglones') + ' en el teléfono, por enviar. Se necesitan enviados para terminar.</div>' : '';
    }
    function cargar() {
      pintarPend();
      return alInstante('verConteo', { id: st.cp }, cajaDe('cpPartes', gen), function (r) { datos = r; pintarPartes(); }, function (e) { document.getElementById('cpPartes').innerHTML = '<li class="error-txt">' + esc(errorTexto(e)) + '</li>'; });
    }
    document.getElementById('cpCancelar').onclick = function () {
      confirmar('¿Cancelar este conteo?', '<p>Se descarta lo contado. Las existencias se quedan como están.</p>', 'Cancelar conteo', function (b) {
        enviando(b, true);
        llamar('cancelarConteo', { id: st.cp }).then(function () { avisar('Conteo cancelado. Nada cambió.'); cerrarVentana(false, function () { regresar('conteo'); }); }).catch(function (e) { enviando(b, false); avisarError(e); });
      }, true);
    };
    document.getElementById('cpTerminar').onclick = function () {
      var b = this;
      if (partesEnCola(st.cp).length) return avisar('Falta enviar lo que contaste sin señal. Espera a que se envíe.', true);
      enviando(b, true, 'Revisando…');
      llamar('verConteo', { id: st.cp }).then(function (r) {
        enviando(b, false);
        if (!vigente(gen)) return;
        datos = r; pintarPartes();
        if (!r.juntos.length) return avisar('Todavía no hay nada contado.', true);
        revisarConteo(r);
      }).catch(function (e) { enviando(b, false); avisarError(e); });
    };
    /** Antes de cambiar existencias: qué cambia, qué se movió mientras se contaba y qué falta por contar. */
    function revisarConteo(r) {
      var cambian = r.juntos.filter(function (g) { return g.queda_f !== g.hay_f || g.queda_nf !== g.hay_nf; }), revueltos = r.juntos.filter(function (g) { return g.revuelto; });
      function celda(hay, queda) { return queda === hay ? String(hay) : hay + ' → <b>' + queda + '</b> <span class="sub">(' + conSigno(queda - hay) + ')</span>'; }
      ventana({ color: 'c-pro', titulo: 'Terminar conteo', html: '<p><strong>' + cuantas(cambian.length, 'lote') + '</strong> ' + (cambian.length === 1 ? 'cambia' : 'cambian') + ' de ' + r.juntos.length + ' contados en ' + esc(r.ubicacion) + '.</p>' +
        (revueltos.length ? '<div class="nota-caja aviso-fuerte">Se vendieron o movieron mientras los contabas en varios estantes: ' + esc(revueltos.map(function (g) { return g.nombre; }).join(', ')) + '. Conviene quitarlos y volver a contarlos.</div>' : '') +
        (cambian.length ? '<div class="tabla-scroll"><table class="antes-despues"><tr><th>Producto</th><th>Facturado</th><th>No facturado</th></tr>' + cambian.slice(0, 200).map(function (g) {
          return '<tr class="cambia"><td>' + esc(g.nombre) + '<div class="sub">' + esc([g.lote ? 'Lote ' + g.lote : 'Sin lote', g.estantes.join(', '), g.mov ? 'ya descuenta lo movido después' : ''].filter(Boolean).join(' · ')) + '</div></td><td>' + celda(g.hay_f, g.queda_f) + '</td><td>' + celda(g.hay_nf, g.queda_nf) + '</td></tr>';
        }).join('') + '</table></div>' : '<p>Todo coincide: no cambia nada.</p>') +
        (r.sin_contar_n ? '<details><summary>' + cuantas(r.sin_contar_n, 'lote') + ' de estos productos sin contar</summary><p class="sub">Se quedan como están. Si ya no existen, cuéntalos en 0.</p><ul class="lista">' + r.sin_contar.map(function (x) { return '<li>' + esc(x.nombre) + ' · lote ' + esc(x.lote) + ': ' + (x.F + x.NF) + ' piezas</li>'; }).join('') + '</ul></details>' : '') +
        '<div class="fila botones"><button type="button" class="btn sec" id="ctNo">Seguir contando</button><button type="button" class="btn" id="ctSi">Terminar y guardar</button></div>' });
      document.getElementById('ctNo').onclick = function () { cerrarVentana(); };
      document.getElementById('ctSi').onclick = function () {
        var b = this, van = 0, total = r.juntos.length, cambiaron = 0;
        enviando(b, true, 'Guardando…');
        (function sigue(otra) {
          var d = { id: st.cp }; if (otra) d.sigue = true;
          llamar('terminarConteo', d).then(function (x) {
            van += x.revisados; cambiaron += x.cambiaron;
            if (x.faltan) { if (b.isConnected) b.textContent = 'Guardando ' + van + ' de ' + total + '…'; return sigue(true); }
            cargarExistencias(true).catch(function () {});
            avisar('Conteo terminado: ' + (cambiaron ? cuantas(cambiaron, 'lote') + (cambiaron === 1 ? ' cambió.' : ' cambiaron.') : 'todo coincidía.'));
            cerrarVentana(false, function () { regresar('conteo'); });
          }).catch(function (e) { enviando(b, false); avisar(errorTexto(e) + (van ? ' Ya se guardaron ' + van + ' de ' + total + '; vuelve a tocar "Terminar" para seguir.' : ''), true); });
        })(false);
      };
    }
    estado.repintar = null;
    cargar();
    cargarExistencias(false).catch(function () {});
  }

  function vistaConteo(st) {
    st = st || {};
    var gen = estado.gen;
    if (st.partes) return vistaConteoPartes(st);
    var registrar = puedeP('registrar_conteo', 'EDITAR');
    $vista.innerHTML = desdeAlmacen(st) + '<h2>Conteo físico</h2>' + modoConteo(false) + '<p class="sub">Escribe lo que hay físicamente de un lote en una ubicación. El sistema guarda la diferencia como movimiento.</p>' +
      '<form id="fCon" class="panel">' +
      '<label>Ubicación</label><select name="ubicacion_id" required>' + opcionesUbicaciones(st.ub || '') + '</select>' +
      '<label for="conBus">Producto</label>' + buscador('conBus', 'conEsc', '') +
      '<select name="producto_id" id="conProd" required aria-label="Producto">' + opcionesProductos('') + '</select>' +
      '<div id="conNuevo"></div>' +
      '<div class="fila"><div><label>Lote</label><input name="lote" maxlength="40"></div>' +
      '<div><label>Caducidad</label><input name="caducidad" type="date"></div></div>' +
      camposCantidad('con', ['Facturado contado', 'No facturado contado'], true) +
      '<p class="sub">Escribe solo lo que contaste. Lo vacío no se cambia; si contaste y no hay, escribe 0.</p>' +
      '<label>Nota (opcional)</label><input name="nota" maxlength="200">' +
      '<button class="btn" type="submit">Guardar conteo</button></form>';
    var f = document.getElementById('fCon');
    conectarDesdeAlmacen(); conectarModoConteo(st); unaOpcion(f.querySelector('[name=ubicacion_id]'));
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
      document.getElementById('conRegistrar').onclick = function () { formularioNuevo(codigo, gen, alElegir); };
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
      var datos = formulario('fCon');
      var prod = productoPorId(datos.producto_id);
      if (!prod) return avisar('Elige el producto.', true);
      var antes = antesDeContar(datos), despues = {};
      ['facturada', 'no_facturada'].forEach(function (t) {
        var cj = datos['cajas_' + t] || '', pz = datos['cant_' + t];
        despues[t] = cj === '' && pz === '' ? null : (Number(cj) || 0) * (Number(prod.piezas_caja) || 1) + (Number(pz) || 0);
      });
      if (despues.facturada === null && despues.no_facturada === null) return avisar('Escribe cuántas piezas contaste (0 si no hay).', true);
      // v13: antes de cambiar existencias se ve lo que había y cómo queda.
      function fila(texto, a, d) {
        var dif = d === null ? 0 : d - a;
        return '<tr' + (dif ? ' class="cambia"' : '') + '><td>' + texto + '</td><td>' + a + '</td><td>' + (d === null ? a + ' <span class="sub">(sin contar)</span>' : '<b>' + d + '</b>') + '</td><td>' + (dif ? conSigno(dif) : 'igual') + '</td></tr>';
      }
      var cuerpo = ventana({ color: 'c-pro', titulo: 'Confirmar conteo', html: '<p><strong>' + esc(prod.nombre) + '</strong><br><span class="sub">' + (datos.lote ? 'Lote ' + esc(datos.lote) + ' · ' : '') + esc(nombreUbicacion(datos.ubicacion_id)) + '</span></p>' +
        '<div class="tabla-scroll"><table class="antes-despues"><tr><th>Piezas</th><th>Hay</th><th>Queda</th><th>Cambia</th></tr>' + fila('Facturado', antes.F, despues.facturada) + fila('No facturado', antes.NF, despues.no_facturada) + '</table></div>' +
        (estado.sinSenal ? '<p class="sub">Sin señal: lo que hay es de ' + esc(haceCuanto((estado.ex || {}).t)) + '.</p>' : '') +
        '<div class="fila botones"><button type="button" class="btn sec" id="coNo">Corregir</button><button type="button" class="btn" id="coSi">Confirmar conteo</button></div>' });
      document.getElementById('coNo').onclick = function () { cerrarVentana(); };
      document.getElementById('coSi').onclick = function () { enviando(this, true); cerrarVentana(false, function () { guardar(datos, prod); }); };
      return cuerpo;
    };
    /** Piezas que hay hoy de ese lote en esa ubicación (de las existencias que ya tiene el teléfono). */
    function antesDeContar(d) {
      var r = { F: 0, NF: 0 }, l = normal(d.lote) || 'sin-lote';
      ((estado.ex && estado.ex.filas) || []).forEach(function (e) { if (e.ubicacion_id === d.ubicacion_id && e.producto_id === d.producto_id && normal(e.lote) === l) { r.F += e.F; r.NF += e.NF; } });
      return r;
    }
    function guardar(datos, prod) {
      var b = f.querySelector('button[type=submit]'); enviando(b, true);
      var resumen = (prod ? prod.nombre : 'Producto') + (datos.lote ? ', lote ' + datos.lote : '') + ' en ' + nombreUbicacion(datos.ubicacion_id);
      guardarOEncolar('registrarConteo', datos, resumen).then(function (x) {
        // El aviso y las existencias van aunque ya se haya cambiado de pantalla.
        if (x.pendiente) avisar('Sin señal: el conteo se guardó en el teléfono y se envía solo al volver la señal.');
        else { avisar(x.r.sin_cambios ? 'Sin cambios: ya coincidía.' : 'Conteo guardado.'); cargarExistencias(true).catch(function () {}); }
        if (!vigente(gen)) return;
        enviando(b, false);
        ['lote', 'caducidad', 'nota'].forEach(function (n) { f.querySelector('[name=' + n + ']').value = ''; });
        limpiarCantidades(f);
        alElegir();
      }).catch(function (e) { enviando(b, false); avisarError(e); });
    }
    existenciasGuardadas();
    cargarExistencias(false).catch(function () {});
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
    return { factura: null, ubicacion_id: general ? general.id : '', clase: 'F', nota: '', lineas: [], yaRegistrada: null, ultimo: -1,
      // v11: recibir después (otra persona escanea al recibir), pedido al proveedor, factura capturada a mano.
      despues: false, pedido: null, pedidos: [], manual: { proveedor: '', folio: '', fecha: '' }, repetida: null,
      // v14: PDF y fotos que se guardan junto a la entrada, y facturas XML que esperan su turno.
      adjuntos: [], xmlPend: [] };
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
    var em = uno('Emisor'), tfd = uno('TimbreFiscalDigital'), rec = uno('Receptor');
    var conceptos = Array.prototype.filter.call(doc.getElementsByTagNameNS('*', 'Concepto'), function (c) {
      return c.parentNode && c.parentNode.localName === 'Conceptos';
    });
    if (!conceptos.length) throw error('La factura no trae conceptos.');
    /** v14: el IVA que cobró el proveedor en ese concepto ('16', '0', 'EXENTO' o '' si no lo dice). */
    function ivaDe(c) {
      var t = Array.prototype.filter.call(c.getElementsByTagNameNS('*', 'Traslado'), function (x) { return at(x, 'Impuesto') === '002'; })[0];
      if (!t) return '';
      if (/exento/i.test(at(t, 'TipoFactor'))) return 'EXENTO';
      var n = Number(at(t, 'TasaOCuota'));
      return at(t, 'TasaOCuota') === '' ? '' : (Math.abs(n - 0.16) < 0.0001 ? '16' : (Math.abs(n - 0.08) < 0.0001 ? '8' : (n === 0 ? '0' : '')));
    }
    /** v15: lo que se paga por unidad, ya con el descuento del concepto (sin IVA). */
    function valorDe(c) {
      var v = Number(at(c, 'ValorUnitario')) || 0, n = Number(at(c, 'Cantidad')) || 0, d = Number(at(c, 'Descuento')) || 0;
      return d > 0 && n > 0 && d < v * n ? (v * n - d) / n : v;
    }
    return {
      uuid: at(tfd, 'UUID').toUpperCase(),
      serie_folio: [at(comp, 'Serie'), at(comp, 'Folio')].filter(Boolean).join('-'),
      fecha: at(comp, 'Fecha').slice(0, 10),
      total: at(comp, 'Total'),
      moneda: at(comp, 'Moneda'),
      emisor_rfc: at(em, 'Rfc').toUpperCase(),
      emisor_nombre: at(em, 'Nombre'),
      receptor_rfc: at(rec, 'Rfc').toUpperCase(),
      conceptos: conceptos.map(function (c) {
        return {
          noid: at(c, 'NoIdentificacion'), cantidad: Number(at(c, 'Cantidad')) || 0,
          clave_unidad: at(c, 'ClaveUnidad').toUpperCase(), unidad: at(c, 'Unidad'),
          descripcion: at(c, 'Descripcion'), valor: valorDe(c), iva: ivaDe(c)
        };
      })
    };
  }

  /** ¿Qué producto es? Por clave o código exactos; si no, parecidos para elegir con un toque. */
  function ligarConcepto(c) {
    var p = c.noid ? productoPorCodigo(c.noid) : null;
    if (p && p.activo === 'SI') return { producto_id: p.id, sugeridos: [] };
    var palabras = B.normalizar(c.descripcion).split(' ').filter(function (w) { return w.length > 1 && !/\d/.test(w); });
    var sug = [], mias = medidasDe(c.descripcion);
    for (var n = Math.min(3, palabras.length); n >= 1; n--) {
      buscarProductos(palabras.slice(0, n).join(' ')).slice(0, 60).forEach(function (x) {
        if (x.activo === 'SI' && !sug.some(function (y) { return y.p === x; })) sug.push({ p: x, n: n, m: parecidoMedidas(mias, medidasDe([x.nombre, x.presentacion, x.concentracion].join(' '))), i: sug.length });
      });
    }
    // v15: primero los de la misma medida (3 ml, 25G, 16 mm…); los de otra medida, al final.
    sug.sort(function (a, b) { return b.m - a.m || b.n - a.n || a.i - b.i; });
    var iguales = sug.filter(function (x) { return x.m > 0; });
    return { producto_id: '', sugeridos: (iguales.length ? iguales : sug).slice(0, 3).map(function (x) { return x.p.id; }) };
  }

  /** v15: medidas escritas en un texto: '3ML 25Gx16MM' → { ml: [3], g: [25], mm: [16] }. */
  function medidasDe(txt) {
    var r = {}, m, re = /(\d+(?:[.,]\d+)?)\s*(ml|mcg|mg|mm|cm|kg|gr|g|lts?|l|fr|ui|%)(?![a-wyz])/g;
    txt = String(txt || '').toLowerCase().replace(/,(?=\d)/g, '.');
    while ((m = re.exec(txt))) {
      var u = { gr: 'g', lt: 'l', lts: 'l' }[m[2]] || m[2], n = Number(m[1]);
      if (u === 'l') { u = 'ml'; n = n * 1000; }
      if (u === 'cm') { u = 'mm'; n = n * 10; }
      (r[u] = r[u] || []).push(n);
    }
    return r;
  }
  /** Medidas iguales menos medidas distintas de la misma unidad. */
  function parecidoMedidas(a, b) {
    var n = 0;
    Object.keys(a).forEach(function (u) { if (b[u]) n += a[u].some(function (x) { return b[u].indexOf(x) >= 0; }) ? 1 : -2; });
    return n;
  }
  /** v15: "C/100", "c/ 50 pzas", "caja con 25": piezas por caja que sugiere la descripción (0 si no lo dice). */
  function piezasEnTexto(txt) {
    txt = String(txt || '');
    var m = /(?:\bc\s*\/\s*|\bcaja\s+(?:con|de|c\/)\s*)(\d{1,4})(?!\s*(?:ml|mg|mcg|mm|cm|gr?\b|kg|%|\d|[.,]\d|x\s*\d))/i.exec(txt) ||
      /\bcon\s+(\d{1,4})\s*(?:pzas?|pz|piezas?|tabs?|tabletas|c[aá]psulas|[aá]mpolletas|sobres)\b/i.exec(txt);
    var n = m ? Number(m[1]) : 0;
    return n > 1 ? n : 0;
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
      valor: c.valor, porCaja: enCaja, t: 0, iva: c.iva || '',
      // v15: piezas por caja que contesta la persona (0: falta) y las que sugiere la descripción.
      pc: 0, pcTexto: piezasEnTexto(c.descripcion),
      // v11: lo que dice la factura (para el cotejo con lo que llega) y la clave del concepto (para recordar qué producto es).
      fCajas: enCaja ? n : 0, fPiezas: enCaja ? 0 : n, concepto: (c.noid || c.descripcion || '').slice(0, 200)
    };
  }

  /** v15: piezas por caja del renglón: las del catálogo o, si el producto se lleva por pieza, las que dijo la persona. */
  function pcLinea(l) {
    var p = productoPorId(l.producto_id), pc = Number(p && p.piezas_caja) || 1;
    return pc > 1 ? pc : Math.max(1, Number(l.pc) || 1);
  }
  /** La factura viene por caja y todavía no se sabe cuántas piezas trae. */
  function faltaPc(l) {
    var p = productoPorId(l.producto_id);
    return !!l.porCaja && !(Number(p && p.piezas_caja) > 1) && !(Number(l.pc) > 0);
  }
  /** Piezas de un renglón: cajas × piezas por caja + piezas sueltas. */
  function piezasLinea(l) { return (Number(l.cajas) || 0) * pcLinea(l) + (Number(l.piezas) || 0); }
  /** Piezas que dice la factura en ese renglón. */
  function piezasFactura(l) { return piezasLinea({ producto_id: l.producto_id, pc: l.pc, cajas: l.fCajas, piezas: l.fPiezas }); }

  /** Costo por pieza de la factura, sin IVA (entre piezas por caja si vino en caja). */
  function costoSinIva(l) { return l.valor ? Math.round((l.porCaja ? l.valor / pcLinea(l) : l.valor) * 10000) / 10000 : 0; }
  /** v15: tasa del renglón: la de la factura o, si no la dice, la del producto. */
  function tasaLinea(l) {
    var p = productoPorId(l.producto_id), t = l.iva || (p ? p.iva || ivaDeCategoria(p.categoria) : '');
    return { '16': 0.16, '8': 0.08 }[t] || 0;
  }
  /** v15: costo por pieza con IVA: lo que se paga, para compararlo con el precio de venta (que ya lo incluye). */
  function costoPieza(l) { return Math.round((l.porCaja ? (l.valor || 0) / pcLinea(l) : (l.valor || 0)) * (1 + tasaLinea(l)) * 10000) / 10000; }

  function vistaEntradas(st) {
    st = st || {};
    var gen = estado.gen;
    if (!entrada) entrada = entradaNueva();
    // Desde un almacén, la entrada va a ese almacén.
    if (st.ub && estado.ubicaciones.some(function (u) { return u.id === st.ub; })) entrada.ubicacion_id = st.ub;
    var verCostos = puedeP('costos', 'VER');
    var altaProductos = puedeP('productos', 'EDITAR');
    var clases = [{ valor: 'F', texto: 'Facturado' }, { valor: 'NF', texto: 'No facturado' }];
    $vista.innerHTML = desdeAlmacen(st) + '<h2>Entradas</h2>' +
      '<div class="panel zona-archivos"><label for="enXml">Factura del proveedor</label>' +
      '<input id="enXml" type="file" multiple accept=".xml,text/xml,application/xml,.pdf,application/pdf,image/*">' +
      '<p class="sub">El XML se lee solo y lo revisas antes de guardar. Un PDF o una foto no se lee: se guarda junto a la entrada y los productos se capturan abajo.' + (esEscritorio() ? ' También puedes arrastrar aquí los archivos.' : '') + '</p>' +
      '<div id="enAdj"></div><div id="enFactura"></div></div>' +
      '<div class="panel" id="enManual"></div>' +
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
    conectarDesdeAlmacen();

    function pintarFactura() {
      var caja = document.getElementById('enFactura');
      var fa = entrada.factura;
      if (!fa) { caja.innerHTML = ''; return; }
      caja.innerHTML = '<div class="resumen"><strong>' + esc(fa.emisor_nombre || 'Proveedor') + '</strong> <span class="sub">' + esc(fa.emisor_rfc) + '</span>' +
        '<div class="sub">Factura ' + esc(fa.serie_folio || 's/folio') + ' · ' + esc(fechaHora(fa.fecha)) + ' · ' + fa.conceptos.length + (fa.conceptos.length === 1 ? ' concepto' : ' conceptos') +
        (verCostos && fa.total ? ' · Total ' + esc(dinero(fa.total)) + (fa.moneda && fa.moneda !== 'MXN' ? ' ' + esc(fa.moneda) : '') : '') + '</div></div>' +
        (entrada.yaRegistrada ? '<div class="conflicto" role="alert"><strong>Esta factura ya se registró' + (entrada.yaRegistrada.fecha ? ' el ' + esc(fechaHora(entrada.yaRegistrada.fecha)) : '') +
          (entrada.yaRegistrada.folio ? ' (folio ' + esc(entrada.yaRegistrada.folio) + ')' : '') + '.</strong> No se puede sumar dos veces.</div>' : '') +
        // v11: ¿de qué pedido al proveedor es? (cotejo de tres vías: pedido, factura y lo que llegó)
        (entrada.pedidos.length ? '<label for="enPedido">¿Es de un pedido a este proveedor?</label><select id="enPedido"><option value="">No es de un pedido</option>' + entrada.pedidos.map(function (pp) {
          return '<option value="' + esc(pp.id) + '"' + (entrada.pedido && entrada.pedido.id === pp.id ? ' selected' : '') + '>' + esc(pp.folio) + ' · ' + esc(fechaHora(pp.fecha)) + ' · ' + pp.renglones.length + (pp.renglones.length === 1 ? ' producto' : ' productos') + '</option>';
        }).join('') + '</select>' : '') +
        '<label class="casilla"><input type="checkbox" id="enDespues"' + (entrada.despues ? ' checked' : '') + '> Lo recibe otra persona: guardar la factura y escanear lo que llegue al recibir (almacén o el vendedor de la camioneta)</label>' +
        (entrada.despues ? '' : '<div class="acciones"><button type="button" class="btn-chico" id="enTodo">Llegó todo completo</button><button type="button" class="btn-chico" id="enCotejar">Cotejar escaneando (empieza en 0)</button></div>' +
          '<p class="sub">Cada renglón dice cuánto trae la factura. Escanea lo que llegó: verde cuadra, rojo falta o sobra (queda en Por revisar y la factura se retiene).</p>');
      var sp = document.getElementById('enPedido');
      if (sp) sp.onchange = function () { entrada.pedido = entrada.pedidos.filter(function (x) { return x.id === sp.value; })[0] || null; pintarLineas(); };
      document.getElementById('enDespues').onchange = function () { entrada.despues = this.checked; pintarFactura(); pintarLineas(); };
      var bt = document.getElementById('enTodo');
      if (bt) bt.onclick = function () { entrada.lineas.forEach(function (l) { if (esDeFactura(l)) { l.cajas = l.fCajas; l.piezas = l.fPiezas; } }); pintarLineas(); };
      var bc = document.getElementById('enCotejar');
      if (bc) bc.onclick = function () { entrada.lineas.forEach(function (l) { if (esDeFactura(l)) { l.cajas = 0; l.piezas = 0; } }); avisar('Escanea lo que llegó: cada código suma.'); pintarLineas(); };
    }

    /** v11: factura capturada a mano (sin XML): proveedor y número, para avisar si ya se registró. */
    function pintarManual() {
      var caja = document.getElementById('enManual');
      if (!caja) return;
      if (entrada.factura) { caja.className = 'oculto'; caja.innerHTML = ''; return; }
      caja.className = 'panel';
      var m = entrada.manual;
      caja.innerHTML = '<details' + (m.proveedor || m.folio ? ' open' : '') + '><summary>Factura a mano (opcional)</summary>' +
        '<div class="fila"><div><label for="enMProv">Proveedor</label><input id="enMProv" maxlength="200" value="' + esc(m.proveedor) + '"></div>' +
        '<div><label for="enMFolio">Número de factura</label><input id="enMFolio" maxlength="40" value="' + esc(m.folio) + '"></div></div>' +
        '<label for="enMFecha">Fecha de la factura</label><input id="enMFecha" type="date" value="' + esc(m.fecha) + '">' +
        '<div id="enMAviso"></div></details>';
      function revisar() {
        m.proveedor = document.getElementById('enMProv').value.trim(); m.folio = document.getElementById('enMFolio').value.trim(); m.fecha = document.getElementById('enMFecha').value;
        entrada.repetida = null;
        document.getElementById('enMAviso').innerHTML = '';
        if (!m.proveedor || !m.folio) return;
        llamar('revisarFactura', { serie_folio: m.folio, emisor_nombre: m.proveedor }).then(function (r) {
          if (!vigente(gen) || !r || !r.registrada) return;
          entrada.repetida = r;
          var a = document.getElementById('enMAviso');
          if (a) a.innerHTML = '<div class="conflicto" role="alert"><strong>Ya hay una entrada de ese proveedor con la factura ' + esc(r.serie_folio || m.folio) + '</strong> (folio ' + esc(r.folio) + ', ' + esc(fechaHora(r.fecha)) + '). Revisa que no sea la misma.</div>';
        }).catch(function () {});
      }
      ['enMProv', 'enMFolio', 'enMFecha'].forEach(function (id) { document.getElementById(id).onchange = revisar; });
    }

    function pintarLineas() {
      if (!vigente(gen)) return;
      var ul = document.getElementById('enLineas');
      if (!entrada.lineas.length) { ul.innerHTML = '<li class="sub">Sin productos todavía. Carga una factura o agrega productos a mano.</li>'; pintarTotal(); return; }
      ul.innerHTML = entrada.lineas.map(function (l, i) {
        var p = productoPorId(l.producto_id);
        var pc = pcLinea(l), sinPc = faltaPc(l), enCajas = l.porCaja || pc > 1;
        var cantidades = enCajas
          ? '<div class="fila"><div><label>' + (sinPc || pc < 2 ? 'Cajas' : 'Cajas de ' + pc) + '</label><input data-i="' + i + '" data-campo="cajas" type="number" min="0" step="1" inputmode="numeric" value="' + esc(Number(l.cajas) || '') + '"></div>' +
            '<div><label>Piezas sueltas</label><input data-i="' + i + '" data-campo="piezas" type="number" min="0" step="1" inputmode="numeric" value="' + esc(Number(l.piezas) || '') + '"></div></div>'
          : '<div class="fila"><div><label>Piezas</label><input data-i="' + i + '" data-campo="piezas" type="number" min="0" step="1" inputmode="numeric" value="' + esc(Number(l.piezas) || '') + '"></div><div></div></div>';
        var sinLote = p && p.requiere_lote === 'SI' && !String(l.lote || '').trim();
        var sug = !p && l.sugeridos && l.sugeridos.length ? '<div class="sub">¿Es alguno de estos? ' + l.sugeridos.map(function (id) {
          var s = productoPorId(id);
          return s ? '<button type="button" class="btn-chico" data-i="' + i + '" data-usar="' + esc(id) + '">' + esc(s.nombre) + (s.presentacion ? ' <span class="sub">' + esc(s.presentacion) + '</span>' : '') + '</button>' : '';
        }).join(' ') + '</div>' : '';
        var elegido = p ? '<div class="producto-elegido"><strong>' + esc(p.nombre) + '</strong>' + etqControlado(p) + ' <span class="sub sku">' + esc(p.sku) + '</span> <button type="button" class="btn-chico" data-i="' + i + '" data-elegir="1">Cambiar</button></div>'
          // v15: sin producto se dice por qué y se puede dar de alta ahí mismo.
          : '<div class="sin-producto"><p>' + (l.noid ? 'Código leído, no está en tu catálogo: <b>' + esc(l.noid) + '</b>' : 'Falta elegir el producto. La factura no trae su código.') + '</p><div class="acciones">' +
            (altaProductos ? '<button type="button" class="btn-chico lleno" data-i="' + i + '" data-alta="1">Agregar producto nuevo</button>' : '') + '<button type="button" class="btn-chico" data-i="' + i + '" data-elegir="1">Elegir uno del catálogo</button></div></div>';
        var fac = esDeFactura(l) ? piezasFactura(l) : 0;
        var ped = pedidoDe(l, i);
        var llego = piezasLinea(l);
        var cuadra = fac || ped ? (fac ? llego === fac : true) && (ped ? ped === (fac || llego) : true) : null;
        var cot = fac || ped ? '<div class="cotejo ' + (cuadra ? 'cuadra' : 'no-cuadra') + '" id="enCot' + i + '">' + textoCotejo(l, fac, ped, llego, cuadra) + '</div>' : '';
        cot = preguntaCaja(l, p, i) + cot;
        if (entrada.despues) {
          return '<li class="renglon' + (p ? '' : ' falta') + '" data-renglon="' + i + '"><div class="mov-cab"><strong>Renglón ' + (i + 1) + '</strong></div>' +
            (l.descripcion ? '<div class="sub">Factura: ' + esc(l.descripcion) + (l.noid ? ' (' + esc(l.noid) + ')' : '') + '</div>' : '') +
            elegido + sug + cot + avisoIva(l, p, i) + '</li>';
        }
        return '<li class="renglon' + (p ? '' : ' falta') + (i === entrada.ultimo ? ' reciente' : '') + (cuadra === false ? ' no-cuadra' : (cuadra ? ' cuadra' : '')) + '" data-renglon="' + i + '"><div class="mov-cab"><strong>Renglón ' + (i + 1) + '</strong>' +
          '<span>' + (p ? '<button type="button" class="enlace" data-i="' + i + '" data-otro="1">Otro lote</button> · ' : '') +
          '<button type="button" class="enlace" data-i="' + i + '" data-quitar="1" aria-label="Quitar renglón ' + (i + 1) + '">Quitar</button></span></div>' +
          (l.descripcion ? '<div class="sub">Factura: ' + esc(l.descripcion) + (l.noid ? ' (' + esc(l.noid) + ')' : '') + '</div>' : '') +
          elegido + sug +
          '<div class="fila"><div><label>Lote</label><input data-i="' + i + '" data-campo="lote" maxlength="40" value="' + esc(l.lote) + '" placeholder="' + (p && p.requiere_lote === 'NO' ? 'No lleva' : 'Opcional') + '"></div>' +
          '<div><label>Caducidad</label><input data-i="' + i + '" data-campo="caducidad" type="date" value="' + esc(l.caducidad) + '"></div></div>' +
          '<div class="sub" id="enSinLote' + i + '">' + (sinLote ? 'Sin lote: se guarda igual y queda en "Por revisar" para ponérselo después.' : '') + '</div>' +
          cantidades +
          '<div class="sub" id="enPz' + i + '">' + (pc > 1 ? '= ' + piezasLinea(l) + ' piezas' : '') + '</div>' + cot +
          (l.decimal ? '<div class="sub error-txt">La factura trae una cantidad con decimales; revisa la cantidad.</div>' : '') +
          (verCostos && l.valor ? '<div class="sub">Costo por ' + (sinPc ? 'caja' : 'pieza') + ', con IVA: <b>' + esc(dinero(costoPieza(l))) + '</b>' + (tasaLinea(l) ? ' (' + esc(dinero(costoSinIva(l))) + ' más IVA)' : '') + '</div>' : '') + avisoIva(l, p, i) + '</li>';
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
          if (pz) pz.textContent = pcLinea(l) > 1 ? '= ' + piezasLinea(l) + ' piezas' : '';
          var sl = document.getElementById('enSinLote' + i);
          if (sl && el.dataset.campo === 'lote') sl.textContent = p && p.requiere_lote === 'SI' && !String(l.lote || '').trim() ? 'Sin lote: se guarda igual y queda en "Por revisar" para ponérselo después.' : '';
          if (numero) pintarCotejo(i);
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
          entrada.lineas.splice(i + 1, 0, { producto_id: l.producto_id, sugeridos: [], descripcion: l.descripcion, noid: l.noid, lote: '', caducidad: '', cajas: 0, piezas: 0, valor: l.valor, porCaja: l.porCaja, pc: l.pc, pcTexto: l.pcTexto, iva: l.iva, ivaOk: l.ivaOk, t: Date.now() });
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
      Array.prototype.forEach.call(ul.querySelectorAll('[data-alta]'), function (b) { b.onclick = function () { altaDesdeLinea(Number(b.dataset.i), ''); }; });
      Array.prototype.forEach.call(ul.querySelectorAll('[data-pc]'), function (b) {
        b.onclick = function () {
          var l = entrada.lineas[Number(b.dataset.i)], n = Math.floor(Number(b.dataset.pc === 'otra' ? (document.getElementById('enPc' + b.dataset.i) || {}).value : b.dataset.pc) || 0);
          if (!(n >= 1 && n <= 10000)) return avisar('Escribe cuántas piezas trae cada caja.', true);
          l.pc = n; pintarLineas();
        };
      });
      Array.prototype.forEach.call(ul.querySelectorAll('[data-escaja]'), function (b) {
        b.onclick = function () {
          var l = entrada.lineas[Number(b.dataset.i)];
          l.pcDicho = true;
          if (b.dataset.escaja === 'si') { l.porCaja = true; l.pc = l.pcTexto; l.fCajas = l.fPiezas; l.fPiezas = 0; l.cajas = l.piezas; l.piezas = 0; }
          pintarLineas();
        };
      });
      Array.prototype.forEach.call(ul.querySelectorAll('[data-ivasi]'), function (b) { b.onclick = function () { cambiarIva(Number(b.dataset.i), b); }; });
      Array.prototype.forEach.call(ul.querySelectorAll('[data-ivano]'), function (b) { b.onclick = function () { entrada.lineas[Number(b.dataset.i)].ivaOk = true; pintarLineas(); }; });
      pintarTotal();
    }

    /** v15: "Factura: 2 cajas (200 piezas) · Llegó: 200 ✓". */
    function textoCotejo(l, fac, ped, llego, cuadra) {
      var enCaja = Number(l.fCajas) > 0, sin = faltaPc(l);
      return (fac ? 'Factura: <b>' + (enCaja ? cuantas(l.fCajas, 'caja') + '</b>' + (sin ? '' : ' (' + cuantas(fac, 'pieza') + ')') : cuantas(fac, 'pieza') + '</b>') : '') + (ped ? (fac ? ' · ' : '') + 'Pedido: <b>' + ped + '</b>' : '') +
        (entrada.despues ? '' : ' · Llegó: <b>' + (sin ? cuantas(Number(l.cajas) || 0, 'caja') : llego) + '</b> ' + (cuadra ? '✓' : '✗'));
    }
    /** v15: cuando la factura viene por caja, o dice "C/100", se pregunta; nunca se supone. */
    function preguntaCaja(l, p, i) {
      if (!l.concepto) return '';
      var pcCat = Number(p && p.piezas_caja) || 1, d = ' data-i="' + i + '"';
      if (faltaPc(l)) return '<div class="nota-caja">La factura viene por caja. <b>¿Cuántas piezas trae cada caja?</b><div class="acciones">' +
        (l.pcTexto ? '<button type="button" class="btn-chico lleno"' + d + ' data-pc="' + l.pcTexto + '">' + l.pcTexto + ' (dice la factura)</button>' : '') +
        '<button type="button" class="btn-chico"' + d + ' data-pc="1">Se maneja entera, como 1</button></div>' +
        '<div class="con-boton"><input id="enPc' + i + '" type="number" min="1" step="1" inputmode="numeric" placeholder="Otra cantidad" aria-label="Piezas por caja del renglón ' + (i + 1) + '"><button type="button" class="btn-chico"' + d + ' data-pc="otra">Usar</button></div></div>';
      if (!l.porCaja && l.pcTexto && !l.pcDicho && Number(l.fPiezas) > 0) return '<div class="nota-caja">La factura dice "C/' + l.pcTexto + '". <b>¿' + (Number(l.fPiezas) === 1 ? 'Es 1 caja' : 'Son ' + l.fPiezas + ' cajas') + ' de ' + (pcCat > 1 ? pcCat : l.pcTexto) + '?</b><div class="acciones"><button type="button" class="btn-chico lleno"' + d + ' data-escaja="si">Sí</button><button type="button" class="btn-chico"' + d + ' data-escaja="no">No, ' + (Number(l.fPiezas) === 1 ? 'es 1 pieza' : 'son ' + l.fPiezas + ' piezas') + '</button></div></div>';
      if (l.porCaja && pcCat > 1 && l.pcTexto && l.pcTexto !== pcCat) return '<div class="nota-caja">La factura dice "C/' + l.pcTexto + '" y en tu catálogo la caja es de ' + pcCat + '. Se cuentan ' + pcCat + ' por caja: revisa que sea el mismo producto.</div>';
      return '';
    }

    /** v14: el IVA de la factura no es el que tiene el producto en JEA: se avisa y, con permiso, se cambia con un toque. */
    function avisoIva(l, p, i) {
      if (!p || !l.iva || l.iva === '8' || l.ivaOk) return '';
      var mio = p.iva || ivaDeCategoria(p.categoria);
      if (mio === l.iva) return '';
      return '<div class="nota-caja">El proveedor lo facturó con IVA ' + esc(textoIva(l.iva)) + ' y en JEA está en ' + esc(textoIva(mio)) + (p.iva ? '' : ' (por su categoría)') + '. ' +
        (altaProductos ? '<button type="button" class="btn-chico" data-i="' + i + '" data-ivasi="1">Cambiarlo a ' + esc(textoIva(l.iva)) + '</button> <button type="button" class="enlace" data-i="' + i + '" data-ivano="1">Dejarlo así</button>' : 'Avísale a Dirección.') + '</div>';
    }
    function cambiarIva(i, b) {
      var l = entrada.lineas[i], p = l && productoPorId(l.producto_id);
      if (!p) return;
      enviando(b, true, '…');
      // El servidor espera el producto completo: lo que no se manda se borra.
      var d = { id: p.id, base_actualizado: p.actualizado, iva: l.iva, activo: p.activo };
      CAMPOS_PRODUCTO.forEach(function (c) { if (d[c.k] === undefined) d[c.k] = p[c.k] === undefined ? '' : p[c.k]; });
      llamar('guardarProducto', d).then(function () { avisar('IVA de ' + p.nombre + ': ' + textoIva(l.iva) + '. Su precio de venta no cambió: revísalo.'); return cargarBase(); }).then(function () { pintarLineas(); }, function (e) { enviando(b, false); avisarError(e); });
    }

    /** v11: ¿el renglón viene de la factura? (tiene lo que dice la factura) */
    function esDeFactura(l) { return !!(entrada.factura && (Number(l.fCajas) || Number(l.fPiezas))); }
    /** Piezas del pedido para este renglón (el primer renglón de cada producto lleva lo pedido). */
    function pedidoDe(l, i) {
      if (!entrada.pedido || !l.producto_id) return 0;
      for (var k = 0; k < i; k++) if (entrada.lineas[k].producto_id === l.producto_id) return 0;
      var r = entrada.pedido.renglones.filter(function (x) { return x.producto_id === l.producto_id; })[0];
      return r ? Number(r.piezas) || 0 : 0;
    }
    /** Vuelve a pintar el cotejo de un renglón sin redibujar la lista (para no perder lo que se escribe). */
    function pintarCotejo(i) {
      var l = entrada.lineas[i], el = document.getElementById('enCot' + i), li = document.querySelector('#enLineas li[data-renglon="' + i + '"]');
      if (!l || !el) return;
      var fac = esDeFactura(l) ? piezasFactura(l) : 0;
      var ped = pedidoDe(l, i), llego = piezasLinea(l);
      var cuadra = (fac ? llego === fac : true) && (ped ? ped === (fac || llego) : true);
      el.className = 'cotejo ' + (cuadra ? 'cuadra' : 'no-cuadra');
      el.innerHTML = textoCotejo(l, fac, ped, llego, cuadra);
      if (li) { li.classList.toggle('cuadra', cuadra); li.classList.toggle('no-cuadra', !cuadra); }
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
        color: 'c-pro', titulo: 'Elegir producto',
        html: (l.descripcion ? '<p class="sub">Factura: ' + esc(l.descripcion) + '</p>' : '') +
          buscador('epBus', 'epEsc', '') + '<ul id="epLista" class="lista lista-elegir"></ul>' +
          (altaProductos ? '<button type="button" class="btn sec" id="epAlta">Dar de alta un producto nuevo</button>' : '') +
          '<button type="button" class="btn sec" id="epCancelar">Cancelar</button>'
      });
      function pintar() {
        var q = document.getElementById('epBus').value;
        var lista = (q.trim() ? buscarProductos(q) : (l.sugeridos || []).map(productoPorId).filter(Boolean)).filter(function (p) { return p.activo === 'SI'; }).slice(0, 30);
        document.getElementById('epLista').innerHTML = lista.length ? lista.map(function (p) {
          return '<li class="clic" data-id="' + esc(p.id) + '"><strong>' + esc(p.nombre) + '</strong> <span class="sub"><span class="sku">' + esc(p.sku) + '</span>' + (p.presentacion ? ' · ' + esc(p.presentacion) : '') + '</span></li>';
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
        inicial: { nombre: l.descripcion ? l.descripcion.replace(/\bLOTE?\b.*$/i, '').trim().slice(0, 120) : '', sku: (l.noid || '').slice(0, 40), codigo_barras: codigo || (B.esCodigo(l.noid) ? l.noid : ''), iva: l.iva === '8' ? '' : l.iva || '', piezas_caja: l.porCaja && l.pc > 1 ? l.pc : '', costo: verCostos && l.valor && !faltaPc(l) ? costoPieza(l) : '' },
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
      var fac = esDeFactura(l) ? piezasFactura(l) : 0;
      avisar(p.nombre + ': ' + piezasLinea(l) + (fac ? ' de ' + fac : '') + ' piezas en el renglón ' + (i + 1) + '.');
    }
    document.getElementById('enBus').oninput = function () {
      var q = this.value;
      var lista = q.trim() ? buscarProductos(q).filter(function (p) { return p.activo === 'SI'; }).slice(0, 8) : [];
      document.getElementById('enSug').innerHTML = lista.map(function (p) {
        return '<li class="clic" data-id="' + esc(p.id) + '"><strong>' + esc(p.nombre) + '</strong> <span class="sub sku">' + esc(p.sku) + '</span></li>';
      }).join('') + (q.trim() && !lista.length ? '<li class="sub">Nada parecido en el catálogo.</li>' : '');
      Array.prototype.forEach.call(document.querySelectorAll('#enSug li[data-id]'), function (li) {
        li.onclick = function () { agregar(productoPorId(li.dataset.id)); };
      });
    };
    conEscaner('enEsc', function (codigo) {
      if (!vigente(gen)) return;
      resolverCodigo(codigo, sumarEscaneo);
    }, { limpiar: true });

    document.getElementById('enUb').onchange = function () { entrada.ubicacion_id = this.value; };
    if (unaOpcion(document.getElementById('enUb'))) entrada.ubicacion_id = document.getElementById('enUb').value;
    document.getElementById('enClase').onchange = function () { entrada.clase = this.value; };
    document.getElementById('enNota').oninput = function () { entrada.nota = this.value; };
    document.getElementById('enLimpiar').onclick = function () {
      var esperan = entrada.xmlPend;
      entrada = entradaNueva();
      entrada.xmlPend = esperan;
      mostrar(history.state);
    };

    document.getElementById('enXml').onchange = function () {
      var archivos = Array.prototype.slice.call(this.files || []);
      if (!archivos.length) return;
      if (archivos.length > MAX_ARCHIVOS) avisar('Se toman los primeros ' + MAX_ARCHIVOS + ' archivos.', true);
      Promise.all(archivos.slice(0, MAX_ARCHIVOS).map(leerArchivo)).then(function (l) {
        var malos = l.filter(function (x) { return x.error; });
        if (malos.length) avisar(malos.map(function (x) { return x.error; }).join(' '), true);
        if (vigente(gen)) tomarArchivos(l.filter(function (x) { return !x.error; }));
      });
      this.value = '';
    };

    /** v14: XML: se abre el primero y los demás esperan. PDF y fotos: junto a su factura (mismo nombre) o a esta entrada. */
    function tomarArchivos(l) {
      var xmls = l.filter(function (x) { return x.clase === 'XML'; }), otros = l.filter(function (x) { return x.clase !== 'XML'; });
      xmls = xmls.map(function (x) {
        var suyos = xmls.length > 1 ? otros.filter(function (o) { return nombreBase(o.nombre) === nombreBase(x.nombre); }) : [];
        otros = otros.filter(function (o) { return suyos.indexOf(o) < 0; });
        return { nombre: x.nombre, texto: x.texto, adjuntos: suyos };
      });
      entrada.adjuntos = entrada.adjuntos.concat(otros).slice(0, MAX_ARCHIVOS);
      entrada.xmlPend = entrada.xmlPend.concat(xmls);
      if (xmls.length && !entrada.factura && !entrada.lineas.length) return siguienteXml();
      if (xmls.length) avisar('Tienes una entrada a medias: ' + (xmls.length === 1 ? 'la factura nueva espera' : 'las facturas nuevas esperan') + ' a que la guardes.');
      pintarArchivos();
    }
    function siguienteXml() {
      if (entrada.factura || entrada.lineas.length) return avisar('Primero guarda esta entrada o toca "Empezar de nuevo".', true);
      var x = entrada.xmlPend.shift();
      if (!x) return pintarArchivos();
      entrada.adjuntos = entrada.adjuntos.concat(x.adjuntos);
      leerFactura(x.texto, x.nombre);
      pintarArchivos();
    }
    function pintarArchivos() {
      var caja = document.getElementById('enAdj');
      if (!caja) return;
      var n = entrada.xmlPend.length, libre = !entrada.factura && !entrada.lineas.length;
      caja.innerHTML = (n ? '<div class="nota-caja">' + (n === 1 ? 'Falta 1 factura' : 'Faltan ' + n + ' facturas') + ' por revisar: ' + esc(entrada.xmlPend.map(function (x) { return x.nombre; }).join(', ')) + '. ' + (libre ? '<button type="button" class="btn-chico" id="enSigue">Abrir la siguiente</button>' : 'Se abre al guardar esta.') + '</div>' : '') +
        (entrada.adjuntos.length ? '<p class="sub">Se guardan junto a esta entrada:</p><ul class="lista adjuntos">' + entrada.adjuntos.map(function (x, i) { return '<li>' + ico(x.clase === 'PDF' ? 'facturar' : 'curacion') + ' ' + esc(x.nombre) + '<button type="button" class="ventana-x" data-noadj="' + i + '" aria-label="Quitar ' + esc(x.nombre) + '">×</button></li>'; }).join('') + '</ul>' : '');
      if (document.getElementById('enSigue')) document.getElementById('enSigue').onclick = siguienteXml;
      Array.prototype.forEach.call(caja.querySelectorAll('[data-noadj]'), function (b) { b.onclick = function () { entrada.adjuntos.splice(Number(b.dataset.noadj), 1); pintarArchivos(); }; });
    }

    /** Lee una factura XML y arma sus renglones para revisarlos (no guarda nada). */
    function leerFactura(texto, nombre) {
      var fa;
      try { fa = leerCfdi(texto); } catch (e) { return avisar((nombre ? nombre + ': ' : '') + errorTexto(e), true); }
      entrada.factura = fa;
      entrada.yaRegistrada = null;
      entrada.clase = 'F';
      document.getElementById('enClase').value = 'F';
      entrada.lineas = fa.conceptos.map(lineaDeConcepto);
      pintarFactura();
      pintarLineas();
      entrada.pedidos = []; entrada.pedido = null; entrada.despues = false;
      pintarManual();
      var ligados = entrada.lineas.filter(function (l) { return l.producto_id; }).length;
      avisar('Factura leída: ' + ligados + ' de ' + entrada.lineas.length + ' renglones ya tienen producto.');
      // v11: lo que se ligó antes con este proveedor y sus pedidos abiertos.
      if (fa.emisor_rfc) llamar('ligasProveedor', { rfc: fa.emisor_rfc }).then(function (r) {
        if (!vigente(gen) || entrada.factura !== fa || !r) return;
        var mapa = {};
        (r.ligas || []).forEach(function (x) { mapa[x[0]] = x[1]; });
        var n = 0;
        entrada.lineas.forEach(function (l) {
          var pid = mapa[claveConcepto(l.concepto)];
          if (!l.producto_id && pid && productoPorId(pid)) { l.producto_id = pid; l.sugeridos = []; n++; }
        });
        entrada.pedidos = r.pedidos || [];
        if (entrada.pedidos.length === 1) entrada.pedido = entrada.pedidos[0];
        pintarFactura();
        pintarLineas();
        if (n) avisar('Se ligaron ' + n + (n === 1 ? ' renglón' : ' renglones') + ' como la última vez con este proveedor.');
      }).catch(function () {});
      if (fa.uuid) llamar('revisarFactura', { uuid: fa.uuid }).then(function (r) {
        if (!vigente(gen) || entrada.factura !== fa) return;
        entrada.yaRegistrada = r && r.registrada ? r : null;
        pintarFactura();
      }).catch(function () {});
    }

    document.getElementById('enGuardar').onclick = function () {
      var b = this;
      if (!entrada.lineas.length) return avisar('Agrega al menos un producto.', true);
      if (entrada.yaRegistrada) return avisar('Esa factura ya se registró. No se puede sumar dos veces.', true);
      if (!entrada.ubicacion_id) return avisar('Elige a qué almacén entra.', true);
      for (var i = 0; i < entrada.lineas.length; i++) {
        var l = entrada.lineas[i], p = productoPorId(l.producto_id);
        if (!p) return avisar('Renglón ' + (i + 1) + ': falta elegir el producto.', true);
        if (faltaPc(l)) return avisar('Renglón ' + (i + 1) + ': di cuántas piezas trae cada caja.', true);
        // v11: un renglón de la factura puede quedar en 0 (no llegó): cuenta en el cotejo.
        if (!piezasLinea(l) && !esDeFactura(l) && !entrada.despues) return avisar('Renglón ' + (i + 1) + ': falta la cantidad.', true);
      }
      if (!entrada.despues && !entrada.lineas.some(function (x) { return piezasLinea(x) > 0; })) return avisar('No llegó nada: escribe o escanea lo que llegó, o marca que lo recibe otra persona.', true);
      var fa = entrada.factura || {};
      var lineas = entrada.lineas.map(function (l) {
        var p = productoPorId(l.producto_id);
        var pc = Number(p.piezas_caja) || 1;
        var x = { producto_id: l.producto_id, lote: String(l.lote || '').trim(), caducidad: l.caducidad || '', cajas: pc > 1 ? Number(l.cajas) || 0 : 0,
          piezas: pc > 1 ? Number(l.piezas) || 0 : piezasLinea(l), costo_unit: costoPieza(l), costo_con_iva: true, descripcion: l.descripcion || '' };
        if (l.iva) x.iva_factura = l.iva;
        if (esDeFactura(l)) x.piezas_factura = piezasFactura(l);
        var ped = pedidoDe(l, entrada.lineas.indexOf(l));
        if (ped) x.piezas_pedido = ped;
        if (l.concepto) x.concepto = l.concepto;
        if (entrada.despues) { x.cajas = 0; x.piezas = 0; x.lote = ''; x.caducidad = ''; }
        return x;
      });
      var datos = { ubicacion_id: entrada.ubicacion_id, clase: entrada.clase, nota: entrada.nota, lineas: JSON.stringify(lineas) };
      if (entrada.factura) {
        datos.uuid = fa.uuid; datos.serie_folio = fa.serie_folio; datos.fecha_factura = fa.fecha;
        datos.emisor_rfc = fa.emisor_rfc; datos.emisor_nombre = fa.emisor_nombre; datos.total = fa.total;
        datos.receptor_rfc = fa.receptor_rfc || ''; datos.total_texto = fa.total;
        if (entrada.despues) datos.recibir_despues = true;
        if (entrada.pedido) datos.pedido_prov_id = entrada.pedido.id;
      } else if (entrada.manual.proveedor || entrada.manual.folio) {
        datos.emisor_nombre = entrada.manual.proveedor; datos.serie_folio = entrada.manual.folio; datos.fecha_factura = entrada.manual.fecha;
      }
      guardarEntrada(b, datos);
    };

    /** Guarda la entrada; si es una factura a mano repetida, pregunta antes de guardarla de todos modos. */
    function guardarEntrada(b, datos) {
      enviando(b, true);
      llamar('registrarEntrada', datos).then(function (r) {
        var sat = !!r.verificar_sat, idEnt = r.entrada_id, adj = entrada.adjuntos, esperan = entrada.xmlPend;
        entrada = entradaNueva();
        entrada.xmlPend = esperan;
        cargarExistencias(true).catch(function () {});
        if (!vigente(gen)) { avisar('Entrada guardada. Folio ' + r.folio + '.'); subirAdjuntos(idEnt, adj, null); return; }
        vistaEntradas();
        document.getElementById('enRes').innerHTML = '<div class="resumen">Entrada guardada. Folio ' + esc(r.folio) + ': ' + esc(r.renglones) + (r.renglones === 1 ? ' renglón, ' : ' renglones, ') +
          esc(r.piezas) + ' piezas' + (r.lotes_nuevos ? ', ' + esc(r.lotes_nuevos) + (r.lotes_nuevos === 1 ? ' lote nuevo' : ' lotes nuevos') : '') + '.' +
          (r.sin_lote ? ' ' + esc(r.sin_lote) + (r.sin_lote === 1 ? ' renglón quedó' : ' renglones quedaron') + ' sin lote: están en "Por revisar".' : '') + '</div>' +
          (r.estado === 'POR_RECIBIR' ? '<div class="nota-caja">Factura guardada <b>por recibir</b>: no sumó existencias. Quien reciba la mercancía la escanea en ' + esc(nombreUbicacion(datos.ubicacion_id)) + ' (Almacenes) o en Por revisar.</div>' : '') +
          (r.cotejo === 'CUADRA' ? '<div class="resumen cuadra">Cotejo: todo cuadra con la factura' + (datos.pedido_prov_id ? ' y el pedido' : '') + '.</div>' : '') +
          (r.cotejo === 'DIFERENCIA' ? '<div class="conflicto"><strong>Cotejo con diferencias</strong> (la factura queda retenida y en Por revisar):<ul>' + (r.diferencias || []).map(function (d) { return '<li>' + esc(d) + '</li>'; }).join('') + '</ul></div>' : '') +
          (r.no_es_nuestra ? '<div class="conflicto">Esta factura no viene a nuestro RFC (el de Ajustes). Revísala con el proveedor.</div>' : '') +
          '<div id="enSat"></div><div id="enSubir"></div><div id="enCostos"></div>';
        subirAdjuntos(idEnt, adj, document.getElementById('enSubir'));
        pintarCostosFactura(document.getElementById('enCostos'), r);
        avisar('Entrada guardada.');
        // v11: se verifica con el SAT sin hacer esperar (si no contesta, se reintenta cada hora y sale en Por revisar).
        if (sat) {
          var caja = document.getElementById('enSat');
          if (caja) caja.innerHTML = '<p class="sub">Verificando la factura con el SAT…</p>';
          llamar('verificarSat', { entrada_id: idEnt }).then(function (v) {
            var c2 = document.getElementById('enSat');
            if (c2) c2.innerHTML = htmlSat(v.sat_estado);
          }).catch(function () { var c2 = document.getElementById('enSat'); if (c2) c2.innerHTML = htmlSat('SIN_VERIFICAR'); });
        }
      }).catch(function (e) {
        enviando(b, false);
        if (e && e.codigo === 'CONFLICTO' && e.actual && e.actual.repetida) {
          var cuerpo = ventana({ titulo: '¿Factura repetida?', html: '<p>' + esc(errorTexto(e)) + '</p><p class="sub">Si es otra factura con el mismo número, guárdala de todos modos.</p>' +
            '<div class="fila botones"><button type="button" class="btn sec" id="rpNo">No guardar</button><button type="button" class="btn" id="rpSi">Guardar de todos modos</button></div>' });
          document.getElementById('rpNo').onclick = function () { cerrarVentana(); };
          document.getElementById('rpSi').onclick = function () { cerrarVentana(false, function () { datos.repetida_ok = true; guardarEntrada(b, datos); }); };
          return cuerpo;
        }
        avisarError(e);
      });
    }

    pintarFactura();
    pintarManual();
    pintarLineas();
    pintarArchivos();
    if (porCargar) { var llegaron = porCargar; porCargar = null; tomarArchivos(llegaron); }
    estado.repintar = pintarLineas;
    if (!estado.sinSenal) llamar('reintentarSat').catch(function () {});
    alInstante('listarEntradas', {}, cajaDe('enUltimas', gen), function (r) {
      if (!vigente(gen)) return;
      document.getElementById('enUltimas').innerHTML = r.length ? r.map(function (x) {
        return '<li class="clic" data-entrada="' + esc(x.id || '') + '"><strong>Folio ' + esc(x.folio) + '</strong> <span class="sub">' + esc(fechaHora(x.fecha)) + '</span>' +
          '<div class="sub">' + esc(x.almacen) + ' · ' + (x.clase === 'NF' ? 'No facturado' : 'Facturado') + ' · ' + esc(x.renglones) + (Number(x.renglones) === 1 ? ' renglón' : ' renglones') +
          (x.serie_folio ? ' · Factura ' + esc(x.serie_folio) : (x.con_factura ? ' · Con factura' : ' · A mano')) + ' · ' + esc(x.usuario) + '</div>' + etiquetasEntrada(x) + '</li>';
      }).join('') : '<li>Sin entradas todavía.</li>';
      Array.prototype.forEach.call(document.querySelectorAll('#enUltimas li[data-entrada]'), function (li) {
        if (li.dataset.entrada) li.onclick = function () { detalleEntrada(li.dataset.entrada); };
      });
    }, function (e) { if (vigente(gen)) document.getElementById('enUltimas').innerHTML = '<li>' + esc(errorTexto(e)) + '</li>'; });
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
        return '<li><strong>' + esc(x.nombre) + '</strong> <span class="sub sku">' + esc(x.sku) + '</span>' +
          '<div class="cant"><span>Catálogo: <b>' + esc(dinero(x.costo_catalogo)) + '</b>' + (x.con_iva === false ? ' (puede ser sin IVA)' : '') + '</span><span>Factura, con IVA: <b>' + esc(dinero(x.costo_factura)) + '</b></span></div>' +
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
    // v13
    autorizaciones: { titulo: 'Ventas por autorizar', ayuda: 'Un vendedor está con el cliente y pide vender abajo del mínimo o un medicamento controlado. Cuenta la primera respuesta.' },
    transferencias: { titulo: 'Transferencias por confirmar', ayuda: 'Revisa en el banco si llegó cada pago. Si no llegó, la deuda del cliente regresa.' },
    desfases: { titulo: 'Piezas que el vendedor traía y el sistema no', ayuda: 'Se vendieron sin factura para no perder la venta. Aclara de dónde salieron: con eso se descuentan del lugar correcto.' },
    lotes: { titulo: 'Lotes faltantes', ayuda: 'Piezas que entraron sin lote de un producto que lleva lote. Ponles su lote cuando lo tengas.' },
    incompletos: { titulo: 'Productos incompletos', ayuda: 'Productos activos a los que les falta un dato. Toca uno para completarlo.' },
    negativas: { titulo: 'Existencias negativas', ayuda: 'Quedaron abajo de cero (por algo enviado sin señal). Cuéntalos en Conteo para corregirlos.' },
    caducados: { titulo: 'Lotes caducados', ayuda: 'Ya no se pueden vender ni surtir. Sepáralos y dalos de baja: salen de existencias y queda registrado quién y cuándo.', ayudaVer: 'Ya no se pueden vender ni surtir. Los da de baja quien lleva el almacén.' },
    conteos: { titulo: 'Diferencias de conteo', ayuda: 'Conteos de los últimos 30 días que cambiaron la existencia.' },
    costos: { titulo: 'Costo de factura distinto', ayuda: 'El costo de la última factura no es el del catálogo.' },
    costo_iva: { titulo: 'Costos por confirmar con IVA', ayuda: 'Se guardaron antes de esta versión en productos que llevan IVA. Di si el costo ya lo incluía: el mínimo y la ganancia se calculan con lo que se paga, con IVA.' },
    fotos: { titulo: 'Entradas por foto o PDF sin confirmar', ayuda: 'Entradas capturadas de una foto o PDF que falta confirmar.' },
    sugerido: { titulo: 'Precio sugerido con poca ganancia', ayuda: 'A precio sugerido la ganancia queda abajo del margen mínimo. Es solo un aviso: no limita el precio.' },
    ventas: { titulo: 'Ventas sin señal por revisar', ayuda: 'Ventas hechas sin señal que se registraron, pero con algo que revisar (faltó existencia, precio abajo del mínimo, crédito o existencia mínima).' },
    abonos: { titulo: 'Cobros hechos sin señal', ayuda: 'Se registraron, pero algo no cuadró al llegar. Revísalo con quien cobró.' },
    credito_factura: { titulo: 'Facturas que hay que corregir', ayuda: 'Notas ya facturadas en el SAT que después se devolvieron o cancelaron. Toca hacer nota de crédito o cancelar la factura (confírmalo con tu contador) y marcarla como revisada.' },
    // v11
    atrasados: { titulo: 'Clientes muy atrasados', ayuda: 'Clientes con una nota vencida hace 30 días o más. Primero el más atrasado.' },
    solicitudes: { titulo: 'Cancelaciones, devoluciones y facturas por aprobar', ayuda: 'Las pide el vendedor con su motivo. Al aprobar una devolución escoges si la mercancía regresa a la venta o es merma.' },
    cotejo: { titulo: 'Facturas con diferencias', ayuda: 'Lo que llegó no cuadra con la factura (o con el pedido). La factura queda retenida en cuentas por pagar hasta resolverla.' },
    sat: { titulo: 'Facturas de compra con el SAT', ayuda: 'Facturas canceladas, que el SAT no encuentra, que no vienen a nuestro RFC o que no se han podido verificar (se reintenta cada hora).' },
    por_recibir: { titulo: 'Mercancía por recibir', ayuda: 'Facturas cargadas que falta escanear al recibir (en el almacén o en la camioneta).' },
    cargas: { titulo: 'Cargas de camioneta', ayuda: 'Descargas que el almacén tiene que recibir y surtidos que llegaron con diferencias.' }
  };

  function vistaRevisar(st) {
    st = st || {};
    var gen = estado.gen;
    var editar = puedeP('revisar', 'EDITAR');
    var editarProd = puedeP('productos', 'EDITAR');
    var editarCostos = puedeP('costos', 'EDITAR');
    // v15: bajar mercancía, poner lotes y cerrar diferencias de conteo es de almacén (igual que en el servidor).
    var almacen = editar && (puedeP('mover', 'EDITAR') || puedeP('contar', 'EDITAR')), pone = almacen || (editar && puedeP('entradas', 'EDITAR'));
    $vista.innerHTML = '<h2>Por revisar</h2><div id="rvEstado" class="sub estado-datos" role="status"></div><div id="rvCuerpo"><p>Cargando…</p></div>';
    var datos = null, cerradas = {}; // v16: lo que la persona cerró se queda cerrado al llegar datos nuevos
    // v11: las facturas que el SAT no pudo verificar se reintentan (el servidor lo hace como mucho una vez por hora).
    if (!estado.sinSenal) llamar('reintentarSat').then(function (r) { if (r && r.reintentadas && vigente(gen)) cargar(); }).catch(function () {});
    function cargar() {
      // v11: lo guardado en el teléfono se ve al instante y se actualiza por detrás.
      var g = !datos ? leer(claveCache('porRevisar', {})) : null;
      var est = document.getElementById('rvEstado');
      if (g && g.data) {
        datos = g.data; pintar();
        var mas = totalRevisar(g.data) - g.data.total; // lo que trae costos no se guarda en el teléfono: se dice cuántos faltan
        if (est) est.textContent = 'Lista de ' + haceCuanto(g.fecha) + (mas > 0 ? ' · faltan ' + mas + ' por cargar' : '') + ' · actualizando…';
      }
      return llamar('porRevisar').then(function (r) {
        if (!vigente(gen)) return;
        datos = r;
        pintar();
        var e2 = document.getElementById('rvEstado');
        if (e2) e2.textContent = estado.sinSenal && g ? 'Sin señal: lista de ' + haceCuanto(g.fecha) + '.' : '';
      }).catch(function (e) {
        if (!vigente(gen)) return;
        if (datos) { var e3 = document.getElementById('rvEstado'); if (e3) e3.textContent = 'No se pudo actualizar: ' + errorTexto(e); return; }
        document.getElementById('rvCuerpo').innerHTML = '<p class="error-txt">' + esc(errorTexto(e)) + '</p><button type="button" class="btn sec" id="rvOtraVez">Intentar otra vez</button>';
        document.getElementById('rvOtraVez').onclick = cargar;
      });
    }
    function piezasTxt(F, NF) { return 'Facturado ' + F + ' · No facturado ' + NF; }
    function item(tipo, x, i) {
      var acciones = '';
      var cuerpo = '';
      if (tipo === 'lotes') {
        cuerpo = '<strong>' + esc(x.nombre) + '</strong> <span class="sub sku">' + esc(x.sku) + '</span><div class="sub">' + esc(x.ubicacion) + ': ' + esc(piezasTxt(x.F, x.NF)) + ' sin lote</div>';
        if (pone) acciones = '<button type="button" class="btn-chico" data-accion="lote" data-i="' + i + '">Poner lote</button>';
      } else if (tipo === 'caducados') {
        cuerpo = '<strong>' + esc(x.nombre) + '</strong><div class="sub">Lote ' + esc(x.lote) + ' · caducó el ' + esc(fechaHora(x.caducidad)) + '<br>' + esc(x.ubicacion) + ': ' + esc(piezasTxt(x.F, x.NF)) + '</div>';
        if (almacen) acciones = '<button type="button" class="btn-chico" data-accion="merma" data-i="' + i + '">Dar de baja</button>';
      } else if (tipo === 'incompletos' || tipo === 'sugerido') {
        cuerpo = '<strong>' + esc(x.nombre) + '</strong> <span class="sub sku">' + esc(x.sku) + '</span>' +
          (tipo === 'incompletos' ? '<div class="sub">Falta: ' + esc(x.faltan.join(', ')) + '</div>'
            : '<div class="sub">Sugerido ' + esc(dinero(x.precio_sugerido)) + ' · costo ' + esc(dinero(x.costo)) + ' · ganancia ' + esc(x.ganancia) + ' % (mínimo ' + esc(x.margen) + ' %)</div>');
        if (editarProd) acciones = '<button type="button" class="btn-chico" data-accion="producto" data-i="' + i + '">Abrir</button>';
      } else if (tipo === 'negativas') {
        cuerpo = '<strong>' + esc(x.nombre) + '</strong><div class="sub">' + esc(x.ubicacion) + (x.lote ? ' · lote ' + esc(x.lote) : '') + ': ' + esc(piezasTxt(x.F, x.NF)) + '</div>';
      } else if (tipo === 'conteos') {
        cuerpo = '<strong>' + esc(x.nombre) + '</strong><div class="sub">' + esc(x.ubicacion) + (x.lote ? ' · lote ' + esc(x.lote) : '') + ': facturado ' + esc(conSigno(x.F)) + ', no facturado ' + esc(conSigno(x.NF)) + '</div>' +
          '<div class="sub">' + esc(fechaHora(x.fecha)) + (x.usuario ? ' · ' + esc(x.usuario) : '') + '</div>';
        if (almacen) acciones = '<button type="button" class="btn-chico" data-accion="visto" data-i="' + i + '">Revisado</button>';
      } else if (tipo === 'costos') {
        cuerpo = '<strong>' + esc(x.nombre) + '</strong><div class="sub">Factura ' + esc(dinero(x.costo_factura)) + ' por pieza · catálogo ' + esc(dinero(x.costo_catalogo)) + ' · folio ' + esc(x.folio) + '</div>';
        acciones = (editarCostos ? '<button type="button" class="btn-chico" data-accion="costo" data-i="' + i + '">Usar costo de factura</button>' : '') +
          (editar ? '<button type="button" class="btn-chico" data-accion="visto" data-i="' + i + '">Dejar como está</button>' : '');
      } else if (tipo === 'costo_iva') {
        cuerpo = '<strong>' + esc(x.nombre) + '</strong> <span class="sub sku">' + esc(x.sku) + '</span><div class="sub">Costo guardado <b>' + esc(dinero(x.costo)) + '</b> · con IVA sería <b>' + esc(dinero(x.con_iva)) + '</b> · se vende en ' + esc(dinero(x.precio)) + '</div>';
        if (editarCostos) acciones = '<button type="button" class="btn-chico" data-accion="ivaya" data-i="' + i + '">Ya incluye IVA</button><button type="button" class="btn-chico" data-accion="ivasumar" data-i="' + i + '">Sumarle el IVA</button>';
      } else if (tipo === 'ventas') {
        cuerpo = '<strong>Nota ' + esc(x.folio) + '</strong> <span class="sub">' + esc(x.cliente) + ' · ' + esc(x.ubicacion) + ' · ' + esc(fechaHora(x.fecha)) + '</span>' +
          '<ul class="sub">' + x.alertas.map(function (a) { return '<li>' + esc(a) + '</li>'; }).join('') + '</ul>';
        acciones = (puedeP('ventas', 'VER') ? '<button type="button" class="btn-chico" data-accion="nota" data-i="' + i + '">Ver nota</button>' : '') +
          (editar ? '<button type="button" class="btn-chico" data-accion="visto" data-i="' + i + '">Revisado</button>' : '');
      } else if (tipo === 'autorizaciones') {
        cuerpo = '<strong>' + esc(x.vendedor) + ' · ' + esc(x.cliente) + '</strong> <span class="sub">' + esc(fechaHora(x.fecha)) + (x.ubicacion ? ' · ' + esc(x.ubicacion) : '') + '</span>' +
          (x.controlado ? '<div><span class="etq controlado">Controlado</span> Lo autoriza Dirección.</div>' : '') + (x.nivel === 'COSTO' ? '<div class="error-txt">Queda abajo del costo.</div>' : '') +
          '<ul class="lista">' + x.renglones.map(function (l) { return '<li>' + esc(l.cantidad) + ' ' + esc(unidadTxt(l.unidad, l.cantidad)) + ' de <strong>' + esc(l.nombre) + '</strong>' + etqControlado({ controlado: l.controlado ? 'SI' : '' }) + ' a <b>' + esc(dinero(l.precio)) + '</b><div class="sub">' + (l.minimo > 0 ? 'Mínimo ' + esc(dinero(l.minimo)) + ' · ' : '') + 'lista ' + esc(dinero(l.lista)) +
            (l.costo !== undefined ? ' · costo ' + esc(dinero(l.costo)) + ' · margen ' + esc(l.margen) + ' %' : '') + '</div></li>'; }).join('') + '</ul><div>Motivo: ' + esc(x.motivo) + '</div>';
        acciones = '<button type="button" class="btn-chico lleno" data-accion="autorizar" data-i="' + i + '">Autorizar</button><button type="button" class="btn-chico" data-accion="noautorizar" data-i="' + i + '">Rechazar</button>';
      } else if (tipo === 'transferencias') {
        cuerpo = '<strong>' + esc(dinero(x.importe)) + ' · ' + esc(x.cliente) + '</strong><div class="sub">' + esc({ VENTA: 'Nota ', ABONO: 'Abono ', PEDIDO: 'Pedido ' }[x.origen] || '') + esc(x.folio || x.recibo) + ' · ' + esc(fechaHora(x.fecha)) + (x.vendedor ? ' · cobró ' + esc(x.vendedor) : '') + '</div>' +
          '<div>' + (x.rastreo ? 'Rastreo: <b>' + esc(x.rastreo) + '</b>' : (x.captura ? '' : '<span class="error-txt">Sin clave ni captura</span>')) + '</div>' +
          (x.vencida ? '<div class="error-txt">Pasó el límite (' + esc(fechaDMA(x.limite)) + '): solo lo decide Dirección.</div>' : '<div class="sub">' + (x.ultimo_dia ? '<b>Hoy es el último día</b>' : 'Límite ' + esc(fechaDMA(x.limite))) + '</div>');
        acciones = (x.captura ? '<button type="button" class="btn-chico" data-accion="captura" data-i="' + i + '">Ver captura</button>' : '') + (x.vencida && !esDir() ? '' :
          '<button type="button" class="btn-chico lleno" data-accion="llego" data-i="' + i + '">Confirmar: sí llegó</button><button type="button" class="btn-chico" data-accion="nollego" data-i="' + i + '">No llegó</button>');
      } else if (tipo === 'desfases') {
        cuerpo = '<strong>' + esc(x.piezas) + (x.piezas === 1 ? ' pieza' : ' piezas') + ' de ' + esc(x.nombre) + '</strong><div class="sub">' + esc(x.ubicacion) + (x.vendedor ? ' · ' + esc(x.vendedor) : '') + ' · nota ' + esc(x.folio) + ' · ' + esc(fechaHora(x.fecha)) + (x.lote ? '<br>Lote ' + esc(x.lote) + (x.caducidad ? ' · cad. ' + esc(fechaDMA(x.caducidad)) : '') : '') + '</div>';
        acciones = '<button type="button" class="btn-chico lleno" data-accion="aclarar" data-i="' + i + '">Aclarar</button><button type="button" class="btn-chico" data-accion="nota" data-i="' + i + '">Ver nota</button>';
      } else if (tipo === 'abonos') {
        cuerpo = '<strong>' + esc(x.cliente) + ' · ' + esc(dinero(x.importe)) + '</strong><div class="sub">' + esc(nombreMetodo(x.forma_pago)) + ' · ' + esc(fechaHora(x.fecha)) + ' · cobró ' + esc(x.cobro) + (x.recibo ? ' · recibo ' + esc(x.recibo) : '') + '</div>' +
          '<div>' + x.alertas.map(esc).join('<br>') + '</div>';
        acciones = editar ? '<button type="button" class="btn-chico" data-accion="visto" data-i="' + i + '">Marcar revisado</button>' : '';
      } else if (tipo === 'credito_factura') {
        cuerpo = '<strong>Nota ' + esc(x.folio) + ' · factura ' + esc(x.factura) + '</strong><div class="sub">' + esc(x.cliente) + ' · ' + esc(fechaHora(x.fecha)) + '</div>' +
          '<div>' + (x.que === 'CANCELAR' ? 'Se canceló completa: ' : 'Se devolvieron ') + '<b>' + esc(dinero(x.importe)) + '</b> ' + (x.que === 'CANCELAR' ? '(cancelar la factura)' : '(nota de crédito)') + '</div>';
        acciones = (puedeP('ventas', 'VER') ? '<button type="button" class="btn-chico" data-accion="nota" data-i="' + i + '">Ver nota</button>' : '') +
          (editar ? '<button type="button" class="btn-chico" data-accion="visto" data-i="' + i + '">Ya se corrigió</button>' : '');
      } else if (tipo === 'atrasados') {
        cuerpo = '<strong>' + esc(x.nombre) + '</strong><div class="sub">Vencido <b>' + esc(dinero(x.vencido)) + '</b> · ' + esc(x.dias) + ' días de atraso · ' + esc(x.notas) + (x.notas === 1 ? ' nota' : ' notas') + ' · debe en total ' + esc(dinero(x.saldo)) + '</div>';
        acciones = '<button type="button" class="btn-chico" data-accion="cliente" data-i="' + i + '">Ver cliente</button>';
      } else if (tipo === 'solicitudes') {
        cuerpo = '<strong>' + esc({ CANCELAR: 'Cancelar', DEVOLVER: 'Devolución', FACTURA: 'Quiere factura' }[x.tipo] || x.tipo) + ' · nota ' + esc(x.folio) + '</strong> <span class="sub">' + esc(dinero(x.total)) + '</span>' +
          '<div class="sub">' + esc(x.cliente || 'Mostrador') + ' · pidió ' + esc(x.solicita) + ' · ' + esc(fechaHora(x.fecha)) + '</div><div>Motivo: ' + esc(x.motivo) + '</div>' +
          (x.renglones && x.renglones.length ? '<ul class="sub">' + x.renglones.map(function (r) { return '<li>' + esc(cuantas(r.piezas, 'pieza')) + ' de ' + esc(r.nombre) + '</li>'; }).join('') + '</ul>' : '');
        acciones = '<button type="button" class="btn-chico" data-accion="nota" data-i="' + i + '">Ver nota</button>' +
          '<button type="button" class="btn-chico" data-accion="aprobar" data-i="' + i + '">Aprobar</button><button type="button" class="btn-chico" data-accion="rechazar" data-i="' + i + '">Rechazar</button>';
      } else if (tipo === 'cotejo') {
        cuerpo = '<strong>' + esc(x.proveedor) + '</strong> <span class="sub">' + (x.serie_folio ? 'factura ' + esc(x.serie_folio) + ' · ' : '') + esc(x.almacen) + ' · ' + esc(fechaHora(x.fecha)) + '</span>' +
          '<ul class="sub">' + (x.diferencias || []).map(function (d) { return '<li>' + esc(d) + '</li>'; }).join('') + '</ul>';
        acciones = '<button type="button" class="btn-chico" data-accion="entrada" data-i="' + i + '">Ver entrada</button><button type="button" class="btn-chico" data-accion="resolver" data-i="' + i + '">Resolver</button>';
      } else if (tipo === 'sat') {
        cuerpo = '<strong>' + esc(x.proveedor) + '</strong> <span class="sub">' + (x.serie_folio ? 'factura ' + esc(x.serie_folio) + ' · ' : '') + esc(fechaHora(x.fecha)) + '</span>' +
          '<div class="sub">' + esc(x.problemas.join(' · ')) + '</div>';
        acciones = '<button type="button" class="btn-chico" data-accion="entrada" data-i="' + i + '">Ver entrada</button>' + (editar ? '<button type="button" class="btn-chico" data-accion="visto" data-i="' + i + '">Revisado</button>' : '');
      } else if (tipo === 'por_recibir') {
        cuerpo = '<strong>' + esc(x.proveedor) + '</strong> <span class="sub">' + (x.serie_folio ? 'factura ' + esc(x.serie_folio) + ' · ' : '') + 'para ' + esc(x.almacen) + ' · ' + esc(fechaHora(x.fecha)) + '</span>';
        acciones = '<button type="button" class="btn-chico" data-accion="recibir" data-i="' + i + '">Recibir</button>';
      } else if (tipo === 'cargas') {
        cuerpo = '<strong>' + esc(x.tipo === 'SURTIR' ? 'Surtido ' : 'Descarga ') + esc(x.folio) + '</strong> <span class="sub">' + esc(x.origen) + ' → ' + esc(x.destino) + ' · ' + esc(fechaHora(x.fecha)) + '</span>' +
          (x.diferencias ? '<div class="sub">' + esc(x.diferencias) + '</div>' : '<div class="sub">Falta que el almacén la reciba.</div>');
        acciones = x.clave ? (almacen ? '<button type="button" class="btn-chico" data-accion="visto" data-i="' + i + '">Revisado</button>' : '')
          : '<button type="button" class="btn-chico" data-accion="carga" data-i="' + i + '">Recibir descarga</button>';
      } else {
        cuerpo = esc(x.nombre || '');
      }
      return '<li data-tipo="' + tipo + '" data-i="' + i + '">' + cuerpo + (acciones ? '<div class="acciones">' + acciones + '</div>' : '') + '</li>';
    }
    function pintar() {
      var caja = document.getElementById('rvCuerpo');
      if (!caja) return;
      var secciones = (datos && datos.secciones) || [];
      var abiertas = Array.prototype.map.call(caja.querySelectorAll('details[open][data-seccion]'), function (d) { return d.dataset.seccion; });
      if (!abiertas.length && st.seccion) abiertas = [st.seccion];
      if (!secciones.length) { caja.innerHTML = '<div class="panel"><p>Todo en orden: no hay nada por revisar.</p></div>'; return; }
      caja.innerHTML = secciones.map(function (s) {
        var def = SECCIONES_REVISAR[s.tipo] || { titulo: s.tipo, ayuda: '' };
        return '<details class="panel revisar" data-seccion="' + esc(s.tipo) + '"' + (!cerradas[s.tipo] && (secciones.length === 1 || s.tipo === 'autorizaciones' || abiertas.indexOf(s.tipo) >= 0) ? ' open' : '') + '><summary><span>' + esc(def.titulo) + '</span> <b class="contador">' + esc(s.total) + '</b></summary>' +
          '<p class="sub">' + esc(!almacen && def.ayudaVer || def.ayuda) + '</p>' + enBloque(s) + '<ul class="lista">' + s.items.map(function (x, i) { return item(s.tipo, x, i); }).join('') + '</ul>' +
          (s.total > s.items.length ? '<p class="sub">Se muestran ' + s.items.length + ' de ' + s.total + '.</p>' : '') + '</details>';
      }).join('');
      Array.prototype.forEach.call(caja.querySelectorAll('details[data-seccion]'), function (d) { d.addEventListener('toggle', function () { if (d.isConnected) cerradas[d.dataset.seccion] = !d.open; }); });
      Array.prototype.forEach.call(caja.querySelectorAll('[data-iva]'), function (b) { b.onclick = function () { confirmarIvaTodos(b.dataset.iva === 'si'); }; });
      Array.prototype.forEach.call(caja.querySelectorAll('[data-todas]'), function (b) { b.onclick = function () { marcarTodas(secciones.filter(function (s) { return s.tipo === b.dataset.todas; })[0]); }; });
      Array.prototype.forEach.call(caja.querySelectorAll('[data-accion]'), function (b) {
        b.onclick = function () {
          var li = b.closest('li');
          var sec = secciones.filter(function (s) { return s.tipo === li.dataset.tipo; })[0];
          var x = sec && sec.items[Number(li.dataset.i)];
          if (!x) return;
          if (b.dataset.accion === 'producto') return formProducto(x.producto_id, { alGuardar: function () { if (vigente(gen)) cargar(); } });
          if (b.dataset.accion === 'lote') return ponerLote(x);
          if (b.dataset.accion === 'merma') return darDeBaja(x);
          if (b.dataset.accion === 'nota') return detalleNota(x.venta_id, gen, function () { if (vigente(gen)) cargar(); });
          // v13
          var mandar = function (accion, d, texto) { enviando(b, true, '…'); return llamar(accion, d).then(function () { avisar(texto); quitarFila(li); if (vigente(gen)) cargar(); }).catch(function (e) { enviando(b, false); avisarError(e); if (vigente(gen) && e && e.servidor) cargar(); }); };
          if (b.dataset.accion === 'autorizar') return mandar('resolverAutorizacion', { id: x.id, aprobar: true }, 'Autorizado: ' + x.vendedor + ' ya puede cerrar la venta.');
          if (b.dataset.accion === 'noautorizar') return pedirMotivoSolo('No autorizar', 'A ' + x.vendedor + ' le llega tu respuesta.', 'No autorizar', function (m) { return llamar('resolverAutorizacion', { id: x.id, aprobar: false, nota: m }).then(function () { avisar('Respuesta enviada.'); if (vigente(gen)) cargar(); }); });
          if (b.dataset.accion === 'captura') return verCaptura(x.id);
          if (b.dataset.accion === 'llego') return mandar('confirmarTransferencia', { id: x.id, llego: true }, 'Pago confirmado.');
          if (b.dataset.accion === 'nollego') return noLlego(x);
          if (b.dataset.accion === 'aclarar') return aclararDesfase(x);
          // v11
          var otraVez = function () { if (vigente(gen)) cargar(); };
          if (b.dataset.accion === 'cliente') { if (!estado.dv) cargarDatosVentas().then(function () { fichaCliente(x.cliente_id, gen, otraVez); }).catch(avisarError); else fichaCliente(x.cliente_id, gen, otraVez); return; }
          if (b.dataset.accion === 'aprobar' || b.dataset.accion === 'rechazar') {
            if (b.dataset.accion === 'aprobar') return aprobarSolicitud(x, b, otraVez);
            enviando(b, true, '…');
            return llamar('resolverSolicitud', { id: x.id, aprobar: false }).then(function () { avisar('Rechazada.'); quitarFila(li); otraVez(); }).catch(function (e) { enviando(b, false); avisarError(e); });
          }
          if (b.dataset.accion === 'entrada') return detalleEntrada(x.entrada_id, otraVez);
          if (b.dataset.accion === 'resolver') return resolverCotejo(x, otraVez);
          if (b.dataset.accion === 'recibir') return abrir({ p: 'recibir', id: x.entrada_id });
          if (b.dataset.accion === 'carga') return ventanaCarga(x.carga_id, otraVez);
          if (b.dataset.accion === 'visto') {
            enviando(b, true, '…');
            return llamar('marcarRevisado', { clave: x.clave }).then(function () { quitarFila(li); if (vigente(gen)) cargar(); }).catch(function (e) { enviando(b, false); avisarError(e); });
          }
          if (b.dataset.accion === 'ivaya' || b.dataset.accion === 'ivasumar') return confirmarIva([x], b.dataset.accion === 'ivasumar', b);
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
    /** v13: lo ya resuelto se quita de la vista al momento; la lista completa se vuelve a pedir por detrás. */
    function quitarFila(li) {
      var sec = li && li.closest('details.revisar'), n = sec && sec.querySelector('.contador');
      if (!li || !li.parentNode) return;
      li.classList.add('oculto');
      if (n) { var q = Number(n.textContent) - 1; n.textContent = Math.max(0, q); if (q <= 0) sec.classList.add('oculto'); }
    }
    /** v15: costos guardados antes de esta versión: ¿ya traían IVA o se les suma? */
    function confirmarIva(l, sumar, b) {
      enviando(b, true, '…');
      return llamar('confirmarCostoIva', { ids: l.map(function (x) { return x.producto_id; }).join(','), sumar: sumar }).then(function (r) {
        avisar((r.hechos === 1 ? '1 costo confirmado' : r.hechos + ' costos confirmados') + (sumar ? ', con el IVA sumado.' : '.') + (r.avisos && r.avisos.length ? ' ' + r.avisos.slice(0, 3).join(' ') : ''));
        estado.minimos = null;
        if (vigente(gen)) cargar();
      }).catch(function (e) { enviando(b, false); avisarError(e); });
    }
    function confirmarIvaTodos(sumar) {
      var l = datos.secciones.filter(function (s) { return s.tipo === 'costo_iva'; })[0].items.slice(0, 200);
      confirmar(sumar ? '¿Sumarle el IVA a ' + cuantas(l.length, 'costo') + '?' : '¿Los ' + l.length + ' costos ya incluyen IVA?', sumar ? '<p>Cada costo sube con el IVA de su producto. Si el precio mínimo queda abajo del costo nuevo más su margen, también sube. Los precios de venta no cambian.</p>' : '<p>Los costos se quedan como están y salen de esta lista.</p>', sumar ? 'Sumar el IVA' : 'Sí, ya lo incluyen', function (b) {
        confirmarIva(l, sumar, b).then(function () { cerrarVentana(false); });
      });
    }
    /** v13: botón para resolver varias de una vez (solo lo que se puede sin ver cada una). */
    function enBloque(s) {
      if (s.tipo === 'costo_iva') return editarCostos && s.items.length > 1 ? '<div class="acciones"><button type="button" class="btn-chico" data-iva="no">Todos ya incluyen IVA</button><button type="button" class="btn-chico" data-iva="si">Sumárselo a todos</button></div>' : '';
      if (s.tipo === 'solicitudes') {
        var n = s.items.filter(function (x) { return x.tipo !== 'DEVOLVER'; }).length;
        return n > 1 ? '<button type="button" class="btn-chico" data-todas="solicitudes">Aprobar ' + n + ' de una vez</button>' : '';
      }
      return (s.tipo === 'conteos' ? almacen : editar) && s.descartar && s.items.length > 1 ? '<button type="button" class="btn-chico" data-todas="' + esc(s.tipo) + '">Marcar todas como revisadas</button>' : '';
    }
    function marcarTodas(s) {
      if (s.tipo === 'solicitudes') {
        var lista = s.items.filter(function (x) { return x.tipo !== 'DEVOLVER'; });
        return confirmar('¿Aprobar ' + lista.length + ' solicitudes?', '<ul class="lista caja-desliza">' + lista.map(function (x) { return '<li>' + esc(SOLICITUD_TXT[x.tipo] || '') + ' · nota ' + esc(x.folio) + ' · ' + esc(dinero(x.total)) + '<div class="sub">' + esc(x.cliente || 'Mostrador') + ' · ' + esc(x.motivo) + '</div></li>'; }).join('') + '</ul><p class="sub">Las devoluciones se aprueban una por una, porque hay que decir a dónde va la mercancía.</p>', 'Aprobar todas', function (b) {
          enviando(b, true);
          var bien = 0, mal = [];
          (function sigue(i) {
            if (i >= lista.length) {
              cargarExistencias(true).catch(function () {}); cargarDatosVentas().catch(function () {});
              avisar(bien + (bien === 1 ? ' aprobada.' : ' aprobadas.') + (mal.length ? ' No se pudo: ' + mal.join('; ') : ''), !!mal.length);
              return cerrarVentana(false, function () { if (vigente(gen)) cargar(); });
            }
            llamar('resolverSolicitud', { id: lista[i].id, aprobar: true }).then(function () { bien++; sigue(i + 1); }, function (e) { mal.push('nota ' + lista[i].folio + ' (' + errorTexto(e) + ')'); if (e && e.local) i = lista.length; sigue(i + 1); });
          })(0);
        });
      }
      var claves = s.items.map(function (x) { return x.clave; }).filter(Boolean);
      confirmar('¿Marcar ' + claves.length + ' como revisadas?', '<p>Salen de esta lista. No cambia existencias, precios ni cuentas.</p>', 'Marcar todas', function (b) {
        enviando(b, true);
        llamar('marcarRevisados', { claves: claves.join(',') }).then(function (r) { avisar(r.marcados + ' marcadas como revisadas.'); cerrarVentana(false, function () { if (vigente(gen)) cargar(); }); }).catch(function (e) { enviando(b, false); avisarError(e); });
      });
    }

    /** v13: la transferencia no llegó: la deuda regresa y queda listo el mensaje para el cliente. */
    function noLlego(x) {
      confirmar('¿No llegó la transferencia?', '<p><strong>' + esc(dinero(x.importe)) + '</strong> de ' + esc(x.cliente) + '.</p><p>' + (x.cliente_id ? 'El pago deja de contar y el cliente vuelve a deberlo.' : 'El pago deja de contar. La nota se vendió a mostrador, sin cliente: no hay cuenta a la cual cargarla. Pregúntale a ' + esc(x.vendedor || 'quien la vendió') + ' quién compró.') + '</p>', 'No llegó', function (b) {
        enviando(b, true);
        llamar('confirmarTransferencia', { id: x.id, llego: false }).then(function () {
          if (vigente(gen)) cargar();
          cargarDatosVentas().catch(function () {});
          cerrarVentana(false, function () {
            var emp = datosEmpresa().nombre;
            var texto = 'Hola, ' + (emp ? 'le escribimos de ' + emp + '. ' : '') + 'La transferencia de ' + dinero(x.importe) + ' del ' + fechaDMA(x.fecha) + (x.rastreo ? ' (clave de rastreo ' + x.rastreo + ')' : '') + (x.folio ? ' de la nota ' + x.folio : '') + ' no aparece en nuestro banco. ¿Nos ayuda a revisarla con el suyo, por favor?';
            var cuerpo = ventana({ titulo: 'Avisar al cliente', html: '<p>' + (x.cliente_id ? 'La deuda ya regresó a su cuenta.' : 'La nota quedó marcada como no pagada, pero no tiene cliente. Pregúntale a ' + esc(x.vendedor || 'quien la vendió') + ' quién compró.') + ' Este mensaje está listo:</p><div class="nota-caja">' + esc(texto) + '</div>' +
              (x.telefono ? '<button type="button" class="btn btn-wa" id="nlWa">Enviar por WhatsApp</button>' : '<button type="button" class="btn btn-wa" id="nlWa">Escoger en WhatsApp</button>') + '<button type="button" class="btn sec" id="nlCopiar">Copiar mensaje</button>' });
            cuerpo.querySelector('#nlWa').onclick = function () { abrirWhatsApp(x.telefono, texto); };
            cuerpo.querySelector('#nlCopiar').onclick = function () { copiarTexto(texto); };
          });
        }).catch(function (e) { enviando(b, false); avisarError(e); });
      }, true);
    }

    /** v13: Almacén dice de dónde salieron las piezas que el vendedor traía. */
    function aclararDesfase(x) {
      var sug = x.opciones[0];
      var cuerpo = ventana({ titulo: 'Aclarar ' + x.piezas + (x.piezas === 1 ? ' pieza' : ' piezas'), html: '<form id="fDf"><p><strong>' + esc(x.nombre) + '</strong><br><span class="sub">Nota ' + esc(x.folio) + (x.lote ? ' · lote ' + esc(x.lote) : '') + '</span></p>' +
        (x.opciones.length ? '<label for="dfUb">¿De qué lugar se descuentan?</label><select id="dfUb">' + x.opciones.map(function (o) { return '<option value="' + esc(o.ubicacion_id) + '">' + esc(o.ubicacion) + ' · ' + o.F + ' con factura, ' + o.NF + ' sin factura' + (o.mismo_lote ? ' · tiene ese lote' : '') + '</option>'; }).join('') + '</select>' +
          (sug.mismo_lote ? '<p class="sub">Sugerido: ' + esc(sug.ubicacion) + ', porque ahí hay piezas de ese mismo lote.</p>' : '') : '<div class="nota-caja">El sistema no tiene piezas de este producto en ningún lado: solo se puede dejar como "No se sabe".</div>') +
        '<label for="dfNota">Nota (opcional)</label><input id="dfNota" maxlength="200">' +
        (x.opciones.length ? '<button type="button" class="btn" data-origen="F">Llegaron con factura</button><button type="button" class="btn" data-origen="NF">Llegaron sin factura</button>' : '') +
        '<button type="button" class="btn sec" data-origen="NO_SE">No se sabe</button><p class="sub">"No se sabe" no descuenta nada: se aclara en el siguiente conteo.</p></form>' });
      cuerpo.querySelector('#fDf').onsubmit = function (ev) { ev.preventDefault(); };
      unaOpcion(document.getElementById('dfUb'));
      Array.prototype.forEach.call(cuerpo.querySelectorAll('[data-origen]'), function (b) {
        b.onclick = function () {
          var d = { id: x.id, origen: b.dataset.origen, nota: document.getElementById('dfNota').value.trim() };
          if (d.origen !== 'NO_SE') d.ubicacion_id = document.getElementById('dfUb').value;
          enviando(b, true);
          llamar('resolverDesfase', d).then(function () { avisar('Aclarado.'); cargarExistencias(true).catch(function () {}); cerrarVentana(false, function () { if (vigente(gen)) cargar(); }); }).catch(function (e) { enviando(b, false); avisarError(e); });
        };
      });
    }

    /** v13: dar de baja un lote caducado (merma). */
    function darDeBaja(x) {
      var cuerpo = ventana({
        color: 'c-pro', titulo: 'Dar de baja',
        html: '<form id="fMerma"><p><strong>' + esc(x.nombre) + '</strong><br><span class="sub">Lote ' + esc(x.lote) + ' · caducó el ' + esc(fechaHora(x.caducidad)) + ' · ' + esc(x.ubicacion) + '</span></p>' +
          '<p>¿Cuántas piezas se tiran o se regresan? Salen de existencias y no se puede deshacer.</p>' +
          '<div class="fila"><div><label for="meF">Facturado (hay ' + esc(x.F) + ')</label><input id="meF" name="piezas_f" type="number" min="0" max="' + esc(x.F) + '" step="1" inputmode="numeric" value="' + esc(x.F) + '"></div>' +
          '<div><label for="meNF">No facturado (hay ' + esc(x.NF) + ')</label><input id="meNF" name="piezas_nf" type="number" min="0" max="' + esc(x.NF) + '" step="1" inputmode="numeric" value="' + esc(x.NF) + '"></div></div>' +
          '<label for="meNota">Nota (opcional)</label><input id="meNota" name="nota" maxlength="200">' +
          '<div class="fila botones"><button type="button" class="btn sec" id="meNo">Cancelar</button><button type="submit" class="btn peligro">Dar de baja</button></div></form>'
      });
      document.getElementById('meNo').onclick = function () { cerrarVentana(); };
      var idEnvio = nuevoClienteId();
      cuerpo.querySelector('#fMerma').onsubmit = function (ev) {
        ev.preventDefault();
        var d = formulario('fMerma');
        d.lote_id = x.lote_id; d.ubicacion_id = x.ubicacion_id; d.motivo = 'CADUCADO'; d.cliente_id = idEnvio;
        var b = this.querySelector('button[type=submit]'); enviando(b, true);
        llamar('registrarMerma', d).then(function (r) {
          avisar('Se dieron de baja ' + (r.piezas || '') + ' piezas.');
          cargarExistencias(true).catch(function () {});
          cerrarVentana(false, function () { if (vigente(gen)) cargar(); });
        }).catch(function (e) { enviando(b, false); avisarError(e); });
      };
    }
    /** Ventana para poner el lote a piezas que entraron sin él. */
    function ponerLote(x) {
      var p = productoPorId(x.producto_id) || {};
      var cuerpo = ventana({
        color: 'c-pro', titulo: 'Poner lote',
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

  // ---------- alta y edición de almacenes y camionetas (v10: en Almacenes; antes en Ajustes) ----------

  var vendedores = null;
  /** v13: quien autoriza dicta un token al vendedor que no tiene internet (v16: antes, "código por teléfono"; se abre con la llave de arriba). */
  function ventanaToken() {
    // La ventana abre al instante; los vendedores llegan enseguida (antes se esperaba al servidor y parecía que el botón no servía).
    vendedores = null;
    var cuerpo = ventana({ titulo: 'Token para vendedor sin internet', html: '<form id="fCodigo"><p class="sub">Para vender abajo del mínimo o un controlado. Solo sirve para esa venta y ese precio, por una hora.</p>' +
      '<label for="cdVen">Vendedor</label><select id="cdVen" disabled><option value="">Buscando vendedores…</option></select>' +
      '<label for="cdNum">Número de solicitud (te lo dicta él)</label><input id="cdNum" inputmode="numeric" maxlength="7" autocomplete="off" required>' +
      '<label for="cdNota">Producto, piezas y precio que autorizas</label><input id="cdNota" maxlength="200" required><p class="sub">Si queda abajo del costo y no eres de Dirección, la venta se marcará para revisar.</p>' +
      '<button type="submit" class="btn">Dar token</button><div id="cdSale"></div></form>' });
    cuerpo.querySelector('#fCodigo').onsubmit = function (ev) {
      ev.preventDefault();
      var v = document.getElementById('cdVen').value, n = document.getElementById('cdNum').value.replace(/\D/g, ''), nota = document.getElementById('cdNota').value.trim();
      if (!v) return avisar('Elige al vendedor.', true);
      if (n.length !== 6) return avisar('El número de solicitud tiene 6 dígitos.', true);
      if (!nota) return avisar('Escribe el producto y el precio.', true);
      var b = this.querySelector('button[type=submit]'); enviando(b, true);
      llamar('codigoAutorizacion', { vendedor_id: v, numero: n, nota: nota }).then(function (r) {
        enviando(b, false); b.classList.add('oculto');
        document.getElementById('cdSale').innerHTML = '<div class="nota-caja bien"><p>Díctale este token a ' + esc(r.vendedor) + ':</p><p class="codigo-grande">' + esc(r.codigo.slice(0, 3) + ' ' + r.codigo.slice(3)) + '</p></div>';
      }).catch(function (e) { enviando(b, false); avisarError(e); });
    };
    conVendedores(function () {
      var se = cuerpo.isConnected && cuerpo.querySelector('#cdVen');
      if (!se) return;
      se.innerHTML = opciones([{ valor: '', texto: 'Elige…' }].concat((vendedores || []).map(function (v) { return { valor: v.id, texto: v.nombre }; })), '');
      se.disabled = false;
      unaOpcion(se);
    });
  }

  /** La llave de arriba, junto a Ajustes: solo para quien ya puede autorizar. */
  function pintarToken(si) {
    var b = document.getElementById('token');
    if (!b) return;
    si = si !== false && !!estado.usuario && (puedeP('autoriza_minimo', 'EDITAR') || puedeP('autoriza_costo', 'EDITAR'));
    b.classList.toggle('oculto', !si);
    b.parentNode.classList.toggle('con-token', si);
    b.onclick = function () { if (estado.listo && !ventanaActual) ventanaToken(); };
  }

  function conVendedores(listo) {
    // v13: se lee cada vez (uno recién creado ya sale) y, si falla, se dice en lugar de mostrar la lista vacía.
    llamar('vendedores').then(function (r) { vendedores = r; listo(); }, function (e) {
      if (!vendedores) avisar('No se pudo leer la lista de vendedores: ' + errorTexto(e), true);
      listo();
    });
  }
  var CAMPOS_UB = [
    { k: 'nombre', texto: 'Nombre' }, { k: 'modelo', texto: 'Modelo' }, { k: 'placas', texto: 'Placas' },
    { k: 'responsable_id', texto: 'Responsable', ver: function (v) { var x = (vendedores || []).filter(function (y) { return y.id === v; })[0]; return x ? x.nombre : (v ? 'Otro' : 'Sin asignar'); } },
    { k: 'activo', texto: 'Activo', ver: function (v) { return SI_NO[v] || v; } }
  ];
  /** Alta o edición de un almacén en una ventana: nombre, vendedor responsable (camionetas) y activo. */
  function formUbicacion(id, alGuardar, enfocar) {
    var u = estado.ubicaciones.filter(function (x) { return x.id === id; })[0] || { tipo: 'CAMIONETA', nombre: '', responsable_id: '', activo: 'SI' };
    conVendedores(function () {
      var tipos = [{ valor: 'CAMIONETA', texto: 'Camioneta' }, { valor: 'FIJO', texto: 'Almacén fijo' }];
      var puedeDesactivar = puedeP('borrar', 'EDITAR') && u.tipo !== 'GENERAL';
      var br;
      var cuerpo = ventana({
        color: 'c-pro', titulo: id ? 'Editar ' + u.nombre : 'Nuevo almacén o camioneta',
        html: '<form id="fUb"><div class="borrador-aviso"></div><div id="ubConflicto"></div>' +
          '<input type="hidden" name="id" value="' + esc(u.id || '') + '">' +
          (id ? '<input type="hidden" name="tipo" value="' + esc(u.tipo) + '"><p class="sub">Tipo: ' + esc(NOMBRE_TIPO[u.tipo] || u.tipo) + '</p>'
            : '<label for="ubTipo">Tipo</label><select id="ubTipo" name="tipo">' + opciones(tipos, 'CAMIONETA') + '</select>') +
          '<label for="ubNombre">Nombre</label><input id="ubNombre" name="nombre" required maxlength="60" value="' + esc(u.nombre) + '" placeholder="Ej. Camioneta 3 o Bodega norte">' +
          // v7: placas y modelo aparte del nombre corto (solo camionetas).
          '<div id="ubVehiculo" class="fila"><div><label for="ubModelo">Modelo</label><input id="ubModelo" name="modelo" maxlength="60" value="' + esc(u.modelo || '') + '" placeholder="Ej.: Nissan NP300 2020"></div>' +
          '<div><label for="ubPlacas">Placas</label><input id="ubPlacas" name="placas" maxlength="15" autocapitalize="characters" value="' + esc(u.placas || '') + '" placeholder="Ej.: JAL-123-A"></div></div>' +
          '<div id="ubRespCaja"><label for="ubResp">Vendedor responsable</label><select id="ubResp" name="responsable_id"><option value="">Sin asignar</option>' +
          opciones((vendedores || []).map(function (v) { return { valor: v.id, texto: v.nombre }; }), u.responsable_id) + '</select></div>' +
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
      if (enfocar && document.getElementById(enfocar)) document.getElementById(enfocar).focus();
      function enviar(forzar) {
        var d = formulario('fUb');
        if (d.tipo !== 'CAMIONETA') { d.responsable_id = ''; delete d.placas; delete d.modelo; }
        if (!d.id) delete d.id;
        else d.base_actualizado = br.base;
        if (forzar) d.forzar = true;
        var b = f.querySelector('button[type=submit]'); enviando(b, true);
        llamar('guardarUbicacion', d).then(function () { br.borrar(); avisar(id ? 'Almacén guardado.' : 'Almacén agregado.'); return cargarBase(); })
          .then(function () { cerrarVentana(false, alGuardar); })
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

  /** v13: campo para un PIN ajeno: se ve con puntos, pero el navegador no lo toma como tu contraseña (no ofrece guardarla). */
  function campoPin(id, nombre, requerido) {
    return '<input id="' + id + '" name="' + nombre + '" type="text" class="pin-oculto" inputmode="numeric" pattern="[0-9]{6,8}" maxlength="8" autocomplete="off" data-1p-ignore data-lpignore="true"' + (requerido ? ' required' : '') + '>';
  }

  /** v13: "Juan Pérez" → "juanperez"; si ya existe, "juanperez2". */
  function usuarioDeNombre(nombre, lista) {
    var p = normal(nombre).replace(/[^a-z0-9\s]/g, '').split(/\s+/).filter(Boolean);
    var base = p.slice(0, 2).join('').slice(0, 26);
    if (!base) return '';
    var ya = {}; (lista || []).forEach(function (u) { ya[String(u.usuario).toLowerCase()] = true; });
    var u = base, n = 2;
    while (ya[u]) u = base + n++;
    return u;
  }

  function vistaAjustes() { pantallaAjustes(false); }
  /** v16: Usuarios, sección propia: quién entra, qué puede hacer cada perfil, sus botones, conectar un teléfono y los accesos. */
  function vistaUsuarios() { pantallaAjustes(true); }

  function pantallaAjustes(us) {
    var gen = estado.gen;
    var admin = esDir(), soporte = puede('ADMIN'); // v14: Dirección ajusta todo; solo el administrador (soporte) toca a otro administrador
    var verUb = puedeP('almacenes', 'VER'), editarUb = puedeP('almacenes', 'EDITAR');
    var verUs = puedeP('usuarios', 'VER'), editarUs = puedeP('usuarios', 'EDITAR');
    var rolesAlta = [{ valor: 'VENDEDOR', texto: 'Vendedor' }, { valor: 'FACTURACION', texto: 'Facturación' }];
    if (admin) rolesAlta.unshift({ valor: 'DIRECCION', texto: 'Dirección' });
    if (soporte) rolesAlta.push({ valor: 'ADMIN', texto: 'Admin (soporte)' });
    // Los perfiles de antes (Almacén, Administrativo) solo se ofrecen a quien todavía los tiene.
    function rolesPara(rol) { return !rol || rolesAlta.some(function (r) { return r.valor === rol; }) ? rolesAlta : rolesAlta.concat([{ valor: rol, texto: (NOMBRE_ROL[rol] || rol) + ' (de antes)' }]); }
    var SENCILLA = [{ valor: '', texto: 'No' }, { valor: 'SENCILLA', texto: 'Sí: letra grande y paso a paso' }];
    $vista.innerHTML = us ? '<h2>Usuarios</h2>' +
      (verUs ? '<div class="panel"><h3>Quién usa la app</h3><ul class="lista" id="usLista"><li>Cargando…</li></ul>' +
        (editarUs ? '<form id="fUs">' +
          '<h3>Agregar usuario</h3><div class="fila"><div><label for="usNombre">Nombre y apellido</label><input id="usNombre" name="nombre" maxlength="60" required autocomplete="off"></div><div><label for="usUsuario">Usuario</label><input id="usUsuario" name="usuario" maxlength="30" required autocapitalize="none" autocomplete="off"></div></div>' +
          '<div class="fila"><div><label>Perfil</label><select name="rol" id="usRol">' + opciones(rolesAlta, 'VENDEDOR') + '</select></div>' +
          '<div><label for="usPin">PIN, 6 a 8 dígitos</label>' + campoPin('usPin', 'pin', true) + '</div></div><div id="usVistaCaja"><label for="usVista">Vista sencilla en su teléfono</label><select id="usVista" name="vista">' + opciones(SENCILLA, '') + '</select></div><p class="sub">Al entrar por primera vez se le pide cambiarlo.</p>' +
          '<button class="btn" type="submit">Agregar usuario</button></form>' : '') + '</div>' : '') +
      (admin ? '<div class="panel"><h3>Permisos</h3><p class="sub">Qué puede hacer cada perfil. El administrador siempre puede todo. Cada cambio queda registrado y aplica en la siguiente acción de esa persona. Toca una casilla para cambiar solo ese perfil en esa acción.</p>' +
        '<div id="permTabla">Cargando…</div><h3>Cambios recientes</h3><ul class="lista caja-desliza" id="permCambios"></ul></div>' : '') +
      (admin ? '<div class="panel"><h3>Botones de cada perfil</h3><p class="sub">Los 4 botones de abajo con los que arranca cada perfil. El primero es donde abre la app. Cada persona puede cambiar los suyos en "Más".</p>' +
        '<ul class="lista" id="barrasLista"></ul></div>' : '') +
      (admin ? '<div class="panel"><h3>Conectar otro teléfono</h3><p class="sub">Manda este enlace solo a tu equipo, por mensaje directo. Al abrirlo, el teléfono queda conectado al servidor. En iPhone, primero instala JEA (Compartir, Agregar a inicio), ábrela y pega ahí el enlace.</p>' +
        '<button class="btn sec" type="button" id="copiarEnlace">Copiar enlace</button><input id="enlaceTel" class="oculto" readonly></div>' +
        '<div class="panel"><h3>Accesos recientes</h3><ul class="lista caja-desliza" id="acLista"><li>Cargando…</li></ul></div>' : '') :
      '<h2>Ajustes</h2>' +
      '<div class="panel" id="ajVerPanel">' + htmlVersion('') + '</div>' +
      (esAdminReal() && !estado.verComo ? '<div class="panel" id="ajRespaldo">' + htmlRespaldo() + '</div>' : '') +
      '<div class="panel"><h3>Aviso de privacidad</h3><p class="sub">Qué datos guarda la app, para qué se usan y cómo se cuidan.</p>' +
        '<button class="btn sec" type="button" id="avisoLeer">Leer aviso de privacidad</button>' +
        (admin ? '<p class="sub">Datos de la empresa que completan el aviso (los ven todos los usuarios) y salen arriba en el estado de cuenta. Te recomiendo que un abogado revise el texto antes de usarlo con clientes.</p>' +
          '<div id="avisoDatos"></div>' : '') + '</div>' +
      (admin ? '<div class="panel"><h3>Logo de la empresa</h3><p class="sub">Sale arriba en el estado de cuenta en PDF. Usa una imagen JPG o PNG; la app la reduce sola.</p>' +
        '<div id="logoCaja"></div><input id="logoArchivo" type="file" accept="image/png,image/jpeg">' +
        '<div class="fila botones"><button class="btn sec" type="button" id="logoQuitar">Quitar logo</button><button class="btn" type="button" id="logoGuardar" disabled>Guardar logo</button></div></div>' : '') +
      (esAdminReal() && !estado.verComo ? '<div class="panel"><h3>Ver como</h3><p class="sub">Prueba la app como la ve otro perfil: mismos permisos y mismas pantallas. Arriba verás una franja para volver a Admin. Lo que guardes queda a tu nombre, con la marca del perfil.</p>' +
        '<label for="vcRol">Perfil</label><select id="vcRol"><option value="">Elige</option><option value="DIRECCION">Dirección</option><option value="VENDEDOR">Vendedor</option><option value="FACTURACION">Facturación</option><option value="ALMACEN">Almacén (de antes)</option><option value="ADMINISTRATIVO">Administrativo (de antes)</option></select>' +
        '<div id="vcVendedorCaja" class="oculto"><label for="vcVendedor">¿Qué vendedor? (para ver su camioneta)</label><select id="vcVendedor"><option value="">Sin camioneta</option></select><p class="nota-caja oculto" id="vcSinVen">Todavía no hay usuarios con perfil Vendedor. Crea uno en Más, Usuarios, y asígnale su camioneta en Almacenes.</p></div>' +
        '<button class="btn" type="button" id="vcEntrar">Ver como este perfil</button></div>' : '') +
      // v15: controlados con autorización de Dirección (interruptor).
      (admin ? '<div class="panel"><h3>Medicamentos controlados</h3><label class="casilla interruptor" for="ctPedir"><input type="checkbox" id="ctPedir" role="switch"' + (estado.controladosPiden === false ? '' : ' checked') + '> Pedir autorización para vender controlados</label>' +
        '<p class="sub">Prendido: el vendedor pide permiso y Dirección lo autoriza desde Inicio o Revisar. Sin internet, Dirección le dicta un token. Apagado: se venden como cualquier producto.</p></div>' : '') +
      (admin ? '<div class="panel"><h3>Precio mínimo</h3><p class="sub">Margen mínimo general: el precio mínimo de cada producto = costo + este margen (si el producto no tiene uno propio). Los vendedores ven el mínimo, nunca el costo.</p>' +
        '<div id="mgCaja"></div><button type="button" class="btn-chico" id="mgRecalcular">Revisar los mínimos con este margen</button></div>' +
        '<div class="panel"><h3>Categorías</h3><p class="sub">Cada categoría tiene una abreviatura de 3 letras que arma la clave de sus productos: JEA-ABR-0001. Toca una para cambiarla. Las claves que ya existen no cambian.</p>' +
        '<ul class="lista caja-desliza" id="catgLista"></ul><button class="btn sec" type="button" id="catgNueva">Agregar categoría</button></div>' +
        // v11: métodos de pago (catálogo). Se desactivan, no se borran: lo cobrado antes con ellos sigue igual.
        '<div class="panel"><h3>Métodos de pago</h3><p class="sub">Los que salen al cobrar. Desactiva uno para que ya no salga (por ejemplo, tarjeta mientras no tengan terminal); nunca se borran.</p>' +
        '<ul class="lista" id="mpLista"><li>Cargando…</li></ul><form id="fMetodo"><label for="mpNombre">Agregar método</label><div class="con-boton"><input id="mpNombre" maxlength="40" placeholder="Ej.: Depósito"><button class="btn-chico" type="submit">Agregar</button></div></form></div>' : '') +

      (admin ? '<div class="panel"><h3>Transferencias</h3><p class="sub">Días hábiles (lunes a viernes) para confirmar en el banco un pago por transferencia. Pasado el límite, solo lo decide Dirección.</p>' +
        '<div id="dtCaja"></div></div>' : '') +
      (recibeAvisos() ? '<div class="panel"><h3>Avisos en este equipo</h3><p class="sub">Con la app abierta, suena y vibra cuando un vendedor pide autorizar un precio o entra una transferencia. Con la app cerrada no llegan.</p>' +
        '<label class="casilla"><input type="checkbox" id="ajAvisos"' + (leer('jea_avisos') ? ' checked' : '') + '> Avisarme con sonido y notificación</label></div>' : '') +
      (puedeP('ventas', 'VER') ? '<div class="panel"><h3>Impresora de tickets</h3><p class="sub">Ancho del papel de la impresora que usa este teléfono. El PDF que se envía al cliente siempre sale en tamaño carta.</p>' +
        '<label for="ajPapel">Papel</label><select id="ajPapel">' + opciones([{ valor: '58', texto: '58 mm (portátil)' }, { valor: '80', texto: '80 mm' }], String(papelTicket())) + '</select></div>' : '') +
      (admin ? '<div class="panel"><h3>Importar catálogo</h3><p class="sub">Da de alta productos desde un archivo de Excel. Antes de guardar ves y corriges cada uno.</p><button class="btn sec" type="button" id="ajImportar">Importar desde Excel</button></div>' : '') +
      '<div class="panel"><h3>Cambiar mi PIN</h3><form id="fPin">' +
      '<label>PIN actual</label><input name="pin_actual" type="password" inputmode="numeric" required>' +
      '<label>PIN nuevo (6 a 8 dígitos)</label><input name="pin_nuevo" type="password" inputmode="numeric" required>' +
      '<button class="btn" type="submit">Cambiar PIN</button></form></div>' +
      '<button class="btn sec" id="salir" type="button">Salir</button>';

    // ----- versión y aviso de privacidad -----
    if (!us) {
      conectarVersion();
      document.getElementById('avisoLeer').onclick = function () { mostrarAviso(); };
    }
    // v7: ya guardados, los datos se ven en gris en un recuadro con "Editar datos" (para no cambiarlos por error).
    function pintarAvisoDatos(editando) {
      var caja = document.getElementById('avisoDatos');
      if (!caja) return;
      var a = estado.avisoPriv || {};
      var hayDatos = !!(a.responsable || a.domicilio || a.contacto || a.rfc || a.telefono);
      if (hayDatos && !editando) {
        caja.innerHTML = '<div class="datos-guardados" id="avisoGuardados"><div class="lapiz-der">' + lapiz('avisoEditar', 'Editar datos de la empresa') + '</div><div><b>Razón social:</b> ' + esc(a.responsable || '—') + '</div>' +
          '<div><b>RFC:</b> ' + esc(a.rfc || '—') + '</div>' +
          '<div><b>Domicilio:</b> ' + esc(a.domicilio || '—') + '</div><div><b>Teléfono:</b> ' + esc(a.telefono || '—') + '</div><div><b>Contacto:</b> ' + esc(a.contacto || '—') + '</div></div>';
        document.getElementById('avisoEditar').onclick = function () { pintarAvisoDatos(true); };
        return;
      }
      caja.innerHTML = '<form id="fAviso"><label for="avResp">Razón social</label><input id="avResp" name="responsable" maxlength="150" value="' + esc(a.responsable || '') + '">' +
        '<label for="avRfc">RFC de la empresa (opcional)</label><input id="avRfc" name="rfc" maxlength="13" autocapitalize="characters" value="' + esc(a.rfc || '') + '">' +
        '<label for="avDom">Domicilio</label><input id="avDom" name="domicilio" maxlength="250" value="' + esc(a.domicilio || '') + '">' +
        '<label for="avTel">Teléfono de la empresa (opcional)</label><input id="avTel" name="telefono" maxlength="30" inputmode="tel" value="' + esc(a.telefono || '') + '">' +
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

    // ----- logo y botones de cada perfil (v10, solo administrador) -----
    if (admin && !us) {
      var logoNuevo = null;
      var pintarLogo = function () {
        var caja = document.getElementById('logoCaja');
        if (!caja) return;
        var actual = logoNuevo || (estado.logo && estado.logo.logo) || '';
        caja.innerHTML = actual ? '<img class="logo-vista" alt="Logo de la empresa" src="' + esc(actual) + '">' + (logoNuevo ? '<p class="sub">Así se verá. Toca "Guardar logo".</p>' : '') : '<p class="sub">Todavía no hay logo.</p>';
        document.getElementById('logoQuitar').classList.toggle('oculto', !(estado.logo && estado.logo.logo) || !!logoNuevo);
      };
      pintarLogo();
      document.getElementById('logoArchivo').onchange = function () {
        var archivo = this.files && this.files[0];
        if (!archivo) return;
        reducirLogo(archivo).then(function (d) { logoNuevo = d; document.getElementById('logoGuardar').disabled = false; pintarLogo(); }).catch(avisarError);
      };
      var guardarLogo = function (dato, boton) {
        enviando(boton, true);
        llamar('guardarLogo', { logo: dato }).then(function (r) {
          enviando(boton, false);
          estado.logo = { ver: r.ver || '', logo: dato };
          escribir('jea_logo', estado.logo);
          logoNuevo = null;
          document.getElementById('logoGuardar').disabled = true;
          document.getElementById('logoArchivo').value = '';
          avisar(dato ? 'Logo guardado.' : 'Logo quitado.');
          pintarLogo();
        }).catch(function (e) { enviando(boton, false); avisarError(e); });
      };
      document.getElementById('logoGuardar').onclick = function () { if (logoNuevo) guardarLogo(logoNuevo, this); };
      document.getElementById('logoQuitar').onclick = function () { guardarLogo('', this); };
    }
    if (admin && us) {
      var pintarBarras = function () {
        var ul = document.getElementById('barrasLista');
        if (!ul || !vigente(gen)) return;
        ul.innerHTML = ['DIRECCION', 'VENDEDOR', 'FACTURACION', 'ADMIN'].concat(['ALMACEN', 'ADMINISTRATIVO'].filter(function (r) { return ((estado.barrasPerfil || {})[r] || []).length; })).map(function (rol) {
          var b = ((estado.barrasPerfil || {})[rol] || []).length ? estado.barrasPerfil[rol] : BARRA_INICIO[rol];
          return '<li class="clic" data-rol="' + rol + '">' + lapiz('', 'Cambiar botones de ' + NOMBRE_ROL[rol]) + '<strong>' + esc(NOMBRE_ROL[rol]) + '</strong>' + (((estado.barrasPerfil || {})[rol] || []).length ? '' : ' <span class="etq">De inicio</span>') +
            '<div class="sub">' + esc(b.map(function (id) { var d = destinoPorId(id); return d ? d.texto : id; }).join(' · ')) + '</div></li>';
        }).join('');
        Array.prototype.forEach.call(ul.querySelectorAll('li[data-rol]'), function (li) { li.onclick = function () { editarBarra(li.dataset.rol, pintarBarras); }; });
      };
      pintarBarras();
    }

    var ctP = document.getElementById('ctPedir');
    if (ctP) ctP.onchange = function () {
      var pedir = ctP.checked; ctP.disabled = true;
      llamar('guardarControlados', { pedir: pedir }).then(function (r) {
        estado.controladosPiden = r.pedir; ctP.disabled = false; ctP.checked = r.pedir;
        cargarBase().catch(function () {}); if (estado.dv) cargarDatosVentas().catch(function () {});
        avisar(r.pedir ? 'Los controlados piden autorización.' : 'Los controlados se venden sin pedir autorización.');
      }).catch(function (e) { ctP.disabled = false; ctP.checked = !pedir; avisarError(e); });
    };
    // v17: fijo con su lápiz, para que no se cambie sin querer.
    var pintarDias = datoConLapiz({ caja: 'dtCaja', campo: 'dtDias', form: 'fDiasT', etiqueta: 'Días para confirmar', unidad: 'hábiles', min: 1, max: 15, paso: '1', boton: 'Guardar días',
      valor: function () { return estado.dv ? estado.dv.dias_transferencia || 2 : ''; }, texto: function (v) { return v + (Number(v) === 1 ? ' día hábil' : ' días hábiles'); },
      guardar: function (v) { return llamar('guardarDiasTransferencia', { dias: Number(v) }).then(function (r) { if (estado.dv) estado.dv.dias_transferencia = r.dias; cargarDatosVentas().catch(function () {}); avisar('Guardado: ' + r.dias + (Number(r.dias) === 1 ? ' día hábil.' : ' días hábiles.')); }); } });
    if (pintarDias && (!estado.dv || estado.dvViejo)) cargarDatosVentas().then(function () { if (vigente(gen) && document.getElementById('dtCaja')) pintarDias(); }).catch(function () {});
    var sPapel = document.getElementById('ajPapel');
    if (sPapel) sPapel.onchange = function () { escribir('jea_papel', sPapel.value === '80' ? 80 : null); avisar('Tickets de ' + papelTicket() + ' mm en este teléfono.'); };
    var cAv = document.getElementById('ajAvisos');
    if (cAv) cAv.onchange = function () {
      if (!cAv.checked) { escribir('jea_avisos', null); return avisar('Avisos apagados en este equipo.'); }
      escribir('jea_avisos', true);
      alertar('Así te voy a avisar', '');
      if (window.Notification && Notification.permission === 'default') Notification.requestPermission().then(function (p) { if (p !== 'granted') avisar('Sin permiso de notificaciones: solo sonará con la app a la vista.'); }, function () {});
    };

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
            unaOpcion(document.getElementById('vcVendedor'));
            document.getElementById('vcSinVen').classList.toggle('oculto', vcLista.length > 0);
          }, function (e) { avisar('No se pudo leer la lista de vendedores: ' + errorTexto(e) + ' Vuelve a elegir el perfil para intentar otra vez.', true); });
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
    if (admin && !us) {
      var margen = '', oMargen = { caja: 'mgCaja', campo: 'mgGeneral', form: 'fMargen', etiqueta: 'Margen mínimo general', unidad: '%', min: 0, max: 1000, paso: '0.1', boton: 'Guardar margen',
        valor: function () { return margen; }, texto: function (v) { return v + ' %'; },
        guardar: function (v) {
          return llamar('guardarMargen', { margen_general: v }).then(function (a) {
            var cambio = Number(a.margen_general) !== Number(margen);
            margen = a.margen_general;
            avisar('Margen guardado: ' + margen + ' %.');
            if (cambio && vigente(gen)) ventanaRecalcular(true);
          });
        } };
      var pintarMargen = datoConLapiz(oMargen);
      llamar('ajustesCostos').then(function (a) {
        margen = a && a.margen_general !== undefined && a.margen_general !== '' ? a.margen_general : 0;
        if (vigente(gen)) pintarMargen();
      }).catch(function (e) { if (vigente(gen)) { oMargen.falla = true; pintarMargen(); avisarError(e); } });
      document.getElementById('mgRecalcular').onclick = function () { ventanaRecalcular(false); };
      pintarCategorias();
      document.getElementById('catgNueva').onclick = function () { formCategoria(null); };
      conectarMetodosPago(gen);
    }
    /** v17: antes de cambiar los mínimos con el margen nuevo se ve cuáles cambian y cómo quedan. */
    function ventanaRecalcular(recien) {
      var cuerpo = ventana({ titulo: 'Precios mínimos', html: '<div id="rmCaja"><p>Revisando los precios mínimos…</p></div>' });
      function caja() { return cuerpo.isConnected ? document.getElementById('rmCaja') : null; }
      llamar('recalcularMinimos', {}).then(function (r) {
        var c = caja();
        if (!c) return;
        var n = r.cambian.length, quedan = [r.mano ? cuantas(r.mano, 'mínimo') + (r.mano === 1 ? ' puesto' : ' puestos') + ' a mano' : '', r.propio ? cuantas(r.propio, 'producto') + ' con margen propio' : '', r.sin ? cuantas(r.sin, 'producto') + ' sin costo' : ''].filter(Boolean);
        var nota = quedan.length ? '<p class="sub">No se tocan: ' + esc(quedan.join(', ')) + '.</p>' : '';
        if (!n) { c.innerHTML = '<p>' + (recien ? 'Con ' + esc(r.margen) + ' % ningún precio mínimo cambia.' : 'Todos los mínimos están al día con ' + esc(r.margen) + ' %.') + '</p>' + nota + '<button type="button" class="btn" id="rmNo">Listo</button>'; document.getElementById('rmNo').onclick = function () { cerrarVentana(); }; return; }
        c.innerHTML = '<p>Con ' + esc(r.margen) + ' % ' + (n === 1 ? 'cambia el mínimo de 1 producto' : 'cambia el mínimo de ' + n + ' productos') + '. Los precios de venta no cambian.</p>' + nota +
          (r.arriba.length ? '<div class="nota-caja">En ' + cuantas(r.arriba.length, 'producto') + ' el mínimo quedaría arriba de su precio de venta: ' + esc(r.arriba.slice(0, 5).map(function (x) { return x.nombre; }).join(', ')) + (r.arriba.length > 5 ? ' y ' + (r.arriba.length - 5) + ' más' : '') + '. Conviene revisar su precio.</div>' : '') +
          '<ul class="filas rm-lista">' + r.cambian.slice(0, 200).map(function (x) { return '<li><span>' + esc(x.nombre) + '</span><span class="rm-cambio">' + (Number(x.antes) ? esc(dinero(x.antes)) : 'sin mínimo') + ' → <b>' + esc(dinero(x.ahora)) + '</b></span></li>'; }).join('') + '</ul>' + (n > 200 ? '<p class="sub">Y ' + (n - 200) + ' más.</p>' : '') +
          '<div class="fila botones"><button type="button" class="btn sec" id="rmNo">Dejarlos como están</button><button type="button" class="btn" id="rmSi">Actualizar ' + (n === 1 ? 'el mínimo' : n + ' mínimos') + '</button></div>';
        document.getElementById('rmNo').onclick = function () { cerrarVentana(); };
        document.getElementById('rmSi').onclick = function () {
          var b = this, ids = r.cambian.map(function (x) { return x.id; }), hechos = 0;
          function sigue() {
            if (!ids.length) {
              avisar((hechos === 1 ? '1 precio mínimo actualizado.' : hechos + ' precios mínimos actualizados.'));
              cargarDatosVentas().catch(function () {});
              if (caja()) cerrarVentana();
              return;
            }
            enviando(b, true, 'Guardando ' + hechos + ' de ' + n + '…');
            llamar('recalcularMinimos', { ids: ids.splice(0, 60).join(','), margen: r.margen }).then(function (x) { hechos += x.hechos; sigue(); }, function (e) { enviando(b, false); if (hechos) avisar(hechos + ' ya quedaron. ' + errorTexto(e), true); else avisarError(e); });
          }
          sigue();
        };
      }, function (e) { var c = caja(); if (c) c.innerHTML = '<p class="error-txt">' + esc(errorTexto(e)) + '</p>'; });
    }
    function pintarCategorias() {
      var ul = document.getElementById('catgLista');
      if (!ul || !vigente(gen)) return;
      var lista = (estado.categorias || []).slice().sort(function (a, b) { return String(a.nombre).localeCompare(String(b.nombre)); });
      ul.innerHTML = lista.length ? lista.map(function (c) {
        return '<li class="clic" data-id="' + esc(c.id) + '">' + lapiz('', 'Editar ' + c.nombre) + '<strong>' + esc(c.nombre) + '</strong> <span class="etq">' + esc(c.abrev) + '</span>' +
          (c.activo === 'NO' ? ' <span class="etq">Inactiva</span>' : '') + '<div class="sub">Claves: JEA-' + esc(c.abrev) + '-0001… · IVA ' + esc(textoIva(c.iva_efectivo || c.iva || '16')) + '</div></li>';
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
          // v11: IVA de inicio de sus productos (cada producto lo puede cambiar).
          '<label for="cgIva">IVA de sus productos</label><select id="cgIva" name="iva">' + opciones([{ valor: '16', texto: '16 %' }, { valor: '0', texto: '0 %' }, { valor: 'EXENTO', texto: 'Exento' }], c.iva_efectivo || c.iva || (c.abrev === 'MED' ? '0' : '16')) + '</select>' +
          '<p class="sub">A confirmar con tu contador. Un producto puede tener otro IVA en "Más detalles".</p>' +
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

    if (admin && !us) {
      document.getElementById('ajImportar').onclick = function () { abrir({ p: 'importar' }); };
    }
    if (admin && us) {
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

    if (verUs && us) {
      var listaUs = [];
      var pintarUsuarios = function (r) {
        if (!vigente(gen)) return;
        listaUs = r;
        document.getElementById('usLista').innerHTML = r.map(function (u) {
          return '<li>' + (editarUs && (soporte || u.rol !== 'ADMIN') && (admin || u.rol !== 'DIRECCION') ? lapiz('', 'Editar a ' + u.nombre, ' data-us="' + esc(u.id) + '"') : '') + '<strong>' + esc(u.nombre) + '</strong> <span class="sub">' + esc(u.usuario) + '</span> <span class="etq">' + esc(NOMBRE_ROL[u.rol] || u.rol) + '</span>' + (u.vista === 'SENCILLA' ? ' <span class="etq">Vista sencilla</span>' : '') + (u.activo === 'SI' ? '' : ' <span class="etq">Inactivo</span>') + '</li>';
        }).join('');
        Array.prototype.forEach.call(document.querySelectorAll('#usLista [data-us]'), function (b) { b.onclick = function () { formUsuario(listaUs.filter(function (u) { return u.id === b.dataset.us; })[0]); }; });
      };
      // v13: solo se actualiza la lista (no se vuelve a dibujar toda la pantalla, que dejaba campos vacíos a la vista).
      var leerUsuarios = function () { return alInstante('listarUsuarios', {}, cajaDe('usLista', gen), pintarUsuarios, function (e) { if (vigente(gen)) { document.getElementById('usLista').innerHTML = '<li class="error-txt">' + esc(errorTexto(e)) + '</li>'; } }); };
      leerUsuarios();
      if (editarUs) {
        var fUs = document.getElementById('fUs'), uNom = document.getElementById('usNombre'), uUs = document.getElementById('usUsuario'), tocado = false;
        document.getElementById('usRol').onchange = function () { document.getElementById('usVistaCaja').classList.toggle('oculto', this.value !== 'VENDEDOR'); };
        uUs.oninput = function () { tocado = !!uUs.value.trim(); };
        uNom.oninput = function () { if (!tocado) uUs.value = usuarioDeNombre(uNom.value, listaUs); };
        fUs.onsubmit = function (ev) {
          ev.preventDefault();
          var b = fUs.querySelector('button[type=submit]'), d = formulario('fUs'); if (d.rol !== 'VENDEDOR') delete d.vista; enviando(b, true);
          llamar('guardarUsuario', d).then(function () {
            enviando(b, false); fUs.reset(); tocado = false; document.getElementById('usVistaCaja').classList.remove('oculto');
            avisar('Usuario ' + d.usuario + ' agregado.');
            vendedores = null; vcLista = null;
            leerUsuarios();
          }).catch(function (e) { enviando(b, false); avisarError(e); });
        };
      }
      var formUsuario = function (u) {
        var soyYo = estado.usuario.id === u.id;
        var cuerpo = ventana({ titulo: 'Editar a ' + u.nombre, html: '<form id="fUsE" autocomplete="off"><label for="ueNombre">Nombre y apellido</label><input id="ueNombre" name="nombre" maxlength="60" required value="' + esc(u.nombre) + '">' +
          '<label for="ueUsuario">Usuario</label><input id="ueUsuario" name="usuario" maxlength="30" required autocapitalize="none" autocomplete="off" value="' + esc(u.usuario) + '">' +
          '<div class="fila"><div><label for="ueRol">Perfil</label><select id="ueRol" name="rol"' + (soyYo ? ' disabled' : '') + '>' + opciones(rolesPara(u.rol), u.rol) + '</select></div><div><label for="ueActivo">Puede entrar</label><select id="ueActivo" name="activo"' + (soyYo ? ' disabled' : '') + '>' + opciones([{ valor: 'SI', texto: 'Sí' }, { valor: 'NO', texto: 'No (desactivado)' }], u.activo) + '</select></div></div>' +
          '<div id="ueVistaCaja"' + (u.rol === 'VENDEDOR' ? '' : ' class="oculto"') + '><label for="ueVista">Vista sencilla en su teléfono</label><select id="ueVista" name="vista">' + opciones(SENCILLA, u.vista === 'SENCILLA' ? 'SENCILLA' : '') + '</select></div>' +
          (soyYo ? '<p class="sub">Tu PIN se cambia en Ajustes, "Cambiar mi PIN".</p>' : '<label for="uePin">PIN nuevo (solo si lo olvidó)</label>' + campoPin('uePin', 'pin', false) + '<p class="sub">Déjalo vacío para no cambiarlo. Si lo cambias, se cierra su sesión y al entrar se le pide poner uno suyo.</p>') +
          '<div class="fila botones"><button type="button" class="btn sec" id="ueNo">Cancelar</button><button type="submit" class="btn">Guardar</button></div></form>',
          hayCambios: function () { return JSON.stringify(valoresForm(cuerpo.querySelector('#fUsE'))) !== inicial; } });
        var f = cuerpo.querySelector('#fUsE'), inicial = JSON.stringify(valoresForm(f));
        document.getElementById('ueNo').onclick = function () { pedirCerrar(false); };
        document.getElementById('ueRol').onchange = function () { document.getElementById('ueVistaCaja').classList.toggle('oculto', this.value !== 'VENDEDOR'); };
        f.onsubmit = function (ev) {
          ev.preventDefault();
          var d = { id: u.id, nombre: document.getElementById('ueNombre').value, usuario: document.getElementById('ueUsuario').value.trim(), rol: document.getElementById('ueRol').value, activo: document.getElementById('ueActivo').value };
          if (d.rol === 'VENDEDOR') d.vista = document.getElementById('ueVista').value;
          var pin = document.getElementById('uePin');
          if (pin && pin.value) { if (!/^\d{6,8}$/.test(pin.value)) return avisar('El PIN lleva de 6 a 8 dígitos.', true); d.pin = pin.value; }
          var b = f.querySelector('button[type=submit]'); enviando(b, true);
          llamar('guardarUsuario', d).then(function () { avisar('Usuario guardado.' + (d.pin ? ' Dale su PIN nuevo en persona.' : '')); vendedores = null; cerrarVentana(false, function () { if (vigente(gen)) leerUsuarios(); }); }).catch(function (e) { enviando(b, false); avisarError(e); });
        };
      };
    }

    if (us) return;
    document.getElementById('fPin').onsubmit = function (ev) {
      ev.preventDefault();
      var b = ev.target.querySelector('button'); enviando(b, true);
      cambiarPin('fPin', function () { enviando(b, false); ev.target.reset(); avisar('PIN cambiado. Se cerró tu sesión en otros teléfonos.'); })
        .catch(function (e) { enviando(b, false); avisarError(e); });
    };
    document.getElementById('salir').onclick = function () { salir(false); };
  }

  // ---------- arranque ----------

  // ======================================================================
  // v8: VENTAS
  // ======================================================================
  //
  // Pestaña Ventas con sus apartados: Vender, Notas, Pedidos, Clientes, Solicitudes, Por facturar,
  // Cierre de ruta y Cierre de mes (cada uno según los permisos). Decisiones de Patho (20 y 21 dic 2026):
  // facturada o no se pregunta en cada venta; precios con IVA; la app marca "por facturar";
  // crédito por condiciones (contado, 15, 30 días con límite); folios por camioneta también sin señal;
  // pedidos que apartan; cancelar en 24 h o pedirlo; clientes nuevos provisionales; nota con un botón
  // (WhatsApp directo al teléfono del cliente, PDF para compartir e impresora Bluetooth en Android).
  // Sin señal se vende, se cobra y se dan de alta clientes: se guardan en el teléfono y se envían solos.

  var FORMA_PAGO_TXT = { EFECTIVO: 'Efectivo', TRANSFERENCIA: 'Transferencia', TARJETA: 'Tarjeta' };
  /** v11: nombre de un método de pago (del catálogo que manda el servidor). */
  function nombreMetodo(k) {
    if (!k) return '';
    var m = ((estado.dv && estado.dv.metodos) || []).filter(function (x) { return x.clave === k; })[0];
    return m ? m.nombre : (FORMA_PAGO_TXT[k] || k);
  }
  var CLASE_TXT = { F: 'Facturada', NF: 'No facturada' };

  /** Texto para comparar sin acentos ni mayúsculas. */
  function normal(s) { return String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim(); }
  function redondo(x) { return Math.round((Number(x) || 0) * 100) / 100; }

  function seccionesVentas() {
    return [
      { id: 'vender', texto: 'Vender', ver: puedeP('ventas', 'EDITAR') },
      { id: 'notas', texto: 'Notas', ver: puedeP('ventas', 'VER') },
      { id: 'pedidos', texto: 'Pedidos', ver: puedeP('pedidos', 'VER') },
      // v11: las solicitudes se aprueban en Revisar; aquí quien las pide ve las suyas y su estado.
      { id: 'solicitudes', texto: 'Mis solicitudes', ver: puedeP('ventas', 'EDITAR') && !puedeP('aprobar', 'EDITAR') },
      { id: 'ruta', texto: 'Cierre de ruta', ver: puedeP('cierre_ruta', 'VER') || !!miCamioneta() }
    ].filter(function (s) { return s.ver; });
  }

  /** La camioneta de quien vende (el vendedor ve solo la suya). */
  function miCamioneta() {
    var cams = estado.ubicaciones.filter(function (u) { return u.tipo === 'CAMIONETA' && u.activo === 'SI'; });
    if (rolEf() === 'VENDEDOR') return cams[0] || null;
    return cams.filter(function (u) { return u.responsable_id && estado.usuario && u.responsable_id === estado.usuario.id; })[0] || null;
  }

  // ---------- datos de ventas (clientes, condiciones, series, apartados), también sin señal ----------

  var dvPedido = null;
  function cargarDatosVentas() {
    // Si ya va en camino (hace menos de 5 segundos), se usa esa misma respuesta.
    if (dvPedido && dvPedido.de === quienVe() && Date.now() - dvPedido.t < 5000 && (!estado.dv || estado.dvViejo)) return dvPedido.p;
    var este = { de: quienVe(), t: Date.now() };
    este.p = llamar('datosVentas').then(function (d) {
      var viejos = {};
      ((estado.dv && estado.dv.clientes) || []).forEach(function (c) { viejos[c.id] = c; });
      estado.dv = d || {}; estado.dvViejo = false;
      // Los saldos vienen recién hechos del servidor, salvo que mientras tanto se haya vendido o cobrado algo.
      var fresco = este.t > saldosMovidos && !pendientes().length && este.de === quienVe();
      (estado.dv.clientes || []).forEach(function (c) {
        var v = viejos[c.id];
        if (v && v.saldo_ms > este.t && c.saldo !== undefined) Object.assign(c, { saldo: v.saldo, vencido: v.vencido, saldo_ms: v.saldo_ms, saldo_propio: v.saldo_propio, saldo_t: v.saldo_t });
        else if (fresco && c.saldo !== undefined) { c.saldo_ms = este.t; c.saldo_t = fechaLocal(este.t).slice(11, 16); }
      });
      if (estado.dv.minimos) estado.minimos = estado.dv.minimos;
      return estado.dv;
    });
    dvPedido = este;
    return este.p;
  }

  // ---------- v13: ayudas de Vender ----------

  /** Lápiz verde para editar (sin texto; el nombre va en aria-label). */
  function lapiz(id, que, extra) {
    return '<button type="button" class="lapiz"' + (id ? ' id="' + id + '"' : '') + ' aria-label="' + esc(que) + '" title="' + esc(que) + '"' + (extra || '') + '>' +
      '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="currentColor" d="M3 17.25V21h3.75L17.8 9.94l-3.75-3.75L3 17.25zM20.7 7.04a1 1 0 0 0 0-1.41l-2.34-2.34a1 1 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/></svg></button>';
  }

  /** AAAA-MM-DD → dd/mm/aaaa. */
  function fechaDMA(iso) { var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || '')); return m ? m[3] + '/' + m[2] + '/' + m[1] : ''; }

  /** Lo que un cliente puede comprar a crédito ahora: { solo (razón de solo contado), sin (sin límite), disponible }. */
  function creditoDe(cl) {
    var s = saldoCliente(cl);
    if (!cl) return { solo: 'solo contado' };
    if (cl.estado === 'PROVISIONAL') return { solo: 'solo contado (provisional)' };
    if (!(Number(cl.dias) > 0)) return { solo: 'solo contado' };
    if (s.vencido > 0.005 && cl.vencido_ok !== 'SI') return { solo: 'solo contado (tiene adeudo vencido)' };
    if (!(Number(cl.limite) > 0)) return { sin: true };
    return { disponible: redondo(Number(cl.limite) - s.saldo) };
  }

  /** "Debe $X · Disponible $Y" (el límite se ve en la ficha). */
  function lineaSaldo(cl) {
    if (!cl || cl.saldo === undefined) return '';
    var s = saldoCliente(cl), k = creditoDe(cl);
    return (s.saldo < -0.005 ? 'A favor <b>' + esc(dinero(-s.saldo)) + '</b>' : 'Debe <b>' + esc(dinero(s.saldo)) + '</b>') + (s.vencido > 0 ? ' · <span class="error-txt">vencido ' + esc(dinero(s.vencido)) + '</span>' : '') + ' · ' +
      (k.solo ? esc(k.solo) : (k.sin ? 'sin límite' : (k.disponible >= 0 ? 'disponible <b>' + esc(dinero(k.disponible)) + '</b>' : '<span class="error-txt">pasado de su límite por ' + esc(dinero(-k.disponible)) + '</span>')));
  }

  /** Qué tan reciente es el saldo que se ve: "actualizando…", o de qué hora es si no hay señal. */
  function lineaFrescura(cl) {
    if (!cl || cl.saldo === undefined) return '';
    if (estado.sinSenal) { var t = cl.saldo_t || (dv().fecha ? dv().fecha.slice(11, 16) : ''); return t ? 'saldo de las ' + esc(t) + ', sin conexión' : 'sin conexión'; }
    return cl.pidiendo ? 'actualizando saldo…' : '';
  }

  var SALDO_FRESCO_MS = 120000;
  /** Pide el saldo del cliente elegido mientras se captura la venta (sin borrar nada). */
  function refrescarSaldo(id, alLlegar) {
    var cl = clientePorId(id);
    if (!cl || cl.saldo === undefined || !puedeP('cuentas', 'VER')) return;
    if (cl.saldo_ms && cl.saldo_propio && Date.now() - cl.saldo_propio < 20000) return;
    cl.pidiendo = true;
    llamar('saldoCliente', { cliente_id: id }).then(function (r) {
      var x = clientePorId(id);
      if (!x) return;
      Object.assign(x, r, { pidiendo: false, saldo_ms: Date.now(), saldo_propio: Date.now(), saldo_t: fechaLocal(Date.now()).slice(11, 16) });
      guardarSaldo(x);
      alLlegar();
    }, function () { var x = clientePorId(id); if (x) x.pidiendo = false; alLlegar(); });
  }
  function saldoFresco(cl) { return !!cl && !!cl.saldo_ms && Date.now() - cl.saldo_ms < SALDO_FRESCO_MS; }

  // ---------- v13: autorización para vender abajo del mínimo ----------

  /** Renglones que quedan abajo del mínimo. */
  function lineasBajas(c) {
    return c.lineas.filter(function (l) { var p = productoPorId(l.producto_id), m = p ? minimoDe(p, l.unidad) : 0; return m > 0 && Number(l.precio) > 0 && Number(l.precio) < m - 0.005; })
      .map(function (l) { return { producto_id: l.producto_id, unidad: l.unidad, cantidad: Number(l.cantidad), precio: Number(l.precio) }; });
  }
  /** v15: lo que necesita autorización: precios abajo del mínimo y controlados (si Dirección lo tiene prendido). */
  function porAutorizar(c) {
    var r = lineasBajas(c).map(function (l) { l.bajo = true; return l; });
    if (!dv().controlados || c.modo === 'pedido') return r;
    c.lineas.forEach(function (l) {
      var p = productoPorId(l.producto_id);
      if (!p || p.controlado !== 'SI' || !(Number(l.cantidad) > 0) || !(Number(l.precio) > 0)) return;
      var ya = r.filter(function (x) { return x.producto_id === l.producto_id && x.unidad === l.unidad && x.cantidad === Number(l.cantidad) && x.precio === Number(l.precio) && !x.controlado; })[0];
      if (ya) ya.controlado = true; else r.push({ producto_id: l.producto_id, unidad: l.unidad, cantidad: Number(l.cantidad), precio: Number(l.precio), controlado: true });
    });
    return r;
  }
  function autTexto(lineas) { return lineas.map(function (l) { return l.producto_id + '|' + l.unidad + '|' + l.cantidad + '|' + Number(l.precio).toFixed(2); }).sort().join(';'); }

  /** ¿La autorización que tiene esta venta cubre todos los precios bajos? */
  function autCubre(c, bajas) {
    var a = c.aut;
    if (!a || !bajas.length) return false;
    if (a.via === 'PROPIA') return a.texto === autTexto(bajas) && !bajas.some(function (l) { return l.controlado; });
    if (a.via === 'CODIGO') return !!a.codigo && a.texto === autTexto(bajas) && Date.now() - a.t < 3600000;
    return a.estado === 'APROBADA' && bajas.every(function (l) { return a.lineas.some(function (x) { return x.producto_id === l.producto_id && x.unidad === l.unidad && l.cantidad <= x.cantidad && l.precio >= x.precio - 0.005; }); });
  }

  function hmacHex(texto, clave) {
    var enc = new TextEncoder();
    return crypto.subtle.importKey('raw', enc.encode(clave), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']).then(function (k) { return crypto.subtle.sign('HMAC', k, enc.encode(texto)); })
      .then(function (f) { return Array.prototype.map.call(new Uint8Array(f), function (b) { return ('0' + b.toString(16)).slice(-2); }).join(''); });
  }
  /** Seis dígitos (la misma cuenta que hace el servidor). */
  function seisDigitos(texto, clave) { return hmacHex(texto, clave).then(function (h) { return ('000000' + (parseInt(h.slice(0, 12), 16) % 1000000)).slice(-6); }); }

  /** Pide autorización en la app, o con un token dictado si no hay internet. */
  function pedirAutorizacion(c, listo) {
    var bajas = porAutorizar(c), clave = dv().clave_codigos || '', controlado = bajas.some(function (l) { return l.controlado; }), bajo = bajas.some(function (l) { return l.bajo; });
    function resumen() { return '<ul class="lista">' + bajas.map(function (l) { var p = productoPorId(l.producto_id) || {}; return '<li><strong>' + esc(p.nombre) + '</strong>' + etqControlado(p) + '<div class="sub">' + l.cantidad + ' ' + esc(unidadTxt(l.unidad, l.cantidad)) + ' a <b>' + esc(dinero(l.precio)) + '</b>' + (!l.bajo ? '' : ' · mínimo ' + esc(dinero(minimoDe(p, l.unidad))) + ' · lista ' + esc(dinero(precioLista(p, l.unidad)))) + '</div></li>'; }).join('') + '</ul>'; }
    var cuerpo = ventana({ titulo: 'Pedir autorización', html: (controlado ? '<p class="sub">Los medicamentos controlados los autoriza Dirección antes de venderlos.</p>' : '') + resumen() + '<form id="fAut"><label for="auMotivo">' + (bajo ? '¿Por qué ese precio?' : 'Motivo') + ' <span class="obligatorio">*</span></label><input id="auMotivo" maxlength="200" required placeholder="' + (bajo ? 'Ej. compra grande, se lleva 3 cajas' : 'Ej. cliente de siempre, trae receta') + '">' +
      '<button type="submit" class="btn">Pedir en la app</button></form>' +
      (clave ? '<button type="button" class="btn sec" id="auCodigo">Sin internet: pedir token</button><div id="auCaja"></div>' : '') });
    var f = cuerpo.querySelector('#fAut');
    f.onsubmit = function (ev) {
      ev.preventDefault();
      var m = document.getElementById('auMotivo').value.trim();
      if (!m) return avisar('Escribe el motivo.', true);
      var b = f.querySelector('button'); enviando(b, true, 'Enviando…');
      llamar('pedirAutorizacion', { lineas: JSON.stringify(bajas.map(function (l) { return { producto_id: l.producto_id, unidad: l.unidad, cantidad: l.cantidad, precio: l.precio }; })), cliente_id: c.cliente_id, ubicacion_id: c.ubicacion_id, motivo: m }).then(function (r) {
        c.aut = { via: 'APP', id: r.id, estado: 'PENDIENTE', lineas: bajas, avisa_a: r.avisa_a || [], t: Date.now() };
        guardarCarrito();
        avisar('Solicitud enviada' + (r.avisa_a && r.avisa_a.length ? ' a ' + r.avisa_a.join(' y ') : '') + '.');
        cerrarVentana(false, listo);
      }).catch(function (e) {
        enviando(b, false);
        avisar(e && e.local && clave ? 'Sin señal: pide el token (botón de abajo).' : errorTexto(e), true);
      });
    };
    var bc = document.getElementById('auCodigo');
    if (bc) bc.onclick = function () {
      var bloque = Math.floor(Date.now() / 1800000), texto = autTexto(bajas);
      seisDigitos('N|' + texto + '|' + bloque, clave).then(function (numero) {
        document.getElementById('auCaja').innerHTML = '<div class="nota-caja"><p>Llama a quien autoriza y dale este número de solicitud:</p><p class="codigo-grande">' + numero.slice(0, 3) + ' ' + numero.slice(3) + '</p>' +
          '<p class="sub">Dile también el producto y el precio. Te va a dictar un token que solo sirve para esta venta y este precio, durante una hora.</p>' +
          '<label for="auCod">Token que te dictaron</label><input id="auCod" inputmode="numeric" maxlength="7" autocomplete="off"><button type="button" class="btn" id="auUsar">Usar token</button></div>';
        document.getElementById('auUsar').onclick = function () {
          var cod = document.getElementById('auCod').value.replace(/\D/g, '');
          seisDigitos('C|' + numero, clave).then(function (bueno) {
            if (cod !== bueno) return avisar('Ese token no es de esta solicitud. Revísalo con quien te lo dio.', true);
            c.aut = { via: 'CODIGO', codigo: cod, bloque: bloque, texto: texto, t: Date.now() };
            guardarCarrito();
            avisar(bajo ? 'Precio autorizado.' : 'Venta autorizada.');
            cerrarVentana(false, listo);
          });
        };
      });
    };
    document.getElementById('auMotivo').focus();
  }

  var relojAut = null;
  /** Mientras se espera respuesta, pregunta cada 6 segundos (solo con Vender abierta). */
  function vigilarAutorizacion(c, gen, alCambiar) {
    clearTimeout(relojAut);
    if (!c.aut || c.aut.via !== 'APP' || c.aut.estado !== 'PENDIENTE') return;
    relojAut = setTimeout(function () {
      if (!vigente(gen) || estado.carrito !== c || !c.aut) return;
      if (document.hidden || estado.sinSenal) return vigilarAutorizacion(c, gen, alCambiar);
      llamar('estadoAutorizacion', { id: c.aut.id }).then(function (r) {
        if (!vigente(gen) || !c.aut || c.aut.id !== r.id) return;
        if (r.estado !== 'PENDIENTE') {
          c.aut.estado = r.estado; c.aut.resolvio = r.resolvio; c.aut.nota = r.nota;
          guardarCarrito();
          avisar(r.estado === 'APROBADA' ? r.resolvio + ' autorizó la venta.' : r.resolvio + ' no autorizó la venta' + (r.nota ? ': ' + r.nota : '.'), r.estado !== 'APROBADA');
          if (navigator.vibrate) { try { navigator.vibrate(200); } catch (e) {} }
          alCambiar();
        } else vigilarAutorizacion(c, gen, alCambiar);
      }, function () { vigilarAutorizacion(c, gen, alCambiar); });
    }, 6000);
  }

  /** v13/v15: precios bajos o controlados: pedir permiso, esperar respuesta o decir quién autorizó. La usan Vender y la vista sencilla. */
  function cajaAutorizacion(box, c, gen, repintar, alLlegar) {
    if (!box) return;
    var piden = c.modo === 'pedido' ? [] : porAutorizar(c);
    if (!piden.length) { box.innerHTML = ''; return; }
    var a = c.aut, ok = autCubre(c, piden), controlado = piden.some(function (l) { return l.controlado; }), bajo = piden.some(function (l) { return l.bajo; });
    if (ok) box.innerHTML = '<div class="nota-caja bien">' + (a.via === 'PROPIA' ? 'Tú autorizas vender abajo del mínimo. Queda registrado.' : (a.via === 'CODIGO' ? 'Autorizado con token.' : 'Autorizado por ' + esc(a.resolvio) + '.')) + '</div>';
    else if (a && a.via === 'APP' && a.estado === 'PENDIENTE') box.innerHTML = '<div class="nota-caja">Esperando la autorización' + (a.avisa_a && a.avisa_a.length ? ' (' + esc(a.avisa_a.join(', ')) + ')' : '') + '… <button type="button" class="enlace" id="vAutOtra">Cambiar solicitud</button></div>';
    else box.innerHTML = '<div class="nota-caja">' + (a && a.estado === 'RECHAZADA' ? esc(a.resolvio) + ' no lo autorizó' + (a.nota ? ': ' + esc(a.nota) : '') + '. ' : (controlado ? 'Lleva un medicamento controlado: lo autoriza Dirección' + (bajo ? ', junto con el precio abajo del mínimo' : '') + '. ' : 'Hay precios abajo del mínimo. ')) +
      (!controlado && (dv().autoriza || {}).minimo ? '<button type="button" class="btn-chico" id="vAutYo">Vender así (yo autorizo)</button>' : '<button type="button" class="btn-chico lleno" id="vAutPedir">Pedir autorización</button>') + '</div>';
    var b;
    if ((b = document.getElementById('vAutPedir')) || (b = document.getElementById('vAutOtra'))) b.onclick = function () { pedirAutorizacion(c, repintar); };
    if ((b = document.getElementById('vAutYo'))) b.onclick = function () { c.aut = { via: 'PROPIA', texto: autTexto(piden) }; guardarCarrito(); repintar(); };
    vigilarAutorizacion(c, gen, alLlegar);
  }

  // ---------- v15: tarjeta de un producto en la venta (Vender y vista sencilla) ----------

  /** Ícono y color según la categoría del producto. */
  function tipoDe(p) {
    var t = normal(p && p.categoria), f = normal((p && p.forma) || '') + ' ' + normal((p && p.presentacion) || '');
    if (/medic/.test(t)) return ['med', /tablet|comprim|gragea/.test(f) ? 'tableta' : 'capsula'];
    if (/soluc|suero/.test(t)) return ['sol', 'suero'];
    if (/inyec|venoc|jering|aguja/.test(t)) return ['iny', 'jeringa'];
    if (/diagn|equipo/.test(t)) return ['equ', 'equipo'];
    if (/protec|campo|guante/.test(t)) return ['pro', 'escudo'];
    if (/curac|antis/.test(t)) return ['cur', 'curacion'];
    return ['otro', 'productos'];
  }
  function mosaico(p) { var t = tipoDe(p); return '<span class="tipo t-' + t[0] + '" title="' + esc((p && p.categoria) || 'Sin categoría') + '">' + ico(t[1]) + '</span>'; }

  /** − [cantidad] + */
  function htmlPasos(i, l, nombre) {
    return '<div class="pasos"><button type="button" data-menos="' + i + '" aria-label="Quitar uno">' + ico('menos') + '</button><input type="number" min="1" step="1" inputmode="numeric" data-campo="cantidad" data-cant="' + i + '" aria-label="Cantidad de ' + esc(nombre) + '" value="' + esc(l.cantidad) + '"><button type="button" data-mas="' + i + '" aria-label="Agregar uno">' + ico('agregar') + '</button></div>';
  }
  var precioAbierto = null; // renglón cuyo precio se está cambiando (solo con el lápiz)
  /** El precio se ve fijo; solo se cambia tocando el lápiz. */
  function htmlPrecio(i, l, p) {
    return '<span class="precio">' + esc(dinero(l.precio)) + (l.unidad === 'CAJA' ? ' por caja' : ' c/u') + ' ' + lapiz('', 'Cambiar precio de ' + p.nombre, ' data-precio="' + i + '"') + '</span>';
  }
  function htmlEditarPrecio(i, l, p) {
    var min = minimoDe(p, l.unidad);
    return '<form class="edita" data-edita="' + i + '"><label for="vPrecio">Precio por ' + (l.unidad === 'CAJA' ? 'caja' : 'pieza') + '</label><div class="edita-fila"><div class="din"><i>$</i><input id="vPrecio" data-campo="precio" type="number" min="0" step="0.01" inputmode="decimal" value="' + esc(l.precio) + '"></div>' +
      '<dl><dt>Lista</dt><dd>' + esc(dinero(precioLista(p, l.unidad))) + '</dd>' + (min ? '<dt>Mínimo</dt><dd>' + esc(dinero(min)) + '</dd>' : '') + '</dl></div><p class="bajo oculto" id="vBajo"></p>' +
      '<div class="edita-botones"><button type="button" id="vPrecioNo">Cancelar</button><button type="submit" class="ok">Cambiar precio</button></div></form>';
  }
  /** Conecta lápiz, cancelar y guardar del precio. raiz: donde están los renglones. */
  /** Si la barra del total o el menú tapan algo recién abierto, lo sube a la mitad de la pantalla. */
  function destapar(el) {
    var barra = document.getElementById('vCobro') || document.getElementById('menu');
    if (!el || !el.scrollIntoView || !barra) return;
    var r = el.getBoundingClientRect(), b = barra.getBoundingClientRect();
    if (r.top < 90 || (r.bottom > b.top && r.top < b.bottom) || r.bottom > window.innerHeight) el.scrollIntoView({ block: 'center' });
  }
  function conectarPrecio(raiz, c, repintar, esPedido) {
    Array.prototype.forEach.call(raiz.querySelectorAll('[data-precio]'), function (b) {
      b.onclick = function () { precioAbierto = c.lineas[Number(b.dataset.precio)]; repintar(); var x = document.getElementById('vPrecio'); if (x) { x.focus(); if (x.select) x.select(); destapar(x.form); } };
    });
    var f = raiz.querySelector('form.edita');
    if (!f) return;
    var l = c.lineas[Number(f.dataset.edita)], p = productoPorId(l.producto_id) || {}, min = minimoDe(p, l.unidad), x = document.getElementById('vPrecio'), bajo = document.getElementById('vBajo');
    function revisar() {
      var v = Number(x.value), si = min > 0 && v > 0 && v < min - 0.005;
      bajo.classList.toggle('oculto', !si);
      bajo.textContent = esPedido ? 'Está abajo del mínimo: en un pedido no se puede.' : ((dv().autoriza || {}).minimo ? 'Está abajo del mínimo: tú lo autorizas al guardar.' : 'Está abajo del mínimo: va a pedir autorización.');
    }
    x.oninput = revisar; revisar();
    document.getElementById('vPrecioNo').onclick = function () { precioAbierto = null; repintar(); };
    f.onsubmit = function (ev) {
      ev.preventDefault();
      if (!(Number(x.value) > 0)) return avisar('Escribe el precio.', true);
      l.precio = redondo(x.value); precioAbierto = null; guardarCarrito(); repintar();
    };
  }
  /** Avisos y botones de un renglón: lo que falta, pasar piezas a otra nota, "Sí lo traigo". */
  function htmlAvisosRenglon(i, x) {
    return (x.error ? '<div class="alerta" role="alert"><p>' + ico('revisar') + '<span>' + esc(x.error) + '</span></p>' + (x.segunda ? botonSegunda(i, x.segunda) : '') + '</div>' : '') + (x.aviso ? '<div class="nota-caja">' + esc(x.aviso) + '</div>' : '') +
      (x.rojo ? '<div class="alerta" role="status"><p>' + ico('revisar') + '<span>' + esc(x.rojo) + '</span></p></div>' : '');
  }
  function botonSegunda(i, n) { return '<button type="button" class="btn-rojo" data-segunda="' + i + '">Pasar ' + cuantas(n, 'pieza') + ' a otra nota sin factura</button>'; }

  // ---------- v13: comprobante de transferencia (clave de rastreo o captura) ----------

  /** Campos que salen al cobrar por transferencia. t: { rastreo, imagen, nombre } que se va llenando. */
  function htmlTransferencia(pref, t) {
    return '<div class="nota-caja" id="' + pref + 'Transf"><strong>Comprobante de la transferencia</strong><p class="sub">Con uno basta. Queda por confirmar hasta que se vea en el banco.</p>' +
      '<label for="' + pref + 'Rastreo">Clave de rastreo o folio</label><input id="' + pref + 'Rastreo" maxlength="60" autocomplete="off" value="' + esc((t && t.rastreo) || '') + '">' +
      '<label for="' + pref + 'Foto">Captura de la transferencia</label><input id="' + pref + 'Foto" type="file" accept="image/*"><div class="sub" id="' + pref + 'FotoTxt">' + (t && t.imagen ? 'Captura lista ✓' : '') + '</div></div>';
  }
  function conectarTransferencia(pref, t, alCambiar) {
    var r = document.getElementById(pref + 'Rastreo'), f = document.getElementById(pref + 'Foto');
    if (!r) return;
    r.oninput = function () { t.rastreo = r.value.trim(); if (alCambiar) alCambiar(); };
    f.onchange = function () {
      if (!f.files || !f.files[0]) return;
      document.getElementById(pref + 'FotoTxt').textContent = 'Preparando la captura…';
      reducirImagen(f.files[0]).then(function (img) { t.imagen = img; var x = document.getElementById(pref + 'FotoTxt'); if (x) x.textContent = 'Captura lista ✓'; if (alCambiar) alCambiar(); },
        function () { var x = document.getElementById(pref + 'FotoTxt'); if (x) x.textContent = ''; avisar('No se pudo leer esa imagen. Prueba con otra o escribe la clave de rastreo.', true); });
    };
  }
  function faltaComprobante(forma, monto, t) { return forma === 'TRANSFERENCIA' && Number(monto) > 0 && !(t && (t.rastreo || t.imagen)); }

  /** Foto o captura → JPG chico (para que suba rápido y quepa en la cola sin señal). */
  function reducirImagen(archivo) {
    return new Promise(function (ok, mal) {
      var url = URL.createObjectURL(archivo), im = new Image();
      im.onerror = function () { URL.revokeObjectURL(url); mal(new Error('imagen')); };
      im.onload = function () {
        try {
          var lado = 1100, q = 0.6, r = '';
          for (var i = 0; i < 5; i++) {
            var k = Math.min(1, lado / Math.max(im.width, im.height));
            var cv = document.createElement('canvas');
            cv.width = Math.round(im.width * k); cv.height = Math.round(im.height * k);
            var x = cv.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, cv.width, cv.height); x.drawImage(im, 0, 0, cv.width, cv.height);
            r = cv.toDataURL('image/jpeg', q);
            if (r.length < 150000) break;
            lado = Math.round(lado * 0.8); q = Math.max(0.4, q - 0.05);
          }
          URL.revokeObjectURL(url);
          if (r.length > 370000) return mal(new Error('grande'));
          ok(r);
        } catch (e) { mal(e); }
      };
      im.src = url;
    });
  }

  /** Manda la captura por detrás (si no hay señal, se queda en la cola). de: el envío de la venta o abono. */
  function mandarCaptura(de, imagen) {
    if (!imagen) return;
    ponerEnCola({ accion: 'subirCaptura', datos: { de_envio: de, imagen: imagen }, t: Date.now(), resumen: 'Captura de transferencia', como: textoVerComo(), detras: true });
    enviarPendientes();
  }

  function dv() { return estado.dv || { clientes: [], condiciones: [], series: {}, apartados: [], formas_pago: ['EFECTIVO', 'TRANSFERENCIA', 'TARJETA'] }; }

  function clientePorId(id) { return (dv().clientes || []).filter(function (c) { return c.id === id; })[0] || null; }

  function condicionPorId(id) { return (dv().condiciones || []).filter(function (c) { return c.id === id; })[0] || null; }

  /** Lo guardado sin señal todavía por enviar, de una acción. */
  function enCola(accion) { return pendientes().filter(function (x) { return x.accion === accion; }); }

  /** Saldo del cliente contando lo que se hizo sin señal y aún no se envía. */
  function saldoCliente(c) {
    if (!c) return { saldo: 0, vencido: 0 };
    var s = Number(c.saldo) || 0;
    enCola('registrarVenta').forEach(function (x) {
      if (x.datos.cliente_id !== c.id) return;
      s += (Number(x.total) || 0) - (Number(x.pagado) || 0);
    });
    enCola('registrarAbono').forEach(function (x) { if (x.datos.cliente_id === c.id) s -= Number(x.datos.importe) || 0; });
    return { saldo: redondo(s), vencido: Number(c.vencido) || 0 };
  }

  /** Lo apartado del pedido que se surte cuenta como libre solo si la nota sale de donde se apartó. */
  function apartaDe(c) { return !c.pedido_ub || c.pedido_ub === c.ubicacion_id ? c.pedido_aparta : null; }

  /**
   * Piezas libres de un producto en una ubicación: lo que hay, menos lo apartado por pedidos
   * (salvo el pedido que se está surtiendo) y menos lo vendido sin señal que aún no se envía.
   */
  function libresPara(ubicacionId, productoId, pedidoAparta) {
    var F = 0, NF = 0;
    ((estado.ex && estado.ex.filas) || []).forEach(function (e) {
      // v13: lo caducado no se vende.
      if (e.ubicacion_id === ubicacionId && e.producto_id === productoId && !yaCaduco(e.caducidad)) { F += e.F; NF += e.NF; }
    });
    (dv().apartados || []).forEach(function (a) {
      if (a[0] === ubicacionId && a[1] === productoId) { F -= Number(a[2]) || 0; NF -= Number(a[3]) || 0; }
    });
    if (pedidoAparta) { var ap = pedidoAparta[productoId]; if (ap) { F += ap.F || 0; NF += ap.NF || 0; } }
    enCola('registrarVenta').forEach(function (x) {
      if (x.datos.ubicacion_id !== ubicacionId) return;
      var lineas = [];
      try { lineas = JSON.parse(x.datos.lineas); } catch (e) { lineas = []; }
      lineas.forEach(function (l) {
        if (l.producto_id !== productoId) return;
        var p = productoPorId(productoId);
        var pz = (Number(l.cantidad) || 0) * (l.unidad === 'CAJA' ? (Number(p && p.piezas_caja) || 1) : 1);
        if (x.datos.clase === 'F') F -= pz;
        else { var t = Math.min(Math.max(NF, 0), pz); NF -= t; F -= pz - t; }
      });
    });
    return { F: Math.max(0, F), NF: Math.max(0, NF) };
  }

  /** v13: ¿ya caducó? (el día de su caducidad todavía se vende; igual que el servidor). */
  function yaCaduco(cad) { return !!cad && String(cad).slice(0, 10) < hoyMas(0); }

  /** v13: piezas caducadas de un producto en una ubicación (no se venden). */
  function caducadasEn(ubicacionId, productoId) {
    var n = 0;
    ((estado.ex && estado.ex.filas) || []).forEach(function (e) { if (e.ubicacion_id === ubicacionId && e.producto_id === productoId && yaCaduco(e.caducidad)) n += Math.max(0, e.F) + Math.max(0, e.NF); });
    return n;
  }

  /** Lotes de un producto en una ubicación (para elegir a mano), primero el que caduca antes. v13: sin los caducados. */
  function lotesEn(ubicacionId, productoId) {
    return ((estado.ex && estado.ex.filas) || []).filter(function (e) { return e.ubicacion_id === ubicacionId && e.producto_id === productoId && !yaCaduco(e.caducidad); })
      .sort(function (a, b) { return (a.caducidad || '9999') < (b.caducidad || '9999') ? -1 : ((a.caducidad || '9999') > (b.caducidad || '9999') ? 1 : 0); });
  }

  function minimoDe(p, unidad) {
    var m = (estado.minimos || dv().minimos || {})[p.id];
    return m ? Number(unidad === 'CAJA' ? m[1] : m[0]) || 0 : 0;
  }

  function precioLista(p, unidad) { return Number(unidad === 'CAJA' ? p.precio_caja_general : p.precio_general) || 0; }

  // ---------- folios propios por camioneta (también sin señal) ----------

  function serieDe(ubicacionId) { var s = (dv().series || {})[ubicacionId]; return s ? s.serie : ''; }

  /** Reserva el siguiente folio de la serie de esa ubicación (R1-0001…). Sin serie, lo pone el servidor. */
  function siguienteFolio(ubicacionId) {
    var s = (dv().series || {})[ubicacionId];
    if (!s || !s.serie) return '';
    var clave = 'jea_folio:' + s.serie;
    var n = Math.max(Number(s.ultimo) || 0, Number(leer(clave)) || 0) + 1;
    escribir(clave, n);
    return s.serie + '-' + ('000' + n).slice(-Math.max(4, String(n).length));
  }

  function anotarFolio(folio) {
    var m = /^([A-Z]{1,2}\d*)-(\d+)$/.exec(String(folio || ''));
    if (!m) return;
    var clave = 'jea_folio:' + m[1];
    if (Number(m[2]) > (Number(leer(clave)) || 0)) escribir(clave, Number(m[2]));
  }

  // ---------- la venta en curso (se guarda en el teléfono: si sales de la pantalla no se pierde) ----------

  function claveCarrito() { return 'jea_carrito:' + (estado.usuario ? estado.usuario.id : '') + (estado.verComo ? '@' + textoVerComo() : ''); } // v13: uno por perfil

  function carritoNuevo(modo) {
    var cam = miCamioneta();
    var general = estado.ubicaciones.filter(function (u) { return u.tipo === 'GENERAL'; })[0];
    return { modo: modo || 'venta', ubicacion_id: (modo === 'pedido' ? general : (cam || general) || {}).id || '', cliente_id: '', clase: '', forma: 'CONTADO', forma_pago: '',
      pagado: '', lineas: [], descuento: { tipo: 'ninguno', pct: 0 }, guardar: false, nota: '', pedido_id: '', pedido_folio: '', pedido_aparta: null, fecha_entrega: '' };
  }

  function carrito() {
    if (!estado.carrito) estado.carrito = leer(claveCarrito()) || carritoNuevo();
    return estado.carrito;
  }

  function guardarCarrito() { escribir(claveCarrito(), estado.carrito); }

  // ---------- v17: borradores de venta ----------
  //
  // Una venta a medias se guarda con "Guardar como borrador", o sola al salir de Vender, y se retoma después.
  // Viven en este teléfono, por persona (también sin señal, y siguen ahí al cerrar sesión). No apartan producto:
  // la existencia se revisa al cerrar la nota y la primera que se cierra se lo lleva. No confundir con los borradores
  // de las ventanas de edición (jea_borrador:), que duran 30 minutos.

  var MAX_BORRADORES = 40, BORRADOR_VIEJO_MS = 2 * 86400000;
  function claveBorradores() { return claveCarrito().replace('jea_carrito:', 'jea_borradores:'); }
  function borradores() { var l = estado.usuario ? leer(claveBorradores()) : null; return Array.isArray(l) ? l.filter(function (b) { return b && b.id && b.c && Array.isArray(b.c.lineas); }) : []; }
  function ponerBorradores(l) { escribir(claveBorradores(), l.length ? l : null); return borradores().length === l.length; }
  function quitarBorrador(id) { if (id) ponerBorradores(borradores().filter(function (b) { return b.id !== id; })); }
  /** Los que no son la venta que está abierta. */
  function otrosBorradores() { var c = estado.carrito || {}; return borradores().filter(function (b) { return b.id !== c.bor; }); }

  /** Guarda (o actualiza) el borrador de la venta c. Falso si el teléfono no lo pudo guardar. */
  function guardarBorradorVenta(c) {
    var l = borradores(), nuevo = !c.bor || !l.some(function (b) { return b.id === c.bor; });
    if (nuevo && l.length >= MAX_BORRADORES) return false;
    if (!c.bor) c.bor = 'b' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    if (c === estado.carrito && estado.comprobante) c.rastreo = estado.comprobante.rastreo || '';
    var copia = JSON.parse(JSON.stringify(c));
    // El precio de lista de hoy, para avisar si cambia mientras espera.
    copia.lineas.forEach(function (x) { var p = productoPorId(x.producto_id); if (p && x.lista === undefined) x.lista = precioLista(p, x.unidad); });
    var antes = l.filter(function (b) { return b.id === c.bor; })[0];
    if (antes && JSON.stringify(antes.c) === JSON.stringify(copia)) return true;
    return ponerBorradores([{ id: c.bor, t: Date.now(), c: copia }].concat(l.filter(function (b) { return b.id !== c.bor; })));
  }

  /** ¿Esa pantalla es la de vender? */
  function esDeVender(st) {
    if (st.p === 'fventa') return true;
    if (st.p !== 'ventas') return false;
    var s = seccionesVentas(), sub = s.some(function (x) { return x.id === st.sub; }) ? st.sub : (s[0] || {}).id;
    return sub === 'vender';
  }
  /** La venta con productos que se queda a medias se guarda sola (una vez: después se actualiza la misma). */
  function borradorAlSalir(decir) {
    var c = estado.carrito;
    if (!estado.usuario || !c || !c.lineas || !c.lineas.length || ventasHechas.has(c)) return;
    var nuevo = !c.bor;
    if (!guardarBorradorVenta(c)) return;
    guardarCarrito();
    if (decir && nuevo) avisar('Tu venta a medias se guardó como borrador.');
  }
  // Si el teléfono cierra la app, la venta a medias tampoco se pierde.
  window.addEventListener('pagehide', function () { borradorAlSalir(); });
  document.addEventListener('visibilitychange', function () { if (document.hidden) borradorAlSalir(); });

  /** Cambia la venta que está abierta (y su comprobante de transferencia, que no es el de la otra). */
  function ponerCarrito(c) { estado.carrito = c; estado.comprobante = c.rastreo ? { rastreo: c.rastreo } : null; guardarCarrito(); }

  /** Abre un borrador: la venta que estaba a medias pasa a ser otro borrador. */
  function retomarBorrador(id) {
    var b = borradores().filter(function (x) { return x.id === id; })[0];
    if (!b) { avisar('Ese borrador ya no está.', true); return null; }
    borradorAlSalir();
    var c = Object.assign(carritoNuevo(b.c.modo), JSON.parse(JSON.stringify(b.c)), { bor: b.id });
    c.lineas.forEach(function (l) { var p = productoPorId(l.producto_id); if (!p || Math.abs(precioLista(p, l.unidad) - Number(l.lista)) < 0.005) delete l.lista; });
    ponerCarrito(c);
    cargarExistencias(true).catch(function () { /* sin señal, con lo guardado */ });
    return c;
  }
  /** Renglones cuyo precio de lista cambió desde que se guardó el borrador. */
  function preciosCambiados(c) { return c.lineas.filter(function (l) { return l.lista !== undefined && productoPorId(l.producto_id); }); }
  function htmlPreciosCambiados(c) {
    var l = preciosCambiados(c);
    return !l.length ? '' : '<div class="nota-caja" id="vCambioPrecio"><b>' + (l.length === 1 ? 'Cambió un precio' : 'Cambiaron ' + l.length + ' precios') + ' desde que guardaste este borrador.</b><ul class="sub">' + l.map(function (x) {
      var p = productoPorId(x.producto_id); return '<li>' + esc(p.nombre) + ': de ' + esc(dinero(x.lista)) + ' a ' + esc(dinero(precioLista(p, x.unidad))) + '</li>'; }).join('') + '</ul><div class="acciones"><button type="button" class="btn-chico lleno" id="vPreciosHoy">Poner los de hoy</button><button type="button" class="btn-chico" id="vPreciosAntes">Dejar los de antes</button></div></div>';
  }
  function conectarPreciosCambiados(c, listo) {
    var a = document.getElementById('vPreciosHoy'), b = document.getElementById('vPreciosAntes');
    if (!a) return;
    function fin(hoy) { c.lineas.forEach(function (l) { var p = productoPorId(l.producto_id); if (hoy && l.lista !== undefined && p) l.precio = precioConDescuento(p, l.unidad, c.descuento); delete l.lista; }); guardarCarrito(); listo(); }
    a.onclick = function () { fin(true); }; b.onclick = function () { fin(false); };
  }

  function piezasDe(l) { var p = productoPorId(l.producto_id) || {}; return Math.floor(Number(l.cantidad) || 0) * (l.unidad === 'CAJA' ? (Number(p.piezas_caja) || 1) : 1); }
  /** Piezas de un producto que piden los otros borradores que salen del mismo lugar (los pedidos no cuentan: esos apartan). */
  function pidenBorradores(ubicacionId, productoId, menos) {
    return borradores().reduce(function (t, b) {
      if (b.id === menos || b.c.modo === 'pedido' || b.c.ubicacion_id !== ubicacionId) return t;
      return t + b.c.lineas.concat(b.c.segunda || []).reduce(function (n, l) { return n + (l.producto_id === productoId ? piezasDe(l) : 0); }, 0);
    }, 0);
  }
  /** Productos de un borrador que no alcanzan si se cierran todos: [nombre]. */
  function noAlcanzan(b) {
    if (!estado.ex || b.c.modo === 'pedido') return [];
    var visto = {}, abierta = estado.carrito && estado.carrito.modo !== 'pedido' && estado.carrito.ubicacion_id === b.c.ubicacion_id ? estado.carrito : null;
    return b.c.lineas.filter(function (l) {
      if (visto[l.producto_id] || !productoPorId(l.producto_id)) return false;
      visto[l.producto_id] = true;
      var lib = libresPara(b.c.ubicacion_id, l.producto_id, apartaDe(b.c));
      var piden = pidenBorradores(b.c.ubicacion_id, l.producto_id, abierta && abierta.bor) + (abierta ? abierta.lineas.reduce(function (n, x) { return n + (x.producto_id === l.producto_id ? piezasDe(x) : 0); }, 0) : 0);
      return piden > lib.F + lib.NF;
    }).map(function (l) { return productoPorId(l.producto_id).nombre; });
  }
  /** Renglones de la lista de borradores. */
  function htmlBorradores(l) {
    return l.map(function (b) {
      var cl = clientePorId(b.c.cliente_id), n = b.c.lineas.length, total = redondo(b.c.lineas.reduce(function (t, x) { return t + redondo((Number(x.precio) || 0) * (Number(x.cantidad) || 0)); }, 0)), faltan = noAlcanzan(b), viejo = Date.now() - b.t > BORRADOR_VIEJO_MS;
      return '<li data-bor="' + esc(b.id) + '"><div class="mov-cab"><strong>' + esc(cl ? cl.nombre : (b.c.cliente_id ? 'Cliente' : 'Mostrador')) + '</strong><b>' + esc(dinero(total)) + '</b></div><div class="sub">' + (b.c.modo === 'pedido' ? 'Pedido · ' : '') + esc(n ? cuantas(n, 'producto') : 'sin productos') + ' · ' + (viejo ? '<span class="etq pronto">' + esc(haceCuanto(b.t)) + '</span>' : esc(haceCuanto(b.t))) + '</div>' +
        (faltan.length ? '<div class="error-txt">Entre todos piden más de lo que hay de ' + esc(faltan.slice(0, 3).join(', ')) + (faltan.length > 3 ? ' y ' + (faltan.length - 3) + ' más' : '') + '.</div>' : '') +
        '<div class="acciones"><button type="button" class="btn-chico lleno" data-retomar="' + esc(b.id) + '">Seguir esta venta</button><button type="button" class="btn-chico" data-tirar="' + esc(b.id) + '">Borrar</button></div></li>';
    }).join('');
  }
  function conectarBorradores(caja, alRetomar, alCambiar) {
    Array.prototype.forEach.call(caja.querySelectorAll('[data-retomar]'), function (b) { b.onclick = function () { var c = retomarBorrador(b.dataset.retomar); if (c) alRetomar(c); else alCambiar(); }; });
    Array.prototype.forEach.call(caja.querySelectorAll('[data-tirar]'), function (b) { b.onclick = function () {
      var id = b.dataset.tirar, x = borradores().filter(function (y) { return y.id === id; })[0], quien = claveBorradores();
      quitarBorrador(id); alCambiar();
      if (x) avisarConDeshacer('Borrador borrado.', function () { if (quien !== claveBorradores()) return; ponerBorradores([x].concat(borradores())); alCambiar(); });
    }; });
  }

  // ---------- v17: lo de la última vez de cada cliente ----------

  /**
   * Pone el cliente en la venta con su descuento guardado y, si no se había elegido, la factura y el pago de su última compra.
   * c.rec dice qué puso la app: eso se cambia al cambiar de cliente; lo que eligió la persona se queda.
   */
  function ponerCliente(c, id) {
    var cl = clientePorId(id), r = c.rec || {}, u = cl && cl.ult;
    c.cliente_id = id || ''; c.guardar = false;
    if (r.clase) c.clase = '';
    if (r.pago) { c.forma = 'CONTADO'; c.forma_pago = ''; c.pagado = ''; }
    c.rec = {};
    if (!cl) return;
    if (Number(cl.descuento) > 0 && c.descuento.tipo === 'ninguno') { c.descuento = { tipo: 'pct', pct: Number(cl.descuento), libre: [5, 10].indexOf(Number(cl.descuento)) < 0 }; aplicarDescuento(c); }
    if (!u || c.pedido_id || c.viene_de) return;
    if (!c.clase && (u[0] === 'F' || u[0] === 'NF')) { c.clase = u[0]; c.rec.clase = true; }
    if (c.modo === 'pedido' || c.forma !== 'CONTADO' || c.forma_pago) return;
    if (u[1] === 'CREDITO') { if (!creditoDe(cl).solo) { c.forma = 'CREDITO'; c.rec.pago = true; } }
    else if (u[2] && (dv().formas_pago || []).indexOf(u[2]) >= 0) { c.forma_pago = u[2]; c.rec.pago = true; }
  }
  function textoPago(c) { return c.forma === 'CREDITO' ? 'a crédito' : (c.forma_pago ? 'de contado, en ' + nombreMetodo(c.forma_pago).toLowerCase() : ''); }
  function textoRecordado(c) {
    var r = c.rec || {}, l = [r.clase ? (c.clase === 'F' ? 'con factura' : 'sin factura') : '', r.pago ? textoPago(c) : ''].filter(Boolean);
    return l.length ? 'Como la última vez: ' + l.join(', ') + '.' : '';
  }

  // ---------- v17: Vender por pasos o todo junto ----------

  function claveVerVender() { return 'jea_vender:' + (estado.usuario ? estado.usuario.id : ''); }
  /** Lo que eligió esta persona en este aparato; si no ha elegido, por pasos en el teléfono y todo junto en la computadora. */
  function porPasos() { var v = leer(claveVerVender()); return v === 'pasos' || (v !== 'junto' && !esEscritorio()); }
  /** El primer paso al que le falta algo. */
  function pasoSugerido(c) { return !c.clase || (c.modo === 'pedido' && !c.cliente_id) ? 1 : (!c.lineas.length ? 2 : 3); }
  /** Va a un paso: hacia adelante es un paso nuevo del historial; a uno ya visto, se regresa. */
  function irPaso(k) {
    if (ignorarPop > 0) return trasRegreso(function () { irPaso(k); });
    var h = history.state || {}, camino = h.pasos || [1], i = camino.indexOf(k);
    if (!estado.alPaso || i === camino.length - 1) return;
    if (i >= 0) return history.go(i - camino.length + 1);
    history.pushState(Object.assign({}, h, { paso: k, pasos: camino.concat([k]), n: nivel() + 1 }), '');
    estado.alPaso(k);
  }
  /** Regresa el historial al primer paso, sin dibujar (la pantalla ya está en él). */
  function alPrimerPaso(despues) {
    if (ignorarPop > 0) return trasRegreso(function () { alPrimerPaso(despues); });
    var camino = (history.state || {}).pasos || [1];
    if (camino.length < 2) { if (despues) despues(); return; }
    ignorarPop++; despuesPop = despues || null;
    history.go(1 - camino.length);
  }

  /** Precio de un renglón según el descuento elegido (nunca abajo del mínimo). */
  function precioConDescuento(p, unidad, desc) {
    var lista = precioLista(p, unidad), min = minimoDe(p, unidad);
    if (desc.tipo === 'minimo') return min > 0 ? min : lista;
    if (desc.tipo === 'pct' && desc.pct > 0) {
      var x = redondo(lista * (1 - desc.pct / 100));
      return min > 0 && x < min ? min : x;
    }
    return lista;
  }

  function aplicarDescuento(c) {
    c.lineas.forEach(function (l) { var p = productoPorId(l.producto_id); if (p) l.precio = precioConDescuento(p, l.unidad, c.descuento); });
  }

  /** v13: al surtir un pedido se marca el descuento con el que se capturó (antes quedaba "Precio de lista"). */
  function descuentoDePrecios(renglones) {
    var pct = null, igual = true;
    renglones.forEach(function (x) {
      var p = productoPorId(x.producto_id), lista = p ? precioLista(p, x.unidad) : 0;
      var d = lista > 0 ? Math.round((lista - x.precio) / lista * 1000) / 10 : 0;
      if (pct === null) pct = d; else if (Math.abs(pct - d) > 0.3) igual = false;
    });
    if (!igual || !(pct > 0.3)) return { tipo: igual ? 'ninguno' : 'pedido', pct: 0 };
    pct = Math.round(pct * 2) / 2;
    return { tipo: 'pct', pct: pct, libre: pct !== 5 && pct !== 10 };
  }

  /** v13: renglones donde el descuento se topó con el mínimo: [{ nombre, real (por ciento que sí se dio) }]. */
  function topados(c) {
    if (c.descuento.tipo !== 'pct' || !(c.descuento.pct > 0)) return [];
    var r = [];
    c.lineas.forEach(function (l) {
      var p = productoPorId(l.producto_id); if (!p) return;
      var lista = precioLista(p, l.unidad), min = minimoDe(p, l.unidad);
      if (min > 0 && redondo(lista * (1 - c.descuento.pct / 100)) < min && Math.abs(Number(l.precio) - min) < 0.005) r.push({ linea: l, nombre: p.nombre, real: Math.max(0, Math.round((lista - min) / lista * 1000) / 10) });
    });
    return r;
  }

  /** Agrega un producto a la venta (o suma 1 si ya está con la misma unidad y lote). */
  function agregarAlCarrito(p, unidad, loteId) {
    var c = carrito();
    unidad = unidad === 'CAJA' && Number(p.piezas_caja) > 1 ? 'CAJA' : 'PIEZA';
    var l = c.lineas.filter(function (x) { return x.producto_id === p.id && x.unidad === unidad && (x.lote_id || '') === (loteId || ''); })[0];
    if (l) l.cantidad = (Number(l.cantidad) || 0) + 1;
    else { l = { producto_id: p.id, unidad: unidad, cantidad: 1, precio: precioConDescuento(p, unidad, c.descuento), lote_id: loteId || '' }; c.lineas.push(l); }
    guardarCarrito();
    return l;
  }

  /** Revisión de la venta en curso: total, avisos y lo que impide guardar. */
  function revisarCarrito(c) {
    var r = { total: 0, errores: [], avisos: [], porLinea: [] };
    var esPedido = c.modo === 'pedido';
    var piden = esPedido ? [] : porAutorizar(c), autorizado = autCubre(c, piden);
    r.piden = piden; r.autorizado = autorizado;
    var tp = topados(c), topes = tp.map(function (t) { return t.linea; }), reales = tp.map(function (t) { return t.real; });
    c.lineas.forEach(function (l, i) {
      var p = productoPorId(l.producto_id);
      var x = { error: '', aviso: '' };
      r.porLinea[i] = x;
      if (!p) { x.error = 'El producto ya no existe.'; r.errores.push(x.error); return; }
      var cant = Math.floor(Number(l.cantidad) || 0);
      var precio = Number(l.precio) || 0;
      var pz = cant * (l.unidad === 'CAJA' ? (Number(p.piezas_caja) || 1) : 1);
      r.total += redondo(precio * cant);
      var min = minimoDe(p, l.unidad);
      if (cant <= 0) x.error = 'Falta la cantidad.';
      else if (!(precio > 0)) x.error = 'Falta el precio.';
      else if (min > 0 && precio < min - 0.005 && (esPedido || !autorizado)) x.error = 'Abajo del mínimo (' + dinero(min) + ')' + (esPedido ? '.' : ': necesita autorización.');
      else if (!esPedido && !autorizado && p.controlado === 'SI' && dv().controlados) { x.error = 'Es controlado: lo autoriza Dirección antes de venderlo.'; x.controlado = true; }
      else if (topes.indexOf(l) >= 0) x.aviso = 'Quedó en su mínimo: el descuento real es ' + reales[topes.indexOf(l)] + ' %.';
      // La existencia se revisa aunque falte la autorización: primero se dice lo que no alcanza.
      if (x.controlado) x.antes = x.error, x.error = '';
      if (!x.error && c.clase && c.ubicacion_id && !estado.ex) { if (!esPedido) x.error = 'Cargando existencias…'; }
      else if (!x.error && c.clase && c.ubicacion_id) {
        var lib = libresPara(c.ubicacion_id, p.id, apartaDe(c));
        if (l.lote_id) {
          var e = lotesEn(c.ubicacion_id, p.id).filter(function (f) { return f.lote_id === l.lote_id; })[0];
          lib = e ? { F: Math.min(lib.F, e.F), NF: Math.min(lib.NF, e.NF) } : { F: 0, NF: 0 };
        }
        if (esPedido) {
          var disp = c.clase === 'F' ? lib.F : lib.F + lib.NF; // v13: sin factura aparta de las dos
          if (disp < pz) x.aviso = 'Se apartan ' + Math.max(0, disp) + ' piezas; faltan ' + (pz - Math.max(0, disp)) + ' (van a Por resurtir).';
        } else if (c.clase === 'F' && lib.F < pz) {
          x.error = 'Solo hay ' + lib.F + (lib.F === 1 ? ' pieza' : ' piezas') + ' para facturar.';
          // v13: lo que falta se puede vender sin factura, en otra nota.
          if (lib.NF > 0) { x.segunda = Math.min(pz - lib.F, lib.NF); x.error += ' Hay ' + lib.NF + ' sin factura.'; }
        } else if (c.clase === 'NF' && lib.NF + lib.F < pz) {
          var falta = pz - lib.NF - lib.F;
          if (l.trae && Number(l.trae.piezas) >= falta) x.aviso = (falta === 1 ? '1 pieza la traes tú' : falta + ' piezas las traes tú') + ': Almacén aclara después de dónde salieron. Si el cliente pide factura, queda sujeta a revisión.';
          else { x.error = 'Solo hay ' + (lib.NF + lib.F) + ' piezas libres.'; x.traer = falta; }
        } else if (c.clase === 'NF' && lib.NF < pz) x.aviso = (x.aviso ? x.aviso + ' ' : '') + (pz - lib.NF === 1 ? '1 pieza sale' : (pz - lib.NF) + ' piezas salen') + ' de lo facturado (en el cierre de mes va a público en general).';
      }
      if (x.antes && !x.error) x.error = x.antes; else x.controlado = false;
      if (!x.error && l.lote_id && estado.lotes[l.lote_id] && yaCaduco(estado.lotes[l.lote_id].caducidad)) x.error = 'El lote ' + estado.lotes[l.lote_id].lote + ' ya caducó: elige otro lote.';
      if (x.error || x.aviso) {
        var malas = c.ubicacion_id ? caducadasEn(c.ubicacion_id, p.id) : 0;
        if (malas && /piezas/.test(x.error || x.aviso)) { var t = ' Hay ' + malas + ' más, pero ya caducaron.'; if (x.error) x.error += t; else x.aviso += t; }
      }
      // v17: los borradores no apartan: si entre todos piden más de lo que hay, se avisa (la primera nota que se cierre se lo lleva).
      if (!esPedido && !x.error && c.ubicacion_id && estado.ex && l.producto_id !== undefined) {
        var otros = pidenBorradores(c.ubicacion_id, p.id, c.bor);
        if (otros > 0) {
          var hay = libresPara(c.ubicacion_id, p.id, apartaDe(c)), juntos = otros + c.lineas.reduce(function (n, y) { return n + (y.producto_id === p.id ? piezasDe(y) : 0); }, 0);
          if (juntos > hay.F + hay.NF) x.rojo = 'Con tus borradores piden ' + juntos + ' y hay ' + (hay.F + hay.NF) + ': se lo lleva la primera nota que cierres.';
        }
      }
      if (x.error) { r.errores.push(p.nombre + ': ' + x.error); }
    });
    r.total = redondo(r.total);
    if (!esPedido && c.forma === 'CREDITO') {
      var cl = clientePorId(c.cliente_id);
      var s = saldoCliente(cl);
      var pagado = (Number(c.pagado) || 0) + (Number(c.pedido_pagado) || 0);
      if (!cl) r.errores.push('Para vender a crédito elige un cliente.');
      else if (cl.estado === 'PROVISIONAL') r.errores.push('Cliente provisional: solo contado hasta que Dirección confirme su crédito.');
      else if (!(Number(cl.dias) > 0)) r.errores.push('Este cliente es de contado.');
      else if (s.vencido > 0.005 && cl.vencido_ok !== 'SI') r.errores.push('Tiene adeudo vencido de ' + dinero(s.vencido) + ': solo contado, salvo permiso de Dirección.');
      else if (Number(cl.limite) > 0 && s.saldo + r.total - pagado > Number(cl.limite) + 0.005) r.errores.push('Pasa su límite de crédito de ' + dinero(cl.limite) + ' (debe ' + dinero(s.saldo) + ').' + ' Con más anticipo le alcanza.');
      if (pagado > r.total + 0.005) r.errores.push('El anticipo es mayor que el total.');
    }
    return r;
  }

  /** v13: pasa piezas que no alcanzan para facturar a una segunda nota, sin factura. */
  function pasarASegunda(c, i, piezas) {
    var l = c.lineas[i], p = productoPorId(l.producto_id), pc = Number(p.piezas_caja) || 1;
    var total = Number(l.cantidad) * (l.unidad === 'CAJA' ? pc : 1), quedan = total - piezas;
    var porPieza = l.unidad === 'CAJA' ? precioConDescuento(p, 'PIEZA', c.descuento) : Number(l.precio);
    c.segunda = (c.segunda || []).concat([{ producto_id: l.producto_id, unidad: 'PIEZA', cantidad: piezas, precio: porPieza, lote_id: '' }]);
    if (quedan <= 0) return c.lineas.splice(i, 1);
    if (l.unidad === 'CAJA' && quedan % pc) { l.unidad = 'PIEZA'; l.precio = porPieza; l.cantidad = quedan; }
    else l.cantidad = l.unidad === 'CAJA' ? quedan / pc : quedan;
  }

  /** v13: el sistema no las tiene pero el vendedor sí: dice cuántas trae y de qué lote. */
  function siLoTraigo(l, falta, listo) {
    var p = productoPorId(l.producto_id) || {}, conLote = p.requiere_lote === 'SI';
    var cuerpo = ventana({ titulo: 'Sí lo traigo', html: '<p><strong>' + esc(p.nombre) + '</strong></p><p class="sub">El sistema no tiene ' + (falta === 1 ? 'esa pieza' : 'esas ' + falta + ' piezas') + ' en tu camioneta. Cuenta lo que traes en la mano: se vende sin factura y Dirección revisa después de dónde salió.</p>' +
      '<form id="fTraigo"><label for="trPz">¿Cuántas piezas traes de las que faltan?</label><input id="trPz" type="number" min="1" step="1" inputmode="numeric" required>' +
      '<div class="fila"><div><label for="trLote">Lote' + (conLote ? ' <span class="obligatorio">*</span>' : '') + '</label><input id="trLote" maxlength="40"></div><div><label for="trCad">Caducidad' + (conLote ? ' <span class="obligatorio">*</span>' : '') + '</label><input id="trCad" type="date"></div></div>' +
      '<div class="fila botones"><button type="button" class="btn sec" id="trNo">Cancelar</button><button type="submit" class="btn">Usar estas piezas</button></div></form>' });
    document.getElementById('trNo').onclick = function () { cerrarVentana(); };
    cuerpo.querySelector('#fTraigo').onsubmit = function (ev) {
      ev.preventDefault();
      var pz = Math.floor(Number(document.getElementById('trPz').value) || 0), lote = document.getElementById('trLote').value.trim(), cad = document.getElementById('trCad').value;
      if (!(pz > 0)) return avisar('Escribe cuántas piezas traes.', true);
      if (pz < falta) return avisar('Faltan ' + falta + ' piezas. Si solo traes ' + pz + ', baja la cantidad de la nota.', true);
      if (conLote && (!lote || !cad)) return avisar('Escribe el lote y la caducidad que dice el empaque.', true);
      if (yaCaduco(cad)) return avisar('Ese lote ya caducó: no se puede vender.', true);
      l.trae = { piezas: pz, lote: lote, caducidad: cad };
      cerrarVentana(false, listo);
    };
    document.getElementById('trPz').focus();
  }

  // ---------- nota de venta y estado de cuenta: texto, PDF, WhatsApp e impresora ----------

  function empresa() { return (estado.avisoPriv && estado.avisoPriv.responsable) || 'JEA'; }

  /** "1 pieza", "3 piezas". */
  function cuantas(n, que) { return n + ' ' + que + (Number(n) === 1 ? '' : 's'); }
  function unidadTxt(u, n) { return u === 'CAJA' ? (n === 1 ? 'caja' : 'cajas') : (n === 1 ? 'pieza' : 'piezas'); }

  /** Nota en texto (para el mensaje de WhatsApp). */
  function textoNota(n) {
    var l = [empresa() + ' · Nota ' + n.folio, fechaHora(n.fecha)];
    if (n.cliente) l.push('Cliente: ' + n.cliente);
    l.push('');
    (n.renglones || []).slice(0, 40).forEach(function (r) {
      l.push(r.cantidad + ' ' + unidadTxt(r.unidad, r.cantidad) + ' · ' + r.nombre + ' · ' + dinero(r.precio) + ' = ' + dinero(r.importe));
    });
    if ((n.renglones || []).length > 40) l.push('… y ' + (n.renglones.length - 40) + ' productos más (ver PDF).');
    l.push('', 'Total: ' + dinero(n.total));
    if (n.forma === 'CREDITO') l.push('Crédito' + (n.vence ? ', vence ' + fechaHora(n.vence) : '') + (n.pagado > 0 ? ' · anticipo ' + dinero(n.pagado) : ''));
    else l.push('Contado' + (n.forma_pago ? ' · ' + (nombreMetodo(n.forma_pago)) : ''));
    l.push('Precios con IVA incluido.');
    return l.join('\n');
  }

  /** Escapa texto para un PDF (fuentes estándar con WinAnsi: acentos y ñ como códigos). */
  function pdfTxt(s) {
    s = String(s === null || s === undefined ? '' : s);
    var out = '';
    for (var i = 0; i < s.length; i++) {
      var ch = s.charAt(i), c = s.charCodeAt(i);
      if (ch === '\\' || ch === '(' || ch === ')') out += '\\' + ch;
      else if (c >= 32 && c < 127) out += ch;
      else if (c >= 160 && c <= 255) out += '\\' + c.toString(8);
      else if (c === 8211 || c === 8212) out += '-';
      else if (c === 8230) out += '...';
      else out += ' ';
    }
    return out;
  }

  /**
   * PDF sencillo hecho aquí (sin librerías ni servicios de fuera). lineas: [{ t, f: 'n'|'b'|'m', s: tamaño, x }].
   * 'n' Helvetica, 'b' Helvetica negrita, 'm' Courier (columnas alineadas). Hoja carta, varias páginas si hace falta.
   */
  function crearPdf(lineas) {
    var fuentes = { n: 'F1', b: 'F2', m: 'F3' };
    var paginas = [], actual = [], y = 752;
    lineas.forEach(function (l) {
      var s = l.s || 10;
      var alto = l.espacio !== undefined ? l.espacio : s + 4;
      if (y - alto < 40) { paginas.push(actual); actual = []; y = 752; }
      y -= alto;
      if (l.t) actual.push('BT /' + fuentes[l.f || 'n'] + ' ' + s + ' Tf ' + (l.x || 40) + ' ' + y + ' Td (' + pdfTxt(l.t) + ') Tj ET');
    });
    paginas.push(actual);
    var objs = [];
    objs[1] = '<< /Type /Catalog /Pages 2 0 R >>';
    objs[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
    objs[4] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>';
    objs[5] = '<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>';
    var kids = [];
    paginas.forEach(function (ops, i) {
      var nPag = 6 + i * 2, nCont = nPag + 1;
      var cont = ops.concat(['BT /F1 8 Tf 40 24 Td (' + pdfTxt('Página ' + (i + 1) + ' de ' + paginas.length) + ') Tj ET']).join('\n');
      objs[nPag] = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R >> >> /Contents ' + nCont + ' 0 R >>';
      objs[nCont] = '<< /Length ' + cont.length + ' >>\nstream\n' + cont + '\nendstream';
      kids.push(nPag + ' 0 R');
    });
    objs[2] = '<< /Type /Pages /Kids [' + kids.join(' ') + '] /Count ' + paginas.length + ' >>';
    var pdf = '%PDF-1.4\n', offs = [];
    for (var n = 1; n < objs.length; n++) { offs[n] = pdf.length; pdf += n + ' 0 obj\n' + objs[n] + '\nendobj\n'; }
    var xref = pdf.length;
    pdf += 'xref\n0 ' + objs.length + '\n0000000000 65535 f \n';
    for (var k = 1; k < objs.length; k++) pdf += ('0000000000' + offs[k]).slice(-10) + ' 00000 n \n';
    pdf += 'trailer\n<< /Size ' + objs.length + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF';
    return pdf;
  }

  function col(t, ancho, derecha) {
    t = String(t);
    if (t.length > ancho) t = t.slice(0, ancho - 1) + '.';
    while (t.length < ancho) t = derecha ? ' ' + t : t + ' ';
    return t;
  }

  /** Nota de venta en PDF. */
  function pdfNota(n) {
    var L = [{ t: empresa(), f: 'b', s: 16 }, { t: 'Nota de venta ' + n.folio, f: 'b', s: 13 }, { t: fechaHora(n.fecha) + (n.vendedor ? ' · Vendedor: ' + n.vendedor : ''), s: 10 }];
    if (n.cliente) L.push({ t: 'Cliente: ' + n.cliente + (n.rfc ? ' · RFC ' + n.rfc : ''), s: 11 });
    if (n.estado === 'CANCELADA') L.push({ t: 'CANCELADA', f: 'b', s: 13 });
    L.push({ t: '', espacio: 6 }, { t: col('Cant.', 9) + col('Producto', 40) + col('P. unit.', 12, true) + col('Importe', 12, true), f: 'm', s: 9 });
    L.push({ t: new Array(74).join('-'), f: 'm', s: 9 });
    (n.renglones || []).forEach(function (r) {
      L.push({ t: col(r.cantidad + (r.unidad === 'CAJA' ? ' cj' : ' pz'), 9) + col(r.nombre, 40) + col(dinero(r.precio), 12, true) + col(dinero(r.importe), 12, true), f: 'm', s: 9 });
    });
    L.push({ t: new Array(74).join('-'), f: 'm', s: 9 }, { t: 'Total: ' + dinero(n.total), f: 'b', s: 13 });
    if (n.forma === 'CREDITO') L.push({ t: 'Crédito' + (n.vence ? ', vence ' + fechaHora(n.vence) : '') + (n.pagado > 0 ? ' · Anticipo ' + dinero(n.pagado) + ' · Resta ' + dinero(n.total - n.pagado) : ''), s: 11 });
    else L.push({ t: 'Contado' + (n.forma_pago ? ' · ' + (nombreMetodo(n.forma_pago)) : ''), s: 11 });
    L.push({ t: '', espacio: 8 }, { t: 'Precios con IVA incluido.', s: 9 });
    return crearPdf(L);
  }

  /** v13: recibo de un pago en PDF. */
  function pdfRecibo(x) {
    return crearPdf([{ t: empresa(), f: 'b', s: 16 }, { t: 'Recibo de pago' + (x.folio ? ' ' + x.folio : ''), f: 'b', s: 13 }, { t: fechaHora(x.fecha), s: 10 }, { t: 'Cliente: ' + x.cliente, s: 11 }, { t: '', espacio: 6 },
      { t: 'Pagó: ' + dinero(x.monto) + (x.forma ? ' (' + nombreMetodo(x.forma) + ')' : ''), f: 'b', s: 13 }].concat(textoReparto(x.partes || []).map(function (t) { return { t: t, s: 11 }; }),
      x.saldo === null ? [] : [{ t: '', espacio: 6 }, { t: 'Saldo: ' + dinero(x.saldo), f: 'b', s: 12 }], x.forma === 'TRANSFERENCIA' ? [{ t: 'Transferencia sujeta a confirmación en el banco.', s: 9 }] : []));
  }

  var TIPO_CUENTA_TXT = { CARGO: 'Nota', ABONO: 'Abono', CANCELACION: 'Cancelación', DEVOLUCION: 'Devolución', ANTICIPO_PEDIDO: 'Anticipo de pedido', RECHAZADO: 'Transferencia que no llegó' };

  // ---------- estado de cuenta en PDF (v10: formato completo con logo) ----------
  //
  // Hoja carta con: logo y datos de la empresa (los que estén en Ajustes; si faltan, no sale nada raro),
  // título y fecha, datos del cliente, movimientos (fecha, concepto, nota, cargo, abono y saldo),
  // notas pendientes con su saldo y el resumen. Hecho aquí, sin librerías.

  // Anchos de letra de Helvetica y Helvetica negrita (1/1000 del tamaño), de " " a "~".
  var ANCHO_HELV = [278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556,1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556,333,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,556,556,333,500,278,556,500,722,500,500,500,334,260,334,584];
  var ANCHO_HELVB = [278,333,474,556,556,889,722,238,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,333,333,584,584,584,611,975,722,722,722,722,667,611,778,722,278,556,722,611,833,722,778,667,778,722,667,611,722,667,944,667,667,611,333,278,333,584,556,333,556,611,556,611,556,333,611,611,278,278,556,278,889,611,611,611,611,389,556,333,611,556,778,556,556,500,389,280,389,584];

  function anchoTexto(t, tam, negrita) {
    var tabla = negrita ? ANCHO_HELVB : ANCHO_HELV, w = 0;
    t = String(t || '');
    for (var i = 0; i < t.length; i++) {
      var ch = t.charAt(i).normalize ? t.charAt(i).normalize('NFD').charAt(0) : t.charAt(i);
      var c = ch.charCodeAt(0);
      w += c >= 32 && c <= 126 ? tabla[c - 32] : 556;
    }
    return w * tam / 1000;
  }

  /** Recorta un texto para que quepa en `ancho` puntos (con "…" como "..."). */
  function cabe(t, ancho, tam, negrita) {
    t = String(t || '');
    if (anchoTexto(t, tam, negrita) <= ancho) return t;
    while (t.length > 1 && anchoTexto(t + '...', tam, negrita) > ancho) t = t.slice(0, -1);
    return t + '...';
  }

  /** Ancho y alto de un JPEG (lee el encabezado SOF). bin: texto con un byte por letra. */
  function tamanoJpeg(bin) {
    var i = 2;
    while (i + 9 < bin.length) {
      if (bin.charCodeAt(i) !== 0xFF) { i++; continue; }
      var m = bin.charCodeAt(i + 1);
      var largo = bin.charCodeAt(i + 2) * 256 + bin.charCodeAt(i + 3);
      if ((m >= 0xC0 && m <= 0xC3) || (m >= 0xC5 && m <= 0xC7) || (m >= 0xC9 && m <= 0xCB) || (m >= 0xCD && m <= 0xCF)) {
        return { alto: bin.charCodeAt(i + 5) * 256 + bin.charCodeAt(i + 6), ancho: bin.charCodeAt(i + 7) * 256 + bin.charCodeAt(i + 8), comps: bin.charCodeAt(i + 9) };
      }
      i += 2 + largo;
    }
    return null;
  }

  /**
   * Documento PDF con texto, líneas, rectángulos e imagen JPEG. Coordenadas en puntos desde abajo a la izquierda.
   * Sin medida: hoja carta con "Página 1 de N". Con medida [ancho, alto] (ticket): ese tamaño y sin pie.
   */
  function DocPdf(medida) { this.pags = []; this.img = null; this.medida = medida || null; this.nueva(); }
  DocPdf.prototype.nueva = function () { this.ops = []; this.pags.push(this.ops); };
  DocPdf.prototype.texto = function (x, y, t, op) {
    op = op || {};
    var tam = op.tam || 10, f = op.b ? 'F2' : 'F1';
    t = String(t === null || t === undefined ? '' : t);
    if (op.ancho) t = cabe(t, op.ancho, tam, op.b);
    if (op.der) x = x - anchoTexto(t, tam, op.b);
    if (op.centro) x = x - anchoTexto(t, tam, op.b) / 2;
    this.ops.push((op.gris !== undefined ? op.gris + ' g ' : '') + 'BT /' + f + ' ' + tam + ' Tf ' + x.toFixed(1) + ' ' + y.toFixed(1) + ' Td (' + pdfTxt(t) + ') Tj ET' + (op.gris !== undefined ? ' 0 g' : ''));
  };
  DocPdf.prototype.linea = function (x1, y1, x2, y2, gris, grosor) {
    this.ops.push((gris || 0) + ' G ' + (grosor || 0.5) + ' w ' + x1 + ' ' + y1.toFixed(1) + ' m ' + x2 + ' ' + y2.toFixed(1) + ' l S 0 G');
  };
  DocPdf.prototype.rect = function (x, y, w, h, gris) {
    this.ops.push(gris + ' g ' + x + ' ' + y.toFixed(1) + ' ' + w + ' ' + h.toFixed(1) + ' re f 0 g');
  };
  /** Pone el logo (JPEG en base64) en una caja de ancho×alto, sin deformarlo. Devuelve el ancho usado. */
  DocPdf.prototype.logo = function (dataUrl, x, yArriba, maxAncho, maxAlto) {
    var m = /^data:image\/jpeg;base64,(.+)$/.exec(String(dataUrl || ''));
    if (!m) return 0;
    var bin;
    try { bin = atob(m[1]); } catch (e) { return 0; }
    var t = tamanoJpeg(bin);
    if (!t || !t.ancho || !t.alto) return 0;
    var k = Math.min(maxAncho / t.ancho, maxAlto / t.alto);
    var w = Math.round(t.ancho * k), h = Math.round(t.alto * k);
    this.img = { bin: bin, ancho: t.ancho, alto: t.alto, gris: t.comps === 1 };
    this.ops.push('q ' + w + ' 0 0 ' + h + ' ' + x + ' ' + (yArriba - h) + ' cm /Im1 Do Q');
    return w;
  };
  DocPdf.prototype.generar = function () {
    var objs = [], self = this;
    objs[1] = '<< /Type /Catalog /Pages 2 0 R >>';
    objs[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
    objs[4] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>';
    var recursos = '<< /Font << /F1 3 0 R /F2 4 0 R >>';
    var base = 5;
    if (this.img) {
      objs[5] = '<< /Type /XObject /Subtype /Image /Width ' + this.img.ancho + ' /Height ' + this.img.alto + ' /ColorSpace /' + (this.img.gris ? 'DeviceGray' : 'DeviceRGB') +
        ' /BitsPerComponent 8 /Filter /DCTDecode /Length ' + this.img.bin.length + ' >>\nstream\n' + this.img.bin + '\nendstream';
      recursos += ' /XObject << /Im1 5 0 R >>';
      base = 6;
    }
    recursos += ' >>';
    var kids = [];
    this.pags.forEach(function (ops, i) {
      var nPag = base + i * 2, nCont = nPag + 1;
      var cont = ops.concat(self.medida ? [] : ['0.45 g BT /F1 8 Tf 40 24 Td (' + pdfTxt('Página ' + (i + 1) + ' de ' + self.pags.length) + ') Tj ET 0 g']).join('\n');
      objs[nPag] = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + (self.medida || [612, 792]).join(' ') + '] /Resources ' + recursos + ' /Contents ' + nCont + ' 0 R >>';
      objs[nCont] = '<< /Length ' + cont.length + ' >>\nstream\n' + cont + '\nendstream';
      kids.push(nPag + ' 0 R');
    });
    objs[2] = '<< /Type /Pages /Kids [' + kids.join(' ') + '] /Count ' + this.pags.length + ' >>';
    var pdf = '%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', offs = [];
    for (var n = 1; n < objs.length; n++) { offs[n] = pdf.length; pdf += n + ' 0 obj\n' + objs[n] + '\nendobj\n'; }
    var xref = pdf.length;
    pdf += 'xref\n0 ' + objs.length + '\n0000000000 65535 f \n';
    for (var k = 1; k < objs.length; k++) pdf += ('0000000000' + offs[k]).slice(-10) + ' 00000 n \n';
    pdf += 'trailer\n<< /Size ' + objs.length + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF';
    return pdf;
  };

  /** Datos de la empresa que hay en Ajustes (solo los que están llenos). */
  function datosEmpresa() {
    var a = estado.avisoPriv || {};
    return { nombre: a.responsable || '', rfc: a.rfc || '', domicilio: a.domicilio || '', telefono: a.telefono || '', contacto: a.contacto || '' };
  }

  /** Qué fue cada movimiento, en palabras. */
  function conceptoMovimiento(m) {
    if (m.tipo === 'CARGO') return /contado/i.test(m.nota || '') ? 'Venta de contado' : 'Venta a crédito';
    if (m.tipo === 'ABONO') {
      var t = m.nota === 'Pago de contado' ? 'Pago de contado' : (m.nota === 'Anticipo' ? 'Anticipo' : 'Abono');
      return t + (m.forma_pago ? ' (' + (nombreMetodo(m.forma_pago)).toLowerCase() + ')' : '');
    }
    return TIPO_CUENTA_TXT[m.tipo] || m.tipo;
  }
  /** Folio de la nota de un movimiento ("—" si un abono no fue a una nota). */
  function notaDeMovimiento(m) {
    if (m.tipo === 'CARGO' || m.venta_id) return m.folio || '';
    if (m.tipo === 'ABONO' && /^AB-/.test(m.folio || '')) return 'A lo más viejo';
    return m.folio || '';
  }

  /** Notas con saldo: las del servidor (v10) o, con un servidor anterior, pagando primero lo más viejo. */
  function notasPendientes(ec) {
    if (Array.isArray(ec.notas)) return ec.notas.filter(function (n) { return n.pendiente > 0.005; });
    var abonos = ec.movimientos.filter(function (m) { return m.tipo !== 'CARGO'; }).reduce(function (t, m) { return t + m.importe; }, 0);
    var r = [];
    ec.movimientos.filter(function (m) { return m.tipo === 'CARGO'; }).forEach(function (m) {
      var debe = Math.max(0, m.importe - abonos);
      abonos = Math.max(0, abonos - m.importe);
      if (debe > 0.005) r.push({ venta_id: m.venta_id || '', folio: m.folio, fecha: m.fecha, vence: m.vence, importe: m.importe, pagado: redondo(m.importe - debe), pendiente: redondo(debe) });
    });
    return r;
  }

  function pdfEstadoCuenta(ec) {
    var doc = new DocPdf(), X0 = 40, X1 = 572, y = 752;
    var emp = datosEmpresa();
    var logo = estado.logo && estado.logo.logo;
    // ----- encabezado: logo a la izquierda, título y fecha a la derecha; abajo los datos de la empresa -----
    doc.texto(X1, y - 6, 'ESTADO DE CUENTA', { b: true, tam: 16, der: true });
    doc.texto(X1, y - 22, 'Fecha: ' + fechaHora(ec.hoy), { tam: 10, der: true });
    var anchoLogo = logo ? doc.logo(logo, X0, y + 8, 150, 62) : 0;
    var yEmp = anchoLogo ? y - 66 : y;
    var anchoEmp = anchoLogo ? X1 - X0 : 330;
    if (emp.nombre) { doc.texto(X0, yEmp - 4, emp.nombre, { b: true, tam: 12, ancho: anchoEmp }); yEmp -= 16; }
    [emp.rfc ? 'RFC ' + emp.rfc : '', emp.domicilio, [emp.telefono ? 'Tel. ' + emp.telefono : '', emp.contacto].filter(Boolean).join(' · ')].filter(Boolean).forEach(function (l) {
      doc.texto(X0, yEmp - 4, l, { tam: 9, gris: 0.3, ancho: anchoEmp }); yEmp -= 12;
    });
    y = Math.min(yEmp, y - 30) - 10;
    doc.linea(X0, y, X1, y, 0.2, 1.2);
    y -= 18;
    // ----- cliente -----
    var c = ec.cliente || {};
    doc.texto(X0, y, 'Cliente', { tam: 9, gris: 0.4 });
    doc.texto(X0 + 50, y, c.nombre || '', { b: true, tam: 11, ancho: 300 });
    var credito = textoCredito(c);
    if (credito) doc.texto(X1, y, credito, { tam: 9, der: true, gris: 0.3 });
    y -= 14;
    var extra = [c.rfc ? 'RFC ' + c.rfc : '', c.telefono ? 'Tel. ' + c.telefono : ''].filter(Boolean).join(' · ');
    if (extra) { doc.texto(X0 + 50, y, extra, { tam: 9, gris: 0.3 }); y -= 14; }
    y -= 8;
    // ----- resumen -----
    var sd = ec.saldo || {};
    var cajas = [['Total vendido', sd.cargos], ['Total pagado', sd.abonos], ['Saldo', sd.saldo]];
    if (sd.vencido > 0) cajas.push(['Vencido', sd.vencido]);
    if (sd.a_favor > 0) cajas[2] = ['Saldo a favor', sd.a_favor];
    var anchoC = (X1 - X0 - (cajas.length - 1) * 8) / cajas.length;
    cajas.forEach(function (k, i) {
      var x = X0 + i * (anchoC + 8);
      doc.rect(x, y - 34, anchoC, 38, k[0] === 'Vencido' ? 0.93 : 0.95);
      doc.texto(x + 8, y - 8, k[0], { tam: 8, gris: 0.35 });
      doc.texto(x + 8, y - 26, dinero(k[1]), { b: true, tam: 13 });
    });
    y -= 52;
    // ----- movimientos -----
    var cols = [{ t: 'Fecha', x: X0 + 4 }, { t: 'Concepto', x: X0 + 72 }, { t: 'Nota', x: X0 + 236 }, { t: 'Cargo', x: X0 + 384, der: true }, { t: 'Abono', x: X0 + 458, der: true }, { t: 'Saldo', x: X1 - 4, der: true }];
    function cabeza(titulo) {
      doc.texto(X0, y, titulo, { b: true, tam: 11 }); y -= 8;
      doc.rect(X0, y - 16, X1 - X0, 16, 0.88);
      cols.forEach(function (k) { doc.texto(k.x, y - 11, k.t, { b: true, tam: 8.5, der: k.der }); });
      y -= 30;
    }
    function espacio(alto, titulo) {
      if (y - alto >= 50) return;
      doc.nueva(); y = 752;
      if (titulo) cabeza(titulo + ' (sigue)');
    }
    cabeza('Movimientos');
    var saldo = 0, par = false;
    ec.movimientos.forEach(function (m) {
      espacio(15, 'Movimientos');
      var cargo = m.tipo === 'CARGO' ? m.importe : 0, abono = m.tipo === 'CARGO' ? 0 : m.importe;
      saldo = redondo(saldo + cargo - abono);
      if (par) doc.rect(X0, y - 4, X1 - X0, 14, 0.97);
      par = !par;
      doc.texto(cols[0].x, y, fechaHora(String(m.fecha).slice(0, 10)), { tam: 8.5 });
      var credito = m.tipo === 'CARGO' && m.vence && !/contado/i.test(m.nota || '');
      doc.texto(cols[1].x, y, conceptoMovimiento(m) + (credito ? ' · vence ' + fechaHora(m.vence) : ''), { tam: 8.5, ancho: 160 });
      doc.texto(cols[2].x, y, notaDeMovimiento(m), { tam: 8.5, ancho: 100 });
      if (cargo) doc.texto(cols[3].x, y, dinero(cargo), { tam: 8.5, der: true });
      if (abono) doc.texto(cols[4].x, y, dinero(abono), { tam: 8.5, der: true });
      doc.texto(cols[5].x, y, dinero(saldo), { tam: 8.5, der: true, b: true });
      y -= 14;
    });
    if (!ec.movimientos.length) { doc.texto(X0 + 4, y, 'Sin movimientos.', { tam: 9, gris: 0.4 }); y -= 14; }
    doc.linea(X0, y + 8, X1, y + 8, 0.6, 0.5);
    // ----- notas pendientes -----
    var pend = notasPendientes(ec);
    if (pend.length) {
      y -= 14;
      espacio(60);
      cols = [{ t: 'Nota', x: X0 + 4 }, { t: 'Fecha', x: X0 + 110 }, { t: 'Vence', x: X0 + 200 }, { t: 'Importe', x: X0 + 384, der: true }, { t: 'Pagado', x: X0 + 458, der: true }, { t: 'Debe', x: X1 - 4, der: true }];
      cabeza('Notas pendientes');
      par = false;
      pend.forEach(function (n) {
        espacio(15, 'Notas pendientes');
        if (par) doc.rect(X0, y - 4, X1 - X0, 14, 0.97);
        par = !par;
        var vencida = n.vence && String(n.vence).slice(0, 10) < String(ec.hoy).slice(0, 10);
        doc.texto(cols[0].x, y, n.folio || '', { tam: 8.5, b: true });
        doc.texto(cols[1].x, y, fechaHora(String(n.fecha).slice(0, 10)), { tam: 8.5 });
        doc.texto(cols[2].x, y, n.vence ? fechaHora(n.vence) + (vencida ? ' (vencida)' : '') : '—', { tam: 8.5 });
        doc.texto(cols[3].x, y, dinero(n.importe), { tam: 8.5, der: true });
        doc.texto(cols[4].x, y, dinero(n.pagado), { tam: 8.5, der: true });
        doc.texto(cols[5].x, y, dinero(n.pendiente), { tam: 8.5, der: true, b: true });
        y -= 14;
      });
      doc.linea(X0, y + 8, X1, y + 8, 0.6, 0.5);
    }
    // ----- total -----
    espacio(40);
    y -= 12;
    doc.texto(X1, y, (sd.a_favor > 0 ? 'Saldo a favor: ' + dinero(sd.a_favor) : 'Saldo: ' + dinero(sd.saldo)), { b: true, tam: 13, der: true });
    if (sd.vencido > 0) { y -= 16; doc.texto(X1, y, 'Vencido: ' + dinero(sd.vencido), { b: true, tam: 10, der: true }); }
    y -= 22;
    doc.texto(X0, y, 'Precios con IVA incluido.', { tam: 8.5, gris: 0.4 });
    return doc.generar();
  }

  function textoEstadoCuenta(ec) {
    var l = [(datosEmpresa().nombre ? datosEmpresa().nombre + ' · ' : '') + 'Estado de cuenta al ' + fechaHora(ec.hoy), 'Cliente: ' + ec.cliente.nombre, ''];
    var pendientes = notasPendientes(ec).map(function (n) {
      return 'Nota ' + n.folio + ' del ' + fechaHora(String(n.fecha).slice(0, 10)) + ': debe ' + dinero(n.pendiente) + (n.pagado > 0 ? ' (de ' + dinero(n.importe) + ')' : '') + (n.vence ? ', vence ' + fechaHora(n.vence) : '');
    });
    if (pendientes.length) l = l.concat(['Notas pendientes:'], pendientes.slice(0, 30), pendientes.length > 30 ? ['… y ' + (pendientes.length - 30) + ' más (ver PDF).'] : [], ['']);
    l.push('Saldo: ' + dinero(ec.saldo.saldo));
    if (ec.saldo.vencido > 0) l.push('Vencido: ' + dinero(ec.saldo.vencido));
    if (ec.saldo.a_favor > 0) l.push('Saldo a favor: ' + dinero(ec.saldo.a_favor));
    return l.join('\n');
  }

  // ---------- logo de la empresa (v10) ----------

  /** El servidor dice qué versión de logo hay; si este teléfono tiene otra, la pide (se guarda para usarla sin señal). */
  function revisarLogo(ver) {
    if (!estado.logo) estado.logo = leer('jea_logo') || { ver: '', logo: '' };
    if (estado.logo.ver === ver) return;
    if (!ver) { estado.logo = { ver: '', logo: '' }; escribir('jea_logo', estado.logo); return; }
    if (revisarLogo.pidiendo === ver) return;
    revisarLogo.pidiendo = ver;
    llamar('logoEmpresa').then(function (r) {
      revisarLogo.pidiendo = null;
      if (r && typeof r.logo === 'string') { estado.logo = { ver: r.ver || ver, logo: r.logo }; escribir('jea_logo', estado.logo); }
    }).catch(function () { revisarLogo.pidiendo = null; });
  }

  /** Reduce una imagen a JPEG (máximo 480×200, fondo blanco) para el logo. */
  function reducirLogo(archivo) {
    return new Promise(function (ok, mal) {
      if (!archivo || !/^image\//.test(archivo.type || '')) return mal(new Error('Elige una imagen (JPG o PNG).'));
      var url = URL.createObjectURL(archivo);
      var img = new Image();
      img.onload = function () {
        URL.revokeObjectURL(url);
        var k = Math.min(1, 480 / img.naturalWidth, 200 / img.naturalHeight);
        var w = Math.max(1, Math.round(img.naturalWidth * k)), h = Math.max(1, Math.round(img.naturalHeight * k));
        var c = document.createElement('canvas'); c.width = w; c.height = h;
        var ctx = c.getContext('2d');
        ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
        var q = 0.9, d = c.toDataURL('image/jpeg', q);
        while (d.length > 38000 && q > 0.4) { q -= 0.1; d = c.toDataURL('image/jpeg', q); }
        if (d.length > 38000) return mal(new Error('La imagen es muy pesada. Usa una más sencilla.'));
        ok(d);
      };
      img.onerror = function () { URL.revokeObjectURL(url); mal(new Error('No se pudo leer esa imagen.')); };
      img.src = url;
    });
  }

  /** Abre el chat de WhatsApp del cliente con el mensaje escrito (sin número: WhatsApp pide el contacto). */
  function abrirWhatsApp(telefono, texto) {
    var t = String(telefono || '').replace(/\D/g, '');
    var num = /^\d{10}$/.test(t) ? '52' + t : (/^52\d{10}$/.test(t) ? t : '');
    var url = 'https://wa.me/' + num + '?text=' + encodeURIComponent(texto);
    var w = window.open(url, '_blank');
    if (w) { try { w.opener = null; } catch (e) { /* nada */ } } else window.location.href = url;
  }

  /** Comparte un PDF (elige WhatsApp y el contacto); donde no se puede, lo descarga. */
  function compartirPdf(contenido, nombre) {
    var bytes = new Uint8Array(contenido.length);
    for (var i = 0; i < contenido.length; i++) bytes[i] = contenido.charCodeAt(i) & 255;
    var blob = new Blob([bytes], { type: 'application/pdf' });
    var archivo = typeof File === 'function' ? new File([blob], nombre, { type: 'application/pdf' }) : null;
    if (archivo && navigator.canShare && navigator.canShare({ files: [archivo] }) && navigator.share) {
      // Sin título: el iPhone lo agrega como un texto suelto junto al PDF, y las apps que reciben un solo archivo (las de impresoras) pueden no salir.
      return navigator.share({ files: [archivo] }).catch(function (e) { if (!e || e.name !== 'AbortError') avisar('No se pudo compartir el PDF.', true); });
    }
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url; a.download = nombre; a.rel = 'noopener';
    document.body.appendChild(a); a.click(); a.parentNode.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 60000);
    avisar('Se descargó ' + nombre + '. Compártelo desde tus archivos.');
    return Promise.resolve();
  }

  // ---------- ticket en PDF ----------
  //
  // Para teléfonos que no imprimen por Bluetooth desde la página (iPhone): la nota en un PDF del ancho del papel y del
  // largo justo, que se comparte a la app de la impresora. El PDF carta (pdfNota) sigue siendo el que se manda al cliente.

  /** Ancho del papel de la impresora de este teléfono (58 u 80 mm; se escoge una vez en Ajustes). */
  function papelTicket() { return leer('jea_papel') === 80 ? 80 : 58; }

  /** Parte un texto en renglones que quepan en `ancho` puntos; una palabra más larga que el renglón se corta. */
  function partirTexto(t, ancho, tam, negrita) {
    var r = [], act = '';
    String(t || '').split(/\s+/).filter(Boolean).forEach(function (w) {
      if (act && anchoTexto(act + ' ' + w, tam, negrita) <= ancho) { act += ' ' + w; return; }
      if (act) r.push(act);
      while (w.length > 1 && anchoTexto(w, tam, negrita) > ancho) {
        var n = w.length - 1;
        while (n > 1 && anchoTexto(w.slice(0, n), tam, negrita) > ancho) n--;
        r.push(w.slice(0, n)); w = w.slice(n);
      }
      act = w;
    });
    if (act) r.push(act);
    return r;
  }

  function pdfTicket(n, mm) {
    mm = mm === 80 ? 80 : 58;
    var PT = 72 / 25.4, ancho = Math.round(mm * PT * 10) / 10;
    var util = (mm === 80 ? 72 : 48) * PT; // lo que de verdad imprime el cabezal
    var X0 = (ancho - util) / 2, X1 = X0 + util, doc, y;
    function centro(t, tam, b) { partirTexto(t, util, tam, b).forEach(function (l) { y -= tam * 1.2; doc.texto(ancho / 2, y, l, { tam: tam, b: b, centro: true }); }); }
    function parrafo(t, tam, b) { partirTexto(t, util, tam, b).forEach(function (l) { y -= tam * 1.2; doc.texto(X0, y, l, { tam: tam, b: b }); }); }
    function raya() { y -= 6; doc.linea(X0.toFixed(1), y, X1.toFixed(1), y, 0, 0.8); y -= 2; }
    /** Texto a la izquierda e importe a la derecha; si no caben juntos, el importe baja al renglón siguiente. */
    function par(a, b, tam, neg) {
      y -= tam * 1.2;
      doc.texto(X0, y, a, { tam: tam, b: neg, ancho: util });
      if (anchoTexto(a, tam, neg) + anchoTexto(b, tam, neg) + 4 > util) y -= tam * 1.2;
      doc.texto(X1, y, b, { tam: tam, b: neg, der: true });
    }
    // Se dibuja dos veces: la primera solo para saber de qué largo sale.
    function dibujar(alto) {
      doc = new DocPdf([ancho, alto]);
      y = alto - 8;
      centro(empresa(), 12, true);
      centro('Nota ' + n.folio, 10.5, true);
      centro(fechaHora(n.fecha), 9);
      if (n.estado === 'CANCELADA') centro('CANCELADA', 13, true);
      y -= 3;
      if (n.vendedor) parrafo('Vendedor: ' + n.vendedor, 9);
      if (n.cliente) parrafo('Cliente: ' + n.cliente, 9);
      if (n.cliente && n.rfc) parrafo('RFC: ' + n.rfc, 9);
      raya();
      (n.renglones || []).forEach(function (r) {
        y -= 2;
        parrafo(r.nombre, 9, true);
        par(r.cantidad + (r.unidad === 'CAJA' ? ' cj' : ' pz') + ' x ' + dinero(r.precio), dinero(r.importe), 9);
      });
      raya();
      par('TOTAL', dinero(n.total), 13, true);
      y -= 2;
      if (n.forma === 'CREDITO') {
        parrafo('Crédito' + (n.vence ? ', vence ' + fechaHora(n.vence) : ''), 9);
        if (n.pagado > 0) { par('Anticipo', dinero(n.pagado), 9); par('Resta', dinero(n.total - n.pagado), 9, true); }
      } else parrafo('Contado' + (n.forma_pago ? ' · ' + nombreMetodo(n.forma_pago) : ''), 9);
      parrafo('Precios con IVA incluido.', 8);
      return alto - y + 14;
    }
    // Más alto que ancho siempre: si no, algunas apps lo giran.
    dibujar(Math.ceil(Math.max(dibujar(0), ancho * 1.25)));
    return doc.generar();
  }

  // Impresora térmica por Bluetooth (BLE) desde Chrome en Android. En iPhone, el ticket en PDF de arriba.
  // Servicios de las impresoras térmicas más comunes (los de 16 bits como número; los largos se arman por partes).
  var SERVICIOS_IMPRESORA = [0x18f0, 0xff00, 0xfee7, 0xae30, ['e7810a71', '73ae', '499d', '8c15', 'faa9aef0c3f2'].join('-'), ['49535343', 'fe7d', '4ae5', '8fa9', '9fafd205e455'].join('-')];
  var impresora = null;

  function puedeImprimir() { return !!(navigator.bluetooth && navigator.bluetooth.requestDevice); }

  function sinAcentos(s) { return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/ñ/g, 'n').replace(/Ñ/g, 'N').replace(/[^\x20-\x7e\n]/g, ' '); }

  /** Ticket de 32 columnas (papel de 58 mm); 48 si en Ajustes se escogió papel de 80. */
  function ticketNota(n) {
    var A = papelTicket() === 80 ? 48 : 32, l = [];
    function centro(t) { t = sinAcentos(t).slice(0, A); return new Array(Math.floor((A - t.length) / 2) + 1).join(' ') + t; }
    function par(a, b) { a = sinAcentos(a); b = sinAcentos(b); return (a.length + b.length + 1 > A ? a.slice(0, A - b.length - 1) : a) + new Array(Math.max(1, A - Math.min(a.length, A - b.length - 1) - b.length) + 1).join(' ') + b; }
    l.push(centro(empresa()), centro('Nota ' + n.folio), centro(fechaHora(n.fecha)));
    if (n.cliente) l.push(sinAcentos('Cliente: ' + n.cliente).slice(0, A));
    l.push(new Array(A + 1).join('-'));
    (n.renglones || []).forEach(function (r) {
      l.push(sinAcentos(r.nombre).slice(0, A));
      l.push(par('  ' + r.cantidad + (r.unidad === 'CAJA' ? ' cj' : ' pz') + ' x ' + dinero(r.precio), dinero(r.importe)));
    });
    l.push(new Array(A + 1).join('-'), par('TOTAL', dinero(n.total)));
    l.push(sinAcentos(n.forma === 'CREDITO' ? 'Credito' + (n.vence ? ', vence ' + n.vence : '') : 'Contado ' + (nombreMetodo(n.forma_pago))));
    l.push('Precios con IVA incluido.', '', '', '');
    var txt = l.join('\n');
    var bytes = [0x1b, 0x40];
    for (var i = 0; i < txt.length; i++) bytes.push(txt.charCodeAt(i) & 127);
    bytes.push(0x1b, 0x64, 0x03);
    return new Uint8Array(bytes);
  }

  function imprimirBluetooth(bytes) {
    if (!puedeImprimir()) return Promise.reject(Object.assign(new Error('Este teléfono no puede imprimir por Bluetooth desde la app (en Android usa Chrome).'), { local: true }));
    function buscarEscritura(servidor) {
      return servidor.getPrimaryServices().then(function (servs) {
        var i = 0;
        function siguiente() {
          if (i >= servs.length) throw Object.assign(new Error('La impresora no aceptó la conexión. Revisa que sea una impresora Bluetooth (BLE) y que esté encendida.'), { local: true });
          return servs[i++].getCharacteristics().then(function (cs) {
            var c = cs.filter(function (x) { return x.properties && (x.properties.write || x.properties.writeWithoutResponse); })[0];
            return c || siguiente();
          }, siguiente);
        }
        return siguiente();
      });
    }
    function conectar() {
      if (impresora && impresora.service && impresora.service.device.gatt.connected) return Promise.resolve(impresora);
      var dispositivo = impresora && impresora.service ? Promise.resolve(impresora.service.device)
        : navigator.bluetooth.requestDevice({ acceptAllDevices: true, optionalServices: SERVICIOS_IMPRESORA });
      return dispositivo.then(function (d) { return d.gatt.connect(); }).then(buscarEscritura).then(function (c) { impresora = c; return c; });
    }
    return conectar().then(function (c) {
      var i = 0;
      function parte() {
        if (i >= bytes.length) return Promise.resolve();
        var trozo = bytes.slice(i, i + 100);
        i += 100;
        var p = c.properties.writeWithoutResponse && c.writeValueWithoutResponse ? c.writeValueWithoutResponse(trozo) : c.writeValue(trozo);
        return p.then(parte);
      }
      return parte();
    }).catch(function (e) {
      impresora = null;
      if (e && e.name === 'NotFoundError') return; // la persona cerró la lista sin elegir
      throw e && e.local ? e : Object.assign(new Error('No se pudo imprimir. Revisa que la impresora esté encendida y cerca.'), { local: true });
    });
  }

  /** Botones de la nota: enviar al cliente (WhatsApp o PDF carta) e imprimir el ticket (Bluetooth o, si no se puede, PDF del ancho del papel). */
  function botonesNota(n, telefono) {
    return '<div class="nota-botones">' +
      (telefono ? '<button type="button" class="btn" id="ntWa">Enviar nota a ' + esc(n.cliente || 'el cliente') + ' por WhatsApp</button>'
        : '<button type="button" class="btn" id="ntPdf1">Enviar al cliente (PDF)</button>') +
      '<button type="button" class="btn sec" id="' + (puedeImprimir() ? 'ntImp' : 'ntTicket') + '">Imprimir ticket</button>' +
      (!puedeImprimir() && navigator.share ? '<p class="sub">Se abre Compartir: elige la app de tu impresora.</p>' : '') +
      '<div class="acciones">' + (telefono ? '<button type="button" class="btn-chico" id="ntPdf">Enviar PDF al cliente</button>' : '<button type="button" class="btn-chico" id="ntWaSin">WhatsApp (elegir contacto)</button>') + '</div></div>';
  }

  function conectarBotonesNota(n, telefono) {
    function pdf() { compartirPdf(pdfNota(n), 'Nota ' + n.folio + '.pdf'); }
    var b;
    if ((b = document.getElementById('ntWa'))) b.onclick = function () { abrirWhatsApp(telefono, textoNota(n)); };
    if ((b = document.getElementById('ntWaSin'))) b.onclick = function () { abrirWhatsApp('', textoNota(n)); };
    if ((b = document.getElementById('ntPdf'))) b.onclick = pdf;
    if ((b = document.getElementById('ntPdf1'))) b.onclick = pdf;
    if ((b = document.getElementById('ntTicket'))) b.onclick = function () { compartirPdf(pdfTicket(n, papelTicket()), 'Ticket ' + n.folio + '.pdf'); };
    if ((b = document.getElementById('ntImp'))) b.onclick = function () {
      enviando(b, true, 'Imprimiendo…');
      imprimirBluetooth(ticketNota(n)).then(function () { enviando(b, false); }, function (e) { enviando(b, false); avisarError(e); });
    };
  }

  // ---------- pestaña Ventas ----------

  function vistaVentas(st) {
    st = st || {};
    var secs = seccionesVentas();
    if (!secs.length) { $vista.innerHTML = '<div class="panel"><p>Tu perfil no tiene permisos de ventas.</p></div>'; return; }
    var sub = secs.some(function (s) { return s.id === st.sub; }) ? st.sub : secs[0].id;
    $vista.innerHTML = '<h2>' + (esFacil() ? (sub === 'ruta' ? 'Cerrar mi ruta' : esc(secs.filter(function (s) { return s.id === sub; })[0].texto)) : 'Ventas') + '</h2><div class="tramos ve-secciones" role="group" aria-label="Apartados de ventas">' + secs.map(function (s) {
      return '<button type="button" class="tramo' + (s.id === sub ? ' activo' : '') + '" data-sub="' + s.id + '" aria-pressed="' + (s.id === sub) + '">' + esc(s.texto) + '</button>';
    }).join('') + '</div><div id="veEstado" class="sub estado-datos" role="status"></div><div id="vePend"></div><div id="veCuerpo"><p>Cargando…</p></div>';
    Array.prototype.forEach.call(document.querySelectorAll('.ve-secciones button'), function (b) {
      b.onclick = function () { recordar({ sub: b.dataset.sub }); mostrar(Object.assign({}, history.state, { sub: b.dataset.sub })); };
    });
    var gen = estado.gen;
    var caja = document.getElementById('veCuerpo');
    pintarPendientes(document.getElementById('vePend'));
    var hecho = false;
    function pintar() {
      if (!vigente(gen)) return;
      hecho = true;
      ({ vender: apVender, notas: apNotas, pedidos: apPedidos, solicitudes: apSolicitudes, facturar: apFacturar, ruta: apRuta, mes: apMes }[sub])(caja, gen, st);
    }
    // Lo guardado en el teléfono se ve al instante; se actualiza en cuanto responde el servidor.
    if (!estado.dv) usarGuardado();
    existenciasGuardadas();
    var est = document.getElementById('veEstado'), faltan = { v: true, e: true };
    function decir() {
      if (!vigente(gen) || !est) return;
      var sinDatos = [faltan.v && !estado.dv ? 'clientes' : '', faltan.e && !estado.ex ? 'existencias' : ''].filter(Boolean);
      est.textContent = sinDatos.length ? 'Cargando ' + sinDatos.join(' y ') + '…' : (faltan.v || faltan.e ? 'Actualizando…' : (estado.sinSenal ? 'Sin señal: datos guardados en el teléfono.' : ''));
    }
    /** Vender depende también de la camioneta, los métodos de pago y los permisos: si eso cambió, se dibuja otra vez sin perder lo escrito. */
    function formaDeVender() { var d = dv(); return JSON.stringify([d.camioneta_propia || '', d.formas_pago || [], !!estado.dv]); }
    var forma = formaDeVender();
    // v13: Vender se ve de una vez, aunque falten datos: se puede ir escribiendo mientras llegan.
    if (estado.dv || sub === 'vender' || sub === 'notas') pintar();
    decir();
    var fallo = null;
    function llego() {
      if (!vigente(gen)) return;
      decir();
      if (sub !== 'vender' || !hecho) return;
      if (formaDeVender() !== forma) { forma = formaDeVender(); conLoEscrito(['vCliBus', 'vBus', 'vPct', 'vNota', 'vPagado'], pintar); }
      else if (estado.repintar) estado.repintar();
    }
    Promise.all([cargarDatosVentas().then(function () { faltan.v = false; llego(); }, function (e) { faltan.v = false; fallo = e; decir(); }),
      cargarExistencias(false).then(function () { faltan.e = false; llego(); }, function () { faltan.e = false; decir(); })]).then(function () {
      if (!vigente(gen)) return;
      if (fallo && !estado.dv) {
        if (sub === 'vender' && est) { est.innerHTML = '<span class="error-txt">' + esc(errorTexto(fallo)) + '</span> <button type="button" class="btn-chico" id="veOtraVez">Intentar otra vez</button>'; }
        else if (!hecho) caja.innerHTML = '<p class="error-txt">' + esc(errorTexto(fallo)) + '</p><button type="button" class="btn sec" id="veOtraVez">Intentar otra vez</button>';
        var b = document.getElementById('veOtraVez');
        if (b) b.onclick = function () { mostrar(history.state); };
        return;
      }
      // Solo se vuelve a dibujar si no se está escribiendo (para no borrar lo capturado).
      // v11: Notas, Pedidos, Solicitudes y Cierre de ruta ya pidieron lo suyo.
      if (!hecho) pintar();
      adelantarCuentas();
    });
    enviarPendientes();
  }

  /** Vuelve a dibujar sin perder lo que se está escribiendo ni el lugar del cursor. */
  function conLoEscrito(ids, dibujar) {
    var foco = document.activeElement && document.activeElement.id, antes = {};
    ids.forEach(function (id) { var x = document.getElementById(id); if (x && x.value) antes[id] = x.value; });
    dibujar();
    Object.keys(antes).forEach(function (id) { var x = document.getElementById(id); if (x && !x.value) { x.value = antes[id]; if (x.type === 'search' || id === foco) x.dispatchEvent(new Event('input', { bubbles: true })); } });
    if (foco && ids.indexOf(foco) >= 0 && document.getElementById(foco)) document.getElementById(foco).focus();
  }

  var cuentasMs = 0;
  /** v13: trae de una vez los estados de cuenta de los clientes que deben, para que su ficha abra al instante. */
  function adelantarCuentas() {
    if (estado.sinSenal || !puedeP('cuentas', 'VER') || Date.now() - cuentasMs < 10 * 60000 || !(dv().clientes || []).some(function (c) { return c.saldo > 0; })) return;
    cuentasMs = Date.now();
    var quien = quienVe();
    setTimeout(function () {
      if (quien !== quienVe() || document.hidden) { cuentasMs = 0; return; }
      llamar('estadosCuenta').then(function (r) {
        if (quien !== quienVe()) return;
        Object.keys((r && r.cuentas) || {}).forEach(function (id) { guardarCopia(claveCache('estadoCuenta', { cliente_id: id }), { fecha: Date.now(), data: r.cuentas[id] }); });
      }, function () {});
    }, 2500);
  }

  /** v16: "Consultorio San Miguel" → "CS" (para el círculo del cliente). */
  function iniciales(n) { return String(n || '').replace(/[^A-Za-zÁÉÍÓÚÜÑáéíóúüñ0-9 ]/g, ' ').split(/\s+/).filter(function (x) { return x && !/^(de|del|la|las|el|los|y)$/i.test(x); }).slice(0, 2).map(function (x) { return x.charAt(0).toUpperCase(); }).join('') || '?'; }

  /** Lista de clientes para elegir (busca por nombre, RFC o teléfono). */
  function buscarClientes(q) {
    return clientesQue(q).filter(function (c) { return c.activo !== 'NO'; }).slice(0, 8);
  }

  /** v13: clientes que coinciden con lo escrito, aunque lleve faltas de ortografía. Teléfono y RFC, por partes. */
  var indiceClientes = { lista: null, n: 0, ind: null };
  function clientesQue(q) {
    var lista = dv().clientes || [], n = normal(q);
    if (!n) return lista;
    var pegado = n.replace(/[\s().-]/g, '');
    if (/\d{3,}/.test(pegado)) {
      var r = lista.filter(function (c) { return (c.telefono || '').indexOf(pegado) >= 0 || normal(c.rfc).indexOf(pegado) >= 0 || normal(c.nombre).indexOf(n) >= 0; });
      if (r.length || /^\d+$/.test(pegado)) return r;
    }
    if (indiceClientes.lista !== lista || indiceClientes.n !== lista.length) indiceClientes = { lista: lista, n: lista.length, ind: B.indice(lista, function (c) { return { texto: c.nombre + ' ' + (c.rfc || ''), nombre: c.nombre }; }) };
    return B.buscar(indiceClientes.ind, q);
  }

  function textoCredito(c) {
    if (!c) return '';
    if (c.estado === 'PROVISIONAL') return 'Provisional: solo contado';
    if (!(Number(c.dias) > 0)) return 'Contado';
    return 'Crédito ' + c.dias + ' días' + (Number(c.limite) > 0 ? ', límite ' + dinero(c.limite) : '');
  }

  // ---------- Vender (y capturar pedidos) ----------

  /** pasoYa: en qué paso dibujarla (si no, en el del historial). */
  function apVender(caja, gen, st, pasoYa) {
    var c = carrito();
    var esPedido = c.modo === 'pedido';
    // v17: por pasos o todo junto. Es la misma pantalla: por pasos solo se ve una parte a la vez.
    var pasos = porPasos(), paso = pasos ? pasoYa || Number((history.state || {}).paso) || 1 : 0;
    var guardados = otrosBorradores();
    var ubs = estado.ubicaciones.filter(function (u) { return u.activo === 'SI'; });
    // v11: con camioneta asignada (y sin ser Admin ni Almacén) se vende de ella; un pedido también se puede surtir del general.
    var propia = dv().camioneta_propia || '';
    if (propia && !ubs.some(function (u) { return u.id === propia; })) propia = '';
    var general = ubs.filter(function (u) { return u.tipo === 'GENERAL'; })[0];
    // v13: al surtir un pedido apartado en el almacén general, sale de ahí (o de la camioneta, si ya se lo pasaron).
    var deGeneral = propia && !esPedido && c.pedido_id && general && c.pedido_ub === general.id;
    if (propia) ubs = ubs.filter(function (u) { return u.id === propia || ((esPedido || deGeneral) && general && u.id === general.id); });
    if (propia && !esPedido && !deGeneral) c.ubicacion_id = propia;
    if (!c.ubicacion_id || !ubs.some(function (u) { return u.id === c.ubicacion_id; })) { c.ubicacion_id = (propia ? { id: propia } : (miCamioneta() || ubs[0] || {})).id || ''; guardarCarrito(); }
    var fijaUb = propia && !esPedido && !deGeneral ? propia : (ubs.length === 1 ? ubs[0].id : ''); // v17: con un solo lugar no se pregunta
    caja.setAttribute('data-ver', paso);
    caja.innerHTML =
      '<div class="vp-cab">' + (guardados.length ? '<button type="button" class="btn-chico ancho" data-paso="1" id="vVerBorr" aria-expanded="false">Borradores <span class="contador">' + guardados.length + '</span></button>' : '') +
        (esFacil() ? '' : [['clientes', 'Clientes'], ['cobranza', 'Cobranza']].filter(function (x) { return destinoPorId(x[0]).ver(); }).map(function (x) { return '<button type="button" class="btn-chico c-cli" data-paso="1" data-atajo="' + x[0] + '">' + ico(x[0]) + x[1] + '</button>'; }).join('')) +
        '<button type="button" class="btn-chico" id="vModoVer" aria-label="' + (pasos ? 'Ver todo junto' : 'Ver por pasos') + '">' + (pasos ? 'Todo junto' : 'Por pasos') + '</button></div>' +
      '<ul class="lista borradores oculto" id="vBorr" data-paso="1"></ul>' +
      (pasos ? '<div class="vp-barra" id="vPasos" role="group" aria-label="Pasos de la venta"></div>' : '') +
      (c.viene_de ? '<div class="nota-caja">Segunda nota (sin factura) de la venta <b>' + esc(c.viene_de) + '</b>. Se cobra aparte.</div>' : '') +
      (c.pedido_folio ? '<div class="nota-caja">Surtiendo el pedido <b>' + esc(c.pedido_folio) + '</b>. <button type="button" class="enlace" id="vSoltar">Dejar de surtirlo</button></div>' : '') +
      (esPedido ? '<div class="nota-caja">Capturando un <b>pedido anticipado</b>: aparta lo que hay y lo que falta va a Por resurtir.' + (puedeP('ventas', 'EDITAR') ? ' <button type="button" class="enlace" id="vModoVenta">Mejor vender</button>' : '') + '</div>' : '') +
      // v16: el cliente, en su propio recuadro y separado de la nota.
      '<section class="cliente-caja c-cli" data-paso="1" aria-label="Cliente"><div class="con-sello">' + sello('cliente') + '<div><span class="quien-es">Cliente</span><div id="vClienteQuien"></div></div></div><div id="vCliente"></div></section>' +
      '<div class="panel datos-venta" data-paso="1"><div class="ren c-pro">' + ico(fijaUb && fijaUb === propia ? 'camioneta' : 'almacenes') +
      (fijaUb ? '<span class="rot">' + (esPedido ? 'Se surte de' : 'Sale de') + '</span><div class="ren-valor" id="vUbFijo"><strong>' + esc(nombreUbicacion(fijaUb)) + '</strong></div>'
        : '<label class="rot" for="vUb">' + (esPedido ? 'Se surte de' : 'Sale de') + '</label><select id="vUb">' + opcionesUbicaciones(c.ubicacion_id, function (u) { return ubs.some(function (x) { return x.id === u.id; }); }) + '</select>') + '</div>' +
      '<div class="ren c-fac">' + ico('notas') + '<span class="rot">¿Quiere factura?</span><div class="seg" id="vClase" role="group" aria-label="¿El cliente quiere factura?">' +
        '<button type="button" class="chip' + (c.clase === 'NF' ? ' activo' : '') + '" data-clase="NF" aria-pressed="' + (c.clase === 'NF') + '">No</button>' +
        '<button type="button" class="chip' + (c.clase === 'F' ? ' activo' : '') + '" data-clase="F" aria-pressed="' + (c.clase === 'F') + '">Sí</button></div></div>' +
      '<div id="vFactura"></div></div>' +
      '<div class="c-pro" data-paso="2"><div id="vCambios"></div><div class="busca-grande">' + ico('lupa') + buscador('vBus', 'vEsc', '', 'Agregar producto') + '</div>' +
      '<ul class="lista sugerencias" id="vSug"></ul><ul class="lista" id="vLineas"></ul></div>' +
      '<div class="panel" data-paso="2"><span class="tit">Descuento</span><div class="seg" id="vDesc" role="group" aria-label="Descuento">' +
        [['ninguno', 'Lista'], ['p5', '-5%'], ['p10', '-10%'], ['minimo', 'Mínimo'], ['libre', c.descuento.libre && c.descuento.pct > 0 && !c.descuento.editando ? '-' + c.descuento.pct + '%' : 'Otro %']].map(function (o) {
          var activo = (o[0] === 'ninguno' && c.descuento.tipo === 'ninguno') || (o[0] === 'minimo' && c.descuento.tipo === 'minimo') ||
            (o[0] === 'p5' && c.descuento.tipo === 'pct' && c.descuento.pct === 5 && !c.descuento.libre) || (o[0] === 'p10' && c.descuento.tipo === 'pct' && c.descuento.pct === 10 && !c.descuento.libre) ||
            (o[0] === 'libre' && c.descuento.libre && c.descuento.pct > 0 && !c.descuento.editando);
          return '<button type="button" class="chip' + (activo ? ' activo' : '') + '" data-desc="' + o[0] + '" aria-pressed="' + activo + '">' + esc(o[1]) + '</button>';
        }).join('') + '</div>' +
      '<div id="vLibre" class="con-boton' + (c.descuento.editando ? '' : ' oculto') + '"><input id="vPct" type="number" min="0" max="100" step="0.5" inputmode="decimal" aria-label="Por ciento de descuento" placeholder="Por ciento" value="' + esc(c.descuento.libre && c.descuento.pct ? c.descuento.pct : '') + '"><button type="button" class="btn-chico" id="vPctOk">Aplicar</button></div>' +
      '<label class="casilla' + (c.cliente_id ? '' : ' oculto') + '" id="vGuardarLbl"><input type="checkbox" id="vGuardar"' + (c.guardar ? ' checked' : '') + '> Guardar para este cliente</label></div>' +
      (pasos ? '<div class="panel" data-paso="3" id="vResumen"></div>' : '') +
      '<div class="panel" data-paso="3">' + (esPedido ? '<label class="tit" for="vEntrega">Fecha de entrega</label><input id="vEntrega" type="date" value="' + esc(c.fecha_entrega || '') + '"></div>' :
        '<span class="tit">Pago</span><div class="seg" id="vForma" role="group" aria-label="Pago">' +
        '<button type="button" class="chip' + (c.forma === 'CONTADO' ? ' activo' : '') + '" data-forma="CONTADO" aria-pressed="' + (c.forma === 'CONTADO') + '">Contado</button>' +
        '<button type="button" class="chip' + (c.forma === 'CREDITO' ? ' activo' : '') + '" data-forma="CREDITO" aria-pressed="' + (c.forma === 'CREDITO') + '">Crédito</button></div>' +
        '<div id="vAnticipo" class="' + (c.forma === 'CREDITO' ? '' : 'oculto') + '"><label for="vPagado">Anticipo (opcional)</label><input id="vPagado" type="number" min="0" step="0.01" inputmode="decimal" value="' + esc(c.pagado || '') + '"><div id="vAlcanza"></div></div>' +
        '<div id="vPedidoPago"></div>' +
        '<div id="vFormaPagoBox"><label>' + (c.forma === 'CREDITO' ? 'El anticipo fue en' : 'Pagó con') + '</label><div class="seg varios" id="vFormaPago" role="group" aria-label="Pagó con">' + (dv().formas_pago || []).map(function (f) {
          return '<button type="button" class="chip' + (c.forma_pago === f ? ' activo' : '') + '" data-fp="' + f + '" aria-pressed="' + (c.forma_pago === f) + '">' + ico({ EFECTIVO: 'billete', TRANSFERENCIA: 'mover', TARJETA: 'tarjeta' }[f] || 'ventas') + esc(nombreMetodo(f)) + '</button>';
        }).join('') + '</div></div><div id="vTransfCaja"></div></div>') +
      '<div class="panel vp-nota"><div data-paso="3"><label for="vNota">Nota (opcional)</label><input id="vNota" maxlength="200" value="' + esc(c.nota || '') + '"></div>' +
      '<div class="acciones">' + (c.lineas.length || c.cliente_id ? '<button type="button" class="btn-chico" id="vBorrador">Guardar como borrador</button>' : '') +
      (!esPedido && puedeP('pedidos', 'EDITAR') && !c.pedido_id ? '<button type="button" class="btn-chico" id="vModoPedido">Es pedido para otro día</button>' : '') +
      (c.lineas.length || c.cliente_id ? '<button type="button" class="btn-chico" id="vVaciar">Empezar de nuevo</button>' : '') + '</div></div>' +
      // v15: el total y Guardar, siempre a la vista; junto al aviso va el botón que lo resuelve.
      '<div class="cobro" id="vCobro"><div id="vAut"></div><div id="vErrores"></div><div class="cobro-fila"><div class="total-venta" id="vTotal"></div>' +
      '<button type="button" class="btn-blanco" id="vGuardarVenta">' + (esPedido ? 'Guardar pedido' : 'Guardar nota') + '</button>' + (pasos ? '<button type="button" class="btn-blanco" id="vSeguir">Seguir</button>' : '') + '</div></div>';
    var intento = false; // ya tocó Guardar: se dice todo lo que falta

    function guardarYRepintar() { guardarCarrito(); pintarLineas(); }

    function pintarCliente() {
      var cl = clientePorId(c.cliente_id);
      var box = document.getElementById('vCliente');
      document.getElementById('vClienteQuien').textContent = cl ? '' : (esPedido ? '¿De quién es el pedido?' : '¿A quién le vendes?');
      if (cl) {
        var fresca = lineaFrescura(cl);
        box.innerHTML = '<div class="cliente-elegido cliente-venta"><div class="mov-cab"><strong>' + esc(cl.nombre) + (cl.estado === 'PROVISIONAL' ? ' <span class="etq pronto">Provisional</span>' : '') + '</strong>' + (puedeP('clientes', 'EDITAR') ? lapiz('vEditarCli', 'Editar datos del cliente') : '') + '</div>' +
          (cl.saldo !== undefined ? '<div id="vSaldoCli">' + lineaSaldo(cl) + '</div>' + (fresca ? '<div class="sub mini">' + fresca + '</div>' : '') : '<div class="sub">' + esc(textoCredito(cl)) + '</div>') +
          '<div class="sub">' + [Number(cl.dias) > 0 && cl.estado !== 'PROVISIONAL' ? esc(cl.dias) + ' días de crédito' : '', cl.descuento ? 'descuento guardado ' + esc(cl.descuento) + ' %' : '', cl.telefono ? 'tel. ' + esc(cl.telefono) : 'sin teléfono'].filter(Boolean).join(' · ') + '</div>' +
          (textoRecordado(c) ? '<div class="nota-caja" id="vRecordado">' + esc(textoRecordado(c)) + ' Cámbialo si hoy es distinto.</div>' : '') +
          '<div class="cv-otro"><button type="button" class="btn-chico" id="vCambiarCli">Cambiar cliente</button></div></div>';
        var ed = document.getElementById('vEditarCli');
        if (ed) ed.onclick = function () { formCliente(cl, { alGuardar: function () { if (vigente(gen)) { pintarCliente(); pintarLineas(); } } }); };
        document.getElementById('vCambiarCli').onclick = function () { ponerCliente(c, ''); guardarCarrito(); apVender(caja, gen, st); };
      } else {
        box.innerHTML = '<input id="vCliBus" type="search" autocomplete="off" placeholder="Cliente: nombre, RFC o teléfono" aria-label="Buscar cliente">' +
          '<ul class="lista sugerencias" id="vCliSug"></ul>' +
          '<div class="acciones">' + (esPedido ? '' : '<span class="sub">Sin cliente = venta de mostrador (contado).</span>') +
          (puedeP('clientes', 'EDITAR') ? '<button type="button" class="btn-chico" id="vCliNuevo">+ Cliente nuevo</button>' : '') + '</div>';
        var inp = document.getElementById('vCliBus');
        function sugerir() {
          var q = inp.value;
          var lista = q.trim() ? buscarClientes(q) : [];
          document.getElementById('vCliSug').innerHTML = lista.map(function (x) {
            return '<li class="clic" data-cli="' + esc(x.id) + '"><strong>' + esc(x.nombre) + '</strong> <span class="sub">' + esc(textoCredito(x)) + (x.telefono ? ' · tel. ' + esc(x.telefono) : '') + '</span></li>';
          }).join('') || (q.trim() ? '<li class="sub">Nadie con ese nombre.</li>' : '');
          Array.prototype.forEach.call(document.querySelectorAll('#vCliSug li[data-cli]'), function (li) {
            li.onclick = function () { elegirCliente(li.dataset.cli); };
          });
        }
        inp.oninput = sugerir;
        var nuevo = document.getElementById('vCliNuevo');
        if (nuevo) nuevo.onclick = function () { formCliente(null, { nombre: inp.value, alGuardar: function (cli) { if (vigente(gen)) elegirCliente(cli.id); } }); };
      }
      document.getElementById('vGuardarLbl').classList.toggle('oculto', !c.cliente_id);
      pintarFactura();
    }

    /** v13: con factura, el RFC sale de la ficha; si no lo tiene, se le pide. */
    function pintarFactura() {
      var box = document.getElementById('vFactura'), cl = clientePorId(c.cliente_id);
      if (!box) return;
      box.innerHTML = c.clase !== 'F' ? '' : (!cl ? '<div class="nota-caja">Elige al cliente para facturarle a su nombre. Sin cliente se factura a público en general.</div>' :
        (cl.rfc ? '<div class="sub">Se factura con el RFC ' + esc(cl.rfc) + '.</div>' : '<div class="nota-caja">Este cliente no tiene RFC. Sin RFC, se factura a público en general.' + (puedeP('clientes', 'EDITAR') ? ' <button type="button" class="btn-chico" id="vPonerRfc">Agregar RFC</button>' : '') + '</div>'));
      var b = document.getElementById('vPonerRfc');
      if (b) b.onclick = function () { formCliente(cl, { enfocar: 'clRfc', alGuardar: function () { if (vigente(gen)) { pintarCliente(); pintarLineas(); } } }); };
    }

    function elegirCliente(id) {
      ponerCliente(c, id); // su descuento guardado y cómo compró la última vez (se pueden cambiar en esta venta)
      guardarCarrito();
      apVender(caja, gen, st);
    }
    if (c.cliente_id) refrescarSaldo(c.cliente_id, function () { sinInterrumpir(function () { if (document.getElementById('vCliente')) conLoEscrito(['vCliBus'], function () { pintarCliente(); pintarLineas(); }); }); });

    function pintarLineas() {
      if (!vigente(gen)) return;
      var rev = revisarCarrito(c);
      var ul = document.getElementById('vLineas');
      ul.innerHTML = c.lineas.map(function (l, i) {
        var p = productoPorId(l.producto_id) || { nombre: 'Producto', piezas_caja: 1 };
        var pc = Number(p.piezas_caja) || 1;
        var lotes = lotesEn(c.ubicacion_id, l.producto_id);
        var x = rev.porLinea[i] || {};
        var lib = c.clase ? libresPara(c.ubicacion_id, l.producto_id, apartaDe(c)) : null;
        return '<li class="renglon carta-venta' + (x.error ? ' falta' : '') + '" data-i="' + i + '"><div class="cv-cab">' + mosaico(p) + '<div class="cv-nombre"><strong>' + esc(p.nombre) + '</strong>' + (p.presentacion ? '<span class="sub">' + esc(p.presentacion) + '</span>' : '') + etqControlado(p) + '</div><button type="button" class="ventana-x" data-quitar="' + i + '" aria-label="Quitar ' + esc(p.nombre) + '">' + ico('x') + '</button></div>' +
          (pc > 1 ? '<select data-campo="unidad" aria-label="Unidad"><option value="PIEZA"' + (l.unidad === 'PIEZA' ? ' selected' : '') + '>Por pieza</option><option value="CAJA"' + (l.unidad === 'CAJA' ? ' selected' : '') + '>Por caja de ' + pc + '</option></select>' : '') +
          '<div class="cv-cuenta">' + htmlPasos(i, l, p.nombre) + '<b class="cv-importe">' + esc(dinero(redondo((Number(l.precio) || 0) * (Number(l.cantidad) || 0)))) + '</b></div>' +
          (precioAbierto === l ? htmlEditarPrecio(i, l, p) : '<div class="cv-abajo"><span>' + (lib ? 'Libres: ' + (c.clase === 'F' ? lib.F + ' para facturar' : (lib.F + lib.NF)) : '') + '</span>' + htmlPrecio(i, l, p) + '</div>') +
          htmlAvisosRenglon(i, x) + (x.traer ? '<button type="button" class="btn-chico" data-traigo="' + i + '">Sí lo traigo</button>' : '') +
          (esPedido ? '' : lotes.length === 1 && (!l.lote_id || l.lote_id === lotes[0].lote_id) ? '<div class="cv-lote"><span>Lote</span><b class="lote-fijo">' + esc(lotes[0].lote) + ' · cad. ' + esc(fechaDMA(lotes[0].caducidad) || 's/f') + '</b></div>' : '<div class="cv-lote"><span>Lote</span><select data-campo="lote_id" aria-label="Lote"><option value="">Automático (caduca antes)</option>' + lotes.map(function (e) {
            return '<option value="' + esc(e.lote_id) + '"' + (l.lote_id === e.lote_id ? ' selected' : '') + '>Lote ' + esc(e.lote) + ' · cad. ' + esc(fechaDMA(e.caducidad) || 's/f') + '</option>';
          }).join('') + '</select></div>') + '</li>';
      }).join('');
      document.getElementById('vTotal').innerHTML = c.lineas.length ? '<span class="sub">Total, IVA incluido</span><b>' + esc(dinero(rev.total)) + '</b>' + (enBreve() ? '<span class="sub breve">' + esc(enBreve()) + '</span>' : '') : '<span class="sub">' + (paso === 1 ? 'Paso 1 de 3' : 'Busca o escanea productos para agregarlos.') + '</span>';
      document.getElementById('vCambios').innerHTML = htmlPreciosCambiados(c);
      conectarPreciosCambiados(c, pintarLineas);
      pintarPasos(rev);
      document.getElementById('vCobro').classList.toggle('vacio', !c.lineas.length);
      var err = document.getElementById('vErrores');
      var faltan = [];
      if (!c.clase) faltan.push('Dinos si el cliente quiere factura.');
      if (esPedido && !c.cliente_id) faltan.push('Elige el cliente del pedido.');
      // v15: junto al aviso de abajo, el botón que lo resuelve. Antes de tocar Guardar solo se dice lo de los productos.
      var malo = -1;
      rev.porLinea.some(function (x, i) { if (x.error && !x.controlado) { malo = i; return true; } return false; });
      var xm = malo < 0 ? null : rev.porLinea[malo], pm = xm ? productoPorId(c.lineas[malo].producto_id) || {} : null;
      var otros = rev.errores.length - rev.porLinea.filter(function (x) { return x.error; }).length, delCredito = otros > 0 ? rev.errores.slice(-otros) : [];
      var textos = delCredito.concat(c.lineas.length && intento ? faltan : []);
      err.innerHTML = (xm && !xm.controlado ? '<div class="alerta" role="alert"><p>' + ico('revisar') + '<span><b>' + esc(pm.nombre) + '</b> ' + esc(xm.error) + '</span></p>' + (xm.segunda ? botonSegunda(malo, xm.segunda) : '') + '</div>' : '') +
        (textos.length ? '<div class="alerta" role="alert"><p>' + ico('revisar') + '<span>' + esc(textos.join(' ')) + '</span></p></div>' : '') +
        ((c.segunda || []).length ? '<p class="cobro-otra">Después sigue otra nota sin factura con ' + cuantas(c.segunda.length, 'producto') + '.</p>' : '');
      if (esPedido) avisoCreditoPedido(rev.total);
      pintarPago(rev);
      pintarAutorizacion();
      Array.prototype.forEach.call(ul.querySelectorAll('li.renglon'), function (li) {
        var i = Number(li.dataset.i);
        Array.prototype.forEach.call(li.querySelectorAll('[data-campo]'), function (el) {
          el.onchange = function () {
            var l = c.lineas[i];
            if (!l) return;
            var campo = el.dataset.campo;
            if (campo === 'unidad') { l.unidad = el.value; var p = productoPorId(l.producto_id); if (p) l.precio = precioConDescuento(p, l.unidad, c.descuento); }
            else if (campo === 'precio') return; // v15: solo con el botón "Cambiar precio"
            else if (campo === 'cantidad') l.cantidad = Math.max(0, Math.floor(Number(el.value) || 0));
            else l[campo] = el.value;
            guardarYRepintar();
          };
        });
        li.querySelector('[data-quitar]').onclick = function () { c.lineas.splice(i, 1); guardarYRepintar(); };
        var bt = li.querySelector('[data-traigo]');
        li.querySelector('[data-menos]').onclick = function () { paso1(i, -1); };
        li.querySelector('[data-mas]').onclick = function () { paso1(i, 1); };
        if (bt) bt.onclick = function () { siLoTraigo(c.lineas[i], rev.porLinea[i].traer, guardarYRepintar); };
      });
      // El mismo botón sale en el renglón y junto al aviso de abajo.
      Array.prototype.forEach.call(caja.querySelectorAll('[data-segunda]'), function (b) {
        b.onclick = function () { var i = Number(b.dataset.segunda); pasarASegunda(c, i, rev.porLinea[i].segunda); guardarYRepintar(); avisar('Al guardar esta nota se abre la otra, sin factura, para cobrarla aparte.'); };
      });
      conectarPrecio(ul, c, pintarLineas, esPedido);
    }
    /** v17: factura y pago, siempre a la vista junto al total. */
    function enBreve() { var t = [c.clase ? (c.clase === 'F' ? 'con factura' : 'sin factura') : '', esPedido ? '' : textoPago(c)].filter(Boolean).join(', '); return t.charAt(0).toUpperCase() + t.slice(1); }
    /** v17: la barra con lo que ya se capturó (tocarla lleva a ese paso) y el resumen del último. */
    function pintarPasos(rev) {
      if (!pasos) return;
      var cl = clientePorId(c.cliente_id), n = c.lineas.length, malos = rev.porLinea.some(function (x) { return x.error; }), pago = esPedido ? (c.fecha_entrega ? fechaDMA(c.fecha_entrega) : '') : textoPago(c);
      var l = [['Cliente', (cl ? cl.nombre : (c.clase || n ? 'Mostrador' : '')) + (c.clase ? (c.clase === 'F' ? ' · con factura' : ' · sin factura') : ''), !!c.clase && (!esPedido || !!cl)],
        ['Productos', n ? n + ' · ' + dinero(rev.total) : '', n > 0 && !malos], [esPedido ? 'Entrega' : 'Cobro', pago ? pago.charAt(0).toUpperCase() + pago.slice(1) : '', false]];
      document.getElementById('vPasos').innerHTML = l.map(function (x, i) {
        return '<button type="button" class="' + (i + 1 === paso ? 'aqui' : (x[2] ? 'hecho' : '')) + '" data-ir-paso="' + (i + 1) + '"' + (i + 1 === paso ? ' aria-current="step"' : '') + '><span class="vp-n" aria-hidden="true">' + (x[2] && i + 1 !== paso ? '✓' : i + 1) + '</span><span class="vp-t"><b>' + x[0] + '</b><small>' + esc(x[1] || (i + 1 === paso ? 'aquí vas' : 'falta')) + '</small></span></button>';
      }).join('');
      Array.prototype.forEach.call(document.querySelectorAll('#vPasos [data-ir-paso]'), function (b) { b.onclick = function () { irPaso(Number(b.dataset.irPaso)); }; });
      document.getElementById('vResumen').innerHTML = '<span class="tit">Revisa antes de guardar</span><div class="resumen-credito"><div class="par"><span>Cliente</span><b>' + esc(cl ? cl.nombre : 'Mostrador') + '</b></div>' +
        '<div class="par"><span>' + (esPedido ? 'Se surte de' : 'Sale de') + '</span><b>' + esc(nombreUbicacion(c.ubicacion_id)) + '</b></div><div class="par"><span>Factura</span><b>' + (c.clase === 'F' ? 'Sí' : (c.clase === 'NF' ? 'No' : '<span class="error-txt">Falta decirlo</span>')) + '</b></div>' +
        (c.lineas.map(function (x) { var p = productoPorId(x.producto_id) || {}; return '<div class="par"><span>' + esc(x.cantidad + ' ' + unidadTxt(x.unidad, Number(x.cantidad)) + ' · ' + (p.nombre || 'Producto')) + etqControlado(p) + '</span><b>' + esc(dinero(redondo((Number(x.precio) || 0) * (Number(x.cantidad) || 0)))) + '</b></div>'; }).join('') || '<div class="par"><span class="error-txt">Todavía no hay productos</span></div>') +
        (c.descuento.tipo === 'pct' || c.descuento.tipo === 'minimo' ? '<div class="par"><span>Descuento</span><b>' + (c.descuento.tipo === 'minimo' ? 'A precio mínimo' : esc(c.descuento.pct) + ' %') + '</b></div>' : '') +
        '<div class="par grande"><span>Total</span><b>' + esc(dinero(rev.total)) + '</b></div></div>';
      document.getElementById('vGuardarVenta').classList.toggle('oculto', paso !== 3);
      document.getElementById('vSeguir').classList.toggle('oculto', paso === 3);
    }
    /** Cambia de paso sin volver a dibujar lo demás: nada de lo escrito se pierde. */
    function verPaso(k) {
      if (!vigente(gen)) return;
      var a = document.activeElement;
      if (a && a !== document.body && caja.contains(a) && a.blur) a.blur(); // lo que se estaba escribiendo se guarda
      paso = k; caja.setAttribute('data-ver', k);
      pintarLineas(); alTope();
    }
    function volverAEmpezar(nuevo) { ponerCarrito(nuevo); apVender(caja, gen, st, 1); alTope(); alPrimerPaso(); }
    function paso1(i, d) {
      var l = c.lineas[i]; if (!l) return;
      l.cantidad = Math.max(1, (Number(l.cantidad) || 0) + d); guardarYRepintar();
      var b = document.querySelector('#vLineas [data-' + (d > 0 ? 'mas' : 'menos') + '="' + i + '"]'); if (b) b.focus({ preventScroll: true });
    }

    /** v13: en un pedido el crédito solo se avisa: entre hoy y la entrega puede pagar. */
    function avisoCreditoPedido(total) {
      var x = document.getElementById('vErrores'), cl = clientePorId(c.cliente_id), k = cl && cl.saldo !== undefined ? creditoDe(cl) : null;
      if (!k || !total || k.sin) return;
      var t = k.solo ? 'Hoy este cliente es de ' + k.solo + ': al entregar tendrá que pagarlo.' : (total > k.disponible + 0.005 ? 'Hoy le faltarían ' + dinero(redondo(total - Math.max(0, k.disponible))) + ' de crédito: al entregar tendrá que pagar o dar anticipo.' : '');
      if (t) x.innerHTML += '<div class="nota-caja">' + esc(t) + ' El pedido sí se puede guardar.</div>';
    }

    /** v13: anticipo, pago del pedido y comprobante, según lo que falta. */
    function pintarPago(rev) {
      var al = document.getElementById('vAlcanza'), pp = document.getElementById('vPedidoPago'), cl = clientePorId(c.cliente_id);
      if (!al) return;
      var faltaPagar = redondo(rev.total - (Number(c.pedido_pagado) || 0));
      if (pp) pp.innerHTML = c.pedido_id && Number(c.pedido_pagado) > 0 ? '<div class="nota-caja">Ya pagó <b>' + esc(dinero(c.pedido_pagado)) + '</b> en el pedido: ' + (faltaPagar > 0 ? 'faltan <b>' + esc(dinero(faltaPagar)) + '</b>.' : 'ya no debe nada de esta nota.') + '</div>' : '';
      al.innerHTML = '';
      if (c.forma === 'CREDITO' && cl && rev.total > 0) {
        var k = creditoDe(cl), queda = redondo(faltaPagar - (Number(c.pagado) || 0));
        if (k.sin) al.innerHTML = '<div class="alcanza si">Le alcanza (sin límite). Quedaría a deber ' + esc(dinero(queda)) + ' de esta nota.</div>';
        else if (k.disponible !== undefined) {
          if (queda <= k.disponible + 0.005) al.innerHTML = '<div class="alcanza si">Le alcanza: de esta nota quedaría a deber ' + esc(dinero(queda)) + '.</div>';
          else {
            var ant = redondo(faltaPagar - Math.max(0, k.disponible));
            al.innerHTML = '<button type="button" class="alcanza no" id="vPonerAnt">Con un anticipo de <b>' + esc(dinero(ant)) + '</b> le alcanza. Toca para ponerlo.</button>';
            document.getElementById('vPonerAnt').onclick = function () { c.pagado = ant; guardarCarrito(); document.getElementById('vPagado').value = ant; pintarLineas(); avisar('Confirma que recibiste ' + dinero(ant) + ' y elige cómo te lo dio.'); };
          }
        }
      }
      var paga = c.forma === 'CONTADO' ? faltaPagar : Number(c.pagado) || 0;
      var caja2 = document.getElementById('vTransfCaja'), va = c.forma_pago === 'TRANSFERENCIA' && paga > 0;
      if (!va) caja2.innerHTML = '';
      else if (!caja2.innerHTML) {
        estado.comprobante = estado.comprobante || {};
        caja2.innerHTML = htmlTransferencia('v', estado.comprobante);
        conectarTransferencia('v', estado.comprobante);
      }
      document.getElementById('vFormaPagoBox').classList.toggle('oculto', c.forma === 'CONTADO' ? (faltaPagar <= 0 && rev.total > 0) : false);
    }

    function pintarAutorizacion() { cajaAutorizacion(document.getElementById('vAut'), c, gen, function () { if (vigente(gen)) pintarLineas(); }, function () { sinInterrumpir(function () { if (document.getElementById('vAut')) pintarLineas(); }); }); }

    function sugerirProductos() {
      var q = document.getElementById('vBus').value.trim();
      var ul = document.getElementById('vSug');
      if (!q) { ul.innerHTML = ''; return; }
      var lista = buscarProductos(q).filter(function (p) { return p.activo === 'SI'; }).slice(0, 8);
      ul.innerHTML = lista.map(function (p) {
        var lib = libresPara(c.ubicacion_id, p.id, apartaDe(c));
        return '<li class="clic con-tipo" data-p="' + esc(p.id) + '">' + mosaico(p) + '<span><strong>' + esc(p.nombre) + '</strong>' + etqControlado(p) + ' <span class="sub">' + (p.presentacion ? esc(p.presentacion) + ' · ' : '') + esc(dinero(p.precio_general)) + ' · hay ' + (lib.F + lib.NF) + '</span></span></li>';
      }).join('') || '<li class="sub">Ningún producto con eso.</li>';
      Array.prototype.forEach.call(ul.querySelectorAll('li[data-p]'), function (li) {
        li.onclick = function () {
          agregarAlCarrito(productoPorId(li.dataset.p), 'PIEZA');
          document.getElementById('vBus').value = '';
          ul.innerHTML = '';
          pintarLineas();
        };
      });
    }

    /** v13: lo que llega por detrás no repinta los renglones mientras se escribe en uno; espera a que se salga del campo. */
    function sinInterrumpir(hacer) {
      if (!vigente(gen)) return;
      var en = document.activeElement, ul = document.getElementById('vLineas');
      if (!en || !ul || !ul.contains(en) || !/INPUT|SELECT/.test(en.tagName)) return hacer();
      en.addEventListener('blur', function () { setTimeout(function () { sinInterrumpir(hacer); }, 0); }, { once: true });
    }
    estado.repintar = function () {
      sinInterrumpir(function () { if (document.getElementById('vLineas')) conLoEscrito(['vCliBus'], function () { pintarCliente(); pintarLineas(); }); });
    };
    if (document.getElementById('vUb')) document.getElementById('vUb').onchange = function () {
      c.ubicacion_id = this.value;
      c.lineas.forEach(function (l) { l.lote_id = ''; });
      guardarYRepintar();
    };
    Array.prototype.forEach.call(document.querySelectorAll('#vClase button'), function (b) {
      b.onclick = function () { c.clase = b.dataset.clase; if (c.rec) c.rec.clase = false; guardarCarrito(); apVender(caja, gen, st); };
    });
    Array.prototype.forEach.call(document.querySelectorAll('#vDesc button'), function (b) {
      b.onclick = function () {
        var d = b.dataset.desc;
        if (d === 'ninguno') c.descuento = { tipo: 'ninguno', pct: 0 };
        else if (d === 'minimo') c.descuento = { tipo: 'minimo', pct: 0 };
        else if (d === 'p5' || d === 'p10') c.descuento = { tipo: 'pct', pct: d === 'p5' ? 5 : 10 };
        else c.descuento = Object.assign({}, c.descuento, { editando: true }); // v13: no cambia nada hasta tocar "Aplicar"
        if (d === 'minimo') c.guardar = false;
        if (d !== 'libre') aplicarDescuento(c);
        guardarCarrito();
        apVender(caja, gen, st);
        if (d === 'libre' && document.getElementById('vPct')) document.getElementById('vPct').focus();
      };
    });
    var pct = document.getElementById('vPct');
    function aplicarPct() {
      var n = Number(pct.value);
      if (!(n > 0 && n <= 100)) return avisar('Escribe el por ciento, de 1 a 100.', true);
      c.descuento = { tipo: 'pct', pct: redondo(n), libre: true };
      aplicarDescuento(c);
      guardarCarrito();
      apVender(caja, gen, st);
      var t = topados(c).length;
      avisar('Descuento de ' + redondo(n) + ' % aplicado' + (t ? '; ' + (t === 1 ? '1 producto quedó' : t + ' productos quedaron') + ' en su mínimo.' : '.'));
    }
    document.getElementById('vPctOk').onclick = aplicarPct;
    pct.onkeydown = function (ev) { if (ev.key === 'Enter') { ev.preventDefault(); aplicarPct(); } };
    document.getElementById('vGuardar').onchange = function () {
      var casilla = this;
      if (casilla.checked && c.descuento.tipo === 'minimo') { casilla.checked = false; return avisar('"Mínimo" no se guarda para el cliente: elige un por ciento.', true); }
      var t = casilla.checked ? topados(c) : [];
      if (t.length) {
        // v13: el descuento completo no se pudo dar en todo: se confirma antes de guardarlo en su ficha.
        casilla.checked = false;
        ventana({ titulo: '¿Guardar ' + c.descuento.pct + ' % para este cliente?', html: '<p>' + (t.length === 1 ? 'Este producto ya llegó' : 'Estos productos ya llegaron') + ' a su precio mínimo, así que no se ' + (t.length === 1 ? 'le' : 'les') + ' dio el ' + esc(c.descuento.pct) + ' % completo:</p><ul>' +
          t.map(function (x) { return '<li>' + esc(x.nombre) + ': descuento real ' + x.real + ' %</li>'; }).join('') + '</ul><p>En sus próximas compras se intentará el ' + esc(c.descuento.pct) + ' % otra vez, sin bajar del mínimo.</p>' +
          '<div class="fila botones"><button type="button" class="btn sec" id="gdNo">No guardar</button><button type="button" class="btn" id="gdSi">Guardar ' + esc(c.descuento.pct) + ' %</button></div>' });
        document.getElementById('gdNo').onclick = function () { cerrarVentana(); };
        document.getElementById('gdSi').onclick = function () { cerrarVentana(false, function () { c.guardar = true; guardarCarrito(); casilla.checked = true; }); };
        return;
      }
      c.guardar = casilla.checked; guardarCarrito();
    };
    if (!esPedido) {
      Array.prototype.forEach.call(document.querySelectorAll('#vForma button'), function (b) {
        b.onclick = function () { c.forma = b.dataset.forma; if (c.rec) c.rec.pago = false; guardarCarrito(); apVender(caja, gen, st); };
      });
      Array.prototype.forEach.call(document.querySelectorAll('#vFormaPago button'), function (b) {
        b.onclick = function () { c.forma_pago = b.dataset.fp; if (c.rec) c.rec.pago = false; guardarCarrito(); Array.prototype.forEach.call(document.querySelectorAll('#vFormaPago button'), function (x) { x.classList.toggle('activo', x === b); x.setAttribute('aria-pressed', x === b); }); pintarLineas(); };
      });
      document.getElementById('vPagado').onchange = function () { c.pagado = this.value; guardarYRepintar(); };
    } else {
      document.getElementById('vEntrega').onchange = function () { c.fecha_entrega = this.value; guardarCarrito(); pintarLineas(); };
    }
    document.getElementById('vNota').onchange = function () { c.nota = this.value; guardarCarrito(); };
    Array.prototype.forEach.call(caja.querySelectorAll('[data-atajo]'), function (b) { b.onclick = function () { ir(b.dataset.atajo); }; });
    // v17: borradores y las dos formas de ver Vender.
    function pintarBorradores() {
      var l = otrosBorradores(), ul = document.getElementById('vBorr'), bt = document.getElementById('vVerBorr');
      if (!ul || !bt) return apVender(caja, gen, st);
      ul.innerHTML = htmlBorradores(l) + '<li class="sub">Los borradores se quedan en este teléfono y no apartan producto. Si es para otro día, conviene capturarlo como pedido.</li>';
      bt.querySelector('.contador').textContent = l.length;
      if (!l.length) { ul.classList.add('oculto'); bt.classList.add('oculto'); } else bt.classList.remove('oculto');
      conectarBorradores(ul, function (n) { apVender(caja, gen, st, 1); alTope(); if (porPasos()) alPrimerPaso(function () { irPaso(pasoSugerido(n)); }); }, function () { if (vigente(gen)) pintarBorradores(); });
    }
    function abrirBorradores(si) { var ul = document.getElementById('vBorr'); ul.classList.toggle('oculto', !si); document.getElementById('vVerBorr').setAttribute('aria-expanded', si); if (si) pintarBorradores(); }
    if (guardados.length) {
      document.getElementById('vVerBorr').onclick = function () { abrirBorradores(document.getElementById('vBorr').classList.contains('oculto')); };
    }
    document.getElementById('vModoVer').onclick = function () {
      escribir(claveVerVender(), pasos ? 'junto' : 'pasos');
      apVender(caja, gen, st, 1);
      if (pasos) alPrimerPaso(); else irPaso(pasoSugerido(c));
    };
    if (document.getElementById('vBorrador')) document.getElementById('vBorrador').onclick = function () {
      if (!guardarBorradorVenta(c)) return avisar(borradores().length >= MAX_BORRADORES ? 'Ya tienes ' + MAX_BORRADORES + ' borradores: cierra o borra alguno.' : 'El teléfono no pudo guardar el borrador. Libera espacio e intenta otra vez.', true);
      volverAEmpezar(carritoNuevo(puedeP('ventas', 'EDITAR') ? 'venta' : 'pedido'));
      avisar('Borrador guardado. Está arriba, en Borradores.');
    };
    if (pasos) {
      estado.alPaso = verPaso; verPaso.sub = st.sub || '';
      document.getElementById('vSeguir').onclick = function () {
        if (paso === 1 && !c.clase) return avisar('Dinos si el cliente quiere factura.', true);
        if (paso === 1 && esPedido && !c.cliente_id) return avisar('Elige el cliente del pedido.', true);
        if (paso === 2) {
          if (!c.lineas.length) return avisar('Agrega al menos un producto.', true);
          var malo = revisarCarrito(c).porLinea.filter(function (x) { return x.error; })[0];
          if (malo) return avisar(malo.error, true);
        }
        irPaso(paso + 1);
      };
    } else estado.alPaso = null;
    document.getElementById('vBus').oninput = sugerirProductos;
    conEscaner('vEsc', function (codigo) {
      if (!vigente(gen)) return;
      var info = codigoInfo(codigo);
      if (!info) return avisar('Ningún producto tiene el código ' + codigoParaGuardar(codigo) + '.', true);
      if (info.p.activo !== 'SI') return avisar(info.p.nombre + ' está inactivo en el catálogo.', true);
      // Un código GS1 con lote: se vende de ese lote si está aquí.
      var lote = '';
      if (yaCaduco(info.caducidad)) return avisar(info.p.nombre + ': el lote ' + (info.lote || '') + ' caducó el ' + fechaHora(info.caducidad) + '. No se puede vender.', true);
      if (info.lote) {
        var e = lotesEn(c.ubicacion_id, info.p.id).filter(function (f) { return normal(f.lote) === normal(info.lote); })[0];
        if (e) lote = e.lote_id;
      }
      var l = agregarAlCarrito(info.p, info.tipo === 'caja' ? 'CAJA' : 'PIEZA', lote);
      avisar(info.p.nombre + ': ' + l.cantidad + ' ' + unidadTxt(l.unidad, l.cantidad));
      pintarLineas();
    }, { limpiar: true });
    var b;
    if ((b = document.getElementById('vModoPedido'))) b.onclick = function () { c.modo = 'pedido'; c.pedido_id = ''; if (c.rec && c.rec.pago) { c.forma = 'CONTADO'; c.forma_pago = ''; c.rec.pago = false; } guardarCarrito(); apVender(caja, gen, st); };
    if ((b = document.getElementById('vModoVenta'))) b.onclick = function () { c.modo = 'venta'; guardarCarrito(); apVender(caja, gen, st); };
    if ((b = document.getElementById('vSoltar'))) b.onclick = function () { c.pedido_id = ''; c.pedido_folio = ''; c.pedido_ub = ''; c.pedido_pagado = 0; c.pedido_aparta = null; guardarCarrito(); apVender(caja, gen, st); };
    if ((b = document.getElementById('vVaciar'))) b.onclick = function () {
      var antes = c, suBorrador = borradores().filter(function (x) { return x.id === antes.bor; })[0], quien = claveBorradores();
      quitarBorrador(c.bor);
      volverAEmpezar(carritoNuevo(puedeP('ventas', 'EDITAR') ? 'venta' : 'pedido'));
      avisarConDeshacer('Empezaste de nuevo.', function () {
        if (quien !== claveBorradores()) return;
        borradorAlSalir(); ponerCarrito(antes);
        if (suBorrador) ponerBorradores([suBorrador].concat(borradores()));
        if (vigente(gen)) apVender(caja, gen, st, 1); else ir('vender');
      });
    };
    document.getElementById('vGuardarVenta').onclick = function () {
      intento = true; pintarLineas();
      // v17: por pasos, lo que falta se dice en el paso donde se arregla.
      if (pasos && pasoSugerido(c) < 3) irPaso(pasoSugerido(c));
      guardarVentaDe(c, { boton: this, gen: gen, repintar: pintarLineas, alTerminar: function () {
        if (!vigente(gen)) return;
        // Si sigue la otra nota, se queda en el cobro; si no, empieza otra venta desde el primer paso.
        var sigue = carrito().lineas.length > 0;
        apVender(caja, gen, st, sigue && paso ? paso : 1);
        if (!sigue) { alTope(); setTimeout(alPrimerPaso, 0); }
      } });
    };

    pintarCliente();
    pintarLineas();
    // v17: al surtir un pedido o venderle a un cliente desde su ficha, se abre en el paso que sigue.
    if (estado.irAPaso) { var ya = estado.irAPaso; estado.irAPaso = 0; if (pasos && ya > 1) irPaso(ya); }
  }

  /** Carritos que ya se guardaron (o se están guardando): cada uno se registra una sola vez. */
  var ventasHechas = new WeakMap();

  /**
   * Guarda la venta (o el pedido) del carrito c. La usan Vender y la vista sencilla.
   * op: { boton, gen, repintar, alTerminar, sinResumen, facil, alOtra }.
   */
  function guardarVentaDe(c, op) {
    var boton = op.boton, gen = op.gen, esPedido = c.modo === 'pedido';
    if (yaGuardada()) return;
    var rev = revisarCarrito(c);
    if (!c.lineas.length) return avisar('Agrega al menos un producto.', true);
    if (!c.clase) return avisar('Dinos si el cliente quiere factura.', true);
    if (rev.errores.length) return avisar(rev.errores[0], true);
    var cl = clientePorId(c.cliente_id);
    var lineas = c.lineas.map(function (l) { return { producto_id: l.producto_id, unidad: l.unidad, cantidad: Number(l.cantidad), precio: Number(l.precio), lote_id: l.lote_id || '', trae: l.trae && c.clase === 'NF' ? l.trae : undefined }; });
    if (esPedido) {
      if (!cl) return avisar('Elige el cliente del pedido.', true);
      if (!c.fecha_entrega) return avisar('Pon la fecha de entrega.', true);
      enviando(boton, true);
      ventasHechas.set(c, true);
      return llamar('registrarPedido', { lineas: JSON.stringify(lineas.map(function (l) { delete l.lote_id; delete l.trae; return l; })), cliente_id: cl.id, ubicacion_id: c.ubicacion_id, clase: c.clase, fecha_entrega: c.fecha_entrega, nota: c.nota || '' }).then(function (r) {
        enviando(boton, false);
        ventasHechas.set(c, 'pedido ' + r.folio);
        quitarBorrador(c.bor);
        estado.carrito = carritoNuevo(puedeP('ventas', 'EDITAR') ? 'venta' : 'pedido'); guardarCarrito();
        avisar('Pedido ' + r.folio + ' guardado.' + (r.faltan && r.faltan.length ? ' Faltan productos: quedaron en Por resurtir.' : ''));
        cargarDatosVentas().catch(function () {});
        if (vigente(gen)) { history.replaceState({ p: 'ventas', n: nivel(), sub: 'pedidos' }, ''); mostrar({ p: 'ventas', n: nivel(), sub: 'pedidos' }); }
      }).catch(function (e) { ventasHechas.delete(c); enviando(boton, false); avisarError(e); });
    }
    var delPedido = c.pedido_id ? Math.min(rev.total, Number(c.pedido_pagado) || 0) : 0;
    var paga = c.forma === 'CONTADO' ? redondo(rev.total - delPedido) : Number(c.pagado) || 0;
    if (c.forma === 'CONTADO' && paga > 0 && !c.forma_pago) return avisar('Elige cómo pagó: ' + (dv().formas_pago || []).map(function (f) { return nombreMetodo(f).toLowerCase(); }).join(' o ') + '.', true);
    if (c.forma === 'CREDITO' && paga > 0 && !c.forma_pago) return avisar('Elige cómo dio el anticipo.', true);
    var comp = estado.comprobante || {};
    if (faltaComprobante(c.forma_pago, paga, comp)) return avisar('Pon la clave de rastreo o la captura de la transferencia.', true);
    if (c.forma === 'CREDITO' && !op.sinResumen) return confirmarCredito();
    return registrar();

    /** Una pantalla que se quedó con la venta anterior no la guarda otra vez. */
    function yaGuardada() {
      var ya = ventasHechas.get(c);
      if (!ya) return false;
      if (ya === true) { avisar('Se está guardando, espera un momento.'); return true; }
      avisar('Ya estaba guardada: ' + ya + '. No se guardó otra vez.', true);
      if (op.facil) ir(stInicio()); else mostrar(history.state);
      return true;
    }

    /** v13: a crédito, un resumen antes de guardar (de contado se guarda directo). */
    function confirmarCredito() {
      var queda = redondo(rev.total - delPedido - paga);
      ventana({ titulo: 'Revisa la venta a crédito', html: '<div class="resumen-credito"><p><strong>' + esc(cl.nombre) + '</strong></p>' +
        '<div class="par"><span>Total</span><b>' + esc(dinero(rev.total)) + '</b></div>' + (delPedido ? '<div class="par"><span>Ya pagado en el pedido</span><b>' + esc(dinero(delPedido)) + '</b></div>' : '') +
        '<div class="par grande"><span>Anticipo recibido</span><b>' + esc(paga > 0 ? dinero(paga) : 'Ninguno') + '</b></div>' + (paga > 0 ? '<div class="par"><span>Lo dio en</span><b>' + esc(nombreMetodo(c.forma_pago)) + '</b></div>' : '') +
        '<div class="par"><span>Queda a deber de esta nota</span><b>' + esc(dinero(queda)) + '</b></div><div class="par"><span>Vence</span><b>' + esc(fechaDMA(hoyMas(Number(cl.dias) || 0))) + '</b></div></div>' +
        '<div class="fila botones"><button type="button" class="btn sec" id="rcNo">Corregir</button><button type="button" class="btn" id="rcSi">Confirmar</button></div>' });
      document.getElementById('rcNo').onclick = function () { cerrarVentana(); };
      document.getElementById('rcSi').onclick = function () { this.disabled = true; cerrarVentana(false, registrar); };
    }

    function registrar() {
      if (yaGuardada()) return;
      ventasHechas.set(c, true);
      var folio = siguienteFolio(c.ubicacion_id);
      var datos = { lineas: JSON.stringify(lineas), ubicacion_id: c.ubicacion_id, cliente_id: cl ? cl.id : '', clase: c.clase, forma: c.forma,
        forma_pago: paga > 0 ? c.forma_pago : '', pagado: c.forma === 'CREDITO' ? paga : '',
        folio: folio, fecha_tel: horaTelefono(), nota: c.nota || '', pedido_id: c.pedido_id || '' };
      if (cl && c.guardar && c.descuento.tipo === 'pct') { datos.guardar_descuento = true; datos.descuento_cliente = c.descuento.pct; }
      if (datos.forma_pago === 'TRANSFERENCIA' && comp.rastreo) datos.rastreo = comp.rastreo;
      if (porAutorizar(c).length && c.aut) {
        if (c.aut.via === 'APP') datos.autorizacion_id = c.aut.id;
        else if (c.aut.via === 'CODIGO') { datos.aut_codigo = c.aut.codigo; datos.aut_bloque = c.aut.bloque; }
        else datos.autorizo_abajo = true;
      }
      var nota = {
        folio: folio || '(folio al enviar)', fecha: fechaLocal(Date.now()), cliente: cl ? cl.nombre : '', rfc: cl ? cl.rfc : '', vendedor: (estado.verComo && estado.verComo.vendedor_id && estado.verComo.nombre) || estado.usuario.nombre,
        renglones: c.lineas.map(function (l) { var p = productoPorId(l.producto_id) || {}; return { nombre: p.nombre || 'Producto', unidad: l.unidad, cantidad: Number(l.cantidad), precio: Number(l.precio), importe: redondo(l.precio * l.cantidad) }; }),
        total: rev.total, forma: c.forma, forma_pago: datos.forma_pago, pagado: redondo(paga + delPedido), vence: c.forma === 'CREDITO' && cl ? hoyMas(Number(cl.dias) || 0) : '', clase: c.clase
      };
      var texto = 'Venta ' + (folio || '') + ' por ' + dinero(rev.total), extra = { total: rev.total, pagado: redondo(paga + delPedido) };
      // v13: con señal, la nota sale al instante y se manda por detrás. A crédito, solo si el saldo del cliente se acaba de actualizar.
      if (folio && !estado.sinSenal && (c.forma === 'CONTADO' || saldoFresco(cl)) && enviarDetras('registrarVenta', datos, texto, extra)) {
        recienHechas.unshift({ envio: datos.envio_id, id: '', folio: folio, fecha: nota.fecha, fecha_tel: datos.fecha_tel, cliente_id: datos.cliente_id, cliente: nota.cliente, rfc: nota.rfc, vendedor: nota.vendedor, clase: c.clase, forma: c.forma, forma_pago: datos.forma_pago,
          total: rev.total, neto: rev.total, pagado: nota.pagado, vence: nota.vence, estado: 'ACTIVA', enviando: true, resumen: nota.renglones });
        return listo('enviando', datos.envio_id);
      }
      enviando(boton, true);
      guardarOEncolar('registrarVenta', datos, texto, 'envio_id', extra).then(function (x) {
        enviando(boton, false);
        if (x.r) {
          anotarFolio(x.r.folio);
          nota.folio = x.r.folio;
          if (x.r.vence) nota.vence = x.r.vence;
          if (x.r.folio_cambiado) avisar('El folio quedó como ' + x.r.folio + '.');
          else avisar('Nota ' + x.r.folio + ' guardada.');
          cargarExistencias(true).catch(function () {}); cargarDatosVentas().catch(function () {});
        } else avisar('Sin señal: la nota se guardó en el teléfono y se envía sola al volver la señal.');
        listo(x.pendiente ? 'pendiente' : '', datos.envio_id);
      }).catch(function (e) {
        ventasHechas.delete(c);
        enviando(boton, false);
        // El folio reservado no se usó: el siguiente vuelve a tomarlo.
        if (folio) { var m = /-(\d+)$/.exec(folio); if (m) escribir('jea_folio:' + folio.replace(/-\d+$/, ''), Number(m[1]) - 1); }
        if (e && e.codigo === 'MINIMO') { c.aut = null; guardarCarrito(); if (op.repintar) op.repintar(); }
        avisarError(e);
      });

      function listo(modo, envio) {
        ventasHechas.set(c, 'nota ' + nota.folio);
        quitarBorrador(c.bor);
        if (cl) cl.ult = [c.clase, c.forma, datos.forma_pago];
        if (datos.forma_pago === 'TRANSFERENCIA') mandarCaptura(envio, comp.imagen);
        estado.comprobante = null;
        if (cl && datos.guardar_descuento) cl.descuento = datos.descuento_cliente;
        if (cl) cl.saldo_ms = 0;
        // v13: lo que no alcanzó para facturar sigue en otra nota, sin factura y con su propio pago.
        var segunda = c.segunda || [], ub = c.ubicacion_id, hubo = segunda.length > 0;
        estado.carrito = carritoNuevo('venta');
        if (hubo) Object.assign(estado.carrito, { ubicacion_id: ub, cliente_id: cl ? cl.id : '', clase: 'NF', forma: 'CONTADO', lineas: segunda, viene_de: nota.folio });
        guardarCarrito();
        mostrarNotaGuardada(nota, cl, modo, op.alTerminar, envio, hubo, op.facil ? op.alOtra : null);
      }
    }
  }

  /** Ventana con la nota recién guardada: enviarla al cliente (un botón), PDF e imprimir. */
  function mostrarNotaGuardada(n, cl, modo, alCerrar, envio, haySegunda, alOtra) {
    var tel = cl && cl.telefono, pendiente = modo === 'pendiente';
    ventana({
      color: 'c-ven', titulo: 'Nota ' + n.folio,
      html: (pendiente ? '<div class="nota-caja">Sin señal: se guardó en el teléfono y se envía sola al volver la señal. Ya puedes mandarla al cliente.</div>' : '') +
        (modo === 'enviando' ? '<div class="sub" id="ntEnviando" data-envio="' + esc(envio) + '">Enviando… ya puedes mandarla o seguir vendiendo.</div>' : '') +
        (haySegunda ? '<div class="nota-caja">Falta la otra nota, sin factura: se abre al cerrar esta.</div>' : '') +
        '<p><strong>Total ' + esc(dinero(n.total)) + '</strong> · ' + esc(n.forma === 'CREDITO' ? 'Crédito' : 'Contado') + (n.cliente ? ' · ' + esc(n.cliente) : ' · Mostrador') + '</p>' +
        botonesNota(n, tel) + '<button type="button" class="btn sec" id="ntOtra">' + (haySegunda ? 'Seguir con la otra nota' : (alOtra ? 'Hacer otra venta' : 'Nueva venta')) + '</button>' + (alOtra && !haySegunda ? '<button type="button" class="btn sec" id="ntInicio">Ir al inicio</button>' : ''),
      alCerrar: alCerrar
    });
    conectarBotonesNota(n, tel);
    document.getElementById('ntOtra').onclick = function () { if (alOtra) alOtra(); cerrarVentana(); };
    if (document.getElementById('ntInicio')) document.getElementById('ntInicio').onclick = function () { cerrarVentana(); };
  }

  // ---------- clientes ----------

  /** Alta o cambio de cliente. Con permiso de crédito, también condición, días, límite y confirmar. */
  /** v15: rutas que ya se usan en los clientes, en orden. */
  function rutasClientes() {
    var v = {};
    (dv().clientes || []).forEach(function (c) { if (c.ruta && !v[normal(c.ruta)]) v[normal(c.ruta)] = c.ruta; });
    return Object.keys(v).sort().map(function (k) { return v[k]; });
  }

  function formCliente(cl, op) {
    op = op || {};
    var credito = puedeP('credito', 'EDITAR');
    // v13: el vendedor corrige teléfono y RFC; lo demás se ve en gris y lo cambia el administrador.
    var soloContacto = !!cl && rolEf() === 'VENDEDOR', gris = soloContacto ? ' readonly class="gris"' : '';
    var conds = (dv().condiciones || []).filter(function (x) { return x.activo === 'SI'; });
    var cuerpo = ventana({
      color: 'c-cli', titulo: cl ? 'Editar cliente' : 'Cliente nuevo',
      html: '<form id="fCli">' +
        (!cl && !credito ? '<p class="sub">Queda como provisional (solo contado) hasta que Dirección confirme su crédito.</p>' : '') +
        '<label for="clNombre">Nombre <span class="obligatorio">*</span></label><input id="clNombre" name="nombre" maxlength="120" required value="' + esc(cl ? cl.nombre : op.nombre || '') + '"' + gris + '>' +
        '<div class="fila"><div><label for="clTel">Teléfono (WhatsApp)</label><input id="clTel" name="telefono" type="tel" inputmode="tel" maxlength="20" value="' + esc(cl ? cl.telefono : '') + '"></div>' +
        '<div><label for="clRfc">RFC (opcional)</label><input id="clRfc" name="rfc" maxlength="13" autocapitalize="characters" value="' + esc(cl ? cl.rfc : '') + '"></div></div>' +
        '<p class="sub">Sin RFC, se factura a público en general.</p>' +
        '<label for="clRuta">Ruta</label><input id="clRuta" name="ruta" maxlength="40" list="dlRutas" autocomplete="off" placeholder="Ej. Centro" value="' + esc(cl ? cl.ruta || '' : '') + '"><datalist id="dlRutas">' + rutasClientes().map(function (x) { return '<option value="' + esc(x) + '">'; }).join('') + '</datalist>' +
        '<label for="clUbi">Ubicación</label><input id="clUbi" name="ubicacion" maxlength="200" placeholder="Dirección o referencia" value="' + esc(cl ? cl.ubicacion || '' : '') + '">' +
        '<label for="clDesc">Descuento guardado (%)</label><input id="clDesc" name="descuento" type="number" min="0" max="100" step="0.5" inputmode="decimal" value="' + esc(cl ? cl.descuento || 0 : 0) + '"' + gris + '>' +
        (cl && !credito ? '<div class="fila"><div><label for="clDiasG">Días de crédito</label><input id="clDiasG" class="gris" readonly value="' + esc(cl.dias || 0) + '"></div><div><label for="clLimG">Límite de crédito</label><input id="clLimG" class="gris" readonly value="' + esc(Number(cl.limite) > 0 ? dinero(cl.limite) : 'Sin límite') + '"></div></div><p class="sub">Lo que está en gris lo cambia Dirección.</p>' : '') +
        (credito ? '<details class="sub-panel" open><summary>Crédito</summary>' +
          '<label for="clCond">Condición</label><select id="clCond" name="condicion_id">' + opciones(conds.map(function (x) { return { valor: x.id, texto: x.nombre }; }), cl ? cl.condicion_id : (conds[0] || {}).id, '') + '</select>' +
          '<div class="fila"><div><label for="clDias">Días de crédito</label><input id="clDias" name="dias_credito" type="number" min="0" max="365" step="1" inputmode="numeric" value="' + esc(cl ? cl.dias : '') + '"></div>' +
          '<div><label for="clLim">Límite ($, 0 = sin límite)</label><input id="clLim" name="limite" type="number" min="0" step="1" inputmode="decimal" value="' + esc(cl ? cl.limite : '') + '"></div></div>' +
          '<label class="casilla"><input type="checkbox" id="clVencido"' + (cl && cl.vencido_ok === 'SI' ? ' checked' : '') + '> Permitir crédito aunque tenga adeudo vencido</label>' +
          (!cl || cl.estado === 'PROVISIONAL' ? '<label class="casilla"><input type="checkbox" id="clConfirmar" checked> Confirmar crédito</label>' : '') +
          '</details>' : '') +
        '<div class="fila botones"><button type="button" class="btn sec" id="clCancelar">Cancelar</button><button type="submit" class="btn">Guardar</button></div></form>',
      hayCambios: function () { return !!document.getElementById('clNombre').value.trim() && !cl; }
    });
    var f = cuerpo.querySelector('#fCli');
    var cond = document.getElementById('clCond');
    if (cond) cond.onchange = function () {
      var x = condicionPorId(cond.value);
      if (x) { document.getElementById('clDias').value = x.dias; document.getElementById('clLim').value = x.limite; }
    };
    if (cond && !cl) cond.onchange();
    document.getElementById('clCancelar').onclick = function () { pedirCerrar(false); };
    f.onsubmit = function (ev) {
      ev.preventDefault();
      var d = formulario('fCli');
      if (!d.nombre.trim()) return avisar('Escribe el nombre.', true);
      var tel = d.telefono.replace(/\D/g, '');
      if (tel && !/^(52)?\d{10}$/.test(tel)) return avisar('El teléfono debe tener 10 dígitos.', true);
      if (cl) { d.id = cl.id; d.base_actualizado = cl.actualizado; if (soloContacto) delete d.descuento; }
      if (credito) {
        d.vencido_ok = document.getElementById('clVencido').checked ? 'SI' : 'NO';
        var conf = document.getElementById('clConfirmar');
        if (conf && conf.checked) d.confirmar = 'SI';
      }
      var b = f.querySelector('button[type=submit]'); enviando(b, true);
      function listo(guardado, pendiente) {
        var lista = dv().clientes || (estado.dv.clientes = []);
        var i = -1;
        lista.forEach(function (x, k) { if (x.id === guardado.id) i = k; });
        if (i >= 0) Object.assign(lista[i], guardado); else lista.push(guardado);
        lista.sort(function (a, b) { return a.nombre.localeCompare(b.nombre); });
        indiceClientes.lista = null;
        if (!pendiente) cargarDatosVentas().catch(function () {}); // también en la copia del teléfono
        avisar(pendiente ? 'Sin señal: el cliente se guardó en el teléfono y se envía solo.' : 'Cliente guardado.');
        cerrarVentana(false, function () { if (op.alGuardar) op.alGuardar(guardado); });
      }
      if (cl) {
        return llamar('guardarCliente', d).then(function (r) { listo(r); }).catch(function (e) {
          enviando(b, false);
          if (e && e.codigo === 'CONFLICTO' && e.actual && e.actual.id && e.actual.id !== cl.id) { d.forzar = true; return llamar('guardarCliente', d).then(function (r) { listo(r); }, avisarError); }
          avisarError(e);
        });
      }
      // Nuevo: sin señal también; el teléfono propone el id para poder venderle de inmediato.
      d.id_propuesto = 'CL-' + nuevoClienteId().slice(2);
      guardarOEncolar('guardarCliente', d, 'Cliente nuevo', 'envio_id').then(function (x) {
        if (x.r) return listo(x.r);
        listo({ id: d.id_propuesto, nombre: d.nombre.trim(), rfc: (d.rfc || '').toUpperCase(), telefono: tel.slice(-10), ruta: d.ruta.trim(), ubicacion: d.ubicacion.trim(), estado: credito && d.confirmar ? 'CONFIRMADO' : 'PROVISIONAL',
          dias: credito ? Number(d.dias_credito) || 0 : 0, limite: credito ? Number(d.limite) || 0 : 0, descuento: Number(d.descuento) || 0, vencido_ok: 'NO', activo: 'SI', saldo: 0, vencido: 0 }, true);
      }).catch(function (e) {
        enviando(b, false);
        if (e && e.codigo === 'CONFLICTO' && e.actual) {
          var caja = document.getElementById('clNombre').parentNode;
          var aviso = document.getElementById('clYaExiste') || document.createElement('div');
          aviso.id = 'clYaExiste'; aviso.className = 'conflicto';
          aviso.innerHTML = esc(e.message) + ' <button type="button" class="btn-chico" id="clUsarExistente">Usar ese</button><button type="button" class="btn-chico" id="clCrearIgual">Crear otro igual</button>';
          caja.insertBefore(aviso, document.getElementById('clNombre').nextSibling);
          document.getElementById('clUsarExistente').onclick = function () { cerrarVentana(false, function () { if (op.alGuardar) op.alGuardar(clientePorId(e.actual.id) || e.actual); }); };
          document.getElementById('clCrearIgual').onclick = function () { d.forzar = true; enviando(b, true); llamar('guardarCliente', d).then(function (r) { listo(r); }, function (e2) { enviando(b, false); avisarError(e2); }); };
          return;
        }
        avisarError(e);
      });
    };
    document.getElementById(op.enfocar || (soloContacto ? 'clTel' : 'clNombre')).focus();
  }

  /** v17: pantalla que se dibuja con los clientes (primero lo guardado en el teléfono; se actualiza en cuanto responde el servidor). */
  function conClientes(titulo, dibujar) {
    var gen = estado.gen;
    $vista.innerHTML = '<h2>' + titulo + '</h2><div id="veEstado" class="sub estado-datos" role="status"></div><div id="vePend"></div><div id="veCuerpo"><p>Cargando…</p></div>';
    var caja = document.getElementById('veCuerpo'), est = document.getElementById('veEstado');
    pintarPendientes(document.getElementById('vePend'));
    if (!estado.dv) usarGuardado();
    var hecho = !!estado.dv;
    if (hecho) { dibujar(caja, gen); est.textContent = 'Actualizando…'; }
    cargarDatosVentas().then(function () {
      if (!vigente(gen)) return;
      est.textContent = estado.sinSenal ? 'Sin señal: datos guardados en el teléfono.' : '';
      if (!hecho) dibujar(caja, gen); else if (!ventanaActual && estado.repintar) estado.repintar();
      adelantarCuentas();
    }, function (e) {
      if (!vigente(gen)) return;
      est.textContent = '';
      if (hecho) return avisarError(e);
      caja.innerHTML = '<p class="error-txt">' + esc(errorTexto(e)) + '</p><button type="button" class="btn sec" id="veOtraVez">Intentar otra vez</button>';
      document.getElementById('veOtraVez').onclick = function () { mostrar(history.state); };
    });
    enviarPendientes();
  }
  function vistaClientes(st) {
    if (!puedeP('clientes', 'VER')) { $vista.innerHTML = '<h2>Clientes</h2><div class="panel"><p>Tu perfil no puede ver clientes.</p></div>'; return; }
    conClientes('Clientes', function (caja, gen) { apClientes(caja, gen, st); });
  }

  /** v17: quién debe, cuánto y desde cuándo. Aquí van los importes; la lista de Clientes es el directorio. */
  function vistaCobranza(st) {
    var ver = puedeP('cuentas', 'VER'), cobrar = puedeP('cobrar', 'EDITAR');
    if (!ver && !cobrar) { $vista.innerHTML = '<h2>Cobranza</h2><div class="panel"><p>Tu perfil no puede ver lo que deben los clientes.</p></div>'; return; }
    conClientes('Cobranza', function (caja, gen) {
      caja.innerHTML = '<div class="panel">' + (ver ? '<div class="cifras" id="cbCifras"></div>' : '') + '<input id="cbBus" type="search" autocomplete="off" placeholder="Buscar cliente" aria-label="Buscar cliente" value="' + esc(st.qc || '') + '">' +
        (ver ? '<div class="seg" id="cbFiltro" role="group" aria-label="Qué clientes ver">' + [['', 'Todos'], ['vencido', 'Vencidos']].map(function (x) { return '<button type="button" class="chip' + ((st.f || '') === x[0] ? ' activo' : '') + '" data-f="' + x[0] + '" aria-pressed="' + ((st.f || '') === x[0]) + '">' + x[1] + '</button>'; }).join('') + '</div>' : '') +
        '</div><ul class="lista tarjetas" id="cbLista"></ul><div id="cbMas"></div>';
      function pintar() {
        if (!vigente(gen) || !document.getElementById('cbLista')) return;
        var todos = (dv().clientes || []).map(function (c) { return { c: c, s: saldoCliente(c) }; }), deben = todos.filter(function (x) { return x.s.saldo > 0.005; });
        if (ver) document.getElementById('cbCifras').innerHTML = [['Por cobrar', dinero(redondo(deben.reduce(function (t, x) { return t + x.s.saldo; }, 0)))], ['Ya vencido', dinero(redondo(deben.reduce(function (t, x) { return t + Math.max(0, x.s.vencido || 0); }, 0)))]]
          .map(function (x) { return '<div><span>' + x[0] + '</span><b>' + esc(x[1]) + '</b></div>'; }).join('');
        var q = document.getElementById('cbBus').value.trim(), son = q ? clientesQue(q).map(function (c) { return { c: c, s: saldoCliente(c) }; }) : (ver ? deben : todos);
        if (ver) son = son.filter(function (x) { return x.s.saldo > 0.005 && (st.f !== 'vencido' || x.s.vencido > 0.005); });
        if (!q) son.sort(function (a, b) { return (b.s.vencido || 0) - (a.s.vencido || 0) || (b.s.saldo || 0) - (a.s.saldo || 0) || a.c.nombre.localeCompare(b.c.nombre); });
        listaPorBloques(document.getElementById('cbLista'), document.getElementById('cbMas'), son, function (x) {
          return '<li data-cob="' + esc(x.c.id) + '"><div class="con-sello"><span class="sello redondo" aria-hidden="true">' + esc(iniciales(x.c.nombre)) + '</span><div><strong>' + esc(x.c.nombre) + '</strong>' +
            (ver ? '<div class="cant"><span>Debe <b>' + esc(dinero(x.s.saldo)) + '</b></span>' + (x.s.vencido > 0.005 ? '<span class="etq pronto">Vencido <b>' + esc(dinero(x.s.vencido)) + '</b></span>' : '') + '</div>' : '') + '</div></div>' +
            '<div class="acciones">' + (cobrar ? '<button type="button" class="btn-chico lleno" data-cobrar="' + esc(x.c.id) + '">Cobrar</button>' : '') + (ver ? '<button type="button" class="btn-chico" data-cuenta="' + esc(x.c.id) + '">Estado de cuenta</button>' : '') + '</div></li>';
        }, q ? 'Nadie con ese nombre' + (ver ? ' debe algo.' : '.') : (st.f === 'vencido' ? 'Nadie tiene adeudo vencido.' : 'Nadie debe por ahora.'), function () {
          Array.prototype.forEach.call(document.querySelectorAll('#cbLista [data-cobrar]'), function (b) { b.onclick = function () { ventanaCobrar(clientePorId(b.dataset.cobrar), pintar); }; });
          Array.prototype.forEach.call(document.querySelectorAll('#cbLista [data-cuenta]'), function (b) { b.onclick = function () { fichaCliente(b.dataset.cuenta, gen, pintar); }; });
        });
      }
      estado.repintar = pintar;
      document.getElementById('cbBus').oninput = function () { recordar({ qc: this.value }); pintar(); };
      Array.prototype.forEach.call(caja.querySelectorAll('[data-f]'), function (b) {
        b.onclick = function () {
          st.f = b.dataset.f; recordar({ f: st.f });
          Array.prototype.forEach.call(caja.querySelectorAll('[data-f]'), function (x) { x.classList.toggle('activo', x === b); x.setAttribute('aria-pressed', x === b); });
          pintar();
        };
      });
      pintar();
    });
  }

  // ---------- v17: Proveedores y lo que se les debe ----------
  //
  // Las facturas llegan solas desde Entradas. Los pagos solo se anotan: la app no mueve dinero.
  // Los importes no se guardan en el teléfono (EN_MEMORIA).

  function vistaProveedores(st) {
    var gen = estado.gen, ultimo = null;
    if (!puedeP('proveedores', 'VER')) { $vista.innerHTML = '<h2>Proveedores</h2><div class="panel"><p>Tu perfil no puede ver lo que se debe a proveedores.</p></div>'; return; }
    $vista.innerHTML = '<h2>Proveedores</h2><div class="panel"><div class="cifras" id="pvCifras"></div><input id="pvBus" type="search" autocomplete="off" placeholder="Buscar proveedor" aria-label="Buscar proveedor" value="' + esc(st.q || '') + '">' +
      '<div class="seg" id="pvFiltro" role="group" aria-label="Qué proveedores ver">' + [['', 'Por pagar'], ['vencido', 'Vencidos'], ['todos', 'Todos']].map(function (x) { return '<button type="button" class="chip' + ((st.f || '') === x[0] ? ' activo' : '') + '" data-f="' + x[0] + '" aria-pressed="' + ((st.f || '') === x[0]) + '">' + x[1] + '</button>'; }).join('') + '</div>' +
      '<div class="acciones">' + (esDir() ? '<button type="button" class="btn-chico" id="ajProvNuevo">+ Proveedor nuevo</button>' : '') + (puedeP('pedir_proveedor', 'EDITAR') ? '<button type="button" class="btn-chico" id="pvPedir">Pedir a proveedor</button>' : '') + '</div></div><ul class="lista tarjetas" id="pvLista"><li>Cargando…</li></ul>';
    function pintar(r) {
      if (!vigente(gen) || !r) return;
      ultimo = r;
      document.getElementById('pvCifras').innerHTML = [['Por pagar', r.total.saldo], ['Ya vencido', r.total.vencido], ['Vence en 7 días', r.total.semana]].concat(r.total.retenidas ? [['Detenido por diferencias', r.total.retenido]] : [])
        .map(function (x) { return '<div><span>' + x[0] + '</span><b>' + esc(dinero(x[1])) + '</b></div>'; }).join('');
      var q = normal(document.getElementById('pvBus').value), l = r.proveedores.filter(function (p) {
        if (q) return normal(p.nombre).indexOf(q) >= 0 || normal(p.rfc).indexOf(q) >= 0;
        return st.f === 'todos' || (st.f === 'vencido' ? p.vencido > 0.005 : p.saldo > 0.005 || p.retenidas);
      });
      document.getElementById('pvLista').innerHTML = l.map(function (p) {
        return '<li class="clic" data-prov="' + esc(p.id) + '"><div class="mov-cab"><strong>' + esc(p.nombre) + (p.activo === 'NO' ? ' <span class="etq">Inactivo</span>' : '') + '</strong><b>' + esc(dinero(p.saldo)) + '</b></div>' +
          '<div class="sub">' + [p.n ? cuantas(p.n, 'factura') + ' por pagar' : 'nada por pagar', p.proximo && !(p.vencido > 0.005) ? 'vence ' + fechaDMA(p.proximo) : '', 'le pide ' + (p.pide || 'Dirección')].filter(Boolean).map(esc).join(' · ') + '</div>' +
          (p.vencido > 0.005 ? '<span class="etq pronto">Vencido ' + esc(dinero(p.vencido)) + '</span> ' : '') + (p.retenidas ? '<span class="etq">' + esc(cuantas(p.retenidas, 'factura')) + (p.retenidas === 1 ? ' detenida' : ' detenidas') + '</span>' : '') + '</li>';
      }).join('') || '<li class="sub">' + (q ? 'Ninguno con ese nombre.' : (st.f === 'vencido' ? 'Nada vencido.' : (r.proveedores.length ? 'No se debe nada por ahora. En "Todos" están los proveedores.' : 'Todavía no hay proveedores. Se dan de alta solos con su primera factura.'))) + '</li>';
      Array.prototype.forEach.call(document.querySelectorAll('#pvLista [data-prov]'), function (li) { li.onclick = function () { fichaProveedor(li.dataset.prov, (r.proveedores.filter(function (p) { return p.id === li.dataset.prov; })[0] || {}).nombre, cargar); }; });
    }
    function cargar() { return alInstante('cuentasProveedores', {}, cajaDe('pvLista', gen), pintar, function (e) { if (vigente(gen)) document.getElementById('pvLista').innerHTML = '<li class="error-txt">' + esc(errorTexto(e)) + '</li>'; }); }
    estado.repintar = function () { if (!ventanaActual) cargar(); };
    document.getElementById('pvBus').oninput = function () { recordar({ q: this.value }); pintar(ultimo); };
    Array.prototype.forEach.call(document.querySelectorAll('#pvFiltro [data-f]'), function (b) {
      b.onclick = function () {
        st.f = b.dataset.f; recordar({ f: st.f });
        Array.prototype.forEach.call(document.querySelectorAll('#pvFiltro [data-f]'), function (x) { x.classList.toggle('activo', x === b); x.setAttribute('aria-pressed', x === b); });
        pintar(ultimo);
      };
    });
    if (document.getElementById('ajProvNuevo')) document.getElementById('ajProvNuevo').onclick = function () { formProveedor(null, cargar); };
    if (document.getElementById('pvPedir')) document.getElementById('pvPedir').onclick = function () { abrir({ p: 'pedidosprov' }); };
    cargar();
  }

  /** Lo que se le debe a un proveedor: facturas, pagos y sus datos. */
  function fichaProveedor(id, nombre, alCambiar) {
    var cuerpo = ventana({ color: 'c-pro', titulo: nombre || 'Proveedor', html: '<div id="pvCuenta"><p>Cargando…</p></div>' }), paga = puedeP('proveedores', 'EDITAR');
    alInstante('cuentaProveedor', { proveedor_id: id }, function () { return cuerpo.isConnected ? document.getElementById('pvCuenta') : null; }, function (r) {
      var p = r.proveedor, pend = r.facturas.filter(function (f) { return f.estado !== 'PAGADA'; }), ya = r.facturas.filter(function (f) { return f.estado === 'PAGADA'; });
      function volver() { fichaProveedor(id, p.nombre, alCambiar); if (alCambiar) alCambiar(); }
      function factura(f) {
        var vencida = f.estado === 'POR_PAGAR' && f.vence && f.vence < r.hoy;
        return '<li' + (f.entrada_id ? ' class="clic" data-entrada="' + esc(f.entrada_id) + '"' : '') + '><div class="mov-cab"><strong>Factura ' + esc(f.folio || 's/folio') + '</strong><b>' + esc(dinero(f.estado === 'PAGADA' ? f.importe : f.pendiente)) + '</b></div><div class="sub">' + esc(fechaDMA(f.fecha)) +
          (f.estado === 'POR_PAGAR' && f.pendiente < f.importe - 0.005 ? ' · de ' + esc(dinero(f.importe)) : '') + (f.estado === 'PAGADA' ? ' · pagada' : (f.vence ? ' · ' + (vencida ? '<span class="error-txt">venció el ' + esc(fechaDMA(f.vence)) + '</span>' : 'vence el ' + esc(fechaDMA(f.vence))) : '')) + '</div>' +
          (f.estado === 'RETENIDA' ? '<div class="error-txt">Detenida: lo que llegó no cuadra con la factura. Se resuelve en Revisar.</div>' : '') + '</li>';
      }
      document.getElementById('pvCuenta').innerHTML = '<div class="dato-fijo"><div class="sub">' + [p.rfc ? 'RFC ' + esc(p.rfc) : 'sin RFC', p.dias_credito ? esc(p.dias_credito) + ' días de crédito' : 'de contado', 'le pide ' + esc(p.pide || 'Dirección')].join(' · ') + '</div>' + (esDir() ? lapiz('pvEditar', 'Cambiar datos del proveedor') : '') + '</div>' +
        '<div class="cifras">' + [['Por pagar', r.saldo], ['Ya vencido', r.vencido]].map(function (x) { return '<div><span>' + x[0] + '</span><b>' + esc(dinero(x[1])) + '</b></div>'; }).join('') + '</div>' +
        (paga && r.saldo > 0.005 ? '<button type="button" class="btn" id="pvPagar" data-fresco="1">Anotar un pago</button>' : '') +
        '<h3>Facturas por pagar</h3><ul class="lista">' + (pend.map(factura).join('') || '<li class="sub">Nada por pagar.</li>') + '</ul>' +
        (ya.length ? '<details><summary>Facturas pagadas (' + ya.length + ')</summary><ul class="lista">' + ya.map(factura).join('') + '</ul></details>' : '') +
        (r.pagos.length ? '<h3>Pagos</h3><ul class="lista">' + r.pagos.map(function (x) {
          return '<li><div class="mov-cab"><strong>' + esc(x.folio || 'Pago') + (x.cancelado ? ' <span class="etq">Cancelado</span>' : '') + '</strong><b>' + esc(dinero(x.importe)) + '</b></div><div class="sub">' + [fechaDMA(x.fecha), nombreMetodo(x.forma_pago), x.facturas.length ? 'factura ' + x.facturas.join(', ') : '', x.usuario, x.nota].filter(Boolean).map(esc).join(' · ') + '</div>' +
            (paga && x.recibo && !x.cancelado ? '<div class="acciones"><button type="button" class="btn-chico" data-fresco="1" data-quitar-pago="' + esc(x.recibo) + '">Se anotó por error</button></div>' : '') + '</li>';
        }).join('') + '</ul>' : '');
      var b;
      if ((b = document.getElementById('pvEditar'))) b.onclick = function () { cerrarVentana(false, function () { formProveedor(p, volver); }); };
      if ((b = document.getElementById('pvPagar'))) b.onclick = function () { cerrarVentana(false, function () { ventanaPagarProveedor(r, volver); }); };
      Array.prototype.forEach.call(cuerpo.querySelectorAll('[data-quitar-pago]'), function (x) {
        x.onclick = function () {
          var recibo = x.dataset.quitarPago;
          cerrarVentana(false, function () {
            ventana({ color: 'c-pro', titulo: '¿Quitar el pago ' + recibo + '?', html: '<p>La deuda vuelve a salir por pagar. El pago se queda en la lista, marcado como cancelado.</p><div class="fila botones"><button type="button" class="btn sec" id="qpNo">No</button><button type="button" class="btn peligro" id="qpSi">Sí, quitarlo</button></div>' });
            document.getElementById('qpNo').onclick = function () { cerrarVentana(false, volver); };
            document.getElementById('qpSi').onclick = function () {
              var bt = this; enviando(bt, true);
              llamar('cancelarPagoProveedor', { recibo: recibo }).then(function () { avisar('Pago cancelado.'); cerrarVentana(false, volver); }, function (e) { enviando(bt, false); avisarError(e); });
            };
          });
        };
      });
      Array.prototype.forEach.call(cuerpo.querySelectorAll('[data-entrada]'), function (li) { li.onclick = function () { cerrarVentana(false, function () { detalleEntrada(li.dataset.entrada); }); }; });
    }, function (e) { var x = document.getElementById('pvCuenta'); if (x) x.innerHTML = '<p class="error-txt">' + esc(errorTexto(e)) + '</p>'; });
  }

  /** Alta o cambio de un proveedor. */
  function formProveedor(p, listo) {
    llamar('listarUsuarios').then(function (us) {
      var vs = us.filter(function (u) { return u.rol === 'VENDEDOR' && u.activo === 'SI'; }).map(function (u) { return { valor: u.id, texto: u.nombre }; });
      var cuerpo = ventana({ color: 'c-pro', titulo: p ? p.nombre : 'Proveedor nuevo', html: '<form id="fProv">' + (p ? '' : '<label for="pvNombre">Nombre</label><input id="pvNombre" maxlength="200" required>') +
        '<label for="pvDias">Días de crédito que da</label><input id="pvDias" type="number" min="0" max="365" step="1" inputmode="numeric" value="' + esc(p ? p.dias_credito || 0 : 0) + '"><p class="sub">De aquí sale cuándo vence cada factura nueva. 0 = de contado.</p>' +
        '<label for="pvPide">¿Quién le pide?</label><select id="pvPide">' + opciones(vs, p ? p.pide_id : '', 'Dirección') + '</select><p class="sub">El vendedor solo ve y pide a los proveedores que tiene aquí.</p>' + (p ? '<label for="pvAct">Activo</label><select id="pvAct">' + opciones([{ valor: 'SI', texto: 'Sí' }, { valor: 'NO', texto: 'No' }], p.activo) + '</select>' : '') +
        '<div class="fila botones"><button type="button" class="btn sec" id="pvNo">Cancelar</button><button type="submit" class="btn">Guardar</button></div></form>' });
      document.getElementById('pvNo').onclick = function () { cerrarVentana(); };
      cuerpo.querySelector('#fProv').onsubmit = function (ev) {
        ev.preventDefault();
        var b = this.querySelector('button[type=submit]'), d = { pide_id: document.getElementById('pvPide').value, dias_credito: Number(document.getElementById('pvDias').value) || 0 };
        if (p) { d.id = p.id; d.activo = document.getElementById('pvAct').value; } else d.nombre = document.getElementById('pvNombre').value.trim();
        enviando(b, true);
        llamar('guardarProveedor', d).then(function () { avisar('Guardado.'); cerrarVentana(false, listo); }, function (e) { enviando(b, false); avisarError(e); });
      };
    }, avisarError);
  }

  /** Anota un pago ya hecho. Con una sola factura pendiente sale palomeada; el importe siempre se escribe. */
  function ventanaPagarProveedor(r, listo) {
    var pend = r.facturas.filter(function (f) { return f.estado === 'POR_PAGAR'; }), elegidas = pend.length === 1 ? [pend[0].id] : [], formas = dv().formas_pago || [], envio = nuevoClienteId();
    var cuerpo = ventana({ color: 'c-pro', titulo: 'Pago a ' + r.proveedor.nombre, html: '<form id="fPagoP"><p class="sub">Aquí solo se anota: el pago lo haces tú como siempre. Se le deben ' + esc(dinero(r.saldo)) + '.</p>' +
      '<label>¿Qué facturas se pagaron?</label><ul class="cob-notas">' + pend.map(function (f) {
        return '<li' + (elegidas.length ? ' class="marcada"' : '') + '><input type="checkbox" id="pf' + esc(f.id) + '" data-fac="' + esc(f.id) + '"' + (elegidas.length ? ' checked' : '') + '><label class="cob-txt" for="pf' + esc(f.id) + '"><strong>Factura ' + esc(f.folio || 's/folio') + '</strong> · se deben <b>' + esc(dinero(f.pendiente)) + '</b><div class="sub">' + (f.vence ? 'vence el ' + esc(fechaDMA(f.vence)) : esc(fechaDMA(f.fecha))) + '</div></label></li>';
      }).join('') + '</ul>' + (pend.length > 1 ? '<p class="sub">Sin palomear ninguna, va a la que vence antes.</p>' : '') +
      '<label for="ppImp">Importe</label><div class="con-boton"><input id="ppImp" type="number" min="0.01" step="0.01" inputmode="decimal" required placeholder="Cuánto se pagó"><button type="button" class="btn-chico" id="ppTodo">Todo</button></div>' +
      '<label>¿Cómo se pagó?</label><div class="seg varios" id="ppForma">' + formas.map(function (f) { return '<button type="button" class="chip" data-fp="' + esc(f) + '">' + esc(nombreMetodo(f)) + '</button>'; }).join('') + '</div>' +
      '<label for="ppFecha">Fecha del pago</label><input id="ppFecha" type="date" max="' + hoyMas(0) + '" value="' + hoyMas(0) + '"><label for="ppNota">Nota (opcional)</label><input id="ppNota" maxlength="200">' +
      '<div class="fila botones"><button type="button" class="btn sec" id="ppNo">Cancelar</button><button type="submit" class="btn">Anotar pago</button></div></form>' });
    var forma = formas.length === 1 ? formas[0] : '';
    function deben() { return redondo(pend.filter(function (f) { return !elegidas.length || elegidas.indexOf(f.id) >= 0; }).reduce(function (t, f) { return t + f.pendiente; }, 0)); }
    function marcar() { Array.prototype.forEach.call(cuerpo.querySelectorAll('[data-fp]'), function (x) { x.classList.toggle('activo', x.dataset.fp === forma); x.setAttribute('aria-pressed', x.dataset.fp === forma); }); }
    marcar();
    Array.prototype.forEach.call(cuerpo.querySelectorAll('[data-fp]'), function (x) { x.onclick = function () { forma = x.dataset.fp; marcar(); }; });
    Array.prototype.forEach.call(cuerpo.querySelectorAll('[data-fac]'), function (x) { x.onchange = function () { elegidas = elegidas.filter(function (y) { return y !== x.dataset.fac; }); if (x.checked) elegidas.push(x.dataset.fac); x.parentNode.classList.toggle('marcada', x.checked); }; });
    document.getElementById('ppTodo').onclick = function () { document.getElementById('ppImp').value = deben(); };
    document.getElementById('ppNo').onclick = function () { cerrarVentana(false, listo); };
    cuerpo.querySelector('#fPagoP').onsubmit = function (ev) {
      ev.preventDefault();
      var n = redondo(document.getElementById('ppImp').value), b = this.querySelector('button[type=submit]');
      if (!(n > 0)) return avisar('Escribe cuánto se pagó.', true);
      if (n > deben() + 0.005) return avisar((elegidas.length ? 'Lo que elegiste suma ' : 'Se le deben ') + dinero(deben()) + '. Revisa el importe.', true);
      if (!forma) return avisar('Elige cómo se pagó.', true);
      enviando(b, true);
      llamar('pagarProveedor', { proveedor_id: r.proveedor.id, importe: n, forma_pago: forma, facturas: elegidas.join(','), fecha: document.getElementById('ppFecha').value, nota: document.getElementById('ppNota').value.trim(), envio_id: envio })
        .then(function (x) { avisar('Pago ' + x.recibo + ' anotado.'); cerrarVentana(false, listo); }, function (e) { enviando(b, false); avisarError(e); });
    };
  }

  function apClientes(caja, gen, st) {
    var editar = puedeP('clientes', 'EDITAR'), rutas = rutasClientes();
    caja.innerHTML = '<div class="panel"><input id="clBus" type="search" autocomplete="off" placeholder="Buscar cliente" aria-label="Buscar cliente" value="' + esc(st.qc || '') + '">' +
      (rutas.length ? '<label for="clFRuta">Ruta</label><select id="clFRuta">' + opciones(rutas.map(function (x) { return { valor: normal(x), texto: x }; }).concat([{ valor: '-', texto: 'Sin ruta' }]), st.ruta || '', 'Todas las rutas') + '</select>' : '') +
      '<div class="acciones">' + (editar ? '<button type="button" class="btn-chico" id="clNuevo">+ Cliente nuevo</button>' : '') +
      (puedeP('credito', 'EDITAR') ? '<button type="button" class="btn-chico" id="clConds">Condiciones de crédito</button>' : '') +
      '<button type="button" class="btn-chico" id="clProv">' + (st.prov ? 'Ver todos' : 'Solo provisionales') + '</button></div></div>' +
      '<ul class="lista tarjetas" id="clLista"></ul><div id="clMas"></div>';
    function pintar() {
      if (!vigente(gen)) return;
      var lista = clientesQue(document.getElementById('clBus').value).filter(function (c) { return (!st.prov || c.estado === 'PROVISIONAL') && (!st.ruta || (st.ruta === '-' ? !c.ruta : normal(c.ruta) === st.ruta)); });
      listaPorBloques(document.getElementById('clLista'), document.getElementById('clMas'), lista, function (c) {
        var s = saldoCliente(c);
        return '<li class="clic" data-cli="' + esc(c.id) + '"><div class="con-sello"><span class="sello redondo" aria-hidden="true">' + esc(iniciales(c.nombre)) + '</span><div><strong>' + esc(c.nombre) + '</strong>' + (c.estado === 'PROVISIONAL' ? ' <span class="etq pronto">Provisional</span>' : '') +
          (c.activo === 'NO' ? ' <span class="etq">Inactivo</span>' : '') + '<div class="sub">' + esc(textoCredito(c)) + (c.telefono ? ' · ' + esc(c.telefono) : '') + (c.ruta ? ' · Ruta ' + esc(c.ruta) : '') + '</div>' +
          (c.saldo === undefined ? '' : (s.vencido > 0.005 ? '<span class="etq pronto">Tiene adeudo vencido</span>' : (s.saldo > 0.005 ? '<span class="etq">Tiene adeudo</span>' : ''))) + '</div></div></li>';
      }, 'No hay clientes con ese filtro.', function () {
        Array.prototype.forEach.call(document.querySelectorAll('#clLista li[data-cli]'), function (li) {
          if (!li.onclick) li.onclick = function () { fichaCliente(li.dataset.cli, gen, function () { pintar(); }); };
        });
      });
    }
    estado.repintar = pintar;
    document.getElementById('clBus').oninput = function () { recordar({ qc: this.value }); pintar(); };
    if (document.getElementById('clFRuta')) document.getElementById('clFRuta').onchange = function () { st.ruta = this.value; recordar({ ruta: st.ruta }); pintar(); };
    document.getElementById('clProv').onclick = function () { st.prov = !st.prov; recordar({ prov: st.prov }); apClientes(caja, gen, st); };
    var b;
    if ((b = document.getElementById('clNuevo'))) b.onclick = function () { formCliente(null, { alGuardar: function () { pintar(); } }); };
    if ((b = document.getElementById('clConds'))) b.onclick = ventanaCondiciones;
    pintar();
  }

  /** Ficha del cliente: datos, estado de cuenta y botones (enviar estado de cuenta, cobrar, vender, editar). */
  function fichaCliente(id, gen, alCambiar) {
    var c = clientePorId(id);
    if (!c) return;
    var verCuenta = puedeP('cuentas', 'VER');
    var cuerpo = ventana({
      color: 'c-cli', titulo: c.nombre,
      html: (puedeP('clientes', 'EDITAR') ? '<div class="lapiz-der">' + lapiz('fcEditar', 'Editar datos del cliente') + '</div>' : '') + '<div class="sub">' + esc(textoCredito(c)) + (c.rfc ? ' · RFC ' + esc(c.rfc) : ' · sin RFC') + (c.telefono ? ' · tel. ' + esc(c.telefono) : ' · sin teléfono') +
        (c.descuento ? ' · descuento ' + esc(c.descuento) + ' %' : '') + '</div>' +
        (c.ruta || c.ubicacion ? '<div class="sub">' + [c.ruta ? 'Ruta: <b>' + esc(c.ruta) + '</b>' : '', c.ubicacion ? esc(c.ubicacion) : ''].filter(Boolean).join(' · ') + '</div>' : '') +
        '<div id="fcCuenta">' + (verCuenta ? '<p>Cargando estado de cuenta…</p>' : '') + '</div>' +
        '<div class="acciones">' +
        (puedeP('ventas', 'EDITAR') ? '<button type="button" class="btn-chico" id="fcVender">Vender</button>' : '') +
        (puedeP('cobrar', 'EDITAR') ? '<button type="button" class="btn-chico" id="fcCobrar">Cobrar</button>' : '') +
        '</div>'
    });
    var b;
    if ((b = document.getElementById('fcVender'))) b.onclick = function () {
      var car = carrito(), deOtro = car.lineas.length && car.cliente_id && car.cliente_id !== c.id;
      if (deOtro) {
        // v17: la venta a medias del otro cliente no estorba: se queda como borrador.
        if (!guardarBorradorVenta(car)) return avisar('Ya hay una venta en curso con otro cliente y no se pudo guardar como borrador.', true);
        ponerCarrito(car = carritoNuevo('venta'));
      }
      car.modo = car.modo || 'venta';
      if (car.cliente_id !== c.id) ponerCliente(car, c.id);
      guardarCarrito();
      cerrarVentana(false, function () { ir(esFacil() ? { p: 'fventa', paso: 'factura' } : 'vender'); if (deOtro) avisar('La venta que tenías a medias quedó en Borradores.'); });
    };
    if ((b = document.getElementById('fcCobrar'))) b.onclick = function () { cerrarVentana(false, function () { ventanaCobrar(c, function () { if (alCambiar) alCambiar(); }); }); };
    if ((b = document.getElementById('fcEditar'))) b.onclick = function () { cerrarVentana(false, function () { formCliente(c, { alGuardar: function () { if (alCambiar) alCambiar(); } }); }); };
    if (!verCuenta) return;
    alInstante('estadoCuenta', { cliente_id: c.id }, function () { return cuerpo.isConnected ? document.getElementById('fcCuenta') : null; }, function (ec, viejo) {
      var box = document.getElementById('fcCuenta');
      if (!box || !cuerpo.isConnected) return;
      if (!viejo && !estado.sinSenal) { c.saldo = ec.saldo.saldo; c.vencido = ec.saldo.vencido; guardarSaldo(c); }
      var s = ec.saldo;
      var recibosPuestos = {};
      box.innerHTML = '<div class="cant"><span>Debe: <b>' + esc(dinero(s.saldo)) + '</b></span>' + (s.vencido > 0 ? '<span class="error-txt">Vencido: <b>' + esc(dinero(s.vencido)) + '</b></span>' : '') +
        (s.a_favor > 0 ? '<span>A favor: <b>' + esc(dinero(s.a_favor)) + '</b></span>' : '') + '</div>' +
        '<button type="button" class="btn" id="fcEnviarEc" data-fresco="1">' + (c.telefono ? 'Enviar estado de cuenta a ' + esc(c.nombre) : 'Compartir estado de cuenta (PDF)') + '</button>' +
        '<div class="acciones">' + (c.telefono ? '<button type="button" class="btn-chico" id="fcEcPdf" data-fresco="1">Compartir PDF</button>' : '') + '</div>' +
        (function () {
          var pend = notasPendientes(ec);
          if (!pend.length) return '';
          return '<h3>Notas pendientes</h3><ul class="lista caja-desliza">' + pend.map(function (n) {
            var vencida = n.vence && String(n.vence).slice(0, 10) < String(ec.hoy).slice(0, 10);
            return '<li' + (n.venta_id && puedeP('ventas', 'VER') ? ' class="clic" data-venta="' + esc(n.venta_id) + '"' : '') + '><div class="mov-cab"><strong>Nota ' + esc(n.folio) + '</strong><span>Debe <b>' + esc(dinero(n.pendiente)) + '</b></span></div>' +
              '<div class="sub">' + esc(fechaHora(String(n.fecha).slice(0, 10))) + ' · de ' + esc(dinero(n.importe)) + (n.vence ? ' · ' + (vencida ? '<span class="error-txt">vencida ' + esc(fechaHora(n.vence)) + '</span>' : 'vence ' + esc(fechaHora(n.vence))) : '') + '</div></li>';
          }).join('') + '</ul>';
        })() +
        '<h3>Movimientos</h3><ul class="lista caja-desliza">' + ec.movimientos.slice().reverse().slice(0, 60).map(function (m) {
          var recibo = m.tipo === 'ABONO' && m.recibo && !recibosPuestos[m.recibo] && (recibosPuestos[m.recibo] = true);
          var titulo = m.tipo === 'ABONO' && m.venta_id ? 'Abono a nota ' + (m.folio || '') : (TIPO_CUENTA_TXT[m.tipo] || m.tipo) + ' ' + (m.folio || '');
          return '<li class="mov"><div class="mov-cab"><strong>' + esc(titulo) + '</strong><span>' + (m.tipo === 'CARGO' ? '' : '−') + esc(dinero(m.importe)) + '</span></div>' +
            '<div class="sub">' + esc(fechaHora(m.fecha)) + (m.forma_pago ? ' · ' + esc(nombreMetodo(m.forma_pago)) : '') + (m.tipo === 'CARGO' && m.vence ? ' · vence ' + esc(fechaHora(m.vence)) : '') + (recibo ? ' · <button type="button" class="enlace" data-recibo="' + esc(m.recibo) + '">Reenviar recibo</button>' : '') + '</div></li>';
        }).join('') + '</ul>';
      Array.prototype.forEach.call(box.querySelectorAll('[data-recibo]'), function (b) { b.onclick = function () {
        var ms = ec.movimientos.filter(function (m) { return m.recibo === b.dataset.recibo && m.tipo === 'ABONO'; });
        var rec = { cliente: c.nombre, fecha: ms[0].fecha, folio: b.dataset.recibo, monto: redondo(ms.reduce(function (t, m) { return t + m.importe; }, 0)), forma: ms[0].forma_pago, saldo: s.saldo,
          partes: ms.filter(function (m) { return m.venta_id; }).map(function (m) { return { folio: m.folio, importe: m.importe }; }) };
        cerrarVentana(false, function () { ventanaRecibo(c, rec, false); });
      }; });
      Array.prototype.forEach.call(box.querySelectorAll('li[data-venta]'), function (li) {
        li.onclick = function () { cerrarVentana(false, function () { detalleNota(li.dataset.venta, gen, alCambiar); }); };
      });
      document.getElementById('fcEnviarEc').onclick = function () {
        if (c.telefono) abrirWhatsApp(c.telefono, textoEstadoCuenta(ec));
        else compartirPdf(pdfEstadoCuenta(ec), 'Estado de cuenta ' + c.nombre + '.pdf');
      };
      var p = document.getElementById('fcEcPdf');
      if (p) p.onclick = function () { compartirPdf(pdfEstadoCuenta(ec), 'Estado de cuenta ' + c.nombre + '.pdf'); };
    }, function (e) { var box = document.getElementById('fcCuenta'); if (box) box.innerHTML = '<p class="error-txt">' + esc(errorTexto(e)) + '</p>'; });
  }

  /**
   * Reparte un pago entre las notas palomeadas (igual que el servidor): de la más vieja a la más nueva;
   * lo que sobre va a lo más viejo. pend: notas con saldo; elegidas: ids de venta.
   */
  function repartirPagoLocal(importe, pend, elegidas) {
    var resto = redondo(importe), r = [];
    // Sin elegir ninguna, el pago se va a la más vieja que debe.
    pend.filter(function (n) { return !elegidas.length || elegidas.indexOf(n.venta_id) >= 0; }).forEach(function (n) {
      if (resto <= 0.005) return;
      var t = redondo(Math.min(n.pendiente, resto));
      resto = redondo(resto - t);
      r.push({ folio: n.folio, importe: t, resta: redondo(n.pendiente - t) });
    });
    if (resto > 0.005) r.push({ folio: '', importe: resto, resta: 0 });
    return r;
  }

  function textoReparto(partes) {
    return partes.map(function (x) {
      if (x.texto) return x.texto;
      return x.folio ? 'Nota ' + x.folio + ': ' + dinero(x.importe) + (x.resta === undefined ? '' : (x.resta > 0.005 ? ' (queda debiendo ' + dinero(x.resta) + ')' : ' (liquidada)')) : 'A lo más viejo: ' + dinero(x.importe);
    });
  }

  /**
   * Registrar un pago o abono (también sin señal). v10: lista de notas pendientes para palomear (una o varias);
   * si paga menos, abona a la nota elegida; sin palomear va a lo más viejo, como antes.
   */
  function ventanaCobrar(c, alGuardar) {
    var s = saldoCliente(c);
    var pend = null, elegidas = [], manual = false;
    var cuerpo = ventana({
      color: 'c-ven', titulo: 'Cobrar a ' + c.nombre,
      html: '<form id="fCob"><p class="sub">Debe ' + esc(dinero(s.saldo)) + (s.vencido > 0 ? ' · vencido ' + esc(dinero(s.vencido)) : '') + '</p><div class="sub mini" id="cbFresco">' + lineaFrescura(c) + '</div>' +
        '<label>¿Qué notas paga?</label><div id="cbNotas"><p class="sub">' + (puedeP('cuentas', 'VER') ? 'Cargando notas…' : 'El pago va a la nota más vieja.') + '</p></div>' +
        '<label for="cbImp">Importe</label><div class="con-boton"><input id="cbImp" name="importe" type="number" min="0.01" step="0.01" inputmode="decimal" required value="" placeholder="Cuánto paga"><button type="button" class="btn-chico" id="cbTodo"' + (s.saldo > 0 ? '' : ' disabled') + '>Todo</button></div>' +
        '<div id="cbReparto" class="cob-reparto sub"></div>' +
        '<label>Forma de pago</label><div class="chips" id="cbFp">' + (dv().formas_pago || []).map(function (f) {
          return '<button type="button" class="chip" data-fp="' + f + '">' + esc(nombreMetodo(f)) + '</button>';
        }).join('') + '</div>' +
        '<div id="cbTransfCaja"></div><label for="cbNota">Nota (opcional)</label><input id="cbNota" name="nota" maxlength="200">' +
        '<div class="fila botones"><button type="button" class="btn sec" id="cbCancelar">Cancelar</button><button type="submit" class="btn">Registrar pago</button></div></form>',
      hayCambios: function () { return false; }
    });
    var forma = '', una = false;
    var imp = document.getElementById('cbImp');
    Array.prototype.forEach.call(cuerpo.querySelectorAll('#cbFp button'), function (b) {
      b.onclick = function () { forma = b.dataset.fp; Array.prototype.forEach.call(cuerpo.querySelectorAll('#cbFp button'), function (x) { x.classList.toggle('activo', x === b); }); pintarTransf(); };
    });
    var comp = {};
    function pintarTransf() {
      var k = document.getElementById('cbTransfCaja');
      if (forma !== 'TRANSFERENCIA') k.innerHTML = '';
      else if (!k.innerHTML) { k.innerHTML = htmlTransferencia('cb', comp); conectarTransferencia('cb', comp); }
    }
    if ((dv().formas_pago || []).length === 1) cuerpo.querySelector('#cbFp button').click(); // v17: con un solo método no se pregunta
    document.getElementById('cbTodo').onclick = function () { manual = true; imp.value = s.saldo > 0 ? s.saldo : ''; pintarReparto(); };
    document.getElementById('cbCancelar').onclick = function () { pedirCerrar(false); };

    function pintarReparto() {
      var caja = document.getElementById('cbReparto');
      if (!caja) return;
      var v = redondo(imp.value);
      if (!pend || !elegidas.length || !(v > 0)) { caja.innerHTML = pend && pend.length ? 'Sin palomear ninguna, el pago va a la nota más vieja.' : ''; return; }
      caja.innerHTML = 'Se aplica así:<br>' + textoReparto(repartirPagoLocal(v, pend, elegidas)).map(esc).join('<br>');
    }
    function pintarNotas() {
      var caja = document.getElementById('cbNotas');
      if (!caja) return;
      if (!pend.length) { caja.innerHTML = '<p class="sub">No hay notas pendientes.</p>'; return; }
      caja.innerHTML = '<ul class="cob-notas">' + pend.map(function (n) {
        var marcada = elegidas.indexOf(n.venta_id) >= 0;
        return '<li class="' + (marcada ? 'marcada' : '') + '"><input type="checkbox" id="cbN' + esc(n.venta_id) + '" data-venta="' + esc(n.venta_id) + '"' + (marcada ? ' checked' : '') + '>' +
          '<label class="cob-txt" for="cbN' + esc(n.venta_id) + '"><strong>Nota ' + esc(n.folio) + '</strong> · debe <b>' + esc(dinero(n.pendiente)) + '</b><div class="sub">' +
          esc(fechaHora(String(n.fecha).slice(0, 10))) + (n.vence ? ' · vence ' + esc(fechaHora(n.vence)) : '') + (n.pagado > 0 ? ' · de ' + esc(dinero(n.importe)) : '') + '</div></label></li>';
      }).join('') + '</ul>';
      Array.prototype.forEach.call(caja.querySelectorAll('input[data-venta]'), function (x) {
        x.onchange = function () {
          var id = x.dataset.venta;
          elegidas = elegidas.filter(function (e) { return e !== id; });
          if (x.checked) elegidas.push(id);
          x.parentNode.classList.toggle('marcada', x.checked);
          // El importe sigue a lo palomeado mientras no se escriba a mano.
          if (!manual) {
            var suma = pend.filter(function (n) { return elegidas.indexOf(n.venta_id) >= 0; }).reduce(function (t, n) { return t + n.pendiente; }, 0);
            imp.value = elegidas.length ? redondo(suma) : ''; // v13: sin notas elegidas queda vacío
          }
          pintarReparto();
        };
      });
      pintarReparto();
    }
    imp.oninput = function () { manual = true; pintarReparto(); };
    if (puedeP('cuentas', 'VER')) {
      // v13: las notas guardadas salen al instante; para registrar el pago se espera el saldo al día.
      var bCob = cuerpo.querySelector('#fCob button[type=submit]');
      bCob.disabled = !estado.sinSenal; if (bCob.disabled) bCob.textContent = 'Actualizando saldo…';
      function listoCobrar() { if (bCob.isConnected) { bCob.disabled = false; bCob.textContent = 'Registrar pago'; } }
      alInstante('estadoCuenta', { cliente_id: c.id }, function () { return cuerpo.isConnected ? document.getElementById('cbNotas') : null; }, function (ec, viejo) {
        if (!cuerpo.isConnected) return;
        pend = notasPendientes(ec).filter(function (n) { return n.venta_id; });
        elegidas = elegidas.filter(function (id) { return pend.some(function (n) { return n.venta_id === id; }); });
        // v17: si solo debe una nota, sale palomeada; el importe se queda vacío para que lo escriba.
        if (!una && pend.length === 1 && !elegidas.length) elegidas = [pend[0].venta_id];
        una = true;
        if (!viejo && !estado.sinSenal) {
          c.saldo = ec.saldo.saldo; c.vencido = ec.saldo.vencido; c.saldo_ms = Date.now(); guardarSaldo(c); s = saldoCliente(c);
          cuerpo.querySelector('#fCob > p.sub').innerHTML = 'Debe ' + esc(dinero(s.saldo)) + (s.vencido > 0 ? ' · vencido ' + esc(dinero(s.vencido)) : '');
          document.getElementById('cbTodo').disabled = !(s.saldo > 0);
        }
        pintarNotas();
      }, function () {
        var caja = document.getElementById('cbNotas');
        if (caja) caja.innerHTML = '<p class="sub">Sin señal: no se pueden ver las notas. El pago va a la nota más vieja.</p>';
      }).then(function () {
        listoCobrar();
        var fr = cuerpo.isConnected && document.getElementById('cbFresco'); if (fr) fr.textContent = estado.sinSenal ? lineaFrescura(c) : '';
      });
    }

    var f = cuerpo.querySelector('#fCob');
    f.onsubmit = function (ev) {
      ev.preventDefault();
      var d = formulario('fCob');
      var monto = redondo(d.importe);
      if (!(monto > 0)) return avisar('Escribe cuánto pagó.', true);
      if (!forma) return avisar('Elige cómo pagó.', true);
      registrarPagoDe(c, { boton: f.querySelector('button[type=submit]'), monto: monto, forma: forma, comp: comp, elegidas: elegidas, pend: pend, nota: d.nota, saldo: s.saldo, alTerminar: function (recibo) {
        cerrarVentana(false, function () { if (alGuardar) alGuardar(); ventanaRecibo(c, recibo, true); });
      } });
    };
  }

  /** Registra un pago del cliente c. op: { boton, monto, forma, comp, elegidas, pend, nota, alTerminar(recibo) }. */
  function registrarPagoDe(c, op) {
    var monto = op.monto, forma = op.forma, comp = op.comp || {}, debe = op.saldo === undefined ? saldoCliente(c).saldo : op.saldo;
    if (faltaComprobante(forma, monto, comp)) return avisar('Pon la clave de rastreo o la captura de la transferencia.', true);
    if (monto > debe + 0.005) return avisar(debe > 0 ? 'Debe ' + dinero(debe) + '. No se puede abonar más.' : 'Este cliente no debe nada.', true);
    enviando(op.boton, true);
    var datos = { cliente_id: c.id, importe: monto, forma_pago: forma, nota: op.nota || '' };
    if (op.elegidas.length) datos.ventas = op.elegidas.join(',');
    if (forma === 'TRANSFERENCIA' && comp.rastreo) datos.rastreo = comp.rastreo;
    var repartoLocal = op.pend ? repartirPagoLocal(monto, op.pend, op.elegidas) : null;
    guardarOEncolar('registrarAbono', datos, 'Abono de ' + dinero(monto), 'envio_id').then(function (x) {
      if (x.r) {
        c.saldo = x.r.saldo; c.vencido = x.r.vencido; guardarSaldo(c);
        if (puedeP('cuentas', 'VER')) llamar('estadoCuenta', { cliente_id: c.id }).catch(function () {}); // deja al día la copia de su ficha
      }
      var partes = x.r && Array.isArray(x.r.aplicado) && x.r.aplicado.some(function (a) { return a.folio && !/^AB-/.test(a.folio); }) ? x.r.aplicado : repartoLocal;
      partes = (partes || []).map(function (a) { return { folio: /^AB-/.test(a.folio || '') ? '' : a.folio, importe: a.importe, resta: a.resta }; });
      if (forma === 'TRANSFERENCIA') mandarCaptura(datos.envio_id, comp.imagen);
      // v13: el aviso dice a qué notas se fue el pago.
      avisar((x.pendiente ? 'Sin señal: el pago se guardó en el teléfono y se envía solo.' : 'Pago registrado.') + (partes.length ? ' ' + textoReparto(partes).join('; ') + '.' : ''));
      op.alTerminar({ cliente: c.nombre, fecha: fechaLocal(Date.now()), folio: x.r ? x.r.recibo || '' : '', monto: monto, forma: forma, partes: partes, saldo: x.r ? x.r.saldo : saldoCliente(c).saldo });
    }).catch(function (e) { enviando(op.boton, false); avisarError(e); });
  }

  function textoRecibo(x) {
    var emp = datosEmpresa().nombre;
    return (emp ? emp + ' · ' : '') + 'Recibo de pago' + (x.folio ? ' ' + x.folio : '') + '\n' + fechaHora(x.fecha) + '\nCliente: ' + x.cliente + '\nPagó: ' + dinero(x.monto) + (x.forma ? ' (' + nombreMetodo(x.forma) + ')' : '') +
      (x.partes && x.partes.length ? '\n' + textoReparto(x.partes).join('\n') : '') + (x.saldo === null ? '' : '\nSaldo: ' + dinero(x.saldo));
  }

  /** v13: recibo de un pago: WhatsApp directo (o agregar el teléfono) y, discretos, escoger contacto, copiar y PDF. */
  function ventanaRecibo(c, x, nuevo) {
    var texto = textoRecibo(x);
    var cuerpo = ventana({ titulo: nuevo ? 'Pago registrado' : 'Recibo de pago', html: '<p><strong>' + esc(dinero(x.monto)) + '</strong> de ' + esc(c.nombre) + (nuevo ? '' : ' · ' + esc(fechaHora(x.fecha))) + '</p>' +
      (x.partes && x.partes.length ? '<p class="sub">' + textoReparto(x.partes).map(esc).join('<br>') + '</p>' : '') + (x.forma === 'TRANSFERENCIA' && nuevo ? '<p class="sub">La transferencia queda por confirmar hasta verla en el banco.</p>' : '') +
      (c.telefono ? '<button type="button" class="btn btn-wa" id="cbRecibo">Enviar por WhatsApp</button><p class="sub centro">Al ' + esc(c.telefono) + '</p>' :
        (puedeP('clientes', 'EDITAR') ? '<button type="button" class="btn btn-wa" id="cbAgregarTel">Agregar teléfono y enviar</button>' : '')) +
      '<div class="acciones centro"><button type="button" class="enlace" id="cbElegir">Escoger en WhatsApp</button><button type="button" class="enlace" id="cbCopiar">Copiar mensaje</button><button type="button" class="enlace" id="cbPdf">PDF</button></div>' +
      '<button type="button" class="btn sec" id="cbListo">Listo</button>' });
    var b;
    if ((b = document.getElementById('cbRecibo'))) b.onclick = function () { abrirWhatsApp(c.telefono, texto); };
    if ((b = document.getElementById('cbAgregarTel'))) b.onclick = function () { cerrarVentana(false, function () { formCliente(c, { enfocar: 'clTel', alGuardar: function () { setTimeout(function () { ventanaRecibo(c, x, nuevo); }, 0); } }); }); };
    document.getElementById('cbElegir').onclick = function () { abrirWhatsApp('', texto); };
    document.getElementById('cbCopiar').onclick = function () { copiarTexto(texto); };
    document.getElementById('cbPdf').onclick = function () { compartirPdf(pdfRecibo(x), 'Recibo ' + (x.folio || c.nombre) + '.pdf'); };
    document.getElementById('cbListo').onclick = function () { cerrarVentana(); };
    return cuerpo;
  }

  function copiarTexto(texto) {
    function viejo() {
      var t = document.createElement('textarea');
      t.value = texto; t.style.position = 'fixed'; t.style.opacity = '0'; document.body.appendChild(t); t.select();
      var ok = false; try { ok = document.execCommand('copy'); } catch (e) { /* nada */ }
      document.body.removeChild(t);
      avisar(ok ? 'Mensaje copiado.' : 'No se pudo copiar.', !ok);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(texto).then(function () { avisar('Mensaje copiado.'); }, viejo); else viejo();
  }

  /** Catálogo de condiciones de crédito (permiso de crédito). */
  function ventanaCondiciones() {
    var editando = ''; // v13: se ven cerradas; el lápiz abre solo una
    function html() {
      return '<p class="sub">Al elegir una condición en un cliente se toman sus días y su límite (se pueden ajustar para ese cliente). Cambiar una condición no cambia a los clientes que ya la tienen.</p>' +
        '<ul class="lista">' + (dv().condiciones || []).map(function (c) {
          if (editando !== c.id) return '<li>' + lapiz('', 'Editar ' + c.nombre, ' data-editar="' + esc(c.id) + '"') + '<strong>' + esc(c.nombre) + '</strong>' + (c.activo === 'SI' ? '' : ' <span class="etq">Inactiva</span>') +
            '<div class="sub">' + (Number(c.dias) > 0 ? esc(c.dias) + ' días' : 'Contado') + (Number(c.limite) > 0 ? ' · límite ' + esc(dinero(c.limite)) : (Number(c.dias) > 0 ? ' · sin límite' : '')) + '</div></li>';
          return '<li data-cond="' + esc(c.id) + '"><div class="fila"><div><label>Nombre</label><input data-campo="nombre" maxlength="60" value="' + esc(c.nombre) + '"></div></div>' +
            '<div class="fila"><div><label>Días</label><input data-campo="dias" type="number" min="0" max="365" value="' + esc(c.dias) + '"></div><div><label>Límite ($)</label><input data-campo="limite" type="number" min="0" value="' + esc(c.limite) + '"></div></div>' +
            '<label class="casilla"><input type="checkbox" data-campo="activo"' + (c.activo === 'SI' ? ' checked' : '') + '> Activa</label>' +
            '<button type="button" class="btn-chico" data-guardar="' + esc(c.id) + '">Guardar</button></li>';
        }).join('') + '<li data-cond=""><strong>Nueva</strong><div class="fila"><div><label>Nombre</label><input data-campo="nombre" maxlength="60"></div></div>' +
        '<div class="fila"><div><label>Días</label><input data-campo="dias" type="number" min="0" max="365"></div><div><label>Límite ($)</label><input data-campo="limite" type="number" min="0"></div></div>' +
        '<button type="button" class="btn-chico" data-guardar="">Agregar</button></li></ul>';
    }
    var cuerpo = ventana({ color: 'c-cli', titulo: 'Condiciones de crédito', html: html() });
    function conectar() {
      Array.prototype.forEach.call(cuerpo.querySelectorAll('[data-editar]'), function (b) { b.onclick = function () { editando = b.dataset.editar; cuerpo.innerHTML = html(); conectar(); }; });
      Array.prototype.forEach.call(cuerpo.querySelectorAll('[data-guardar]'), function (b) {
        b.onclick = function () {
          var li = b.closest('li');
          var d = { id: li.dataset.cond || '' };
          Array.prototype.forEach.call(li.querySelectorAll('[data-campo]'), function (el) { d[el.dataset.campo] = el.type === 'checkbox' ? (el.checked ? 'SI' : 'NO') : el.value; });
          enviando(b, true, '…');
          llamar('guardarCondicion', d).then(function (lista) {
            estado.dv.condiciones = lista; cargarDatosVentas().catch(function () {});
            editando = '';
            avisar('Condición guardada.');
            cuerpo.innerHTML = html(); conectar();
          }).catch(function (e) { enviando(b, false); avisarError(e); });
        };
      });
    }
    conectar();
  }

  // ---------- notas (ventas hechas) ----------

  function apNotas(caja, gen, st) {
    var desde = st.desde || hoyMas(-7), hasta = st.hasta || hoyMas(0);
    var orden = st.orden === 'viejas' ? 'viejas' : 'nuevas';
    caja.innerHTML = '<div class="panel"><div class="fila"><div><label for="ntDesde">Desde</label><input id="ntDesde" type="date" value="' + esc(desde) + '"></div>' +
      '<div><label for="ntHasta">Hasta</label><input id="ntHasta" type="date" value="' + esc(hasta) + '"></div></div>' +
      '<input id="ntBus" type="search" autocomplete="off" placeholder="Buscar por cliente o folio" aria-label="Buscar nota" value="' + esc(st.qn || '') + '">' +
      '<div class="chips"><button type="button" class="chip' + (orden === 'nuevas' ? ' activo' : '') + '" data-orden="nuevas">Más recientes primero</button>' +
      '<button type="button" class="chip' + (orden === 'viejas' ? ' activo' : '') + '" data-orden="viejas">Más antiguas primero</button></div></div>' +
      '<div id="ntEstado" class="sub estado-datos" role="status"></div><div id="ntResumen" class="sub"></div><ul class="lista" id="ntLista"><li>Cargando…</li></ul><div id="ntMas"></div>';
    var datos = null;
    function pintar() {
      if (!vigente(gen) || !datos) return;
      var q = normal(document.getElementById('ntBus').value);
      // Lo vendido sin señal que aún no se envía va arriba.
      var enviandose = {}, yaEsta = {};
      datos.ventas.forEach(function (v) { yaEsta[v.folio] = true; notasVistas[v.id] = v; });
      enCola('registrarVenta').forEach(function (x) { enviandose[x.datos.envio_id] = x; });
      // v13: las recién hechas en este teléfono salen al instante, aunque todavía vayan en camino.
      var hoy = hoyMas(0), dA = document.getElementById('ntDesde').value, hA = document.getElementById('ntHasta').value;
      recienHechas = recienHechas.filter(function (v) { return v.enviando || !yaEsta[v.folio]; });
      var nuevas = recienHechas.filter(function (v) { var x = enviandose[v.envio]; return !yaEsta[v.folio] && (!x || x.detras) && (!dA || dA <= hoy) && (!hA || hA >= hoy); });
      var deNuevas = {}; nuevas.forEach(function (v) { deNuevas[v.envio] = true; });
      var pend = enCola('registrarVenta').filter(function (x) { return !deNuevas[x.datos.envio_id]; }).map(function (x) { return { pendiente: true, folio: x.datos.folio || '(sin folio)', fecha: x.datos.fecha_tel, cliente: (clientePorId(x.datos.cliente_id) || {}).nombre || '', total: x.total, forma: x.datos.forma, clase: x.datos.clase }; });
      var todas = pend.concat(nuevas, datos.ventas);
      var lista = q ? B.buscar(B.indice(todas, function (v) { return { texto: v.cliente + ' ' + v.folio + ' ' + String(v.folio).replace('-', ''), nombre: v.cliente }; }), q) : todas;
      lista.sort(function (a, b) {
        if (!!a.pendiente !== !!b.pendiente) return a.pendiente ? -1 : 1;
        var x = a.fecha_tel || a.fecha, y = b.fecha_tel || b.fecha;
        return orden === 'nuevas' ? (x < y ? 1 : (x > y ? -1 : 0)) : (x < y ? -1 : (x > y ? 1 : 0));
      });
      var activas = lista.filter(function (v) { return v.estado !== 'CANCELADA'; });
      document.getElementById('ntResumen').textContent = activas.length + (activas.length === 1 ? ' nota' : ' notas') + ' · ' + dinero(activas.reduce(function (s, v) { return s + (Number(v.total) || 0); }, 0)) +
        (datos.total > datos.ventas.length ? ' (se muestran las ' + datos.ventas.length + ' más recientes de ' + datos.total + ')' : '');
      listaPorBloques(document.getElementById('ntLista'), document.getElementById('ntMas'), lista, function (v) {
        return '<li class="' + (v.pendiente ? '' : 'clic') + '"' + (v.id ? ' data-venta="' + esc(v.id) + '"' : (v.envio ? ' data-envio="' + esc(v.envio) + '"' : '')) + '><div class="mov-cab"><strong>' + esc(v.folio) + '</strong><span>' + esc(dinero(v.total)) + '</span></div>' +
          '<div class="sub">' + esc(fechaHora(v.fecha_tel || v.fecha)) + ' · ' + esc(v.cliente || 'Mostrador') + ' · ' + esc(v.forma === 'CREDITO' ? 'Crédito' : 'Contado') + ' · ' + esc(CLASE_TXT[v.clase] || '') + '</div>' +
          '<div>' + (v.pendiente ? '<span class="etq pronto">Guardada sin señal: se envía sola</span>' : '') + (v.enviando ? '<span class="etq">Enviando…</span>' : '') + (v.estado === 'CANCELADA' ? '<span class="etq caduca">Cancelada</span>' : '') +
          (v.por_facturar === 'SI' && v.estado === 'ACTIVA' ? ' <span class="etq">Por facturar</span>' : '') + (v.factura ? ' <span class="etq">Factura ' + esc(v.factura) + '</span>' : '') +
          (v.solicitud ? ' <span class="etq pronto">Solicitud de ' + ({ CANCELAR: 'cancelación', DEVOLVER: 'devolución', FACTURA: 'factura' }[v.solicitud] || '') + ' pendiente</span>' : '') +
          (v.alertas && v.alertas.length ? ' <span class="etq pronto">Revisar</span>' : '') + '</div></li>';
      }, 'No hay notas en esas fechas.', function () {
        Array.prototype.forEach.call(document.querySelectorAll('#ntLista li[data-venta]'), function (li) {
          if (!li.onclick) li.onclick = function () { detalleNota(li.dataset.venta, gen, cargar); };
        });
        Array.prototype.forEach.call(document.querySelectorAll('#ntLista li[data-envio]'), function (li) {
          if (!li.onclick) li.onclick = function () { var v = recienHechas.filter(function (x) { return x.envio === li.dataset.envio; })[0]; if (v) detalleNota(v.id, gen, cargar, v); };
        });
      });
    }
    function cargar() {
      var d = document.getElementById('ntDesde').value, h = document.getElementById('ntHasta').value;
      // v11: las notas guardadas en el teléfono se ven al instante ("de hace X min") y se actualizan por detrás.
      var g = leer(claveCache('listarVentas', { desde: d, hasta: h }));
      var est = document.getElementById('ntEstado');
      if (g && g.data) { datos = g.data; pintar(); if (est) est.textContent = 'Notas de ' + haceCuanto(g.fecha) + ' · actualizando…'; }
      return llamar('listarVentas', { desde: d, hasta: h }).then(function (r) {
        if (!vigente(gen)) return;
        datos = r; pintar();
        var e2 = document.getElementById('ntEstado');
        if (e2) e2.textContent = estado.sinSenal && g ? 'Sin señal: notas de ' + haceCuanto(g.fecha) + '.' : '';
      }).catch(function (e) {
        if (!vigente(gen)) return;
        // Sin señal y sin lista guardada: al menos se ven las notas que esperan enviarse.
        if (datos) { var e3 = document.getElementById('ntEstado'); if (e3) e3.textContent = 'No se pudo actualizar: ' + errorTexto(e); return; }
        if (e && e.local && enCola('registrarVenta').length) {
          datos = { ventas: [], total: 0 };
          pintar();
          document.getElementById('ntResumen').textContent += ' · Sin señal: solo se ven las guardadas en el teléfono.';
          return;
        }
        document.getElementById('ntLista').innerHTML = '<li class="error-txt">' + esc(errorTexto(e)) + '</li>';
      });
    }
    estado.repintar = function () { cargar(); };
    ['ntDesde', 'ntHasta'].forEach(function (id) {
      document.getElementById(id).onchange = function () { recordar({ desde: document.getElementById('ntDesde').value, hasta: document.getElementById('ntHasta').value }); cargar(); };
    });
    document.getElementById('ntBus').oninput = function () { recordar({ qn: this.value }); pintar(); };
    Array.prototype.forEach.call(caja.querySelectorAll('[data-orden]'), function (b) {
      b.onclick = function () { orden = b.dataset.orden; recordar({ orden: orden }); Array.prototype.forEach.call(caja.querySelectorAll('[data-orden]'), function (x) { x.classList.toggle('activo', x === b); }); pintar(); };
    });
    cargar();
  }

  /** De la lista (sin esperar al servidor): lo que ya se sabe de una nota. */
  function notaDeLista(v) {
    var cl = clientePorId(v.cliente_id);
    return { id: v.id, folio: v.folio, fecha: v.fecha, fecha_tel: v.fecha_tel, cliente: v.cliente, rfc: v.rfc, vendedor: v.vendedor, ubicacion: v.ubicacion || '', clase: v.clase, forma: v.forma, forma_pago: v.forma_pago,
      total: v.total, neto: v.neto, devuelto: v.devuelto, pagado: v.pagado, vence: v.vence, estado: v.estado, factura: v.factura, por_facturar: v.por_facturar, alertas: v.alertas || [], solicitudes: [],
      cliente_datos: cl ? { telefono: cl.telefono } : null, renglones: (v.resumen || []).map(function (x) { return Object.assign({ lotes: [] }, x); }), parcial: true, sin_renglones: !v.resumen };
  }

  /** Una nota: renglones, lotes, botones para mandarla, cancelar o pedir cancelación o devolución. fila: la nota como venía en la lista. */
  function detalleNota(id, gen, alCambiar, fila) {
    var cuerpo = ventana({ color: 'c-ven', titulo: 'Nota', html: '<p>Cargando…</p>' });
    fila = fila || notasVistas[id];
    var hayGuardado = id && guardadoDe('detalleVenta', { id: id });
    if (!hayGuardado && fila) { pintar(notaDeLista(fila)); rotuloViejo(cuerpo, fila.enviando ? 'Enviando… en un momento salen los demás botones.' : 'Cargando lotes y botones…'); }
    if (!id) return;
    alInstante('detalleVenta', { id: id }, cajaVentana(cuerpo), pintar, function (e) {
      if (fila) rotuloViejo(cuerpo, 'No se pudo cargar lo demás: ' + errorTexto(e));
      else cuerpo.innerHTML = '<p class="error-txt">' + esc(errorTexto(e)) + '</p>';
    });

    function pintar(v, viejo) {
      if (!cuerpo.isConnected) return;
      var tel = v.cliente_datos && v.cliente_datos.telefono;
      var n = { folio: v.folio, fecha: v.fecha_tel || v.fecha, cliente: v.cliente, rfc: v.rfc, vendedor: v.vendedor, renglones: v.renglones, total: v.total, forma: v.forma, forma_pago: v.forma_pago, pagado: v.pagado, vence: v.vence, estado: v.estado, clase: v.clase };
      var pendiente = (v.solicitudes || []).filter(function (s) { return s.estado === 'PENDIENTE'; })[0];
      var editar = !v.parcial && !viejo && puedeP('ventas', 'EDITAR') && v.estado === 'ACTIVA';
      var tr = v.transferencia;
      document.querySelector('#ventana h2').textContent = 'Nota ' + v.folio;
      cuerpo.innerHTML = '<p class="sub">' + esc(fechaHora(v.fecha_tel || v.fecha)) + (v.ubicacion ? ' · ' + esc(v.ubicacion) : '') + (v.vendedor ? ' · ' + esc(v.vendedor) : '') + '</p>' +
        '<p><strong>' + esc(v.cliente || 'Mostrador') + '</strong>' + (v.rfc ? ' · RFC ' + esc(v.rfc) : '') + '</p>' + (v.clase === 'F' && !v.rfc ? '<p class="sub">Sin RFC, se factura a público en general.</p>' : '') +
        (v.estado === 'CANCELADA' ? '<div class="conflicto">Venta cancelada.</div>' : '') +
        (v.alertas && v.alertas.length ? '<div class="nota-caja"><strong>Por revisar:</strong><ul>' + v.alertas.map(function (a) { return '<li>' + esc(a) + '</li>'; }).join('') + '</ul></div>' : '') +
        (tr ? '<div class="' + (tr.estado === 'NO_LLEGO' ? 'conflicto' : (tr.estado === 'CONFIRMADA' ? 'nota-caja bien' : 'nota-caja')) + '">' + esc({ POR_CONFIRMAR: 'Transferencia por confirmar en el banco.', CONFIRMADA: 'Transferencia confirmada.', NO_LLEGO: v.cliente_id || v.cliente_datos ? 'La transferencia no llegó: la nota se debe.' : 'La transferencia no llegó y la nota es de mostrador: no está cargada a ningún cliente.' }[tr.estado] || '') +
          (tr.captura ? ' <button type="button" class="enlace" id="dnCaptura">Ver captura</button>' : (tr.estado === 'POR_CONFIRMAR' && puedeP('cobrar', 'EDITAR') && !v.parcial ? ' <label class="enlace" for="dnSubir">Agregar captura</label><input type="file" accept="image/*" id="dnSubir" class="oculto">' : '')) + '</div>' : '') +
        '<ul class="lista">' + (v.sin_renglones ? '<li class="sub">Cargando productos…</li>' : '') + v.renglones.map(function (x) {
          return '<li class="mov"><div class="mov-cab"><strong>' + esc(x.nombre) + '</strong><span>' + esc(dinero(x.importe)) + '</span></div>' +
            '<div class="sub">' + esc(x.cantidad) + ' ' + esc(unidadTxt(x.unidad, x.cantidad)) + ' × ' + esc(dinero(x.precio)) + (x.descuento ? ' (−' + esc(x.descuento) + ' %)' : '') + (v.clase === 'F' && x.iva ? ' · IVA ' + esc(textoIva(x.iva)) : '') +
            (x.devueltas ? ' · devueltas ' + esc(x.devueltas) + ' piezas' : '') + (x.faltaron ? (x.trae ? ' · ' + esc(x.faltaron) + ' las traía el vendedor (falta aclararlo)' : ' · faltaron ' + esc(x.faltaron) + ' piezas') : '') + '</div>' +
            (x.lotes.length ? '<div class="sub">' + x.lotes.map(function (l) { return 'Lote ' + esc(l.lote) + ': ' + [l.F ? l.F + (l.F === 1 ? ' facturada' : ' facturadas') : '', l.NF ? l.NF + ' sin factura' : ''].filter(Boolean).join(' y '); }).join(' · ') + '</div>' : '') + '</li>';
        }).join('') + '</ul>' +
        '<p><strong>Total ' + esc(dinero(v.total)) + '</strong>' + (v.devuelto ? ' · devuelto ' + esc(dinero(v.devuelto)) + ' · queda en <strong>' + esc(dinero(v.neto)) + '</strong>' : '') + ' · ' + esc(CLASE_TXT[v.clase] || '') + ' · ' + (v.forma === 'CREDITO' ? 'Crédito' + (v.vence ? ', vence ' + esc(fechaHora(v.vence)) : '') + (v.pagado > 0 ? ' · anticipo ' + esc(dinero(v.pagado)) : '') : 'Contado' + (v.forma_pago ? ' · ' + esc(nombreMetodo(v.forma_pago)) : '')) +
        (v.anticipo_pedido > 0 ? ' · ' + esc(dinero(v.anticipo_pedido)) + ' ya pagados en el pedido' : '') +
        (v.factura ? ' · factura ' + esc(v.factura) : (v.por_facturar === 'SI' && v.estado === 'ACTIVA' ? ' · por facturar' : '')) + (v.autorizo ? ' · precio autorizado por ' + esc(v.autorizo) : '') + '</p>' +
        (v.clase === 'F' && v.iva ? htmlIva(v.iva) : '') +
        (v.sin_renglones ? '' : botonesNota(n, tel)) +
        ((v.solicitudes || []).length ? '<div class="sub-panel"><strong>Solicitudes</strong><ul class="lista">' + v.solicitudes.map(function (s) {
          return '<li>' + esc(SOLICITUD_TXT[s.tipo] || s.tipo) + ': ' + esc({ PENDIENTE: 'pendiente', APROBADA: 'aprobada', RECHAZADA: 'rechazada' }[s.estado] || s.estado) + '<div class="sub">' + esc(s.motivo) + (s.nota ? ' · ' + esc(s.nota) : '') + '</div></li>';
        }).join('') + '</ul></div>' : '') +
        (editar ? '<div class="acciones">' + (v.clase === 'NF' && !pendiente ? '<button type="button" class="btn-chico" id="dnFactura">Ahora sí quiere factura</button>' : '') + (v.puede_cancelar ? '<button type="button" class="btn-chico" id="dnCancelar">Cancelar venta</button>' :
          (pendiente ? '' : '<button type="button" class="btn-chico" id="dnPedirCancelar">Pedir cancelación</button>')) +
          (pendiente ? '' : '<button type="button" class="btn-chico" id="dnDevolver">Pedir devolución</button>') + '</div>' +
          (!v.puede_cancelar ? '<p class="sub">Pasadas ' + esc(dv().horas_cancelar || 24) + ' horas, la cancelación la aprueba Dirección.</p>' : '') : '');
      if (!v.sin_renglones) conectarBotonesNota(n, tel);
      var b;
      if ((b = document.getElementById('dnCaptura'))) b.onclick = function () { verCaptura(tr.id); };
      if ((b = document.getElementById('dnSubir'))) b.onchange = function () {
        if (!this.files || !this.files[0]) return;
        reducirImagen(this.files[0]).then(function (img) { return llamar('subirCaptura', { id: tr.id, imagen: img }); }).then(function () { avisar('Captura guardada.'); cerrarVentana(false, alCambiar); })
          .catch(function (e) { if (e && (e.servidor || e.local)) avisarError(e); else avisar('No se pudo leer esa imagen. Prueba con otra.', true); });
      };
      if ((b = document.getElementById('dnFactura'))) b.onclick = function () { ventanaQuiereFactura(v, alCambiar); };
      if ((b = document.getElementById('dnCancelar'))) b.onclick = function () { pedirMotivo('Cancelar la nota ' + v.folio, 'La mercancía regresa a ' + v.ubicacion + '.', 'Cancelar venta', false, function (motivo) {
        return llamar('cancelarVenta', { id: v.id, motivo: motivo }).then(function (r) { avisar('Venta ' + v.folio + ' cancelada.' + regresarTexto(r)); cargarExistencias(true).catch(function () {}); cargarDatosVentas().catch(function () {}); if (alCambiar) alCambiar(); });
      }); };
      if ((b = document.getElementById('dnPedirCancelar'))) b.onclick = function () { pedirMotivo('Pedir cancelación de ' + v.folio, 'Dirección la revisa y la aprueba.', 'Pedir cancelación', true, function (motivo) {
        return llamar('solicitar', { venta_id: v.id, tipo: 'CANCELAR', motivo: motivo }).then(function () { avisar('Solicitud enviada a Dirección.'); if (alCambiar) alCambiar(); });
      }); };
      if ((b = document.getElementById('dnDevolver'))) b.onclick = function () { pedirDevolucion(v, alCambiar); };
    }
  }

  var SOLICITUD_TXT = { CANCELAR: 'Cancelación', DEVOLVER: 'Devolución', FACTURA: 'Ahora sí quiere factura' };

  /** v13: la captura de una transferencia (se pide al servidor; no se guarda en el teléfono). */
  function verCaptura(id) {
    function abrir() {
      var cuerpo = ventana({ titulo: 'Captura de la transferencia', html: '<p>Cargando…</p>' });
      llamar('verCaptura', { id: id }).then(function (r) {
        if (!cuerpo.isConnected) return;
        if (!/^data:image\/(jpeg|png);base64,[A-Za-z0-9+/=]+$/.test(r.imagen)) throw new Error('imagen');
        cuerpo.innerHTML = '<img class="captura" alt="Captura de la transferencia" src="' + esc(r.imagen) + '">';
      }).catch(function (e) { if (cuerpo.isConnected) cuerpo.innerHTML = '<p class="error-txt">' + esc(errorTexto(e)) + '</p>'; });
    }
    if (ventanaActual) cerrarVentana(false, abrir); else abrir();
  }

  /** v13: el cliente pide factura de una nota ya hecha. Si falta su RFC (o el cliente), se pide aquí. */
  function ventanaQuiereFactura(v, alCambiar) {
    var cl = clientePorId(v.cliente_id), elegido = v.cliente_id || '';
    var falta = !v.cliente_id || !(cl ? cl.rfc : v.rfc);
    cerrarVentana(false, function () {
      var cuerpo = ventana({ titulo: 'Factura de la nota ' + v.folio, html: '<form id="fQf"><p class="sub">Si todo salió de lo facturado, pasa directo a Por facturar. Si no, Dirección lo revisa.</p>' +
        (!v.cliente_id ? '<label for="qfCli">Cliente</label><input id="qfCli" type="search" autocomplete="off" placeholder="Buscar cliente"><ul class="lista sugerencias" id="qfSug"></ul>' : '<p><strong>' + esc(v.cliente) + '</strong></p>') +
        '<div id="qfRfcBox" class="' + (falta && v.cliente_id ? '' : 'oculto') + '"><label for="qfRfc">RFC <span class="obligatorio">*</span></label><input id="qfRfc" maxlength="13" autocapitalize="characters" autocomplete="off"><p class="sub">Se guarda en la ficha del cliente.</p></div>' +
        '<div class="fila botones"><button type="button" class="btn sec" id="qfNo">Regresar</button><button type="submit" class="btn">Pedir factura</button></div></form>' });
      document.getElementById('qfNo').onclick = function () { cerrarVentana(); };
      var inp = document.getElementById('qfCli');
      if (inp) inp.oninput = function () {
        elegido = '';
        var ul = document.getElementById('qfSug');
        ul.innerHTML = inp.value.trim() ? buscarClientes(inp.value).map(function (x) { return '<li class="clic" data-cli="' + esc(x.id) + '"><strong>' + esc(x.nombre) + '</strong> <span class="sub">' + (x.rfc ? 'RFC ' + esc(x.rfc) : 'sin RFC') + '</span></li>'; }).join('') : '';
        Array.prototype.forEach.call(ul.querySelectorAll('li'), function (li) { li.onclick = function () {
          elegido = li.dataset.cli; cl = clientePorId(elegido); inp.value = cl.nombre; ul.innerHTML = '';
          document.getElementById('qfRfcBox').classList.toggle('oculto', !!cl.rfc);
        }; });
      };
      cuerpo.querySelector('#fQf').onsubmit = function (ev) {
        ev.preventDefault();
        if (!elegido) return avisar('Elige al cliente.', true);
        var rfc = document.getElementById('qfRfc').value.trim().toUpperCase(), d = { id: v.id };
        if (!v.cliente_id) d.cliente_id = elegido;
        if (!document.getElementById('qfRfcBox').classList.contains('oculto')) { if (!rfc) return avisar('Escribe el RFC.', true); d.rfc = rfc; }
        var b = this.querySelector('button[type=submit]'); enviando(b, true);
        llamar('quiereFactura', d).then(function (r) {
          if (cl && d.rfc) cl.rfc = d.rfc;
          avisar(r.directo ? 'Listo: la nota ' + v.folio + ' ya está en Por facturar.' : 'Se le pidió a Dirección: ' + r.razon);
          cerrarVentana(false, alCambiar);
        }).catch(function (e) { enviando(b, false); avisarError(e); });
      };
    });
  }

  /**
   * v13: aprobar una solicitud. En una devolución primero se escoge a dónde va la mercancía:
   * regresa a la venta (a su lote) o es merma (dañada: se da de baja y no se vuelve a vender).
   */
  function aprobarSolicitud(s, boton, alTerminar) {
    function mandar(destino, b) {
      enviando(b, true, '…');
      var d = { id: s.id, aprobar: true };
      if (destino) d.destino = destino;
      return llamar('resolverSolicitud', d).then(function (r) {
        avisar('Aprobada.' + (destino === 'MERMA' ? ' La mercancía se dio de baja.' : (destino === 'VENTA' ? ' La mercancía regresó a su lote.' : '')) + (r && r.regresar ? regresarTexto(r) : (r && r.importe ? ' Se abonaron ' + dinero(r.importe) + ' al cliente.' : '')));
        cargarExistencias(true).catch(function () {}); cargarDatosVentas().catch(function () {});
        if (destino) cerrarVentana(false, alTerminar); else alTerminar();
      }).catch(function (e) { enviando(b, false); avisarError(e); });
    }
    if (s.tipo !== 'DEVOLVER') return mandar('', boton);
    var cuerpo = ventana({ titulo: 'Aprobar devolución ' + (s.folio || ''), html: '<p>¿Qué pasa con la mercancía que regresa?</p>' +
      (s.renglones && s.renglones.length ? '<ul class="sub">' + s.renglones.map(function (r) { return '<li>' + esc(cuantas(r.piezas, 'pieza')) + ' de ' + esc(r.nombre) + '</li>'; }).join('') + '</ul>' : '') +
      '<div class="sub">Motivo: ' + esc(s.motivo) + '</div>' +
      '<button type="button" class="btn" id="apVenta">Regresa a la venta</button><p class="sub">Está en buen estado: vuelve a su lote y se puede vender.</p>' +
      '<button type="button" class="btn peligro" id="apMerma">Es merma</button><p class="sub">Dañada o abierta: se da de baja y no se vuelve a vender.</p>' +
      '<button type="button" class="btn sec" id="apNo">Regresar</button>' });
    document.getElementById('apVenta').onclick = function () { mandar('VENTA', this); };
    document.getElementById('apMerma').onclick = function () { mandar('MERMA', this); };
    document.getElementById('apNo').onclick = function () { cerrarVentana(); };
    return cuerpo;
  }

  /** v13: lo que se le regresa en persona al cliente (ya queda restado del cierre de ruta). */
  function regresarTexto(r) { return r && r.regresar ? ' Hay que regresarle ' + dinero(r.regresar) + ' al cliente' + (r.forma_pago ? ' (pagó con ' + nombreMetodo(r.forma_pago).toLowerCase() + ')' : '') + '; ya se restó del cierre de ruta.' : ''; }

  function pedirMotivo(titulo, ayuda, boton, requerido, accion) {
    cerrarVentana(false, function () {
      var cuerpo = ventana({ titulo: titulo, html: '<form id="fMot"><p class="sub">' + esc(ayuda) + '</p><label for="moTxt">Motivo' + (requerido ? ' <span class="obligatorio">*</span>' : '') + '</label>' +
        '<input id="moTxt" name="motivo" maxlength="200"' + (requerido ? ' required' : '') + '>' +
        '<div class="fila botones"><button type="button" class="btn sec" id="moNo">Regresar</button><button type="submit" class="btn peligro">' + esc(boton) + '</button></div></form>' });
      document.getElementById('moNo').onclick = function () { cerrarVentana(); };
      cuerpo.querySelector('#fMot').onsubmit = function (ev) {
        ev.preventDefault();
        var m = document.getElementById('moTxt').value.trim();
        if (requerido && !m) return avisar('Escribe el motivo.', true);
        var b = this.querySelector('button[type=submit]'); enviando(b, true);
        accion(m).then(function () { cerrarVentana(); }).catch(function (e) { enviando(b, false); avisarError(e); });
      };
    });
  }

  function pedirDevolucion(v, alCambiar) {
    cerrarVentana(false, function () {
      var porProducto = {};
      v.renglones.forEach(function (r) {
        var quedan = r.piezas - (r.faltaron || 0) - (r.devueltas || 0);
        if (!porProducto[r.producto_id]) porProducto[r.producto_id] = { nombre: r.nombre, quedan: 0 };
        porProducto[r.producto_id].quedan += quedan;
      });
      var ids = Object.keys(porProducto).filter(function (k) { return porProducto[k].quedan > 0; });
      var cuerpo = ventana({ titulo: 'Pedir devolución de ' + v.folio, html: '<form id="fDev"><p class="sub">¿Cuántas piezas regresa el cliente? Dirección lo aprueba; al aprobarse, se le abona al cliente y Dirección dice si la mercancía vuelve a la venta o es merma.</p>' +
        '<ul class="lista">' + ids.map(function (k) {
          return '<li><strong>' + esc(porProducto[k].nombre) + '</strong><div class="sub">Se vendieron ' + porProducto[k].quedan + ' piezas</div><input type="number" min="0" max="' + porProducto[k].quedan + '" step="1" inputmode="numeric" value="0" data-prod="' + esc(k) + '" aria-label="Piezas que regresan"></li>';
        }).join('') + '</ul><label for="dvMot">Motivo <span class="obligatorio">*</span></label><input id="dvMot" maxlength="200" required>' +
        '<div class="fila botones"><button type="button" class="btn sec" id="dvNo">Regresar</button><button type="submit" class="btn">Pedir devolución</button></div></form>' });
      document.getElementById('dvNo').onclick = function () { cerrarVentana(); };
      cuerpo.querySelector('#fDev').onsubmit = function (ev) {
        ev.preventDefault();
        var renglones = [];
        Array.prototype.forEach.call(cuerpo.querySelectorAll('[data-prod]'), function (el) { var n = Math.floor(Number(el.value) || 0); if (n > 0) renglones.push({ producto_id: el.dataset.prod, piezas: n }); });
        var m = document.getElementById('dvMot').value.trim();
        if (!renglones.length) return avisar('Escribe cuántas piezas regresan.', true);
        if (!m) return avisar('Escribe el motivo.', true);
        var b = this.querySelector('button[type=submit]'); enviando(b, true);
        llamar('solicitar', { venta_id: v.id, tipo: 'DEVOLVER', motivo: m, renglones: JSON.stringify(renglones) }).then(function () {
          avisar('Solicitud de devolución enviada a Dirección.');
          cerrarVentana(false, alCambiar);
        }).catch(function (e) { enviando(b, false); avisarError(e); });
      };
    });
  }

  // ---------- pedidos ----------

  function apPedidos(caja, gen, st) {
    var editar = puedeP('pedidos', 'EDITAR'), surtir = puedeP('ventas', 'EDITAR');
    var verTodos = !!st.todos;
    caja.innerHTML = '<div class="panel"><div class="acciones">' + (editar ? '<button type="button" class="btn-chico" id="pdNuevo">+ Pedido nuevo</button>' : '') +
      '<button type="button" class="btn-chico" id="pdTodos">' + (verTodos ? 'Solo abiertos' : 'Ver también surtidos y cancelados') + '</button></div></div>' +
      '<div id="pdFaltan"></div><ul class="lista" id="pdLista"><li>Cargando…</li></ul>';
    function pintar(r) {
      if (!vigente(gen)) return;
      document.getElementById('pdFaltan').innerHTML = r.faltantes.length ? '<div class="resurtir-sec"><div class="resurtir"><span class="con-ic">' + ico('revisar') + 'Faltan para pedidos</span> <span class="contador">' + r.faltantes.length + '</span></div>' +
        '<ul class="lista">' + r.faltantes.map(function (f) { return '<li><strong>' + esc(f.nombre) + '</strong><div class="sub">Faltan ' + esc(f.faltan) + ' piezas · ' + esc(f.pedidos.join(', ')) + '</div></li>'; }).join('') + '</ul></div>' : '';
      var lista = r.pedidos.filter(function (p) { return verTodos || p.estado === 'ABIERTO'; });
      document.getElementById('pdLista').innerHTML = lista.map(function (p) {
        return '<li data-pedido="' + esc(p.id) + '"><div class="mov-cab"><strong>' + esc(p.folio) + ' · ' + esc(p.cliente) + '</strong><span>' + esc({ ABIERTO: 'Abierto', SURTIDO: 'Surtido', CANCELADO: 'Cancelado' }[p.estado] || p.estado) + '</span></div>' +
          '<div class="sub">Entrega ' + esc(fechaHora(p.fecha_entrega)) + ' · de ' + esc(p.ubicacion) + ' · ' + esc(CLASE_TXT[p.clase] || '') + (p.usuario ? ' · capturó ' + esc(p.usuario) : '') + (p.venta_folio ? ' · nota ' + esc(p.venta_folio) : '') + '</div>' +
          '<ul class="sub">' + p.renglones.map(function (x) { return '<li>' + esc(x.cantidad) + ' ' + esc(unidadTxt(x.unidad, x.cantidad)) + ' ' + esc(x.nombre) + (p.estado === 'ABIERTO' ? ' · apartadas ' + esc(x.apartadas) + (x.faltan ? ', faltan ' + esc(x.faltan) : '') : '') + '</li>'; }).join('') + '</ul>' +
          (p.total !== undefined && (p.estado === 'ABIERTO' || p.pagado > 0) ? '<div class="cant"><span>Total: <b>' + esc(dinero(p.total)) + '</b></span>' + (p.pagado > 0 ? '<span>Pagado: <b>' + esc(dinero(p.pagado)) + '</b></span><span>Falta: <b>' + esc(dinero(Math.max(0, redondo(p.total - p.pagado)))) + '</b></span>' : '') + '</div>' : '') +
          (p.estado === 'ABIERTO' ? '<div class="acciones">' + (surtir ? '<button type="button" class="btn-chico" data-fresco="1" data-surtir="' + esc(p.id) + '">Surtir (hacer la nota)</button>' : '') +
            (puedeP('cobrar', 'EDITAR') && p.total - (p.pagado || 0) > 0.005 ? '<button type="button" class="btn-chico" data-fresco="1" data-pagar="' + esc(p.id) + '">Registrar pago</button>' : '') +
            (editar ? '<button type="button" class="btn-chico" data-fresco="1" data-cancelar="' + esc(p.id) + '">Cancelar pedido</button>' : '') + '</div>' : '') + '</li>';
      }).join('') || '<li>No hay pedidos abiertos.</li>';
      Array.prototype.forEach.call(caja.querySelectorAll('[data-surtir]'), function (b) {
        b.onclick = function () {
          var p = r.pedidos.filter(function (x) { return x.id === b.dataset.surtir; })[0];
          var c = carritoNuevo('venta');
          c.ubicacion_id = p.ubicacion_id; c.cliente_id = p.cliente_id; c.clase = p.clase; c.pedido_id = p.id; c.pedido_folio = p.folio; c.pedido_ub = p.ubicacion_id; c.pedido_pagado = p.pagado || 0; c.descuento = descuentoDePrecios(p.renglones);
          c.pedido_aparta = {};
          p.renglones.forEach(function (x) {
            var ap = c.pedido_aparta[x.producto_id] || (c.pedido_aparta[x.producto_id] = { F: 0, NF: 0 }), deF = x.apart_f !== undefined ? Number(x.apart_f) : (p.clase === 'F' ? Number(x.apartadas) : 0);
            ap.F += deF; ap.NF += Number(x.apartadas) - deF;
            c.lineas.push({ producto_id: x.producto_id, unidad: x.unidad, cantidad: x.cantidad, precio: x.precio, lote_id: '' });
          });
          borradorAlSalir(); // v17: si había una venta a medias, se queda en Borradores
          ponerCarrito(c); estado.irAPaso = 3;
          history.replaceState({ p: 'ventas', n: nivel(), sub: 'vender' }, '');
          mostrar({ p: 'ventas', n: nivel(), sub: 'vender' });
        };
      });
      Array.prototype.forEach.call(caja.querySelectorAll('[data-pagar]'), function (b) { b.onclick = function () { ventanaPagarPedido(r.pedidos.filter(function (x) { return x.id === b.dataset.pagar; })[0], cargar); }; });
      Array.prototype.forEach.call(caja.querySelectorAll('[data-cancelar]'), function (b) {
        b.onclick = function () {
          pedirMotivoSolo('Cancelar pedido', 'Lo apartado se libera.', 'Cancelar pedido', function (m) {
            return llamar('cancelarPedido', { id: b.dataset.cancelar, motivo: m }).then(function (x) { avisar('Pedido cancelado.' + (x && x.a_favor > 0 ? ' Lo que ya pagó (' + dinero(x.a_favor) + ') quedó a favor del cliente.' : '')); cargarDatosVentas().catch(function () {}); cargar(); });
          });
        };
      });
    }
    function cargar() {
      return alInstante('listarPedidos', {}, cajaDe('pdLista', gen), pintar, function (e) { if (vigente(gen)) document.getElementById('pdLista').innerHTML = '<li class="error-txt">' + esc(errorTexto(e)) + '</li>'; });
    }
    estado.repintar = cargar;
    var b;
    if ((b = document.getElementById('pdNuevo'))) b.onclick = function () {
      var c = carrito();
      if (c.modo !== 'pedido') {
        var habia = c.lineas.length > 0;
        if (habia && !guardarBorradorVenta(c)) { avisar('Hay una venta en curso y no se pudo guardar como borrador: termínala o empieza de nuevo en Vender.', true); return; }
        ponerCarrito(carritoNuevo('pedido'));
        if (habia) avisar('La venta que tenías a medias quedó en Borradores.');
      }
      if (!puedeP('ventas', 'EDITAR')) { history.replaceState({ p: 'ventas', n: nivel(), sub: 'pedidos', capturar: true }, ''); apVender(caja, gen, st); return; }
      history.replaceState({ p: 'ventas', n: nivel(), sub: 'vender' }, '');
      mostrar({ p: 'ventas', n: nivel(), sub: 'vender' });
    };
    document.getElementById('pdTodos').onclick = function () { st.todos = !verTodos; recordar({ todos: st.todos }); apPedidos(caja, gen, st); };
    if (st.capturar && editar) { apVender(caja, gen, st); return; }
    cargar();
  }

  /** v13: pago adelantado de un pedido: se descuenta solo al surtirlo. */
  function ventanaPagarPedido(p, alGuardar) {
    var falta = redondo(p.total - (p.pagado || 0)), forma = '', comp = {}, envio = nuevoClienteId();
    var cuerpo = ventana({ titulo: 'Pago del pedido ' + p.folio, html: '<form id="fPp"><p>' + esc(p.cliente) + '</p><p class="sub">Total ' + esc(dinero(p.total)) + (p.pagado > 0 ? ' · ya pagó ' + esc(dinero(p.pagado)) : '') + ' · falta ' + esc(dinero(falta)) + '</p>' +
      '<label for="ppImp">Importe</label><div class="con-boton"><input id="ppImp" type="number" min="0.01" step="0.01" inputmode="decimal" required placeholder="Cuánto paga"><button type="button" class="btn-chico" id="ppTodo">Todo</button></div>' +
      '<label>Forma de pago</label><div class="chips" id="ppFp">' + (dv().formas_pago || []).map(function (f) { return '<button type="button" class="chip" data-fp="' + f + '">' + esc(nombreMetodo(f)) + '</button>'; }).join('') + '</div><div id="ppTransfCaja"></div>' +
      '<p class="sub">Se descuenta solo al surtir el pedido. Si se cancela, queda a favor del cliente.</p>' +
      '<div class="fila botones"><button type="button" class="btn sec" id="ppNo">Cancelar</button><button type="submit" class="btn">Registrar pago</button></div></form>' });
    var imp = document.getElementById('ppImp');
    document.getElementById('ppNo').onclick = function () { cerrarVentana(); };
    document.getElementById('ppTodo').onclick = function () { imp.value = falta; };
    Array.prototype.forEach.call(cuerpo.querySelectorAll('#ppFp button'), function (b) {
      b.onclick = function () {
        forma = b.dataset.fp; Array.prototype.forEach.call(cuerpo.querySelectorAll('#ppFp button'), function (x) { x.classList.toggle('activo', x === b); });
        var k = document.getElementById('ppTransfCaja');
        if (forma !== 'TRANSFERENCIA') k.innerHTML = ''; else if (!k.innerHTML) { k.innerHTML = htmlTransferencia('pp', comp); conectarTransferencia('pp', comp); }
      };
    });
    cuerpo.querySelector('#fPp').onsubmit = function (ev) {
      ev.preventDefault();
      var monto = redondo(imp.value);
      if (!(monto > 0)) return avisar('Escribe cuánto pagó.', true);
      if (monto > falta + 0.005) return avisar('Del pedido faltan ' + dinero(falta) + '. No se puede cobrar más.', true);
      if (!forma) return avisar('Elige cómo pagó.', true);
      if (faltaComprobante(forma, monto, comp)) return avisar('Pon la clave de rastreo o la captura de la transferencia.', true);
      var b = this.querySelector('button[type=submit]'); enviando(b, true);
      var d = { id: p.id, importe: monto, forma_pago: forma, envio_id: envio };
      if (forma === 'TRANSFERENCIA' && comp.rastreo) d.rastreo = comp.rastreo;
      llamar('pagarPedido', d).then(function (r) {
        if (forma === 'TRANSFERENCIA') mandarCaptura(envio, comp.imagen);
        var resta = redondo(r.total - r.pagado), cl = clientePorId(p.cliente_id) || { nombre: p.cliente, telefono: '' };
        avisar('Pago del pedido ' + p.folio + ' registrado.');
        cerrarVentana(false, function () {
          alGuardar();
          ventanaRecibo(cl, { cliente: p.cliente, fecha: fechaLocal(Date.now()), folio: r.recibo, monto: monto, forma: forma, partes: [{ folio: '', texto: 'Anticipo del pedido ' + p.folio + (resta > 0.005 ? ' (faltan ' + dinero(resta) + ')' : ' (pagado completo)') }], saldo: null }, true);
        });
      }).catch(function (e) { enviando(b, false); avisarError(e); });
    };
  }

  /** '2026-12' → 'diciembre de 2026'. */
  function mesTxt(m) { var x = /^(\d{4})-(\d{2})/.exec(String(m || '')); return x ? MESES_LARGO[Number(x[2]) - 1] + ' de ' + x[1] : String(m || ''); }

  /** Pregunta antes de algo importante. accion(boton) se encarga de cerrar la ventana. */
  function confirmar(titulo, html, boton, accion, peligro) {
    ventana({ titulo: titulo, html: html + '<div class="fila botones"><button type="button" class="btn sec" id="cfNo">Regresar</button><button type="button" class="btn' + (peligro ? ' peligro' : '') + '" id="cfSi">' + esc(boton) + '</button></div>' });
    document.getElementById('cfNo').onclick = function () { cerrarVentana(); };
    document.getElementById('cfSi').onclick = function () { accion(this); };
  }

  function pedirMotivoSolo(titulo, ayuda, boton, accion) {
    var cuerpo = ventana({ titulo: titulo, html: '<form id="fMot2"><p class="sub">' + esc(ayuda) + '</p><label for="mo2">Motivo (opcional)</label><input id="mo2" maxlength="200">' +
      '<div class="fila botones"><button type="button" class="btn sec" id="mo2No">Regresar</button><button type="submit" class="btn peligro">' + esc(boton) + '</button></div></form>' });
    document.getElementById('mo2No').onclick = function () { cerrarVentana(); };
    cuerpo.querySelector('#fMot2').onsubmit = function (ev) {
      ev.preventDefault();
      var b = this.querySelector('button[type=submit]'); enviando(b, true);
      accion(document.getElementById('mo2').value.trim()).then(function () { cerrarVentana(); }).catch(function (e) { enviando(b, false); avisarError(e); });
    };
  }

  // ---------- solicitudes (las aprueba el administrador) ----------

  function apSolicitudes(caja, gen) {
    caja.innerHTML = '<ul class="lista" id="soLista"><li>Cargando…</li></ul>';
    function cargar() {
      alInstante('listarSolicitudes', {}, cajaDe('soLista', gen), function (lista) {
        if (!vigente(gen)) return;
        var pend = lista.filter(function (s) { return s.estado === 'PENDIENTE'; }), otras = lista.filter(function (s) { return s.estado !== 'PENDIENTE'; }).slice(0, 20);
        document.getElementById('soLista').innerHTML = (pend.length ? '' : '<li>No hay solicitudes pendientes.</li>') + pend.concat(otras).map(function (s) {
          return '<li><div class="mov-cab"><strong>' + esc(SOLICITUD_TXT[s.tipo] || s.tipo) + ' · ' + esc(s.folio) + '</strong><span>' + esc(dinero(s.total)) + '</span></div>' +
            '<div class="sub">' + esc(s.cliente || 'Mostrador') + ' · pidió ' + esc(s.solicita) + ' · ' + esc(fechaHora(s.fecha)) + '</div><div>Motivo: ' + esc(s.motivo) + '</div>' +
            (s.renglones.length ? '<ul class="sub">' + s.renglones.map(function (r) { return '<li>' + esc(cuantas(r.piezas, 'pieza')) + ' de ' + esc(r.nombre) + '</li>'; }).join('') + '</ul>' : '') +
            (s.estado === 'PENDIENTE' ? (puedeP('aprobar', 'EDITAR') ? '<div class="acciones"><button type="button" class="btn-chico" data-fresco="1" data-aprobar="' + esc(s.id) + '">Aprobar</button><button type="button" class="btn-chico" data-fresco="1" data-rechazar="' + esc(s.id) + '">Rechazar</button></div>' : '<div class="sub">Pendiente: la revisa Dirección.</div>')
              : '<div class="sub">' + esc(s.estado === 'APROBADA' ? 'Aprobada' : 'Rechazada') + (s.nota ? ': ' + esc(s.nota) : '') + '</div>') + '</li>';
        }).join('');
        Array.prototype.forEach.call(caja.querySelectorAll('[data-aprobar],[data-rechazar]'), function (b) {
          b.onclick = function () {
            if (b.dataset.aprobar) return aprobarSolicitud(lista.filter(function (s) { return s.id === b.dataset.aprobar; })[0], b, cargar);
            enviando(b, true, '…');
            llamar('resolverSolicitud', { id: b.dataset.rechazar, aprobar: false }).then(function () { avisar('Rechazada.'); cargar(); }).catch(function (e) { enviando(b, false); avisarError(e); });
          };
        });
      }, function (e) { if (vigente(gen)) document.getElementById('soLista').innerHTML = '<li class="error-txt">' + esc(errorTexto(e)) + '</li>'; });
    }
    estado.repintar = cargar;
    cargar();
  }

  // ---------- por facturar ----------

  function apFacturar(caja, gen) {
    var editar = puedeP('facturar', 'EDITAR');
    caja.innerHTML = '<p class="sub">Notas facturadas que falta facturar en el sistema del SAT. Sin RFC van a público en general. Toca una nota para ver sus productos y su IVA.</p><div class="panel"><h3 id="pfResumen">Cargando…</h3><div id="pfIva"></div></div><ul class="lista" id="pfLista"><li>Cargando…</li></ul>' +
      (editar ? '<button type="button" class="btn" id="pfMarcar" disabled>Marcar como facturadas</button>' : '');
    var ventas = [], alDia = false;
    function marcadas() { return Array.prototype.filter.call(caja.querySelectorAll('[data-pf]'), function (x) { return x.checked; }).map(function (x) { return x.dataset.pf; }); }
    function resumen() {
      var ids = marcadas();
      function neto(v) { return v.neto !== undefined ? v.neto : v.total; } // v13: menos lo devuelto
      var tot = ventas.filter(function (v) { return ids.indexOf(v.id) >= 0; }).reduce(function (s, v) { return s + neto(v); }, 0);
      document.getElementById('pfResumen').textContent = ventas.length + ' por facturar · ' + dinero(ventas.reduce(function (s, v) { return s + neto(v); }, 0)) + (ids.length ? ' · elegidas ' + ids.length + ' por ' + dinero(tot) : '');
      // v11: IVA de lo elegido (o de todo), solo lo que lo lleva.
      var base = ids.length ? ventas.filter(function (v) { return ids.indexOf(v.id) >= 0; }) : ventas;
      var suma = { base16: 0, iva16: 0, base0: 0, exento: 0 };
      base.forEach(function (v) { if (v.iva) Object.keys(suma).forEach(function (k) { suma[k] = redondo(suma[k] + (Number(v.iva[k]) || 0)); }); });
      var pi = document.getElementById('pfIva');
      if (pi) pi.innerHTML = base.length ? '<div class="sub">' + (ids.length ? 'IVA de las elegidas:' : 'IVA de todas:') + '</div><div class="cifras">' +
        [['Base 16 %', suma.base16], ['IVA 16 %', suma.iva16], ['Tasa 0 %', suma.base0], ['Exento', suma.exento]].filter(function (x) { return x[1]; }).map(function (x) { return '<div><span>' + x[0] + '</span><b>' + esc(dinero(x[1])) + '</b></div>'; }).join('') + '</div>' : '';
      var b = document.getElementById('pfMarcar');
      if (b) b.disabled = !ids.length || !alDia;
    }
    function cargar() {
      alInstante('listarVentas', { por_facturar: 'SI' }, cajaDe('pfLista', gen), function (r, viejo) {
        if (!vigente(gen)) return;
        var ya = marcadas();
        ventas = r.ventas; alDia = !viejo;
        ventas.forEach(function (v) { notasVistas[v.id] = v; });
        // v14: aparte lo que se factura a cada cliente y lo que va a público en general.
        function renglon(v) {
          return '<li class="pf-nota">' + (editar ? '<input type="checkbox" class="pf-casilla" data-pf="' + esc(v.id) + '" aria-label="Elegir la nota ' + esc(v.folio) + '">' : '') +
            '<div class="clic pf-texto" data-venta="' + esc(v.id) + '"><div class="mov-cab"><strong>' + esc(v.folio) + '</strong><b>' + esc(dinero(v.neto !== undefined ? v.neto : v.total)) + '</b></div><div class="fa-quien c-cli">' + ico('cliente') + '<span>' + esc(v.cliente || 'Mostrador') + '</span></div>' +
            (v.devuelto ? ' <span class="sub">(' + esc(dinero(v.total)) + ' menos ' + esc(dinero(v.devuelto)) + ' devueltos)</span><br>' : '') +
            '<span class="sub">' + esc(fechaHora(v.fecha_tel || v.fecha)) + ' · ' + (v.rfc ? 'RFC ' + esc(v.rfc) : 'público en general') + '</span>' +
            (v.iva ? '<br><span class="sub">' + (v.iva.iva16 ? 'IVA 16 %: ' + esc(dinero(v.iva.iva16)) : 'Sin IVA de 16 %') + (v.iva.base0 ? ' · tasa 0 %: ' + esc(dinero(v.iva.base0)) : '') + (v.iva.exento ? ' · exento: ' + esc(dinero(v.iva.exento)) : '') + '</span>' : '') + '</div></li>';
        }
        document.getElementById('pfLista').innerHTML = [[ventas.filter(function (v) { return v.rfc; }), 'Al cliente, con su RFC', 'rfc'], [ventas.filter(function (v) { return !v.rfc; }), 'Público en general', 'pg']].map(function (g) {
          return g[0].length ? '<li class="pf-grupo"><div class="mov-cab"><strong>' + g[1] + '</strong><b>' + esc(dinero(redondo(g[0].reduce(function (t, v) { return t + (v.neto !== undefined ? v.neto : v.total); }, 0)))) + '</b></div><div class="sub">' + cuantas(g[0].length, 'nota') + (editar ? ' · <button type="button" class="enlace" data-grupo="' + g[2] + '">Elegir todas</button>' : '') + '</div></li>' + g[0].map(renglon).join('') : '';
        }).join('') || '<li>No hay notas por facturar.</li>';
        Array.prototype.forEach.call(caja.querySelectorAll('[data-grupo]'), function (b) {
          b.onclick = function () { ventas.forEach(function (v) { if (!!v.rfc === (b.dataset.grupo === 'rfc')) { var x = caja.querySelector('[data-pf="' + v.id + '"]'); if (x) x.checked = true; } }); resumen(); };
        });
        Array.prototype.forEach.call(caja.querySelectorAll('[data-pf]'), function (x) { x.onchange = resumen; });
        Array.prototype.forEach.call(caja.querySelectorAll('.pf-texto[data-venta]'), function (d) { d.onclick = function () { detalleNota(d.dataset.venta, gen, cargar); }; });
        Array.prototype.forEach.call(caja.querySelectorAll('[data-pf]'), function (x) { if (ya.indexOf(x.dataset.pf) >= 0) x.checked = true; });
        resumen();
      }, function (e) { if (vigente(gen)) document.getElementById('pfLista').innerHTML = '<li class="error-txt">' + esc(errorTexto(e)) + '</li>'; })
        .then(function (r) { if (r && vigente(gen)) { alDia = true; resumen(); } });
    }
    var b = document.getElementById('pfMarcar');
    if (b) b.onclick = function () {
      var ids = marcadas();
      var cuerpo = ventana({ color: 'c-fac', titulo: 'Marcar facturadas', html: '<form id="fFac"><p class="sub">' + ids.length + ' notas. Escribe el folio de la factura que hiciste en el sistema del SAT.</p>' +
        '<label for="faFolio">Folio de la factura</label><input id="faFolio" maxlength="60" required>' +
        '<div class="fila botones"><button type="button" class="btn sec" id="faNo">Cancelar</button><button type="submit" class="btn">Marcar</button></div></form>' });
      document.getElementById('faNo').onclick = function () { cerrarVentana(); };
      cuerpo.querySelector('#fFac').onsubmit = function (ev) {
        ev.preventDefault();
        var folio = document.getElementById('faFolio').value.trim();
        if (!folio) return avisar('Escribe el folio de la factura.', true);
        var bt = this.querySelector('button[type=submit]'); enviando(bt, true);
        llamar('marcarFacturada', { ids: ids.join(','), factura: folio }).then(function (r) {
          avisar(r.marcadas + (r.marcadas === 1 ? ' nota marcada' : ' notas marcadas') + ' como facturada.');
          cerrarVentana(false, cargar);
        }).catch(function (e) { enviando(bt, false); avisarError(e); });
      };
    };
    estado.repintar = cargar;
    cargar();
  }

  // ---------- cierre de ruta ----------

  function apRuta(caja, gen, st) {
    var cams = estado.ubicaciones.filter(function (u) { return u.tipo === 'CAMIONETA' && u.activo === 'SI'; });
    var propia = miCamioneta();
    if (!puedeP('cierre_ruta', 'VER')) cams = propia ? [propia] : [];
    var soloMia = rolEf() === 'VENDEDOR'; // v13: el vendedor no escoge camioneta: es la suya de ese día
    if (!cams.length) { caja.innerHTML = '<div class="panel"><p>No hay camionetas.</p></div>'; return; }
    var cam = cams.some(function (u) { return u.id === st.cam; }) ? st.cam : (propia || cams[0]).id;
    var dia = st.dia || hoyMas(0);
    caja.innerHTML = '<div class="panel"><div class="fila que-ruta"><div><label' + (soloMia ? '' : ' for="rtCam"') + '>Camioneta</label>' + (soloMia ? '<div class="fijo" id="rtCamFija"><strong>' + esc(nombreUbicacion(cam)) + '</strong> <span class="sub">(tu camioneta)</span></div>' : '<select id="rtCam">' + opciones(cams.map(function (u) { return { valor: u.id, texto: u.nombre }; }), cam) + '</select>') + '</div>' +
      '<div><label for="rtDia">Día</label><input id="rtDia" type="date" value="' + esc(dia) + '"></div></div></div><div id="rtCuerpo"><p>Cargando…</p></div>';
    unaOpcion(document.getElementById('rtCam'));
    function pintar(r) { if (vigente(gen)) conAbiertos(document.getElementById('rtCuerpo'), function () { pintarCierre(r); }); }
    function pintarCierre(r) {
      ['cobrado', 'gastos', 'resurtir', 'devoluciones'].forEach(function (k) { if (!Array.isArray(r[k])) r[k] = []; }); // cierres guardados antes de la v14
      var esPropia = soloMia || (propia && propia.id === r.ubicacion_id), recibe = puedeP('cierre_ruta', 'EDITAR');
      if (soloMia && document.getElementById('rtCamFija')) document.getElementById('rtCamFija').firstChild.textContent = r.ubicacion;
      var entrega = r.entregas.filter(function (x) { return x.estado === 'ENTREGADO'; })[0];
      var recibida = r.entregas.filter(function (x) { return x.estado === 'RECIBIDO'; })[0];
      var porRevisar = r.gastos.filter(function (g) { return g.estado === 'POR_REVISAR'; }).length;
      var debe = Math.max(0, r.efectivo_esperado);
      function dif(x, y) { var d = redondo(x - y); return Math.abs(d) < 0.005 ? 'cuadra' : (d > 0 ? 'sobran ' : 'faltan ') + dinero(Math.abs(d)); }
      // Lo que queda en la camioneta (de las existencias guardadas).
      var queda = {};
      ((estado.ex && estado.ex.filas) || []).forEach(function (e) { if (e.ubicacion_id === r.ubicacion_id) queda[e.producto_id] = (queda[e.producto_id] || 0) + e.F + e.NF; });
      var quedaIds = Object.keys(queda).filter(function (id) { return queda[id]; }).sort(function (a, b) { return ((productoPorId(a) || {}).nombre || '').localeCompare((productoPorId(b) || {}).nombre || ''); });
      document.getElementById('rtCuerpo').innerHTML = '<div class="panel cierre"><div class="mov-cab"><span><strong>' + esc(r.ubicacion) + '</strong>' + (r.vendedor ? ' · ' + esc(r.vendedor) : '') + ' · ' + esc(fechaDMA(r.dia)) + '</span><button type="button" class="btn-chico" id="rtImprimir">' + ico('imprimir') + ' Imprimir</button></div>' +
        '<p class="debe">' + (r.efectivo_esperado < -0.005 ? (esPropia ? 'Pusiste ' : 'Puso ') + '<b>' + esc(dinero(-r.efectivo_esperado)) + '</b> de ' + (esPropia ? 'tu' : 'su') + ' bolsa' : (esPropia ? 'Debes entregar ' : 'Debe entregar ') + '<b>' + esc(dinero(r.efectivo_esperado)) + '</b>') + '</p>' + htmlCuentas(r, !esPropia) +
        (r.cerrado ? '<p class="sub">Así quedó al entregarlo: lo que pase después ya no lo cambia.</p>' : '') +
        (r.despues ? '<div class="nota-caja">' + (r.despues === 1 ? '1 nota o cobro de ese día se hizo' : r.despues + ' notas o cobros de ese día se hicieron') + ' después de entregar: ' + (r.despues === 1 ? 'va' : 'van') + ' en el siguiente cierre.' + (!recibida && esPropia ? ' Si todavía traes ese dinero contigo, toca "Corregir entrega" y entra en este.' : '') + '</div>' : '') +
        (esPropia && !recibida && ['registrarVenta', 'registrarAbono', 'registrarGasto', 'registrarCompraRuta'].some(function (a) { return enCola(a).length; }) ? '<div class="conflicto" role="alert">Tienes ventas, cobros o gastos sin enviar: todavía no están en este cierre. Espera a tener señal antes de entregarlo.</div>' : '') +
        // v17: lo que se quedó a medias tampoco está en el cierre.
        (esPropia && !recibida && borradores().length ? '<div class="nota-caja">Tienes ' + (borradores().length === 1 ? '1 venta' : borradores().length + ' ventas') + ' en borrador sin cerrar: no cuentan en este cierre. Si ya las entregaste, ciérralas en Vender.</div>' : '') +
        (recibida ? '<div class="resumen">Contó ' + esc(r.vendedor || 'el vendedor') + ': <b>' + esc(dinero(recibida.entregado)) + '</b><br>Contó ' + esc(recibida.recibe || 'Dirección') + ': <b>' + esc(dinero(recibida.recibido)) + '</b> · ' + esc(dif(recibida.recibido, Math.max(0, recibida.esperado))) + '</div>' : '') +
        (entrega ? '<div class="nota-caja">' + esc(r.vendedor || 'El vendedor') + ' contó <b>' + esc(dinero(entrega.entregado)) + '</b> · ' + esc(dif(entrega.entregado, Math.max(0, entrega.esperado))) + ' · ' + esc(fechaHora(entrega.fecha)) + (entrega.nota ? ' · ' + esc(entrega.nota) : '') + '</div>' : '') +
        (!recibida && esPropia ? '<form id="fEnt"><label for="rtEf">Cuenta el efectivo. ¿Cuánto traes?</label><input id="rtEf" type="number" min="0" step="0.01" inputmode="decimal" placeholder="Lo que contaste" value="' + esc(entrega ? entrega.entregado : '') + '">' +
          '<label for="rtNota">Nota (opcional)</label><input id="rtNota" maxlength="200"><div id="rtAviso"></div><button type="submit" class="btn">' + (entrega ? 'Corregir entrega' : 'Entregar cierre') + '</button></form>' : '') +
        (!recibida && entrega && recibe ? '<form id="fRec"><label for="rtRec">¿Cuánto contaste tú?</label><input id="rtRec" type="number" min="0" step="0.01" inputmode="decimal" placeholder="Cuéntalo otra vez">' +
          '<label for="rtRecNota">Nota (opcional)</label><input id="rtRecNota" maxlength="200"><div id="rtRecAviso"></div><button type="submit" class="btn"' + (porRevisar ? ' disabled' : '') + '>Recibir cierre</button>' + (porRevisar ? '<p class="sub">Antes revisa lo pagado en ruta: ' + (porRevisar === 1 ? 'falta 1.' : 'faltan ' + porRevisar + '.') + '</p>' : '') + '</form>' : '') + '</div>' +
        '<div class="panel" id="rtGastos"><h3>Pagado en ruta</h3>' + (esPropia && !recibida && !entrega && puedeP('gastos_ruta', 'EDITAR') ? '<div class="acciones"><button type="button" class="btn-chico" id="rtGasto">Agregar gasto</button><button type="button" class="btn-chico" id="rtCompra">Compré un producto</button></div>' : '') +
          htmlGastos(r, { revisar: recibe && !recibida && !!entrega, quitar: esPropia && !entrega && !recibida }) + '</div>' +
        (r.sin_detalle ? '<div class="panel"><p class="sub">Fueron tantas notas que de este cierre solo se guardaron los totales. Las notas están en Ventas > Notas.</p></div>' :
          '<div class="panel"><h3>' + (esPropia ? 'Lo que cobré' : 'Lo que cobró') + '</h3>' + htmlCobrado(r) + '</div>') +
        '<div class="panel"><h3>Para resurtir la camioneta</h3><p class="sub">Lo vendido este día, menos lo que se compró en ruta.</p>' + htmlResurtir(r) +
          (esPropia && r.resurtir.length && puedeP('surtir_propia', 'EDITAR') ? '<button type="button" class="btn sec" id="rtSurtir">Resurtir mi camioneta</button>' : '') + '</div>' +
        '<details class="panel"><summary>Notas del día (' + r.notas.length + ') · vendido ' + esc(dinero(r.total_vendido)) + (r.credito ? ' · a crédito ' + esc(dinero(r.credito)) : '') + (r.canceladas ? ' · canceladas ' + r.canceladas : '') + '</summary><ul class="lista">' + r.notas.map(function (n) {
          return '<li' + (n.id ? ' class="clic" data-venta="' + esc(n.id) + '"' : '') + '><div class="mov-cab"><strong>' + esc(n.folio) + '</strong><span>' + esc(dinero(n.total)) + '</span></div><div class="sub">' + esc(n.cliente) + ' · ' + esc(n.forma === 'CREDITO' ? 'Crédito' : 'Contado ' + (nombreMetodo(n.forma_pago))) + (n.estado !== 'ACTIVA' ? ' · cancelada' : '') + '</div></li>';
        }).join('') + '</ul></details>' +
        (r.devoluciones.length ? '<details class="panel" open><summary>Regresado a clientes (' + r.devoluciones.length + ')</summary><ul class="lista">' + r.devoluciones.map(function (d) {
          return '<li class="clic" data-venta="' + esc(d.venta_id) + '">Nota ' + esc(d.folio) + ' · ' + (d.tipo === 'CANCELACION' ? 'cancelada' : 'devolución') + ' · −' + esc(dinero(d.importe)) + ' · ' + esc(nombreMetodo(d.forma_pago)) + '</li>'; }).join('') + '</ul></details>' : '') +
        '<details class="panel"><summary>Queda en la camioneta (' + quedaIds.length + ' productos)</summary><ul class="lista">' + quedaIds.map(function (id) {
          var p = productoPorId(id); return '<li>' + esc(p ? p.nombre : 'Producto') + ': <b>' + cantidadTexto(queda[id], p) + '</b></li>';
        }).join('') + '</ul>' + (estado.ex ? '<p class="sub">Existencias de ' + esc(haceCuanto(estado.ex.t)) + '.</p>' : '') + '</details>';
      conectarNotas(document.getElementById('rtCuerpo'), gen, cargar);
      conectarGastos(document.getElementById('rtGastos'), r, cargar);
      function alTocar(id, hacer) { var b = document.getElementById(id); if (b) b.onclick = hacer; }
      alTocar('rtImprimir', function () { imprimirHoja(hojaCierre(r)); });
      alTocar('rtGasto', function () { ventanaGasto({ ubicacion_id: soloMia ? '' : r.ubicacion_id, alGuardar: cargar }); });
      alTocar('rtCompra', function () { ventanaCompra({ ubicacion_id: soloMia ? '' : r.ubicacion_id, alGuardar: cargar }); });
      alTocar('rtSurtir', function () { abrir({ p: 'surtir', id: r.ubicacion_id }); });
      // Si no cuadra, primero pide contar otra vez; la segunda se guarda como está, con su diferencia.
      function contar(form, campo, aviso, contra, guardar) {
        var otra = false;
        document.getElementById(campo).oninput = function () { otra = false; document.getElementById(aviso).innerHTML = ''; };
        form.onsubmit = function (ev) {
          ev.preventDefault();
          var el = document.getElementById(campo), n = redondo(el.value);
          if (el.value.trim() === '' || !(n >= 0)) return avisar('Escribe cuánto contaste.', true);
          if (Math.abs(n - contra) > 0.005 && !otra) {
            otra = true;
            document.getElementById(aviso).innerHTML = '<div class="conflicto" role="alert">' + (n > contra ? 'Sobran ' : 'Faltan ') + esc(dinero(Math.abs(n - contra))) + '. Cuéntalo otra vez. Si está bien, toca el botón de nuevo y queda anotada la diferencia.</div>';
            return;
          }
          guardar(n, form.querySelector('button[type=submit]'));
        };
      }
      var f = document.getElementById('fEnt');
      if (f) contar(f, 'rtEf', 'rtAviso', debe, function (n, b) {
        enviando(b, true);
        llamar('entregarCierre', { ubicacion_id: r.ubicacion_id, dia: r.dia, efectivo: n, nota: document.getElementById('rtNota').value }).then(function (x) { avisar('Cierre entregado. Falta que Dirección lo cuente.'); pintar(x); })
          .catch(function (e) { enviando(b, false); avisarError(e); });
      });
      var g = document.getElementById('fRec');
      if (g) contar(g, 'rtRec', 'rtRecAviso', entrega.entregado, function (n, b) {
        enviando(b, true);
        llamar('recibirCierre', { id: entrega.id, recibido: n, nota: document.getElementById('rtRecNota').value }).then(function (x) { avisar('Cierre recibido.'); pintar(x); })
          .catch(function (e) { enviando(b, false); avisarError(e); });
      });
    }
    function cargar() {
      if (!document.getElementById('rtDia')) return;
      var d = document.getElementById('rtDia').value;
      alInstante('cierreRuta', soloMia ? { mia: true, dia: d } : { ubicacion_id: document.getElementById('rtCam').value, dia: d }, cajaDe('rtCuerpo', gen), pintar, function (e) { if (vigente(gen)) document.getElementById('rtCuerpo').innerHTML = '<p class="error-txt">' + esc(errorTexto(e)) + '</p>'; });
    }
    ['rtCam', 'rtDia'].forEach(function (id) { var el = document.getElementById(id); if (el) el.onchange = function () { recordar({ cam: soloMia ? cam : document.getElementById('rtCam').value, dia: document.getElementById('rtDia').value }); document.getElementById('rtCuerpo').innerHTML = '<p>Cargando…</p>'; cargar(); }; });
    // Mientras se escribe lo contado, no se vuelve a dibujar por detrás.
    estado.repintar = function () { var a = document.activeElement; if (!(a && a.closest && a.closest('#rtCuerpo form'))) cargar(); };
    cargar();
  }

  // ---------- cierre de mes ----------

  function apMes(caja, gen, st) {
    var mes = st.mes || hoyMas(0).slice(0, 7);
    caja.innerHTML = '<div class="panel"><label for="msMes">Mes</label><input id="msMes" type="month" value="' + esc(mes) + '">' +
      '<p class="sub">Compara lo comprado con factura contra lo vendido con factura. Lo que salió de lo facturado en ventas sin factura se propone facturar a público en general. Lo revisa Facturación; el criterio lo valida el contador.</p></div><div id="msCuerpo"><p>Cargando…</p></div>';
    function pintar(r) { if (vigente(gen)) conAbiertos(document.getElementById('msCuerpo'), function () { pintarMes(r); }); }
    function pintarMes(r) {
      document.getElementById('msCuerpo').innerHTML = '<div class="panel">' +
        '<h3>Compras facturadas</h3><p>' + r.compras.entradas + ' entradas' + (r.compras.total !== null ? ' · ' + esc(dinero(r.compras.total)) : '') + '</p>' +
        '<h3>Ventas facturadas</h3><p>' + r.facturadas.ventas + ' notas · ' + esc(dinero(r.facturadas.total)) + (r.facturadas.por_facturar ? ' · ' + r.facturadas.por_facturar + ' aún por facturar' : '') +
          (r.facturadas.sin_rfc ? '<br><span class="sub">' + r.facturadas.sin_rfc + ' sin RFC (público en general): ' + esc(dinero(r.facturadas.total_sin_rfc)) + '</span>' : '') + (r.facturadas.devuelto ? '<br><span class="sub">Ya se restaron ' + esc(dinero(r.facturadas.devuelto)) + ' de devoluciones.</span>' : '') + '</p>' +
        '<h3>Salió de lo facturado sin factura</h3><p>' + cuantas(r.sin_factura_de_facturado.piezas, 'pieza') + ' en ' + cuantas(r.sin_factura_de_facturado.ventas, 'nota') + '</p>' +
        '<div class="resumen"><strong>Propuesta: facturar a público en general ' + esc(dinero(r.propuesta_publico_general)) + '</strong></div>' +
        (r.sin_aclarar ? '<div class="nota-caja">' + (r.sin_aclarar === 1 ? 'Falta aclarar 1 venta' : 'Faltan aclarar ' + r.sin_aclarar + ' ventas') + ' con piezas que el vendedor traía y el sistema no tenía (en Revisar). Conviene aclararlo antes de cerrar.</div>' : '') +
        (r.revisado ? '<p class="sub">Revisado' + (r.revisado_por && r.revisado_por.nombre ? ' por ' + esc(r.revisado_por.nombre) + ' el ' + esc(fechaHora(r.revisado_por.fecha)) : '') + '.</p>' + (puedeP('facturar', 'EDITAR') ? '<button type="button" class="btn-chico" data-fresco="1" id="msDeshacer">Quitar la marca de revisado</button>' : '') :
          (puedeP('facturar', 'EDITAR') ? (r.terminado === false ? '<p class="sub">Este mes todavía no termina: se marca como revisado cuando acabe.</p>' : '<button type="button" class="btn sec" data-fresco="1" id="msRevisado">Marcar como revisado</button>') : '')) + '</div>' +
        '<details class="panel"><summary>Por producto (' + r.productos.length + ')</summary><div class="tabla-scroll"><table><tr><th>Producto</th><th>Compradas F</th><th>Vendidas F</th><th>Sin factura de F</th><th>Importe</th></tr>' +
        r.productos.map(function (p) { return '<tr class="clic" data-prod="' + esc(p.producto_id) + '"><td>' + esc(p.nombre) + '</td><td>' + p.compradas_f + '</td><td>' + p.vendidas_f + '</td><td>' + p.sin_factura_de_f + '</td><td>' + esc(dinero(p.importe_sin_factura)) + '</td></tr>'; }).join('') +
        '</table></div><p class="sub">Toca un producto para ver las notas que lo vendieron' + (puedeP('costos', 'VER') ? ' y las facturas que lo compraron' : '') + '.</p></details>';
      Array.prototype.forEach.call(document.querySelectorAll('#msCuerpo tr[data-prod]'), function (tr) { tr.onclick = function () { detalleCierreProducto(r.mes, tr.dataset.prod, gen); }; });
      var b = document.getElementById('msRevisado');
      function marcar(boton, deshacer) {
        var d = { mes: r.mes }; if (deshacer) d.deshacer = true;
        enviando(boton, true);
        llamar('revisarCierreMes', d).then(function () { avisar(deshacer ? 'Se quitó la marca de revisado.' : 'Cierre de ' + mesTxt(r.mes) + ' revisado.'); cerrarVentana(false, cargar); }).catch(function (e) { enviando(boton, false); avisarError(e); });
      }
      if (b) b.onclick = function () {
        confirmar('¿Marcar ' + mesTxt(r.mes) + ' como revisado?', '<p>Las notas de ese mes ya no pasarán solas a "Por facturar": si un cliente pide factura después, lo decide Dirección.</p>' + (r.sin_aclarar ? '<p class="error-txt">Todavía hay ' + r.sin_aclarar + ' por aclarar en Revisar.</p>' : ''), 'Marcar como revisado', function (boton) { marcar(boton, false); });
      };
      if ((b = document.getElementById('msDeshacer'))) b.onclick = function () { confirmar('¿Quitar la marca de revisado?', '<p>El cierre de ' + mesTxt(r.mes) + ' vuelve a quedar pendiente.</p>', 'Quitar la marca', function (boton) { marcar(boton, true); }); };
    }
    function cargar() {
      alInstante('cierreMes', { mes: document.getElementById('msMes').value }, cajaDe('msCuerpo', gen), pintar, function (e) { if (vigente(gen)) document.getElementById('msCuerpo').innerHTML = '<p class="error-txt">' + esc(errorTexto(e)) + '</p>'; });
    }
    document.getElementById('msMes').onchange = function () { recordar({ mes: this.value }); document.getElementById('msCuerpo').innerHTML = '<p>Cargando…</p>'; cargar(); };
    estado.repintar = cargar;
    cargar();
  }

  // ===================================================================================
  // ---------- versión 11 ----------
  // ===================================================================================

  // ---------- utilidades ----------

  // Un catálogo con más de estos productos se ve agrupado por categoría cuando no se busca nada.
  var AGRUPAR_DESDE = 30;

  /**
   * Lista agrupada por categoría: cada grupo cerrado; al abrirlo se dibuja por bloques como siempre.
   * v16: `abiertos` ({ categoría: true }) recuerda cuáles abrió la persona: al llegar datos nuevos se quedan abiertos, con lo que ya mostraban.
   */
  function listaAgrupada(ul, mas, items, tarjeta, vacio, alDibujar, abiertos) {
    mas.innerHTML = '';
    ul.classList.remove('tarjetas'); // v12: los grupos van a lo ancho; las tarjetas de cada grupo, en cuadrícula
    abiertos = abiertos || {};
    var grupos = {}, orden = [], antes = {};
    items.forEach(function (p) {
      var k = p.categoria || 'Sin categoría';
      if (!grupos[k]) { grupos[k] = []; orden.push(k); }
      grupos[k].push(p);
    });
    orden.sort(function (a, b) { return a === 'Sin categoría' ? 1 : (b === 'Sin categoría' ? -1 : a.localeCompare(b)); });
    if (!orden.length) { ul.innerHTML = '<li>' + esc(vacio) + '</li>'; return; }
    Array.prototype.forEach.call(ul.querySelectorAll('li[data-cat]'), function (li) { antes[li.dataset.cat] = (li.querySelector('ul') || {})._hechos; });
    ul.innerHTML = orden.map(function (k) {
      return '<li class="grupo" data-cat="' + esc(k) + '"><details' + (abiertos[k] ? ' open' : '') + '><summary><span class="con-sello">' + mosaico({ categoria: k === 'Sin categoría' ? '' : k }) + '<span>' + esc(k) + '</span></span> <b class="contador">' + grupos[k].length + '</b></summary>' +
        '<ul class="lista"></ul><div></div></details></li>';
    }).join('');
    Array.prototype.forEach.call(ul.querySelectorAll('li[data-cat]'), function (li) {
      var d = li.querySelector('details'), k = li.dataset.cat, listo = false;
      function llenar() {
        if (listo) return;
        listo = true;
        var dentro = d.querySelector('ul');
        dentro._hechos = antes[k];
        listaPorBloques(dentro, d.querySelector('div'), grupos[k], tarjeta, vacio, alDibujar);
      }
      if (abiertos[k]) llenar();
      d.addEventListener('toggle', function () {
        if (!d.isConnected) return;
        if (d.open) { abiertos[k] = true; llenar(); } else delete abiertos[k];
        recordar({ abiertas: Object.keys(abiertos) });
      });
    });
  }

  /** Clave de un concepto de factura (igual que el servidor): sin acentos, sin "LOTE…", solo letras y números. */
  function claveConcepto(c) {
    return String(c || '').toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\bLOTE?\b.*$/, '').replace(/[^A-Z0-9]+/g, ' ').trim().slice(0, 120);
  }

  var IVA_TXT = { '16': '16 %', '0': '0 %', EXENTO: 'exento' };
  function textoIva(t) { return IVA_TXT[String(t || '16')] || String(t); }

  /** IVA de una categoría (el que manda el servidor; si no, medicamento 0 % y lo demás 16 %). */
  function ivaDeCategoria(nombre) {
    var c = (estado.categorias || []).filter(function (x) { return normal(x.nombre) === normal(nombre); })[0];
    if (!c) return '16';
    return c.iva_efectivo || c.iva || (c.abrev === 'MED' ? '0' : '16');
  }

  function opcionesIva(valor, categoria) {
    return opciones([{ valor: '', texto: 'El de su categoría (' + textoIva(ivaDeCategoria(categoria)) + ')' }, { valor: '16', texto: '16 %' }, { valor: '0', texto: '0 %' }, { valor: 'EXENTO', texto: 'Exento' }], valor || '');
  }

  /** IVA desglosado de una nota (los precios ya lo incluyen). */
  function htmlIva(x) {
    if (!x) return '';
    var partes = [];
    if (x.base16) partes.push('<span>Base 16 %: <b>' + esc(dinero(x.base16)) + '</b></span><span>IVA 16 %: <b>' + esc(dinero(x.iva16)) + '</b></span>');
    if (x.base0) partes.push('<span>Tasa 0 %: <b>' + esc(dinero(x.base0)) + '</b></span>');
    if (x.exento) partes.push('<span>Exento: <b>' + esc(dinero(x.exento)) + '</b></span>');
    return partes.length ? '<div class="cant iva-desglose">' + partes.join('') + '</div>' : '';
  }

  /** Tocar una nota en cualquier lista abre su detalle (li con data-venta). */
  function conectarNotas(caja, gen, alCambiar) {
    if (!caja || !puedeP('ventas', 'VER')) return;
    Array.prototype.forEach.call(caja.querySelectorAll('li[data-venta]'), function (li) {
      if (!li.onclick) li.onclick = function (ev) {
        if (ev && ev.target && (ev.target.tagName === 'INPUT' || ev.target.tagName === 'LABEL')) return;
        detalleNota(li.dataset.venta, gen, alCambiar);
      };
    });
  }

  var SAT_TXT = { VIGENTE: 'Vigente en el SAT', CANCELADA: 'Cancelada en el SAT', NO_ENCONTRADA: 'El SAT no la encuentra', SIN_VERIFICAR: 'Sin verificar: el SAT no contestó; se reintenta cada hora' };
  function htmlSat(e) {
    if (!e) return '';
    return '<div class="' + (e === 'VIGENTE' ? 'resumen cuadra' : (e === 'SIN_VERIFICAR' ? 'nota-caja' : 'conflicto')) + '">' + esc(SAT_TXT[e] || e) + '</div>';
  }

  function etiquetasEntrada(x) {
    var t = [];
    if (x.estado === 'POR_RECIBIR') t.push('<span class="etq pronto">Por recibir</span>');
    if (x.cotejo === 'CUADRA') t.push('<span class="etq ok">Cotejo cuadra</span>');
    if (x.cotejo === 'DIFERENCIA') t.push('<span class="etq caduca">Con diferencias</span>');
    if (x.cotejo === 'RESUELTA') t.push('<span class="etq">Diferencias resueltas</span>');
    if (x.sat_estado === 'VIGENTE') t.push('<span class="etq ok">SAT vigente</span>');
    else if (x.sat_estado === 'CANCELADA' || x.sat_estado === 'NO_ENCONTRADA') t.push('<span class="etq caduca">' + esc(SAT_TXT[x.sat_estado]) + '</span>');
    else if (x.sat_estado === 'SIN_VERIFICAR') t.push('<span class="etq pronto">SAT sin verificar</span>');
    return t.length ? '<div>' + t.join(' ') + '</div>' : '';
  }

  /** Piezas → "3 cajas + 2" cuando el producto viene en caja. */
  function piezasTxt(n, p) {
    var pc = Number(p && p.piezas_caja) || 1;
    if (pc <= 1 || n < pc) return n + (n === 1 ? ' pieza' : ' piezas');
    var c = Math.floor(n / pc), r = n % pc;
    return n + ' piezas (' + c + (c === 1 ? ' caja' : ' cajas') + (r ? ' + ' + r : '') + ')';
  }

  // ---------- Ajustes: métodos de pago ----------

  function conectarMetodosPago(gen) {
    var ul = document.getElementById('mpLista');
    if (!ul) return;
    function pintar(lista) {
      if (!vigente(gen) || !document.getElementById('mpLista')) return;
      ul.innerHTML = lista.map(function (m) {
        return '<li class="mp-fila"><span class="mp-nom"><strong>' + esc(m.nombre) + '</strong>' + (m.activo === 'SI' ? '<span class="etq ok">Activo</span>' : '<span class="etq">Desactivado</span>') + '</span>' +
          '<button type="button" class="btn-chico" data-mp="' + esc(m.clave) + '" data-activo="' + (m.activo === 'SI' ? 'NO' : 'SI') + '">' + (m.activo === 'SI' ? 'Desactivar' : 'Activar') + '</button>' +
          (m.id ? lapiz('', 'Cambiar nombre de ' + m.nombre, ' data-mp-nombre="' + esc(m.id) + '"') : '<i class="mp-sin"></i>') + '</li>';
      }).join('');
      Array.prototype.forEach.call(ul.querySelectorAll('[data-mp-nombre]'), function (b) {
        b.onclick = function () {
          var m = lista.filter(function (x) { return x.id === b.dataset.mpNombre; })[0];
          var cuerpo = ventana({ titulo: 'Nombre del método de pago', html: '<form id="fMpN"><label for="mpNuevo">Nombre</label><input id="mpNuevo" maxlength="40" required value="' + esc(m.nombre) + '"><p class="sub">Lo cobrado antes sale con el nombre nuevo.</p>' +
            '<div class="fila botones"><button type="button" class="btn sec" id="mpNo">Cancelar</button><button type="submit" class="btn">Guardar</button></div></form>' });
          document.getElementById('mpNo').onclick = function () { cerrarVentana(); };
          cuerpo.querySelector('#fMpN').onsubmit = function (ev) {
            ev.preventDefault();
            var n = document.getElementById('mpNuevo').value.trim(), bt = this.querySelector('button[type=submit]');
            if (!n) return avisar('Escribe el nombre.', true);
            enviando(bt, true);
            llamar('guardarMetodoPago', { id: m.id, nombre: n }).then(function (r2) { avisar('Nombre guardado.'); if (estado.dv) estado.dv.metodos = r2; cargarDatosVentas().catch(function () {}); cerrarVentana(false, function () { pintar(r2); }); }).catch(function (e) { enviando(bt, false); avisarError(e); });
          };
        };
      });
      Array.prototype.forEach.call(ul.querySelectorAll('[data-mp]'), function (b) {
        b.onclick = function () {
          var m = lista.filter(function (x) { return x.clave === b.dataset.mp; })[0];
          enviando(b, true, '…');
          llamar('guardarMetodoPago', m.id ? { id: m.id, activo: b.dataset.activo } : { clave: m.clave, activo: b.dataset.activo }).then(function (r) {
            avisar(m.nombre + (b.dataset.activo === 'SI' ? ' activado: ya sale al cobrar.' : ' desactivado: ya no sale al cobrar.'));
            if (estado.dv) estado.dv.metodos = r;
            cargarDatosVentas().catch(function () {});
            pintar(r);
          }).catch(function (e) { enviando(b, false); avisarError(e); });
        };
      });
    }
    llamar('metodosPago').then(pintar).catch(function (e) { if (vigente(gen)) ul.innerHTML = '<li class="error-txt">' + esc(errorTexto(e)) + '</li>'; });
    var f = document.getElementById('fMetodo');
    if (f) f.onsubmit = function (ev) {
      ev.preventDefault();
      var nombre = document.getElementById('mpNombre').value.trim();
      if (!nombre) return avisar('Escribe el nombre del método de pago.', true);
      var b = f.querySelector('button'); enviando(b, true);
      llamar('guardarMetodoPago', { nombre: nombre }).then(function (r) {
        enviando(b, false);
        document.getElementById('mpNombre').value = '';
        avisar(nombre + ' agregado.');
        cargarDatosVentas().catch(function () {});
        pintar(r);
      }).catch(function (e) { enviando(b, false); avisarError(e); });
    };
  }

  // ---------- Almacenes: lo pendiente de un almacén o camioneta ----------

  /** Facturas por recibir y cargas pendientes de un almacén o camioneta. */
  function pintarPendientesAlmacen(u, gen, esPropia) {
    var caja = document.getElementById('almPendientes');
    if (!caja) return;
    var pend = { cargas: null, recibir: null }, viejos = 0;
    function pintar() {
      if (!vigente(gen) || !document.getElementById('almPendientes')) return;
      var cargas = (pend.cargas || []).filter(function (c) { return c.estado === 'PENDIENTE'; });
      var recibir = pend.recibir || [];
      if (!cargas.length && !recibir.length) { caja.innerHTML = ''; return; }
      caja.innerHTML = '<div class="panel pendientes-alm"><h3>Pendiente aquí</h3><ul class="lista">' +
        recibir.map(function (e) {
          return '<li><strong>Mercancía por recibir</strong> <span class="sub">' + esc(e.proveedor || 'Proveedor') + (e.serie_folio ? ' · factura ' + esc(e.serie_folio) : '') + ' · ' + e.renglones.length + (e.renglones.length === 1 ? ' producto' : ' productos') + '</span>' +
            '<div class="acciones"><button type="button" class="btn-chico" data-recibir="' + esc(e.id) + '">Recibir y escanear</button></div></li>';
        }).join('') +
        cargas.map(function (c) {
          var puedeConfirmar = c.tipo === 'SURTIR' ? (esPropia || esDir()) : puedeP('mover', 'EDITAR');
          var piezas = c.renglones.reduce(function (s, r) { return s + (Number(r.piezas) || 0); }, 0);
          return '<li><strong>' + (c.tipo === 'SURTIR' ? 'Surtido ' : 'Descarga ') + esc(c.folio) + '</strong> <span class="sub">' + esc(c.origen) + ' → ' + esc(c.destino) + ' · ' + c.renglones.length + ' productos, ' + piezas + ' piezas · ' + esc(fechaHora(c.fecha)) + '</span>' +
            (puedeConfirmar ? '<div class="acciones"><button type="button" class="btn-chico" data-carga="' + esc(c.id) + '">' + (c.tipo === 'SURTIR' ? 'Confirmar que llegó' : 'Recibir descarga') + '</button></div>'
              : '<div class="sub">' + (c.tipo === 'SURTIR' ? 'Falta que el vendedor confirme que lo recibió.' : 'Falta que el almacén la reciba.') + '</div>') + '</li>';
        }).join('') + '</ul></div>';
      Array.prototype.forEach.call(caja.querySelectorAll('[data-recibir], [data-carga]'), function (b) { b.disabled = viejos > 0; });
      Array.prototype.forEach.call(caja.querySelectorAll('[data-recibir]'), function (b) { b.onclick = function () { abrir({ p: 'recibir', id: b.dataset.recibir }); }; });
      Array.prototype.forEach.call(caja.querySelectorAll('[data-carga]'), function (b) { b.onclick = function () { ventanaCarga(b.dataset.carga, cargar); }; });
    }
    function cargar() {
      // v13: lo guardado sale al instante; los botones esperan la lista al día.
      [['listarCargas', 'cargas'], ['listarPorRecibir', 'recibir']].forEach(function (x) {
        var g = pend[x[1]] ? null : guardadoDe(x[0], { ubicacion_id: u.id });
        if (g) { pend[x[1]] = g.data; viejos++; pintar(); }
        llamar(x[0], { ubicacion_id: u.id }).then(function (r) { if (g) viejos--; pend[x[1]] = r; pintar(); }).catch(function () { if (g) viejos--; pintar(); });
      });
    }
    cargar();
  }

  /** Confirmar una carga: el vendedor lo que le llegó (surtido) o el almacén lo que recibe (descarga). */
  function ventanaCarga(id, alCambiar) {
    var cuerpo = ventana({ titulo: 'Carga', html: '<p>Cargando…</p>' });
    alInstante('listarCargas', {}, cajaVentana(cuerpo), function (lista) {
      var c = (lista || []).filter(function (x) { return x.id === id; })[0];
      if (!ventanaActual) return;
      if (!c) { cuerpo.innerHTML = '<p>Esa carga ya no está pendiente.</p>'; return; }
      document.querySelector('#ventana h2').textContent = (c.tipo === 'SURTIR' ? 'Surtido ' : 'Descarga ') + c.folio;
      cuerpo.innerHTML = '<p class="sub">' + esc(c.origen) + ' → ' + esc(c.destino) + ' · ' + esc(fechaHora(c.fecha)) + (c.usuario ? ' · ' + esc(c.usuario) : '') + '</p>' +
        '<p>' + (c.tipo === 'SURTIR' ? 'Cuenta lo que te llegó. Si algo no cuadra, cámbialo: queda en Por revisar.' : 'Cuenta lo que deja el vendedor. Al confirmar, pasa de la camioneta al almacén.') + '</p>' +
        '<form id="fCarga"><ul class="lista">' + c.renglones.map(function (r, i) {
          return '<li><strong>' + esc(r.nombre) + '</strong><div class="sub">Se ' + (c.tipo === 'SURTIR' ? 'mandaron' : 'apuntaron') + ' ' + esc(piezasTxt(r.piezas, r)) + '</div>' +
            '<label for="cgR' + i + '">Llegaron (piezas)</label><input id="cgR' + i + '" data-pid="' + esc(r.producto_id) + '" type="number" min="0" step="1" inputmode="numeric" value="' + esc(r.piezas) + '"></li>';
        }).join('') + '</ul><label for="cgNota">Nota (opcional)</label><input id="cgNota" maxlength="200">' +
        '<div class="fila botones"><button type="button" class="btn sec" id="cgNo">Después</button><button type="submit" class="btn">' + (c.tipo === 'SURTIR' ? 'Confirmar que llegó' : 'Recibir descarga') + '</button></div></form>';
      document.getElementById('cgNo').onclick = function () { cerrarVentana(); };
      cuerpo.querySelector('#fCarga').onsubmit = function (ev) {
        ev.preventDefault();
        var recibidas = Array.prototype.map.call(cuerpo.querySelectorAll('input[data-pid]'), function (x) { return { producto_id: x.dataset.pid, piezas: Math.max(0, Math.floor(Number(x.value) || 0)) }; });
        var igual = recibidas.every(function (x, i) { return x.piezas === Number(c.renglones[i].piezas); });
        var b = this.querySelector('button[type=submit]'); enviando(b, true);
        var d = { id: c.id, nota: document.getElementById('cgNota').value };
        if (!igual) d.recibidas = JSON.stringify(recibidas);
        llamar('confirmarCarga', d).then(function (r) {
          avisar(r.diferencias && r.diferencias.length ? 'Confirmado con diferencias: ' + r.diferencias.join('; ') + '.' : 'Confirmado.');
          cargarExistencias(true).catch(function () {});
          cerrarVentana(false, alCambiar);
        }).catch(function (e) { enviando(b, false); avisarError(e); });
      };
    }, function (e) { cuerpo.innerHTML = '<p class="error-txt">' + esc(errorTexto(e)) + '</p>'; });
  }

  // ---------- surtir camioneta ----------

  /** Renglón editable de una lista de piezas (surtir y descargar): cajas y piezas sueltas. */
  function piezasDeCampos(caja, i, pc) {
    var c = caja.querySelector('[data-c="' + i + '"]'), pz = caja.querySelector('[data-pz="' + i + '"]');
    return (pc > 1 && c ? Math.max(0, Math.floor(Number(c.value) || 0)) * pc : 0) + Math.max(0, Math.floor(Number(pz && pz.value) || 0));
  }
  function camposPiezas(i, piezas, pc) {
    if (pc > 1) {
      return '<div class="fila"><div><label>Cajas de ' + pc + '</label><input data-c="' + i + '" type="number" min="0" step="1" inputmode="numeric" value="' + (Math.floor(piezas / pc) || '') + '"></div>' +
        '<div><label>Piezas sueltas</label><input data-pz="' + i + '" type="number" min="0" step="1" inputmode="numeric" value="' + (piezas % pc || '') + '"></div></div>';
    }
    return '<div class="fila"><div><label>Piezas</label><input data-pz="' + i + '" type="number" min="0" step="1" inputmode="numeric" value="' + (piezas || '') + '"></div><div></div></div>';
  }

  function vistaSurtir(st) {
    var gen = estado.gen;
    var u = estado.ubicaciones.filter(function (x) { return x.id === st.id; })[0];
    var mia = rolEf() === 'VENDEDOR'; // v14: el vendedor resurte la suya y queda recibida de una vez
    $vista.innerHTML = '<button class="btn-chico volver-chico" id="volver" type="button">← ' + esc(mia ? 'Regresar' : (u ? u.nombre : 'Almacenes')) + '</button><h2>' + (mia ? 'Resurtir mi camioneta' : 'Surtir ' + esc(u ? u.nombre : 'camioneta')) + '</h2>' +
      '<p class="sub">Propone lo vendido desde la última carga y lo que está bajo el mínimo de esta camioneta. Ajusta y confirma: sale del almacén general con los lotes que caducan antes' + (mia ? '. Al confirmar queda en tu camioneta.' : '; el vendedor confirma que lo recibió.') + '</p>' +
      '<div class="panel">' + buscador('suBus', 'suEsc', '', 'Buscar o escanear para agregar') + '<ul id="suSug" class="lista sugerencias"></ul></div>' +
      '<div id="suEstado" class="sub"></div><ul id="suLista" class="lista" data-bloquea="1"><li>Cargando…</li></ul>' +
      '<div class="panel"><label for="suNota">Nota (opcional)</label><input id="suNota" maxlength="200"><div id="suTotal" class="sub"></div>' +
      '<button type="button" class="btn" id="suConfirmar">' + (mia ? 'Ya subí todo' : 'Confirmar y surtir') + '</button></div>';
    document.getElementById('volver').onclick = function () { regresar(mia ? 'camioneta' : 'almacenes'); };
    var items = [], enGeneral = {}, ultimo = -1;
    function leerCampos() {
      var ul = document.getElementById('suLista');
      items.forEach(function (x, i) {
        if (!ul.querySelector('[data-pz="' + i + '"]')) return;
        x.piezas = piezasDeCampos(ul, i, x.piezas_caja);
        var m = ul.querySelector('[data-min="' + i + '"]');
        if (m) x.minimo_nuevo = m.value === '' ? null : Math.max(0, Math.floor(Number(m.value) || 0));
      });
    }
    function pintar() {
      if (!vigente(gen)) return;
      var ul = document.getElementById('suLista');
      ul.innerHTML = items.length ? items.map(function (x, i) {
        var gral = enGeneral[x.producto_id] || 0;
        return '<li class="renglon' + (i === ultimo ? ' reciente' : '') + (x.piezas > gral ? ' falta' : '') + '"><div class="mov-cab"><strong>' + esc(x.nombre) + '</strong><button type="button" class="ventana-x" data-quitar="' + i + '" aria-label="Quitar">×</button></div>' +
          '<div class="sub">' + (x.vendido ? esc(String(x.motivo || 'vendido').replace(/^vendido/, 'vendido ' + x.vendido)) + ' · ' : (x.motivo ? esc(x.motivo) + ' · ' : '')) + 'hay en la camioneta ' + (x.hay || 0) + ' · en el general ' + gral + '</div>' +
          camposPiezas(i, x.piezas, x.piezas_caja) +
          (mia ? '' : '<label for="suMin' + i + '">Mínimo en esta camioneta (piezas)</label><input id="suMin' + i + '" data-min="' + i + '" type="number" min="0" step="1" inputmode="numeric" value="' + esc(x.minimo_nuevo !== undefined && x.minimo_nuevo !== null ? x.minimo_nuevo : (x.minimo || '')) + '" placeholder="Sin mínimo">') +
          (x.piezas > gral ? '<div class="error-txt">En el almacén general solo hay ' + gral + '.</div>' : '') + '</li>';
      }).join('') : '<li class="sub">Nada que surtir por ahora. Busca o escanea para agregar.</li>';
      Array.prototype.forEach.call(ul.querySelectorAll('input'), function (el) { el.onchange = function () { leerCampos(); total(); }; });
      Array.prototype.forEach.call(ul.querySelectorAll('[data-quitar]'), function (b) { b.onclick = function () { leerCampos(); items.splice(Number(b.dataset.quitar), 1); ultimo = -1; pintar(); }; });
      total();
    }
    function total() {
      var n = items.filter(function (x) { return x.piezas > 0; });
      document.getElementById('suTotal').textContent = n.length ? n.length + (n.length === 1 ? ' producto, ' : ' productos, ') + n.reduce(function (s, x) { return s + x.piezas; }, 0) + ' piezas.' : '';
    }
    function agregar(p, piezas) {
      leerCampos();
      var i = -1;
      items.forEach(function (x, k) { if (x.producto_id === p.id) i = k; });
      if (i < 0) { items.push({ producto_id: p.id, nombre: p.nombre, piezas_caja: Number(p.piezas_caja) || 1, piezas: 0, hay: 0, minimo: 0, vendido: 0, motivo: 'agregado' }); i = items.length - 1; }
      items[i].piezas += piezas;
      ultimo = i;
      pintar();
      avisar(p.nombre + ': ' + items[i].piezas + ' piezas.');
    }
    document.getElementById('suBus').oninput = function () {
      var q = this.value.trim();
      var lista = q ? buscarProductos(q).filter(function (p) { return p.activo === 'SI'; }).slice(0, 8) : [];
      document.getElementById('suSug').innerHTML = lista.map(function (p) { return '<li class="clic" data-id="' + esc(p.id) + '"><strong>' + esc(p.nombre) + '</strong> <span class="sub">en el general ' + (enGeneral[p.id] || 0) + '</span></li>'; }).join('');
      Array.prototype.forEach.call(document.querySelectorAll('#suSug li[data-id]'), function (li) {
        li.onclick = function () { document.getElementById('suBus').value = ''; document.getElementById('suSug').innerHTML = ''; agregar(productoPorId(li.dataset.id), 0); };
      });
    };
    conEscaner('suEsc', function (codigo) {
      if (!vigente(gen)) return;
      var info = codigoInfo(codigo);
      if (!info) return avisar('Ningún producto tiene el código ' + codigoParaGuardar(codigo) + '.', true);
      agregar(info.p, info.tipo === 'caja' ? (Number(info.p.piezas_caja) || 1) : 1);
    }, { limpiar: true });
    var bSu = document.getElementById('suConfirmar'); bSu.disabled = true; // hasta tener la propuesta al día
    alInstante('propuestaSurtir', { ubicacion_id: st.id }, cajaDe('suLista', gen), function (r) {
      if (!vigente(gen)) return;
      enGeneral = {};
      (r.en_general || []).forEach(function (x) { enGeneral[x[0]] = (Number(x[1]) || 0) + (Number(x[2]) || 0); });
      items = r.items.map(function (x) { return Object.assign({}, x, { piezas: x.propuesta }); });
      document.getElementById('suEstado').textContent = (r.desde ? 'Lo vendido desde la última carga (' + fechaHora(r.desde) + ') y lo que está bajo su mínimo.' : 'Sin cargas anteriores: lo vendido hasta hoy y lo que está bajo su mínimo.') +
        (r.pendientes && r.pendientes.length ? ' Falta que el vendedor confirme: ' + r.pendientes.join(', ') + '.' : '');
      pintar();
    }, function (e) { if (vigente(gen)) document.getElementById('suLista').innerHTML = '<li class="error-txt">' + esc(errorTexto(e)) + '</li>'; }).then(function (r) { if (r) bSu.disabled = false; });
    document.getElementById('suConfirmar').onclick = function () {
      leerCampos();
      var b = this;
      var lineas = items.filter(function (x) { return x.piezas > 0 || (x.minimo_nuevo !== undefined && x.minimo_nuevo !== null && x.minimo_nuevo !== (x.minimo || 0)); }).map(function (x) {
        var l = { producto_id: x.producto_id, piezas: x.piezas };
        if (x.minimo_nuevo !== undefined && x.minimo_nuevo !== null && x.minimo_nuevo !== (x.minimo || 0)) l.minimo = x.minimo_nuevo;
        return l;
      });
      if (!lineas.length) return avisar('Escribe cuántas piezas de al menos un producto.', true);
      var falta = items.filter(function (x) { return x.piezas > (enGeneral[x.producto_id] || 0); })[0];
      if (falta) return avisar(falta.nombre + ': en el almacén general solo hay ' + (enGeneral[falta.producto_id] || 0) + '.', true);
      enviando(b, true);
      llamar('surtirCamioneta', { ubicacion_id: st.id, lineas: JSON.stringify(lineas), nota: document.getElementById('suNota').value, envio_id: nuevoClienteId() }).then(function (r) {
        avisar(r.folio ? 'Surtido ' + r.folio + ': ' + r.productos + ' productos, ' + r.piezas + ' piezas.' + (r.estado === 'RECIBIDA' ? ' Ya están en tu camioneta.' : ' Falta que el vendedor confirme.') : 'Mínimos guardados.');
        cargarExistencias(true).catch(function () {});
        if (vigente(gen)) regresar(mia ? 'camioneta' : 'almacenes');
      }).catch(function (e) { enviando(b, false); avisarError(e); });
    };
  }

  // ---------- descargar camioneta ----------

  function vistaDescargar(st) {
    var gen = estado.gen;
    var u = estado.ubicaciones.filter(function (x) { return x.id === st.id; })[0];
    $vista.innerHTML = '<button class="btn-chico volver-chico" id="volver" type="button">← ' + esc(u ? u.nombre : 'Almacenes') + '</button><h2>Descargar ' + esc(u ? u.nombre : 'camioneta') + '</h2>' +
      '<p class="sub">Escanea lo que dejas en el almacén general (cada código suma). El almacén lo cuenta y lo recibe; hasta entonces sigue en la camioneta.</p>' +
      '<div class="panel">' + buscador('dcBus', 'dcEsc', '', 'Buscar o escanear') + '<ul id="dcSug" class="lista sugerencias"></ul></div>' +
      '<ul id="dcLista" class="lista"></ul>' +
      '<div class="panel"><label for="dcNota">Nota (opcional)</label><input id="dcNota" maxlength="200"><div id="dcTotal" class="sub"></div>' +
      '<button type="button" class="btn" id="dcConfirmar">Mandar al almacén</button></div>';
    document.getElementById('volver').onclick = function () { regresar('almacenes'); };
    var items = [], ultimo = -1;
    function hayEnCam(pid) {
      var n = 0;
      ((estado.ex && estado.ex.filas) || []).forEach(function (e) { if (e.ubicacion_id === st.id && e.producto_id === pid) n += (Number(e.F) || 0) + (Number(e.NF) || 0); });
      return n;
    }
    function leerCampos() {
      var ul = document.getElementById('dcLista');
      items.forEach(function (x, i) { if (ul.querySelector('[data-pz="' + i + '"]')) x.piezas = piezasDeCampos(ul, i, x.piezas_caja); });
    }
    function pintar() {
      if (!vigente(gen)) return;
      var ul = document.getElementById('dcLista');
      ul.innerHTML = items.length ? items.map(function (x, i) {
        var hay = hayEnCam(x.producto_id);
        return '<li class="renglon' + (i === ultimo ? ' reciente' : '') + (x.piezas > hay ? ' falta' : '') + '"><div class="mov-cab"><strong>' + esc(x.nombre) + '</strong><button type="button" class="ventana-x" data-quitar="' + i + '" aria-label="Quitar">×</button></div>' +
          '<div class="sub">En la camioneta: ' + hay + '</div>' + camposPiezas(i, x.piezas, x.piezas_caja) + '</li>';
      }).join('') : '<li class="sub">Escanea o busca lo que dejas.</li>';
      Array.prototype.forEach.call(ul.querySelectorAll('input'), function (el) { el.onchange = function () { leerCampos(); total(); }; });
      Array.prototype.forEach.call(ul.querySelectorAll('[data-quitar]'), function (b) { b.onclick = function () { leerCampos(); items.splice(Number(b.dataset.quitar), 1); ultimo = -1; pintar(); }; });
      total();
    }
    function total() {
      document.getElementById('dcTotal').textContent = items.length ? items.length + (items.length === 1 ? ' producto, ' : ' productos, ') + items.reduce(function (s, x) { return s + x.piezas; }, 0) + ' piezas.' : '';
    }
    function agregar(p, piezas) {
      leerCampos();
      var i = -1;
      items.forEach(function (x, k) { if (x.producto_id === p.id) i = k; });
      if (i < 0) { items.push({ producto_id: p.id, nombre: p.nombre, piezas_caja: Number(p.piezas_caja) || 1, piezas: 0 }); i = items.length - 1; }
      items[i].piezas += piezas;
      ultimo = i;
      pintar();
      avisar(p.nombre + ': ' + items[i].piezas + ' piezas.');
    }
    document.getElementById('dcBus').oninput = function () {
      var q = this.value.trim();
      var lista = q ? buscarProductos(q).filter(function (p) { return hayEnCam(p.id) > 0; }).slice(0, 8) : [];
      document.getElementById('dcSug').innerHTML = lista.map(function (p) { return '<li class="clic" data-id="' + esc(p.id) + '"><strong>' + esc(p.nombre) + '</strong> <span class="sub">hay ' + hayEnCam(p.id) + '</span></li>'; }).join('') ||
        (q ? '<li class="sub">Nada de eso en la camioneta.</li>' : '');
      Array.prototype.forEach.call(document.querySelectorAll('#dcSug li[data-id]'), function (li) {
        li.onclick = function () { document.getElementById('dcBus').value = ''; document.getElementById('dcSug').innerHTML = ''; agregar(productoPorId(li.dataset.id), 1); };
      });
    };
    conEscaner('dcEsc', function (codigo) {
      if (!vigente(gen)) return;
      var info = codigoInfo(codigo);
      if (!info) return avisar('Ningún producto tiene el código ' + codigoParaGuardar(codigo) + '.', true);
      agregar(info.p, info.tipo === 'caja' ? (Number(info.p.piezas_caja) || 1) : 1);
    }, { limpiar: true });
    existenciasGuardadas();
    pintar();
    cargarExistencias(false).then(function () { if (vigente(gen)) pintar(); }).catch(function () {});
    document.getElementById('dcConfirmar').onclick = function () {
      leerCampos();
      var b = this;
      var lineas = items.filter(function (x) { return x.piezas > 0; }).map(function (x) { return { producto_id: x.producto_id, piezas: x.piezas }; });
      if (!lineas.length) return avisar('Escanea o agrega lo que dejas.', true);
      enviando(b, true);
      llamar('descargarCamioneta', { ubicacion_id: st.id, lineas: JSON.stringify(lineas), nota: document.getElementById('dcNota').value }).then(function (r) {
        avisar('Descarga ' + r.folio + ' lista: el almacén la recibe.');
        if (vigente(gen)) regresar('almacenes');
      }).catch(function (e) { enviando(b, false); avisarError(e); });
    };
  }

  // ---------- recibir una factura que quedó por recibir (cotejo escaneando) ----------

  function vistaRecibir(st) {
    var gen = estado.gen;
    $vista.innerHTML = '<button class="btn-chico volver-chico" id="volver" type="button">← Regresar</button><h2>Recibir mercancía</h2><div id="rcCab"><p>Cargando…</p></div>' +
      '<div class="panel">' + buscador('rcBus', 'rcEsc', '', 'Escanear o buscar lo que llegó') + '<ul id="rcSug" class="lista sugerencias"></ul>' +
      '<div class="acciones"><button type="button" class="btn-chico" id="rcTodo">Llegó todo completo</button><button type="button" class="btn-chico" id="rcCero">Empezar en 0</button></div></div>' +
      '<ul id="rcLista" class="lista"></ul>' +
      '<div class="panel"><label for="rcNota">Nota (opcional)</label><input id="rcNota" maxlength="200"><div id="rcTotal" class="sub"></div>' +
      '<button type="button" class="btn" id="rcGuardar">Guardar lo que llegó</button></div>';
    document.getElementById('volver').onclick = function () { regresar('almacenes'); };
    var ent = null, lineas = [], ultimo = -1;
    function pintar() {
      if (!vigente(gen) || !ent) return;
      var ul = document.getElementById('rcLista');
      ul.innerHTML = lineas.map(function (l, i) {
        var p = productoPorId(l.producto_id) || { nombre: l.nombre, piezas_caja: 1 };
        var pc = Number(p.piezas_caja) || 1;
        var meta = l.factura || l.pedido;
        var cuadra = meta ? l.piezas === meta : null;
        return '<li class="renglon' + (i === ultimo ? ' reciente' : '') + (cuadra === null ? '' : (cuadra ? ' cuadra' : ' no-cuadra')) + '" data-i="' + i + '"><div class="mov-cab"><strong>' + esc(p.nombre) + '</strong>' +
          (l.extra ? '<button type="button" class="ventana-x" data-quitar="' + i + '" aria-label="Quitar">×</button>' : '') + '</div>' +
          '<div class="cotejo ' + (cuadra === false ? 'no-cuadra' : 'cuadra') + '">' + (l.factura ? 'Factura: <b>' + l.factura + '</b> · ' : (l.extra ? 'No viene en la factura · ' : '')) + (l.pedido ? 'Pedido: <b>' + l.pedido + '</b> · ' : '') + 'Llegó: <b>' + l.piezas + '</b>' + (cuadra === null ? '' : (cuadra ? ' ✓' : ' ✗')) + '</div>' +
          camposPiezas(i, l.piezas, pc) +
          '<div class="fila"><div><label>Lote</label><input data-lote="' + i + '" maxlength="40" value="' + esc(l.lote || '') + '" placeholder="Opcional"></div><div><label>Caducidad</label><input data-cad="' + i + '" type="date" value="' + esc(l.caducidad || '') + '"></div></div></li>';
      }).join('');
      Array.prototype.forEach.call(ul.querySelectorAll('input'), function (el) {
        el.onchange = function () { leer(); pintar(); };
      });
      Array.prototype.forEach.call(ul.querySelectorAll('[data-quitar]'), function (b) { b.onclick = function () { leer(); lineas.splice(Number(b.dataset.quitar), 1); pintar(); }; });
      var dif = lineas.filter(function (l) { return (l.factura || l.pedido) && l.piezas !== (l.factura || l.pedido); }).length + lineas.filter(function (l) { return l.extra && l.piezas; }).length;
      document.getElementById('rcTotal').textContent = lineas.reduce(function (s, l) { return s + l.piezas; }, 0) + ' piezas · ' + (dif ? dif + (dif === 1 ? ' renglón no cuadra' : ' renglones no cuadran') + ' con la factura' : 'todo cuadra con la factura');
    }
    function leer() {
      var ul = document.getElementById('rcLista');
      lineas.forEach(function (l, i) {
        var p = productoPorId(l.producto_id) || { piezas_caja: 1 };
        if (ul.querySelector('[data-pz="' + i + '"]')) l.piezas = piezasDeCampos(ul, i, Number(p.piezas_caja) || 1);
        var lo = ul.querySelector('[data-lote="' + i + '"]'), ca = ul.querySelector('[data-cad="' + i + '"]');
        if (lo) l.lote = lo.value.trim();
        if (ca) l.caducidad = ca.value;
      });
    }
    function sumar(p, piezas, lote, cad) {
      leer();
      var i = -1;
      lineas.forEach(function (l, k) { if (l.producto_id === p.id && (!lote || !l.lote || normal(l.lote) === normal(lote))) { if (i < 0) i = k; } });
      if (i < 0) { lineas.push({ producto_id: p.id, nombre: p.nombre, factura: 0, pedido: 0, piezas: 0, lote: lote || '', caducidad: cad || '', extra: true }); i = lineas.length - 1; }
      var l = lineas[i];
      if (lote && !l.lote) l.lote = lote;
      if (cad && !l.caducidad) l.caducidad = cad;
      l.piezas += piezas;
      ultimo = i;
      pintar();
      avisar(p.nombre + ': ' + l.piezas + (l.factura ? ' de ' + l.factura : '') + ' piezas.');
    }
    document.getElementById('rcTodo').onclick = function () { leer(); lineas.forEach(function (l) { if (!l.extra) l.piezas = l.factura || l.pedido; }); pintar(); };
    document.getElementById('rcCero').onclick = function () { leer(); lineas.forEach(function (l) { l.piezas = 0; }); pintar(); };
    document.getElementById('rcBus').oninput = function () {
      var q = this.value.trim();
      var lista = q ? buscarProductos(q).filter(function (p) { return p.activo === 'SI'; }).slice(0, 8) : [];
      document.getElementById('rcSug').innerHTML = lista.map(function (p) { return '<li class="clic" data-id="' + esc(p.id) + '"><strong>' + esc(p.nombre) + '</strong></li>'; }).join('');
      Array.prototype.forEach.call(document.querySelectorAll('#rcSug li[data-id]'), function (li) {
        li.onclick = function () { document.getElementById('rcBus').value = ''; document.getElementById('rcSug').innerHTML = ''; sumar(productoPorId(li.dataset.id), 1); };
      });
    };
    conEscaner('rcEsc', function (codigo) {
      if (!vigente(gen) || !ent) return;
      var info = codigoInfo(codigo);
      if (!info) return avisar('Ningún producto tiene el código ' + codigoParaGuardar(codigo) + '.', true);
      sumar(info.p, info.tipo === 'caja' ? (Number(info.p.piezas_caja) || 1) : 1, info.lote, info.caducidad);
    }, { limpiar: true });
    alInstante('listarPorRecibir', {}, cajaDe('rcCab', gen), function (lista) {
      if (!vigente(gen)) return;
      ent = (lista || []).filter(function (e) { return e.id === st.id; })[0];
      if (!ent) { document.getElementById('rcCab').innerHTML = '<div class="panel"><p>Esa mercancía ya se recibió o no te toca recibirla.</p></div>'; return; }
      document.getElementById('rcCab').innerHTML = '<div class="resumen"><strong>' + esc(ent.proveedor || 'Proveedor') + '</strong>' + (ent.serie_folio ? ' · factura ' + esc(ent.serie_folio) : '') +
        '<div class="sub">Para ' + esc(ent.almacen) + ' · cargada por ' + esc(ent.usuario) + ' · ' + esc(fechaHora(ent.fecha)) + '</div></div>' +
        '<p class="sub">Escanea lo que llegó (cada código suma; el de la caja suma sus piezas) y pon lote y caducidad. Verde cuadra con la factura; rojo falta o sobra y queda en Por revisar.</p>';
      lineas = ent.renglones.map(function (r) { return { producto_id: r.producto_id, nombre: r.nombre, factura: r.cantidad_factura, pedido: r.cantidad_pedido, piezas: 0, lote: '', caducidad: '' }; });
      pintar();
    }, function (e) { if (vigente(gen)) document.getElementById('rcCab').innerHTML = '<p class="error-txt">' + esc(errorTexto(e)) + '</p>'; });
    document.getElementById('rcGuardar').onclick = function () {
      if (!ent) return;
      leer();
      var b = this;
      if (!lineas.some(function (l) { return l.piezas > 0; })) return avisar('No has escaneado nada. Si no llegó nada, déjala pendiente.', true);
      enviando(b, true);
      llamar('recibirEntrada', { entrada_id: ent.id, nota: document.getElementById('rcNota').value, lineas: JSON.stringify(lineas.filter(function (l) { return l.piezas > 0; }).map(function (l) {
        return { producto_id: l.producto_id, piezas: l.piezas, lote: l.lote || '', caducidad: l.caducidad || '' };
      })) }).then(function (r) {
        avisar(r.cotejo === 'DIFERENCIA' ? 'Recibido con diferencias: ' + r.diferencias.join('; ') + '. Queda en Por revisar.' : 'Recibido: todo cuadra con la factura.');
        cargarExistencias(true).catch(function () {});
        if (vigente(gen)) regresar('almacenes');
      }).catch(function (e) { enviando(b, false); avisarError(e); });
    };
  }

  // ---------- detalle de una entrada (cotejo, SAT, renglones) ----------

  function detalleEntrada(id, alCambiar) {
    if (!id) return;
    var cuerpo = ventana({ color: 'c-pro', titulo: 'Entrada', html: '<p>Cargando…</p>' });
    alInstante('detalleEntrada', { id: id }, cajaVentana(cuerpo), function (e) {
      if (!ventanaActual) return;
      document.querySelector('#ventana h2').textContent = 'Entrada ' + e.folio;
      var verCostos = puedeP('costos', 'VER');
      cuerpo.innerHTML = '<p><strong>' + esc(e.proveedor || (e.con_factura ? 'Proveedor' : 'Captura a mano')) + '</strong>' + (e.serie_folio ? ' · factura ' + esc(e.serie_folio) : '') + '</p>' +
        '<p class="sub">' + esc(e.almacen) + ' · ' + (e.clase === 'NF' ? 'No facturado' : 'Facturado') + ' · ' + esc(fechaHora(e.fecha)) + (e.usuario ? ' · ' + esc(e.usuario) : '') +
        (e.recibe && e.fecha_recibe ? ' · recibió ' + esc(e.recibe) : '') + (verCostos && e.total ? ' · total ' + esc(dinero(e.total)) : '') + '</p>' +
        etiquetasEntrada(e) + (e.con_factura && e.sat_estado ? htmlSat(e.sat_estado) : '') +
        (e.nota_cotejo ? '<p class="sub">Nota: ' + esc(e.nota_cotejo) + '</p>' : '') +
        (e.cotejo_detalle && e.cotejo_detalle.length && e.cotejo ? '<h3>Cotejo</h3><div class="tabla-scroll"><table><tr><th>Producto</th><th>Pedido</th><th>Factura</th><th>Llegó</th></tr>' + e.cotejo_detalle.map(function (x) {
          return '<tr class="' + (x.cuadra ? 'cuadra' : 'no-cuadra') + '"><td>' + esc(x.nombre) + '</td><td>' + (x.pedido || '—') + '</td><td>' + (x.factura || '—') + '</td><td>' + x.recibido + '</td></tr>';
        }).join('') + '</table></div>' : '') +
        '<h3>Renglones</h3><ul class="lista">' + e.renglones.map(function (r) {
          return '<li><strong>' + esc(r.nombre) + '</strong><div class="sub">' + (r.lote ? 'Lote ' + esc(r.lote) + (r.caducidad ? ' · cad. ' + esc(fechaDMA(r.caducidad)) : '') + ' · ' : '') + esc(piezasTxt(r.cantidad, r)) +
            (verCostos && r.costo_unit ? ' · costo ' + esc(dinero(r.costo_unit)) + ' por pieza' : '') + '</div>' + (r.descripcion ? '<div class="sub">Factura: ' + esc(r.descripcion) + '</div>' : '') + '</li>';
        }).join('') + '</ul>' +
        '<h3>PDF y fotos</h3><ul class="lista">' + ((e.archivos || []).map(function (a) { return '<li><button type="button" class="enlace" data-archivo="' + esc(a.id) + '">' + (a.tipo === 'PDF' ? 'PDF: ' : 'Foto: ') + esc(a.nombre) + '</button> <span class="sub">' + esc(fechaHora(a.fecha)) + (a.usuario ? ' · ' + esc(a.usuario) : '') + '</span></li>'; }).join('') || '<li class="sub">Sin archivos.</li>') + '</ul>' +
        (puedeP('entradas', 'EDITAR') ? '<label for="deArchivo">Agregar PDF o foto</label><input id="deArchivo" type="file" multiple accept=".pdf,application/pdf,image/*"><div id="deSubir"></div>' : '') +
        '<div class="acciones">' + (e.estado === 'POR_RECIBIR' ? '<button type="button" class="btn-chico" id="deRecibir">Recibir y escanear</button>' : '') +
        (e.con_factura && e.sat_estado !== 'VIGENTE' && e.sat_estado !== 'CANCELADA' ? '<button type="button" class="btn-chico" id="deSat">Verificar con el SAT</button>' : '') +
        (e.cotejo === 'DIFERENCIA' && (puedeP('entradas', 'EDITAR') || puedeP('costos', 'VER')) ? '<button type="button" class="btn-chico" id="deResolver">Resolver diferencias</button>' : '') + '</div>';
      Array.prototype.forEach.call(cuerpo.querySelectorAll('[data-archivo]'), function (a) { a.onclick = function () { cerrarVentana(false, function () { verArchivoEntrada(a.dataset.archivo); }); }; });
      var agregar = function (fs) {
        Promise.all(Array.prototype.slice.call(fs || [], 0, MAX_ARCHIVOS).map(leerArchivo)).then(function (l) {
          var buenos = l.filter(function (x) { return x.clase === 'PDF' || x.clase === 'FOTO'; });
          if (buenos.length < l.length) avisar(l.filter(function (x) { return buenos.indexOf(x) < 0; }).map(function (x) { return x.error || x.nombre + ' es una factura XML: ábrela en Entradas.'; }).join(' '), true);
          subirAdjuntos(e.id, buenos, document.getElementById('deSubir'), function () { if (cuerpo.isConnected) cerrarVentana(false, function () { detalleEntrada(id, alCambiar); }); });
        });
      };
      if (puedeP('entradas', 'EDITAR')) { document.getElementById('deArchivo').onchange = function () { agregar(this.files); }; if (ventanaActual) ventanaActual.op.alSoltar = agregar; }
      var b;
      if ((b = document.getElementById('deRecibir'))) b.onclick = function () { cerrarVentana(false, function () { abrir({ p: 'recibir', id: e.id }); }); };
      if ((b = document.getElementById('deSat'))) b.onclick = function () {
        enviando(b, true, 'Preguntando al SAT…');
        llamar('verificarSat', { entrada_id: e.id }).then(function (r) { avisar(SAT_TXT[r.sat_estado] || r.sat_estado); cerrarVentana(false, function () { detalleEntrada(id, alCambiar); if (alCambiar) alCambiar(); }); })
          .catch(function (er) { enviando(b, false); avisarError(er); });
      };
      if ((b = document.getElementById('deResolver'))) b.onclick = function () { cerrarVentana(false, function () { resolverCotejo({ entrada_id: e.id, proveedor: e.proveedor, serie_folio: e.serie_folio }, alCambiar); }); };
    }).catch(function (er) { cuerpo.innerHTML = '<p class="error-txt">' + esc(errorTexto(er)) + '</p>'; });
  }

  /** Resolver las diferencias de una factura (con nota): pasa a por pagar. */
  function resolverCotejo(x, alCambiar) {
    var cuerpo = ventana({ titulo: 'Resolver diferencias', html: '<form id="fCot"><p><strong>' + esc(x.proveedor || 'Proveedor') + '</strong>' + (x.serie_folio ? ' · factura ' + esc(x.serie_folio) : '') + '</p>' +
      '<p class="sub">Di cómo se resolvió (nota de crédito, llegó después, se pagará completa…). La factura pasa a cuentas por pagar.</p>' +
      '<label for="rcoNota">Cómo se resolvió <span class="obligatorio">*</span></label><input id="rcoNota" maxlength="200" required>' +
      '<div class="fila botones"><button type="button" class="btn sec" id="rcoNo">Regresar</button><button type="submit" class="btn">Resolver</button></div></form>' });
    document.getElementById('rcoNo').onclick = function () { cerrarVentana(); };
    cuerpo.querySelector('#fCot').onsubmit = function (ev) {
      ev.preventDefault();
      var nota = document.getElementById('rcoNota').value.trim();
      if (!nota) return avisar('Escribe cómo se resolvió.', true);
      var b = this.querySelector('button[type=submit]'); enviando(b, true);
      llamar('resolverCotejo', { entrada_id: x.entrada_id, nota: nota }).then(function () { avisar('Diferencias resueltas: la factura pasa a por pagar.'); cerrarVentana(false, alCambiar); })
        .catch(function (e) { enviando(b, false); avisarError(e); });
    };
  }

  // ---------- Facturación (aparte de Ventas): Por facturar y Cierre de mes ----------

  function vistaFacturacion(st) {
    st = st || {};
    if (!puedeP('facturar', 'VER')) { $vista.innerHTML = '<div class="panel"><p>Tu perfil no tiene permiso de facturación.</p></div>'; return; }
    var secs = [{ id: 'facturar', texto: 'Por facturar' }, { id: 'mes', texto: 'Cierre de mes' }];
    var sub = st.sub === 'mes' ? 'mes' : 'facturar';
    $vista.innerHTML = '<h2>Facturación</h2><div class="tramos fa-secciones" role="group" aria-label="Apartados de facturación">' + secs.map(function (s) {
      return '<button type="button" class="tramo' + (s.id === sub ? ' activo' : '') + '" data-sub="' + s.id + '" aria-pressed="' + (s.id === sub) + '">' + esc(s.texto) + '</button>';
    }).join('') + '</div><div id="faCuerpo"><p>Cargando…</p></div>';
    Array.prototype.forEach.call(document.querySelectorAll('.fa-secciones button'), function (b) {
      b.onclick = function () { recordar({ sub: b.dataset.sub }); mostrar(Object.assign({}, history.state, { sub: b.dataset.sub })); };
    });
    var gen = estado.gen;
    // Los nombres de los métodos de pago y los clientes vienen con los datos de ventas.
    if (!estado.dv) usarGuardado();
    (sub === 'mes' ? apMes : apFacturar)(document.getElementById('faCuerpo'), gen, st);
  }

  /** Detalle de un producto en el cierre de mes: notas que lo vendieron y (con costos) compras que lo trajeron. */
  function detalleCierreProducto(mes, productoId, gen) {
    var cuerpo = ventana({ titulo: 'Producto en el cierre', html: '<p>Cargando…</p>' });
    alInstante('detalleCierreProducto', { mes: mes, producto_id: productoId }, cajaVentana(cuerpo), function (r) {
      if (!ventanaActual) return;
      document.querySelector('#ventana h2').textContent = r.nombre;
      cuerpo.innerHTML = '<p class="sub"><span class="sku">' + esc(r.sku) + '</span> · ' + esc(mesTxt(r.mes)) + '</p>' +
        '<h3>Notas que lo vendieron con factura o de lo facturado</h3><ul class="lista" id="dcpNotas">' + (r.notas.length ? r.notas.map(function (n) {
          return '<li class="clic" data-venta="' + esc(n.venta_id) + '"><div class="mov-cab"><strong>' + esc(n.folio) + '</strong><span>' + esc(dinero(n.importe)) + '</span></div>' +
            '<div class="sub">' + esc(fechaHora(n.fecha)) + ' · ' + esc(n.cliente) + ' · ' + n.piezas + ' piezas · ' + (n.sin_factura ? '<b>sin factura, salió de lo facturado</b>' : (n.factura ? 'factura ' + esc(n.factura) : 'por facturar')) + '</div></li>';
        }).join('') : '<li class="sub">Ninguna en el mes.</li>') + '</ul>' +
        (r.ver_entradas ? '<h3>Compras facturadas del mes</h3><ul class="lista" id="dcpEntradas">' + ((r.entradas || []).length ? r.entradas.map(function (e) {
          return '<li class="clic" data-entrada="' + esc(e.entrada_id) + '"><div class="mov-cab"><strong>' + esc(e.proveedor || 'Proveedor') + '</strong><span>' + e.piezas + ' piezas</span></div>' +
            '<div class="sub">' + esc(fechaHora(e.fecha)) + (e.serie_folio ? ' · factura ' + esc(e.serie_folio) : '') + (e.costo_unit ? ' · costo ' + esc(dinero(e.costo_unit)) + ' por pieza' : '') + '</div></li>';
        }).join('') : '<li class="sub">Ninguna en el mes.</li>') + '</ul>' : '');
      Array.prototype.forEach.call(cuerpo.querySelectorAll('li[data-venta]'), function (li) {
        li.onclick = function () { cerrarVentana(false, function () { detalleNota(li.dataset.venta, gen); }); };
      });
      Array.prototype.forEach.call(cuerpo.querySelectorAll('li[data-entrada]'), function (li) {
        li.onclick = function () { cerrarVentana(false, function () { detalleEntrada(li.dataset.entrada); }); };
      });
    }, function (e) { cuerpo.innerHTML = '<p class="error-txt">' + esc(errorTexto(e)) + '</p>'; });
  }

  // ---------- pedidos a proveedor ----------

  function vistaPedidosProveedor() {
    var gen = estado.gen;
    $vista.innerHTML = '<button class="btn-chico volver-chico" id="volver" type="button">← Productos</button><h2>Pedidos a proveedores</h2>' +
      '<p class="sub">Lo que hay que resurtir, agrupado por el proveedor de la última factura de cada producto. Propone pedir hasta el doble del mínimo, más lo que falta para pedidos de clientes y menos lo ya pedido.' + (puedeP('costos', 'VER') ? ' Al lado, el último costo de cada proveedor; el más barato va marcado.' : ' Aquí salen los proveedores que te tocan a ti.') + '</p>' +
      '<div id="ppCuerpo" data-bloquea="1"><p>Cargando…</p></div>';
    document.getElementById('volver').onclick = function () { regresar('productos'); };
    var datos = null;
    function cargar() {
      alInstante('resurtirProveedores', {}, cajaDe('ppCuerpo', gen), function (r) { if (!vigente(gen)) return; datos = r; pintar(); }, function (e) { if (vigente(gen)) document.getElementById('ppCuerpo').innerHTML = '<p class="error-txt">' + esc(errorTexto(e)) + '</p>'; });
    }
    function pintar() {
      var caja = document.getElementById('ppCuerpo');
      caja.innerHTML = (datos.pedidos.length ? '<div class="panel"><h3>Pedidos abiertos</h3><ul class="lista">' + datos.pedidos.map(function (p) {
        return '<li><strong>' + esc(p.folio) + '</strong> · ' + esc(p.proveedor) + ' <span class="sub">' + esc(fechaHora(p.fecha)) + ' · ' + p.renglones.length + ' productos' + (p.pidio ? ' · pidió ' + esc(p.pidio) : '') + '</span>' +
          '<div class="sub">' + esc(p.renglones.map(function (x) { return x.nombre + ' ' + x.piezas; }).join(' · ')) + '</div>' +
          '<div class="acciones"><button type="button" class="btn-chico" data-cancelar="' + esc(p.id) + '">Cancelar pedido</button></div></li>';
      }).join('') + '</ul><p class="sub">Al llegar la factura, elige el pedido en Entradas para cotejar pedido, factura y lo que llegó.</p></div>' : '') +
        (datos.grupos.length ? datos.grupos.map(function (g, gi) {
          return '<div class="panel" data-grupo="' + gi + '"><h3>' + esc(g.proveedor) + '</h3>' + (esDir() && g.proveedor_id ? '<p class="sub">Le pide: ' + esc(g.pide || 'Dirección') + '</p>' : '') +
            (!g.proveedor_id ? '<label for="ppProv' + gi + '">¿A qué proveedor se pide?</label><select id="ppProv' + gi + '"><option value="">Elige</option>' + datos.proveedores.map(function (p) { return '<option value="' + esc(p.id) + '">' + esc(p.nombre) + '</option>'; }).join('') + '</select>' : '') +
            '<ul class="lista">' + g.items.map(function (x, i) {
              return '<li><label class="casilla"><input type="checkbox" data-sel="' + gi + ':' + i + '"' + (x.sugerido > 0 ? ' checked' : '') + '> <strong>' + esc(x.nombre) + '</strong></label>' +
                '<div class="sub">Hay ' + x.hay + (x.minimo ? ' · mínimo ' + x.minimo : '') + (x.para_pedidos ? ' · faltan ' + x.para_pedidos + ' para pedidos' : '') + (x.ya_pedido ? ' · ya pedido ' + x.ya_pedido : '') + '</div>' +
                '<label>Pedir (piezas)</label><input data-pp="' + gi + ':' + i + '" type="number" min="0" step="1" inputmode="numeric" value="' + (x.sugerido || '') + '">' +
                (x.costos.length ? '<div class="sub">' + x.costos.map(function (c) {
                  return (c.proveedor_id === x.mas_barato ? '<b>★ ' : '') + esc(c.proveedor) + ' ' + esc(dinero(c.costo)) + (c.proveedor_id === x.mas_barato ? '</b>' : '');
                }).join(' · ') + (x.habitual_es_barato ? '' : ' <span class="etq pronto">Otro proveedor es más barato</span>') + '</div>' : (datos.ver_costos === false ? '' : '<div class="sub">Sin costos de factura todavía.</div>')) + '</li>';
            }).join('') + '</ul><button type="button" class="btn" data-armar="' + gi + '">Armar pedido a ' + esc(g.proveedor_id ? g.proveedor : 'este proveedor') + '</button></div>';
        }).join('') : '<div class="panel"><p>Nada por resurtir' + (esDir() ? ': todo está arriba de su mínimo.' : ' con los proveedores que te tocan.') + '</p></div>');
      Array.prototype.forEach.call(caja.querySelectorAll('select[id^=ppProv]'), function (x) { unaOpcion(x); });
      Array.prototype.forEach.call(caja.querySelectorAll('[data-cancelar]'), function (b) {
        b.onclick = function () {
          enviando(b, true, '…');
          llamar('cancelarPedidoProveedor', { id: b.dataset.cancelar }).then(function () { avisar('Pedido cancelado.'); cargar(); }).catch(function (e) { enviando(b, false); avisarError(e); });
        };
      });
      Array.prototype.forEach.call(caja.querySelectorAll('[data-armar]'), function (b) {
        b.onclick = function () {
          var gi = Number(b.dataset.armar), g = datos.grupos[gi];
          var prov = g.proveedor_id || (document.getElementById('ppProv' + gi) || {}).value;
          if (!prov) return avisar('Elige a qué proveedor se pide.', true);
          var renglones = [];
          g.items.forEach(function (x, i) {
            var sel = caja.querySelector('[data-sel="' + gi + ':' + i + '"]'), n = caja.querySelector('[data-pp="' + gi + ':' + i + '"]');
            var pz = Math.max(0, Math.floor(Number(n && n.value) || 0));
            if (sel && sel.checked && pz > 0) renglones.push({ producto_id: x.producto_id, piezas: pz });
          });
          if (!renglones.length) return avisar('Palomea al menos un producto con cantidad.', true);
          enviando(b, true);
          llamar('guardarPedidoProveedor', { proveedor_id: prov, renglones: JSON.stringify(renglones) }).then(function (r) {
            enviando(b, false);
            var cuerpo = ventana({ titulo: 'Pedido ' + r.folio, html: '<p class="sub">Pedido guardado. Mándalo al proveedor como prefieras (sin costos ni datos de clientes).</p><pre class="texto-pedido">' + esc(r.texto) + '</pre>' +
              '<div class="fila botones"><button type="button" class="btn sec" id="ppCopiar">Copiar texto</button><button type="button" class="btn" id="ppListo">Listo</button></div>' });
            document.getElementById('ppCopiar').onclick = function () {
              if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(r.texto).then(function () { avisar('Texto copiado.'); }, function () { avisar('No se pudo copiar: selecciónalo a mano.', true); });
              else avisar('No se pudo copiar: selecciónalo a mano.', true);
            };
            document.getElementById('ppListo').onclick = function () { cerrarVentana(false, cargar); };
            return cuerpo;
          }, function (e) { enviando(b, false); avisarError(e); });
        };
      });
    }
    cargar();
  }

  // ======================================================================
  // v14: perfiles nuevos y sus pantallas
  // ======================================================================
  //
  // - Vendedor en el teléfono con vista sencilla (se activa por persona): letra grande, cuatro botones y todo por pasos.
  // - Vendedor en la computadora: "Mi día", con el cierre de la ruta primero.
  // - Dirección: tablero con lo que hay por autorizar, el día, lo que hay que pedir y los cierres.
  // - Gastos y compras pagados en ruta, foto del ticket, cierre con impresión, quién le pide a cada proveedor,
  //   importar el catálogo y archivos que se comparten o se arrastran.

  /** ¿Se ve la vista sencilla? Solo vendedores que la tienen activada, y solo en el teléfono. */
  function esFacil() { return rolEf() === 'VENDEDOR' && !!estado.vistaSencilla && !esEscritorio(); }
  function esDir() { return puede('ADMIN,DIRECCION'); }
  function etqControlado(p) { return p && p.controlado === 'SI' ? ' <span class="etq controlado">Controlado</span>' : ''; }
  function nombreCorto() { return String((estado.verComo && estado.verComo.vendedor_id && estado.verComo.nombre) || (estado.usuario || {}).nombre || '').split(' ')[0]; }

  /** Encabezado de la vista sencilla (Atrás e Inicio); en las demás no sale. */
  function pintarFacil(st) {
    var si = esFacil();
    document.body.classList.toggle('facil', si);
    var nav = document.getElementById('facilNav');
    if (!nav) return;
    nav.classList.toggle('oculto', !si || st.p === 'facil');
    document.getElementById('facilAtras').onclick = function () { if (!estado.listo) return; if (nivel() > 0) history.back(); else ir(stInicio()); };
    document.getElementById('facilInicio').onclick = function () { if (estado.listo) ir(stInicio()); };
  }

  /** Botón grande: { id, texto, ayuda, ico, clase }. */
  function botonG(b) {
    return '<button type="button" class="btn-g' + (b.clase ? ' ' + b.clase : '') + '" data-g="' + esc(b.id) + '"' + (b.apagado ? ' disabled' : '') + '>' + (b.ico ? '<span class="ico" aria-hidden="true">' + ico(b.ico) + '</span>' : '') +
      '<span class="g-txt">' + esc(b.texto) + (b.ayuda ? '<span class="g-ayuda">' + esc(b.ayuda) + '</span>' : '') + '</span></button>';
  }
  function alTocarG(caja, hacer) { Array.prototype.forEach.call(caja.querySelectorAll('[data-g]'), function (b) { b.onclick = function () { hacer(b.dataset.g, b); }; }); }

  /** Trae clientes y existencias (primero lo guardado) y vuelve a pintar cuando llegan. */
  function conDatosVenta(gen, pintar) {
    if (!estado.dv) usarGuardado();
    existenciasGuardadas();
    pintar();
    cargarDatosVentas().then(function () { if (vigente(gen)) pintar(); }, function (e) { if (vigente(gen) && !estado.dv) avisarError(e); });
    cargarExistencias(false).then(function () { if (vigente(gen)) pintar(); }, function () {});
    enviarPendientes();
  }

  // ---------- vista sencilla: inicio ----------

  function vistaFacil() {
    var gen = estado.gen;
    $vista.innerHTML = '<div id="fcPend"></div><h2 class="f-hola">Hola, ' + esc(nombreCorto()) + '</h2><p class="f-hoy" id="fHoy"></p><div class="f-inicio" id="fBotones">' +
      [puedeP('ventas', 'EDITAR') ? botonG({ id: 'vender', texto: 'Vender', ico: 'vender', clase: 'verde', ayuda: borradores().length ? (borradores().length === 1 ? 'Tienes una venta a medias' : 'Tienes ' + borradores().length + ' ventas a medias') : '' }) : '', puedeP('cobrar', 'EDITAR') ? botonG({ id: 'cobrar', texto: 'Cobrar', ico: 'billete' }) : '',
        puedeP('clientes', 'VER') ? botonG({ id: 'clientes', texto: 'Clientes', ico: 'clientes' }) : '', botonG({ id: 'camioneta', texto: 'Mi camioneta', ico: 'camioneta' })].join('') + '</div>' +
      '<button type="button" class="enlace f-mas" id="fMas">Más opciones (notas, pedidos y lo demás)</button>';
    alTocarG(document.getElementById('fBotones'), function (id) {
      if (id === 'vender') return ir({ p: 'fventa', paso: carrito().lineas.length ? 'productos' : 'cliente' });
      if (id === 'cobrar') { estado.cobro = null; return ir({ p: 'fcobrar', paso: 'quien' }); }
      ir(id);
    });
    document.getElementById('fMas').onclick = function () { ir('mas'); };
    function pintar() {
      if (!vigente(gen)) return;
      pintarPendientes(document.getElementById('fcPend'));
      var g = guardadoDe('cierreRuta', { mia: true, dia: hoyMas(0) }), r = g && g.data;
      var cola = enCola('registrarVenta').reduce(function (t, x) { return t + (Number(x.total) || 0); }, 0);
      document.getElementById('fHoy').innerHTML = r ? 'Hoy has vendido <b>' + esc(dinero(redondo(r.total_vendido + cola))) + '</b>' : '';
    }
    estado.repintar = pintar;
    conDatosVenta(gen, pintar);
    if (estado.alInicio) { var abre = estado.alInicio; estado.alInicio = null; setTimeout(function () { if (vigente(gen)) abre(); }, 0); }
    if (miCamioneta()) llamar('cierreRuta', { mia: true, dia: hoyMas(0) }).then(pintar, function () {});
  }

  // ---------- vista sencilla: vender por pasos ----------

  var PASOS_VENTA = ['cliente', 'productos', 'pago', 'confirmar'], PASO_TXT = { cliente: 'Cliente', productos: 'Productos', pago: 'Pago', confirmar: 'Confirmar' };
  function barraPasos(paso) {
    var i = PASOS_VENTA.indexOf(paso);
    return '<ol class="f-pasos" aria-label="Paso ' + (i + 1) + ' de 4">' + PASOS_VENTA.map(function (p, k) { return '<li class="' + (k < i ? 'hecho' : (k === i ? 'aqui' : '')) + '"' + (k === i ? ' aria-current="step"' : '') + '>' + PASO_TXT[p] + '</li>'; }).join('') + '</ol>';
  }
  function pasoVenta(paso) { abrir({ p: 'fventa', paso: paso }); }

  function vistaFacilVenta(st) {
    var gen = estado.gen, paso = st.paso || 'cliente', c = carrito();
    var cam = dv().camioneta_propia || (miCamioneta() || {}).id || '';
    if (c.modo === 'pedido') { borradorAlSalir(); ponerCarrito(c = carritoNuevo('venta')); }
    if (!c.pedido_id && cam && c.ubicacion_id !== cam) { c.ubicacion_id = cam; guardarCarrito(); }
    // Sin productos no se puede estar en los pasos de después (por ejemplo, al regresar tras guardar).
    if ((paso === 'pago' || paso === 'confirmar') && !c.lineas.length) paso = 'cliente';
    ({ cliente: fCliente, factura: fFactura, productos: fProductos, agregar: fAgregar, pago: fPago, confirmar: fConfirmar, borradores: fBorradores }[paso] || fCliente)(gen, c);
  }

  /** Paso 1: ¿a quién le vendes? */
  function fCliente(gen, c) {
    $vista.innerHTML = barraPasos('cliente') + '<h2>¿A quién le vendes?</h2>' + (c.lineas.length ? '<div class="nota-caja">Tienes una venta empezada con ' + cuantas(c.lineas.length, 'producto') + '. <button type="button" class="enlace" id="fVaciar">Empezar de nuevo</button></div>' : '') +
      (otrosBorradores().length ? '<div id="fMedias">' + botonG({ id: 'medias', texto: 'Seguir una venta a medias', ayuda: cuantas(otrosBorradores().length, 'guardada'), ico: 'notas' }) + '</div>' : '') +
      '<input id="fBus" type="search" autocomplete="off" placeholder="Escribe el nombre" aria-label="Buscar cliente"><div id="fLista" class="f-lista"></div>' +
      '<div id="fOtros">' + botonG({ id: 'mostrador', texto: 'Sin cliente', ayuda: 'Venta de mostrador, de contado' }) + (puedeP('clientes', 'EDITAR') ? botonG({ id: 'nuevo', texto: 'Cliente nuevo', ico: 'agregar' }) : '') + '</div>';
    var bus = document.getElementById('fBus');
    function elegir(id) {
      ponerCliente(c, id);
      if (!clientePorId(id)) { c.forma = 'CONTADO'; c.pagado = ''; }
      guardarCarrito();
      pasoVenta('factura');
    }
    function pintar() {
      if (!vigente(gen)) return;
      var lista = buscarClientes(bus.value);
      document.getElementById('fLista').innerHTML = lista.map(function (x) {
        var s = saldoCliente(x);
        return botonG({ id: x.id, texto: x.nombre, ayuda: x.saldo !== undefined && s.saldo > 0.005 ? 'Debe ' + dinero(s.saldo) : textoCredito(x) });
      }).join('') || '<p class="sub">' + (estado.dv ? 'Nadie con ese nombre.' : 'Cargando clientes…') + '</p>';
      alTocarG(document.getElementById('fLista'), elegir);
    }
    bus.oninput = pintar;
    alTocarG(document.getElementById('fOtros'), function (id) {
      if (id === 'mostrador') return elegir('');
      formCliente(null, { nombre: bus.value, alGuardar: function (cli) { if (vigente(gen)) elegir(cli.id); } });
    });
    if (document.getElementById('fMedias')) alTocarG(document.getElementById('fMedias'), function () { pasoVenta('borradores'); });
    var v = document.getElementById('fVaciar');
    if (v) v.onclick = function () {
      var antes = carrito(), suBorrador = borradores().filter(function (x) { return x.id === antes.bor; })[0], quien = claveBorradores();
      quitarBorrador(antes.bor); ponerCarrito(carritoNuevo('venta')); mostrar(history.state);
      avisarConDeshacer('Empezaste de nuevo.', function () { if (quien !== claveBorradores()) return; borradorAlSalir(); ponerCarrito(antes); if (suBorrador) ponerBorradores([suBorrador].concat(borradores())); if (vigente(estado.gen)) mostrar(history.state); });
    };
    estado.repintar = pintar;
    conDatosVenta(gen, pintar);
  }

  /** Paso 1b: lo que debe, lo que le queda y si quiere factura. */
  function fFactura(gen, c) {
    $vista.innerHTML = barraPasos('cliente') + '<div id="fCaja"></div>';
    function pintar() {
      if (!vigente(gen)) return;
      var cl = clientePorId(c.cliente_id), k = cl ? creditoDe(cl) : null, s = cl ? saldoCliente(cl) : null;
      document.getElementById('fCaja').innerHTML = '<div class="cliente-elegido"><strong>' + esc(cl ? cl.nombre : 'Venta de mostrador') + '</strong>' +
        (cl && cl.saldo !== undefined ? '<div class="f-dato">' + (s.saldo < -0.005 ? 'A favor: <b>' + esc(dinero(-s.saldo)) + '</b>' : 'Debe: <b>' + esc(dinero(s.saldo)) + '</b>') + '</div>' + (s.vencido > 0.005 ? '<div class="f-dato error-txt">Vencido: <b>' + esc(dinero(s.vencido)) + '</b></div>' : '') +
          '<div class="f-dato">' + (k.solo ? esc(k.solo.charAt(0).toUpperCase() + k.solo.slice(1)) : (k.sin ? 'Crédito sin límite' : 'Le queda de crédito: <b>' + esc(dinero(Math.max(0, k.disponible))) + '</b>')) + '</div>' + (lineaFrescura(cl) ? '<div class="sub">' + lineaFrescura(cl) + '</div>' : '') : '') + '</div>' +
        '<h2>¿Quiere factura?</h2><div class="f-dos" id="fSiNo">' + botonG({ id: 'F', texto: 'Sí', clase: c.clase === 'F' ? 'verde' : '', ayuda: (c.rec || {}).clase && c.clase === 'F' ? 'Como la última vez' : '' }) + botonG({ id: 'NF', texto: 'No', clase: c.clase === 'NF' ? 'verde' : '', ayuda: (c.rec || {}).clase && c.clase === 'NF' ? 'Como la última vez' : '' }) + '</div>' +
        (cl && !cl.rfc ? '<p class="sub">No tiene RFC guardado: con factura iría a público en general.' + (puedeP('clientes', 'EDITAR') ? ' <button type="button" class="enlace" id="fRfc">Agregar su RFC</button>' : '') + '</p>' : '');
      alTocarG(document.getElementById('fSiNo'), function (id) { c.clase = id; if (c.rec) c.rec.clase = false; guardarCarrito(); pasoVenta('productos'); });
      var b = document.getElementById('fRfc');
      if (b) b.onclick = function () { formCliente(cl, { enfocar: 'clRfc', alGuardar: function () { if (vigente(gen)) pintar(); } }); };
    }
    estado.repintar = pintar;
    pintar();
    if (c.cliente_id) refrescarSaldo(c.cliente_id, function () { if (vigente(gen) && !ventanaActual) pintar(); });
  }

  /** Paso 2: los productos, con − y + grandes. */
  function fProductos(gen, c) {
    if (!c.clase) { c.clase = 'NF'; guardarCarrito(); }
    $vista.innerHTML = barraPasos('productos') + '<h2>¿Qué se lleva?</h2><div id="vCambios"></div><div id="fLineas"></div>' + botonG({ id: 'agregar', texto: 'Agregar producto', ico: 'agregar' }) +
      '<div id="fDesc"></div><div id="fAut"></div><div class="f-pie"><div class="f-total" id="fTotal"></div><button type="button" class="btn f-seguir" id="fSeguir">Seguir</button><button type="button" class="btn sec f-seguir" id="fDespues">Dejarla para después</button></div>';
    document.getElementById('fDespues').onclick = function () {
      if (!guardarBorradorVenta(c)) return avisar('No se pudo guardar. Termina o borra alguna de tus ventas a medias.', true);
      ponerCarrito(carritoNuevo('venta')); ir(stInicio()); avisar('Guardada. Para seguirla: Vender, "Seguir una venta a medias".');
    };
    function guardar() { guardarCarrito(); pintar(); }
    function pintar() {
      if (!vigente(gen)) return;
      var rev = revisarCarrito(c);
      document.getElementById('fLineas').innerHTML = c.lineas.map(function (l, i) {
        var p = productoPorId(l.producto_id) || { nombre: 'Producto' }, x = rev.porLinea[i] || {};
        return '<div class="f-renglon' + (x.error ? ' falta' : '') + '"><div class="cv-cab">' + mosaico(p) + '<div class="cv-nombre"><strong>' + esc(p.nombre) + '</strong>' + etqControlado(p) + '</div><button type="button" class="ventana-x" data-quitar="' + i + '" aria-label="Quitar ' + esc(p.nombre) + '">' + ico('x') + '</button></div>' +
          '<div class="f-cant"><button type="button" data-menos="' + i + '" aria-label="Quitar uno">−</button><input type="number" min="1" step="1" inputmode="numeric" data-cant="' + i + '" aria-label="Cantidad de ' + esc(p.nombre) + '" value="' + esc(l.cantidad) + '"><button type="button" data-mas="' + i + '" aria-label="Agregar uno">+</button>' +
          '<span class="f-uni">' + esc(l.unidad === 'CAJA' ? 'cajas de ' + (Number(p.piezas_caja) || 1) : unidadTxt('PIEZA', Number(l.cantidad))) + '</span><b class="f-imp">' + esc(dinero(redondo(l.precio * l.cantidad))) + '</b></div>' +
          (precioAbierto === l ? htmlEditarPrecio(i, l, p) : '<div class="cv-abajo"><span></span>' + htmlPrecio(i, l, p) + '</div>') + htmlAvisosRenglon(i, x) +
          (x.traer ? '<div class="f-dos">' + '<button type="button" class="btn-g chico" data-compre="' + i + '">Lo compré en el camino</button><button type="button" class="btn-g chico" data-traigo="' + i + '">Sí lo traigo</button></div>' : '') + '</div>';
      }).join('') || '<p class="sub">Todavía no hay productos.</p>';
      var d = c.descuento;
      document.getElementById('fDesc').innerHTML = c.lineas.length ? '<label>Descuento</label><div class="f-tres" id="fDescB">' + [[0, 'Sin'], [5, '5 %'], [10, '10 %']].map(function (o) {
        var si = o[0] === 0 ? d.tipo === 'ninguno' : d.tipo === 'pct' && d.pct === o[0];
        return '<button type="button" class="btn-g chico' + (si ? ' verde' : '') + '" data-pct="' + o[0] + '" aria-pressed="' + si + '">' + o[1] + '</button>';
      }).join('') + '</div>' + (d.tipo === 'pct' && d.pct !== 5 && d.pct !== 10 ? '<p class="sub">Tiene su descuento guardado de ' + esc(d.pct) + ' %.</p>' : '') : '';
      document.getElementById('fTotal').innerHTML = c.lineas.length ? 'Total <b>' + esc(dinero(rev.total)) + '</b>' : '';
      document.getElementById('fSeguir').disabled = !c.lineas.length;
      document.getElementById('fDespues').classList.toggle('oculto', !c.lineas.length);
      document.getElementById('vCambios').innerHTML = htmlPreciosCambiados(c);
      conectarPreciosCambiados(c, pintar);
      function cada(sel, hacer) { Array.prototype.forEach.call($vista.querySelectorAll('[data-' + sel + ']'), function (b) { b.onclick = function () { hacer(Number(b.dataset[sel]), b); }; }); }
      cada('quitar', function (i) { c.lineas.splice(i, 1); guardar(); });
      cada('menos', function (i) { c.lineas[i].cantidad = Math.max(1, (Number(c.lineas[i].cantidad) || 1) - 1); guardar(); });
      cada('mas', function (i) { c.lineas[i].cantidad = (Number(c.lineas[i].cantidad) || 0) + 1; guardar(); });
      cada('traigo', function (i) { siLoTraigo(c.lineas[i], rev.porLinea[i].traer, guardar); });
      cada('compre', function (i) { ventanaCompra({ producto: productoPorId(c.lineas[i].producto_id), piezas: rev.porLinea[i].traer, alGuardar: function () { cargarExistencias(true).then(function () { if (vigente(gen)) pintar(); }, function () {}); } }); });
      cada('segunda', function (i) { pasarASegunda(c, i, rev.porLinea[i].segunda); guardar(); avisar('Al guardar esta nota se abre la otra, sin factura, para cobrarla aparte.'); });
      cada('pct', function (n) { c.descuento = n ? { tipo: 'pct', pct: n } : { tipo: 'ninguno', pct: 0 }; aplicarDescuento(c); guardar(); });
      conectarPrecio(document.getElementById('fLineas'), c, pintar, false);
      cajaAutorizacion(document.getElementById('fAut'), c, gen, pintar, function () { if (estado.repintar) estado.repintar(); });
      Array.prototype.forEach.call($vista.querySelectorAll('[data-cant]'), function (el) { el.onchange = function () { c.lineas[Number(el.dataset.cant)].cantidad = Math.max(1, Math.floor(Number(el.value) || 1)); guardar(); }; });
    }
    $vista.querySelector('[data-g=agregar]').onclick = function () { pasoVenta('agregar'); };
    document.getElementById('fSeguir').onclick = function () {
      var rev = revisarCarrito(c), malo = rev.porLinea.filter(function (x) { return x.error; })[0];
      if (malo) return avisar(malo.error, true);
      pasoVenta('pago');
    };
    estado.repintar = function () { var a = document.activeElement; if (!a || (a.dataset.cant === undefined && a.id !== 'vPrecio')) pintar(); };
    conDatosVenta(gen, function () { if (estado.repintar) estado.repintar(); });
  }

  /** v17: las ventas que se quedaron a medias. */
  function fBorradores(gen) {
    $vista.innerHTML = barraPasos('cliente') + '<h2>Ventas a medias</h2><ul class="lista" id="fBorr"></ul><p class="sub">No apartan producto: se lo lleva la primera que cierres.</p>';
    function pintar() {
      if (!vigente(gen)) return;
      var ul = document.getElementById('fBorr'), l = otrosBorradores();
      ul.innerHTML = htmlBorradores(l) || '<li class="sub">No tienes ventas a medias.</li>';
      conectarBorradores(ul, function () { pasoVenta('productos'); }, pintar);
    }
    estado.repintar = pintar;
    conDatosVenta(gen, pintar);
  }

  /** Paso 2b: buscar o escanear un producto y decir cuántos. */
  function fAgregar(gen, c) {
    $vista.innerHTML = barraPasos('productos') + '<h2>¿Qué producto?</h2>' + buscador('fBusP', 'fEscP', '', 'Escribe o escanea') + '<div id="fListaP" class="f-lista"></div>';
    var bus = document.getElementById('fBusP');
    function cuantos(p, unidad, lote) {
      var pc = Number(p.piezas_caja) || 1, u = unidad === 'CAJA' && pc > 1 ? 'CAJA' : 'PIEZA', n = 1;
      var cuerpo = ventana({ titulo: '¿Cuántos?', html: '<p><strong>' + esc(p.nombre) + '</strong>' + etqControlado(p) + '</p><div id="fcTodo"></div><button type="button" class="btn f-seguir" id="fcOk">Agregar</button>' });
      function pintar() {
        document.getElementById('fcTodo').innerHTML = (pc > 1 ? '<div class="f-dos">' + '<button type="button" class="btn-g chico' + (u === 'PIEZA' ? ' verde' : '') + '" data-u="PIEZA">Pieza</button><button type="button" class="btn-g chico' + (u === 'CAJA' ? ' verde' : '') + '" data-u="CAJA">Caja de ' + pc + '</button></div>' : '') +
          '<div class="f-cant grande"><button type="button" id="fcMenos" aria-label="Quitar uno">−</button><input id="fcN" type="number" min="1" step="1" inputmode="numeric" aria-label="Cantidad" value="' + n + '"><button type="button" id="fcMas" aria-label="Agregar uno">+</button></div>' +
          '<p class="f-dato">' + esc(dinero(precioConDescuento(p, u, c.descuento))) + ' cada ' + (u === 'CAJA' ? 'caja' : 'pieza') + '</p>';
        Array.prototype.forEach.call(cuerpo.querySelectorAll('[data-u]'), function (b) { b.onclick = function () { u = b.dataset.u; pintar(); }; });
        document.getElementById('fcMenos').onclick = function () { n = Math.max(1, n - 1); pintar(); };
        document.getElementById('fcMas').onclick = function () { n++; pintar(); };
        document.getElementById('fcN').oninput = function () { n = Math.max(1, Math.floor(Number(this.value) || 1)); };
      }
      pintar();
      document.getElementById('fcOk').onclick = function () {
        var antes = c.lineas.filter(function (x) { return x.producto_id === p.id && x.unidad === u && (x.lote_id || '') === (lote || ''); })[0], ya = antes ? Number(antes.cantidad) : 0;
        agregarAlCarrito(p, u, lote).cantidad = ya + n;
        guardarCarrito();
        cerrarVentana(false, function () { history.back(); });
      };
    }
    function pintar() {
      if (!vigente(gen)) return;
      var q = bus.value.trim(), lista;
      if (q) lista = buscarProductos(q).filter(function (p) { return p.activo === 'SI'; }).slice(0, 12);
      else {
        var hay = {};
        ((estado.ex && estado.ex.filas) || []).forEach(function (e) { if (e.ubicacion_id === c.ubicacion_id && !yaCaduco(e.caducidad)) hay[e.producto_id] = true; });
        lista = estado.productos.filter(function (p) { return p.activo === 'SI' && hay[p.id]; }).slice(0, 12);
      }
      document.getElementById('fListaP').innerHTML = (q || !lista.length ? '' : '<p class="sub">Lo que traes en la camioneta:</p>') + lista.map(function (p) {
        var lib = libresPara(c.ubicacion_id, p.id, null), n = c.clase === 'F' ? lib.F : lib.F + lib.NF;
        return '<button type="button" class="btn-g" data-g="' + esc(p.id) + '"><span class="g-txt">' + esc(p.nombre) + etqControlado(p) + '<span class="g-ayuda">' + esc([p.presentacion, dinero(p.precio_general), estado.ex ? 'traes ' + n + (c.clase === 'F' ? ' para facturar' : '') : ''].filter(Boolean).join(' · ')) + '</span></span></button>';
      }).join('') || '<p class="sub">Ningún producto con eso.</p>';
      alTocarG(document.getElementById('fListaP'), function (id) { cuantos(productoPorId(id), 'PIEZA', ''); });
    }
    bus.oninput = pintar;
    conEscaner('fEscP', function (codigo) {
      if (!vigente(gen)) return;
      var info = codigoInfo(codigo);
      if (!info) return avisar('Ningún producto tiene el código ' + codigoParaGuardar(codigo) + '.', true);
      if (info.p.activo !== 'SI') return avisar(info.p.nombre + ' está inactivo en el catálogo.', true);
      if (yaCaduco(info.caducidad)) return avisar(info.p.nombre + ': ese lote ya caducó. No se puede vender.', true);
      var e = info.lote ? lotesEn(c.ubicacion_id, info.p.id).filter(function (f) { return normal(f.lote) === normal(info.lote); })[0] : null;
      cuantos(info.p, info.tipo === 'caja' ? 'CAJA' : 'PIEZA', e ? e.lote_id : '');
    }, { limpiar: true });
    estado.repintar = pintar;
    pintar();
  }

  /** Paso 3: ¿cómo paga? */
  function fPago(gen, c) {
    $vista.innerHTML = barraPasos('pago') + '<div id="fCaja"></div>';
    if (!estado.comprobante) estado.comprobante = {};
    function seguir() { guardarCarrito(); pasoVenta('confirmar'); }
    function pintar() {
      if (!vigente(gen)) return;
      var rev = revisarCarrito(c), cl = clientePorId(c.cliente_id), k = cl ? creditoDe(cl) : null, falta = redondo(rev.total - (Number(c.pedido_pagado) || 0));
      var alcanza = k && !k.solo && (k.sin || falta <= k.disponible + 0.005), ant = k && !k.solo && !alcanza ? redondo(falta - Math.max(0, k.disponible)) : 0;
      var formas = dv().formas_pago || ['EFECTIVO', 'TRANSFERENCIA'], iconos = { EFECTIVO: 'billete', TRANSFERENCIA: 'telefono', TARJETA: 'tarjeta' };
      document.getElementById('fCaja').innerHTML = '<div class="f-total">Total <b>' + esc(dinero(rev.total)) + '</b></div><h2>¿Cómo paga?</h2><div id="fFormas">' +
        formas.map(function (f) { return botonG({ id: f, texto: nombreMetodo(f), ico: iconos[f] || 'ventas', clase: c.forma === 'CONTADO' && c.forma_pago === f ? 'verde' : '', ayuda: (c.rec || {}).pago && c.forma === 'CONTADO' && c.forma_pago === f ? 'Como la última vez' : '' }); }).join('') +
        (cl ? botonG({ id: 'CREDITO', texto: 'Crédito', ico: 'calendario', apagado: !!k.solo, clase: c.forma === 'CREDITO' ? 'verde' : '', ayuda: k.solo ? 'Es de ' + k.solo : (alcanza ? ((c.rec || {}).pago && c.forma === 'CREDITO' ? 'Como la última vez. Le alcanza' : 'Le alcanza') : 'Le faltan ' + dinero(ant) + ': con ese anticipo sí se puede') }) : '') + '</div><div id="fExtra"></div>';
      alTocarG(document.getElementById('fFormas'), function (id) {
        if (c.rec) c.rec.pago = false;
        if (id === 'CREDITO') { c.forma = 'CREDITO'; c.pagado = ant > 0 ? ant : ''; c.forma_pago = ''; } else { c.forma = 'CONTADO'; c.pagado = ''; c.forma_pago = id; }
        guardarCarrito(); pintar();
        if ((c.forma === 'CONTADO' && id !== 'TRANSFERENCIA') || (c.forma === 'CREDITO' && !ant)) seguir();
      });
      var x = document.getElementById('fExtra');
      if (c.forma === 'CREDITO' && Number(c.pagado) > 0) {
        x.innerHTML = '<div class="panel"><p>Pídele <b>' + esc(dinero(c.pagado)) + '</b> de anticipo. ¿Cómo te lo da?</p>' + formas.map(function (f) { return '<button type="button" class="btn-g chico' + (c.forma_pago === f ? ' verde' : '') + '" data-ant="' + f + '">' + esc(nombreMetodo(f)) + '</button>'; }).join('') + '<div id="fTransf"></div></div>';
        Array.prototype.forEach.call(x.querySelectorAll('[data-ant]'), function (b) { b.onclick = function () { c.forma_pago = b.dataset.ant; guardarCarrito(); pintar(); if (c.forma_pago !== 'TRANSFERENCIA') seguir(); }; });
      } else x.innerHTML = '<div id="fTransf"></div>';
      if (c.forma_pago === 'TRANSFERENCIA') {
        var t = document.getElementById('fTransf');
        t.innerHTML = htmlTransferencia('ft', estado.comprobante) + '<button type="button" class="btn f-seguir" id="fTransfOk">Seguir</button>';
        conectarTransferencia('ft', estado.comprobante);
        document.getElementById('fTransfOk').onclick = function () { if (faltaComprobante('TRANSFERENCIA', 1, estado.comprobante)) return avisar('Pon la clave de rastreo o la captura de la transferencia.', true); seguir(); };
      }
    }
    // Mientras se escribe la clave de rastreo no se vuelve a dibujar.
    estado.repintar = function () { var a = document.activeElement; if (!a || a.tagName !== 'INPUT') pintar(); };
    pintar();
    if (c.cliente_id) refrescarSaldo(c.cliente_id, function () { if (vigente(gen) && estado.repintar) estado.repintar(); });
  }

  /** Paso 4: revisar y guardar. */
  function fConfirmar(gen, c) {
    var rev = revisarCarrito(c), cl = clientePorId(c.cliente_id), paga = c.forma === 'CONTADO' ? redondo(rev.total - (Number(c.pedido_pagado) || 0)) : Number(c.pagado) || 0;
    $vista.innerHTML = barraPasos('confirmar') + '<h2>Revisa antes de guardar</h2><div class="panel resumen-credito"><div class="par"><span>Cliente</span><b>' + esc(cl ? cl.nombre : 'Mostrador') + '</b></div>' +
      c.lineas.map(function (l) { var p = productoPorId(l.producto_id) || {}; return '<div class="par"><span>' + esc(l.cantidad + ' ' + unidadTxt(l.unidad, Number(l.cantidad)) + ' · ' + (p.nombre || 'Producto')) + etqControlado(p) + '</span><b>' + esc(dinero(redondo(l.precio * l.cantidad))) + '</b></div>'; }).join('') +
      '<div class="par grande"><span>Total</span><b>' + esc(dinero(rev.total)) + '</b></div><div class="par"><span>Factura</span><b>' + (c.clase === 'F' ? 'Sí' : 'No') + '</b></div>' +
      '<div class="par"><span>Paga</span><b>' + esc(c.forma === 'CREDITO' ? 'A crédito' : nombreMetodo(c.forma_pago)) + '</b></div>' +
      (c.forma === 'CREDITO' ? (paga > 0 ? '<div class="par"><span>Anticipo en ' + esc(nombreMetodo(c.forma_pago).toLowerCase()) + '</span><b>' + esc(dinero(paga)) + '</b></div>' : '') + '<div class="par"><span>Queda a deber</span><b>' + esc(dinero(redondo(rev.total - paga))) + '</b></div>' : '') + '</div>' +
      (rev.errores.length ? '<div class="conflicto" role="alert">' + esc(rev.errores[0]) + '</div>' : '') + '<button type="button" class="btn f-seguir" id="fGuardar">Guardar venta</button><button type="button" class="btn sec f-seguir" id="fCorregir">Corregir</button>';
    var otra = false;
    document.getElementById('fCorregir').onclick = function () { history.back(); };
    document.getElementById('fGuardar').onclick = function () {
      guardarVentaDe(c, { boton: this, gen: gen, facil: true, sinResumen: true, repintar: function () { if (vigente(gen)) mostrar(history.state); }, alOtra: function () { otra = true; },
        alTerminar: function () { setTimeout(function () { ir(stInicio()); if (otra || carrito().lineas.length) ir({ p: 'fventa', paso: carrito().lineas.length ? 'productos' : 'cliente' }); }, 0); } });
    };
  }

  // ---------- vista sencilla: cobrar por pasos ----------

  function vistaFacilCobrar(st) {
    var gen = estado.gen, paso = st.paso || 'quien', x = estado.cobro, c = x ? clientePorId(x.cliente_id) : null;
    if (paso !== 'quien' && !c) paso = 'quien';
    if (paso === 'quien') {
      $vista.innerHTML = '<h2>¿Quién te paga?</h2><input id="fBus" type="search" autocomplete="off" placeholder="Escribe el nombre" aria-label="Buscar cliente"><div id="fLista" class="f-lista"></div>';
      var bus = document.getElementById('fBus');
      var pintar = function () {
        if (!vigente(gen)) return;
        var lista = (bus.value.trim() ? buscarClientes(bus.value) : (dv().clientes || []).filter(function (k) { return k.activo !== 'NO'; })).map(function (k) { return { c: k, s: saldoCliente(k) }; }).filter(function (k) { return k.s.saldo > 0.005; });
        if (!bus.value.trim()) lista.sort(function (a, b) { return b.s.vencido - a.s.vencido || b.s.saldo - a.s.saldo; });
        document.getElementById('fLista').innerHTML = lista.slice(0, 30).map(function (k) { return botonG({ id: k.c.id, texto: k.c.nombre, ayuda: 'Debe ' + dinero(k.s.saldo) + (k.s.vencido > 0.005 ? ' · vencido ' + dinero(k.s.vencido) : ''), clase: k.s.vencido > 0.005 ? 'urge' : '' }); }).join('') ||
          '<p class="sub">' + (estado.dv ? (bus.value.trim() ? 'Nadie con ese nombre debe algo.' : 'Nadie te debe por ahora.') : 'Cargando clientes…') + '</p>';
        alTocarG(document.getElementById('fLista'), function (id) { estado.cobro = { cliente_id: id, monto: 0, comp: {} }; abrir({ p: 'fcobrar', paso: 'cuanto' }); });
      };
      bus.oninput = pintar;
      estado.repintar = pintar;
      return conDatosVenta(gen, pintar);
    }
    if (paso === 'cuanto') {
      var alDia = estado.sinSenal || saldoFresco(c);
      $vista.innerHTML = '<div id="fCaja"></div>';
      var pintarC = function () {
        if (!vigente(gen)) return;
        var s = saldoCliente(c);
        document.getElementById('fCaja').innerHTML = '<div class="cliente-elegido"><strong>' + esc(c.nombre) + '</strong><div class="f-dato">Debe: <b>' + esc(dinero(s.saldo)) + '</b></div>' + (s.vencido > 0.005 ? '<div class="f-dato error-txt">Vencido: <b>' + esc(dinero(s.vencido)) + '</b></div>' : '') + (alDia ? '' : '<div class="sub">actualizando saldo…</div>') + '</div>' +
          '<h2>¿Cuánto te paga?</h2><div id="fCuanto">' + botonG({ id: 'todo', texto: 'Paga todo', ayuda: dinero(s.saldo), apagado: !alDia || !(s.saldo > 0) }) + botonG({ id: 'parte', texto: 'Paga una parte', apagado: !alDia || !(s.saldo > 0) }) + '</div><div id="fParte"></div>';
        alTocarG(document.getElementById('fCuanto'), function (id) {
          if (id === 'todo') { x.monto = s.saldo; return abrir({ p: 'fcobrar', paso: 'como' }); }
          document.getElementById('fParte').innerHTML = '<form id="fParteF"><label for="fMonto">¿Cuánto te da?</label><input id="fMonto" type="number" min="0.01" step="0.01" inputmode="decimal"><button type="submit" class="btn f-seguir">Seguir</button></form>';
          document.getElementById('fMonto').focus();
          document.getElementById('fParteF').onsubmit = function (ev) {
            ev.preventDefault();
            var n = redondo(document.getElementById('fMonto').value);
            if (!(n > 0)) return avisar('Escribe cuánto te da.', true);
            if (n > saldoCliente(c).saldo + 0.005) return avisar('Debe ' + dinero(saldoCliente(c).saldo) + '. No puede pagar más.', true);
            x.monto = n; abrir({ p: 'fcobrar', paso: 'como' });
          };
        });
      };
      pintarC();
      if (!alDia) llamar('saldoCliente', { cliente_id: c.id }).then(function (r) { c.saldo = r.saldo; c.vencido = r.vencido; c.saldo_ms = Date.now(); guardarSaldo(c); alDia = true; pintarC(); }, function () { alDia = estado.sinSenal; pintarC(); if (!alDia) avisar('No se pudo actualizar el saldo. Intenta otra vez.', true); });
      return;
    }
    // ¿Cómo te paga? y registrar.
    $vista.innerHTML = '<div class="cliente-elegido"><strong>' + esc(c.nombre) + '</strong><div class="f-dato">Paga <b>' + esc(dinero(x.monto)) + '</b></div></div><h2>¿Cómo te paga?</h2><div id="fFormas">' +
      (dv().formas_pago || ['EFECTIVO', 'TRANSFERENCIA']).map(function (f) { return botonG({ id: f, texto: nombreMetodo(f), ico: { EFECTIVO: 'billete', TRANSFERENCIA: 'telefono', TARJETA: 'tarjeta' }[f] || 'ventas' }); }).join('') + '</div><div id="fExtra"></div>';
    alTocarG(document.getElementById('fFormas'), function (id, b) {
      x.forma = id;
      Array.prototype.forEach.call(document.querySelectorAll('#fFormas [data-g]'), function (k) { k.classList.toggle('verde', k === b); });
      document.getElementById('fExtra').innerHTML = (id === 'TRANSFERENCIA' ? htmlTransferencia('fk', x.comp) : '') + '<button type="button" class="btn f-seguir" id="fCobrar">Registrar pago de ' + esc(dinero(x.monto)) + '</button>';
      if (id === 'TRANSFERENCIA') conectarTransferencia('fk', x.comp);
      document.getElementById('fCobrar').onclick = function () {
        registrarPagoDe(c, { boton: this, monto: x.monto, forma: x.forma, comp: x.comp, elegidas: [], pend: null, alTerminar: function (recibo) {
          estado.cobro = null;
          estado.alInicio = function () { ventanaRecibo(c, recibo, true); };
          ir(stInicio());
        } });
      };
      document.getElementById('fCobrar').scrollIntoView({ block: 'nearest' });
    });
  }

  // ---------- mi camioneta ----------

  function vistaCamioneta(st) {
    var gen = estado.gen, cam = miCamioneta();
    if (!cam) { $vista.innerHTML = '<h2>Mi camioneta</h2><div class="panel"><p>No tienes camioneta asignada. Pídesela a Dirección.</p></div>'; return; }
    if (st.sub === 'traigo') return vistaTraigo(cam, gen);
    function grupo(titulo, bs) { bs = bs.filter(Boolean); return bs.length ? '<h3>' + titulo + '</h3>' + bs.map(botonG).join('') : ''; }
    $vista.innerHTML = '<h2>Mi camioneta</h2><p class="sub">' + esc(cam.nombre) + '</p><div id="mcTodo">' +
      grupo('Hoy', [{ id: 'cerrar', texto: 'Cerrar mi ruta', ayuda: 'Lo que cobraste y el efectivo que entregas', ico: 'caja_dinero', clase: 'verde' }, puedeP('surtir_propia', 'EDITAR') || puedeP('mover', 'EDITAR') ? { id: 'surtir', texto: 'Resurtir mi camioneta', ayuda: 'Lo que vendiste, para volver a cargarlo', ico: 'productos' } : null, { id: 'traigo', texto: 'Qué traigo', ico: 'lupa' }]) +
      (puedeP('gastos_ruta', 'EDITAR') ? grupo('Pagué en ruta', [{ id: 'gasto', texto: 'Gasolina u otro gasto', ico: 'gasolina' }, { id: 'compra', texto: 'Compré un producto', ico: 'notas' }]) : '') +
      grupo('Ayudar en almacén', [puedeP('entradas', 'EDITAR') ? { id: 'entradas', texto: 'Recibir mercancía', ico: 'entradas' } : null, puedeP('contar', 'EDITAR') ? { id: 'conteo', texto: 'Contar', ico: 'conteo' } : null, puedeP('pedir_proveedor', 'EDITAR') ? { id: 'pedir', texto: 'Pedir a proveedor', ico: 'comprar' } : null]) + '</div>';
    alTocarG(document.getElementById('mcTodo'), function (id) { accionCamioneta(id, cam); });
  }

  /** Lo mismo desde "Mi camioneta" y desde "Mi día" (computadora). */
  function accionCamioneta(id, cam, alCambiar) {
    if (id === 'cerrar') return abrir({ p: 'ventas', sub: 'ruta' });
    if (id === 'surtir') return abrir({ p: 'surtir', id: cam.id });
    if (id === 'traigo') return abrir({ p: 'camioneta', sub: 'traigo' });
    if (id === 'gasto') return ventanaGasto({ alGuardar: alCambiar });
    if (id === 'compra') return ventanaCompra({ alGuardar: alCambiar });
    if (id === 'pedir') return abrir({ p: 'pedidosprov' });
    abrir({ p: id });
  }

  function vistaTraigo(cam, gen) {
    $vista.innerHTML = '<h2>Qué traigo</h2>' + buscador('trBus', 'trEsc', '', 'Buscar') + '<p class="sub" id="trCuando"></p><ul class="lista" id="trLista"></ul><div id="trMas"></div>';
    function pintar() {
      if (!vigente(gen)) return;
      var por = {}, q = document.getElementById('trBus').value;
      ((estado.ex && estado.ex.filas) || []).forEach(function (e) {
        if (e.ubicacion_id !== cam.id || !(e.F + e.NF)) return;
        var x = por[e.producto_id] || (por[e.producto_id] = { n: 0, mal: 0, cad: '' });
        if (yaCaduco(e.caducidad)) { x.mal += e.F + e.NF; return; }
        x.n += e.F + e.NF; if (e.caducidad && (!x.cad || e.caducidad < x.cad)) x.cad = e.caducidad;
      });
      document.getElementById('trCuando').textContent = estado.ex ? 'Actualizado ' + haceCuanto(estado.ex.t) : 'Cargando…';
      listaPorBloques(document.getElementById('trLista'), document.getElementById('trMas'), (q.trim() ? buscarProductos(q) : estado.productos).filter(function (p) { return por[p.id]; }), function (p) {
        var x = por[p.id];
        return '<li><strong>' + esc(p.nombre) + '</strong>' + etqControlado(p) + '<div class="cant"><span>Traes: <b>' + cantidadTexto(x.n, p) + '</b></span>' + (x.cad ? '<span>' + etiquetaCaducidad(x.cad) + '</span>' : '') + '</div>' + (x.mal ? '<div class="error-txt">' + cuantas(x.mal, 'pieza') + ' ya caducaron: sepáralas.</div>' : '') + '</li>';
      }, estado.ex ? 'Nada con ese nombre en tu camioneta.' : 'Cargando…');
    }
    document.getElementById('trBus').oninput = pintar;
    conEscaner('trEsc', function (codigo) { var p = productoPorCodigo(codigo); if (!p) return avisar('Ningún producto tiene ese código.', true); document.getElementById('trBus').value = p.nombre; pintar(); });
    estado.repintar = pintar;
    existenciasGuardadas(); pintar();
    cargarExistencias(true).then(pintar, function (e) { if (vigente(gen) && !estado.ex) avisarError(e); });
  }

  // ---------- gastos y compras en ruta ----------

  var GASTO_TXT = { GASOLINA: 'Gasolina', CASETA: 'Caseta', ESTACIONAMIENTO: 'Estacionamiento', OTRO: 'Otro' };
  function htmlFotoTicket(pref) { return '<label for="' + pref + 'Foto">Foto del ticket</label><input id="' + pref + 'Foto" type="file" accept="image/*"><div class="sub" id="' + pref + 'FotoTxt">Tómala ahora: Dirección la revisa en el cierre.</div>'; }
  function conectarFoto(pref, t) {
    var f = document.getElementById(pref + 'Foto');
    f.onchange = function () {
      if (!f.files || !f.files[0]) return;
      var x = document.getElementById(pref + 'FotoTxt'); x.textContent = 'Preparando la foto…';
      reducirImagen(f.files[0]).then(function (img) { t.imagen = img; if (x.isConnected) x.textContent = 'Foto lista ✓'; }, function () { if (x.isConnected) x.textContent = ''; avisar('No se pudo leer esa foto. Prueba con otra.', true); });
    };
  }
  /** Guarda (o deja en cola sin señal) el gasto o la compra y después manda la foto. */
  function mandarGasto(accion, datos, foto, resumen, boton, listo) {
    enviando(boton, true);
    guardarOEncolar(accion, datos, resumen, 'envio_id').then(function (r) {
      if (foto) { ponerEnCola({ accion: 'subirCaptura', datos: { gasto_envio: datos.envio_id, imagen: foto }, t: Date.now(), resumen: 'Foto del ticket', como: textoVerComo(), detras: true }); if (!r.pendiente) enviarPendientes(); }
      avisar(r.pendiente ? 'Sin señal: se guardó en el teléfono y se envía solo.' : 'Guardado. Se resta del efectivo que entregas.');
      if (accion === 'registrarCompraRuta' && !r.pendiente) cargarExistencias(true).catch(function () {});
      cerrarVentana(false, function () { if (listo) listo(r); });
    }).catch(function (e) { enviando(boton, false); avisarError(e); });
  }
  function sinFoto(t, seguir) {
    if (t.imagen || t.sinFoto) return seguir();
    t.sinFoto = true;
    avisar('Falta la foto del ticket. Si no la tienes, toca Guardar otra vez.', true);
  }

  function ventanaGasto(op) {
    op = op || {};
    var tipo = '', t = {};
    var cuerpo = ventana({ titulo: 'Gasto en ruta', html: '<form id="fGas"><p class="sub">Lo que pagaste con el efectivo de hoy.</p><div class="f-dos" id="gaTipos">' + Object.keys(GASTO_TXT).map(function (k) { return '<button type="button" class="btn-g chico" data-tipo="' + k + '">' + GASTO_TXT[k] + '</button>'; }).join('') + '</div>' +
      '<div id="gaOtro" class="oculto"><label for="gaNota">¿En qué?</label><input id="gaNota" maxlength="200"></div><label for="gaImp">¿Cuánto pagaste?</label><input id="gaImp" type="number" min="0.01" step="0.01" inputmode="decimal">' + htmlFotoTicket('ga') +
      '<div class="fila botones"><button type="button" class="btn sec" id="gaNo">Cancelar</button><button type="submit" class="btn">Guardar gasto</button></div></form>', hayCambios: function () { return !!(document.getElementById('gaImp').value || t.imagen); } });
    conectarFoto('ga', t);
    Array.prototype.forEach.call(cuerpo.querySelectorAll('[data-tipo]'), function (b) { b.onclick = function () { tipo = b.dataset.tipo; Array.prototype.forEach.call(cuerpo.querySelectorAll('[data-tipo]'), function (x) { x.classList.toggle('verde', x === b); }); document.getElementById('gaOtro').classList.toggle('oculto', tipo !== 'OTRO'); }; });
    document.getElementById('gaNo').onclick = function () { pedirCerrar(false); };
    cuerpo.querySelector('#fGas').onsubmit = function (ev) {
      ev.preventDefault();
      var imp = redondo(document.getElementById('gaImp').value), nota = document.getElementById('gaNota').value.trim(), b = this.querySelector('button[type=submit]');
      if (!tipo) return avisar('Elige en qué gastaste.', true);
      if (tipo === 'OTRO' && !nota) return avisar('Escribe en qué gastaste.', true);
      if (!(imp > 0)) return avisar('Escribe cuánto pagaste.', true);
      var d = { concepto: tipo, importe: imp, nota: tipo === 'OTRO' ? nota : '' };
      if (op.ubicacion_id) d.ubicacion_id = op.ubicacion_id;
      sinFoto(t, function () { mandarGasto('registrarGasto', d, t.imagen, GASTO_TXT[tipo] + ' ' + dinero(imp), b, op.alGuardar); });
    };
  }

  /** op: { producto, piezas, ubicacion_id, alGuardar }. */
  function ventanaCompra(op) {
    op = op || {};
    var p = op.producto || null, t = {};
    var cuerpo = ventana({ titulo: 'Compré un producto', html: '<form id="fCom"><p class="sub">Lo pagaste con el efectivo de hoy. Entra a tu camioneta sin factura; Dirección lo revisa en el cierre.</p><div id="coProd"></div>' +
      '<div class="fila"><div><label for="coPz">¿Cuántas piezas?</label><input id="coPz" type="number" min="1" step="1" inputmode="numeric" value="' + esc(op.piezas || '') + '"></div><div><label for="coImp">Total que pagaste</label><input id="coImp" type="number" min="0.01" step="0.01" inputmode="decimal"></div></div><div class="sub" id="coCada"></div>' +
      '<div class="fila"><div><label for="coLote">Lote</label><input id="coLote" maxlength="40"></div><div><label for="coCad">Caducidad</label><input id="coCad" type="date"></div></div><p class="sub" id="coLoteTxt"></p>' + htmlFotoTicket('co') +
      '<div class="fila botones"><button type="button" class="btn sec" id="coNo">Cancelar</button><button type="submit" class="btn">Guardar compra</button></div></form>', hayCambios: function () { return !!(document.getElementById('coImp').value || t.imagen); } });
    conectarFoto('co', t);
    function pintarProd() {
      var caja = document.getElementById('coProd');
      document.getElementById('coLoteTxt').textContent = p && p.requiere_lote === 'SI' ? 'Este producto lleva lote y caducidad: cópialos del empaque.' : '';
      if (p) {
        caja.innerHTML = '<div class="cliente-elegido"><strong>' + esc(p.nombre) + '</strong>' + etqControlado(p) + ' <button type="button" class="enlace" id="coOtro">Cambiar</button></div>';
        document.getElementById('coOtro').onclick = function () { p = null; pintarProd(); };
        return;
      }
      caja.innerHTML = '<label for="coBus">¿Qué compraste?</label>' + buscador('coBus', 'coEsc', '', 'Escribe o escanea') + '<ul class="lista sugerencias" id="coSug"></ul>';
      document.getElementById('coBus').oninput = function () {
        var q = this.value.trim(), lista = q ? buscarProductos(q).filter(function (x) { return x.activo === 'SI'; }).slice(0, 6) : [];
        document.getElementById('coSug').innerHTML = lista.map(function (x) { return '<li class="clic" data-id="' + esc(x.id) + '"><strong>' + esc(x.nombre) + '</strong>' + (x.presentacion ? ' <span class="sub">' + esc(x.presentacion) + '</span>' : '') + '</li>'; }).join('') || (q ? '<li class="sub">No está en el catálogo. Pide a Dirección que lo dé de alta, o guárdalo como gasto en "Otro".</li>' : '');
        Array.prototype.forEach.call(cuerpo.querySelectorAll('#coSug li[data-id]'), function (li) { li.onclick = function () { p = productoPorId(li.dataset.id); pintarProd(); }; });
      };
      conEscaner('coEsc', function (codigo) {
        var info = codigoInfo(codigo);
        if (!info) return avisar('Ningún producto tiene ese código.', true);
        p = info.p; pintarProd();
        if (info.lote) document.getElementById('coLote').value = info.lote;
        if (info.caducidad) document.getElementById('coCad').value = info.caducidad;
      });
    }
    function cada() {
      var pz = Number(document.getElementById('coPz').value) || 0, imp = Number(document.getElementById('coImp').value) || 0;
      document.getElementById('coCada').textContent = pz > 0 && imp > 0 ? 'Sale a ' + dinero(imp / pz) + ' por pieza.' : '';
    }
    document.getElementById('coPz').oninput = document.getElementById('coImp').oninput = cada;
    document.getElementById('coNo').onclick = function () { pedirCerrar(false); };
    pintarProd();
    cuerpo.querySelector('#fCom').onsubmit = function (ev) {
      ev.preventDefault();
      var pz = Math.floor(Number(document.getElementById('coPz').value) || 0), imp = redondo(document.getElementById('coImp').value), lote = document.getElementById('coLote').value.trim(), cad = document.getElementById('coCad').value, b = this.querySelector('button[type=submit]');
      if (!p) return avisar('Elige qué producto compraste.', true);
      if (!(pz > 0)) return avisar('Escribe cuántas piezas compraste.', true);
      if (!(imp > 0)) return avisar('Escribe cuánto pagaste en total.', true);
      if (p.requiere_lote === 'SI' && (!lote || !cad)) return avisar('Escribe el lote y la caducidad que dice el empaque.', true);
      if (yaCaduco(cad)) return avisar('Ese lote ya caducó. Revisa la fecha.', true);
      var d = { producto_id: p.id, piezas: pz, importe: imp, lote: lote, caducidad: cad };
      if (op.ubicacion_id) d.ubicacion_id = op.ubicacion_id;
      sinFoto(t, function () { mandarGasto('registrarCompraRuta', d, t.imagen, 'Compra de ' + p.nombre, b, op.alGuardar); });
    };
  }

  /** Foto del ticket de un gasto. */
  function verTicket(id) {
    var cuerpo = ventana({ titulo: 'Foto del ticket', html: '<p>Cargando…</p>' });
    llamar('verCaptura', { gasto_id: id }).then(function (r) {
      if (!cuerpo.isConnected) return;
      if (!/^data:image\/(jpeg|png);base64,[A-Za-z0-9+/=]+$/.test(r.imagen)) throw new Error('imagen');
      cuerpo.innerHTML = '<img class="captura" alt="Foto del ticket" src="' + esc(r.imagen) + '">';
    }).catch(function (e) { if (cuerpo.isConnected) cuerpo.innerHTML = '<p class="error-txt">' + esc(errorTexto(e)) + '</p>'; });
  }

  // ---------- cierre de ruta (nota por nota, con lo pagado en ruta) ----------

  function textoGasto(g) { return g.tipo === 'COMPRA' ? 'Compra: ' + g.producto + ' (' + cuantas(g.piezas, 'pieza') + ')' : (g.concepto === 'OTRO' ? g.nota || 'Otro gasto' : GASTO_TXT[g.concepto] || g.concepto); }
  function textoCobro(x) { return (x.que === 'VENTA' ? 'Nota ' + x.folio : (x.que === 'ANTICIPO' ? 'Anticipo de la nota ' + x.folio : (x.que === 'PEDIDO' ? 'Anticipo de pedido' : 'Abono' + (x.venta_id ? ' a la nota ' + x.folio : '')))) + (x.otro_dia ? ' (del ' + fechaDMA(x.otro_dia) + ')' : ''); }

  /** Las cuentas del cierre: cobrado en efectivo, menos lo pagado en ruta, lo que se debe entregar. */
  function htmlCuentas(r, deOtro) {
    var dev = (r.devoluciones || []).filter(function (d) { return d.forma_pago === 'EFECTIVO'; }).reduce(function (t, d) { return t + d.importe; }, 0);
    return '<div class="cuentas"><div class="par"><span>' + (deOtro ? 'Cobrado' : 'Cobraste') + ' en efectivo</span><b>' + esc(dinero(redondo((r.efectivo_cobrado === undefined ? r.efectivo_esperado : r.efectivo_cobrado) + dev))) + '</b></div>' +
      (dev ? '<div class="par"><span>' + (deOtro ? 'Regresado' : 'Regresaste') + ' a clientes</span><b>−' + esc(dinero(dev)) + '</b></div>' : '') +
      (r.gastos || []).map(function (g) { return '<div class="par"><span>' + esc(textoGasto(g)) + '</span><b>−' + esc(dinero(g.importe)) + '</b></div>'; }).join('') +
      '<div class="par grande"><span>' + (r.efectivo_esperado < -0.005 ? (deOtro ? 'Puso de su bolsa' : 'Pusiste de tu bolsa') : (deOtro ? 'Debe entregar' : 'Debes entregar')) + '</span><b>' + esc(dinero(Math.abs(r.efectivo_esperado))) + '</b></div></div>';
  }

  /** "Lo que cobré hoy", nota por nota: primero el efectivo, luego lo que ya está en el banco. */
  function htmlCobrado(r) {
    var ef = (r.cobrado || []).filter(function (x) { return x.forma_pago === 'EFECTIVO'; }), otros = (r.cobrado || []).filter(function (x) { return x.forma_pago !== 'EFECTIVO'; });
    function lista(l, vacio) {
      return '<ul class="lista cobros">' + (l.map(function (x) {
        return '<li' + (x.venta_id ? ' class="clic" data-venta="' + esc(x.venta_id) + '"' : '') + '><div class="mov-cab"><strong>' + esc(textoCobro(x)) + '</strong><b>' + esc(dinero(x.importe)) + '</b></div><div class="sub">' + esc(x.cliente || 'Mostrador') + (x.forma_pago !== 'EFECTIVO' ? ' · ' + esc(nombreMetodo(x.forma_pago)) : '') + '</div></li>';
      }).join('') || '<li class="sub">' + vacio + '</li>') + '</ul>';
    }
    function suma(l) { return dinero(redondo(l.reduce(function (t, x) { return t + x.importe; }, 0))); }
    return '<h3>Cobrado en efectivo <span class="sub">' + esc(suma(ef)) + '</span></h3>' + lista(ef, 'Nada en efectivo.') + '<h3>Transferencia y otros <span class="sub">' + esc(suma(otros)) + ' · no se entrega en la mano</span></h3>' + lista(otros, 'Nada por transferencia.');
  }

  /** Lo pagado en ruta. revisar: Dirección marca cada uno; quitar: el vendedor corrige antes de entregar. */
  function htmlGastos(r, op) {
    if (!(r.gastos || []).length) return '<p class="sub">Nada pagado en ruta.</p>';
    return '<ul class="lista">' + r.gastos.map(function (g) {
      return '<li class="gasto' + (g.estado === 'CON_DUDA' ? ' falta' : '') + '"><div class="mov-cab"><strong>' + esc(textoGasto(g)) + '</strong><b>' + esc(dinero(g.importe)) + '</b></div><div class="sub">' + esc(fechaHora(g.fecha)) + (g.lote ? ' · lote ' + esc(g.lote) + ', cad. ' + esc(fechaDMA(g.caducidad)) : '') + (g.nota && g.concepto !== 'OTRO' ? ' · ' + esc(g.nota) : '') + '</div>' +
        (g.por_pieza ? '<div class="sub">Salió a <b>' + esc(dinero(g.por_pieza)) + '</b> por pieza' + (g.costo_normal ? '; normalmente cuesta ' + esc(dinero(g.costo_normal)) + (g.por_pieza > g.costo_normal * 1.005 ? ' <span class="etq pronto">Más caro</span>' : '') : '') + '</div>' : '') +
        (g.estado === 'REVISADO' ? '<div class="sub">✓ Está bien' + (g.revisa ? ' · ' + esc(g.revisa) : '') + '</div>' : (g.estado === 'CON_DUDA' ? '<div class="error-txt">Con duda: ' + esc(g.nota_revisa) + '</div>' : '')) +
        '<div class="acciones">' + (g.foto ? '<button type="button" class="btn-chico" data-ticket="' + esc(g.id) + '">Ver ticket</button>' : '<span class="etq pronto">Sin foto del ticket</span>') +
        (op.revisar && g.estado !== 'REVISADO' ? '<button type="button" class="btn-chico lleno" data-fresco="1" data-bien="' + esc(g.id) + '">Está bien</button>' : '') + (op.revisar && g.estado !== 'CON_DUDA' ? '<button type="button" class="btn-chico" data-fresco="1" data-duda="' + esc(g.id) + '">Tengo duda</button>' : '') +
        (op.quitar ? '<button type="button" class="btn-chico" data-fresco="1" data-quitargasto="' + esc(g.id) + '">Quitar</button>' : '') + '</div></li>';
    }).join('') + '</ul>';
  }
  function conectarGastos(caja, r, alCambiar) {
    function cada(k, hacer) { Array.prototype.forEach.call(caja.querySelectorAll('[data-' + k + ']'), function (b) { b.onclick = function () { hacer(b.dataset[k], b); }; }); }
    cada('ticket', verTicket);
    cada('bien', function (id, b) { enviando(b, true, '…'); llamar('revisarGasto', { id: id, bien: true }).then(alCambiar, function (e) { enviando(b, false); avisarError(e); }); });
    cada('duda', function (id) {
      var cuerpo = ventana({ titulo: '¿Qué no cuadra?', html: '<form id="fDuda"><label for="duNota">Escríbelo para aclararlo con el vendedor</label><input id="duNota" maxlength="200" required><p class="sub">No cambia el efectivo que se entrega: solo queda anotado en este cierre.</p><div class="fila botones"><button type="button" class="btn sec" id="duNo">Regresar</button><button type="submit" class="btn">Guardar</button></div></form>' });
      document.getElementById('duNo').onclick = function () { cerrarVentana(); };
      cuerpo.querySelector('#fDuda').onsubmit = function (ev) {
        ev.preventDefault();
        var n = document.getElementById('duNota').value.trim(), b = this.querySelector('button[type=submit]');
        if (!n) return avisar('Escribe qué no cuadra.', true);
        enviando(b, true); llamar('revisarGasto', { id: id, bien: false, nota: n }).then(function () { cerrarVentana(false, alCambiar); }, function (e) { enviando(b, false); avisarError(e); });
      };
    });
    cada('quitargasto', function (id) {
      var g = r.gastos.filter(function (x) { return x.id === id; })[0];
      confirmar('¿Quitar este pago?', '<p>' + esc(textoGasto(g)) + ' por ' + esc(dinero(g.importe)) + '.' + (g.tipo === 'COMPRA' ? ' Las piezas también salen de tu camioneta.' : '') + '</p>', 'Quitar', function (b) {
        enviando(b, true); llamar('cancelarGasto', { id: id }).then(function () { avisar('Se quitó.'); if (g.tipo === 'COMPRA') cargarExistencias(true).catch(function () {}); cerrarVentana(false, alCambiar); }, function (e) { enviando(b, false); avisarError(e); });
      }, true);
    });
  }

  function htmlResurtir(r) {
    return (r.resurtir || []).length ? '<ul class="lista">' + r.resurtir.map(function (x) {
      var p = { piezas_caja: x.piezas_caja };
      return '<li><div class="mov-cab"><strong>' + esc(x.nombre) + '</strong><b>' + esc(piezasTxt(x.subir, p)) + '</b></div>' + (x.comprado ? '<div class="sub">Vendiste ' + x.vendido + ' y compraste ' + x.comprado + ' en ruta.</div>' : '') + '</li>';
    }).join('') + '</ul>' : '<p class="sub">Nada por resurtir de este día.</p>';
  }

  /** Hoja del cierre para imprimir: lo cobrado nota por nota, lo pagado y las dos cuentas. */
  function hojaCierre(r) {
    var ef = r.cobrado.filter(function (x) { return x.forma_pago === 'EFECTIVO'; }), otros = r.cobrado.filter(function (x) { return x.forma_pago !== 'EFECTIVO'; });
    var ent = r.entregas.filter(function (x) { return x.estado !== 'CANCELADO'; }).slice(-1)[0], dev = (r.devoluciones || []).filter(function (d) { return d.forma_pago === 'EFECTIVO'; });
    function fila(a, b, c, clase) { return '<tr' + (clase ? ' class="' + clase + '"' : '') + '><td>' + esc(a) + '</td><td>' + esc(b) + '</td><td class="num">' + esc(c) + '</td></tr>'; }
    var suma = redondo(ef.reduce(function (t, x) { return t + x.importe; }, 0));
    return '<h1>Cierre de ruta</h1><p>' + esc(empresa()) + '</p><p><b>' + esc(r.ubicacion) + '</b> · ' + esc(r.vendedor || '') + ' · ' + esc(fechaDMA(r.dia)) + '</p>' +
      '<h2>Cobrado en efectivo</h2><table>' + (ef.map(function (x) { return fila(textoCobro(x), x.cliente || 'Mostrador', dinero(x.importe)); }).join('') || fila('Nada en efectivo', '', '')) + fila('Suma', '', dinero(suma), 'suma') +
      dev.map(function (d) { return fila('Regresado, nota ' + d.folio, '', '−' + dinero(d.importe)); }).join('') + r.gastos.map(function (g) { return fila(textoGasto(g), g.estado === 'REVISADO' ? 'revisado' : (g.estado === 'CON_DUDA' ? 'con duda: ' + g.nota_revisa : 'por revisar'), '−' + dinero(g.importe)); }).join('') +
      fila(r.efectivo_esperado < 0 ? 'Puso de su bolsa' : 'Debe entregar', '', dinero(Math.abs(r.efectivo_esperado)), 'suma') + '</table>' +
      '<table class="conteos">' + fila('Contó ' + (r.vendedor || 'el vendedor'), ent ? fechaHora(ent.fecha) : '', ent ? dinero(ent.entregado) : '____________') + fila('Contó Dirección', ent && ent.recibe ? ent.recibe + ' · ' + fechaHora(ent.fecha_recibe) : '', ent && ent.estado === 'RECIBIDO' ? dinero(ent.recibido) : '____________') + '</table>' +
      (otros.length ? '<h2>Transferencia y otros (no se entrega en la mano)</h2><table>' + otros.map(function (x) { return fila(textoCobro(x), (x.cliente || 'Mostrador') + ' · ' + nombreMetodo(x.forma_pago), dinero(x.importe)); }).join('') + '</table>' : '') +
      (ent && ent.nota ? '<p>Nota: ' + esc(ent.nota) + '</p>' : '') + (r.sin_detalle ? '<p>De este cierre solo se guardaron los totales.</p>' : '');
  }
  function imprimirHoja(html) {
    var h = document.getElementById('hojaImprimir');
    if (!h) { h = document.createElement('div'); h.id = 'hojaImprimir'; document.body.appendChild(h); }
    h.innerHTML = html;
    if (typeof window.print !== 'function') return avisar('Este equipo no puede imprimir desde la app.', true);
    window.print();
  }

  // ---------- inicio: "Mi día" (vendedor en la computadora) y tablero de Dirección ----------

  function vistaInicio(st) { return rolEf() === 'VENDEDOR' ? vistaMiDia(st) : vistaTablero(st); }

  function vistaMiDia() {
    var gen = estado.gen, cam = miCamioneta();
    $vista.innerHTML = '<h2>Hola, ' + esc(nombreCorto()) + '</h2><div id="mdPend"></div>' + (cam ? '<div id="mdCuerpo"><p>Cargando…</p></div>' : '<div class="panel"><p>No tienes camioneta asignada. Pídesela a Dirección.</p></div>');
    if (!cam) return;
    function pintar(r) {
      if (!vigente(gen)) return;
      pintarPendientes(document.getElementById('mdPend'));
      ['cobrado', 'gastos', 'resurtir'].forEach(function (k) { if (!Array.isArray(r[k])) r[k] = []; });
      var ent = r.entregas.filter(function (x) { return x.estado !== 'CANCELADO'; }).slice(-1)[0];
      document.getElementById('mdCuerpo').innerHTML = '<div class="tablero mi-dia"><section class="panel ancho"><h3>Cerrar mi ruta</h3>' + htmlCuentas(r) +
        (ent ? '<div class="resumen">' + (ent.estado === 'RECIBIDO' ? 'Dirección ya lo recibió: ' + esc(dinero(ent.recibido)) + '.' : 'Ya entregaste ' + esc(dinero(ent.entregado)) + '. Falta que Dirección lo cuente.') + '</div>' : '') +
        '<div class="acciones"><button type="button" class="btn" data-g="cerrar">' + (ent ? 'Ver mi cierre' : 'Contar y entregar') + '</button>' + (!ent && puedeP('gastos_ruta', 'EDITAR') ? '<button type="button" class="btn-chico" data-g="gasto">Agregar gasto</button><button type="button" class="btn-chico" data-g="compra">Compré un producto</button>' : '') + '<button type="button" class="btn-chico" data-g="imprimir">' + ico('imprimir') + ' Imprimir</button></div></section>' +
        '<section class="panel"><h3>Lo que cobré hoy</h3>' + htmlCobrado(r) + '</section>' +
        '<section class="panel"><h3>Para resurtir mi camioneta</h3>' + htmlResurtir(r) + (puedeP('surtir_propia', 'EDITAR') || puedeP('mover', 'EDITAR') ? '<button type="button" class="btn sec" data-g="surtir">Resurtir mi camioneta</button>' : '') + '</section>' +
        '<section class="panel ancho"><h3>En el almacén</h3><div class="atajos">' + [puedeP('entradas', 'EDITAR') ? ['entradas', 'entradas', 'Recibir mercancía'] : 0, puedeP('contar', 'EDITAR') ? ['conteo', 'conteo', 'Contar'] : 0, puedeP('pedir_proveedor', 'EDITAR') ? ['pedir', 'comprar', 'Pedir a proveedor'] : 0, ['traigo', 'lupa', 'Qué traigo']].filter(Boolean).map(function (b) { return '<button type="button" class="atajo" data-g="' + b[0] + '">' + ico(b[1]) + ' ' + b[2] + '</button>'; }).join('') + '</div></section></div>';
      alTocarG(document.getElementById('mdCuerpo'), function (id) { if (id === 'imprimir') return imprimirHoja(hojaCierre(r)); accionCamioneta(id, cam, cargar); });
      conectarNotas(document.getElementById('mdCuerpo'), gen, cargar);
    }
    function cargar() { alInstante('cierreRuta', { mia: true, dia: hoyMas(0) }, cajaDe('mdCuerpo', gen), pintar, function (e) { if (vigente(gen)) document.getElementById('mdCuerpo').innerHTML = '<p class="error-txt">' + esc(errorTexto(e)) + '</p>'; }); }
    estado.repintar = cargar;
    cargar(); enviarPendientes();
  }

  // ---------- v16: tablero de Dirección con tarjetas que se escogen, se mueven, se agrandan y se quitan ----------

  var ACOMODO_ORIGINAL = 'ventas*,cobrar,pagar,resurtir,caduca,cierre,facturar,vendedor';
  var CON_DATOS_APARTE = ['cobrar', 'pagar', 'facturar', 'vendedor', 'top', 'ganancia', 'inactivos'];
  var TARJETAS = {
    ventas: ['Ventas de hoy', 'ventas', 'c-ven'], cobrar: ['Por cobrar', 'cobranza', 'c-cli'], pagar: ['Por pagar', 'proveedores', 'c-pro'], resurtir: ['Por resurtir', 'productos', 'c-pro'], caduca: ['Por caducar', 'lotes', 'c-pro'],
    cierre: ['Cierre del día', 'ruta', 'c-ven'], facturar: ['Por facturar', 'facturar', 'c-fac'], vendedor: ['Ventas por vendedor', 'vender', 'c-ven'], top: ['Lo más vendido', 'capsula', 'c-pro'],
    ganancia: ['Ganancia del mes', 'caja_dinero', 'c-fac'], inactivos: ['Clientes sin comprar', 'cliente', 'c-cli']
  };
  var tableroPorGuardar = null; // reloj del guardado del acomodo

  function puedeTarjeta(k) { return k === 'ganancia' ? puedeP('costos', 'VER') : (k === 'pagar' ? puedeP('proveedores', 'VER') : true); }
  /** "ventas*,cobrar" → [{ id, g }]; vacío = el original; "-" = sin tarjetas. */
  function leerAcomodo(t) {
    var visto = {};
    return (t === '-' ? [] : lista(t || ACOMODO_ORIGINAL)).map(function (x) { return { id: x.replace('*', ''), g: x.slice(-1) === '*' }; })
      .filter(function (x) { var si = TARJETAS[x.id] && !visto[x.id] && puedeTarjeta(x.id); visto[x.id] = true; return si; });
  }

  function vistaTablero() {
    var gen = estado.gen, ultimo = null, moviendo = null, esperaba = false;
    function elSuyo() { return leerAcomodo(estado.verComo ? '' : estado.miTablero); } // en "Ver como" se ve el original y no se guarda nada
    function enTexto(l) { return l.map(function (x) { return x.id + (x.g ? '*' : ''); }).join(','); }
    var acomodo = elSuyo(), base = enTexto(acomodo);
    $vista.innerHTML = '<div id="tbCab"><h2>Hola, ' + esc(nombreCorto()) + '</h2><p class="sub" id="tbResumen"></p></div><div id="tbCuerpo"><p>Cargando…</p></div>';

    function guardar() {
      if (estado.verComo) return;
      var t = enTexto(acomodo) || '-';
      if (t === ACOMODO_ORIGINAL) t = '';
      estado.miTablero = t; base = enTexto(elSuyo());
      var g = leer(claveCache('datosBase', {}));
      if (g && g.data) { g.data.mi_tablero = t; escribir(claveCache('datosBase', {}), g); }
      clearTimeout(tableroPorGuardar);
      tableroPorGuardar = setTimeout(function () {
        llamar('guardarMiTablero', { acomodo: t }).then(function () { tableroPorGuardar = null; }, function (e) { tableroPorGuardar = null; avisar('El acomodo del tablero no se guardó: ' + errorTexto(e), true); });
      }, 700);
    }
    function lugar(id) { return acomodo.map(function (x) { return x.id; }).indexOf(id); }
    /** Aplica un cambio al acomodo, lo guarda y repinta (pide los datos de la tarjeta si hacen falta). */
    function cambiar(hacer, foco) {
      hacer(); guardar(); pintar(ultimo); cargar();
      var b = foco && document.querySelector('#tbCuerpo [data-tar="' + foco + '"] .asa'); if (b) b.focus();
    }
    function intercambiar(a, b) { var t = acomodo[a]; acomodo[a] = acomodo[b]; acomodo[b] = t; }
    function quitar(id) {
      var i = lugar(id), x = acomodo[i];
      cambiar(function () { acomodo.splice(i, 1); });
      avisarConDeshacer('Quitaste "' + TARJETAS[id][0] + '" del tablero.', function () { if (vigente(gen) && lugar(id) < 0) cambiar(function () { acomodo.splice(Math.min(i, acomodo.length), 0, x); }); });
    }
    /** Tocar el asa (sin arrastrar): lo mismo con botones, para quien no quiera arrastrar. */
    function menuTarjeta(id) {
      var i = lugar(id), x = acomodo[i];
      if (!x) return;
      var cuerpo = ventana({ titulo: TARJETAS[id][0], color: TARJETAS[id][2], html: '<p class="sub">También la puedes arrastrar desde sus puntos hasta el lugar de otra.</p><div class="mover-tarjeta">' +
        [['subir', 'Subir un lugar', i > 0], ['primero', 'Poner hasta arriba', i > 1], ['bajar', 'Bajar un lugar', i < acomodo.length - 1], ['tam', x.g ? 'Hacerla chica' : 'Hacerla grande, con más renglones', true], ['quitar', 'Quitar del tablero', true]]
          .filter(function (b) { return b[2]; }).map(function (b) { return '<button type="button" class="btn sec" data-mt="' + b[0] + '">' + b[1] + '</button>'; }).join('') + '</div>' });
      Array.prototype.forEach.call(cuerpo.querySelectorAll('[data-mt]'), function (b) {
        b.onclick = function () {
          cerrarVentana(false, function () {
            if (!vigente(gen)) return;
            var que = b.dataset.mt;
            if (que === 'quitar') return quitar(id);
            cambiar(function () {
              if (que === 'tam') x.g = !x.g; else if (que === 'primero') acomodo.unshift(acomodo.splice(i, 1)[0]); else intercambiar(i, i + (que === 'subir' ? -1 : 1));
            }, id);
          });
        };
      });
    }

    // ----- lo de adentro de cada tarjeta -----
    var espera = '<p class="sub">Cargando…</p>';
    function dato(n, texto) { return '<div class="dato">' + esc(n) + '<small>' + esc(texto) + '</small></div>'; }
    function filas(l) { return l.length ? '<ul class="filas">' + l.map(function (x) { return '<li' + (x[2] ? ' class="clic" ' + x[2] : '') + '><span>' + x[0] + '</span>' + x[1] + '</li>'; }).join('') + '</ul>' : ''; }
    /** v17: botón que abre la sección completa. */
    function atajo(que, texto) { return '<div class="acciones"><button type="button" class="btn-chico" data-ir="' + que + '">' + esc(texto) + '</button></div>'; }
    function cifras(l) { return '<div class="cifras">' + l.map(function (x) { return '<div><span>' + x[0] + '</span><b>' + esc(x[1]) + '</b></div>'; }).join('') + '</div>'; }
    function horiz(l) {
      var m = Math.max.apply(null, l.map(function (x) { return x[1]; }).concat([1]));
      return l.map(function (x) { return '<div class="horiz"><span>' + esc(x[0]) + '</span><svg viewBox="0 0 100 16" preserveAspectRatio="none" aria-hidden="true"><rect width="' + Math.max(1, x[1] / m * 100).toFixed(1) + '" height="16"/></svg><b>' + esc(x[2]) + '</b></div>'; }).join('');
    }
    var ADENTRO_TARJETA = {
      ventas: function (r) {
        var maxS = Math.max.apply(null, r.semana.map(function (d) { return d.vendido; }).concat([1]));
        return cifras([['Vendido', dinero(r.dia.vendido)], ['Cobrado hoy', dinero(r.dia.cobrado)], ['A crédito', dinero(r.dia.credito)], ['Notas', r.dia.notas]]) +
          '<h4>Últimos 7 días</h4><div class="barras">' + r.semana.map(function (d) { return '<div class="dia7" title="' + esc(fechaDMA(d.dia) + ': ' + dinero(d.vendido)) + '"><span class="b-val">' + esc(d.vendido >= 1000 ? '$' + (d.vendido / 1000).toFixed(1) + ' mil' : '$' + Math.round(d.vendido)) + '</span><i data-alto="' + Math.round(d.vendido / maxS * 100) + '"></i><span>' + esc(String(d.dia).slice(8, 10)) + '</span></div>'; }).join('') + '</div>';
      },
      cobrar: function (r, g) {
        if (!r.cobrar) return espera;
        if (!r.cobrar.n) return '<p class="sub">Nadie te debe.</p>' + atajo('cobranza', 'Abrir Cobranza');
        return dato(dinero(r.cobrar.total), r.cobrar.vencido > 0 ? dinero(r.cobrar.vencido) + ' ya vencido' : 'nada vencido') +
          filas(r.cobrar.items.slice(0, g ? 8 : 4).map(function (c) { return [esc(c.nombre), c.vencido > 0 ? '<span class="etq pronto">Vencido ' + esc(dinero(c.vencido)) + '</span>' : '<b>' + esc(dinero(c.saldo)) + '</b>', 'data-cli="' + esc(c.id) + '"']; })) + atajo('cobranza', 'Abrir Cobranza');
      },
      pagar: function (r, g) {
        var p = r.pagar;
        if (!p) return espera;
        return (p.n ? dato(dinero(p.total), p.vencido > 0 ? dinero(p.vencido) + ' ya vencido' : (p.semana > 0 ? dinero(p.semana) + ' vence en 7 días' : 'nada vence esta semana')) +
          filas(p.items.slice(0, g ? 8 : 4).map(function (x) { return [esc(x.nombre), x.vencido > 0 ? '<span class="etq pronto">Vencido ' + esc(dinero(x.vencido)) + '</span>' : '<b>' + esc(dinero(x.saldo)) + '</b>', 'data-provee="' + esc(x.id) + '" data-nom="' + esc(x.nombre) + '"']; })) : '<p class="sub">No se debe nada a proveedores.</p>') + atajo('proveedores', 'Abrir Proveedores');
      },
      resurtir: function (r, g) {
        var l = estado.ex ? itemsResurtir() : null;
        function quien(suyos, texto) { return suyos.length ? '<div class="sub">' + texto + ': ' + esc(suyos.map(function (x) { return x.proveedor + ' (' + x.n + (x.pide ? ', ' + x.pide : '') + ')'; }).join(', ')) + '</div>' : ''; }
        if (l ? !l.length : !r.pedir.length) return '<p class="sub">Todo está arriba de su mínimo y no falta nada para pedidos.</p>';
        return (l ? dato(l.length, l.length === 1 ? 'producto por resurtir' : 'productos por resurtir') + filas(l.slice(0, g ? 8 : 4).map(function (x) { return [esc(x.p.nombre), x.soloPedido ? '<b>faltan ' + esc(x.pedido.faltan) + ' para pedidos</b>' : x.total > 0 ? '<b>' + (x.min > x.total ? 'faltan ' + (x.min - x.total) : 'en su mínimo') + '</b>' : '<span class="etq pronto">Agotado</span>']; })) : '') +
          quien(r.pedir.filter(function (x) { return !x.pide_id; }), 'Lo pides tú') + quien(r.pedir.filter(function (x) { return x.pide_id; }), 'Lo pide el vendedor') +
          '<div class="acciones"><button type="button" class="btn-chico lleno" data-ir="pedir">Armar pedidos</button></div>';
      },
      caduca: function (r, g) {
        if (!r.caducan.n) return '<p class="sub">Nada caduca en los próximos 30 días.</p>' + atajo('caduca', 'Ver caducidades');
        // v17: el mismo número que la lista de Caducidades: un lote en dos almacenes son dos renglones.
        var en30 = TRAMOS.filter(function (t) { return t.id === 'd30'; })[0], n = estado.ex ? estado.ex.filas.filter(function (e) { return e.F + e.NF > 0 && en30.entra(diasParaCaducar(e.caducidad)); }).length : r.caducan.n;
        return dato(n || r.caducan.n, n > r.caducan.n ? 'por caducar en 30 días (' + cuantas(r.caducan.n, 'lote') + ', contando cada almacén)' : (r.caducan.n === 1 ? 'lote caduca en 30 días' : 'lotes caducan en 30 días')) +
          filas(r.caducan.items.slice(0, g ? 8 : 4).map(function (c) { return [esc(c.nombre) + '<br><span class="sub">Lote ' + esc(c.lote || 's/lote') + ' · ' + esc(cuantas(c.piezas, 'pieza')) + '</span>', '<span class="etq pronto">' + esc(fechaDMA(c.caducidad)) + '</span>', 'data-lote="' + esc(c.lote_id) + '"']; })) + atajo('caduca', 'Ver los de 30 días');
      },
      cierre: function (r) { return '<ul class="lista">' + (r.cierres.map(function (c) {
          return '<li><div class="mov-cab"><strong>' + esc(c.vendedor || c.ubicacion) + '</strong><b>' + esc(c.estado !== 'RECIBIDO' && c.estado !== 'ENTREGADO' && c.esperado < 0 ? 'Puso ' + dinero(-c.esperado) + ' de su bolsa' : dinero(c.estado === 'RECIBIDO' ? c.recibido : (c.estado === 'ENTREGADO' ? c.entregado : c.esperado))) + '</b></div><div class="sub">' + esc(c.ubicacion) + (c.dia !== r.hoy ? ' · <b>del ' + esc(fechaDMA(c.dia)) + '</b>' : '') + ' · ' + esc(cuantas(c.notas, 'nota')) + (c.gastos_n ? ' · pagó en ruta ' + esc(dinero(c.gastado)) : '') + '</div>' +
            (c.estado === 'ENTREGADO' ? '<div>' + (Math.abs(c.entregado - Math.max(0, c.esperado)) > 0.005 ? '<span class="error-txt">Debía entregar ' + esc(dinero(Math.max(0, c.esperado))) + '</span>' : 'Cuadra con lo cobrado') + (c.por_revisar ? ' · ' + c.por_revisar + ' por revisar' : '') + '</div>' : '<div class="sub">' + (c.estado === 'RECIBIDO' ? '✓ Ya lo recibiste' : 'Todavía no entrega') + '</div>') +
            '<div class="acciones"><button type="button" class="btn-chico' + (c.estado === 'ENTREGADO' ? ' lleno' : '') + '" data-cam="' + esc(c.ubicacion_id) + '" data-dia="' + esc(c.dia) + '">' + (c.estado === 'ENTREGADO' ? 'Revisar y contar' : 'Ver') + '</button></div></li>'; }).join('') || '<li class="sub">Ninguna camioneta con vendedor.</li>') + '</ul>'; },
      facturar: function (r, g) {
        var f = r.facturar;
        if (!f) return espera;
        if (!f.n) return '<p class="sub">Nada por facturar.</p>';
        return cifras([['Notas', f.n], ['Al cliente', dinero(f.cliente)], ['Público en general', dinero(f.publico)], ['IVA 16 %', dinero(f.iva16)]]) +
          filas(f.items.slice(0, g ? 6 : 2).map(function (v) { return [esc(v.folio + ' · ' + (v.cliente || 'Mostrador')), '<b>' + esc(dinero(v.total)) + '</b>', 'data-nota="' + esc(v.id) + '"']; }));
      },
      vendedor: function (r) { return !r.vendedores ? espera : '<h4>Últimos 7 días</h4>' + (horiz(r.vendedores.map(function (v) { return [v.nombre, v.total, dinero(v.total)]; })) || '<p class="sub">Sin ventas.</p>'); },
      top: function (r, g) { return !r.top ? espera : '<h4>Últimos 7 días, en piezas</h4>' + (horiz(r.top.slice(0, g ? 8 : 5).map(function (p) { return [p.nombre, p.piezas, p.piezas]; })) || '<p class="sub">Sin ventas.</p>'); },
      ganancia: function (r) {
        var g = r.ganancia;
        if (!g) return espera;
        return (g.vendido > 0 ? dato(dinero(g.ganancia), g.pct + ' % de ' + dinero(g.vendido) + ' vendidos este mes') : '<p class="sub">Todavía no hay ventas con costo este mes.</p>') +
          '<p class="sub">Es un estimado: usa el costo de hoy de cada producto, con IVA.' + (g.sin_costo ? ' Falta contar ' + esc(cuantas(g.sin_costo, 'producto')) + ' sin costo confirmado.' : '') + '</p>';
      },
      inactivos: function (r, g) {
        if (!r.inactivos) return espera;
        if (!r.inactivos.n) return '<p class="sub">Todos compraron en los últimos 30 días.</p>';
        return dato(r.inactivos.n, r.inactivos.n === 1 ? 'cliente con más de 30 días sin comprar' : 'clientes con más de 30 días sin comprar') + filas(r.inactivos.items.slice(0, g ? 8 : 4).map(function (c) { return [esc(c.nombre), '<b>' + c.dias + ' días</b>', 'data-cli="' + esc(c.id) + '"']; }));
      }
    };
    function tarjeta(x, r) {
      var t = TARJETAS[x.id], tam = (x.g ? 'Hacer chica' : 'Hacer grande');
      return '<section class="panel ' + t[2] + (x.g ? ' grande' : '') + '" data-tar="' + x.id + '" aria-label="' + esc(t[0]) + '"><div class="ph"><button type="button" class="asa" title="Arrastra para mover, o toca para ver opciones" aria-label="Mover ' + esc(t[0]) + '">' + ico('puntos') + '</button>' + sello(t[1], 'chico') + '<b>' + esc(t[0]) + '</b>' +
        '<button type="button" class="tam" title="' + tam + '" aria-label="' + tam + ' ' + esc(t[0]) + '">' + ico('tam') + '</button><button type="button" class="quita" title="Quitar" aria-label="Quitar ' + esc(t[0]) + '">' + ico('x') + '</button></div>' + ADENTRO_TARJETA[x.id](r, x.g) + '</section>';
    }

    function pintar(r) {
      if (!vigente(gen) || !r) return;
      ultimo = r;
      if (moviendo) { esperaba = true; return; } // a media arrastrada no se redibuja
      var caja = document.getElementById('tbCuerpo');
      if (!caja) return;
      sinBrincar(caja, function () { pintarTodo(r, caja); });
    }
    function pintarTodo(r, caja) {
      var porRev = r.cierres.filter(function (c) { return c.estado === 'ENTREGADO'; }), n1 = r.autorizaciones.length + r.solicitudes.length + (r.transferencias.n ? 1 : 0), decidir = n1 + porRev.length;
      // Si quitó la tarjeta del cierre, los cierres por revisar salen en lo fijo: lo que hay que decidir nunca se esconde.
      var sueltos = lugar('cierre') < 0 ? porRev : [], n = n1 + sueltos.length;
      document.getElementById('tbResumen').textContent = decidir ? 'Tienes ' + decidir + (decidir === 1 ? ' cosa' : ' cosas') + ' por decidir.' : 'No tienes nada por decidir.';
      var fuera = Object.keys(TARJETAS).filter(function (k) { return lugar(k) < 0 && puedeTarjeta(k); });
      caja.innerHTML = '<section class="panel fijo-arriba' + (n ? '' : ' nada') + '" data-sec="autorizar"><div class="con-sello">' + sello('revisar', 'chico') + '<div><strong>Por autorizar</strong> ' + (n ? '<span class="contador">' + n + '</span>' : '<span class="sub">nada pendiente</span>') + '</div></div>' + (n ? '<ul class="lista">' +
        r.autorizaciones.map(function (x) {
          return '<li><strong>' + esc(x.vendedor) + ' quiere ' + esc(queAutoriza(x)) + '</strong><div class="sub">' + esc(x.cliente) + ' · ' + esc(fechaHora(x.fecha)) + '</div>' + x.renglones.map(function (l) {
            return '<div class="tb-precio">' + esc(l.nombre) + etqControlado({ controlado: l.controlado ? 'SI' : '' }) + ': ' + (l.controlado ? esc(cuantas(l.cantidad, l.unidad === 'CAJA' ? 'caja' : 'pieza')) + ', ' : '') + 'pide <b>' + esc(dinero(l.precio)) + '</b>' + (l.minimo > 0 ? ', mínimo ' + esc(dinero(l.minimo)) : '') + (l.costo !== undefined ? ', costo ' + esc(dinero(l.costo)) : '') + '</div>'; }).join('') + '<div>Motivo: ' + esc(x.motivo) + '</div>' +
            '<div class="acciones"><button type="button" class="btn-chico lleno" data-fresco="1" data-aut="' + esc(x.id) + '">Autorizar</button><button type="button" class="btn-chico" data-fresco="1" data-noaut="' + esc(x.id) + '">No autorizar</button></div></li>'; }).join('') +
        r.solicitudes.map(function (s) {
          return '<li><strong>' + esc((SOLICITUD_TXT[s.tipo] || s.tipo) + ' · nota ' + s.folio) + '</strong> <span class="sub">' + esc(dinero(s.total)) + '</span><div class="sub">' + esc(s.cliente || 'Mostrador') + ' · pidió ' + esc(s.solicita) + ' · ' + esc(fechaHora(s.fecha)) + '</div><div>Motivo: ' + esc(s.motivo) + '</div>' +
            '<div class="acciones"><button type="button" class="btn-chico lleno" data-fresco="1" data-apr="' + esc(s.id) + '">Aprobar</button><button type="button" class="btn-chico" data-fresco="1" data-rec="' + esc(s.id) + '">Rechazar</button><button type="button" class="btn-chico" data-nota="' + esc(s.venta_id) + '">Ver nota</button></div></li>'; }).join('') +
        (r.transferencias.n ? '<li' + (r.transferencias.vencidas ? ' class="falta"' : '') + '><strong>' + (r.transferencias.n === 1 ? '1 transferencia' : r.transferencias.n + ' transferencias') + ' por confirmar en el banco</strong><div class="sub">' + esc(dinero(r.transferencias.importe)) + (r.transferencias.vencidas ? ' · ' + r.transferencias.vencidas + ' ya pasaron su límite' : '') + '</div><div class="acciones"><button type="button" class="btn-chico" data-ir="transferencias">Revisar</button></div></li>' : '') +
        sueltos.map(function (c) { return '<li><strong>Cierre de ' + esc(c.vendedor || c.ubicacion) + ' por revisar</strong> <span class="sub">' + esc(dinero(c.entregado)) + '</span><div class="sub">' + esc(c.ubicacion) + ' · ' + esc(fechaDMA(c.dia)) + '</div><div class="acciones"><button type="button" class="btn-chico lleno" data-cam="' + esc(c.ubicacion_id) + '" data-dia="' + esc(c.dia) + '">Revisar y contar</button></div></li>'; }).join('') + '</ul>' : '') + '</section>' +
        '<div class="escoge">' + (fuera.length ? '<b>Agregar:</b>' + fuera.map(function (k) { return '<button type="button" class="btn-chico ' + TARJETAS[k][2] + '" data-pon="' + k + '">' + ico('agregar') + esc(TARJETAS[k][0]) + '</button>'; }).join('') : '<span>Ya están todas las tarjetas.</span>') +
          '<button type="button" class="btn-chico volver" id="tbOriginal">Volver al acomodo original</button></div>' +
        '<div class="dash">' + acomodo.map(function (x) { return tarjeta(x, r); }).join('') + '</div>';
      Array.prototype.forEach.call(caja.querySelectorAll('[data-alto]'), function (b) { b.style.height = Math.max(2, Number(b.dataset.alto) * 0.7) + 'px'; });
      function cada(k, hacer) { Array.prototype.forEach.call(document.querySelectorAll('#tbCuerpo [data-' + k + ']'), function (b) { b.onclick = function () { hacer(b.dataset[k], b); }; }); }
      function de(lista, id) { return lista.filter(function (x) { return x.id === id; })[0]; }
      cada('aut', function (id, b) { var x = de(r.autorizaciones, id); enviando(b, true, '…'); llamar('resolverAutorizacion', { id: id, aprobar: true }).then(function () { avisar('Autorizado: ' + x.vendedor + ' ya puede cerrar la venta.'); cargar(); }, function (e) { enviando(b, false); avisarError(e); if (e && e.servidor) cargar(); }); });
      cada('noaut', function (id) { var x = de(r.autorizaciones, id); pedirMotivoSolo('No autorizar', 'A ' + x.vendedor + ' le llega tu respuesta.', 'No autorizar', function (m) { return llamar('resolverAutorizacion', { id: id, aprobar: false, nota: m }).then(function () { avisar('Respuesta enviada.'); if (vigente(gen)) cargar(); }); }); });
      cada('apr', function (id, b) { aprobarSolicitud(de(r.solicitudes, id), b, cargar); });
      cada('rec', function (id, b) { enviando(b, true, '…'); llamar('resolverSolicitud', { id: id, aprobar: false }).then(function () { avisar('Rechazada.'); cargar(); }, function (e) { enviando(b, false); avisarError(e); }); });
      cada('nota', function (id) { detalleNota(id, gen, cargar); });
      cada('cam', function (id, b) { abrir({ p: 'ventas', sub: 'ruta', cam: id, dia: b.dataset.dia }); });
      cada('ir', function (que) { if (que === 'pedir') return abrir({ p: 'pedidosprov' }); if (que === 'cobranza' || que === 'proveedores') return ir(que); if (que === 'caduca') return ir({ p: 'productos', modo: 'lotes', tramo: ultimo && ultimo.caducan.n ? 'd30' : '' }); abrir({ p: 'revisar', seccion: que }); });
      cada('provee', function (id, b) { fichaProveedor(id, b.dataset.nom, cargar); });
      cada('lote', function (id) { abrir({ p: 'historial', lote: id }); });
      cada('cli', function (id) { cargarDatosVentas().then(function () { if (vigente(gen)) fichaCliente(id, gen, cargar); }, avisarError); });
      cada('pon', function (id) { cambiar(function () { acomodo.push({ id: id, g: false }); }); avisar('"' + TARJETAS[id][0] + '" quedó al final del tablero.'); });
      document.getElementById('tbOriginal').onclick = function () {
        var antes = acomodo;
        cambiar(function () { acomodo = leerAcomodo(''); });
        avisarConDeshacer('El tablero volvió a su acomodo original.', function () { if (vigente(gen)) cambiar(function () { acomodo = antes; }); });
      };
      Array.prototype.forEach.call(caja.querySelectorAll('[data-tar]'), conectarTarjeta);
    }

    // ----- mover: al soltar una tarjeta sobre otra, cambian de lugar -----
    function conectarTarjeta(sec) {
      var id = sec.dataset.tar, asa = sec.querySelector('.asa'), arrastro = false;
      sec.querySelector('.quita').onclick = function () { quitar(id); };
      sec.querySelector('.tam').onclick = function () { cambiar(function () { var x = acomodo[lugar(id)]; x.g = !x.g; }, id); };
      asa.onclick = function () { if (arrastro) { arrastro = false; return; } menuTarjeta(id); };
      asa.onkeydown = function (ev) {
        var paso = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[ev.key], i = lugar(id);
        if (!paso) return;
        ev.preventDefault();
        if (acomodo[i + paso]) cambiar(function () { intercambiar(i, i + paso); }, id);
      };
      asa.onpointerdown = function (ev) {
        if (ev.button) return;
        arrastro = false;
        moviendo = { x: ev.clientX, y: ev.clientY, destino: '' };
        try { asa.setPointerCapture(ev.pointerId); } catch (e) { /* sin captura también sirve */ }
        var reloj = setInterval(function () { // cerca de la orilla, la página se desliza sola
          if (!moviendo) return clearInterval(reloj);
          if (!arrastro) return;
          if (!vigente(gen)) return fin(false);
          var d = moviendo.y > window.innerHeight - 110 ? 14 : (moviendo.y < 110 ? -14 : 0);
          if (d) { window.scrollBy(0, d); buscar(); }
        }, 30);
      };
      function limpiar() { Array.prototype.forEach.call(document.querySelectorAll('#tbCuerpo .destino'), function (x) { x.classList.remove('destino'); }); }
      function buscar() {
        var e = document.elementFromPoint(moviendo.x, moviendo.y), otra = e && e.closest && e.closest('#tbCuerpo [data-tar]');
        limpiar();
        moviendo.destino = otra && otra !== sec ? otra.dataset.tar : '';
        if (moviendo.destino) otra.classList.add('destino');
      }
      function fin(si) {
        if (!moviendo) return;
        var d = moviendo.destino;
        moviendo = null; limpiar(); sec.classList.remove('mueve');
        if (si && arrastro && d) return cambiar(function () { intercambiar(lugar(id), lugar(d)); }, id);
        if (esperaba) { esperaba = false; pintar(ultimo); }
      }
      asa.onpointermove = function (ev) {
        if (!moviendo) return;
        if (!arrastro && Math.abs(ev.clientX - moviendo.x) + Math.abs(ev.clientY - moviendo.y) < 8) return;
        arrastro = true; sec.classList.add('mueve');
        moviendo.x = ev.clientX; moviendo.y = ev.clientY;
        buscar();
      };
      asa.onpointerup = function () { fin(true); };
      asa.onpointercancel = function () { fin(false); };
    }

    function cargar() {
      if (!vigente(gen)) return;
      // Se abrió con permisos o acomodo guardados y el servidor trajo otros (una tarjeta nueva, por ejemplo).
      var suyo = elSuyo();
      if (!moviendo && enTexto(suyo) !== base) { base = enTexto(suyo); acomodo = suyo; if (ultimo) pintar(ultimo); }
      var piden = acomodo.map(function (x) { return x.id; }).filter(function (x) { return CON_DATOS_APARTE.indexOf(x) >= 0; }).sort().join(',');
      alInstante('tablero', { tarjetas: piden }, cajaDe('tbCuerpo', gen), pintar, function (e) { if (!vigente(gen)) return; if (ultimo) return avisarError(e); document.getElementById('tbCuerpo').innerHTML = '<p class="error-txt">' + esc(errorTexto(e)) + '</p>'; });
    }
    estado.repintar = cargar;
    existenciasGuardadas();
    cargar();
    cargarFaltantes(gen, function () { if (ultimo) pintar(ultimo); });
    cargarExistencias(false).then(function () { if (vigente(gen)) pintar(ultimo); }).catch(function () { /* la tarjeta sale con lo que diga el servidor */ });
  }

  // ---------- archivos: elegidos, arrastrados o compartidos desde otra app ----------
  //
  // Nada se guarda solo: un XML se abre en Entradas para revisarlo; un PDF o una foto espera junto a esa entrada
  // y se manda a la carpeta privada de Drive solo después de guardarla.

  var MAX_PDF = 3 * 1024 * 1024, MAX_ARCHIVOS = 10;
  var porCargar = null; // lo que Entradas debe abrir al pintarse

  function base64De(bytes) {
    var t = '';
    for (var i = 0; i < bytes.length; i += 8190) t += btoa(String.fromCharCode.apply(null, bytes.subarray(i, i + 8190)));
    return t;
  }
  function nombreBase(n) { return normal(String(n || '').replace(/\.[a-z0-9]{2,4}$/i, '')); }

  /** Dice qué es un archivo por su contenido (no por su nombre): { clase: XML|PDF|FOTO|OTRO, nombre, texto, dato, error }. */
  function leerArchivo(a) {
    var nombre = String(a.name || a.nombre || 'archivo').slice(0, 120);
    var leer = a.buf ? Promise.resolve(a.buf) : new Promise(function (bien, mal) { var l = new FileReader(); l.onload = function () { bien(l.result); }; l.onerror = mal; l.readAsArrayBuffer(a); });
    return leer.then(function (buf) {
      var b = new Uint8Array(buf), x = { nombre: nombre, clase: 'OTRO' };
      if (b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46) {
        if (b.length > MAX_PDF) { x.error = nombre + ' pesa más de 3 MB.'; return x; }
        x.clase = 'PDF'; x.dato = 'data:application/pdf;base64,' + base64De(b); return x;
      }
      if ((b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) || (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47)) {
        var foto = new Blob([b], { type: b[0] === 0xff ? 'image/jpeg' : 'image/png' });
        return reducirImagen(foto).then(function (d) { x.clase = 'FOTO'; x.dato = d; return x; }, function () { x.error = 'No se pudo leer la foto ' + nombre + '.'; return x; });
      }
      if (b.length <= MAX_XML) {
        var t = new TextDecoder('utf-8').decode(b).replace(/^\uFEFF/, '').trim();
        if (/^<\?xml|^<[\w:]*Comprobante/i.test(t) || /\.xml$/i.test(nombre)) { x.clase = 'XML'; x.texto = t; return x; }
      }
      x.error = nombre + ' no es XML, PDF ni foto.';
      return x;
    }).catch(function () { return { nombre: nombre, clase: 'OTRO', error: 'No se pudo leer ' + nombre + '.' }; });
  }

  /** Archivos arrastrados o compartidos: los lleva a Entradas para revisarlos. */
  function recibirArchivos(archivos) {
    archivos = Array.prototype.slice.call(archivos || []);
    if (!archivos.length) return Promise.resolve();
    if (!puedeP('entradas', 'EDITAR')) { avisar('Tu perfil no registra entradas: el archivo no se guardó.', true); return Promise.resolve(); }
    if (archivos.length > MAX_ARCHIVOS) avisar('Se toman los primeros ' + MAX_ARCHIVOS + ' archivos.', true);
    return Promise.all(archivos.slice(0, MAX_ARCHIVOS).map(leerArchivo)).then(function (l) {
      var malos = l.filter(function (x) { return x.error; });
      if (malos.length) avisar(malos.map(function (x) { return x.error; }).join(' '), true);
      l = l.filter(function (x) { return !x.error; });
      if (!l.length) return;
      porCargar = l;
      if (estado.vista === 'entradas') mostrar(history.state); else ir({ p: 'entradas' });
    });
  }

  var avisoCompartir = '';
  /** Lo que llegó compartido desde WhatsApp u otra app (Android, con JEA instalada). */
  function revisarCompartido() {
    if (!window.JEACompartido || !estado.usuario) return;
    if (avisoCompartir) { avisar(avisoCompartir, true); avisoCompartir = ''; }
    window.JEACompartido.sacar().then(function (l) { if (l && l.length) return recibirArchivos(l); }).catch(function () { avisar('No se pudo abrir el archivo que compartiste. Compártelo otra vez.', true); });
  }

  /** Manda, uno por uno, los PDF y fotos de una entrada ya guardada; si uno falla se puede reintentar. */
  function subirAdjuntos(entradaId, lista, caja, alTerminar) {
    if (!lista.length) return;
    lista.forEach(function (x) { if (!x.envio) x.envio = nuevoClienteId(); });
    var i = 0, fallas = [];
    function texto(t, clase) { if (caja && caja.isConnected) caja.innerHTML = '<div class="' + clase + '">' + t + '</div>'; }
    (function sigue() {
      if (i >= lista.length) {
        if (!fallas.length) { texto(cuantas(lista.length, 'archivo') + (lista.length === 1 ? ' guardado' : ' guardados') + ' con la entrada.', 'resumen'); if (alTerminar) alTerminar(); return; }
        texto('No se ' + (fallas.length === 1 ? 'pudo' : 'pudieron') + ' guardar ' + esc(fallas.map(function (x) { return x.nombre; }).join(', ')) + '. La entrada sí quedó guardada. <button type="button" class="btn-chico" id="adOtra">Intentar otra vez</button>', 'conflicto');
        var b = caja && caja.querySelector('#adOtra');
        if (b) b.onclick = function () { subirAdjuntos(entradaId, fallas, caja, alTerminar); };
        else avisar('Un archivo de la entrada no se pudo guardar. Agrégalo desde el detalle de la entrada.', true);
        return;
      }
      var x = lista[i++];
      texto('Guardando archivo ' + i + ' de ' + lista.length + '…', 'sub');
      llamar('subirArchivo', { entrada_id: entradaId, archivo: x.dato, nombre: x.nombre, envio_id: x.envio }).then(sigue, function () { fallas.push(x); sigue(); });
    })();
  }

  function verArchivoEntrada(id) {
    var cuerpo = ventana({ titulo: 'Archivo de la entrada', html: '<p>Cargando…</p>' });
    llamar('verArchivo', { id: id }).then(function (r) {
      if (!cuerpo.isConnected) return;
      var m = /^data:(image\/jpeg|image\/png|application\/pdf);base64,([A-Za-z0-9+/=]+)$/.exec(r.archivo);
      if (!m) throw new Error('archivo');
      if (m[1] !== 'application/pdf') { cuerpo.innerHTML = '<p class="sub">' + esc(r.nombre) + '</p><img class="captura" alt="Foto de la factura" src="' + esc(r.archivo) + '">'; return; }
      var bin = atob(m[2]), b = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) b[i] = bin.charCodeAt(i);
      var url = URL.createObjectURL(new Blob([b], { type: 'application/pdf' }));
      cuerpo.innerHTML = '<p><strong>' + esc(r.nombre) + '</strong></p><a class="btn" id="arAbrir" target="_blank" rel="noopener">Abrir el PDF</a>';
      document.getElementById('arAbrir').href = url;
      setTimeout(function () { URL.revokeObjectURL(url); }, 10 * 60000);
    }).catch(function (e) { if (cuerpo.isConnected) cuerpo.innerHTML = '<p class="error-txt">' + esc(errorTexto(e)) + '</p>'; });
  }

  /** Arrastrar archivos desde la computadora a cualquier parte de la app. */
  function prepararArrastre() {
    var capa = null, reloj = null;
    function traeArchivos(ev) { return ev.dataTransfer && Array.prototype.indexOf.call(ev.dataTransfer.types || [], 'Files') >= 0; }
    function quitar() { if (capa) capa.remove(); capa = null; }
    function enCampo(ev) { return ev.target && ev.target.matches && ev.target.matches('input[type=file]'); }
    function destino() {
      if (!estado.listo || !estado.usuario) return null;
      if (ventanaActual) return (ventanaActual.op && ventanaActual.op.alSoltar) || null;
      if (estado.alSoltar) return estado.alSoltar;
      return puedeP('entradas', 'EDITAR') ? recibirArchivos : null;
    }
    document.addEventListener('dragover', function (ev) {
      if (!traeArchivos(ev) || enCampo(ev)) return;
      ev.preventDefault(); // sin esto, el navegador abre el archivo y saca de la app
      var hay = destino();
      ev.dataTransfer.dropEffect = hay ? 'copy' : 'none';
      clearTimeout(reloj); reloj = setTimeout(quitar, 400);
      if (hay && !capa) { capa = document.createElement('div'); capa.id = 'soltar'; capa.textContent = estado.alSoltar && !ventanaActual ? 'Suelta aquí tu archivo de Excel' : 'Suelta aquí la factura (XML, PDF o foto)'; document.body.appendChild(capa); }
    });
    document.addEventListener('drop', function (ev) {
      if (!traeArchivos(ev) || enCampo(ev)) return;
      ev.preventDefault(); quitar();
      var hacer = destino();
      if (hacer) hacer(ev.dataTransfer.files);
    });
  }

  // ---------- importar el catálogo desde Excel ----------

  /** Lee un .xlsx (zip) en el teléfono o la computadora, sin mandarlo a ningún lado: [{ nombre, filas: [[…]] }]. */
  function leerXlsx(buf) {
    var b = new Uint8Array(buf), v = new DataView(buf), fin = -1, total = 0;
    function mal(t) { return Object.assign(new Error(t), { local: true }); }
    for (var i = b.length - 22; i >= 0 && i > b.length - 70000; i--) if (v.getUint32(i, true) === 0x06054b50) { fin = i; break; }
    if (fin < 0) return Promise.reject(mal('Ese archivo no es de Excel (.xlsx). Guárdalo como "Libro de Excel" o como CSV.'));
    if (typeof DecompressionStream === 'undefined') return Promise.reject(mal('Este navegador no puede leer Excel. Actualízalo o guarda el archivo como CSV.'));
    var n = v.getUint16(fin + 10, true), p = v.getUint32(fin + 16, true), ent = {};
    for (var k = 0; k < n && p + 46 <= b.length && v.getUint32(p, true) === 0x02014b50; k++) {
      var ln = v.getUint16(p + 28, true), le = v.getUint16(p + 30, true), lc = v.getUint16(p + 32, true);
      ent[new TextDecoder().decode(b.subarray(p + 46, p + 46 + ln))] = { metodo: v.getUint16(p + 10, true), tam: v.getUint32(p + 20, true), real: v.getUint32(p + 24, true), en: v.getUint32(p + 42, true) };
      p += 46 + ln + le + lc;
    }
    function texto(nombre) {
      var e = ent[nombre];
      if (!e) return Promise.resolve('');
      total += e.real;
      if (total > 60 * 1024 * 1024) return Promise.reject(mal('El archivo es demasiado grande.'));
      var ini = e.en + 30 + v.getUint16(e.en + 26, true) + v.getUint16(e.en + 28, true), datos = b.slice(ini, ini + e.tam);
      if (e.metodo === 0) return Promise.resolve(new TextDecoder().decode(datos));
      return new Response(new Blob([datos]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).text();
    }
    function xml(t) { return new DOMParser().parseFromString(t || '<x/>', 'application/xml'); }
    function todos(d, tag) { return Array.prototype.slice.call(d.getElementsByTagNameNS('*', tag)); }
    function textoDe(el) { return todos(el, 't').filter(function (t) { return t.parentNode.localName !== 'rPh'; }).map(function (t) { return t.textContent; }).join(''); }
    return Promise.all([texto('xl/workbook.xml'), texto('xl/_rels/workbook.xml.rels'), texto('xl/sharedStrings.xml')]).then(function (r) {
      var rel = {}, comunes = todos(xml(r[2]), 'si').map(textoDe);
      todos(xml(r[1]), 'Relationship').forEach(function (x) { rel[x.getAttribute('Id')] = String(x.getAttribute('Target')).replace(/^\/?(xl\/)?/, 'xl/'); });
      var hojas = todos(xml(r[0]), 'sheet').map(function (h) { return { nombre: h.getAttribute('name'), ruta: rel[h.getAttribute('r:id') || h.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id')] }; });
      if (!hojas.length) throw mal('No se encontraron hojas en ese archivo.');
      return hojas.slice(0, 10).reduce(function (cola, h) {
        return cola.then(function (l) {
          return texto(h.ruta).then(function (t) {
            var filas = todos(xml(t), 'row').slice(0, 5001).map(function (f) {
              var fila = [];
              todos(f, 'c').forEach(function (c, j) {
                var ref = /^([A-Z]+)/.exec(c.getAttribute('r') || ''), col = ref ? ref[1].split('').reduce(function (s, x) { return s * 26 + x.charCodeAt(0) - 64; }, 0) - 1 : j;
                if (col > 60) return;
                var tipo = c.getAttribute('t'), val = todos(c, 'v')[0];
                fila[col] = tipo === 'inlineStr' ? textoDe(c) : (val ? (tipo === 's' ? comunes[Number(val.textContent)] || '' : val.textContent) : '');
              });
              for (var j = 0; j < fila.length; j++) if (fila[j] === undefined) fila[j] = '';
              return fila;
            });
            return l.concat([{ nombre: h.nombre, filas: filas }]);
          });
        });
      }, Promise.resolve([]));
    });
  }

  function leerCsv(t) {
    t = String(t).replace(/^\uFEFF/, '');
    var primera = t.split('\n')[0], sep = [';', '\t', ','].sort(function (a, b) { return primera.split(b).length - primera.split(a).length; })[0], filas = [[]], campo = '', dentro = false;
    for (var i = 0; i < t.length; i++) {
      var c = t[i];
      if (dentro) { if (c === '"') { if (t[i + 1] === '"') { campo += '"'; i++; } else dentro = false; } else campo += c; } else if (c === '"') dentro = true;
      else if (c === sep) { filas[filas.length - 1].push(campo); campo = ''; } else if (c === '\n') { filas[filas.length - 1].push(campo.replace(/\r$/, '')); campo = ''; filas.push([]); } else campo += c;
    }
    filas[filas.length - 1].push(campo);
    return filas.filter(function (f) { return f.some(function (x) { return String(x).trim(); }); }).slice(0, 5001);
  }

  var COLUMNAS_IMPORTAR = [
    { k: 'nombre', texto: 'Nombre del producto', de: ['producto', 'nombre', 'descripcion', 'articulo'] }, { k: 'precio', texto: 'Precio de venta', de: ['precio de la lista', 'precio', 'precio general', 'precio de venta', 'precio publico'] },
    { k: 'cobra', texto: 'El precio es por (pieza o caja)', de: ['se cobra por', 'precio por'] }, { k: 'minimo', texto: 'Precio mínimo', de: ['precio minimo', 'minimo'] }, { k: 'piezas_caja', texto: 'Piezas por caja', de: ['piezas por caja', 'pzas por caja', 'pz por caja'] },
    { k: 'categoria', texto: 'Categoría', de: ['categoria en jea', 'categoria', 'grupo'] }, { k: 'iva', texto: 'IVA', de: ['iva', 'tasa iva'] }, { k: 'controlado', texto: 'Controlado', de: ['controlado'] },
    { k: 'codigo', texto: 'Código de barras', de: ['codigo de barras', 'codigo', 'ean'] }, { k: 'presentacion', texto: 'Presentación', de: ['presentacion'] }, { k: 'unidad', texto: 'Unidad', de: ['unidad'] },
    { k: 'marca', texto: 'Marca', de: ['marca'] }, { k: 'sustancia', texto: 'Sustancia activa', de: ['sustancia', 'sustancia activa'] }, { k: 'concentracion', texto: 'Concentración', de: ['concentracion o medida', 'concentracion'] }, { k: 'forma', texto: 'Forma', de: ['forma', 'forma farmaceutica'] },
    { k: 'estado', texto: 'Estado (claro o con duda)', de: ['estado'] }, { k: 'duda', texto: 'Qué falta', de: ['que falta o que preguntar', 'que falta', 'dudas'] }
  ];
  function encabezado(t) { return normal(String(t || '').replace(/\(.*?\)/g, '')).replace(/\s+/g, ' ').trim(); }
  function numeroDe(t) { var n = Number(String(t === undefined ? '' : t).replace(/[$,\s]/g, '')); return isFinite(n) && n > 0 ? n : 0; }
  function ivaDeTexto(t) {
    t = normal(t).replace('%', '').trim();
    if (!t) return '';
    if (/exent/.test(t)) return 'EXENTO';
    var n = Number(t);
    return n === 16 || n === 0.16 ? '16' : (n === 0 ? '0' : '?');
  }

  function vistaImportar() {
    var gen = estado.gen, im = estado.importar || (estado.importar = {});
    if (!esDir()) return ir(stInicio());
    $vista.innerHTML = '<button class="btn-chico volver-chico" id="volver" type="button">← Ajustes</button><h2>Importar catálogo</h2><div class="panel"><label for="imArchivo">Archivo de Excel (.xlsx) o CSV</label><input id="imArchivo" type="file" accept=".xlsx,.csv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet">' +
      '<p class="sub">Primero ves cómo quedaría cada producto; nada se guarda hasta que toques Importar. Solo da de alta productos nuevos: no cambia los que ya están ni pone existencias. Si algo sale mal, abajo puedes deshacer la importación completa.</p></div><div id="imCuerpo"></div><div id="imHechas"></div>';
    document.getElementById('volver').onclick = function () { regresar('ajustes'); };
    function abrirArchivo(f) {
      if (!f) return;
      if (f.size > 5 * 1024 * 1024) return avisar('El archivo pesa más de 5 MB.', true);
      im.archivo = String(f.name || '').slice(0, 120); im.id = '';
      document.getElementById('imCuerpo').innerHTML = '<p>Leyendo el archivo…</p>';
      var l = new FileReader();
      l.onerror = function () { avisar('No se pudo leer el archivo.', true); };
      l.onload = function () {
        var b = new Uint8Array(l.result);
        (b[0] === 0x50 && b[1] === 0x4b ? leerXlsx(l.result) : Promise.resolve([{ nombre: 'CSV', filas: leerCsv(new TextDecoder().decode(b)) }])).then(function (hojas) {
          if (!vigente(gen)) return;
          im.hojas = hojas.filter(function (h) { return h.filas.length > 1; });
          if (!im.hojas.length) throw Object.assign(new Error('El archivo no trae renglones.'), { local: true });
          elegirHoja(0);
        }).catch(function (e) { if (vigente(gen)) document.getElementById('imCuerpo').innerHTML = '<p class="error-txt">' + esc(e && e.local ? e.message : 'No se pudo leer ese archivo de Excel.') + '</p>'; });
      };
      l.readAsArrayBuffer(f);
    }
    document.getElementById('imArchivo').onchange = function () { abrirArchivo(this.files && this.files[0]); this.value = ''; };
    estado.alSoltar = function (fs) { abrirArchivo(fs[0]); };
    function elegirHoja(i) {
      im.hoja = i; im.cols = {}; im.mapa = {}; im.hecho = null;
      // El encabezado es el primer renglón que tenga al menos dos columnas conocidas.
      var filas = im.hojas[i].filas, mejor = 0, max = 0;
      filas.slice(0, 15).forEach(function (f, k) { var c = COLUMNAS_IMPORTAR.filter(function (x) { return f.some(function (t) { return x.de.indexOf(encabezado(t)) >= 0; }); }).length; if (c > max) { max = c; mejor = k; } });
      im.cab = mejor;
      COLUMNAS_IMPORTAR.forEach(function (x) { var col = -1; x.de.some(function (d) { filas[mejor].some(function (t, k) { if (encabezado(t) === d) { col = k; return true; } return false; }); return col >= 0; }); im.cols[x.k] = col; });
      armar(); pintar();
    }
    /** Del Excel a productos: lo que falta o se duda queda sin palomear. */
    function armar() {
      var h = im.hojas[im.hoja], vistos = {}, cats = {};
      categoriasActivas().forEach(function (c) { cats[normal(c.nombre)] = c.nombre; });
      estado.productos.forEach(function (p) { vistos[normal(p.nombre)] = 'Ya hay un producto con ese nombre'; });
      im.sinCat = {};
      im.filas = h.filas.slice(im.cab + 1).map(function (f, i) {
        function de(k) { var c = im.cols[k]; return c >= 0 ? String(f[c] === undefined ? '' : f[c]).trim() : ''; }
        var x = { n: im.cab + 2 + i, dudas: [], sel: true }, precio = numeroDe(de('precio')), pc = Math.max(1, Math.floor(numeroDe(de('piezas_caja'))) || 1), cobra = normal(de('cobra')), porCaja = /caja|paquete/.test(cobra) && pc > 1, min = numeroDe(de('minimo')), cat = de('categoria'), iva = ivaDeTexto(de('iva')), cod = de('codigo').replace(/\s/g, '');
        var catOk = cat ? cats[normal(im.mapa[cat] || cat)] || '' : '';
        if (cat && !catOk && im.mapa[cat] !== '-') { im.sinCat[cat] = (im.sinCat[cat] || 0) + 1; x.dudas.push('Categoría sin elegir'); }
        x.d = { nombre: de('nombre').slice(0, 120), presentacion: de('presentacion').slice(0, 120), unidad: unidadDeLista(de('unidad') || 'pieza'), categoria: catOk, piezas_caja: pc, precio_general: porCaja ? 0 : precio, precio_caja_general: porCaja ? precio : 0, precio_min_pieza: porCaja ? 0 : min, precio_min_caja: porCaja ? min : 0,
          iva: iva === '?' ? '' : iva, controlado: /^(s|si|x|controlado|1)$/.test(normal(de('controlado'))) ? 'SI' : '', codigo_barras: B.esCodigo(cod) ? cod : '', marca: de('marca').slice(0, 80), sustancia: de('sustancia').slice(0, 120), concentracion: de('concentracion').slice(0, 80), forma: de('forma').slice(0, 80) };
        if (!x.d.nombre) { x.vacia = !precio; x.dudas.push('Sin nombre'); }
        if (!precio) x.dudas.push('Sin precio');
        if (/confirmar/.test(cobra)) x.dudas.push('Falta saber si el precio es por pieza o por caja');
        if (iva === '?') x.dudas.push('IVA no reconocido: ' + de('iva'));
        var est = normal(de('estado'));
        if (est && est !== 'claro' && est !== 'ok') x.dudas.push(de('duda') || de('estado'));
        var k = normal([x.d.nombre, x.d.marca, x.d.concentracion, x.d.presentacion, pc].join('|'));
        if (x.d.nombre && vistos[normal(x.d.nombre)]) x.dudas.push(vistos[normal(x.d.nombre)]);
        if (vistos[k]) x.dudas.push('Repetido en el archivo'); vistos[k] = 'Repetido en el archivo';
        if (porCaja) x.info = 'El precio es por caja; por pieza queda sin precio.';
        x.sel = !x.dudas.length;
        return x;
      }).filter(function (x) { return !x.vacia; });
    }
    function pintar() {
      var h = im.hojas[im.hoja], cab = h.filas[im.cab], ops = cab.map(function (t, i) { return { valor: String(i), texto: String(t || 'Columna ' + (i + 1)).slice(0, 60) }; }), sin = Object.keys(im.sinCat);
      document.getElementById('imCuerpo').innerHTML = (im.hojas.length > 1 ? '<div class="panel"><label for="imHoja">Hoja</label><select id="imHoja">' + opciones(im.hojas.map(function (x, i) { return { valor: String(i), texto: x.nombre + ' (' + (x.filas.length - 1) + ' renglones)' }; }), String(im.hoja)) + '</select></div>' : '') +
        '<details class="panel"' + (im.cols.nombre < 0 || im.cols.precio < 0 ? ' open' : '') + '><summary>Qué columna es cada dato</summary><div class="im-cols">' + COLUMNAS_IMPORTAR.map(function (x) { return '<div><label for="imC_' + x.k + '">' + x.texto + '</label><select id="imC_' + x.k + '" data-col="' + x.k + '">' + opciones(ops, im.cols[x.k] >= 0 ? String(im.cols[x.k]) : '', 'No viene') + '</select></div>'; }).join('') + '</div></details>' +
        (sin.length ? '<div class="panel"><h3>Categorías que no existen en JEA</h3><p class="sub">Elige a cuál va cada una. Si falta alguna, agrégala antes en Ajustes, Categorías.</p>' + sin.map(function (c, i) { return '<label for="imK' + i + '">' + esc(c) + ' (' + cuantas(im.sinCat[c], 'producto') + ')</label><select id="imK' + i + '" data-cat="' + esc(c) + '">' + opciones(categoriasActivas().map(function (x) { return { valor: x.nombre, texto: x.nombre }; }).concat([{ valor: '-', texto: 'Dejar sin categoría' }]), '', 'Elige') + '</select>'; }).join('') + '</div>' : '') +
        '<div class="panel" id="imResumen"></div><div class="tramos" id="imFiltro"><button type="button" class="tramo" data-f="todos">Todos</button><button type="button" class="tramo" data-f="listos">Listos</button><button type="button" class="tramo" data-f="duda">Con duda</button></div><ul class="lista" id="imLista"></ul><div id="imMas"></div>';
      var sh = document.getElementById('imHoja'); if (sh) sh.onchange = function () { elegirHoja(Number(this.value)); };
      Array.prototype.forEach.call(document.querySelectorAll('[data-col]'), function (s) { s.onchange = function () { im.cols[s.dataset.col] = s.value === '' ? -1 : Number(s.value); armar(); pintar(); }; });
      Array.prototype.forEach.call(document.querySelectorAll('[data-cat]'), function (s) { s.onchange = function () { if (s.value) { im.mapa[s.dataset.cat] = s.value; armar(); pintar(); } }; });
      Array.prototype.forEach.call(document.querySelectorAll('#imFiltro button'), function (b) { b.onclick = function () { im.filtro = b.dataset.f; lista(); }; });
      lista();
    }
    function resumen() {
      var sel = im.filas.filter(function (x) { return x.sel && !x.res; }).length, d = im.filas.filter(function (x) { return x.dudas.length; }).length, c = document.getElementById('imResumen');
      if (!c) return;
      c.innerHTML = (im.hecho ? '<div class="resumen" role="status">' + esc(im.hecho) + '</div>' : '') + '<p><strong>' + cuantas(im.filas.length, 'producto') + '</strong> en el archivo · ' + d + ' con duda, sin palomear.</p><button type="button" class="btn" id="imSi"' + (sel ? '' : ' disabled') + '>Importar ' + cuantas(sel, 'producto') + '</button>';
      document.getElementById('imSi').onclick = function () { confirmar('¿Importar ' + cuantas(sel, 'producto') + '?', '<p>Se dan de alta en el catálogo. Todavía sin existencias: esas entran con el conteo inicial o con una entrada.</p>', 'Importar', function () { cerrarVentana(false, importar); }); };
    }
    function lista() {
      var f = im.filtro || 'todos';
      Array.prototype.forEach.call(document.querySelectorAll('#imFiltro button'), function (b) { b.classList.toggle('activo', b.dataset.f === f); });
      var filas = im.filas.filter(function (x) { return f === 'todos' || (f === 'duda' ? x.dudas.length || (x.res && x.res.estado !== 'CREADO') : !x.dudas.length); });
      listaPorBloques(document.getElementById('imLista'), document.getElementById('imMas'), filas, function (x) {
        var d = x.d, i = im.filas.indexOf(x);
        return '<li class="' + (x.dudas.length || (x.res && x.res.estado === 'ERROR') ? 'falta' : '') + '"><div class="mov-cab"><label class="casilla"><input type="checkbox" data-sel="' + i + '"' + (x.sel && !x.res ? ' checked' : '') + (x.res && x.res.estado === 'CREADO' ? ' disabled' : '') + '> <strong>' + esc(d.nombre || '(sin nombre)') + '</strong>' + etqControlado(d) + '</label>' + (x.res && x.res.estado === 'CREADO' ? '' : lapiz('', 'Cambiar ' + d.nombre, ' data-editar="' + i + '"')) + '</div>' +
          '<div class="sub">' + esc(['Renglón ' + x.n, d.presentacion, d.marca, d.concentracion, d.categoria || 'sin categoría', 'IVA ' + (d.iva ? textoIva(d.iva) : 'de su categoría')].filter(Boolean).join(' · ')) + '</div><div class="cant">' + (d.precio_general ? '<span>Pieza: <b>' + esc(dinero(d.precio_general)) + '</b></span>' : '') + (d.precio_caja_general ? '<span>Caja de ' + d.piezas_caja + ': <b>' + esc(dinero(d.precio_caja_general)) + '</b></span>' : '') + '</div>' +
          (x.info ? '<div class="sub">' + esc(x.info) + '</div>' : '') + (x.dudas.length ? '<div class="error-txt">' + esc(x.dudas.join('. ')) + '</div>' : '') + (x.res ? '<div class="' + (x.res.estado === 'CREADO' ? 'sub' : 'error-txt') + '">' + esc(x.res.estado === 'CREADO' ? '✓ Dado de alta: ' + x.res.sku : (x.res.estado === 'REPETIDO' ? 'Ya estaba en el catálogo (' + x.res.sku + ')' : x.res.error)) + '</div>' : '') + '</li>';
      }, 'Nada aquí.', function () {
        Array.prototype.forEach.call(document.querySelectorAll('#imLista [data-sel]'), function (c) { c.onchange = function () { im.filas[Number(c.dataset.sel)].sel = c.checked; resumen(); }; });
        Array.prototype.forEach.call(document.querySelectorAll('#imLista [data-editar]'), function (b) { b.onclick = function () { editar(im.filas[Number(b.dataset.editar)]); }; });
      });
      resumen();
    }
    function editar(x) {
      var d = x.d, cuerpo = ventana({ titulo: 'Renglón ' + x.n, html: '<form id="fImp"><label for="ieNom">Nombre</label><input id="ieNom" maxlength="120" required value="' + esc(d.nombre) + '"><div class="fila"><div><label for="iePz">Precio por pieza</label><input id="iePz" type="number" min="0" step="0.01" inputmode="decimal" value="' + esc(d.precio_general || '') + '"></div><div><label for="ieCj">Precio por caja</label><input id="ieCj" type="number" min="0" step="0.01" inputmode="decimal" value="' + esc(d.precio_caja_general || '') + '"></div></div>' +
        '<div class="fila"><div><label for="iePc">Piezas por caja</label><input id="iePc" type="number" min="1" step="1" inputmode="numeric" value="' + esc(d.piezas_caja) + '"></div><div><label for="ieCat">Categoría</label><select id="ieCat">' + opcionesCategoria(d.categoria) + '</select></div></div>' +
        '<div class="fila"><div><label for="ieIva">IVA</label><select id="ieIva">' + opcionesIva(d.iva, d.categoria) + '</select></div><div><label for="ieCon">Controlado</label><select id="ieCon">' + opciones([{ valor: '', texto: 'No' }, { valor: 'SI', texto: 'Sí' }], d.controlado) + '</select></div></div><div class="fila botones"><button type="button" class="btn sec" id="ieNo">Cancelar</button><button type="submit" class="btn">Listo</button></div></form>' });
      document.getElementById('ieNo').onclick = function () { cerrarVentana(); };
      cuerpo.querySelector('#fImp').onsubmit = function (ev) {
        ev.preventDefault();
        function val(id) { return document.getElementById(id).value; }
        Object.assign(d, { nombre: val('ieNom').trim(), precio_general: numeroDe(val('iePz')), precio_caja_general: numeroDe(val('ieCj')), piezas_caja: Math.max(1, Math.floor(Number(val('iePc')) || 1)), categoria: val('ieCat'), iva: val('ieIva'), controlado: val('ieCon') });
        if (!(d.precio_general || d.precio_caja_general)) return avisar('Pon al menos un precio.', true);
        x.dudas = []; x.info = ''; x.res = null; x.sel = true;
        cerrarVentana(false, lista);
      };
    }
    function importar() {
      var filas = im.filas.filter(function (x) { return x.sel && !x.res; }), grupos = [], g = [], tam = 0, suma = { creados: 0, repetidos: 0, errores: 0 }, total = filas.length, van = 0;
      filas.forEach(function (x) { var o = Object.assign({ n: x.n }, x.d); Object.keys(o).forEach(function (k) { if (o[k] === '' || o[k] === 0) delete o[k]; }); var t = JSON.stringify(o).length + 1; if (g.length >= 60 || tam + t > 38000) { grupos.push(g); g = []; tam = 0; } g.push(o); tam += t; });
      if (g.length) grupos.push(g);
      im.corriendo = true;
      var b = document.getElementById('imSi'); if (b) enviando(b, true, 'Importando 0 de ' + total + '…');
      grupos.reduce(function (cola, gr) {
        return cola.then(function () {
          return llamar('importarProductos', { filas: JSON.stringify(gr), archivo: im.archivo || '', importacion: im.id || '' }).then(function (r) {
            if (r.importacion) im.id = r.importacion;
            r.filas.forEach(function (y) { var x = im.filas.filter(function (z) { return z.n === y.n; })[0]; if (x) { x.res = y; x.sel = false; } });
            ['creados', 'repetidos', 'errores'].forEach(function (k) { suma[k] += r[k]; });
            van += gr.length; var b2 = document.getElementById('imSi'); if (b2) b2.textContent = 'Importando ' + van + ' de ' + total + '…';
          });
        });
      }, Promise.resolve()).then(function () { return ''; }, function (e) { return ' Se detuvo: ' + errorTexto(e) + ' Vuelve a tocar Importar: lo que ya entró no se repite.'; }).then(function (paro) {
        im.corriendo = false;
        im.hecho = 'Dados de alta: ' + suma.creados + (suma.repetidos ? '. Ya estaban: ' + suma.repetidos : '') + (suma.errores ? '. Con error: ' + suma.errores + ' (búscalos en "Con duda")' : '') + '.' + paro;
        cargarBase().catch(function () {});
        if (vigente(gen)) { lista(); hechas(); avisar(im.hecho, !!paro); } else avisar(im.hecho, !!paro);
      });
    }
    /** v15: importaciones anteriores, con su botón para deshacerlas completas. */
    function hechas() {
      return llamar('listarImportaciones').then(function (l) {
        var caja = document.getElementById('imHechas');
        if (!caja || !vigente(gen)) return;
        caja.innerHTML = l.length ? '<h3>Importaciones hechas</h3><ul class="lista">' + l.map(function (x, i) {
          return '<li><div class="mov-cab"><strong>' + esc(x.archivo || 'Archivo') + '</strong>' + (x.estado === 'DESHECHA' ? '<span class="etq">Deshecha</span>' : '') + '</div><div class="sub">' + esc(fechaHora(x.fecha)) + (x.quien ? ' · ' + esc(x.quien) : '') + '</div><div>' +
            (x.estado === 'DESHECHA' ? 'Se quitaron ' + x.quitados + ' de ' + x.creados + (x.se_quedaron ? '; ' + x.se_quedaron + ' ya se usaban y se quedaron' : '') : cuantas(x.creados, 'producto') + (x.creados === 1 ? ' dado de alta' : ' dados de alta')) + '.</div>' +
            (x.estado !== 'DESHECHA' && x.quedan ? '<div class="acciones"><button type="button" class="btn-chico" data-deshacer="' + i + '">Deshacer</button></div>' : '') + '</li>';
        }).join('') + '</ul>' : '';
        Array.prototype.forEach.call(caja.querySelectorAll('[data-deshacer]'), function (b) { b.onclick = function () { deshacer(l[Number(b.dataset.deshacer)], b); }; });
      }).catch(function () {});
    }
    function deshacer(x, b) {
      enviando(b, true, 'Revisando…');
      llamar('deshacerImportacion', { id: x.id, revisar: true }).then(function (r) {
        enviando(b, false);
        if (!vigente(gen)) return;
        if (!r.quitados) return ventana({ titulo: 'No se puede deshacer', html: '<p>Los productos de esta importación ya se usaron o se cambiaron, así que todos se quedan.</p>' + quedan(r) });
        confirmar('¿Quitar ' + cuantas(r.quitados, 'producto') + '?', '<p>Salen del catálogo los de "' + esc(x.archivo || 'esta importación') + '" que nadie ha usado ni cambiado. No se puede recuperar: habría que importarlos otra vez.</p>' + quedan(r), 'Quitar del catálogo', function (bt) {
          enviando(bt, true);
          llamar('deshacerImportacion', { id: x.id }).then(function (h) {
            avisar('Se quitaron ' + cuantas(h.quitados, 'producto') + '.' + (h.se_quedan_n ? ' Se quedaron ' + h.se_quedan_n + '.' : ''));
            if (im.id === x.id) { im.id = ''; im.hojas = null; im.hecho = null; }
            cargarBase().catch(function () {});
            cerrarVentana(false, function () { if (vigente(gen)) vistaImportar(); });
          }).catch(function (e) { enviando(bt, false); avisarError(e); });
        }, true);
      }).catch(function (e) { enviando(b, false); avisarError(e); });
    }
    function quedan(r) {
      return r.se_quedan_n ? '<p><strong>Se quedan ' + r.se_quedan_n + ':</strong></p><ul class="lista caja-desliza">' + r.se_quedan.map(function (p) { return '<li>' + esc(p.nombre) + '<div class="sub">' + esc(p.razon) + '</div></li>'; }).join('') + '</ul>' : '';
    }
    if (im.hojas && !im.corriendo) pintar();
    hechas();
  }

  function arrancar() {
    var s = leer('jea_sesion');
    if (s && s.token && s.caduca > Date.now() && s.usuario) {
      estado.token = s.token; estado.caduca = s.caduca; estado.usuario = s.usuario;
      volverASeccion = true;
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
  // v14: así regresa el service worker cuando alguien comparte un archivo con JEA.
  var deCompartir = /[?&]compartido=(\w+)/.exec(location.search || '');
  if (deCompartir) {
    if (deCompartir[1] !== '1') avisoCompartir = 'No se pudo recibir el archivo que compartiste (máximo 10 archivos de 5 MB). Intenta otra vez.';
    history.replaceState(null, '', location.pathname + location.hash);
  }

  Promise.all([servidorValido(propuesta), servidorValido(guardada)]).then(function (ok) {
    if (ok[0]) { escribir('jea_api', propuesta); estado.api = propuesta; }
    else if (ok[1]) estado.api = guardada;
    else { if (guardada) escribir('jea_api', null); }
    if (propuesta && !ok[0]) avisar('Ese enlace no es del servidor de JEA. No se usó.', true);
    if (!estado.api) return pantallaSinServidor();
    arrancar();
  }).catch(function () { pantallaSinServidor(); });

  prepararEscaner();
  prepararArrastre();
  window.addEventListener('online', function () {
    marcarSenal(false);
    if (!estado.listo) return;
    // Volvió la señal: se envía lo pendiente y se actualizan las existencias.
    enviarPendientes().then(function () { return cargarExistencias(true); }).then(function () { if (estado.repintar) estado.repintar(); }).catch(function () {});
  });
  window.addEventListener('offline', function () { marcarSenal(true); });
  // Con "señal" en el teléfono pero sin internet de verdad (señal débil en ruta) nunca llega el
  // evento "online": lo pendiente se reintenta al volver a la app y al tocar la pantalla
  // (como mucho una vez cada 10 segundos). Sin relojes: no gasta batería con el teléfono guardado.
  var ultimoReintento = 0;
  function reintentarPendientes() {
    if (!estado.listo || !estado.token || document.hidden || Date.now() - ultimoReintento < 10000 || !pendientes().length) return;
    ultimoReintento = Date.now();
    enviarPendientes();
  }
  document.addEventListener('visibilitychange', reintentarPendientes);
  document.addEventListener('pointerdown', reintentarPendientes, true);


  // ---------- versión de la app y del servidor (v6) ----------
  //
  // En Ajustes: si la app y el servidor van iguales, un solo número ("JEA versión 6"); si no,
  // las dos y el botón Actualizar. Cuando el servidor es más nuevo que la app, arriba sale
  // "Hay versión nueva de JEA" con su botón. Actualizar pide a GitHub la pantalla nueva y
  // recarga sin cerrar la app; si GitHub todavía da la copia anterior (tarda unos minutos
  // en publicar), lo dice.

  var actualizando = false, recargandoApp = false;

  /** Número principal de una versión ('6.0' → 6). */
  // ---------- v12: respaldo diario en Ajustes (solo administrador) ----------
  var MESES_CORTOS = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
  /** "2026-12-21 09:04" (hora de México, como lo guarda el servidor) → { texto: "21 dic 2026, 09:04", ms }. */
  function fechaRespaldo(v) {
    var m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(String(v || ''));
    if (!m) return { texto: String(v || ''), ms: NaN };
    return { texto: Number(m[3]) + ' ' + MESES_CORTOS[Number(m[2]) - 1] + ' ' + m[1] + ', ' + m[4] + ':' + m[5],
      ms: Date.parse(m[1] + '-' + m[2] + '-' + m[3] + 'T' + m[4] + ':' + m[5] + ':00-06:00') };
  }
  function htmlRespaldo() {
    var r = estado.respaldo;
    var h = '<h3>Respaldo diario</h3>';
    if (!r) return h + '<p class="sub">Todavía no sé cuándo fue el último respaldo (se ve con señal).</p>';
    if (!r.activo) h += '<p class="error-txt">El respaldo diario está apagado.</p>';
    if (r.ultimo) {
      var f = fechaRespaldo(r.ultimo);
      h += '<p id="ajRespUltimo">Último respaldo: <b>' + esc(f.texto) + '</b> (hora de México).</p>';
      if (r.activo && !isNaN(f.ms) && Date.now() - f.ms > 36 * 3600000) h += '<p class="error-txt">El último respaldo tiene más de un día. Revisa que siga encendido.</p>';
    } else h += '<p>Todavía no hay respaldos.</p>';
    if (r.error) h += '<p class="error-txt">El último intento falló: ' + esc(r.error) + '</p>';
    return h + '<p class="sub">Cada día, cerca de las 3 a. m., se copia la hoja a la carpeta "JEA respaldos" de tu Drive. Se guardan las últimas 15 copias.</p>';
  }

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
      '<li>Este teléfono guarda una copia para trabajar sin señal; se borra al tocar Salir. Los borradores de venta se quedan hasta que se cierran o se borran.</li></ul>' +
      '<h3>Lo que te toca a ti</h3>' +
      '<p>No compartas tu PIN. No mandes capturas ni copies datos de clientes fuera de la app. Si pierdes el teléfono, avisa a Dirección para que cambie tu PIN y se cierre tu sesión.</p>' +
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
