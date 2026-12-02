// ═════════════════════════════════════════════════════════════════
// Proveedor 2 del PASE BOOYAH (respaldo): se usa cuando el primero falla. API: POST /v1/passe · llave en X-Api-Key.
//   200 { sucesso:true, passe, target_id, diamantes_gastos, conta:{...}, comprovante }
//   Errores: SEM_PASSE · DIAMANTES_INSUFICIENTES · ENVIO_RECUSADO · CONTA_BLOQUEADA · MUITAS_CHAMADAS (en "detalhe" viene la etapa)
//   GET /v1/passe/resumo → pases disponibles y cuentas
// La llave vive SOLO en Vercel: PASE2_KEY (opcional PASE2_URL, PASE2_MENSAJE, PASE2_CONTA = ids de cuenta separados por coma).
// Este archivo empieza con "_": NO cuenta como función de Vercel (límite del plan Hobby).
// Igual que con el primero: ante una respuesta dudosa NUNCA se repite (podría mandar dos pases).
// ═════════════════════════════════════════════════════════════════
'use strict';
const BASE = () => String(process.env.PASE2_URL || 'https://likeff.com.br').replace(/\/+$/, '');
const configurado = () => !!process.env.PASE2_KEY;
const MENSAJE = () => Array.from(String(process.env.PASE2_MENSAJE || 'Gracias por comprar en ciberstore.lat, vuelve pronto.')).slice(0, 120).join('');
const limpiar = t => Array.from(String(t == null ? '' : t).replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim()).slice(0, 120).join('');
const idOk = id => /^\d{7,22}$/.test(String(id || ''));
let rot = 0;

async function http(path, opts, ms){
  opts = opts || {}; const ctrl = new AbortController(), t = setTimeout(() => ctrl.abort(), ms || 25000);
  try{
    const r = await fetch(BASE() + path, { method: opts.method || 'GET', signal: ctrl.signal,
      headers: Object.assign({ 'X-Api-Key': process.env.PASE2_KEY || '', Accept: 'application/json' }, opts.body ? { 'Content-Type': 'application/json' } : {}),
      body: opts.body ? JSON.stringify(opts.body) : undefined });
    let j = null; const txt = await r.text(); try{ j = JSON.parse(txt); }catch(e){}
    return { status: r.status, json: j, text: txt.slice(0, 300) };
  }finally{ clearTimeout(t); }
}
const codigo = j => String((j && (j.erro || j.codigo || j.error || j.code)) || '').toUpperCase();
const detalle = (j, t) => String((j && (j.detalhe || j.mensagem || j.message || j.erro || j.error)) || t || '').slice(0, 160);

// Pases disponibles del respaldo (para no cobrar lo que no se puede enviar). unidades=null si el proveedor no lo dice con claridad.
async function saldo(){
  if(!configurado()) return { ok: false, code: 'sin_configurar' };
  try{
    const r = await http('/v1/passe/resumo', null, 9000);
    if(r.status !== 200 || !r.json) return { ok: false, code: r.status === 401 || r.status === 403 ? 'llave' : 'proveedor', status: r.status };
    const j = r.json, d = j.dados || j.data || j;
    let u = [d.passes_disponiveis, d.passes_disponibles, d.disponiveis, d.passes && d.passes.disponiveis, d.passes && d.passes.disponibles].map(Number).find(x => isFinite(x) && x >= 0);
    if(u === undefined && typeof d.passes === 'number') u = d.passes;
    return { ok: true, unidades: u === undefined ? null : Math.floor(u), bruto: j };
  }catch(e){ return { ok: false, code: 'proveedor' }; }
}

