/*
 * JEA: búsqueda flexible (se usa en todos los buscadores de la pantalla).
 * - No importan mayúsculas ni acentos: "gasa esteril" encuentra "Gasa estéril".
 * - Tolera errores de escritura: "jeringa" encuentra "Jeringa" aunque escribas "jerinja".
 * - Cada palabra que escribes debe aparecer (o parecerse); el orden no importa.
 * - Primero lo que más se parece.
 * - Un código de barras (solo números, 8 o más) busca exacto: nada de "parecidos".
 * Es puro (no toca la pantalla), para probarlo aparte.
 */
(function (raiz) {
  'use strict';

  function normalizar(s) {
    return String(s === null || s === undefined ? '' : s)
      .normalize('NFD').replace(/[̀-ͯ]/g, '')
      .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  }

  /** Distancia de edición con intercambio de letras vecinas (Damerau), cortando en `tope`. */
  function distancia(a, b, tope) {
    var la = a.length, lb = b.length;
    if (Math.abs(la - lb) > tope) return tope + 1;
    var antes2 = null, antes = [], fila;
    for (var j = 0; j <= lb; j++) antes.push(j);
    for (var i = 1; i <= la; i++) {
      fila = [i];
      var minimo = i;
      for (j = 1; j <= lb; j++) {
        var costo = a.charAt(i - 1) === b.charAt(j - 1) ? 0 : 1;
        var v = Math.min(antes[j] + 1, fila[j - 1] + 1, antes[j - 1] + costo);
        if (antes2 && i > 1 && j > 1 && a.charAt(i - 1) === b.charAt(j - 2) && a.charAt(i - 2) === b.charAt(j - 1)) v = Math.min(v, antes2[j - 2] + 1);
        fila.push(v);
        if (v < minimo) minimo = v;
      }
      if (minimo > tope) return tope + 1;
      antes2 = antes; antes = fila;
    }
    return antes[lb];
  }

  /** Errores que se aceptan según lo largo de la palabra escrita. */
  function tolerancia(n) { return n >= 8 ? 2 : (n >= 4 ? 1 : 0); }

  /** Qué tanto se parece una palabra escrita a las palabras del producto (0 = nada). */
  function puntosPalabra(q, palabras, texto) {
    var mejor = 0;
    // Con números no hay "parecidos": 10 ml no es 15 ml.
    var tope = /[0-9]/.test(q) ? 0 : tolerancia(q.length);
    for (var i = 0; i < palabras.length; i++) {
      var w = palabras[i];
      if (w === q) return 3;
      if (w.indexOf(q) === 0) { mejor = Math.max(mejor, 2.5); continue; }
      if (q.length >= 2 && w.indexOf(q) > 0) { mejor = Math.max(mejor, 2); continue; }
      if (tope && mejor < 1.5) {
        // Contra la palabra completa y contra su principio (para lo que se está escribiendo).
        var d = distancia(q, w, tope);
        if (w.length > q.length) d = Math.min(d, distancia(q, w.slice(0, q.length), tope));
        if (d <= tope) mejor = Math.max(mejor, d === 1 ? 1.5 : 1);
      }
    }
    if (!mejor && q.length >= 3 && texto.indexOf(q) >= 0) mejor = 1.8; // dentro de "10x10", "500ml", etc.
    return mejor;
  }

  /** Variantes del mismo código: EAN-13 con cero adelante = UPC-A de 12. */
  function variantesCodigo(c) {
    c = String(c || '').trim();
    var v = [c];
    if (/^\d{12}$/.test(c)) v.push('0' + c);
    if (/^0\d{12}$/.test(c)) v.push(c.slice(1));
    return v;
  }

  function esCodigo(q) { return /^\d{8,14}$/.test(String(q || '').trim()); }

  /**
   * Prepara la lista una vez (así cada tecla busca rápido).
   * campos(item) devuelve { texto: 'nombre clave presentación…', codigo: 'código de barras', clave: 'SKU' }.
   */
  function indice(lista, campos) {
    return lista.map(function (item, pos) {
      var c = campos(item) || {};
      var texto = normalizar(c.texto);
      var nombre = normalizar(c.nombre || c.texto);
      return { item: item, pos: pos, texto: texto, nombre: nombre, palabras: texto.split(' ').filter(Boolean),
        // v7: codigo puede ser una lista (código de pieza, de caja y los anteriores).
        codigos: [].concat(c.codigo || []).reduce(function (a, x) { return a.concat(variantesCodigo(x)); }, []), clave: normalizar(c.clave).replace(/ /g, '') };
    });
  }

  /**
   * Busca `q` en el índice. Devuelve los items que coinciden, del más parecido al menos.
   * Sin texto devuelve todos en su orden.
   */
  function buscar(ind, q) {
    var crudo = String(q || '').trim();
    if (!crudo) return ind.map(function (x) { return x.item; });
    if (esCodigo(crudo)) {
      // Código de barras: exacto (o la clave exacta, por si la clave es de puros números).
      var vs = variantesCodigo(crudo);
      return ind.filter(function (x) {
        return x.codigos.some(function (c) { return c && vs.indexOf(c) >= 0; }) || x.clave === crudo.toLowerCase();
      }).map(function (x) { return x.item; });
    }
    var nq = normalizar(crudo);
    if (!nq) return [];
    var tokens = nq.split(' ');
    var junto = nq.replace(/ /g, '');
    var res = [];
    ind.forEach(function (x) {
      var total = 0;
      if (x.clave && x.clave === junto) total += 10;          // la clave exacta, primero
      else if (x.clave && junto.length >= 3 && x.clave.indexOf(junto) === 0) total += 4;
      for (var i = 0; i < tokens.length; i++) {
        var p = puntosPalabra(tokens[i], x.palabras, x.texto);
        if (!p && !(total >= 4)) return;                     // cada palabra escrita debe aparecer
        total += p;
      }
      if (x.nombre.indexOf(nq) === 0) total += 2;            // el nombre empieza igual
      else if (x.nombre.indexOf(nq) > 0) total += 1;
      res.push({ x: x, p: total });
    });
    res.sort(function (a, b) { return b.p - a.p || a.x.pos - b.x.pos; });
    return res.map(function (r) { return r.x.item; });
  }

  var api = { normalizar: normalizar, distancia: distancia, indice: indice, buscar: buscar, esCodigo: esCodigo, variantesCodigo: variantesCodigo };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else raiz.JEABusqueda = api;
})(this);
