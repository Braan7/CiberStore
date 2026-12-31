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
const KEY = () => String(process.env.HEXZ_API_KEY || '').trim();
const DIRECTO = () => !!KEY();   // conexión directa a la API de Hexz Distribution (sin puente)
const API = () => String(process.env.HEXZ_API_URL || 'https://distribution.hexzrecargas.com').trim().replace(/\/+$/, '') + '/api/v1';
const configurado = () => DIRECTO() || !!(BASE() && TOKEN());
const TC = () => { const n = Number(process.env.HEXZ_TC || process.env.CO_TC || 19.5); return n > 0 ? n : 19.5; };

// clave del catálogo de la tienda → [tipo, cantidad que se manda a Hexz]
const SRV = {
  hz_c1: ['caja', 1], hz_c5: ['caja', 5], hz_c10: ['caja', 10], hz_c50: ['caja', 50],
  hz_f10: ['fragmento', 10], hz_f50: ['fragmento', 50], hz_f100: ['fragmento', 100], hz_f500: ['fragmento', 500],
  hz_pase: ['pase', 1]
};
const esHz = s => /^hz_/.test(String(s || ''));
// Compras con cantidad libre (1 a 500): srv = hz_caja_37 · hz_frag_120 · hz_pase_2 → [tipo, cantidad]
const TIPO_SRV = { caja: 'caja', frag: 'fragmento', pase: 'pase', pre: 'pase' };
// Preventa del Pase Booyah de la próxima temporada (hz_pre_1): mismo producto "Pase Booyah", con "reserve": true en la línea del pedido.
//   Se cobra al reservar y el proveedor lo envía solo al empezar la temporada. Una por jugador (nivel 15+). Costo: HEXZ_PRE_USD (0.65 US$).
const esPre = s => /^hz_pre_/.test(String(s || ''));
const PRE_USD = () => { const n = Number(process.env.HEXZ_PRE_USD || 0.65); return n > 0 ? n : 0.65; };
function spDe(clave){
  const k = String(clave || ''); if(SRV[k]) return SRV[k];
  const m = /^hz_(caja|frag|pase|pre)_(\d{1,3})$/.exec(k); if(!m) return null;
  if(m[1] === 'pre') return Number(m[2]) === 1 ? ['pase', 1] : null;   // preventa: siempre 1
  const q = Number(m[2]); return q >= 1 && q <= 500 ? [TIPO_SRV[m[1]], q] : null;
}
// cómo se reconoce cada producto en el catálogo del puente (nombre exacto de Hexz, región LATAM)
const RX = { caja: /caja\s*evo/i, fragmento: /token\s*evo/i, pase: /^pase\s*booyah(?!.*(premium|plus))/i };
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

