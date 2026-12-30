// ═════════════════════════════════════════════════════════════════
// Free Fire POR HEXZ (en lugar de Central One): diamantes, tarjetas, pases de nivel, cajas Evo y fragmentos (Token Evo).
// Se activa con la variable FF_PROV=hexz en Vercel (para volver a Central One: bórrala o pon "one"). "Diamantes 1 vez x ID" NO pasa por aquí.
// Usa el mismo puente que _hexz.js (HEXZ_BRIDGE_URL / HEXZ_BRIDGE_TOKEN). Empieza con "_": no cuenta como función de Vercel.
// ═════════════════════════════════════════════════════════════════
'use strict';
const HZ = require('./_hexz.js');
const activo = () => /^hexz$/i.test(String(process.env.FF_PROV || '').trim()) && HZ.configurado();
const limpio = it => String(it.nombre || '').replace(/^\s*free\s*fire\s*/i, '').replace(/(\d)[.,](?=\d{3}(?!\d))/g, '$1').trim();
const latam = it => /latam|sur|sac/i.test(String(it.region || ''));
const BASE_D = { 110: 100, 341: 310, 572: 520, 1166: 1060, 2398: 2180, 6160: 5600 };
// clave de la tienda → cómo se reconoce en Hexz (región LATAM)
function rxDe(clave){
  if(/^d\d+$/.test(clave)) return new RegExp('^' + BASE_D[Number(clave.slice(1))] + '\\s*diamantes\\s*\\+\\s*\\d+\\s*bono$', 'i');
  const m = { tsb: /^tarjeta\s*semanal\s*b[aá]sica/i, ts: /^tarjeta\s*semanal$/i, tm: /^tarjeta\s*mensual$/i };
  if(m[clave]) return m[clave];
  const n = /^n(\d+)$/.exec(clave); if(n) return new RegExp('^pase\\s*de\\s*nivel\\s*' + n[1] + '$', 'i');
  if(/^cj/.test(clave)) return /^caja\s*evo$/i;
  if(/^fa/.test(clave)) return /^token\s*evo$/i;
  return null;
}
// el más barato entre los que coinciden (la recarga directa cuesta menos que el pin)
function buscar(items, clave){
  const rx = rxDe(clave); if(!rx) return null;
  const l = items.filter(i => latam(i) && rx.test(limpio(i))).sort((a, b) => Number(a.precio) - Number(b.precio));
  return l[0] || null;
}
function hayStock(it){ const s = HZ.stockDe(it); return it.en_stock !== false && (s.total == null || s.total > 0); }
// Para la acción "disponibilidad": { 110: true/false, ... }
async function disponibilidad(){
  const c = await HZ.catalogo(); if(!c.ok) return null;
  const rv = HZ.reservaOk ? await HZ.reservaOk(0).catch(() => null) : null, libre = rv && rv.reserva > 0 && rv.libre != null ? rv.libre : null;   // saldo apartado para Pase Booyah
  const out = {}; Object.keys(BASE_D).forEach(d => { const it = buscar(c.items, 'd' + d); out[BASE_D[d]] = !!(it && hayStock(it) && (libre == null || libre >= Number(it.precio))); });
  return out;
}
// spec = { clave, q (cantidad a Hexz), tope (USD por unidad: lo máximo que se puede pagar sin perder) }
async function comprar(b, spec){
  const c = await HZ.catalogo();
  if(!c.ok) return { success: false, code: c.code === 'llave' ? 'ENDPOINT_DISABLED' : 'PURCHASE_FAILED', error: 'Proveedor no disponible' };
  const it = buscar(c.items, spec.clave);
  if(!it) return { success: false, code: 'PRODUCT_INACTIVE', error: 'Producto no disponible por ahora' };
  if(!hayStock(it)) return { success: false, code: 'PURCHASE_FAILED', sin_stock: true, error: 'Sin stock por este momento' };
  if(spec.tope > 0 && Number(it.precio) > spec.tope + 1e-9) return { success: false, code: 'PURCHASE_FAILED', error: 'Producto no disponible por ahora' };   // costaría más de lo que vendes
  return HZ.proxy({ action: 'comprar', hz_item: it.id, hz_q: spec.q, player_id: b.player_id != null ? b.player_id : b.service_user_id, idempotency_key: b.idempotency_key, precio_unit_max: spec.tope });
}
// Validación de ID con la API de Hexz (solo conexión directa). null = no se pudo saber
async function validar(clave, playerId){
  const c = await HZ.catalogo(); if(!c.ok) return null;
  const it = buscar(c.items, clave); if(!it) return null;
  return HZ.validar(it.id, playerId);
}
module.exports = { validar, activo, buscar, disponibilidad, comprar, rxDe };