// Misma forma de respuesta que _lojaff.js: { success, status, code, error, reference, via, sin_stock, http }
async function proxy(body){
  if(!body || body.action !== 'comprar') return { success: false, code: 'PROVIDER_ERROR', error: 'Acción no disponible para este proveedor' };
  if(!configurado()) return { success: false, code: 'ENDPOINT_DISABLED', error: 'El proveedor de respaldo no está activado' };
  const uid = String(body.player_id || '');
  if(!idOk(uid)) return { success: false, code: 'PURCHASE_FAILED', error: 'ID de Free Fire inválido' };
  const cuentas = String(process.env.PASE2_CONTA || '').split(',').map(s => s.trim()).filter(Boolean);
  const cuerpo = { target_id: uid, message: limpiar(body.mensaje) || MENSAJE() };
  if(cuentas.length) cuerpo.conta_id = cuentas[(rot++) % cuentas.length];
  let r;
  try{ r = await http('/v1/passe', { method: 'POST', body: cuerpo }, 25000); }
  catch(e){ return { success: false, code: 'PROVIDER_ERROR', error: 'Sin respuesta del proveedor de respaldo (puede haberse enviado): revisa antes de repetir' }; }
  const j = r.json, cod = codigo(j), txt = j ? JSON.stringify(j).toUpperCase() : '', hay = c => cod === c || txt.indexOf(c) >= 0;
  if(r.status === 200 && j && j.sucesso === true){
    const c = j.conta || {}; return { success: true, status: 'COMPLETED', order_id: null, reference: j.target_id ? String(j.target_id) : uid, via: 'Respaldo' + (c.nick ? ' · ' + c.nick : '') + (c.diamantes_restantes != null ? ' · ' + c.diamantes_restantes + ' 💎 restantes' : ''), respaldo: true };
  }
  if(['SEM_PASSE', 'DIAMANTES_INSUFICIENTES', 'CONTA_BLOQUEADA'].some(hay)) return { success: false, code: 'PURCHASE_FAILED', sin_stock: true, http: r.status, error: 'SIN STOCK en el respaldo (' + (['SEM_PASSE', 'DIAMANTES_INSUFICIENTES', 'CONTA_BLOQUEADA'].find(hay)) + ')', detalle: detalle(j, r.text) };
  if(hay('MUITAS_CHAMADAS') || r.status === 429) return { success: false, code: 'PURCHASE_FAILED', http: 429, error: 'El respaldo está ocupado (muchas llamadas)', detalle: detalle(j, r.text) };
  if(hay('ENVIO_RECUSADO')) return { success: false, code: 'PURCHASE_FAILED', http: r.status, error: 'El respaldo rechazó el envío', detalle: detalle(j, r.text) };
  if(r.status === 401 || r.status === 403) return { success: false, code: 'PURCHASE_FAILED', sin_stock: true, http: r.status, error: 'SIN STOCK en el respaldo (llave rechazada)', detalle: detalle(j, r.text) };
  if(!j && (r.status === 502 || r.status === 503 || r.status === 521 || r.status === 522)) return { success: false, code: 'PURCHASE_FAILED', sin_stock: true, http: r.status, error: 'SIN STOCK en el respaldo (caído, HTTP ' + r.status + ')', detalle: detalle(j, r.text) };
  if(j && r.status >= 400 && r.status < 500) return { success: false, code: 'PURCHASE_FAILED', http: r.status, error: 'El respaldo rechazó el pedido: ' + detalle(j, r.text), detalle: detalle(j, r.text) };
  return { success: false, code: 'PROVIDER_ERROR', error: 'Respuesta inesperada del respaldo (HTTP ' + r.status + '): ' + detalle(j, r.text) };
}
// ── Panel del admin: resumen + cuentas + reservas del proveedor 2 (solo lectura/gestión del dueño; nunca se muestra a clientes) ──
const NORM = require('./_pase2norm.js');
async function panel(){
  if(!configurado()) return { ok: false, code: 'sin_configurar' };
  const g = async ruta => { try{ const r = await http(ruta, null, 12000); return r.status === 200 ? r.json : null; }catch(e){ return null; } };
  const [rs, ct, rv] = await Promise.all([g('/v1/passe/resumo'), g('/v1/passe/contas'), g('/v1/passe/reservas')]);
  const recorta = x => Array.isArray(x) ? x.slice(0, 2) : x;
  return { ok: !!(rs || ct || rv), resumen: rs ? NORM.resumen(rs) : null, cuentas: NORM.cuentas(ct), reservas: NORM.reservas(rv),
    bruto: { resumen: rs, cuentas: recorta(ct && ct.contas ? ct.contas : ct), reservas: recorta(rv && rv.reservas ? rv.reservas : rv) } };
}
// Reserva del pase del mes siguiente (el proveedor lo manda solo el día 1 a las 00:02, hora de Brasilia). POST /v1/passe/reservas {target_id, message}
async function reservar(uid, mensaje){
  if(!configurado()) return { ok: false, error: 'El proveedor 2 no está activado' };
  if(!idOk(uid)) return { ok: false, error: 'ID inválido' };
  try{
    const r = await http('/v1/passe/reservas', { method: 'POST', body: { target_id: String(uid), message: limpiar(mensaje) || MENSAJE() } }, 25000);
    const j = r.json; if(r.status === 200 && j && (j.sucesso === true || j.id != null || j.reserva)) return { ok: true, id: j.id != null ? String(j.id) : (j.reserva && j.reserva.id != null ? String(j.reserva.id) : null) };
    return { ok: false, error: detalle(j, r.text) || ('HTTP ' + r.status) };
  }catch(e){ return { ok: false, dudoso: true, error: 'Sin respuesta (puede haberse reservado): revisa la lista' }; }
}
async function cancelarReserva(id){
  if(!configurado()) return { ok: false, error: 'El proveedor 2 no está activado' };
  try{ const r = await http('/v1/passe/reservas/cancelar', { method: 'POST', body: { id: /^\d+$/.test(String(id)) ? Number(id) : String(id) } }, 15000); return r.json && r.json.sucesso === true ? { ok: true } : { ok: false, error: detalle(r.json, r.text) }; }
  catch(e){ return { ok: false, error: 'Sin respuesta' }; }
}
module.exports = { proxy, saldo, configurado, idOk, limpiar, panel, reservar, cancelarReserva };
