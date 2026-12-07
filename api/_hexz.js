// ═════════════════════════════════════════════════════════════════
// Proveedor 2 · HEXZ (vía tu PUENTE en Cafirexos) para Pase Booyah, Cajas Evo y Fragmentos (Token Evo)
//   La tienda NO habla con Hexz: habla con tu puente (hexz-bridge), que ya tiene la llave, el saldo y los precios de distribuidor.
//   GET  /v1/catalogo?q=free fire&region=LATAM&agotados=1  → productos con precio de distribuidor (USD), stock y stock_regiones
//   POST /v1/pedido { ref, producto, player_id, cantidad, precio_esperado }  → misma ref = mismo pedido (jamás se cobra dos veces)
//   GET  /v1/pedido/:ref → estado: en_cola | en_proceso | entregado | parcial | fallido | cancelado
// Variables SOLO en Vercel (aquí no hay ninguna llave):
//   HEXZ_BRIDGE_URL     p. ej. https://recargasciberstore.cafirexos.app
//   HEXZ_BRIDGE_TOKEN   el BRIDGE_TOKEN de tu puente
//   (opcional) HEXZ_ID_CAJA · HEXZ_ID_FRAG · HEXZ_ID_PASE  → ID del producto en el puente, si el reconocimiento por nombre no acierta
//   (opcional) HEXZ_TC  → pesos por dólar para convertir el precio (si no, CO_TC, si no 19.5)
// Este archivo empieza con "_": NO cuenta como función de Vercel (límite del plan Hobby).
// ═════════════════════════════════════════════════════════════════
'use strict';
const BASE = () => String(process.env.HEXZ_BRIDGE_URL || '').trim().replace(/\/+$/, '');
const TOKEN = () => String(process.env.HEXZ_BRIDGE_TOKEN || '').trim();
const configurado = () => !!(BASE() && TOKEN());
const TC = () => { const n = Number(process.env.HEXZ_TC || process.env.CO_TC || 19.5); return n > 0 ? n : 19.5; };

// clave del catálogo de la tienda → [tipo, cantidad que se manda a Hexz]
const SRV = {
  hz_c1: ['caja', 1], hz_c5: ['caja', 5], hz_c10: ['caja', 10], hz_c50: ['caja', 50],
  hz_f10: ['fragmento', 10], hz_f50: ['fragmento', 50], hz_f100: ['fragmento', 100], hz_f500: ['fragmento', 500],
  hz_pase: ['pase', 1]
};
const esHz = s => /^hz_/.test(String(s || ''));
// cómo se reconoce cada producto en el catálogo del puente (nombre exacto de Hexz, región LATAM)
const RX = { caja: /caja\s*evo/i, fragmento: /token\s*evo/i, pase: /^pase\s*booyah$/i };
const ENV_ID = { caja: 'HEXZ_ID_CAJA', fragmento: 'HEXZ_ID_FRAG', pase: 'HEXZ_ID_PASE' };

async function http(path, opts, ms){
  opts = opts || {}; const ctrl = new AbortController(), t = setTimeout(() => ctrl.abort(), ms || 20000);
  try{
    const r = await fetch(BASE() + path, { method: opts.method || 'GET', signal: ctrl.signal,
      headers: Object.assign({ Authorization: 'Bearer ' + TOKEN(), Accept: 'application/json' }, opts.body ? { 'Content-Type': 'application/json' } : {}),
      body: opts.body ? JSON.stringify(opts.body) : undefined });
    let j = null; const txt = await r.text(); try{ j = JSON.parse(txt); }catch(e){}
    return { status: r.status, json: j, text: txt.slice(0, 200) };
  }finally{ clearTimeout(t); }
}

