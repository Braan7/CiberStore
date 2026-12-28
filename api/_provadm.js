// ═════════════════════════════════════════════════════════════════
// api/_provadm.js · Proveedores para el PANEL ADMIN (solo lectura)
//   Central One (CO_API_KEY) · Hexz (HEXZ_API_KEY) · Lojaff (LOJAFF_API_KEY)
//   saldo de cada uno, su catálogo de Free Fire (precio de proveedor y stock) y los Pases Booyah de los dos que los venden.
// No compra nada ni cambia nada. Las llaves viven solo en Vercel.
// Este archivo empieza con "_": NO cuenta como función de Vercel (límite del plan Hobby).
// ═════════════════════════════════════════════════════════════════
'use strict';
const CR = require('crypto');
const P = require('./_prov.js');
const LJ = require('./_lojaff.js');
const CRAFT = require('./_craft.js');

const CO_BASE = () => String(process.env.CO_BASE || 'https://portal.centraloneglobal.com/api/v1').replace(/\/+$/, '');
const HZ_BASE = () => String(process.env.HEXZ_URL || process.env.HEXZ_API_URL || 'https://distribution.hexzrecargas.com').replace(/\/+$/, '').replace(/\/api\/v1$/i, '') + '/api/v1';
const coKey = () => String(process.env.CO_API_KEY || '').trim();
const hzKey = () => String(process.env.HEXZ_API_KEY || '').trim();

function hzAuth(method, url){
  const k = hzKey(), m = /^(hxd_(?:live|test)_.+)_([A-Za-z0-9_-]{43})$/.exec(k);
  if(!m || /^bearer$/i.test(String(process.env.HEXZ_AUTH || ''))) return { Authorization: 'Bearer ' + k };
  const u = new URL(url), ts = String(Math.floor(Date.now() / 1000)), nonce = CR.randomBytes(16).toString('hex');
  const base = [ts, nonce, String(method).toUpperCase(), u.pathname + u.search, CR.createHash('sha256').update('').digest('hex')].join('\n');
  return { 'X-Hexz-Key': m[1], 'X-Hexz-Timestamp': ts, 'X-Hexz-Nonce': nonce, 'X-Hexz-Signature': CR.createHmac('sha256', m[2]).update(base).digest('hex') };
}
async function get(prov, path, ms){
  const url = (prov === 'hexz' ? HZ_BASE() : CO_BASE()) + path;
  const h = Object.assign({ Accept: 'application/json' }, prov === 'hexz' ? hzAuth('GET', url) : { Authorization: 'Bearer ' + coKey() });
  const ctrl = new AbortController(), t = setTimeout(() => ctrl.abort(), ms || 12000), t0 = Date.now();
  try{
    const r = await fetch(url, { headers: h, signal: ctrl.signal }); let j = null; try{ j = await r.json(); }catch(e){}
    return { status: r.status, json: j, ms: Date.now() - t0 };
  }catch(e){ return { status: 0, json: null, ms: Date.now() - t0 }; }
  finally{ clearTimeout(t); }
}
const configurado = prov => prov === 'hexz' ? !!hzKey() : prov === 'co' ? !!coKey() : !!process.env.LOJAFF_API_KEY;
const num = v => { const n = Number(v); return isFinite(n) ? n : null; };

async function saldo(prov){
  if(!configurado(prov)) return { ok: false, code: 'sin_configurar' };
  if(prov === 'lojaff'){ const t0 = Date.now(), r = await LJ.saldoDirecto().catch(() => ({ ok: false, code: 'proveedor' })); return Object.assign({}, r, { ms: Date.now() - t0 }); }
  const r = await get(prov, '/balance', 8000), j = r.json || {};
  if(r.status === 200){ const s = num(j.available_balance != null ? j.available_balance : (j.balance != null ? j.balance : (j.data && j.data.available_balance))); return { ok: s !== null, saldo: s, moneda: j.currency || 'USD', ms: r.ms }; }
  return { ok: false, code: r.status === 401 || r.status === 403 ? 'llave' : 'proveedor', http: r.status, ms: r.ms };
}