// API directa de Hexz Distribution (llave hxd_live_… SOLO en Vercel; permisos: catalog:read, orders:read, orders:write)
async function hx(path, opts, ms){
  opts = opts || {}; const ctrl = new AbortController(), t = setTimeout(() => ctrl.abort(), ms || 20000);
  try{
    const h = { Accept: 'application/json' };
    const raw = opts.body ? JSON.stringify(opts.body) : '';
    const m = /^(hxd_(?:live|test)_.+)_([A-Za-z0-9_-]{43})$/.exec(KEY());
    if(m && !/^bearer$/i.test(String(process.env.HEXZ_AUTH || ''))){
      // Firma HMAC (el secreto no viaja): sirve tanto si la llave es "solo firmadas" como si no
      const CR = require('crypto'), ts = String(Math.floor(Date.now() / 1000)), nonce = CR.randomBytes(16).toString('hex');
      const ruta = new URL(API()).pathname.replace(/\/+$/, '') + path, meth = (opts.method || 'GET').toUpperCase();
      const base = [ts, nonce, meth, ruta, CR.createHash('sha256').update(raw).digest('hex')].join('\n');
      Object.assign(h, { 'X-Hexz-Key': m[1], 'X-Hexz-Timestamp': ts, 'X-Hexz-Nonce': nonce, 'X-Hexz-Signature': CR.createHmac('sha256', m[2]).update(base).digest('hex') });
    } else h.Authorization = 'Bearer ' + KEY();
    if(opts.body) h['Content-Type'] = 'application/json';
    if(opts.idem) h['Idempotency-Key'] = opts.idem;
    const r = await fetch(API() + path, { method: opts.method || 'GET', signal: ctrl.signal, headers: h, body: raw || undefined });
    let j = null; const txt = await r.text(); try{ j = JSON.parse(txt); }catch(e){}
    return { status: r.status, json: j, text: txt.slice(0, 200) };
  }finally{ clearTimeout(t); }
}
const MAPD = { completed: 'COMPLETED', confirmed: 'PENDING', processing: 'PENDING', partially_completed: 'PENDING', reserved: 'PENDING', scheduled: 'PENDING', preordered: 'PENDING', pending: 'PENDING', failed: 'FAILED', cancelled: 'FAILED', canceled: 'FAILED', refunded: 'FAILED' };
// Comprueba el ID del jugador (no cobra nada): { valido:true/false, nombre } o null si no se pudo saber
async function validar(productId, playerId){
  if(!DIRECTO()) return null;
  const r = await hx('/player/validate', { method: 'POST', body: { product_id: productId, target_payload: { player_id: String(playerId) } } }, 15000).catch(() => null);
  const j = r && r.json; if(!r || r.status !== 200 || !j) return null;
  const pl = j.player || {}, reg = { region: pl.region || null, region_prod: j.region_product_region || null, region_stock: j.region_available_stock != null ? Number(j.region_available_stock) : null, region_en_stock: j.region_in_stock };
  if(j.status === 'valid') return Object.assign({ valido: true, nombre: pl.name || '' }, reg);
  if(j.status === 'invalid') return Object.assign({ valido: false, motivo: j.reason, nombre: pl.name || '' }, reg);
  return null;
}
// ── Reserva de saldo para Pase Booyah: lo que NO sea pase (cajas, tokens, diamantes…) solo se compra si después queda al menos la reserva.
//    La reserva (US$) se configura en el panel (hexz_cfg.reserva_pases) y la tienda la pone en global.__hzReserva.
async function saldoUSD(forzar){
  if(!DIRECTO()) return null;
  const g = global.__hzSaldo; if(!forzar && g && Date.now() - g.t < 20000) return g.v;
  let v = null;
  try{ const r = await hx('/balance', null, 8000), j = r.json || {}; if(r.status === 200){ const n = Number(j.available_balance != null ? j.available_balance : (j.balance != null ? j.balance : (j.data && j.data.available_balance))); if(isFinite(n)) v = n; } }catch(e){}
  if(v != null) global.__hzSaldo = { t: Date.now(), v };
  return v;
}
// { ok, saldo, reserva, libre } · ok:false = comprar esto se comería la reserva de los pases. Si no se puede leer el saldo, deja pasar (lo cuida el proveedor).
// Lee la reserva directo de Supabase (estado_config.hexz_cfg) cuando esta función no la tiene fresca: así funciona igual
// desde api/recarga.js (diamantes, tarjetas) que desde api/comprar.js.
async function reservaLeer(){
  if(global.__hzReservaT && Date.now() - global.__hzReservaT < 60000) return;
  const url = String(process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').replace(/\/+$/, '');
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_SERVICE_ROLE || process.env.SUPABASE_SECRET_KEY || process.env.SERVICE_ROLE_KEY || '';
  if(!url || !key) return;
  const ac = new AbortController(), t = setTimeout(() => ac.abort(), 5000);
  try{
    const r = await fetch(url + '/rest/v1/estado_config?clave=eq.hexz_cfg&select=valor&limit=1', { headers: { apikey: key, Authorization: 'Bearer ' + key }, signal: ac.signal });
    if(r.status !== 200) return;
    const j = await r.json(); let v = Array.isArray(j) && j[0] ? j[0].valor : null; if(typeof v === 'string') v = JSON.parse(v);
    global.__hzReserva = v && Number(v.reserva_pases) > 0 ? Number(v.reserva_pases) : 0; global.__hzReservaT = Date.now();
  }catch(e){}finally{ clearTimeout(t); }
}
async function reservaOk(costoUsd){
  await reservaLeer();
  const res = Number(global.__hzReserva) || 0; if(!(res > 0)) return { ok: true, reserva: 0 };
  const s = await saldoUSD(); if(s == null) return { ok: true, reserva: res, saldo: null };
  const libre = Math.round((s - res) * 10000) / 10000;
  return { ok: s - (Number(costoUsd) || 0) >= res - 1e-9, saldo: s, reserva: res, libre };
}

async function proxyDirecto(b){
  try{
    if(b.action === 'estado'){
      const id = String(b.order_id || '').replace(/^HZ-/, ''); if(!/^[A-Za-z0-9-]{6,64}$/.test(id)) return { success: false, code: 'NOT_FOUND', error: 'No encontrado' };
      const r = await hx('/orders/' + id, null, 15000);
      if(r.status === 404) return { success: false, code: 'NOT_FOUND', error: 'No encontrado' };
      const o = r.json && r.json.order; if(r.status !== 200 || !o) return { success: false, code: 'PROVIDER_ERROR', error: 'El servidor 2 no respondió (' + r.status + ')' };
      const st = MAPD[o.status] || 'PENDING';
      return { success: true, status: st, order_id: 'HZ-' + o.id, reference: o.reference_code || o.id, via: 'Servidor 2', error: st === 'FAILED' ? 'El servidor 2 canceló la entrega' : undefined };
    }
    if(b.action === 'buscar'){
      const k = ref(b.idempotency_key); if(k.length < 6) return { success: false, code: 'NOT_FOUND', error: 'No encontrado' };
      const r = await hx('/orders?limit=50', null, 15000);
      if(r.status !== 200 || !r.json || !Array.isArray(r.json.orders)) return { success: false, code: 'PROVIDER_ERROR', error: 'El servidor 2 no respondió (' + r.status + ')' };
      const o = r.json.orders.find(x => x.idempotency_key === k || String(x.note || '').indexOf(k) >= 0);
      if(!o) return { success: false, code: 'NOT_FOUND', error: 'No encontrado' };
      const st = MAPD[o.status] || 'PENDING';
      return { success: true, status: st, order_id: 'HZ-' + o.id, reference: o.reference_code || o.id, via: 'Servidor 2', error: st === 'FAILED' ? 'El servidor 2 canceló la entrega' : undefined };
    }
    const sp = b.hz_item ? ['ff', Math.max(1, Number(b.hz_q) || 1)] : spDe(b.producto); if(!sp) return { success: false, code: 'PRODUCT_INACTIVE', error: 'Producto no disponible en el servidor 2' };
    const rf = ref(b.idempotency_key); if(rf.length < 8) return { success: false, code: 'PURCHASE_FAILED', error: 'Referencia inválida' };
    const c = await catalogo(); if(!c.ok) return { success: false, code: c.code === 'llave' ? 'ENDPOINT_DISABLED' : 'PURCHASE_FAILED', sin_stock: true, error: 'Servidor 2 no disponible (' + (c.code || 'error') + ')' };
    const it = b.hz_item ? (c.items.find(i => i.id === b.hz_item) || null) : buscar(c.items, sp[0]); if(!it) return { success: false, code: 'PRODUCT_INACTIVE', error: 'Producto no disponible en el servidor 2' };
    const q = sp[1]; if(q < (it.min || 1) || q > (it.max || 1)) return { success: false, code: 'PRODUCT_INACTIVE', error: 'Ese paquete no se puede enviar por el servidor 2 (cantidad ' + q + ')' };
    // Protección de margen: si el precio actual de Hexz supera lo que cobraste, no se compra (se reembolsa)
    const pre = esPre(b.producto);
    const tope = pre ? 0 : (Number(b.precio_unit_max) > 0 ? Number(b.precio_unit_max) : (Number(b.precio_mxn) > 0 ? Number(b.precio_mxn) / (q * TC()) : 0));   // la preventa tiene su propio precio (no el del pase actual)
    if(tope > 0 && Number(it.precio) > tope + 1e-9) return { success: false, code: 'PURCHASE_FAILED', error: 'Precio en actualización (stock no disponible por ahora): el precio del servidor 2 subió a ' + it.precio, detalle: 'precio_cambio' };
    if(sp[0] !== 'pase'){ const rv = await reservaOk(Number(it.precio) * q); if(!rv.ok) return { success: false, code: 'PURCHASE_FAILED', sin_stock: true, error: 'Sin stock por este momento', detalle: 'saldo apartado para pases (libre US$ ' + rv.libre + ', costo US$ ' + (Number(it.precio) * q).toFixed(4) + ')' }; }
    const linea = { catalog_item_id: it.id, quantity: q, target_payload: { player_id: String(b.player_id || '') } }; if(pre) linea.reserve = true;
    const body = { items: [linea], note: ('CS|' + rf).slice(0, 100), on_failure: 'refund' };
    let r = await hx('/orders', { method: 'POST', body, idem: rf }, 50000).catch(() => ({ status: 0 }));
    if(r.status === 0 || r.status === 502 || r.status === 504 || r.status === 500) r = await hx('/orders', { method: 'POST', body, idem: rf }, 50000).catch(() => ({ status: 0 }));   // misma llave: es seguro repetir
    const j = r.json || {}, o = j.order, er = j.error || {};
    if((r.status === 200 || r.status === 201) && o){
      const st = MAPD[o.status] || 'PENDING';
      if(st === 'FAILED') return { success: false, code: 'PURCHASE_FAILED', error: 'El servidor 2 no pudo entregar' };
      try{ if(global.__hzSaldo) global.__hzSaldo.v -= pre ? PRE_USD() : Number(it.precio) * q; }catch(e){}
      return { success: true, status: st, order_id: 'HZ-' + o.id, reference: o.reference_code || o.id, via: 'Servidor 2', costo_usd: pre ? PRE_USD() : Number(it.precio) * q, reserva: pre || undefined };
    }
    if(pre && (r.status === 409 || r.status === 400 || r.status === 422) && er.code && er.code !== 'insufficient_balance' && !/idempot/i.test(er.code)) return { success: false, code: 'PURCHASE_FAILED', error: 'No se pudo reservar: ' + String(er.message_es || er.message || er.code).slice(0, 140) };
    if(r.status === 409 && (er.code === 'out_of_stock' || er.code === 'insufficient_stock' || er.code === 'insufficient_balance')) return { success: false, code: 'PURCHASE_FAILED', sin_stock: true, error: er.code === 'insufficient_balance' ? 'Servidor 2 sin saldo' : 'Sin stock en el servidor 2' };
    if(r.status === 503) return { success: false, code: 'PURCHASE_FAILED', sin_stock: true, error: 'Servidor 2 en mantenimiento' };
    if(r.status === 400) return { success: false, code: 'PURCHASE_FAILED', error: String(er.message_es || 'Datos rechazados: revisa el ID de Free Fire').slice(0, 140) };
    if(r.status === 401 || r.status === 403) return { success: false, code: 'ENDPOINT_DISABLED', error: 'Hexz rechazó la llave de la tienda (revisa HEXZ_API_KEY y sus permisos)' };
    if(r.status === 422) return { success: false, code: 'PROVIDER_ERROR', error: 'Pedido repetido, se está verificando' };
    if(r.status === 429) return { success: false, code: 'PURCHASE_FAILED', error: 'Demasiadas compras seguidas, espera un momento' };
    return { success: false, code: 'PROVIDER_ERROR', error: 'El servidor 2 no confirmó el pedido (' + (r.status || 'sin respuesta') + '): revisa antes de repetir' };
  }catch(e){
    return { success: false, code: 'PROVIDER_ERROR', error: 'Error al contactar al servidor 2' };
  }
}

// Catálogo del puente (caché 30 s por instancia)
async function catalogo(forzar){
  if(!configurado()) return { ok: false, code: 'sin_configurar' };
  const g = global.__hzCat;
  if(!forzar && g && Date.now() - g.t < 60000) return g.v;
  if(DIRECTO()){
    let rd; try{ rd = await hx('/catalog?q=' + encodeURIComponent('free fire') + '&limit=1000&out_of_stock=show', null, 15000); }catch(e){ return { ok: false, code: 'proveedor' }; }
    if(rd.status === 401 || rd.status === 403) return { ok: false, code: 'llave', http: rd.status, motivo: String(rd.json && rd.json.error && rd.json.error.code || '').slice(0, 40) };
    if(rd.status !== 200 || !rd.json || !Array.isArray(rd.json.items)) return { ok: false, code: 'proveedor', http: rd.status };
    // se traduce al formato interno (el mismo del puente)
    const items = rd.json.items.map(i => ({ id: i.product_id, nombre: i.name, region: i.region, precio: i.price, min: i.min_quantity || 1, max: i.max_quantity || 1,
      stock: i.available_stock, stock_regiones: i.stock_by_region, en_stock: i.in_stock !== false && i.status !== 'out_of_stock' }));
    const vd = { ok: true, items }; global.__hzCat = { t: Date.now(), v: vd }; return vd;
  }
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
  if(DIRECTO()) return proxyDirecto(b);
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
    const sp = b.hz_item ? ['ff', Math.max(1, Number(b.hz_q) || 1)] : spDe(b.producto); if(!sp) return { success: false, code: 'PRODUCT_INACTIVE', error: 'Producto no disponible en el servidor 2' };
    const rf = ref(b.idempotency_key); if(rf.length < 6) return { success: false, code: 'PURCHASE_FAILED', error: 'Referencia inválida' };
    const c = await catalogo(); if(!c.ok) return { success: false, code: c.code === 'llave' ? 'ENDPOINT_DISABLED' : 'PURCHASE_FAILED', sin_stock: true, error: 'Servidor 2 no disponible (' + (c.code || 'error') + ')' };
    const it = b.hz_item ? (c.items.find(i => i.id === b.hz_item) || null) : buscar(c.items, sp[0]); if(!it) return { success: false, code: 'PRODUCT_INACTIVE', error: 'Producto no disponible en el servidor 2' };
    const q = sp[1]; if(q < (it.min || 1) || q > (it.max || 1)) return { success: false, code: 'PRODUCT_INACTIVE', error: 'Ese paquete no se puede enviar por el servidor 2 (cantidad ' + q + ' fuera de ' + (it.min || 1) + '–' + (it.max || 1) + ')' };
    const cuerpo = { ref: rf, producto: it.id, player_id: String(b.player_id || ''), cantidad: q }; if(esPre(b.producto)) cuerpo.reserve = true;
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

async function reservaUSD(){ await reservaLeer(); return Number(global.__hzReserva) || 0; }
module.exports = { reservaUSD, saldoUSD, reservaOk, esPre, PRE_USD, spDe, validar, directo: DIRECTO, configurado, catalogo, buscar, stock, stockDe, precioMxn, proxy, esHz, SRV, TC };