// Catálogo del puente (caché 30 s por instancia)
async function catalogo(forzar){
  if(!configurado()) return { ok: false, code: 'sin_configurar' };
  const g = global.__hzCat;
  if(!forzar && g && Date.now() - g.t < 30000) return g.v;
  let r; try{ r = await http('/v1/catalogo?q=' + encodeURIComponent('free fire') + '&agotados=1', null, 12000); }catch(e){ return { ok: false, code: 'proveedor' }; }
  if(r.status === 401 || r.status === 403) return { ok: false, code: 'llave' };
  if(r.status !== 200 || !r.json || !Array.isArray(r.json.items)) return { ok: false, code: 'proveedor', http: r.status };
  const v = { ok: true, items: r.json.items }; global.__hzCat = { t: Date.now(), v }; return v;
}
// Producto del puente para un tipo (caja | fragmento | pase): por ID de variable, o por nombre en LATAM
function buscar(items, tipo){
  const id = String(process.env[ENV_ID[tipo]] || '').trim();
  if(id) return items.find(i => i.id === id) || null;
  const l = items.filter(i => RX[tipo].test(String(i.nombre || '').replace(/^\s*free\s*fire\s*/i, '').trim()));
  return l.find(i => /latam|sur/i.test(String(i.region || ''))) || l[0] || null;
}
// Stock por región: SAC (sudamérica / LATAM) y US. Con total.
function stockDe(it){
  const sr = it && it.stock_regiones && typeof it.stock_regiones === 'object' ? it.stock_regiones : null;
  let sac = null, us = null;
  if(sr) Object.keys(sr).forEach(k => { const n = Number(sr[k] && (sr[k].available_stock != null ? sr[k].available_stock : sr[k])) || 0; if(/^us$/i.test(k)) us = (us || 0) + n; else sac = (sac || 0) + n; });
  const total = (sac != null || us != null) ? (sac || 0) + (us || 0) : (it && it.stock != null ? Number(it.stock) : null);
  return { sac, us, total };
}
// Resumen para la tienda: por tipo → { ok, total, sac, us, disponible, precio_usd, min, max, nombre, id }
async function stock(forzar){
  const c = await catalogo(forzar); if(!c.ok) return c;
  const out = { ok: true };
  ['caja', 'fragmento', 'pase'].forEach(t => {
    const it = buscar(c.items, t);
    if(!it){ out[t] = { ok: false, code: 'no_encontrado' }; return; }
    const s = stockDe(it), disp = it.en_stock !== false && (s.total == null || s.total > 0);
    out[t] = { ok: true, id: it.id, nombre: it.nombre, region: it.region, precio_usd: Number(it.precio), min: it.min || 1, max: it.max || 1, total: s.total, sac: s.sac, us: s.us, disponible: disp };
  });
  return out;
}

// Precio de venta (MXN) de un producto hz_*: precio de distribuidor × (1 + markup %) × cantidad × tipo de cambio, redondeado hacia arriba al centavo
function precioMxn(precioUsd, cantidad, markup){ return Math.ceil(Number(precioUsd) * (1 + Number(markup) / 100) * cantidad * TC() * 100 - 1e-9) / 100; }