// Stock: número si el proveedor lo informa; null si no lo dice
function stockDe(it){
  const sr = it.stock_by_region && typeof it.stock_by_region === 'object' ? it.stock_by_region : null;
  let reg = null, tot = null;
  if(sr){ reg = {}; Object.keys(sr).forEach(k => { const v = sr[k], n = num(v && typeof v === 'object' ? (v.available_stock != null ? v.available_stock : v.stock) : v); if(n !== null){ reg[k.toUpperCase()] = n; tot = (tot || 0) + n; } }); }
  if(tot === null) tot = num(it.available_stock != null ? it.available_stock : (it.stock != null ? it.stock : it.quantity_available));
  return { total: tot, regiones: reg };
}
function normalizar(it, prov){
  const s = stockDe(it), precio = num(it.price != null ? it.price : it.reseller_price);
  const agot = it.in_stock === false || /out_of_stock|inactive|disabled/i.test(String(it.status || '')) || (s.total !== null && s.total <= 0);
  return { id: String(it.product_id || it.id || ''), nombre: String(it.name || '').slice(0, 120), familia: String(it.family_name || it.product_family_name || '').slice(0, 60),
    region: String(it.region || it.market || '').slice(0, 30), precio_usd: precio, stock: s.total, regiones: s.regiones, disponible: !agot,
    min: num(it.min_quantity) || 1, max: num(it.max_quantity) || 1, prov };
}
const CACHE = {};
async function catalogo(prov, forzar){
  if(prov === 'lojaff'){
    const s = await saldo('lojaff');
    if(!s.ok) return { ok: false, code: s.code || 'proveedor' };
    return { ok: true, items: [{ id: 'lojaff-pase', nombre: 'Pase Booyah (envío por regalo)', familia: 'Free Fire', region: 'Varias', precio_usd: num(s.precio), stock: s.unidades == null ? null : s.unidades, regiones: null, disponible: !!(s.unidades == null || s.unidades > 0), min: 1, max: 1, prov: 'lojaff', moneda_nota: 'precio por envío en la moneda de tu billetera de Lojaff' }] };
  }
  if(!configurado(prov)) return { ok: false, code: 'sin_configurar' };
  const c = CACHE[prov]; if(!forzar && c && Date.now() - c.t < 60000) return c.v;
  const path = prov === 'hexz' ? '/catalog?family=free-fire&limit=1000&out_of_stock=show' : '/catalog';
  let r = await get(prov, path, 20000);
  if(prov === 'hexz' && r.status === 200 && r.json && Array.isArray(r.json.items) && !r.json.items.length) r = await get(prov, '/catalog?q=' + encodeURIComponent('free fire') + '&limit=1000&out_of_stock=show', 20000);
  if(r.status === 401 || r.status === 403) return { ok: false, code: 'llave', http: r.status };
  const lista = r.json && (Array.isArray(r.json.items) ? r.json.items : Array.isArray(r.json.data) ? r.json.data : Array.isArray(r.json) ? r.json : null);
  if(r.status !== 200 || !lista) return { ok: false, code: 'proveedor', http: r.status };
  const items = lista.filter(it => prov === 'hexz' || /free\s*fire/i.test(String(it.product_family_name || it.family_name || '') + ' ' + String(it.name || ''))).map(it => normalizar(it, prov));
  const v = { ok: true, items, ms: r.ms }; CACHE[prov] = { t: Date.now(), v }; return v;
}

// Resumen de los 3 proveedores para la pestaña "Proveedores"
async function resumen(){
  const fila = async (k, nombre, que) => {
    const [s, c] = await Promise.all([saldo(k), k === 'lojaff' ? Promise.resolve(null) : catalogo(k).catch(() => ({ ok: false }))]);
    return { k, nombre, que, configurado: configurado(k), saldo: s, productos: c && c.ok ? c.items.length : null, sin_stock: c && c.ok ? c.items.filter(x => !x.disponible).length : null, catalogo_ok: c ? !!c.ok : null, catalogo_code: c && !c.ok ? c.code : null };
  };
  const craft = async () => { const t0 = Date.now(), c = await CRAFT.stockInfo().catch(() => ({ ok: false, code: 'proveedor' }));
    return { k: 'craft', nombre: 'Craftland', que: 'Nick Verde (seguidores)', configurado: c.code !== 'sin_configurar',
      saldo: c.ok ? { ok: true, saldo: c.saldo_cents != null ? c.saldo_cents / 100 : null, precio: c.precio_cents != null ? c.precio_cents / 100 : null, venta: c.venta_cents != null ? c.venta_cents / 100 : null, unidades: c.unidades, ms: Date.now() - t0 } : { ok: false, code: c.code || 'proveedor', ms: Date.now() - t0 } }; };
  const out = await Promise.all([
    fila('hexz', 'Hexz', 'Diamantes, tarjetas, niveles, cajas, fragmentos y Pase Booyah'),
    fila('co', 'Central One', 'Diamantes, cajas y fragmentos (respaldo)'),
    fila('lojaff', 'Lojaff', 'Pase Booyah por regalo'),
    craft()
  ]);
  return { ok: true, activo_ff: P.nombre(), proveedores: out, ts: Date.now() };
}

// Pases Booyah: todos los de Hexz (cada región/tipo) + Lojaff
async function pases(){
  const [hz, lj] = await Promise.all([catalogo('hexz').catch(() => ({ ok: false })), saldo('lojaff')]);
  const rx = /pase|pass|booyah/i;
  const hexz = hz.ok ? hz.items.filter(i => rx.test(i.nombre)).sort((a, b) => (a.precio_usd || 0) - (b.precio_usd || 0)) : [];
  return { ok: true, hexz: { ok: !!hz.ok, code: hz.ok ? null : (hz.code || 'proveedor'), configurado: configurado('hexz'), items: hexz },
    lojaff: { ok: !!lj.ok, code: lj.ok ? null : (lj.code || 'proveedor'), configurado: configurado('lojaff'), saldo: lj.ok ? lj.saldo : null, precio: lj.ok ? lj.precio : null, unidades: lj.ok ? lj.unidades : null, ms: lj.ms } };
}

// Costo (USD) de cada paquete de diamantes LATAM en el proveedor que atiende Free Fire (Hexz o Central One)
const BASES = { 110: 100, 341: 310, 572: 520, 1166: 1060, 2398: 2180, 6160: 5600 };
const EXCL = /pase|pass|tarjeta|card|semanal|mensual|weekly|monthly|membres|nivel|level|upgrade|subida|evo|caja|token|fragment/i;
const norm = t => String(t || '').replace(/(\d)[.,](?=\d{3}(?!\d))/g, '$1');
async function costosDiamantes(){
  const prov = P.esHexz() ? 'hexz' : 'co';
  const c = await catalogo(prov).catch(() => ({ ok: false })); if(!c.ok) return { ok: false, prov, code: c.code || 'proveedor' };
  const latam = c.items.filter(i => /lat|latam|latin|\bsur\b|south|\bsac\b/i.test(i.region + ' ' + i.nombre) && /diamant|diamond/i.test(i.nombre) && !EXCL.test(i.nombre));
  const out = {};
  Object.keys(BASES).forEach(d => {
    const b = BASES[d], rx = new RegExp('(?<![0-9])(' + b + '|' + d + ')(?![0-9])');
    const l = latam.filter(i => rx.test(norm(i.nombre)) && i.precio_usd > 0).sort((x, y) => x.precio_usd - y.precio_usd);
    out[d] = l.length ? { usd: l[0].precio_usd, nombre: l[0].nombre, disponible: l[0].disponible } : null;
  });
  return { ok: true, prov, nombre: prov === 'hexz' ? 'Hexz' : 'Central One', paquetes: out };
}

module.exports = { resumen, catalogo, pases, saldo, costosDiamantes, configurado };