const MAP = { entregado: 'COMPLETED', en_cola: 'PENDING', en_proceso: 'PENDING', parcial: 'PENDING', fallido: 'FAILED', cancelado: 'FAILED' };
const ref = k => String(k || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
const orden = r => 'HZ-' + r;

// Misma interfaz que llamarProveedor de api/comprar.js (los otros proveedores): comprar · estado · buscar
async function proxy(b){
  if(!configurado()) return { success: false, code: 'ENDPOINT_DISABLED', error: 'El servidor 2 aún no está activado' };
  try{
    if(b.action === 'estado' || b.action === 'buscar'){
      const r0 = b.action === 'buscar' ? ref(b.idempotency_key) : ref(String(b.order_id || '').replace(/^HZ-/, ''));
      if(r0.length < 6) return { success: false, code: 'NOT_FOUND', error: 'No encontrado' };
      const r = await http('/v1/pedido/' + r0, null, 15000);
      if(r.status === 404) return { success: false, code: 'NOT_FOUND', error: 'No encontrado' };
      const p = r.json && r.json.pedido; if(r.status !== 200 || !p) return { success: false, code: 'PROVIDER_ERROR', error: 'El servidor 2 no respondió (' + r.status + ')' };
      const st = MAP[p.estado] || 'PENDING';
      return { success: true, status: st, order_id: orden(r0), reference: r0, via: 'Servidor 2', error: st === 'FAILED' ? 'El servidor 2 canceló la entrega' : undefined };
    }
    // comprar
    const sp = b.hz_item ? ['ff', Math.max(1, Number(b.hz_q) || 1)] : SRV[String(b.producto || '')]; if(!sp) return { success: false, code: 'PRODUCT_INACTIVE', error: 'Producto no disponible en el servidor 2' };
    const rf = ref(b.idempotency_key); if(rf.length < 6) return { success: false, code: 'PURCHASE_FAILED', error: 'Referencia inválida' };
    const c = await catalogo(); if(!c.ok) return { success: false, code: c.code === 'llave' ? 'ENDPOINT_DISABLED' : 'PURCHASE_FAILED', sin_stock: true, error: 'Servidor 2 no disponible (' + (c.code || 'error') + ')' };
    const it = b.hz_item ? (c.items.find(i => i.id === b.hz_item) || null) : buscar(c.items, sp[0]); if(!it) return { success: false, code: 'PRODUCT_INACTIVE', error: 'Producto no disponible en el servidor 2' };
    const q = sp[1]; if(q < (it.min || 1) || q > (it.max || 1)) return { success: false, code: 'PRODUCT_INACTIVE', error: 'Ese paquete no se puede enviar por el servidor 2 (cantidad ' + q + ' fuera de ' + (it.min || 1) + '–' + (it.max || 1) + ')' };
    const cuerpo = { ref: rf, producto: it.id, player_id: String(b.player_id || ''), cantidad: q };
    // Protección de margen: si Hexz sube el precio por encima de lo que cobraste, el puente rechaza (precio_cambio) y se reembolsa en vez de vender con pérdida
    const venta = Number(b.precio_mxn); if(venta > 0) cuerpo.precio_esperado = Math.round(venta / (q * TC()) * 10000) / 10000;
    if(b.precio_unit_max > 0) cuerpo.precio_esperado = Math.round(Number(b.precio_unit_max) * 10000) / 10000;   // modo Free Fire por Hexz: tope por unidad (si Hexz cobra más, el puente rechaza y se reembolsa)
    let r = await http('/v1/pedido', { method: 'POST', body: cuerpo }, 50000).catch(() => ({ status: 0 }));
    if(r.status === 0 || r.status === 502 || r.status === 504) r = await http('/v1/pedido', { method: 'POST', body: cuerpo }, 50000).catch(() => ({ status: 0 }));   // misma ref: es seguro repetir
    const j = r.json || {}, p = j.pedido;
    if((r.status === 200 || r.status === 201) && p){
      const st = MAP[p.estado] || 'PENDING';
      if(st === 'FAILED') return { success: false, code: 'PURCHASE_FAILED', error: 'El servidor 2 no pudo entregar' + (p.falla && p.falla.mensaje ? ': ' + String(p.falla.mensaje).slice(0, 100) : ''), detalle: p.falla && p.falla.codigo };
      return { success: true, status: st === 'COMPLETED' ? 'COMPLETED' : 'PENDING', order_id: orden(rf), reference: rf, via: 'Servidor 2', costo_usd: Number(it.precio) * q };
    }
    if(r.status === 409 && j.error === 'sin_stock') return { success: false, code: 'PURCHASE_FAILED', sin_stock: true, error: 'Sin stock en el servidor 2' };
    if(r.status === 409 && j.error === 'precio_cambio') return { success: false, code: 'PURCHASE_FAILED', error: 'Precio en actualización (stock no disponible por ahora): el precio del servidor 2 subió a ' + j.precio, detalle: 'precio ' + j.precio };
    if(r.status === 503) return { success: false, code: 'PURCHASE_FAILED', sin_stock: true, error: 'Servidor 2 sin saldo o en mantenimiento (' + (j.error || '503') + ')' };
    if(r.status === 400) return { success: false, code: 'PURCHASE_FAILED', error: String(j.mensaje || 'Datos rechazados: revisa el ID de Free Fire').slice(0, 140) };
    if(r.status === 404) return { success: false, code: 'PRODUCT_INACTIVE', error: 'Producto no disponible en el servidor 2' };
    if(r.status === 401 || r.status === 403) return { success: false, code: 'ENDPOINT_DISABLED', error: 'El puente rechazó la llave de la tienda (revisa HEXZ_BRIDGE_TOKEN)' };
    return { success: false, code: 'PROVIDER_ERROR', error: 'El servidor 2 no confirmó el pedido (' + (r.status || 'sin respuesta') + '): revisa antes de repetir' };
  }catch(e){
    return { success: false, code: 'PROVIDER_ERROR', error: 'Error al contactar al servidor 2' };
  }
}

module.exports = { configurado, catalogo, buscar, stock, stockDe, precioMxn, proxy, esHz, SRV, TC };
