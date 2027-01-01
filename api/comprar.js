// ═════════════════════════════════════════════════════════════════
// api/comprar.js · Compras con SALDO de CiberStore (Pase Booyah, Cajas y Fragmentos). TODO se valida en el servidor.
//
// CLIENTE (cada llamada lleva {username, hash}, igual que api/perfil.js y api/recargas.js; solo toca SU cuenta):
//   catalogo                      → productos activos con su precio REAL (de la tabla catalogo_checkout) + mi saldo actual
//   pagar {items:[{clave,ff_id}], idem}
//                                 → cobra el total calculado aquí (nunca el que mande el navegador), en una transacción SQL
//   entregar {orden_id}           → entrega AUTOMÁTICA (Central One) de UNA unidad pendiente; el navegador la repite hasta terminar
//   refrescar {orden_id}          → vuelve a preguntar al proveedor por las unidades "en proceso"
//   mis_ordenes {offset, limit}   → mis compras con el estado real de cada unidad (+ cuáles faltan por entregar)
// ADMINISTRADOR (llevan {token} de la sesión del panel):
//   admin_ordenes {estado, limit} → compras con saldo (usuario, producto, cantidad, IDs, total, método, ID de transacción, estado)
//   admin_item {item_id, accion:'reembolsar'|'entregada'}  → resolver una unidad que quedó "en verificación"
//
// El saldo SOLO lo mueven las funciones SQL de checkout_saldo.sql (bloqueo de fila + idempotencia): no hay doble cobro,
// no hay saldo negativo y un reembolso se hace una sola vez por unidad.
// Variables: SUPABASE_URL · SUPABASE_SERVICE_ROLE_KEY · CO_API_KEY (entrega automática) · ADMIN_* · (opcional) TG_BOT_TOKEN + TG_CHAT_ID
// ═════════════════════════════════════════════════════════════════
'use strict';
const BQ = require('./_bloqueo.js');
const crypto = require('crypto');
const CRED = require('./_cred.js');   // huella de contraseña (privada tras seguridad_paso2.sql)
const S = require('./_sesion.js');
const AL = require('./_alerta.js');
const E = require('./_estado.js');
const LK = require('./_likes.js');   // Likes automáticos (llave: LIKES_API_KEY)
const LJ = require('./_lojaff.js');   // Lojaff: envío automático del Pase Booyah
const P2 = require('./_pase2.js');    // Proveedor 2 (respaldo) del Pase Booyah: si el primero falla definitivamente, el pedido se manda por aquí
const AV1 = require('./_api_v1.js');   // API de revendedores (/api/v1/*)
const CRAFT = require('./_craft.js');   // Craftland · Nick color (llave: CRAFT_API_KEY)
const HZ = require('./_hexz.js');
const PA = require('./_provadm.js');   // panel admin: saldo, catálogo y pases de Hexz, Central One y Lojaff (solo lectura)   // Servidor 2 (Hexz, vía el puente) de Pase Booyah, Cajas y Fragmentos

function enviar(res, body, status){ res.statusCode = status || 200; res.setHeader('Content-Type', 'application/json; charset=utf-8'); res.setHeader('Cache-Control', 'no-store'); res.end(JSON.stringify(body)); }
function ipDe(req){ return String((req.headers['x-forwarded-for'] || (req.socket && req.socket.remoteAddress) || 'x')).split(',')[0].trim(); }
const cfg = () => ({ url: String((process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.VITE_SUPABASE_URL) || '').replace(/\/+$/, ''), key: (process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_SERVICE_ROLE || process.env.SUPABASE_SECRET_KEY || process.env.SERVICE_ROLE_KEY) });
const sha = s => crypto.createHash('sha256').update(String(s)).digest();
const iguales = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));
const J = o => JSON.stringify(o);
const cubos = new Map();
// ── Cuenta admin de la tienda (sin límites, saldo ilimitado, sí sale en rankings). Varias separadas por coma en Vercel: TIENDA_ADMIN_USER ──
// Cuentas internas: sin límites de compras, sí salen en rankings y lo que compran NO cuenta como venta en Ganancias
const ADM_TIENDA = () => String(process.env.TIENDA_ADMIN_USER || 'ciber,cibeer,ciberpy2').toLowerCase().split(',').map(x => x.trim()).filter(Boolean);
const esAdmT = u => !!u && ADM_TIENDA().includes(String(u).toLowerCase());
// Solo estas tienen saldo que se rellena solo (la cuenta para comprar; la del admin "Ciber" NO): TIENDA_SALDO_USER en Vercel
const SALDO_AUTO = () => String(process.env.TIENDA_SALDO_USER || 'cibeer,ciberpy2').toLowerCase().split(',').map(x => x.trim()).filter(Boolean);
const esSaldoAuto = u => !!u && SALDO_AUTO().includes(String(u).toLowerCase());
const ADM_UIDS = (global.__admUids || (global.__admUids = new Set()));
const ADM_SALDO_MIN = 50000, ADM_SALDO = 100000;   // si baja de 50 mil se rellena solo a 100 mil (no hay que recargar)
function limite(clave, max, ms){
  if(ADM_UIDS.size){ for(const id of ADM_UIDS) if(clave.endsWith('|' + id) || clave.includes('|' + id + '|')) return false; }
  const t = Date.now(), l = (cubos.get(clave) || []).filter(x => t - x < ms);
  if(l.length >= max){ cubos.set(clave, l); return true; }
  l.push(t); cubos.set(clave, l); if(cubos.size > 5000) cubos.clear(); return false;
}
async function db(path, opts){
  const c = cfg(), ctrl = new AbortController(), t = setTimeout(() => ctrl.abort(), 15000);
  try{
    const r = await fetch(c.url + path, Object.assign({ signal: ctrl.signal }, opts, { headers: Object.assign({ apikey: c.key, Authorization: 'Bearer ' + c.key, 'Content-Type': 'application/json' }, (opts && opts.headers) || {}) }));
    let j = null; try{ j = await r.json(); }catch(e){}
    return { status: r.status, json: j, headers: r.headers };
  } finally { clearTimeout(t); }
}
const rest = (path, opts) => db('/rest/v1/' + path, opts);
const rpc = (fn, args) => db('/rest/v1/rpc/' + fn, { method: 'POST', body: J(args) });
const dinero = n => '$' + Number(n).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' MXN';
const esc = s => String(s == null ? '' : s).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const msgErr = r => String((r && r.json && (r.json.message || r.json.error || r.json.hint)) || '');

// Ganancia de una unidad: venta en MXN vs costo del proveedor en USD (tipo de cambio CO_TC, el mismo de la protección de margen)
const TC_GAN = Number(process.env.CO_TC || 19.5);
function gananciaTxt(ventaMxn, costoUsd){
  const v = Number(ventaMxn), c = parseFloat(costoUsd);
  if(!(v > 0) || !(c > 0)) return '';
  const g = v - c * TC_GAN, pct = (c * TC_GAN) > 0 ? g / (c * TC_GAN) * 100 : 0;
  return '\n──────────\n💰 Venta: ' + dinero(v) + '\n🏭 Proveedor: US$ ' + c.toFixed(4) + ' (≈ ' + dinero(c * TC_GAN) + ')\n'
    + (g < 0 ? '🔻 <b>PÉRDIDA: ' : g === 0 ? '⚠️ <b>Sin ganancia: ' : '✅ Ganancia: ') + dinero(g) + (g <= 0 ? '</b>' : '') + ' (' + pct.toFixed(1) + ' %)';
}
async function telegram(texto){
  const t = (process.env.TG_BOT_TOKEN || process.env.TG_TOKEN || process.env.BOT_TOKEN), ch = (process.env.TG_CHAT_ID || process.env.TG_CHAT || process.env.TG_ID); if(!t || !ch) return;
  try{ const ctrl = new AbortController(), x = setTimeout(() => ctrl.abort(), 5000);
    await fetch('https://api.telegram.org/bot' + t + '/sendMessage', { method: 'POST', signal: ctrl.signal, headers: { 'Content-Type': 'application/json' }, body: J({ chat_id: ch, text: texto, parse_mode: 'HTML' }) });
    clearTimeout(x); }catch(e){}
}
async function aviso(uid, titulo, cuerpo){ try{ await rest('notificaciones_cuenta', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: J({ user_id: String(uid), tipo: 'compra', titulo, cuerpo }) }); }catch(e){} }

// Errores de la función SQL → mensajes para el cliente
function errorSql(msg){
  let m;
  if((m = /saldo_insuficiente:([0-9.]+):([0-9.]+)/.exec(msg))) return { code: 'saldo_insuficiente', saldo: Number(m[1]), total: Number(m[2]), message: 'Saldo insuficiente. Necesitas ' + dinero(m[2]) + ' y tienes ' + dinero(m[1]) + '.' };
  if(/producto_no_disponible/.test(msg)) return { code: 'producto', message: 'Uno de los productos ya no está disponible.' };
  if(/id_invalido/.test(msg)) return { code: 'id', message: 'Revisa los IDs de Free Fire (solo números, de 5 a 15 dígitos).' };
  if(/maximo_automaticas/.test(msg)) return { code: 'maximo', message: 'Máximo 5 paquetes de entrega automática por pedido. Haz otro pedido para el resto.' };
  if(/cantidad_maxima/.test(msg)) return { code: 'maximo', message: 'Superaste la cantidad máxima por pedido de ese producto.' };
  if(/ordenes_saldo_items_d50_uni/.test(msg)) return { code: 'd50_ya', message: 'Ya hay un pedido de ese paquete al 50% para ese ID. Cada paquete se usa una sola vez por cuenta.' };
  if(/cantidad_invalida/.test(msg)) return { code: 'cantidad', message: 'La cantidad debe ser de 1 a 2,000 likes.' };
  if(/cuenta_suspendida/.test(msg)) return { code: 'suspendida', message: 'Tu cuenta está suspendida. Contacta a soporte.' };
  if(/idem_ajena|idem_invalida|items_invalidos/.test(msg)) return { code: 'solicitud', message: 'Solicitud inválida. Recarga la página e inténtalo de nuevo.' };
  return null;
}

// Estado que ve el cliente de cada unidad (las manuales dependen del estado del pedido que mueve el administrador)
const PED = { pendiente: 'recibido', procesando: 'preparando', enviado: 'en_proceso', completado: 'entregado', rechazado: 'error' };
function faseItem(i, ped){
  if(i.estado === 'reembolsada') return 'reembolsado';
  if(i.entrega === 'manual') return (ped && PED[ped.estado]) || 'recibido';
  return ({ pendiente: 'recibido', procesando: 'preparando', enviada: 'en_proceso', completada: 'entregado', verificar: 'verificar' })[i.estado] || 'recibido';
}
function armar(o, items, peds, adm){
  const its = items.filter(i => i.orden_id === o.id).map(i => {
    const p = i.pedido_id ? peds[String(i.pedido_id)] : null;
    return { id: i.id, clave: i.clave, nombre: i.nombre, grupo: i.grupo, img: i.img, entrega: i.entrega, precio: Number(i.precio), ff_id: i.ff_id, estado: i.estado, fase: faseItem(i, p), error: adm ? (i.error || null) : paraCliente(i.error), actualizada: i.actualizada, ref: i.ref_rbx || (i.grupo === 'craftland' && i.proveedor && /^CL-/.test(String(i.proveedor.order_id || '')) ? String(i.proveedor.order_id) : null) || null, codigos: (i.grupo === 'robux' && i.proveedor && Array.isArray(i.proveedor.codigos) && i.proveedor.codigos.length) ? i.proveedor.codigos : null };
  });
  const act = its.filter(i => i.fase !== 'reembolsado'), ent = act.filter(i => i.fase === 'entregado').length;
  let fase = 'recibido';
  if(!act.length) fase = 'reembolsado';
  else if(act.some(i => i.fase === 'verificar' || i.fase === 'error')) fase = 'error';
  else if(ent === act.length) fase = 'completado';
  else if(ent > 0) fase = 'parcial';
  else if(act.some(i => i.fase === 'en_proceso' || i.fase === 'preparando')) fase = 'en_proceso';
  return { id: o.id, codigo: 'OS' + o.id, total: Number(o.total), metodo: o.metodo, estado: o.estado, fase, creada: o.creada, actualizada: o.actualizada, saldo_despues: o.saldo_despues == null ? null : Number(o.saldo_despues),
    unidades: its.length, entregadas: ent, pendientes: act.length - ent, reembolsadas: its.length - act.length, por_entregar: its.filter(i => i.entrega === 'auto' && (i.estado === 'pendiente' || i.estado === 'procesando')).length, items: its };
}
// ── Productos AGOTADOS por falla del proveedor: si al entregar el proveedor dice que no hay stock (o Lojaff manda error), la tienda deja de vender ese producto
//    hasta que pase la ventana de reintento (AGOTADO_MIN, 10 min por defecto: entonces se deja pasar UNA compra de prueba; si falla, se bloquea otros 10 min) o el admin lo reabra.
//    Se guarda en estado_config (clave "agotado:<srv>") para que valga en todas las instancias; si esa tabla no existe, queda en memoria. ──
const AGOTADO_MS = Math.max(1, Number(process.env.AGOTADO_MIN) || 3) * 60000;
const RX_SINSTOCK = /stock|agotad|out of|sold out|unavailable|no disponible|existencia|inventory/i;
// El bloqueo se DEDUCE de la base de datos (últimas unidades de cada producto automático), así vale en todas las instancias de Vercel aunque no exista la tabla estado_config.
const RX_FALLA = /stock|agotad|out of|sold out|unavailable|no disponible|existencia|inventory|HTTP 5\d\d|bad gateway|inesperada|contactar|no respond|timeout|tiempo agotado|cortó/i;
// ── Lo que ve el CLIENTE nunca nombra a los proveedores ni da detalles técnicos: cualquier falla del proveedor se muestra como "sin stock por este momento". El admin sí ve el texto real. ──
const RX_PROV = /loja\s?ff|central\s?one|centralone|volsever|autolikes\w*|likes?\s?api|recargas\s?am[eé]rica|proveedor/i;
function paraCliente(msg){
  if(msg == null || msg === '') return null;
  const t = String(msg);
  if(RX_FALLA.test(t) || RX_PROV.test(t)) return 'Sin stock por este momento. Intenta más tarde.';
  return t.replace(/\(?\s*HTTP\s*\d+\s*\)?/gi, '').replace(/\s*\(reembolsada por [^)]*\)/gi, '').trim() || 'Sin stock por este momento. Intenta más tarde.';
}
async function agotadoMapa(forzar){
  const mem = global.__agot = global.__agot || { t: 0, v: {} };
  if(!forzar && Date.now() - mem.t < 8000) return mem.v;
  const v = {};
  try{
    const [r, rb, ri] = await Promise.all([
      rest('estado_config?clave=like.agotado:*&select=clave,valor').catch(() => ({ status: 500 })),
      rest('estado_config?clave=like.reabierto:*&select=clave,valor').catch(() => ({ status: 500 })),
      process.env.AGOTADO_DERIVAR === '0' ? Promise.resolve({ status: 500 }) : rest('ordenes_saldo_items?entrega=eq.auto&actualizada=gte.' + encodeURIComponent(new Date(Date.now() - AGOTADO_MS).toISOString()) + '&order=actualizada.desc&limit=120&select=id,srv,estado,error,actualizada').catch(() => ({ status: 500 }))
    ]);
    const reab = Object.assign({}, mem.reab || {});
    if(rb.status < 400 && Array.isArray(rb.json)) rb.json.forEach(x => { const t = Number(x.valor); if(t) reab[String(x.clave).slice(10)] = Math.max(reab[String(x.clave).slice(10)] || 0, t); });
    if(r.status < 400 && Array.isArray(r.json)) r.json.forEach(x => { try{ const o = JSON.parse(x.valor); if(o && o.hasta) v[String(x.clave).slice(8)] = o; }catch(e){} });
    Object.keys(mem.loc || {}).forEach(k => { if(!v[k]) v[k] = mem.loc[k]; });
    if(ri.status < 400 && Array.isArray(ri.json)){
      const visto = {};
      ri.json.forEach(x => {   // la más reciente de cada producto decide: si fue falla del proveedor → bloqueado; si se entregó → abierto
        if(!x.srv || visto[x.srv]) return; visto[x.srv] = 1;
        const t = Date.parse(x.actualizada) || 0;
        if(t <= (reab[x.srv] || 0)) return;
        if(['reembolsada', 'rechazada', 'verificar'].indexOf(x.estado) >= 0 && RX_FALLA.test(String(x.error || ''))) v[x.srv] = { hasta: t + AGOTADO_MS, t: t, motivo: String(x.error || '').slice(0, 160), auto: true };
        else if(x.estado === 'completada' || x.estado === 'enviada') delete v[x.srv];
      });
    }
    Object.keys(v).forEach(k => { if(v[k].t && v[k].t <= (reab[k] || 0)) delete v[k]; });
  }catch(e){}
  mem.v = v; mem.t = Date.now(); return v;
}
async function agotadoMarcar(srv, motivo){
  if(!srv) return; const mem = global.__agot = global.__agot || { t: 0, v: {} }, o = { hasta: Date.now() + AGOTADO_MS, t: Date.now(), motivo: String(motivo || '').slice(0, 160) };
  mem.loc = mem.loc || {}; mem.loc[srv] = o; mem.v = Object.assign({}, mem.v, { [srv]: o });
  try{ await rest('estado_config?on_conflict=clave', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: J([{ clave: 'agotado:' + srv, valor: J(o), actualizada: new Date().toISOString() }]) }); }catch(e){}
}
async function agotadoQuitar(srv){
  const mem = global.__agot = global.__agot || { t: 0, v: {} }; if(mem.loc) delete mem.loc[srv]; if(mem.v) delete mem.v[srv];
  mem.reab = mem.reab || {}; mem.reab[srv] = Date.now();
  try{ await rest('estado_config?on_conflict=clave', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: J([{ clave: 'reabierto:' + srv, valor: String(Date.now()), actualizada: new Date().toISOString() }]) }); }catch(e){}
  try{ await rest('estado_config?clave=eq.' + encodeURIComponent('agotado:' + srv), { method: 'DELETE', headers: { Prefer: 'return=minimal' } }); }catch(e){}
  mem.t = 0;
}
const agotadoVigente = (m, srv) => !!(srv && m && m[srv] && m[srv].hasta > Date.now());
// srv de un producto del catálogo: los del Servidor 2 (hz_*) usan su clave como srv
const srvDe = x => (x && (x.srv || (HZ.esHz(x.clave) ? x.clave : null))) || null;
// clave del catálogo → true, para los productos cuyo proveedor está marcado sin stock
async function agotadoClaves(){
  const m = await agotadoMapa(); if(!Object.keys(m).some(k => agotadoVigente(m, k))) return {};
  const kc = await leerCatalogo().catch(() => ({ productos: [] })), o = {};
  (kc.productos || []).forEach(x => { if(agotadoVigente(m, srvDe(x))) o[x.clave] = true; });
  return o;
}
// Perfil de Free Fire con foto (avatar y banner), nick, nivel, likes, región y clan: de los verificadores de likes (no cobran)
async function ffPerfilDe(id){
  let j2 = null;
  for(const pv of [LK.lunexis, LK.likesystem]){ if(!pv.configurado()) continue; const x = await pv.jugador(id).catch(() => ({ ok: false, code: 'proveedor', message: 'No se pudo consultar el ID.' })); if(x.ok || x.code === 'NOT_FOUND'){ j2 = x; break; } j2 = j2 || x; }
  if(!j2) return { ok: false, code: 'sin_proveedor', message: 'Verificador no disponible.' };
  if(!j2.ok) return j2;
  const pf2 = Object.assign({ ff_id: id, nick: j2.nick, region: j2.region, likes: j2.likes }, j2.perfil || {});
  // El proveedor suele dar solo el ID del avatar (headPic) y del banner: la imagen sale de una plantilla de iconos ({id}). Cámbiala con FF_ICON_URL en Vercel ('' = sin foto).
  const plantilla = process.env.FF_ICON_URL !== undefined ? process.env.FF_ICON_URL : 'https://cdn.jsdelivr.net/gh/ShahGCreator/icon@main/PNG/{id}.png', okP = /^https:\/\/[^\s"'<>]+\{id\}[^\s"'<>]*$/.test(plantilla);
  if(!pf2.avatar && pf2.avatar_id && okP) pf2.avatar = plantilla.replace('{id}', pf2.avatar_id);
  if(!pf2.banner && pf2.banner_id && okP) pf2.banner = plantilla.replace('{id}', pf2.banner_id);
  return { ok: true, perfil: pf2 };
}
const conTope = (pr, ms) => Promise.race([pr, new Promise(r => setTimeout(() => r(null), ms))]);
// Verificador alterno de ID para Craftland (usa el del Servidor 1, gratis): { existe:true, nombre } · { existe:false } · null si tampoco responde
async function clVerificarAlt(id){
  const sk = await HZ.stock(false).catch(() => null); if(!sk || !sk.ok) return null;
  const it = ['pase', 'caja', 'fragmento'].map(t => sk[t]).find(x => x && x.ok && x.id); if(!it) return null;
  const v = await HZ.validar(it.id, id).catch(() => null); if(!v) return null;
  if(v.valido) return { existe: true, nombre: v.nombre || '' };
  if(v.motivo === 'player_not_found' || v.motivo === 'invalid_format') return { existe: false };
  return { existe: true, nombre: v.nombre || '' };   // otra región u otro motivo: la cuenta sí existe
}
// Ranking por categoría desde las órdenes con saldo: cuenta unidades entregadas (cajas/fragmentos/tokens por nombre del paquete; Craftland por pedido y seguidores)
function rkDesde(per){
  const mx = new Date(Date.now() - 6 * 3600000); let d;
  if(per === 'dia') d = Date.UTC(mx.getUTCFullYear(), mx.getUTCMonth(), mx.getUTCDate());
  else if(per === 'semana') d = Date.UTC(mx.getUTCFullYear(), mx.getUTCMonth(), mx.getUTCDate()) - ((mx.getUTCDay() + 6) % 7) * 86400000;
  else if(per === 'mes') d = Date.UTC(mx.getUTCFullYear(), mx.getUTCMonth(), 1);
  else return null;
  return new Date(d + 6 * 3600000).toISOString();
}
async function rankingCat(cat, per){
  const grupos = cat === 'craftland' ? 'craftland' : 'caja,fragmento', estados = cat === 'craftland' ? 'completada,enviada' : 'completada';
  const its = [];
  for(let off = 0; off < 30000; off += 1000){
    const r = await rest('ordenes_saldo_items?grupo=in.(' + grupos + ')&estado=in.(' + estados + ')&select=orden_id,clave,nombre,grupo&order=id.desc&limit=1000&offset=' + off);
    if(r.status >= 400 || !Array.isArray(r.json)) return { ok: false, code: 'db', message: 'Ranking no disponible por ahora.' };
    its.push(...r.json); if(r.json.length < 1000) break;
  }
  const oids = Array.from(new Set(its.map(i => i.orden_id))), ord = {}, desde = rkDesde(per);
  for(let i = 0; i < oids.length; i += 150){
    const r = await rest('ordenes_saldo?id=in.(' + oids.slice(i, i + 150).join(',') + ')' + (desde ? '&creada=gte.' + encodeURIComponent(desde) : '') + '&select=id,user_id');
    (Array.isArray(r.json) ? r.json : []).forEach(o => { ord[o.id] = String(o.user_id); });
  }
  const agg = {};
  its.forEach(i => {
    const u = ord[i.orden_id]; if(!u) return;
    const a = agg[u] || (agg[u] = { cajas: 0, fragmentos: 0, pedidos: 0, seguidores: 0 });
    if(cat === 'craftland'){ const n = CRAFT.nivelDe(i.clave); a.pedidos++; a.seguidores += n === 6 ? 0 : n * 1000; return; }
    const m = /(\d[\d.,]*)\s*(caja|fragmento|token)/i.exec(String(i.nombre || '')), q = m ? Number(m[1].replace(/[.,]/g, '')) || 1 : 1;
    if(i.grupo === 'caja') a.cajas += q; else a.fragmentos += q;
  });
  const ids = Object.keys(agg), nom = {};
  for(let i = 0; i < ids.length; i += 150){
    const r = await rest('profiles?id=in.(' + ids.slice(i, i + 150).map(encodeURIComponent).join(',') + ')&select=id,username');
    (Array.isArray(r.json) ? r.json : []).forEach(p => { nom[String(p.id)] = p.username; });
  }
  const filas = ids.filter(u => nom[u]).map(u => Object.assign({ username: nom[u] }, agg[u]))
    .sort((x, y) => cat === 'craftland' ? (y.pedidos - x.pedidos || y.seguidores - x.seguidores) : ((y.cajas + y.fragmentos) - (x.cajas + x.fragmentos)))
    .slice(0, 10).map(f => cat === 'craftland' ? { username: f.username, pedidos: f.pedidos, seguidores: f.seguidores } : { username: f.username, cajas: f.cajas, fragmentos: f.fragmentos });
  return { ok: true, cat, periodo: per, filas };
}
async function cargarOrdenes(filtro, extra){
  const r = await rest('ordenes_saldo?' + filtro + '&order=id.desc' + (extra || ''));
  if(r.status >= 400) return { error: true, status: r.status };
  const os = Array.isArray(r.json) ? r.json : [];
  if(!os.length) return { os: [], items: [], peds: {} };
  const ids = os.map(o => o.id).join(',');
  const ri = await rest('ordenes_saldo_items?orden_id=in.(' + ids + ')&order=id.asc&limit=2000'); const items = Array.isArray(ri.json) ? ri.json : [];
  const pids = Array.from(new Set(items.filter(i => i.pedido_id).map(i => String(i.pedido_id)))).filter(x => /^[0-9a-zA-Z-]{1,64}$/.test(x)), peds = {};
  if(pids.length){ const rp = await rest('pedidos?id=in.(' + pids.join(',') + ')&select=id,estado&limit=2000'); (Array.isArray(rp.json) ? rp.json : []).forEach(p => { peds[String(p.id)] = p; }); }
  if(items.some(i => i.grupo === 'robux')){   // referencia por venta de Robux: CS-RBX-001, 002… (por orden de compra)
    const rk = await rest('ordenes_saldo_items?grupo=eq.robux&select=id&order=id.asc&limit=20000'), pos = {};
    (Array.isArray(rk.json) ? rk.json : []).forEach((x, n) => { pos[x.id] = n + 1; });
    items.forEach(i => { if(i.grupo === 'robux' && pos[i.id]) i.ref_rbx = 'CS-RBX-' + String(pos[i.id]).padStart(3, '0'); });
  }
  return { os, items, peds };
}
async function refRbx(itemId){
  try{ const rk = await rest('ordenes_saldo_items?grupo=eq.robux&id=lte.' + Number(itemId) + '&select=id&limit=20000'); const n = Array.isArray(rk.json) ? rk.json.length : 0; return n ? 'CS-RBX-' + String(n).padStart(3, '0') : ''; }catch(e){ return ''; }
}
const snapshot = async id => { const x = await cargarOrdenes('id=eq.' + Number(id)); return x.error || !x.os.length ? null : armar(x.os[0], x.items, x.peds); };

// Llama a la entrega automática (api/recarga.js) EN el servidor: la llave de Central One nunca sale de ahí
// ── Pase Booyah con DOS proveedores: se intenta el primero y, si falla DEFINITIVAMENTE (sin stock, caído, rechazo claro: el proveedor asegura que no envió nada), se intenta el otro.
//    Si la respuesta es dudosa (sin respuesta / tiempo agotado) NUNCA se pasa al otro: el pase pudo salir y se duplicaría → queda "verificar" a mano.
//    PASE_PRIMARIO=respaldo cambia el orden (por defecto Lojaff primero). Solo se bloquea la venta si AMBOS están sin stock. ──
async function paseEnviar(body){
  const orden = String(process.env.PASE_PRIMARIO || '').toLowerCase() === 'respaldo' ? [['respaldo', P2], ['principal', LJ]] : [['principal', LJ], ['respaldo', P2]];
  const err = n => ({ success: false, code: 'PROVIDER_ERROR', error: 'Error al contactar al proveedor ' + n });
  const r1 = await orden[0][1].proxy(body).catch(() => err(orden[0][0]));
  if(r1.success || r1.code === 'PROVIDER_ERROR') return r1;
  if(!(orden[1][1] === P2 ? P2.configurado() : !!process.env.LOJAFF_API_KEY)) return r1;
  const r2 = await orden[1][1].proxy(body).catch(() => err(orden[1][0]));
  if(r2.success) return Object.assign({}, r2, { respaldo: true, p1: r1 });
  if(r2.code === 'PROVIDER_ERROR') return { success: false, code: 'PROVIDER_ERROR', error: 'El primer proveedor falló (' + String(r1.error || '').slice(0, 80) + ') y el segundo no respondió: puede haberse enviado, revisa antes de repetir', p1: r1 };
  if(r1.code === 'ENDPOINT_DISABLED') return Object.assign({}, r2, { p1: r1 });
  if(r2.code === 'ENDPOINT_DISABLED') return Object.assign({}, r1, { p1: r1 });
  const s1 = !!r1.sin_stock, s2 = !!r2.sin_stock;
  if(s1 && s2) return { success: false, code: 'PURCHASE_FAILED', sin_stock: true, http: r1.http, error: 'SIN STOCK en AMBOS proveedores: ' + String(r1.error || '').slice(0, 90) + ' · ' + String(r2.error || '').slice(0, 90), detalle: (String(r1.detalle || '') + ' | ' + String(r2.detalle || '')).slice(0, 200), p1: r1 };
  const q = s1 ? r2 : (s2 ? r1 : r1);   // si solo uno está sin stock, el error es del pedido (ID, etc.): se muestra ese
  return Object.assign({}, q, { sin_stock: false, p1: r1 });
}
// Stock combinado de pases (suma de los dos proveedores). unidades=null cuando alguno que sí responde no dice cuántos tiene (entonces no se limita la compra).
async function paseStock(directo){
  const t0 = Date.now();
  const [a, b] = await Promise.all([
    (directo && process.env.LOJAFF_API_KEY ? LJ.saldoDirecto() : LJ.saldo()).catch(() => ({ ok: false, code: 'proveedor' })),
    P2.saldo().catch(() => ({ ok: false, code: 'proveedor' }))
  ]);
  const base = a.ok ? a : (b.ok ? b : a);
  if(!a.ok && !b.ok) return Object.assign({}, a.code === 'sin_configurar' && b.code === 'sin_configurar' ? a : { ok: false, code: 'proveedor' }, { ms: Date.now() - t0, a, b });
  const ua = a.ok ? a.unidades : 0, ub = b.ok ? b.unidades : 0;
  return { ok: true, unidades: (ua == null || ub == null) ? null : ua + ub, visibles: (a.ok && ua != null ? ua : 0) + (b.ok && ub != null ? ub : 0), precio: a.ok ? a.precio : null, saldo: a.ok ? a.saldo : null, a, b, ms: Date.now() - t0 };
}
function llamarProveedor(body, req){
  // Servidor 2 (Hexz vía puente): productos hz_*, pedidos HZ-<ref>
  if(body && (HZ.esHz(body.producto) || /^HZ-/.test(String(body.order_id || '')))) return (async () => { if(!(global.__hzReservaT && Date.now() - global.__hzReservaT < 60000)) await hzCfg().catch(() => {}); return HZ.proxy(body); })();
  // Lojaff (Pase Booyah): su producto es lj_pase; el proveedor no tiene idempotencia ni consulta de estado
  if(body && /^lj_/.test(String(body.producto || ''))) return paseEnviar(body);
  // Craftland (Lunexis) usa otro proveedor: sus productos empiezan con cl_ y sus pedidos se guardan como CL-<código>
  if(body && (body.craftland === true || /^cl_/.test(String(body.producto || '')) || (body.action === 'estado' && /^CL-/.test(String(body.order_id || ''))))) return CRAFT.proxy(body).catch(() => ({ success: false, code: 'PROVIDER_ERROR', error: 'Error al contactar al proveedor' })).then(r => { if(r && r.alerta) AL.avisarFalla('craft', '🔴 CRAFTLAND: ' + r.alerta, 'El proveedor de Nick color (Craftland) ' + r.alerta + '. Revisa CRAFT_API_KEY en Vercel o el saldo en el panel del proveedor. Mientras tanto nadie puede comprar Nick color.', 30 * 60000).catch(() => {}); return r; });
  return new Promise(resolve => {
    let h; try{ h = require('./recarga.js'); }catch(e){ return resolve({ success: false, code: 'ENDPOINT_DISABLED', error: 'Recargas automáticas no disponibles' }); }
    const r2 = { statusCode: 200, setHeader(){}, end(t){ try{ resolve(JSON.parse(t)); }catch(e){ resolve({ success: false, code: 'PROVIDER_ERROR', error: 'Respuesta inválida' }); } } };
    Promise.resolve(h({ method: 'POST', body, headers: { 'x-cs-build': '0000000000', 'x-forwarded-for': ipDe(req) }, socket: req.socket }, r2)).catch(() => resolve({ success: false, code: 'PROVIDER_ERROR', error: 'Error al contactar al proveedor' }));
  });
}
const PEDIDO_EST = { completada: 'completado', enviada: 'procesando', verificar: 'procesando', rechazada: 'rechazado' };
async function pedidoEstado(pedidoId, estado, nota){
  if(!pedidoId) return;
  const cambios = { estado }; if(nota) cambios.nota = nota;
  try{ await rest('pedidos?id=eq.' + encodeURIComponent(pedidoId), { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: J(cambios) }); }catch(e){}
}

// Catálogo integrado (mismos productos y precios que la semilla de checkout_saldo.sql). Se usa SOLO para MOSTRAR los productos
// cuando la tabla catalogo_checkout aún no existe; el cobro siempre exige y usa la tabla real (checkout_pagar).
const CATALOGO_BASE = [
  { clave: 'pase_oferta', nombre: 'Pase Booyah', grupo: 'pase', precio: 22, mayoreo_min: null, mayoreo_precio: null, max_cant: 30, img: 'img/pase-booyah.png', detalle: 'Oferta exclusiva · entrega por regalo (hasta 1 día)', entrega: 'manual', srv: null, orden: 1 },
  { clave: 'pase', nombre: 'Pase Booyah', grupo: 'pase', precio: 23, mayoreo_min: 10, mayoreo_precio: 20, max_cant: 99, img: 'img/pase-booyah.png', detalle: 'Mayoreo: desde 10 pases a $20 c/u · entrega por regalo', entrega: 'manual', srv: null, orden: 2 },
  { clave: 'c1', nombre: 'Caja de Fragmentos Evo', grupo: 'caja', precio: 3.00, mayoreo_min: null, mayoreo_precio: null, max_cant: 5, img: 'img/caja-fragmentos.png', detalle: 'LATAM · entrega automática', entrega: 'auto', srv: 'cj1', orden: 10 },
  { clave: 'c5', nombre: '5 Cajas de Fragmentos Evo', grupo: 'caja', precio: 14.98, mayoreo_min: null, mayoreo_precio: null, max_cant: 5, img: 'img/caja-fragmentos.png', detalle: 'LATAM · entrega automática', entrega: 'auto', srv: 'cj5', orden: 11 },
  { clave: 'c10', nombre: '10 Cajas de Fragmentos Evo', grupo: 'caja', precio: 29.96, mayoreo_min: null, mayoreo_precio: null, max_cant: 5, img: 'img/caja-fragmentos.png', detalle: 'LATAM · entrega automática', entrega: 'auto', srv: 'cj10', orden: 12 },
  { clave: 'c50', nombre: '50 Cajas de Fragmentos Evo', grupo: 'caja', precio: 149.76, mayoreo_min: null, mayoreo_precio: null, max_cant: 5, img: 'img/caja-fragmentos.png', detalle: 'LATAM · entrega automática', entrega: 'auto', srv: 'cj50', orden: 13 },
  { clave: 'f10', nombre: '10 Fragmentos de arma Evo', grupo: 'fragmento', precio: 7.10, mayoreo_min: null, mayoreo_precio: null, max_cant: 5, img: 'img/fragmento-universal.png', detalle: 'LATAM · entrega automática', entrega: 'auto', srv: 'fa10', orden: 20 },
  { clave: 'f50', nombre: '50 Fragmentos de arma Evo', grupo: 'fragmento', precio: 35.50, mayoreo_min: null, mayoreo_precio: null, max_cant: 5, img: 'img/fragmento-universal.png', detalle: 'LATAM · entrega automática', entrega: 'auto', srv: 'fa50', orden: 21 },
  { clave: 'f100', nombre: '100 Fragmentos de arma Evo', grupo: 'fragmento', precio: 71.00, mayoreo_min: null, mayoreo_precio: null, max_cant: 5, img: 'img/fragmento-universal.png', detalle: 'LATAM · entrega automática', entrega: 'auto', srv: 'fa100', orden: 22 },
  { clave: 'f500', nombre: '500 Fragmentos de arma Evo', grupo: 'fragmento', precio: 355.00, mayoreo_min: null, mayoreo_precio: null, max_cant: 5, img: 'img/fragmento-universal.png', detalle: 'LATAM · entrega automática', entrega: 'auto', srv: 'fa500', orden: 23 }
];

function rolLlave(){ const k = String(cfg().key || ''); try{ return JSON.parse(Buffer.from(k.split('.')[1], 'base64').toString()).role || '?'; }catch(e){ return k.indexOf('sb_secret') === 0 ? 'secret' : (k.indexOf('sb_publishable') === 0 ? 'publishable(anon)' : '?'); } }
const hostBd = () => { try{ return new URL(cfg().url).host; }catch(e){ return '?'; } };
const COLS_CAT = 'clave,nombre,grupo,precio,mayoreo_min,mayoreo_precio,max_cant,img,detalle,entrega';
// Lee el catálogo real. Si la tabla existe pero está vacía, la llena con los productos integrados (una sola vez, sin pisar nada).
// ── Servidor 2 (Hexz): configuración de precios (+% sobre el precio de distribuidor) y sincronización con la tabla catalogo_checkout ──
//    Se guarda en estado_config (clave "hexz_cfg"): { markup: 10, auto: true, t: última sincronización }
// ── MÓDULOS de la tienda (se prenden/apagan desde el panel admin → Módulos). Por defecto, lo que no se usa queda apagado. ──
const MODS_DEF = { catalogo: false, craftland: false, likes: false, likescred: false, roblox: false, rank_productos: false, co_regalos: false, lj_regalos: false, hz_preventa: true, d50: 'mantenimiento' };
function modsLimpios(v){
  const o = Object.assign({}, MODS_DEF);
  if(v && typeof v === 'object') Object.keys(MODS_DEF).forEach(k => {
    if(k === 'd50'){ if(['on', 'mantenimiento', 'off'].indexOf(v[k]) >= 0) o[k] = v[k]; }
    else if(typeof v[k] === 'boolean') o[k] = v[k];
  });
  return o;
}
async function modsLeer(forzar){
  if(!forzar && global.__mods && Date.now() - global.__mods.t < 60000) return global.__mods.v;
  let v = null;
  try{ const r = await rest('estado_config?clave=eq.modulos&select=valor'); if(Array.isArray(r.json) && r.json[0]) v = JSON.parse(r.json[0].valor); }catch(e){}
  const m = modsLimpios(v); global.__mods = { t: Date.now(), v: m }; return m;
}
// Cajas c1..c50 y fragmentos f10..f500 = Central One (Servidor 3). Solo se venden con el módulo «co_regalos» encendido.
const esCoReg = k => /^[cf]\d{1,3}$/.test(String(k || ''));
// Pase Booyah del Servidor 2 (Lojaff): solo se vende con el módulo «lj_regalos» encendido (Admin → Módulos)
const esLjReg = k => k === 'pase' || k === 'pase_oferta' || /^lj_/.test(String(k || ''));
async function hzCfg(){
  try{
    const r = await rest('estado_config?clave=eq.hexz_cfg&select=valor'); const v = Array.isArray(r.json) && r.json[0] ? JSON.parse(r.json[0].valor) : {};
    const c = { markup: isFinite(Number(v.markup)) && v.markup !== null ? Number(v.markup) : 10, auto: v.auto !== false, t: Number(v.t) || 0, pv: Number(v.pv) || 0, precios: hzPreciosDe(v.precios),
      tc_fijo: Number(v.tc_fijo) > 10 && Number(v.tc_fijo) < 40 ? Number(v.tc_fijo) : null, tca: Number(v.tca) || 0, reserva_pases: Number(v.reserva_pases) > 0 ? Math.round(Number(v.reserva_pases) * 100) / 100 : 0 };
    global.__hzReserva = c.reserva_pases; global.__hzReservaT = Date.now();
    // Tipo de cambio de cajas, fragmentos y pases: el que fijes en el panel, o el dólar del día (mercado, se revisa cada 3 h)
    const m = c.tc_fijo ? null : await tcMercado();
    const tc = c.tc_fijo || m || null; if(tc) process.env.HEXZ_TC = String(tc);
    c.tc = HZ.TC(); c.tc_fuente = c.tc_fijo ? 'fijo' : (m ? 'mercado' : 'respaldo');
    let cambio = false;
    if(c.pv < PRECIOS_VER){ c.precios = hzPreciosDe(null); c.pv = PRECIOS_VER; cambio = true; }   // precios nuevos: una sola vez
    if(Math.abs(c.tca - c.tc) >= 0.01){ c.tca = c.tc; cambio = true; }                              // el dólar cambió: se recalculan los paquetes
    if(cambio && r.status < 400 && !(global.__regT && Date.now() - global.__regT < 60000)){ global.__regT = Date.now(); await hzCfgGuardar(c).catch(() => {}); regSync(c).catch(() => {}); }
    return c;
  }
  catch(e){ return { markup: 10, auto: true, t: 0, pv: 0, precios: hzPreciosDe(null) }; }
}
const TC_ENV = process.env.HEXZ_TC || '';   // valor de Vercel (si existe): respaldo cuando no hay dólar del día
async function tcMercado(){
  const g = global.__tcm; if(g && Date.now() - g.t < 3 * 3600000) return g.v;
  let v = null;
  try{ const ctrl = new AbortController(), t = setTimeout(() => ctrl.abort(), 5000); const r = await fetch('https://open.er-api.com/v6/latest/USD', { signal: ctrl.signal }); clearTimeout(t); const j = await r.json(); const x = Number(j && j.rates && j.rates.MXN); if(x > 10 && x < 40) v = Math.round(x * 10000) / 10000; }catch(e){}
  if(v || !g) global.__tcm = { t: v ? Date.now() : Date.now() - 2.9 * 3600000, v: v || (g ? g.v : null) };
  return v || (g ? g.v : null);
}
// Precio al cliente de los productos de cajas, fragmentos y pase de TODOS los servidores = precio por unidad (USD) × cantidad × tipo de cambio.
//   Servidor 1 (hz_*) · Servidor 2: cajas c1..c50 y fragmentos f10..f500 · Servidor 3: pase (y la oferta del pase)
function regCantidad(clave, grupo){
  const k = String(clave || ''), sp = HZ.spDe(k); if(sp) return sp;
  if(grupo === 'pase' && (k === 'pase' || k === 'pase_oferta')) return ['pase', 1];
  const m = /^([cf])(\d{1,3})$/.exec(k); if(m && (grupo === 'caja' || grupo === 'fragmento')) return [grupo, Number(m[2])];
  return null;
}
// La preventa necesita su fila en el catálogo (el cobro en la base de datos la exige). Se crea sola copiando la del Pase Booyah de Hexz; no se muestra en las listas.
async function preFila(){
  if(global.__preFila && Date.now() - global.__preFila < 600000) return;
  const ya = await rest('catalogo_checkout?clave=eq.hz_pre&select=clave,activo&limit=1');
  if(Array.isArray(ya.json) && ya.json[0]){ if(ya.json[0].activo === false) await rest('catalogo_checkout?clave=eq.hz_pre', { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: J({ activo: true }) }); global.__preFila = Date.now(); return; }
  const bp = await rest('catalogo_checkout?clave=eq.hz_pase&select=' + COLS_CAT + '&limit=1');
  const base = Array.isArray(bp.json) && bp.json[0] ? bp.json[0] : { grupo: 'pase', entrega: 'auto', img: HZ_IMG.pase, orden: 900 };
  const fila = Object.assign({}, base, { clave: 'hz_pre', nombre: 'Pase Booyah · Preventa', activo: true, max_cant: 1, detalle: 'Preventa del Pase Booyah de la próxima temporada (Servidor 1)' });
  const w = await rest('catalogo_checkout', { method: 'POST', headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' }, body: J([fila]) });
  if(w.status < 400) global.__preFila = Date.now();
}
async function regSync(cfg){
  cfg = cfg || await hzCfg();
  const rr = await rest('catalogo_checkout?grupo=in.(caja,fragmento,pase)&select=clave,grupo,precio,mayoreo_min,activo');
  if(rr.status >= 400 || !Array.isArray(rr.json)) return { ok: false, code: 'db' };
  const cambios = [];
  for(const row of rr.json){
    const sp = regCantidad(row.clave, row.grupo); if(!sp) continue; const u = cfg.precios[sp[0]]; if(!(u > 0)) continue;
    const nuevo = Math.ceil(u * sp[1] * HZ.TC() * 100 - 1e-9) / 100, patch = {};
    if(Math.abs(nuevo - Number(row.precio)) >= 0.005) patch.precio = nuevo;
    if(sp[0] === 'pase' && row.mayoreo_min != null){ patch.mayoreo_min = null; patch.mayoreo_precio = null; }
    if(Object.keys(patch).length){ const w = await rest('catalogo_checkout?clave=eq.' + encodeURIComponent(row.clave), { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: J(patch) }); if(w.status < 400) cambios.push(Object.assign({ clave: row.clave, antes: Number(row.precio) }, patch)); }
  }
  try{ delete global.__cat; }catch(e){}
  return { ok: true, cambios };
}
// Precio de venta POR UNIDAD (USD) de lo que se compra con cantidad libre en el Servidor 2. null = costo del proveedor + markup %.
const HZ_PRECIO_BASE = { caja: 0.30, fragmento: 0.0959, pase: 0.90, preventa: 0.90 };   // preventa = Pase Booyah de la próxima temporada (cámbialo en el panel)
// Versión de precios: al subir esta versión, los precios guardados se reemplazan UNA vez por HZ_PRECIO_BASE (28 dic 2026: Caja 0.30 · Token 0.0959 · Pase 0.90 US$)
const PRECIOS_VER = 2;
function hzPreciosDe(v){ const o = {}; Object.keys(HZ_PRECIO_BASE).forEach(k => { const n = v && v[k] !== undefined ? (v[k] === null ? null : Number(v[k])) : HZ_PRECIO_BASE[k]; o[k] = n != null && isFinite(n) && n > 0 ? Math.round(n * 10000) / 10000 : null; }); return o; }
const HZ_NOMBRE = { caja: 'Caja EVO', fragmento: 'Token EVO (fragmentos)', pase: 'Pase Booyah', preventa: 'Pase Booyah · Preventa' }, HZ_IMG = { caja: 'img/caja-fragmentos.png', fragmento: 'img/fragmento-universal.png', pase: 'img/pase-booyah.png', preventa: 'img/pase-booyah.png' }, HZ_COD = { caja: 'caja', fragmento: 'frag', pase: 'pase', preventa: 'pre' };
// Preventa: hasta cuándo se puede reservar (10 min antes de que el proveedor cierre: SUR entrega 31 dic 9:00 p. m. y US 11:00 p. m., hora de México/Costa Rica)
const PRE_CIERRE = { SUR: process.env.HEXZ_PRE_CIERRE_SUR || '2027-01-01T02:45:00Z', US: process.env.HEXZ_PRE_CIERRE_US || '2027-01-01T04:45:00Z' };
const preAbierta = reg => Date.now() < Date.parse(PRE_CIERRE[reg === 'US' ? 'US' : 'SUR']);
// Lo que ve el cliente de cada producto del Servidor 2: precio por unidad (USD y MXN), mínimo/máximo y stock SUR / US
function hzPublico(sk, cfg){
  const out = {};
  ['caja', 'fragmento', 'pase'].forEach(t => {
    const r = sk && sk[t]; if(!r || !r.ok){ out[t] = { ok: false }; return; }
    const usd = cfg.precios[t] != null ? cfg.precios[t] : Math.ceil(Number(r.precio_usd) * (1 + cfg.markup / 100) * 10000 - 1e-6) / 10000;
    out[t] = { ok: true, nombre: HZ_NOMBRE[t], img: HZ_IMG[t], usd, mxn: Math.round(usd * HZ.TC() * 10000) / 10000, tc: HZ.TC(), min: Math.max(1, r.min || 1), max: Math.min(500, Math.max(1, r.max || 1)), sac: r.sac, us: r.us, total: r.total, disponible: !!r.disponible };
  });
  // Preventa del Pase Booyah (próxima temporada): 1 por jugador; no depende del stock del pase actual
  const pz = sk && sk.pase;
  if(pz && pz.ok && cfg.pre_on !== false && (preAbierta('SUR') || preAbierta('US'))){
    const usd = cfg.precios.preventa != null ? cfg.precios.preventa : Math.ceil(HZ.PRE_USD() * (1 + cfg.markup / 100) * 10000 - 1e-6) / 10000;
    out.preventa = { ok: true, nombre: HZ_NOMBRE.preventa, img: HZ_IMG.preventa, usd, mxn: Math.round(usd * HZ.TC() * 10000) / 10000, tc: HZ.TC(), min: 1, max: 1, sac: null, us: null, total: null, disponible: true, preventa: true, cierre_sur: PRE_CIERRE.SUR, cierre_us: PRE_CIERRE.US };
  } else out.preventa = { ok: false };
  return out;
}
async function hzCfgGuardar(c){ return rest('estado_config?on_conflict=clave', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: J([{ clave: 'hexz_cfg', valor: J(c), actualizada: new Date().toISOString() }]) }); }
const hzPub = r => (r && r.ok) ? { ok: true, total: r.total, sac: r.sac, us: r.us, disponible: !!r.disponible, max: r.max } : { ok: false };
// Pone en cada producto hz_* el precio de distribuidor × (1 + markup %) × cantidad × tipo de cambio. Si el paquete no cabe en el máximo del proveedor, lo desactiva.
async function hzSync(){
  if(!HZ.configurado()) return { ok: false, code: 'sin_configurar' };
  const cfg = await hzCfg(), sk = await HZ.stock(true); if(!sk.ok) return { ok: false, code: sk.code || 'proveedor' };
  const rr = await rest('catalogo_checkout?clave=like.hz_*&select=clave,precio,activo');
  if(rr.status >= 400 || !Array.isArray(rr.json)) return { ok: false, code: 'db', message: 'No se pudo leer el catálogo (¿corriste hexz_proveedor.sql?)' };
  const cambios = [];
  for(const row of rr.json){
    const sp = HZ.SRV[row.clave]; if(!sp) continue;
    const r = sk[sp[0]]; if(!r || !r.ok || !(r.precio_usd > 0)) continue;
    const cabe = sp[1] >= r.min && sp[1] <= r.max, u = cfg.precios[sp[0]], nuevo = u > 0 ? Math.ceil(u * sp[1] * HZ.TC() * 100 - 1e-9) / 100 : HZ.precioMxn(r.precio_usd, sp[1], cfg.markup), patch = {};
    if(cabe && Math.abs(nuevo - Number(row.precio)) >= 0.005) patch.precio = nuevo;
    if(!cabe && row.activo) patch.activo = false;
    if(Object.keys(patch).length){ const w = await rest('catalogo_checkout?clave=eq.' + encodeURIComponent(row.clave), { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: J(patch) }); if(w.status < 400) cambios.push(Object.assign({ clave: row.clave, antes: Number(row.precio) }, patch)); }
  }
  cfg.t = Date.now(); await hzCfgGuardar(cfg).catch(() => {});
  try{ delete global.__stk; }catch(e){}
  const rs = await regSync(cfg).catch(() => ({ ok: false }));
  return { ok: true, cambios: cambios.concat(rs.cambios || []), markup: cfg.markup };
}
async function leerCatalogo(){
  let r = await rest('catalogo_checkout?activo=eq.true&order=orden.asc&select=' + COLS_CAT);
  if(r.status < 400 && Array.isArray(r.json) && !r.json.length){
    await rest('catalogo_checkout', { method: 'POST', headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' }, body: J(CATALOGO_BASE) });
    r = await rest('catalogo_checkout?activo=eq.true&order=orden.asc&select=' + COLS_CAT);
  }
  if(r.status >= 400 || !Array.isArray(r.json) || !r.json.length){
    let rol = '?'; try{ rol = JSON.parse(Buffer.from(String(cfg().key).split('.')[1], 'base64').toString()).role || '?'; }catch(e){ rol = String(cfg().key).slice(0, 10).indexOf('sb_secret') === 0 ? 'secret' : (String(cfg().key).slice(0, 15).indexOf('sb_publishable') === 0 ? 'publishable(anon)' : '?'); }
    return { sin_bd: true, diag: 'Supabase respondió ' + r.status + (msgErr(r) ? ': ' + msgErr(r).slice(0, 160) : (Array.isArray(r.json) ? ': la tabla está vacía' : '')) + ' · llave: ' + rol + ' · proyecto: ' + hostBd(), productos: CATALOGO_BASE.map(x => { const y = Object.assign({}, x); delete y.srv; delete y.orden; return y; }) };
  }
  return { sin_bd: false, productos: r.json.map(x => Object.assign({}, x, { precio: Number(x.precio), mayoreo_precio: x.mayoreo_precio == null ? null : Number(x.mayoreo_precio) })) };
}


// ═══════════ CRAFTLAND · 3 paquetes (+60k $200 · +120k $390 · +240k $585 MXN). Se crean solos en catalogo_checkout la primera vez,
//   copiando las columnas del producto que ya existía (cl_nick). Después los precios se cambian en Admin → Productos y precios. ═══════════
const CL_PAQ = [
  { clave: 'cl_60', nivel: 60, nombre: 'Nick Verde · +60K seguidores', precio: 280 },
  { clave: 'cl_120', nivel: 120, nombre: 'Nick Verde · +120K seguidores', precio: 495 },
  { clave: 'cl_240', nivel: 240, nombre: 'Nick Verde · +240K seguidores', precio: 590 }
];
async function clAsegurar(){
  if(global.__clOk && Date.now() - global.__clOk < 600000) return;
  const r = await rest('catalogo_checkout?clave=in.(cl_nick,cl_60,cl_120,cl_240)&select=*');
  if(r.status >= 400 || !Array.isArray(r.json)) return;
  const ya = new Set(r.json.map(x => x.clave)), base = r.json.find(x => x.clave === 'cl_nick') || r.json[0];
  const falt = CL_PAQ.filter(x => !ya.has(x.clave));
  if(falt.length && base){
    const filas = falt.map((x, i) => { const f = Object.assign({}, base); ['id', 'created_at', 'updated_at', 'creado', 'actualizado', 'actualizada'].forEach(k => delete f[k]);
      return Object.assign(f, { clave: x.clave, srv: x.clave, nombre: x.nombre, precio: x.precio, activo: true, orden: (Number(base.orden) || 0) + 1 + i, mayoreo_min: null, mayoreo_precio: null }); });
    const w = await rest('catalogo_checkout', { method: 'POST', headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' }, body: J(filas) });
    if(w.status >= 400) return;
  }
  // Precios nuevos (31 dic 2026), UNA sola vez: Nick Verde $250 · +60K $280 · +120K $495 · +240K $590. Después se cambian en el panel.
  const CL_PV = 2, pv = await rest('estado_config?clave=eq.cl_precios_ver&select=valor');
  if(pv.status < 400 && !(Array.isArray(pv.json) && pv.json[0] && Number(pv.json[0].valor) >= CL_PV)){
    const P = { cl_nick: 250, cl_60: 280, cl_120: 495, cl_240: 590 }; let ok = true;
    for(const k of Object.keys(P)){ const w = await rest('catalogo_checkout?clave=eq.' + k, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: J({ precio: P[k] }) }); if(w.status >= 400) ok = false; }
    if(ok){ await rest('estado_config?on_conflict=clave', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: J([{ clave: 'cl_precios_ver', valor: String(CL_PV) }]) }); try{ delete global.__clq; delete global.__cat; }catch(e){} }
  }
  global.__clOk = Date.now();
}
// ═══════════ DIAMANTES AL 50 % (Volsever · Pagostore): cada paquete se puede usar UNA sola vez por ID de Free Fire ═══════════
// La llave vive SOLO en Vercel: VOLSEVER_API_KEY. Los precios están en la tabla catalogo_checkout (claves d50_110 … d50_6160).
const D50_PACKS = [110, 341, 572, 1166, 2398, 6160];
const D50_BASE = { 100: 110, 310: 341, 520: 572, 1060: 1166, 2180: 2398, 5600: 6160 };   // diamantes sin bono → paquete
const _d50Cache = new Map();
async function checkD50(uid, fresh){
  if(!process.env.VOLSEVER_API_KEY) return { ok: false, code: 'CONFIG', message: 'El servicio de diamantes al 50% no está configurado todavía.' };
  const run = async () => {
    const ctrl = new AbortController(), t = setTimeout(() => ctrl.abort(), 9000);
    try{
      const r = await fetch('https://gate.volsever.com/garena/api/v1/pagostore/free-fire/check-discounts-paypal-dom?id=' + encodeURIComponent(uid),
        { headers: { 'X-API-KEY': process.env.VOLSEVER_API_KEY, Accept: 'application/json' }, signal: ctrl.signal });
      const d = await r.json().catch(() => null);
      if(r.status === 404) return { ok: false, code: 'NOT_FOUND', message: 'No se encontró esa cuenta de Free Fire. Revisa el ID.' };
      if(r.status === 400) return { ok: false, code: 'BAD_ID', message: 'El ID no es válido.' };
      if(r.status === 401 || r.status === 403){ AL.avisarFalla('volsever', '🔴 VOLSEVER RECHAZÓ LA LLAVE (diamantes al 50%)', 'Volsever respondió ' + r.status + '. Revisa VOLSEVER_API_KEY en Vercel o si te cambiaron permisos. Mientras tanto nadie puede comprar diamantes al 50%.', 30 * 60000).catch(() => {}); }
      else if(r.status >= 500){ AL.avisarFalla('volsever', '🟠 VOLSEVER NO RESPONDE BIEN (diamantes al 50%)', 'Volsever respondió ' + r.status + ' al consultar el descuento de un ID.', 30 * 60000).catch(() => {}); }
      else if(r.ok && d && d.status === true){ AL.avisarVolvio('volsever', '✅ VOLSEVER VOLVIÓ A RESPONDER', 'La consulta del descuento al 50% funciona otra vez.').catch(() => {}); }
      if(!r.ok || !d || d.status !== true || !d.data) return { ok: false, code: 'UNAVAILABLE', message: 'No se pudo consultar el descuento en este momento. Intenta en unos minutos.' };
      const elig = {}, seen = {};
      for(const it of d.data.discount_items || []){
        const dia = Number(it.diamonds) || 0, bono = Number(it.bonus_diamonds) || 0;
        const pack = D50_PACKS.includes(dia) ? dia : D50_PACKS.includes(dia + bono) ? dia + bono : D50_BASE[dia] || null;
        if(!pack) continue;
        seen[pack] = true; if(it.is_discount === true) elig[pack] = true;
      }
      return { ok: true, nick: d.data.username || null, region: d.data.region || null, eligible: elig, seen };
    }catch(e){
      AL.avisarFalla('volsever', '🟠 VOLSEVER NO RESPONDE (diamantes al 50%)', e && e.name === 'AbortError' ? 'La consulta tardó más de 9 segundos.' : 'No se pudo conectar con Volsever.', 30 * 60000).catch(() => {});
      return { ok: false, code: 'UNAVAILABLE', message: e && e.name === 'AbortError' ? 'La consulta del descuento tardó demasiado. Intenta de nuevo.' : 'No se pudo consultar el descuento en este momento.' };
    }finally{ clearTimeout(t); }
  };
  if(fresh) return run();
  const key = 'd50:' + uid, hit = _d50Cache.get(key);
  if(hit && Date.now() - hit.at < 60000) return hit.v;
  const v = await run(); if(v.ok){ _d50Cache.set(key, { at: Date.now(), v }); if(_d50Cache.size > 500) _d50Cache.clear(); }
  return v;
}
// Paquetes al 50% que ese ID ya tiene pedidos y siguen vigentes (los reembolsados no cuentan)
async function d50Pedidos(ffId){
  const r = await rest('ordenes_saldo_items?clave=like.d50_*&estado=neq.reembolsada&ff_id=eq.' + encodeURIComponent(ffId) + '&select=clave,estado');
  const out = {}; (Array.isArray(r.json) ? r.json : []).forEach(x => { out[Number(String(x.clave).slice(4))] = x.estado; }); return out;
}


// ═════════════ GANANCIAS (panel admin) ═════════════
// Se calcula con los pedidos completados. El costo de los diamantes es el precio de referencia del proveedor (US$) × CO_TC.
// Productos sin costo conocido (cajas, fragmentos, diamantes al 50%, otros) se cuentan como venta, sin ganancia calculada.
const COSTO_DIAM_USD = { 110: 0.6550, 341: 1.9649, 572: 3.3222, 1166: 6.1709, 2398: 12.2471, 6160: 31.1701 };
function diamantesDe(prod){
  const t = String(prod || ''); if(/50\s*%/.test(t)) return 0;
  const m = t.match(/^\s*([0-9][0-9.,]*)\s*Diamantes/i); if(!m) return 0;
  const base = Number(m[1].replace(/[.,]/g, '')) || 0, b = t.match(/\+\s*([0-9][0-9.,]*)\s*Bono/i);
  return base + (b ? (Number(b[1].replace(/[.,]/g, '')) || 0) : 0);
}
const diaMX = iso => { try{ return new Date(iso).toLocaleDateString('en-CA', { timeZone: 'America/Mexico_City' }); }catch(e){ return String(iso).slice(0, 10); } };
// ── Costo de cada venta (lo que te cobra el proveedor), para sacar la GANANCIA real = venta − costo ──
//   Diamantes y combos: costo de hoy del proveedor que atiende Free Fire (Hexz) por cada recarga del paquete; si no responde, la referencia guardada.
//   Caja EVO / Token EVO / Pase Booyah: costo por unidad de Hexz × unidades. Lo que pongas en «Costo manual» manda sobre lo automático.
//   Lo que no tiene costo conocido usa el % de ganancia que fijes por categoría en el panel; si no hay %, se cuenta como venta sin ganancia.
const GN_CATS = { diamantes: 'Diamantes', combos: 'Combos de diamantes', cajas: 'Cajas EVO', fragmentos: 'Fragmentos / Token EVO', pases: 'Pase Booyah', d50: 'Diamantes al 50 %', tarjetas: 'Tarjetas y niveles', otros: 'Otros' };
const GN_PAQ = [6160, 2398, 1166, 572, 341, 110];
function gnPartes(total){
  if(!(total > 0) || total > 200000) return null; if(GN_PAQ.includes(total)) return [total];
  const best = [[]]; for(let t = 1; t <= total; t++){ let b = null; for(const q of GN_PAQ){ const x = t >= q ? best[t - q] : null; if(x && (!b || x.length + 1 < b.length)) b = x.concat(q); } best[t] = b; }
  const r = best[total]; return r && r.length <= 40 ? r : null;
}
const gnNum = t => Number(String(t).replace(/[.,](?=\d{3}(?!\d))/g, '').replace(',', '.')) || 0;
function gnLeer(prod, cantidad){
  const t = String(prod || ''), low = t.toLowerCase();
  const xq = (/\bx\s*(\d{1,4})\b/i.exec(t) || [])[1], mult = xq ? Number(xq) : 1;
  if(/50\s*%/.test(t)) { const m = /([0-9][0-9.,]*)\s*(?:diamantes\s*)?(?:\+\s*([0-9][0-9.,]*))?/i.exec(t); const d = m ? gnNum(m[1]) + (m[2] ? gnNum(m[2]) : 0) : 0; return { cat: 'd50', diam: d, u: 1 }; }
  if(/tarjeta|semanal|mensual|nivel|level|membres|pase de nivel/i.test(low) && !/booyah/i.test(low)) return { cat: 'tarjetas', u: mult };
  if(/booyah|\bpase\b/i.test(low)) return { cat: 'pases', u: mult };
  if(/caja/i.test(low)){ const m = /^\s*(\d{1,4})\s+cajas/i.exec(t); return { cat: 'cajas', u: (m ? Number(m[1]) : 1) * mult }; }
  if(/fragment|token/i.test(low)){ const m = /^\s*(\d{1,4})\s+(?:fragmentos|tokens?)/i.exec(t); return { cat: 'fragmentos', u: (m ? Number(m[1]) : 1) * mult }; }
  let m = /([0-9][0-9.,]*)\s*(?:diamantes|💎)\s*(?:\+\s*([0-9][0-9.,]*)\s*(?:de\s*)?(?:bono|bonus))?/i.exec(t) || /diamantes\s*([0-9][0-9.,]*)/i.exec(t);
  if(m){ const d = gnNum(m[1]) + (m[2] ? gnNum(m[2]) : 0); if(d > 0) return { cat: /combo/i.test(low) || !GN_PAQ.includes(d) ? 'combos' : 'diamantes', diam: d, u: 1 }; }
  return { cat: 'otros', u: 1 };
}
async function gnContexto(){
  const g = global.__gnctx; if(g && Date.now() - g.t < 120000) return g.v;
  const [dm, hs, man, mg, hc] = await Promise.all([
    PA.costosDiamantes().catch(() => ({ ok: false })),
    HZ.configurado() ? HZ.stock(false).catch(() => ({ ok: false })) : Promise.resolve({ ok: false }),
    rest('estado_config?clave=eq.costos_manuales&select=valor&limit=1'),
    rest('estado_config?clave=eq.ganancia_margenes&select=valor&limit=1'),
    hzCfg().catch(() => null)
  ]);
  const js = r => { try{ const v = Array.isArray(r.json) && r.json[0] ? r.json[0].valor : null; return v ? (typeof v === 'string' ? JSON.parse(v) : v) : {}; }catch(e){ return {}; } };
  const tc = HZ.TC(), diam = {}; let vivo = 0;
  GN_PAQ.forEach(d => { const x = dm && dm.ok && dm.paquetes ? dm.paquetes[d] : null; if(x && x.usd > 0){ diam[d] = x.usd; vivo++; } else diam[d] = COSTO_DIAM_USD[d]; });
  const uni = {}; ['caja', 'fragmento', 'pase'].forEach(t => { const x = hs && hs.ok && hs[t]; uni[t] = x && x.ok && x.precio_usd > 0 ? x.precio_usd : null; });
  const v = { tc, diam, diam_fuente: vivo === GN_PAQ.length ? (dm.nombre || 'proveedor') + ' (precio de hoy)' : vivo ? 'proveedor de hoy + referencia' : 'referencia guardada', uni, manual: js(man), margenes: js(mg) };
  global.__gnctx = { t: Date.now(), v }; return v;
}
// → { cat, costo (MXN) | null, fuente: 'proveedor' | 'manual' | 'margen' | null }
function gnCosto(prod, venta, ctx){
  const L = gnLeer(prod), M = ctx.manual || {}, tc = ctx.tc;
  let usd = null, fuente = null;
  if(L.cat === 'pases' && /preventa/i.test(String(prod || ''))) return { cat: L.cat, costo: HZ.PRE_USD() * L.u * tc, fuente: 'proveedor', u: L.u };   // preventa del pase: 0.65 US$
  if(L.cat === 'diamantes' || L.cat === 'combos'){ const pz = gnPartes(L.diam); if(pz){ usd = pz.reduce((a, q) => a + (ctx.diam[q] || 0), 0); fuente = 'proveedor'; } }
  else if(L.cat === 'd50'){ const pk = GN_PAQ.find(q => q === L.diam) || (L.diam ? (gnPartes(L.diam) || [])[0] : null); if(pk && M['d50_' + pk] != null){ usd = Number(M['d50_' + pk]); fuente = 'manual'; } }
  else if(L.cat === 'cajas' || L.cat === 'fragmentos' || L.cat === 'pases'){
    const t = L.cat === 'cajas' ? 'caja' : L.cat === 'fragmentos' ? 'fragmento' : 'pase', man = M['u_' + t] != null ? Number(M['u_' + t]) : (t === 'pase' && M.pase != null ? Number(M.pase) : null);
    if(man != null){ usd = man * L.u; fuente = 'manual'; } else if(ctx.uni[t]){ usd = ctx.uni[t] * L.u; fuente = 'proveedor'; }
  }
  if(usd != null && usd > 0) return { cat: L.cat, costo: usd * tc, fuente, u: L.u };
  const pct = Number(ctx.margenes[L.cat]); if(isFinite(pct) && pct > 0 && pct < 100) return { cat: L.cat, costo: venta * (1 - pct / 100), fuente: 'margen', u: L.u };
  return { cat: L.cat, costo: null, fuente: null, u: L.u };
}
const GN_PER = { hoy: 1, semana: 7, mes: 30, anio: 365, todo: 0 };
async function gnPedidos(desdeIso){
  const out = []; let trunc = false;
  for(let off = 0; off < 80000; off += 1000){
    const r = await rest('pedidos?estado=eq.completado' + (desdeIso ? '&created_at=gte.' + encodeURIComponent(desdeIso) : '') + '&select=id,username,producto,precio,created_at&order=id.asc&limit=1000&offset=' + off);
    if(r.status >= 400 || !Array.isArray(r.json)) return out.length ? { ok: true, l: out, trunc: true } : { ok: false };
    out.push(...r.json.filter(x => !esAdmT(x.username))); if(r.json.length < 1000) break; if(off + 1000 >= 80000) trunc = true;   // lo que compra la cuenta admin no es venta
  }
  return { ok: true, l: out, trunc };
}
async function calcularGanancias(per){
  if(typeof per === 'number') per = per <= 1 ? 'hoy' : per <= 7 ? 'semana' : per <= 31 ? 'mes' : per <= 366 ? 'anio' : 'todo';
  if(!(per in GN_PER)) per = 'semana';
  const ck = global.__gncache && global.__gncache[per]; if(ck && Date.now() - ck.t < 90000) return ck.v;
  const n = GN_PER[per], hoy = diaMX(new Date().toISOString()), minDia = n ? addDia(hoy, -(n - 1)) : null;
  const [ctx, pr] = await Promise.all([gnContexto(), gnPedidos(minDia ? new Date(Date.parse(addDia(minDia, -1) + 'T00:00:00Z')).toISOString() : null)]);
  if(!pr.ok) return { ok: false, code: 'db', message: 'No se pudieron leer los pedidos' };
  const porMes = per === 'anio' || per === 'todo';
  const serie = {}, cats = {}, prods = {}, perdidas = [];
  const R = { pedidos: 0, ventas: 0, costo: 0, ganancia: 0, con_costo_n: 0, con_costo_venta: 0, prov_n: 0, manual_n: 0, margen_n: 0, sin_costo_n: 0, sin_costo_venta: 0 };
  let primero = null;
  for(const p of pr.l){
    const dia = diaMX(p.created_at); if(minDia && dia < minDia) continue; if(dia > hoy) continue;
    const venta = Number(p.precio) || 0; if(!(venta > 0)) continue;
    if(!primero || dia < primero) primero = dia;
    const c = gnCosto(p.producto, venta, ctx), k = porMes ? dia.slice(0, 7) : dia;
    const nombre = String(p.producto || 'Otro').replace(/\s*\((?:AUTO|MANUAL|SALDO|[^)]*OS\d+|[^)]*VERIFICAR[^)]*)[^)]*\)/gi, '').replace(/\s*#\d+\s*$/, '').replace(/\s*x\d+\s*$/i, '').trim().slice(0, 60) || 'Otro';
    const S = serie[k] || (serie[k] = { k, n: 0, venta: 0, costo: 0, ganancia: 0 }), C = cats[c.cat] || (cats[c.cat] = { cat: c.cat, nombre: GN_CATS[c.cat], n: 0, unidades: 0, venta: 0, costo: 0, ganancia: 0, con_costo: 0, fuentes: {} });
    const P = prods[nombre] || (prods[nombre] = { nombre, cat: c.cat, n: 0, venta: 0, costo: 0, ganancia: 0, con_costo: 0 });
    R.pedidos++; R.ventas += venta; S.n++; S.venta += venta; C.n++; C.unidades += c.u || 1; C.venta += venta; P.n++; P.venta += venta;
    if(c.costo != null){
      const g = venta - c.costo; R.costo += c.costo; R.ganancia += g; R.con_costo_n++; R.con_costo_venta += venta; R[c.fuente === 'proveedor' ? 'prov_n' : c.fuente === 'manual' ? 'manual_n' : 'margen_n']++;
      S.costo += c.costo; S.ganancia += g; C.costo += c.costo; C.ganancia += g; C.con_costo++; C.fuentes[c.fuente] = (C.fuentes[c.fuente] || 0) + 1; P.costo += c.costo; P.ganancia += g; P.con_costo++;
      if(g < 0 && perdidas.length < 20) perdidas.push({ id: p.id, producto: nombre, usuario: p.username, venta, costo: Math.round(c.costo * 100) / 100, ganancia: Math.round(g * 100) / 100, fecha: p.created_at });
    } else { R.sin_costo_n++; R.sin_costo_venta += venta; }
  }
  const f2 = x => Math.round(x * 100) / 100;
  // serie continua (días o meses) aunque no haya ventas
  const L = [];
  if(porMes){ const ini = (minDia || primero || hoy).slice(0, 7); let m = ini; for(let i = 0; i < 240 && m <= hoy.slice(0, 7); i++){ const x = serie[m] || { k: m, n: 0, venta: 0, costo: 0, ganancia: 0 }; L.push(x); const [y, mo] = m.split('-').map(Number); m = (mo === 12 ? y + 1 : y) + '-' + String(mo === 12 ? 1 : mo + 1).padStart(2, '0'); } }
  else for(let d = minDia; d <= hoy; d = addDia(d, 1)) L.push(serie[d] || { k: d, n: 0, venta: 0, costo: 0, ganancia: 0 });
  const v = { ok: true, periodo: per, desde: minDia || primero, hasta: hoy, agrupado: porMes ? 'mes' : 'dia', tc: f2(ctx.tc * 100) / 100, truncado: !!pr.trunc,
    fuentes: { diamantes: ctx.diam_fuente, hexz: ctx.uni.caja || ctx.uni.fragmento || ctx.uni.pase ? 'Hexz (precio de hoy)' : null },
    margenes: ctx.margenes,
    resumen: { pedidos: R.pedidos, ventas: f2(R.ventas), costo: f2(R.costo), ganancia: f2(R.ganancia), margen: R.con_costo_venta > 0 ? f2(R.ganancia / R.con_costo_venta * 100) : null,
      con_costo_n: R.con_costo_n, prov_n: R.prov_n, manual_n: R.manual_n, margen_n: R.margen_n, sin_costo_n: R.sin_costo_n, sin_costo_venta: f2(R.sin_costo_venta) },
    serie: L.map(x => ({ k: x.k, n: x.n, venta: f2(x.venta), costo: f2(x.costo), ganancia: f2(x.ganancia) })),
    por_categoria: Object.values(cats).sort((a, b) => b.venta - a.venta).map(x => ({ cat: x.cat, nombre: x.nombre, n: x.n, unidades: x.unidades, venta: f2(x.venta), costo: f2(x.costo), ganancia: x.con_costo ? f2(x.ganancia) : null, con_costo: x.con_costo, fuentes: x.fuentes })),
    por_producto: Object.values(prods).sort((a, b) => b.venta - a.venta).slice(0, 40).map(x => ({ nombre: x.nombre, cat: x.cat, n: x.n, venta: f2(x.venta), costo: x.con_costo ? f2(x.costo) : null, ganancia: x.con_costo ? f2(x.ganancia) : null, con_costo: x.con_costo })),
    perdidas, cats: GN_CATS };
  (global.__gncache || (global.__gncache = {}))[per] = { t: Date.now(), v };
  return v;
}


// ═════════════ VENTA DE CUENTAS ═════════════
// Clientes y administrador publican cuentas de Free Fire. Las del cliente pasan por revisión del administrador.
// Las fotos llegan comprimidas desde el navegador (data URL) y se guardan en el bucket público "cuentas" de Supabase Storage.
const CV_VINC = ['Facebook', 'Google', 'Apple', 'VK', 'X (Twitter)', 'Huawei', 'Sin vincular', 'Otra'];
const CV_ESTADOS = ['revision', 'publicada', 'rechazada', 'vendida', 'oculta'];
const limpio = (t, max) => String(t == null ? '' : t).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').replace(/\r\n/g, '\n').trim().slice(0, max);
function cvTel(t){ let d = String(t == null ? '' : t).replace(/\D/g, ''); if(d.length === 10) d = '52' + d; return (d.length >= 10 && d.length <= 15) ? d : null; }
function cvDatos(b, exigirContacto){
  const titulo = limpio(b.titulo, 80), descripcion = limpio(b.descripcion, 1500), precio = Math.round(Number(b.precio) * 100) / 100;
  const vinculacion = CV_VINC.includes(b.vinculacion) ? b.vinculacion : null;
  if(titulo.length < 4) return { error: 'Escribe un título de al menos 4 letras' };
  if(!(precio > 0) || precio > 500000) return { error: 'Escribe un precio válido en MXN' };
  if(!vinculacion) return { error: 'Elige con qué está vinculada la cuenta' };
  const contacto = cvTel(b.contacto);
  if(exigirContacto && !contacto) return { error: 'Escribe tu número de WhatsApp (10 dígitos, o con lada de tu país)' };
  return { titulo, descripcion, precio, vinculacion, contacto };
}
const cvPublico = x => ({ id: x.id, codigo: 'CV' + x.id, titulo: x.titulo, precio: Number(x.precio), vinculacion: x.vinculacion, foto: (x.fotos || [])[0] || null, n_fotos: (x.fotos || []).length, creada: x.creada });
async function cvSubirFoto(idc, i, dataUrl){
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || '')); if(!m) return { error: 'Una de las fotos no tiene un formato válido (usa JPG, PNG o WEBP)' };
  const buf = Buffer.from(m[2], 'base64'); if(buf.length < 500 || buf.length > 520000) return { error: 'Una foto es demasiado grande o está vacía' };
  const jpg = buf[0] === 0xFF && buf[1] === 0xD8, png = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47, web = buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP';
  if(!(jpg || png || web)) return { error: 'Una de las fotos no es una imagen válida' };
  const ext = jpg ? 'jpg' : png ? 'png' : 'webp', mime = jpg ? 'image/jpeg' : png ? 'image/png' : 'image/webp', path = idc + '/' + Date.now().toString(36) + '-' + i + crypto.randomBytes(3).toString('hex') + '.' + ext, c = cfg();
  try{
    const r = await fetch(c.url + '/storage/v1/object/cuentas/' + path, { method: 'POST', headers: { apikey: c.key, Authorization: 'Bearer ' + c.key, 'Content-Type': mime, 'x-upsert': 'false', 'Cache-Control': 'max-age=31536000' }, body: buf });
    if(!r.ok) return { error: 'No se pudo guardar una foto (falta ejecutar cuentas.sql en Supabase)' };
  }catch(e){ return { error: 'No se pudo guardar una foto. Intenta de nuevo' }; }
  return { url: c.url + '/storage/v1/object/public/cuentas/' + path };
}
async function cvBorrarFotos(urls){
  const c = cfg(), pre = c.url + '/storage/v1/object/public/cuentas/', paths = (urls || []).filter(u => String(u).startsWith(pre)).map(u => String(u).slice(pre.length));
  if(!paths.length) return;
  try{ await fetch(c.url + '/storage/v1/object/cuentas', { method: 'DELETE', headers: { apikey: c.key, Authorization: 'Bearer ' + c.key, 'Content-Type': 'application/json' }, body: J({ prefixes: paths }) }); }catch(e){}
}
async function cvCrear(owner, b, admin){
  const d = cvDatos(b, !admin); if(d.error) return { ok: false, code: 'datos', message: d.error };
  const fotos = Array.isArray(b.fotos) ? b.fotos.slice(0, 5) : []; if(fotos.length < (admin ? 1 : 3)) return { ok: false, code: 'fotos', message: admin ? 'Sube al menos 1 foto de la cuenta' : 'Sube las 3 capturas de la cuenta (perfil, personajes y armas/colección)' };
  const r = await rest('cuentas_venta', { method: 'POST', headers: { Prefer: 'return=representation' }, body: J({ user_id: admin ? null : String(owner.id), username: admin ? 'CiberStore' : owner.username, propia: !!admin, titulo: d.titulo, descripcion: d.descripcion || null, precio: d.precio, vinculacion: d.vinculacion, contacto: d.contacto || null, estado: admin ? 'publicada' : 'revision' }) });
  const fila = Array.isArray(r.json) ? r.json[0] : null;
  if(r.status >= 400 || !fila) return { ok: false, code: 'db', message: 'Falta ejecutar cuentas.sql en Supabase' };
  const urls = [];
  for(let i = 0; i < fotos.length; i++){
    const f = await cvSubirFoto(fila.id, i, fotos[i]);
    if(f.error){ await cvBorrarFotos(urls); await rest('cuentas_venta?id=eq.' + fila.id, { method: 'DELETE' }); return { ok: false, code: 'foto', message: f.error }; }
    urls.push(f.url);
  }
  await rest('cuentas_venta?id=eq.' + fila.id, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: J({ fotos: urls }) });
  if(!admin) telegram('🆕 <b>Cuenta en revisión · CV' + fila.id + '</b>\n👤 ' + esc(owner.username) + '\n🎮 ' + esc(d.titulo) + '\n💵 ' + dinero(d.precio) + ' · ' + esc(d.vinculacion) + '\n📷 ' + urls.length + ' foto(s)\n📱 Vendedor: +' + d.contacto + '\nApruébala o recházala en el panel → Cuentas.');
  return { ok: true, id: fila.id, estado: fila.estado };
}

// ═════════════ RESUMEN DE GANANCIAS POR TELEGRAM (todos los días a las 12:00 am, hora de México) ═════════════
// Lo dispara un cron externo con GET /api/comprar?resumen_cron=LLAVE (RESUMEN_CRON_KEY, o ESTADO_CRON_KEY si no pones esa). Manda UN mensaje, solo con ganancias:
//   ganancia del día que acaba de cerrar, de la semana (lun–dom) y del mes en curso; y cuando cierra la semana / el mes / el año, el total final.
// La ganancia se calcula igual que en el panel de admin (pedidos completados; venta − costo del proveedor de cada producto).
const addDia = (s, n) => new Date(Date.parse(s + 'T12:00:00Z') + n * 86400000).toISOString().slice(0, 10);
const diaSemana = s => new Date(s + 'T12:00:00Z').getUTCDay();   // 0 = domingo
const lunesDe = s => addDia(s, -((diaSemana(s) + 6) % 7));
const NOMBRE_DIA = s => new Date(s + 'T12:00:00Z').toLocaleDateString('es-MX', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
const NOMBRE_CORTO = s => new Date(s + 'T12:00:00Z').toLocaleDateString('es-MX', { day: 'numeric', month: 'short', timeZone: 'UTC' }).replace('.', '');
const NOMBRE_MES = s => new Date(s + 'T12:00:00Z').toLocaleDateString('es-MX', { month: 'long', year: 'numeric', timeZone: 'UTC' });
// Ganancia por día (hora de México) entre dos días "YYYY-MM-DD" incluidos
async function gananciaPorDia(desde, hasta){
  const gte = encodeURIComponent(new Date(Date.parse(addDia(desde, -1) + 'T00:00:00Z')).toISOString()), lt = encodeURIComponent(new Date(Date.parse(addDia(hasta, 2) + 'T00:00:00Z')).toISOString());
  const out = {}; let leidos = 0; const ctx = await gnContexto();
  for(let off = 0; off < 100000; off += 1000){
    const r = await rest('pedidos?estado=eq.completado&created_at=gte.' + gte + '&created_at=lt.' + lt + '&select=producto,precio,created_at&order=created_at.asc&limit=1000&offset=' + off);
    if(r.status >= 400 || !Array.isArray(r.json)) return { ok: false };
    for(const p of r.json){
      const dia = diaMX(p.created_at); if(dia < desde || dia > hasta) continue;
      const venta = Number(p.precio) || 0; if(!(venta > 0)) continue;
      const x = out[dia] || (out[dia] = { g: 0, n: 0, sin: 0 }); x.n++;
      const c = gnCosto(p.producto, venta, ctx);
      if(c.costo != null) x.g += venta - c.costo; else x.sin++;
    }
    leidos += r.json.length; if(r.json.length < 1000) break;
  }
  return { ok: true, dias: out, leidos };
}
const sumaDias = (dias, d1, d2) => { let g = 0, sin = 0; for(let d = d1; d <= d2; d = addDia(d, 1)){ const x = dias[d]; if(x){ g += x.g; sin += x.sin; } } return { g: Math.round(g * 100) / 100, sin }; };
const gTxt = g => (g < 0 ? '🔻 ' : '') + dinero(g);
async function resumenGanancias(cierre){
  const hoy = diaMX(new Date().toISOString()), ayer = cierre || addDia(hoy, -1);
  const iniSemana = lunesDe(ayer), iniMes = ayer.slice(0, 8) + '01', finMes = addDia(addDia(iniMes, 32).slice(0, 8) + '01', -1), iniAnio = ayer.slice(0, 4) + '-01-01';
  const cierraSemana = diaSemana(ayer) === 0, cierraMes = ayer === finMes, cierraAnio = ayer.slice(5) === '12-31';
  const desde = [iniSemana, iniMes, cierraAnio ? iniAnio : ayer].sort()[0];
  const r = await gananciaPorDia(desde, ayer); if(!r.ok) return { ok: false, message: 'No se pudieron leer los pedidos' };
  const dia = sumaDias(r.dias, ayer, ayer), sem = sumaDias(r.dias, iniSemana, ayer), mes = sumaDias(r.dias, iniMes, ayer);
  let t = '💰 <b>Ganancias · ' + esc(NOMBRE_DIA(ayer)) + '</b>\n\n📅 Día: <b>' + gTxt(dia.g) + '</b>';
  t += '\n📆 ' + (cierraSemana ? 'Semana cerrada' : 'Semana en curso') + ' (' + esc(NOMBRE_CORTO(iniSemana)) + ' – ' + esc(NOMBRE_CORTO(ayer)) + '): <b>' + gTxt(sem.g) + '</b>';
  t += '\n🗓 ' + (cierraMes ? 'Mes cerrado' : 'Mes en curso') + ' (' + esc(NOMBRE_MES(ayer)) + '): <b>' + gTxt(mes.g) + '</b>';
  if(cierraAnio){ const an = sumaDias(r.dias, iniAnio, ayer); t += '\n🏆 Año ' + ayer.slice(0, 4) + ' cerrado: <b>' + gTxt(an.g) + '</b>'; }
  if(dia.sin > 0) t += '\n\nℹ️ ' + dia.sin + (dia.sin === 1 ? ' venta del día no cuenta' : ' ventas del día no cuentan') + ' (producto sin costo conocido).';
  return { ok: true, dia: ayer, texto: t, ganancia_dia: dia.g, ganancia_semana: sem.g, ganancia_mes: mes.g };
}

module.exports = async function handler(req, res){
  try{
    // API de revendedores: /api/v1/balance · /products · /orders (vercel.json reescribe /api/v1/* a este archivo con ?v1=ruta)
    {
      let pv = null; try{ const uu = new URL(String(req.url || ''), 'http://x'); pv = uu.searchParams.get('v1'); if(pv === null && /^\/api\/v1(\/|$)/.test(uu.pathname)) pv = uu.pathname.replace(/^\/api\/v1\/?/, ''); }catch(e){}
      if(pv !== null){
        const ctx = { rest, rpc, enviar, limite, telegram, esc, llamarProveedor, leerCatalogo, msgErr, errorSql, ip: ipDe(req) };
        if(!cfg().url || !cfg().key) return enviar(res, { ok: false, code: 'db', message: 'Servicio no disponible por ahora.' }, 503);
        return AV1.manejar(ctx, req, res, String(pv).split('?')[0].split('/').filter(Boolean));
      }
    }
    // Pulso externo opcional (UptimeRobot / cron-job.org) para que el historial del Estado del Sistema se llene aunque nadie abra el panel.
    // Solo funciona si pones ESTADO_CRON_KEY en Vercel y la llamas con ?estado_cron=ESA_LLAVE. Respeta la frecuencia configurada.
    if(req.method === 'GET'){
      // Resumen de ganancias por Telegram (cron de medianoche). ?fecha=YYYY-MM-DD cierra ese día (para probar o reenviar).
      let rk = '', rf = '', rv = ''; try{ const q = new URL(String(req.url || ''), 'http://x').searchParams; rk = q.get('resumen_cron') || ''; rf = q.get('fecha') || ''; rv = q.get('resumen') || ''; }catch(e){}
      // Vercel Cron manda Authorization: Bearer CRON_SECRET → con ?resumen=1 no hace falta poner la llave en vercel.json
      const bearer = String((req.headers && (req.headers.authorization || req.headers.Authorization)) || '').replace(/^Bearer\s+/i, '');
      if(rv && process.env.CRON_SECRET && bearer && iguales(bearer, process.env.CRON_SECRET)) rk = process.env.RESUMEN_CRON_KEY || process.env.ESTADO_CRON_KEY || '';
      if(rk || rv){
        const llaveR = process.env.RESUMEN_CRON_KEY || process.env.ESTADO_CRON_KEY, c1 = cfg();
        if(!rk || !llaveR || !c1.url || !c1.key || !iguales(rk, llaveR) || limite('rc|' + ipDe(req), 10, 60000)) return enviar(res, { ok: false, code: 'metodo' }, 405);
        if(rf && !/^\d{4}-\d{2}-\d{2}$/.test(rf)) return enviar(res, { ok: false, code: 'fecha' }, 400);
        const rr = await resumenGanancias(rf || null); if(!rr.ok) return enviar(res, rr, 502);
        if(!(process.env.TG_BOT_TOKEN || process.env.TG_TOKEN || process.env.BOT_TOKEN) || !(process.env.TG_CHAT_ID || process.env.TG_CHAT || process.env.TG_ID)) return enviar(res, { ok: false, code: 'telegram', message: 'Falta TG_BOT_TOKEN / TG_CHAT_ID en Vercel' });
        await telegram(rr.texto);
        return enviar(res, { ok: true, enviado: true, dia: rr.dia, ganancia_dia: rr.ganancia_dia });
      }
      let k = ''; try{ k = new URL(String(req.url || ''), 'http://x').searchParams.get('estado_cron') || ''; }catch(e){}
      const llave = process.env.ESTADO_CRON_KEY, c0 = cfg();
      if(!llave || !k || !c0.url || !c0.key || !iguales(k, llave) || limite('p|' + ipDe(req), 30, 60000)) return enviar(res, { ok: false, code: 'metodo' }, 405);
      return enviar(res, await E.pulso({ rest, db }));
    }
    if(req.method !== 'POST') return enviar(res, { ok: false, code: 'metodo' }, 405);
    const b = (req.body && typeof req.body === 'object') ? req.body : {}, ip = ipDe(req), a = String(b.action || '');
    const c = cfg();
    if(!c.url || !c.key){
      const vistas = Object.keys(process.env).filter(k => /SUPABASE|SERVICE_ROLE/i.test(k)).join(', ') || 'ninguna';
      return enviar(res, { ok: false, code: 'sin_configurar', message: 'Este despliegue no ve ' + [!c.url ? 'SUPABASE_URL' : '', !c.key ? 'SUPABASE_SERVICE_ROLE_KEY' : ''].filter(Boolean).join(' ni ') + '. Variables SUPABASE que sí ve: ' + vistas + '. Revisa que estén en Production y haz Redeploy.' });
    }
    if(limite('g|' + ip, 400, 60000)) return enviar(res, { ok: false, code: 'limite', message: 'Demasiadas solicitudes, espera un momento' }, 429);

    const lkPrecioPub = async () => { try{ const k = await leerCatalogo(); const x = (k.productos || []).find(y => y.clave === 'likes_auto'); return x ? Number(x.precio) : null; }catch(e){ return null; } };
    const clPrecioPub = async () => { try{ await clAsegurar().catch(() => {}); const k = await leerCatalogo(); const x = (k.productos || []).find(y => y.clave === 'cl_60') || (k.productos || []).find(y => y.clave === 'cl_nick'); return x ? Number(x.precio) : null; }catch(e){ return null; } };
    // ── Stock visible (público): likes y Craftland. Con sesión de admin devuelve además el detalle del proveedor ──
    // ── Servidor 2 (público): precio por unidad, mínimo/máximo y stock SUR / US de Caja EVO, Token EVO y Pase Booyah ──
    if(a === 'hz_info'){
      if(limite('hzi|' + ip, 40, 60000)) return enviar(res, { ok: false, code: 'limite' }, 429);
      if(!HZ.configurado()) return enviar(res, { ok: false, code: 'sin_configurar' });
      const sk = await HZ.stock(false).catch(() => ({ ok: false }));
      if(!sk.ok) return enviar(res, { ok: false, code: 'proveedor' });
      const cfgI = await hzCfg(); cfgI.pre_on = (await modsLeer(false)).hz_preventa !== false;
      return enviar(res, { ok: true, productos: hzPublico(sk, cfgI) });
    }
    if(a === 'modulos'){
      if(limite('mod|' + ip, 60, 60000)) return enviar(res, { ok: true, modulos: MODS_DEF });
      return enviar(res, { ok: true, modulos: await modsLeer(false) });
    }
    // ── Compras en vivo (público): últimas compras entregadas. Solo producto, ID del jugador CENSURADO y hora; nunca usuario, precio ni proveedor ──
    if(a === 'en_vivo'){
      if(limite('viv|' + ip, 30, 60000)) return enviar(res, { ok: false, code: 'limite' }, 429);
      if(!global.__viv || Date.now() - global.__viv.t > 60000){
        const tapa = id => { const d = String(id || '').replace(/\D/g, ''); return d.length >= 6 ? d.slice(0, 3) + '•'.repeat(d.length - 5) + d.slice(-2) : (d ? '•••' : ''); };
        const tipoDe = t => { t = String(t || '').toLowerCase(); return /diamant/.test(t) ? 'diamantes' : /fragment|token/.test(t) ? 'fragmentos' : /caja/.test(t) ? 'cajas' : /booyah|pase/.test(t) ? 'pases' : /like/.test(t) ? 'likes' : /tarjeta|semanal|mensual/.test(t) ? 'tarjetas' : /nivel/.test(t) ? 'niveles' : /robux|roblox/.test(t) ? 'robux' : 'otros'; };
        const limpio = t => String(t || '').replace(/\s*\((?:[^)]*\d{5,}[^)]*)\)/g, '').replace(/\b\d{7,}\b/g, '').replace(/\s+/g, ' ').trim().slice(0, 70);
        // "1.060 Diamantes + 106 Bono (AUTO) #12" → "1,060 + 106 de bonus"; sin etiquetas internas (AUTO, MANUAL, VERIFICAR…)
        const diamTxt = t => { const m = /(\d[\d.,]*)\s*diamantes?\s*\+\s*(\d[\d.,]*)\s*(?:de\s*)?(?:bono|bonus)/i.exec(t); if(m){ const n = x => Number(String(x).replace(/[.,]/g, '')).toLocaleString('en-US'); return n(m[1]) + ' + ' + n(m[2]) + ' de bonus'; } const s2 = /(\d[\d.,]*)\s*diamantes?/i.exec(t); return s2 ? Number(String(s2[1]).replace(/[.,]/g, '')).toLocaleString('en-US') + ' diamantes' : null; };
        const quitaEtq = t => String(t || '').replace(/\s*\((?:AUTO|MANUAL|SIN VERIFICAR|ID NO VERIFICADO|[^)]*VERIFICAR[^)]*|DUPLICADA[^)]*)\)/gi, '').replace(/\s*#\d+\s*$/, '').replace(/\s*·\s*\d+\/\d+\s*$/, '').trim();
        const out = [];
        try{ const r = await rest('pedidos?estado=eq.completado&select=producto,cantidad,ff_id,created_at&order=created_at.desc&limit=25');
          (Array.isArray(r.json) ? r.json : []).forEach(x => { const n = limpio(quitaEtq(x.producto)); if(!n) return; const tp = tipoDe(n); if(tp === 'likes') return; const dt = tp === 'diamantes' ? diamTxt(n) : null; out.push({ producto: dt || n, cantidad: !dt && Number(x.cantidad) > 1 ? Number(x.cantidad) : null, tipo: tp, id: tapa(x.ff_id), t: x.created_at }); }); }catch(e){}
        try{ const r = await rest('ordenes_saldo_items?estado=eq.completada&select=nombre,grupo,ff_id,actualizada&order=actualizada.desc&limit=25');
          (Array.isArray(r.json) ? r.json : []).forEach(x => { const n = limpio(quitaEtq(x.nombre)); if(n) out.push({ producto: n, cantidad: null, tipo: tipoDe(n + ' ' + (x.grupo || '')), id: tapa(x.ff_id), t: x.actualizada }); }); }catch(e){}
        out.sort((m, n) => Date.parse(n.t || 0) - Date.parse(m.t || 0));
        global.__viv = { t: Date.now(), l: out.filter(x => x.t).slice(0, 20) };
      }
      return enviar(res, { ok: true, compras: global.__viv.l });
    }
    // ───────── Seguimiento de Craftland en tiempo real (público, con el código del pedido; nunca muestra al proveedor) ─────────
    // ── Rankings públicos de Cajas y fragmentos y de Craftland (top 10 por periodo, hora de México) ──
    if(a === 'ranking_cat'){
      if(limite('rk|' + ip, 60, 60000)) return enviar(res, { ok: false, code: 'limite', message: 'Espera unos segundos.' }, 429);
      const cat = b.cat === 'craftland' ? 'craftland' : 'cajas', per = ['dia', 'semana', 'mes'].includes(b.periodo) ? b.periodo : 'historico';
      const C = (global.__rkc || (global.__rkc = new Map())), k = cat + '|' + per, x = C.get(k);
      if(x && Date.now() - x.t < 60000) return enviar(res, x.v);
      const v = await rankingCat(cat, per).catch(() => ({ ok: false, code: 'error', message: 'Ranking no disponible por ahora.' }));
      if(v.ok) C.set(k, { t: Date.now(), v });
      return enviar(res, v);
    }
    // ── Craftland (público): los paquetes con precio y stock, para elegir antes de poner el ID ──
    if(a === 'cl_paquetes'){
      if(limite('clq|' + ip, 60, 60000)) return enviar(res, { ok: false, code: 'limite', message: 'Espera unos segundos.' }, 429);
      const C = (global.__clq || (global.__clq = { t: 0, v: null }));
      if(C.v && Date.now() - C.t < 30000) return enviar(res, C.v);
      await clAsegurar().catch(() => {});
      const k = await leerCatalogo(), paqs = (k.productos || []).filter(x => /^cl_(nick|60|120|240)$/.test(x.clave) && x.activo !== false).sort((x, y) => CRAFT.nivelDe(x.clave) - CRAFT.nivelDe(y.clave));
      const [dsp, sk] = await Promise.all([CRAFT.disponible().catch(() => ({ ok: false })), CRAFT.stockInfo().catch(() => ({ ok: false }))]);
      const v = { ok: true, disponible: !!dsp.ok, motivo: dsp.ok ? null : (dsp.message || 'Sin stock por ahora.'),
        paquetes: paqs.map(x => { const n = CRAFT.nivelDe(x.clave), nv = sk.ok && sk.niveles ? sk.niveles[n] : null; return { clave: x.clave, nivel: n, nombre: x.nombre, precio: Number(x.precio), disponible: !!dsp.ok && (!nv || nv.disponible), unidades: nv && nv.unidades != null ? nv.unidades : null }; }) };
      C.t = Date.now(); C.v = v; return enviar(res, v);
    }
    if(a === 'cl_seguir'){
      if(limite('sg|' + ip, 40, 60000)) return enviar(res, { ok: false, code: 'limite', message: 'Espera unos segundos.' }, 429);
      const code = String(b.code || '').replace(/^CL-/i, '').slice(0, 60), c = (global.__sgc || (global.__sgc = new Map())), x = c.get(code);
      if(x && Date.now() - x.t < 8000) return enviar(res, x.v);
      const v = await CRAFT.seguir(code).catch(() => ({ ok: false, code: 'proveedor', message: 'No se pudo consultar. Intenta en un momento.' }));
      // Perfil del jugador para la tarjeta (foto, nivel, likes, región): se lee una vez cada 10 min por ID
      if(v.ok && v._pid){
        const P = (global.__segPf || (global.__segPf = new Map())), pc = P.get(v._pid);
        let pf = pc && Date.now() - pc.t < 600000 ? pc.pf : null;
        if(!pf){
          const [jj, fp] = await Promise.all([conTope(CRAFT.jugador(v._pid).catch(() => null), 7000), conTope(ffPerfilDe(v._pid).catch(() => null), 7000)]);
          const q = fp && fp.ok ? fp.perfil : {};
          pf = { avatar: q.avatar || null, region: q.region || null, nivel: q.nivel != null ? q.nivel : (jj && jj.ok ? jj.nivel : null), likes: q.likes != null ? q.likes : null };
          if(P.size > 500) P.clear(); P.set(v._pid, { t: Date.now(), pf });
        }
        v.perfil = pf; if(v.nivel == null) v.nivel = pf.nivel; if(v.likes == null) v.likes = pf.likes;
      }
      if(v.ok || v.code === 'no_existe'){ if(c.size > 500) c.clear(); c.set(code, { t: Date.now(), v }); }
      return enviar(res, v);
    }
    if(a === 'stock_servicios' || a === 'admin_stock'){
      const adm = a === 'admin_stock';
      if(adm && !S.verificar(b.token)) return enviar(res, { ok: false, code: 'sesion_invalida', message: 'Tu sesión del panel venció. Entra de nuevo.' }, 401);
      if(!adm && limite('stk|' + ip, 40, 60000)) return enviar(res, { ok: false, code: 'limite', message: 'Espera un momento.' }, 429);
      if(!global.__stk || Date.now() - global.__stk.t > (adm ? 8000 : 45000) || global.__stk.adm !== adm){
        const md = await modsLeer(false), apag = Promise.resolve({ ok: false, code: 'apagado' });
        const tj = Date.now(), [lk, cf, pj, hx, co] = await Promise.all([(md.likescred || md.likes || adm) ? LK.creditos().catch(() => ({ ok: false })) : apag, (md.craftland || adm) ? CRAFT.stockInfo().catch(() => ({ ok: false })) : apag, paseStock(!!process.env.LOJAFF_API_KEY).catch(() => ({ ok: false, ms: Date.now() - tj })), HZ.stock().catch(() => ({ ok: false })), llamarProveedor({ action: 'stock_regalos' }, req).catch(() => ({ ok: false }))]);
        // Servidor 2: precios automáticos (como máximo cada 10 min y solo si "auto" está activo)
        try{ if(HZ.configurado() && Date.now() - (global.__hzSyncT || 0) > 600000){ global.__hzSyncT = Date.now(); const hc = await hzCfg(); if(hc.auto) await hzSync().catch(() => {}); } }catch(e){}
        // Servidor 1 de cajas y fragmentos: total y disponibilidad (del proveedor actual)
        const cof = g => { if(!co || !co.ok || !co.stock) return { ok: false }; const ks = Object.keys(co.stock).filter(k => k.indexOf(g === 'caja' ? 'cj' : 'fa') === 0), v = ks.map(k => co.stock[k]); const t = co.total ? co.total[g] : null; return { ok: !!v.length, total: t == null ? null : Number(t), disponible: v.some(x => x === 'ok'), todos: v.every(x => x === 'ok') }; };
        global.__stk = { t: Date.now(), adm, v: { ok: true,
          likes: { ok: !!lk.ok, restantes: lk.ok ? lk.restantes : null, disponible: lk.ok ? (lk.restantes == null ? true : lk.restantes > 0) : null },
          craftland: { ok: !!cf.ok, disponible: cf.ok ? cf.disponible : null, unidades: cf.ok ? cf.unidades : null, niveles: cf.ok ? cf.niveles : null },
          pase: { ok: !!pj.ok, unidades: pj.ok ? pj.unidades : null, visibles: pj.ok ? pj.visibles : null, disponible: pj.ok && pj.unidades != null ? pj.unidades > 0 : null, ms: pj.ms == null ? null : pj.ms },
          hexz: hx && hx.ok ? { ok: true, caja: hzPub(hx.caja), fragmento: hzPub(hx.fragmento), pase: hzPub(hx.pase) } : { ok: false, code: (hx && hx.code) || 'error' },
          co: { caja: cof('caja'), fragmento: cof('fragmento') },
          precio_likes_2000: await lkPrecioPub(), precio_craftland: await clPrecioPub(),
          detalle: adm ? { likes: lk, craftland: cf, pase: pj, hexz: hx, co } : undefined, ts: Date.now() } };
      }
      const vb = Object.assign({}, global.__stk.v), bl = await agotadoClaves().catch(() => ({}));
      vb.bloqueados = bl; if(bl.pase || bl.pase_oferta) vb.pase = Object.assign({}, vb.pase, { ok: true, unidades: 0, visibles: 0, disponible: false });
      return enviar(res, vb);
    }
    // ═════════════ ADMINISTRADOR ═════════════
    if(a.slice(0, 6) === 'admin_'){
      const d = S.verificar(b.token);
      if(!d) return enviar(res, { ok: false, code: 'sesion_invalida', message: 'Tu sesión del panel venció. Entra de nuevo.' }, 401);
      const adm = String(d.u || 'admin').slice(0, 80);
      if(/^admin_api_(lista|crear|renovar|revocar)$/.test(a)) return AV1.admin({ rest, enviar, res, telegram, esc }, a, b, adm);
      if(a === 'admin_cuentas'){
        const e = CV_ESTADOS.includes(b.estado) ? '&estado=eq.' + b.estado : '';
        const r = await rest('cuentas_venta?id=gt.0' + e + '&select=id,username,propia,titulo,descripcion,precio,vinculacion,contacto,fotos,estado,motivo,creada&order=creada.desc&limit=200');
        const rq = await rest('cuentas_venta?estado=eq.revision&select=id'), rn = await rest('cuentas_interes?estado=eq.nuevo&select=id'), ri = await rest('cuentas_interes?estado=in.(nuevo,en_trato)&select=cuenta_id'), cnt = {};
        (Array.isArray(ri.json) ? ri.json : []).forEach(i => { cnt[i.cuenta_id] = (cnt[i.cuenta_id] || 0) + 1; });
        return enviar(res, { ok: true, en_revision: Array.isArray(rq.json) ? rq.json.length : 0, intereses_nuevos: Array.isArray(rn.json) ? rn.json.length : 0, cuentas: (Array.isArray(r.json) ? r.json : []).map(x => Object.assign(cvPublico(x), { descripcion: x.descripcion || '', fotos: x.fotos || [], estado: x.estado, motivo: x.motivo || null, usuario: x.username, propia: !!x.propia, contacto: x.contacto || '', interesados: cnt[x.id] || 0 })) });
      }
      if(a === 'admin_intereses'){
        const e = ['nuevo', 'en_trato', 'cerrado', 'descartado'].includes(b.estado) ? '&estado=eq.' + b.estado : '';
        const r = await rest('cuentas_interes?id=gt.0' + e + '&select=id,cuenta_id,username,contacto,mensaje,estado,creada&order=creada.desc&limit=200'), l = Array.isArray(r.json) ? r.json : [];
        const ids = Array.from(new Set(l.map(x => x.cuenta_id))), cu = {};
        if(ids.length){ const rc = await rest('cuentas_venta?id=in.(' + ids.join(',') + ')&select=id,titulo,precio,username,contacto,propia,estado'); (Array.isArray(rc.json) ? rc.json : []).forEach(c => { cu[c.id] = c; }); }
        return enviar(res, { ok: true, intereses: l.map(x => { const c = cu[x.cuenta_id] || {}; return { id: x.id, cuenta_id: x.cuenta_id, codigo: 'CV' + x.cuenta_id, titulo: c.titulo || '(cuenta borrada)', precio: Number(c.precio) || 0, cuenta_estado: c.estado || null, vendedor: c.propia ? 'CiberStore' : (c.username || ''), vendedor_contacto: c.contacto || '', propia: !!c.propia, comprador: x.username, comprador_contacto: x.contacto, mensaje: x.mensaje || '', estado: x.estado, creada: x.creada }; }) });
      }
      if(a === 'admin_interes_estado'){
        const id = Number(b.id), est = String(b.estado || ''); if(!(id > 0) || !['nuevo', 'en_trato', 'cerrado', 'descartado'].includes(est)) return enviar(res, { ok: false, code: 'solicitud', message: 'Datos inválidos' });
        const r = await rest('cuentas_interes?id=eq.' + id, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: J({ estado: est }) });
        return enviar(res, r.status >= 400 ? { ok: false, code: 'db', message: 'No se pudo guardar' } : { ok: true });
      }
      if(a === 'admin_cuenta_estado'){
        const id = Number(b.id), est = String(b.estado || ''); if(!(id > 0) || !CV_ESTADOS.includes(est)) return enviar(res, { ok: false, code: 'solicitud', message: 'Datos inválidos' });
        const r = await rest('cuentas_venta?id=eq.' + id, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: J({ estado: est, motivo: est === 'rechazada' ? (limpio(b.motivo, 200) || null) : null, actualizada: new Date().toISOString() }) });
        return enviar(res, r.status >= 400 ? { ok: false, code: 'db', message: 'No se pudo guardar' } : { ok: true });
      }
      if(a === 'admin_cuenta_borrar'){
        const id = Number(b.id); if(!(id > 0)) return enviar(res, { ok: false, code: 'solicitud', message: 'Cuenta inválida' });
        const rc = await rest('cuentas_venta?id=eq.' + id + '&select=fotos&limit=1'), c0 = Array.isArray(rc.json) ? rc.json[0] : null;
        await rest('cuentas_venta?id=eq.' + id, { method: 'DELETE' }); if(c0) await cvBorrarFotos(c0.fotos);
        return enviar(res, { ok: true });
      }
      if(a === 'admin_cuenta_crear') return enviar(res, await cvCrear({ id: 'admin', username: adm }, b, true));
      if(a === 'admin_ganancias') return enviar(res, await calcularGanancias(b.periodo || Number(b.dias) || 7));
      if(a === 'admin_ganancia_margenes'){
        const m = {}; for(const k of Object.keys(GN_CATS)){ const v = b.margenes && b.margenes[k]; if(v === '' || v === null || v === undefined) continue; const n = Number(v); if(!(n > 0 && n < 100)) return enviar(res, { ok: false, code: 'solicitud', message: 'El % de ' + GN_CATS[k] + ' debe estar entre 0 y 100' }); m[k] = Math.round(n * 100) / 100; }
        const w = await rest('estado_config?on_conflict=clave', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: J([{ clave: 'ganancia_margenes', valor: JSON.stringify(m) }]) });
        if(w.status >= 400) return enviar(res, { ok: false, code: 'db', message: 'No se pudo guardar (tabla estado_config)' });
        delete global.__gnctx; delete global.__gncache; return enviar(res, { ok: true, margenes: m });
      }
      if(a === 'admin_estado'){
        if(limite('es|' + adm, 60, 60000)) return enviar(res, { ok: false, code: 'limite', message: 'Demasiadas consultas, espera un momento' }, 429);
        const out = await E.estado({ rest, db }, { forzar: b.forzar === true });
        // Stock + latencia de los proveedores que informan cantidad (Likes 2K, Craftland, Pase Booyah). Se mide cada llamada; caché de 20 s
        try{
          if(!global.__stkMs || Date.now() - global.__stkMs.t > 20000){
            const med = async (fn) => { const t0 = Date.now(); let r; try{ r = await fn(); }catch(e){ r = { ok: false, code: 'proveedor' }; } return Object.assign({}, r, { ms: Date.now() - t0 }); };
            const [lk, cf, pj] = await Promise.all([med(() => LK.creditos()), med(() => CRAFT.stockInfo()), med(() => paseStock(!!process.env.LOJAFF_API_KEY))]);
            const f = (r, stock, unidad) => ({ ok: !!r.ok, ms: r.ms, stock: r.ok ? stock : null, unidad, disponible: r.ok ? (stock == null ? true : stock > 0) : null, motivo: r.ok ? null : (r.code || 'proveedor') });
            global.__stkMs = { t: Date.now(), v: { likes2k: f(lk, lk.restantes, 'likes'), craftland: Object.assign(f(cf, cf.unidades, 'nicks'), cf.ok ? { disponible: cf.disponible } : {}), pase: f(pj, pj.unidades, 'pases') } };
          }
          out.stock = global.__stkMs.v;
        }catch(e){ out.stock = null; }
        try{ const m = await agotadoMapa(true), kc = await leerCatalogo().catch(() => ({ productos: [] })); out.agotados = Object.keys(m).filter(k => agotadoVigente(m, k)).map(k => ({ srv: k, nombre: ((kc.productos || []).filter(x => x.srv === k).map(x => x.nombre)[0]) || k, hasta: m[k].hasta, motivo: m[k].motivo || '' })); }catch(e){ out.agotados = []; }
        return enviar(res, out);
      }
      if(a === 'admin_modulos'){
        if(b.modulos && typeof b.modulos === 'object'){
          const m = modsLimpios(b.modulos);
          const w = await rest('estado_config?on_conflict=clave', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: J([{ clave: 'modulos', valor: JSON.stringify(m), actualizado: new Date().toISOString() }]) });
          if(w.status >= 400){
            const w2 = await rest('estado_config?on_conflict=clave', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: J([{ clave: 'modulos', valor: JSON.stringify(m) }]) });
            if(w2.status >= 400) return enviar(res, { ok: false, code: 'db', message: 'No se pudo guardar (tabla estado_config)' });
          }
          global.__mods = { t: Date.now(), v: m };
        }
        return enviar(res, { ok: true, modulos: await modsLeer(!b.modulos) });
      }
      // ───────── Panel admin 2.0: proveedores, catálogos, pases y costos (solo lectura, salvo el costo manual) ─────────
      if(a === 'admin_proveedores'){
        if(limite('pv|' + adm, 30, 60000)) return enviar(res, { ok: false, code: 'limite', message: 'Espera un momento' }, 429);
        return enviar(res, await PA.resumen().catch(() => ({ ok: false, message: 'No se pudo consultar a los proveedores' })));
      }
      if(a === 'admin_prov_catalogo'){
        if(limite('pc|' + adm, 30, 60000)) return enviar(res, { ok: false, code: 'limite', message: 'Espera un momento' }, 429);
        const pv = ['hexz', 'co', 'lojaff'].includes(b.prov) ? b.prov : 'hexz';
        const c = await PA.catalogo(pv, b.forzar === true).catch(() => ({ ok: false, code: 'proveedor' }));
        return enviar(res, Object.assign({ prov: pv, configurado: PA.configurado(pv) }, c));
      }
      if(a === 'admin_pases_prov'){
        if(limite('pb|' + adm, 30, 60000)) return enviar(res, { ok: false, code: 'limite', message: 'Espera un momento' }, 429);
        const [ps, rc] = await Promise.all([PA.pases().catch(() => ({ ok: false })), rest('catalogo_checkout?grupo=eq.pase&select=clave,nombre,precio,activo,srv&order=orden.asc')]);
        return enviar(res, Object.assign({}, ps, { tc: HZ.TC(), venta: Array.isArray(rc.json) ? rc.json.map(x => ({ clave: x.clave, nombre: x.nombre, precio: Number(x.precio), activo: x.activo !== false, srv: x.srv || null })) : [] }));
      }
      if(a === 'admin_costos'){
        if(limite('ct|' + adm, 30, 60000)) return enviar(res, { ok: false, code: 'limite', message: 'Espera un momento' }, 429);
        const [dm, cat, hs, man] = await Promise.all([
          PA.costosDiamantes().catch(() => ({ ok: false })),
          rest('catalogo_checkout?select=clave,nombre,grupo,precio,activo,srv,orden&order=orden.asc'),
          HZ.configurado() ? HZ.stock().catch(() => ({ ok: false })) : Promise.resolve({ ok: false }),
          rest('estado_config?clave=eq.costos_manuales&select=valor&limit=1')
        ]);
        let manual = {}; try{ const v = Array.isArray(man.json) && man.json[0] ? man.json[0].valor : null; manual = v ? (typeof v === 'string' ? JSON.parse(v) : v) : {}; }catch(e){ manual = {}; }
        const prods = (Array.isArray(cat.json) ? cat.json : []).map(x => {
          let costo = null, fuente = null; const sp = HZ.spDe(x.clave);
          if(sp && hs && hs.ok && hs[sp[0]] && hs[sp[0]].ok && hs[sp[0]].precio_usd > 0){ costo = Math.round(hs[sp[0]].precio_usd * sp[1] * 10000) / 10000; fuente = 'Hexz'; }
          if(manual[x.clave] != null){ costo = Number(manual[x.clave]); fuente = 'manual'; }
          return { clave: x.clave, nombre: x.nombre, grupo: x.grupo, precio: Number(x.precio), activo: x.activo !== false, costo_usd: costo, fuente, unidad: sp ? (hs && hs.ok && hs[sp[0]] && hs[sp[0]].precio_usd) || null : null, cantidad: sp ? sp[1] : null };
        });
        const hcf = await hzCfg().catch(() => null), hz1 = {};
        ['caja', 'fragmento', 'pase'].forEach(t => { const x = hs && hs.ok && hs[t]; hz1[t] = { costo_usd: x && x.ok && x.precio_usd > 0 ? x.precio_usd : null, total: x && x.ok ? x.total : null, disponible: !!(x && x.ok && x.disponible) }; });
        return enviar(res, { ok: true, diamantes: dm, productos: prods, manual, tc_respaldo: TC_GAN, unidad: { tc: HZ.TC(), precios: hcf ? hcf.precios : null, hexz: hz1 } });
      }
      if(a === 'admin_costo_manual'){
        const k = String(b.clave || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40); if(!k) return enviar(res, { ok: false, code: 'solicitud', message: 'Producto inválido' });
        const v = b.usd === null || b.usd === '' ? null : Number(b.usd); if(v !== null && !(isFinite(v) && v >= 0 && v < 10000)) return enviar(res, { ok: false, code: 'solicitud', message: 'Costo inválido' });
        const rm = await rest('estado_config?clave=eq.costos_manuales&select=valor&limit=1'); let m = {}; try{ const x = Array.isArray(rm.json) && rm.json[0] ? rm.json[0].valor : null; m = x ? (typeof x === 'string' ? JSON.parse(x) : x) : {}; }catch(e){ m = {}; }
        if(v === null) delete m[k]; else m[k] = Math.round(v * 10000) / 10000;
        const w = await rest('estado_config?on_conflict=clave', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: J([{ clave: 'costos_manuales', valor: JSON.stringify(m) }]) });
        delete global.__gnctx; delete global.__gncache;
        return enviar(res, w.status >= 400 ? { ok: false, code: 'db', message: 'No se pudo guardar (tabla estado_config)' } : { ok: true, manual: m });
      }
      if(a === 'admin_pedidos'){
        // Búsqueda en TODOS los pedidos: número (#1003), usuario, ID de Free Fire o producto. Paginado de 50 en 50.
        if(limite('pd|' + adm, 90, 60000)) return enviar(res, { ok: false, code: 'limite', message: 'Espera un momento' }, 429);
        const q = String(b.q || '').trim().replace(/^#/, '').slice(0, 60), est = ['pendiente', 'procesando', 'enviado', 'completado', 'rechazado'].includes(b.estado) ? b.estado : '';
        const lim = 50, off = Math.max(0, Math.min(100000, Math.floor(Number(b.offset) || 0)));
        let f = est ? '&estado=eq.' + est : '';
        if(q){
          const t = q.replace(/[,()*%\\"]/g, ' ').trim(), like = encodeURIComponent('*' + t + '*');
          if(/^\d{1,9}$/.test(t)) f += '&or=(id.eq.' + t + ',ff_id.eq.' + t + ')';
          else if(/^\d{10,22}$/.test(t)) f += '&ff_id=eq.' + t;
          else if(t) f += '&or=(username.ilike.' + like + ',producto.ilike.' + like + ')';
        }
        const sel = 'id,username,producto,cantidad,tipo,ff_id,precio,estado,created_at';
        const r = await db('/rest/v1/pedidos?select=' + sel + f + '&order=id.desc&limit=' + lim + '&offset=' + off, { headers: { Prefer: 'count=exact' } });
        if(r.status >= 400 || !Array.isArray(r.json)) return enviar(res, { ok: false, code: 'db', message: 'No se pudieron leer los pedidos' });
        let total = null; try{ const cr = r.headers && (r.headers.get ? r.headers.get('content-range') : r.headers['content-range']); if(cr) total = Number(String(cr).split('/')[1]); }catch(e){}
        return enviar(res, { ok: true, pedidos: r.json, total: isFinite(total) ? total : null, offset: off, mas: r.json.length === lim });
      }
      if(a === 'admin_hexz'){
        if(limite('hz|' + adm, 30, 60000)) return enviar(res, { ok: false, code: 'limite', message: 'Espera un momento' }, 429);
        const acc = String(b.accion || 'ver'); let cfg = await hzCfg(), sync = null;
        if(acc === 'guardar'){
          const mk = Number(b.markup); if(!(isFinite(mk) && mk >= 0 && mk <= 300)) return enviar(res, { ok: false, code: 'solicitud', message: 'El porcentaje debe estar entre 0 y 300' });
          cfg.markup = Math.round(mk * 100) / 100; if(b.auto !== undefined) cfg.auto = b.auto === true || b.auto === 'true';
          if(b.precios && typeof b.precios === 'object'){
            for(const k of Object.keys(HZ_PRECIO_BASE)){ if(b.precios[k] === undefined) continue; const v = b.precios[k] === '' || b.precios[k] === null ? null : Number(b.precios[k]);
              if(v !== null && !(isFinite(v) && v > 0 && v < 1000)) return enviar(res, { ok: false, code: 'solicitud', message: 'Precio inválido para ' + HZ_NOMBRE[k] }); cfg.precios[k] = v === null ? null : Math.round(v * 10000) / 10000; }
          }
          if(b.tc_fijo !== undefined){ const t = b.tc_fijo === '' || b.tc_fijo === null ? null : Number(b.tc_fijo); if(t !== null && !(t > 10 && t < 40)) return enviar(res, { ok: false, code: 'solicitud', message: 'El tipo de cambio debe estar entre 10 y 40 pesos' }); cfg.tc_fijo = t === null ? null : Math.round(t * 10000) / 10000; if(t === null){ if(TC_ENV) process.env.HEXZ_TC = TC_ENV; else delete process.env.HEXZ_TC; } }
          if(b.reserva_pases !== undefined){ const rv = b.reserva_pases === '' || b.reserva_pases === null ? 0 : Number(b.reserva_pases); if(!(isFinite(rv) && rv >= 0 && rv <= 100000)) return enviar(res, { ok: false, code: 'solicitud', message: 'La reserva para pases debe ser 0 o más dólares' }); cfg.reserva_pases = Math.round(rv * 100) / 100; }
          cfg.tca = 0; await hzCfgGuardar(cfg);
        }
        if(acc === 'sincronizar' || (acc === 'guardar' && cfg.auto)) sync = await hzSync();
        else if(acc === 'guardar') sync = await regSync(await hzCfg());
        cfg = await hzCfg();
        const sk = HZ.configurado() ? await HZ.stock(true).catch(() => ({ ok: false })) : { ok: false, code: 'sin_configurar' };
        const rr = await rest('catalogo_checkout?clave=like.hz_*&order=orden.asc&select=clave,nombre,precio,activo');
        const saldoHz = HZ.configurado() ? await HZ.saldoUSD(true).catch(() => null) : null;
        return enviar(res, { ok: true, configurado: HZ.configurado(), modo: HZ.directo() ? 'directo' : 'puente', cfg, tc: HZ.TC(), saldo_hz: saldoHz, stock: sk, venta: sk && sk.ok ? hzPublico(sk, cfg) : null, sync, productos: Array.isArray(rr.json) ? rr.json.map(x => ({ clave: x.clave, nombre: x.nombre, precio: Number(x.precio), activo: x.activo })) : [] });
      }
      if(a === 'admin_agotado_reabrir'){
        const srv = String(b.srv || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40); if(!srv) return enviar(res, { ok: false, code: 'solicitud', message: 'Producto inválido' });
        await agotadoQuitar(srv); return enviar(res, { ok: true });
      }
      // ───────── Pases Booyah: quién compró, desde una fecha/hora (por defecto 30 nov 2026, 11:00 pm hora de México) ─────────
      // Proveedor 2 del Pase (respaldo): resumen, cuentas y reservas para el panel admin
      if(a === 'admin_pase_panel'){
        if(limite('pp|' + adm, 30, 60000)) return enviar(res, { ok: false, code: 'limite', message: 'Espera un momento' }, 429);
        return enviar(res, Object.assign({}, await P2.panel().catch(() => ({ ok: false, code: 'proveedor' })), { stock_total: await paseStock(false).then(x => x.ok ? x.unidades : null).catch(() => null) }));
      }
      if(a === 'admin_pase_reservar'){
        if(limite('pr|' + adm, 10, 60000)) return enviar(res, { ok: false, code: 'limite', message: 'Espera un momento' }, 429);
        if(!P2.configurado()) return enviar(res, { ok: false, code: 'sin_configurar', message: 'Falta PASE2_KEY en Vercel' });
        const ids = [...new Set(String(b.ids || '').split(/[\s,;]+/).map(x => x.replace(/\D/g, '')).filter(Boolean))].slice(0, 50);
        if(!ids.length) return enviar(res, { ok: false, code: 'solicitud', message: 'Escribe al menos un ID' });
        const out = []; for(const id of ids){ const r = await P2.reservar(id, b.mensaje); out.push({ ff_id: id, ok: !!r.ok, error: r.ok ? null : String(r.error || '').slice(0, 120) }); if(r.dudoso) break; }
        telegram('📅 <b>Reservas de Pase (admin)</b>\n' + out.filter(x => x.ok).length + ' de ' + out.length + ' reservadas');
        return enviar(res, { ok: true, resultados: out });
      }
      if(a === 'admin_pase_reserva_cancelar'){
        const id = String(b.id || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40); if(!id) return enviar(res, { ok: false, code: 'solicitud', message: 'Reserva inválida' });
        const r = await P2.cancelarReserva(id); return enviar(res, { ok: !!r.ok, message: r.ok ? null : (r.error || 'No se pudo cancelar') });
      }
      if(a === 'admin_pases'){
        if(limite('ps|' + adm, 60, 60000)) return enviar(res, { ok: false, code: 'limite', message: 'Espera un momento' }, 429);
        let desde = Date.parse(String(b.desde || '2026-12-01T05:00:00Z')); if(!isFinite(desde)) desde = Date.parse('2026-12-01T05:00:00Z');
        const x = await cargarOrdenes('creada=gte.' + encodeURIComponent(new Date(desde).toISOString()), '&limit=1000');
        if(x.error) return enviar(res, { ok: false, code: 'db', message: 'Falta ejecutar checkout_saldo.sql en Supabase' });
        const filas = [];
        x.os.forEach(o => {
          const ar = armar(o, x.items, x.peds, true);
          ar.items.filter(i => i.grupo === 'pase').forEach(i => filas.push({ item_id: i.id, orden: ar.codigo, usuario: o.username, ff_id: i.ff_id, producto: i.nombre, precio: i.precio, creada: o.creada, actualizada: i.actualizada, fase: i.fase, estado: i.estado, entrega: i.entrega, error: i.error }));
        });
        filas.sort((p, q) => String(q.creada).localeCompare(String(p.creada)) || q.item_id - p.item_id);
        const act = filas.filter(f => f.fase !== 'reembolsado'), por = {};
        act.forEach(f => { const u = por[f.usuario] || (por[f.usuario] = { usuario: f.usuario, pases: 0, total: 0, ultima: f.creada }); u.pases++; u.total += f.precio; if(String(f.creada) > String(u.ultima)) u.ultima = f.creada; });
        return enviar(res, { ok: true, desde: new Date(desde).toISOString(), filas, resumen: { unidades: act.length, ingresos: act.reduce((t, f) => t + f.precio, 0), compradores: Object.keys(por).length, entregados: act.filter(f => f.fase === 'entregado').length, pendientes: act.filter(f => f.fase !== 'entregado').length, reembolsados: filas.length - act.length }, compradores: Object.keys(por).map(k => por[k]).sort((p, q) => q.pases - p.pases) });
      }
      // ───────── Likes 2K con créditos: admin ─────────
      if(a === 'admin_lc_buscar'){
        if(limite('lcb|' + adm, 60, 60000)) return enviar(res, { ok: false, code: 'limite', message: 'Espera un momento' }, 429);
        const q = String(b.q || '').replace(/[^\w.\-@ ñÑáéíóúÁÉÍÓÚ]/g, '').trim().slice(0, 40);
        let us = [];
        if(q){
          const r = await rest('profiles?or=(username.ilike.*' + encodeURIComponent(q) + '*,nombre.ilike.*' + encodeURIComponent(q) + '*)&select=id,username,nombre,whatsapp&limit=30');
          us = Array.isArray(r.json) ? r.json : [];
        } else {
          const r = await rest('likes_cred?creditos=gt.0&order=creditos.desc&limit=30');
          if(r.status >= 400) return enviar(res, { ok: false, code: 'db', message: 'Falta ejecutar likes_creditos.sql en Supabase.' });
          const ids = (Array.isArray(r.json) ? r.json : []).map(x => x.user_id);
          if(ids.length){ const r2 = await rest('profiles?id=in.(' + ids.map(encodeURIComponent).join(',') + ')&select=id,username,nombre,whatsapp'); us = Array.isArray(r2.json) ? r2.json : []; }
        }
        const cred = {};
        if(us.length){ const rc = await rest('likes_cred?user_id=in.(' + us.map(x => encodeURIComponent(x.id)).join(',') + ')'); if(rc.status >= 400) return enviar(res, { ok: false, code: 'db', message: 'Falta ejecutar likes_creditos.sql en Supabase.' }); (Array.isArray(rc.json) ? rc.json : []).forEach(x => { cred[x.user_id] = x.creditos; }); }
        return enviar(res, { ok: true, usuarios: us.map(x => ({ id: x.id, username: x.username, nombre: x.nombre || '', whatsapp: x.whatsapp || '', creditos: cred[x.id] || 0 })).sort((m, n) => n.creditos - m.creditos) });
      }
      if(a === 'admin_lc_ajustar'){
        if(limite('lca|' + adm, 60, 60000)) return enviar(res, { ok: false, code: 'limite', message: 'Espera un momento' }, 429);
        const delta = Math.trunc(Number(b.delta));
        if(!Number.isInteger(delta) || delta === 0 || Math.abs(delta) > 1000000) return enviar(res, { ok: false, code: 'solicitud', message: 'Escribe una cantidad de créditos distinta de 0 (puedes usar negativo para quitar).' });
        const r = await rpc('lc_admin_ajustar', { p_user: String(b.user_id || ''), p_delta: delta, p_nota: String(b.nota || '').replace(/[<>]/g, '').slice(0, 200), p_actor: adm });
        if(r.status >= 400 || !r.json || !r.json.ok){
          const m = msgErr(r);
          if(/usuario_no_existe/.test(m)) return enviar(res, { ok: false, code: 'usuario', message: 'Ese usuario no existe.' });
          if(/creditos_insuficientes/.test(m)) return enviar(res, { ok: false, code: 'creditos', message: 'No se puede: el cliente solo tiene ' + ((m.match(/creditos_insuficientes:(\d+)/) || [])[1] || 0) + ' créditos.' });
          if(/lc_admin_ajustar|does not exist|relation|schema cache/.test(m)) return enviar(res, { ok: false, code: 'db', message: 'Falta ejecutar likes_creditos.sql en Supabase.' });
          return enviar(res, { ok: false, code: 'db', message: 'No se pudo guardar: ' + (m || 'error') });
        }
        return enviar(res, { ok: true, username: r.json.username, antes: r.json.antes, creditos: r.json.creditos });
      }
      if(a === 'admin_lc_historial'){
        const uidh = encodeURIComponent(String(b.user_id || ''));
        const [m, e] = await Promise.all([rest('likes_cred_mov?user_id=eq.' + uidh + '&order=id.desc&limit=30'), rest('likes_cred_envio?user_id=eq.' + uidh + '&order=id.desc&limit=15')]);
        return enviar(res, { ok: true, movimientos: Array.isArray(m.json) ? m.json : [], envios: Array.isArray(e.json) ? e.json : [] });
      }
      if(a === 'admin_catalogo'){
        const r = await rest('catalogo_checkout?order=orden.asc&select=clave,nombre,grupo,precio,mayoreo_min,mayoreo_precio,max_cant,detalle,entrega,srv,activo,orden');
        if(r.status >= 400 || !Array.isArray(r.json)) return enviar(res, { ok: false, code: 'db', message: 'No se pudo leer el catálogo (¿corriste checkout_saldo.sql?)' });
        return enviar(res, { ok: true, productos: r.json.map(x => Object.assign({}, x, { precio: Number(x.precio), mayoreo_precio: x.mayoreo_precio == null ? null : Number(x.mayoreo_precio) })) });
      }
      if(a === 'admin_catalogo_guardar'){
        if(limite('cg|' + adm, 60, 60000)) return enviar(res, { ok: false, code: 'limite', message: 'Espera un momento' }, 429);
        const clave = String(b.clave || '');
        if(!/^[a-z0-9_]{1,40}$/i.test(clave)) return enviar(res, { ok: false, code: 'solicitud', message: 'Producto inválido' });
        const num = (v, min, max, ent) => { const n = Number(v); return (isFinite(n) && n >= min && n <= max && (!ent || Number.isInteger(n))) ? (ent ? n : Math.round(n * 100) / 100) : null; };
        const p = {};
        if(b.precio !== undefined){ const n = num(b.precio, 0.01, 100000); if(n == null) return enviar(res, { ok: false, code: 'solicitud', message: 'Precio inválido (debe ser mayor a 0)' }); p.precio = n; }
        if(b.mayoreo_min !== undefined || b.mayoreo_precio !== undefined){
          const mm = (b.mayoreo_min === null || b.mayoreo_min === '') ? null : num(b.mayoreo_min, 2, 1000, true), mp = (b.mayoreo_precio === null || b.mayoreo_precio === '') ? null : num(b.mayoreo_precio, 0.01, 100000);
          if((mm == null) !== (mp == null)) return enviar(res, { ok: false, code: 'solicitud', message: 'Mayoreo: llena cantidad mínima y precio, o deja ambos vacíos' });
          if(mm != null && p.precio != null && mp >= p.precio) return enviar(res, { ok: false, code: 'solicitud', message: 'El precio de mayoreo debe ser menor al normal' });
          p.mayoreo_min = mm; p.mayoreo_precio = mp;
        }
        if(b.max_cant !== undefined){ const n = num(b.max_cant, 1, 99, true); if(n == null) return enviar(res, { ok: false, code: 'solicitud', message: 'Máximo por compra: 1 a 99' }); p.max_cant = n; }
        if(b.nombre !== undefined){ const t = String(b.nombre).replace(/<[^>]*>/g, '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 80); if(!t) return enviar(res, { ok: false, code: 'solicitud', message: 'Nombre vacío' }); p.nombre = t; }
        if(b.detalle !== undefined) p.detalle = String(b.detalle).replace(/<[^>]*>/g, '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 200) || null;
        if(b.activo !== undefined) p.activo = b.activo === true || b.activo === 'true';
        if(b.orden !== undefined){ const n = num(b.orden, 0, 9999, true); if(n == null) return enviar(res, { ok: false, code: 'solicitud', message: 'Orden inválido' }); p.orden = n; }
        if(!Object.keys(p).length) return enviar(res, { ok: false, code: 'solicitud', message: 'Nada que guardar' });
        const r = await rest('catalogo_checkout?clave=eq.' + encodeURIComponent(clave), { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: J(p) });
        if(r.status >= 400) return enviar(res, { ok: false, code: 'db', message: 'No se pudo guardar' + (msgErr(r) ? ': ' + msgErr(r).slice(0, 140) : '') });
        if(!Array.isArray(r.json) || !r.json.length) return enviar(res, { ok: false, code: 'no_existe', message: 'No existe ese producto' });
        try{ delete global.__stk; }catch(e){}
        return enviar(res, { ok: true, producto: r.json[0] });
      }
      if(a === 'admin_estado_config') return enviar(res, await E.configurar({ rest, db }, b));
      if(a === 'admin_ordenes'){
        const est = ['pagada', 'entregando', 'verificar', 'parcial', 'reembolsada'].indexOf(b.estado) >= 0 ? '&estado=eq.' + b.estado : '';
        const lim = Math.max(1, Math.min(200, Number(b.limit) || 60));
        const x = await cargarOrdenes('id=gt.0' + est, '&limit=' + lim);
        if(x.error) return enviar(res, { ok: false, code: 'db', message: 'Falta ejecutar checkout_saldo.sql en Supabase' });
        return enviar(res, { ok: true, ordenes: x.os.map(o => Object.assign(armar(o, x.items, x.peds, true), { usuario: o.username, user_id: o.user_id, idem: o.idem })) });
      }
      // Auditoría: compara las unidades "completadas" con lo que dice el proveedor ahora (por si devolvió el saldo después)
      if(a === 'admin_auditar'){
        if(limite('au|' + adm, 10, 60000)) return enviar(res, { ok: false, code: 'limite', message: 'Espera un momento' }, 429);
        const dias = [1, 3, 7, 30].includes(Number(b.dias)) ? Number(b.dias) : 3, desde = new Date(Date.now() - dias * 86400000).toISOString(), off = Math.max(0, Math.min(2000, Number(b.offset) || 0));
        const ri = await rest('ordenes_saldo_items?entrega=eq.auto&estado=eq.completada&actualizada=gte.' + encodeURIComponent(desde) + '&select=id,orden_id,nombre,ff_id,precio,proveedor&order=id.desc&limit=30&offset=' + off);
        if(ri.status >= 400 || !Array.isArray(ri.json)) return enviar(res, { ok: false, code: 'db', message: 'No se pudieron leer las órdenes' });
        const its = ri.json, sosp = []; let revisadas = 0, sin = 0, nocons = 0;
        const un = async i => {
          const opv = i.proveedor && i.proveedor.order_id; if(!opv){ sin++; return; }
          const pr = await llamarProveedor({ action: 'estado', order_id: opv }, req);
          if(!(pr && pr.success)){ nocons++; return; }
          revisadas++; if(pr.status === 'REFUNDED' || pr.status === 'FAILED') sosp.push({ item_id: i.id, orden_id: i.orden_id, codigo: 'OS' + i.orden_id, nombre: i.nombre, ff_id: i.ff_id, precio: Number(i.precio) || 0, proveedor: pr.status, referencia: pr.reference || (i.proveedor && i.proveedor.reference) || '' });
        };
        for(let k = 0; k < its.length; k += 5) await Promise.all(its.slice(k, k + 5).map(un));
        if(sosp.length){ const ro = await rest('ordenes_saldo?id=in.(' + Array.from(new Set(sosp.map(x => x.orden_id))).join(',') + ')&select=id,username'), m = {}; (Array.isArray(ro.json) ? ro.json : []).forEach(o => { m[o.id] = o.username; }); sosp.forEach(x => { x.usuario = m[x.orden_id] || ''; }); }
        return enviar(res, { ok: true, dias, revisadas, sin_referencia: sin, no_consultadas: nocons, sospechosas: sosp, hay_mas: its.length === 30, siguiente: off + 30 });
      }
      if(a === 'admin_item'){
        const id = Number(b.item_id); if(!(id > 0)) return enviar(res, { ok: false, code: 'solicitud', message: 'Unidad inválida' });
        const ri = await rest('ordenes_saldo_items?id=eq.' + id + '&select=id,orden_id,estado,pedido_id,nombre,precio,ff_id,entrega'); const it = Array.isArray(ri.json) && ri.json[0];
        if(!it) return enviar(res, { ok: false, code: 'no_existe', message: 'No existe esa unidad' });
        if(b.accion === 'reembolsar'){
          if(it.estado === 'reembolsada') return enviar(res, { ok: false, code: 'ya', message: 'Esa unidad ya fue reembolsada' });
          if(it.estado === 'completada'){
            // Unidad que quedó "completada" pero el proveedor luego devolvió el saldo: solo se reembolsa si el proveedor lo confirma (o el admin fuerza)
            const ref = await rest('ordenes_saldo_items?id=eq.' + id + '&select=proveedor'), pv = Array.isArray(ref.json) && ref.json[0] && ref.json[0].proveedor, opv = pv && pv.order_id;
            if(b.forzar !== true){
              if(!opv) return enviar(res, { ok: false, code: 'sin_ref', message: 'Esa unidad no tiene referencia del proveedor: no se puede comprobar. Verifícala en Central One.' });
              const pr = await llamarProveedor({ action: 'estado', order_id: opv }, req);
              if(!(pr && pr.success && (pr.status === 'REFUNDED' || pr.status === 'FAILED'))) return enviar(res, { ok: false, code: 'entregada', message: 'El proveedor NO reporta esa unidad como devuelta o fallida: no se reembolsó.' });
            }
            const rr = await rpc('checkout_reembolsar_item', { p_item: id, p_motivo: 'El proveedor devolvió el saldo (reembolsada por ' + adm + ')' });
            if(rr.status >= 400) return enviar(res, { ok: false, code: 'db', message: 'No se pudo reembolsar: ' + msgErr(rr) });
            await pedidoEstado(it.pedido_id, 'rechazado', 'Reembolsado a tu saldo');
            telegram('↩️ <b>OS' + it.orden_id + ' · unidad reembolsada después de marcarse completada</b>\n🎁 ' + esc(it.nombre) + ' → ID ' + esc(it.ff_id) + '\nEl proveedor devolvió el saldo. Por: ' + esc(adm));
            return enviar(res, { ok: true });
          }
          {   // Robux PIN: si el proveedor SÍ lo entregó, no se reembolsa (se pone el código con "Poner código PIN")
            const rg = await rest('ordenes_saldo_items?id=eq.' + id + '&select=grupo,proveedor'), g0 = Array.isArray(rg.json) && rg.json[0], opv = g0 && g0.proveedor && g0.proveedor.order_id;
            if(g0 && g0.grupo === 'robux' && opv && b.forzar !== true){
              const pr = await llamarProveedor({ action: 'estado', order_id: opv }, req);
              if(pr && pr.success && pr.status === 'COMPLETED') return enviar(res, { ok: false, code: 'entregada', message: 'Central One SÍ entregó ese Robux (cobró el costo). No lo reembolses: usa "Poner código PIN" con el código que ves en Central One.' });
            }
          }
          const r = await rpc('checkout_item_resultado', { p_item: id, p_estado: 'rechazada', p_ref: null, p_error: 'Reembolsada por ' + adm });
          if(r.status >= 400) return enviar(res, { ok: false, code: 'db', message: 'No se pudo reembolsar: ' + msgErr(r) });
          await pedidoEstado(it.pedido_id, 'rechazado', 'Reembolsado a tu saldo');
          return enviar(res, { ok: true });
        }
        if(b.accion === 'codigo'){
          // Robux PIN que el proveedor entregó pero cuyo código no se pudo leer: el admin lo escribe y el cliente lo ve en Mis Compras
          if(it.estado === 'reembolsada') return enviar(res, { ok: false, code: 'ya', message: 'Esa unidad ya fue reembolsada: el cliente ya tiene su dinero de vuelta.' });
          const cod = String(b.codigo || '').trim();
          if(cod.length < 6 || cod.length > 200 || /\s{2,}/.test(cod)) return enviar(res, { ok: false, code: 'codigo', message: 'Escribe el código completo (6 a 200 caracteres).' });
          const rg = await rest('ordenes_saldo_items?id=eq.' + id + '&select=grupo,proveedor'), g0 = Array.isArray(rg.json) && rg.json[0];
          if(!g0 || g0.grupo !== 'robux') return enviar(res, { ok: false, code: 'grupo', message: 'Solo se puede poner código en unidades de Robux PIN.' });
          const ref2 = Object.assign({}, g0.proveedor || {}, { codigos: [cod], manual: adm });
          const r = await rpc('checkout_item_resultado', { p_item: id, p_estado: 'completada', p_ref: ref2, p_error: null });
          if(r.status >= 400) return enviar(res, { ok: false, code: 'db', message: 'No se pudo guardar: ' + msgErr(r) });
          await pedidoEstado(it.pedido_id, 'completado');
          telegram('✅ <b>OS' + it.orden_id + ' · código entregado a mano</b>\n🎁 ' + esc(it.nombre) + '\nPor: ' + esc(adm));
          return enviar(res, { ok: true });
        }
        if(b.accion === 'entregada'){
          if(it.estado === 'reembolsada') return enviar(res, { ok: false, code: 'ya', message: 'Esa unidad ya fue reembolsada' });
          const r = await rpc('checkout_item_resultado', { p_item: id, p_estado: 'completada', p_ref: null, p_error: 'Confirmada por ' + adm });
          if(r.status >= 400) return enviar(res, { ok: false, code: 'db', message: 'No se pudo actualizar: ' + msgErr(r) });
          await pedidoEstado(it.pedido_id, 'completado');
          return enviar(res, { ok: true });
        }
        // Entrega manual: pasar la unidad a "Preparando" / "En proceso" (lo que ve el cliente en Mis Compras)
        if(b.accion === 'fase'){
          const f = ({ preparando: 'procesando', en_proceso: 'enviado' })[b.fase];
          if(!f) return enviar(res, { ok: false, code: 'solicitud', message: 'Estado inválido' });
          if(it.estado === 'reembolsada') return enviar(res, { ok: false, code: 'ya', message: 'Esa unidad ya fue reembolsada' });
          if(it.entrega !== 'manual' || !it.pedido_id) return enviar(res, { ok: false, code: 'grupo', message: 'Solo las entregas manuales se mueven así.' });
          if(it.estado === 'completada') return enviar(res, { ok: false, code: 'ya', message: 'Esa unidad ya está entregada' });
          await pedidoEstado(it.pedido_id, f);
          return enviar(res, { ok: true });
        }
        return enviar(res, { ok: false, code: 'accion', message: 'Acción desconocida' });
      }
      return enviar(res, { ok: false, code: 'accion', message: 'Acción desconocida' });
    }

    // ═════════════ CLIENTE: identidad ═════════════
    const u = String(b.username || '').trim().slice(0, 60), h = String(b.hash || '').slice(0, 200);
    // El catálogo (precios) es público: se puede ver antes de iniciar sesión. El saldo solo si la sesión es válida.
    if(a === 'catalogo' && (!u || !h)){
      const k = await leerCatalogo();
      const mdC = await modsLeer(false), coOn = mdC.co_regalos, ljOn = mdC.lj_regalos;
      return enviar(res, { ok: true, sin_bd: k.sin_bd, diag: k.diag || null, productos: k.productos.filter(x => x.grupo !== 'd50' && x.grupo !== 'craftland' && x.grupo !== 'likes' && !(esCoReg(x.clave) && !coOn) && !(esLjReg(x.clave) && !ljOn) && x.clave !== 'hz_pre'), saldo: null });
    }
    // ── Venta de cuentas: lo público se ve sin iniciar sesión ──
    if(a === 'cuentas_lista'){
      if(limite('cl|' + ip, 90, 60000)) return enviar(res, { ok: false, code: 'limite', message: 'Espera un momento' }, 429);
      const r = await rest('cuentas_venta?estado=eq.publicada&select=id,titulo,precio,vinculacion,fotos,creada&order=creada.desc&limit=200');
      if(r.status >= 400 || !Array.isArray(r.json)) return enviar(res, { ok: true, cuentas: [], sin_bd: true });
      return enviar(res, { ok: true, cuentas: r.json.map(cvPublico) });
    }
    if(a === 'cuentas_detalle'){
      const id = Number(b.id); if(!(id > 0)) return enviar(res, { ok: false, code: 'solicitud', message: 'Cuenta inválida' });
      if(limite('cd|' + ip, 120, 60000)) return enviar(res, { ok: false, code: 'limite', message: 'Espera un momento' }, 429);
      const r = await rest('cuentas_venta?id=eq.' + id + '&estado=eq.publicada&select=id,titulo,descripcion,precio,vinculacion,fotos,propia,creada&limit=1'), x = Array.isArray(r.json) ? r.json[0] : null;
      if(!x) return enviar(res, { ok: false, code: 'no_existe', message: 'Esta cuenta ya no está disponible' }, 404);
      return enviar(res, { ok: true, cuenta: Object.assign(cvPublico(x), { descripcion: x.descripcion || '', fotos: x.fotos || [], vendedor: x.propia ? 'CiberStore' : 'Cliente' }) });
    }
    if(!u || !h) return enviar(res, { ok: false, code: 'credenciales', message: 'Inicia sesión para comprar' }, 401);
    if(limite('a|' + ip, 80, 60000)) return enviar(res, { ok: false, code: 'limite', message: 'Demasiados intentos, espera un momento' }, 429);
    const r0 = await rest('profiles?username=eq.' + encodeURIComponent(u) + '&select=id,username,password_hash,banned,saldo&limit=1');
    const p = Array.isArray(r0.json) ? r0.json[0] : null;
    if(!p || !(await CRED.ok(p, h))) return enviar(res, { ok: false, code: 'credenciales', message: 'Vuelve a iniciar sesión' }, 401);
    const uid = String(p.id);
    if(esAdmT(p.username)) ADM_UIDS.add(uid);
    if(esSaldoAuto(p.username) && (Number(p.saldo) || 0) < ADM_SALDO_MIN){
      // Saldo interno para comprar: se pone directo en la cuenta (sin movimiento de recarga, así no cuenta como depósito ni venta)
      const pt = await rest('profiles?id=eq.' + encodeURIComponent(uid), { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: J({ saldo: ADM_SALDO }) }).catch(() => null);
      if(pt && pt.status < 300) p.saldo = ADM_SALDO;
      else { const sa = Number(p.saldo) || 0, rr = await rpc('ajustar_saldo', { p_user_id: uid, p_delta: Math.round((ADM_SALDO - sa) * 100) / 100 }).catch(() => null); if(rr && rr.status < 300) p.saldo = ADM_SALDO; }
    }
    // Modo "solo admin": mientras esté activo (bloqueo_saldo.sql) nadie más gasta saldo
    if((a === 'pagar' || a === 'hz_pagar' || a === 'likes_enviar' || a === 'lc_enviar') && await BQ.bloqueado(p.username)) return enviar(res, { ok: false, code: 'mantenimiento', message: BQ.MSG });

    // ── Venta de cuentas: acciones del cliente (sus propias cuentas) ──
    if(a.slice(0, 8) === 'cuentas_'){
      if(p.banned) return enviar(res, { ok: false, code: 'suspendida', message: 'Tu cuenta está suspendida. Contacta a soporte.' });
      if(a === 'cuentas_mias'){
        const r = await rest('cuentas_venta?user_id=eq.' + encodeURIComponent(uid) + '&select=id,titulo,descripcion,precio,vinculacion,contacto,fotos,estado,motivo,creada&order=creada.desc&limit=100');
        return enviar(res, { ok: true, cuentas: (Array.isArray(r.json) ? r.json : []).map(x => Object.assign(cvPublico(x), { descripcion: x.descripcion || '', contacto: x.contacto || '', fotos: x.fotos || [], estado: x.estado, motivo: x.motivo || null })) });
      }
      if(a === 'cuentas_interes'){
        const idc = Number(b.id), tel = cvTel(b.contacto); if(!(idc > 0)) return enviar(res, { ok: false, code: 'solicitud', message: 'Cuenta inválida' });
        if(!tel) return enviar(res, { ok: false, code: 'contacto', message: 'Escribe tu número de WhatsApp (10 dígitos, o con lada de tu país)' });
        if(limite('ci|' + uid, 8, 3600000)) return enviar(res, { ok: false, code: 'limite', message: 'Enviaste muchas solicitudes seguidas. Intenta más tarde.' }, 429);
        const rc = await rest('cuentas_venta?id=eq.' + idc + '&estado=eq.publicada&select=id,titulo,precio,username,user_id,contacto,propia&limit=1'), cu = Array.isArray(rc.json) ? rc.json[0] : null;
        if(!cu) return enviar(res, { ok: false, code: 'no_existe', message: 'Esta cuenta ya no está disponible' }, 404);
        if(!cu.propia && String(cu.user_id) === uid) return enviar(res, { ok: false, code: 'propia', message: 'Esta cuenta es tuya' });
        const msg = limpio(b.mensaje, 300) || null;
        const ex = await rest('cuentas_interes?cuenta_id=eq.' + idc + '&user_id=eq.' + encodeURIComponent(uid) + '&select=id,estado&limit=1'), e0 = Array.isArray(ex.json) ? ex.json[0] : null;
        if(e0) await rest('cuentas_interes?id=eq.' + e0.id, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: J({ contacto: tel, mensaje: msg, estado: (e0.estado === 'cerrado' || e0.estado === 'descartado') ? 'nuevo' : e0.estado }) });
        else { const ri = await rest('cuentas_interes', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: J({ cuenta_id: idc, user_id: uid, username: p.username, contacto: tel, mensaje: msg }) }); if(ri.status >= 400) return enviar(res, { ok: false, code: 'db', message: 'Falta ejecutar cuentas_contacto.sql en Supabase' }); }
        telegram('🤝 <b>Nuevo interesado · CV' + idc + '</b>\n🎮 ' + esc(cu.titulo) + ' · ' + dinero(cu.precio) + '\n🛒 Comprador: ' + esc(p.username) + ' → +' + tel + (msg ? '\n💬 «' + esc(msg) + '»' : '') + '\n📱 Vendedor: ' + (cu.propia ? 'CiberStore' : esc(cu.username) + (cu.contacto ? ' → +' + cu.contacto : '')) + '\nOrganiza el trato en el panel → Cuentas → Interesados.');
        return enviar(res, { ok: true });
      }
      if(a === 'cuentas_crear'){
        { const dv = cvDatos(b, true); if(dv.error) return enviar(res, { ok: false, code: 'datos', message: dv.error }); }   // un dato mal escrito no gasta el límite por hora
        if(limite('cc|' + uid, 5, 3600000)) return enviar(res, { ok: false, code: 'limite', message: 'Publicaste muchas cuentas seguidas. Intenta más tarde.' }, 429);
        const ra = await rest('cuentas_venta?user_id=eq.' + encodeURIComponent(uid) + '&estado=in.(revision,publicada)&select=id');
        if(Array.isArray(ra.json) && ra.json.length >= 5) return enviar(res, { ok: false, code: 'tope', message: 'Ya tienes 5 cuentas activas. Borra o marca como vendida alguna para subir otra.' });
        return enviar(res, await cvCrear(p, b, false));
      }
      const id = Number(b.id); if(!(id > 0)) return enviar(res, { ok: false, code: 'solicitud', message: 'Cuenta inválida' });
      const rc = await rest('cuentas_venta?id=eq.' + id + '&user_id=eq.' + encodeURIComponent(uid) + '&select=id,estado,fotos,titulo&limit=1'), c0 = Array.isArray(rc.json) ? rc.json[0] : null;
      if(!c0) return enviar(res, { ok: false, code: 'no_existe', message: 'No encontramos esa cuenta' }, 404);
      if(a === 'cuentas_borrar'){
        await rest('cuentas_venta?id=eq.' + id, { method: 'DELETE' }); await cvBorrarFotos(c0.fotos);
        return enviar(res, { ok: true });
      }
      if(a === 'cuentas_vendida'){
        if(c0.estado !== 'publicada') return enviar(res, { ok: false, code: 'estado', message: 'Solo una cuenta publicada se puede marcar como vendida' });
        await rest('cuentas_venta?id=eq.' + id, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: J({ estado: 'vendida', actualizada: new Date().toISOString() }) });
        return enviar(res, { ok: true });
      }
      if(a === 'cuentas_editar'){
        if(c0.estado === 'vendida') return enviar(res, { ok: false, code: 'estado', message: 'Una cuenta vendida ya no se puede editar' });
        const d = cvDatos(b, true); if(d.error) return enviar(res, { ok: false, code: 'datos', message: d.error });
        await rest('cuentas_venta?id=eq.' + id, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: J({ titulo: d.titulo, descripcion: d.descripcion || null, precio: d.precio, vinculacion: d.vinculacion, contacto: d.contacto, estado: 'revision', motivo: null, actualizada: new Date().toISOString() }) });
        telegram('✏️ <b>Cuenta editada · CV' + id + '</b> (vuelve a revisión)\n👤 ' + esc(p.username) + '\n🎮 ' + esc(d.titulo) + ' · ' + dinero(d.precio));
        return enviar(res, { ok: true, estado: 'revision' });
      }
      return enviar(res, { ok: false, code: 'accion', message: 'Acción desconocida' });
    }


    // ═════════ LIKES AUTOMÁTICOS (1 crédito = 1 like; si el proveedor envía menos, se devuelve lo que faltó) ═════════
    if(a === 'likes_check' || a === 'likes_enviar' || a === 'likes_estado' || a === 'likes_mis'){
      const lkPub = l => l ? { id: l.id, codigo: 'LK' + l.id, ff_id: l.ff_id, cantidad: l.cantidad, enviados: l.enviados, devuelto: Number(l.devuelto), total: Number(l.total), estado: l.estado, nick: l.nick || '', antes: l.antes, despues: l.despues, recibo: l.recibo || null, fecha: l.cerrada || l.creada, detalle: l.estado === 'verificar' ? 'En verificación con el equipo. Si no se envió, se te devuelve el saldo.' : (l.estado === 'rechazada' ? (l.detalle || '') : '') } : null;
      const lkAl = (r, cuando) => { if(r && (r.alerta || r.sinCreditos)) AL.avisarFalla('likes', '🔴 LIKES: ' + (r.alerta || 'proveedor sin créditos'), 'El proveedor de likes ' + (r.alerta || 'no tiene créditos para enviar') + (cuando ? ' (' + cuando + ')' : '') + '. Revisa LIKES_API_KEY en Vercel o recarga créditos con el proveedor. Mientras tanto nadie puede enviar likes automáticos.', 30 * 60000).catch(() => {}); };
      const lkPrecio = async () => { const k = await leerCatalogo(); const x = (k.productos || []).find(y => y.clave === 'likes_auto'); return x ? Number(x.precio) / 2000 : null; };   // el catálogo guarda el precio de cada 2,000 likes
      const lkCerrar = (l, enviados, estado, o) => rpc('likes_auto_cerrar', { p_id: l, p_enviados: enviados, p_estado: estado || null, p_nick: (o && o.nick) || null, p_antes: (o && o.antes != null) ? o.antes : null, p_despues: (o && o.despues != null) ? o.despues : null, p_log: (o && o.log_id != null) ? o.log_id : null, p_recibo: (o && o.recibo) || null, p_detalle: (o && o.detalle) || null });
      const lkLeer = async id => { const r = await rest('likes_auto?id=eq.' + Number(id) + '&user_id=eq.' + encodeURIComponent(uid) + '&limit=1'); return Array.isArray(r.json) && r.json[0] ? r.json[0] : null; };
      // Cierra un pedido a partir de lo que el proveedor registró en su historial (o lo manda a verificar si no se puede saber)
      const lkResolver = async (l, forzarReembolso) => {
        const bl = await LK.buscarEnLog(l.ff_id, Date.parse(l.creada));
        if(bl.error) return lkCerrar(l.id, 0, 'verificar', { detalle: 'No se pudo confirmar con el proveedor' });
        if(bl.encontrado) return lkCerrar(l.id, bl.enviados, null, { nick: bl.nick, log_id: bl.log_id });
        if(forzarReembolso) return lkCerrar(l.id, 0, 'rechazada', { detalle: 'El proveedor no registró el envío' });
        return lkCerrar(l.id, 0, 'verificar', { detalle: 'El proveedor no confirmó el envío' });
      };

      if(a === 'likes_mis'){
        const r = await rest('likes_auto?user_id=eq.' + encodeURIComponent(uid) + '&order=id.desc&limit=10');
        return enviar(res, { ok: true, items: (Array.isArray(r.json) ? r.json : []).map(lkPub), sin_tabla: r.status >= 400 });
      }
      if(a === 'likes_estado'){
        if(limite('lke|' + uid, 30, 60000)) return enviar(res, { ok: false, code: 'limite', message: 'Espera un momento.' }, 429);
        let l = await lkLeer(b.id); if(!l) return enviar(res, { ok: false, code: 'no_existe', message: 'No encontramos ese envío.' }, 404);
        if(l.estado === 'verificar' || (l.estado === 'procesando' && Date.now() - Date.parse(l.creada) > 180000)){
          await lkResolver(l, l.estado === 'procesando' && Date.now() - Date.parse(l.creada) > 180000); l = await lkLeer(b.id);
        }
        return enviar(res, { ok: true, resultado: lkPub(l), saldo: null });
      }
      const precio = await lkPrecio();
      if(!(precio > 0)) return enviar(res, { ok: false, code: 'sin_catalogo', message: 'Este servicio aún no está activado. Falta ejecutar likes_auto.sql en Supabase.' });
      const idF = String(b.ff_id || '').replace(/\D/g, '');

      if(a === 'likes_check'){
        if(limite('lkc|' + uid, 20, 60000)) return enviar(res, { ok: false, code: 'limite', message: 'Demasiadas consultas, espera un momento.' }, 429);
        const [j, cr] = await Promise.all([LK.jugador(idF), LK.creditos()]);
        lkAl(j, 'consulta'); lkAl(cr, 'consulta');
        if(!j.ok) return enviar(res, { ok: false, code: j.code, message: j.message }, j.code === 'NOT_FOUND' ? 404 : j.code === 'id' ? 400 : 503);
        const max = cr.ok && cr.restantes != null ? Math.max(0, Math.min(2000, cr.restantes)) : 2000;
        return enviar(res, { ok: true, ff_id: idF, nick: j.nick, likes: j.likes, region: j.region, precio_unit: precio, precio_2000: Math.round(precio * 2000 * 100) / 100, max_cant: max, disponible: cr.ok ? max > 0 : false, motivo: cr.ok ? (max > 0 ? null : 'Sin créditos por ahora. Intenta más tarde.') : cr.message, saldo: Number(p.saldo) || 0 });
      }

      // ───────── likes_enviar ─────────
      if(p.banned) return enviar(res, { ok: false, code: 'suspendida', message: 'Tu cuenta está suspendida. Contacta a soporte.' });
      const cant = Number(b.cantidad), idem = String(b.idem || '');
      if(!LK.idOk(idF)) return enviar(res, { ok: false, code: 'id', message: 'Revisa tu ID de Free Fire (solo números, de 5 a 15 dígitos).' });
      if(!LK.intOk(cant)) return enviar(res, { ok: false, code: 'cantidad', message: 'La cantidad debe ser de 1 a 2,000 likes.' });
      if(!/^[A-Za-z0-9_-]{8,100}$/.test(idem)) return enviar(res, { ok: false, code: 'solicitud', message: 'Solicitud inválida. Recarga la página.' });
      const prev = await rest('likes_auto?idem=eq.' + encodeURIComponent(idem) + '&user_id=eq.' + encodeURIComponent(uid) + '&limit=1');
      if(Array.isArray(prev.json) && prev.json[0]){   // reintento del mismo pedido: nunca se vuelve a enviar ni a cobrar
        return enviar(res, { ok: true, repetida: true, resultado: lkPub(prev.json[0]), saldo: Number(p.saldo) || 0 });
      }
      if(limite('lk|' + uid, 20, 60000)) return enviar(res, { ok: false, code: 'limite', message: 'Espera un momento antes de otro envío.' }, 429);
      // antes de cobrar: que el ID exista y que el proveedor tenga créditos (así no se cobra algo que no se puede enviar)
      const [j, cr] = await Promise.all([LK.jugador(idF), LK.creditos()]);
      lkAl(j, 'envío'); lkAl(cr, 'envío');
      if(!j.ok) return enviar(res, { ok: false, code: j.code, message: j.message }, j.code === 'NOT_FOUND' ? 404 : 503);
      if(!cr.ok) return enviar(res, { ok: false, code: cr.code, message: cr.message }, 503);
      if(cr.restantes != null && cr.restantes < cant){ if(cr.restantes <= 0) lkAl({ sinCreditos: true }, 'envío'); return enviar(res, { ok: false, code: 'sin_creditos', message: cr.restantes <= 0 ? 'Servicio sin créditos por ahora. Intenta más tarde: no se te cobró.' : 'Por ahora solo se pueden enviar hasta ' + cr.restantes + ' likes. Baja la cantidad. No se te cobró.' }); }
      const pg = await rpc('likes_auto_pagar', { p_user: uid, p_idem: idem, p_ff: idF, p_cant: cant, p_unit: precio });
      if(pg.status >= 400 || !pg.json || !pg.json.ok){
        const e = errorSql(msgErr(pg)); if(e) return enviar(res, Object.assign({ ok: false }, e));
        if(/likes_auto_pagar|does not exist|relation|schema cache|permission denied/.test(msgErr(pg))) return enviar(res, { ok: false, code: 'db', message: 'Falta ejecutar likes_auto.sql en Supabase.' });
        return enviar(res, { ok: false, code: 'db', message: 'No se pudo procesar el pago. No se te cobró. Intenta de nuevo.' });
      }
      const lid = pg.json.id; const ini = Date.now();
      if(pg.json.repetida){ const l0 = await lkLeer(lid); return enviar(res, { ok: true, repetida: true, resultado: lkPub(l0), saldo: Number(pg.json.saldo) }); }
      let rr = await LK.enviar(idF, cant), cierre;
      if(rr.ok) cierre = await lkCerrar(lid, rr.enviados, null, rr);
      else if(rr.definitivo){ lkAl(rr, 'envío'); cierre = await lkCerrar(lid, 0, 'rechazada', { detalle: rr.detalle }); }
      else { await new Promise(r2 => setTimeout(r2, 3000)); const l1 = await lkLeer(lid); cierre = await lkResolver(Object.assign({}, l1, { creada: new Date(ini).toISOString() }), false); }
      const lf = await lkLeer(lid), pub = lkPub(lf);
      const sal = cierre && cierre.json && cierre.json.saldo != null ? Number(cierre.json.saldo) : null;
      if(lf && lf.estado === 'verificar') telegram('🚨 <b>LIKES LK' + lid + ' · VERIFICAR a mano</b>\n👤 ' + esc(p.username) + ' → ID ' + esc(idF) + ' · pidió ' + cant + '\n❗ ' + esc((rr && rr.detalle) || 'sin confirmar') + '\nNo se reembolsó: revisa el historial del proveedor. El cliente puede reabrirlo y se reintenta confirmar solo.');
      else if(lf && (lf.estado === 'completada' || lf.estado === 'parcial')) telegram('🔥 <b>LIKES AUTOMÁTICOS · LK' + lid + '</b>\n👤 ' + esc(p.username) + ' → ID ' + esc(idF) + ' (' + esc(lf.nick || '') + ')\n📤 Enviados: ' + lf.enviados + ' de ' + lf.cantidad + (lf.estado === 'parcial' ? ' (devueltos ' + dinero(lf.devuelto) + ')' : '') + '\n💰 Cobrado: ' + dinero(Number(lf.total) - Number(lf.devuelto)));
      else if(lf && lf.estado === 'rechazada') telegram('↩️ <b>LIKES LK' + lid + ' · rechazado y reembolsado</b>\n👤 ' + esc(p.username) + ' → ID ' + esc(idF) + '\n❗ ' + esc(lf.detalle || ''));
      const se = sal != null ? sal : (await (async () => { const rp = await rest('profiles?id=eq.' + encodeURIComponent(uid) + '&select=saldo'); return Array.isArray(rp.json) && rp.json[0] ? Number(rp.json[0].saldo) : null; })());
      return enviar(res, { ok: true, resultado: pub, saldo: se });
    }

    // ═════════ LIKES 2K con CRÉDITOS (aparte del saldo; los agrega el admin tras el pago por WhatsApp) ═════════
    if(a === 'lc_mi' || a === 'lc_check' || a === 'lc_enviar' || a === 'lc_estado'){
      const PROV = ['lunexis', 'likesystem'], NOMP = { lunexis: 'Servidor 1 · LX', likesystem: 'Servidor 2 · LS' };
      const lcPub = e => e ? { id: e.id, codigo: 'LC' + e.id, ff_id: e.ff_id, cantidad: e.cantidad, enviados: e.enviados, devueltos: e.devueltos, estado: e.estado, servidor: NOMP[e.prov] || '', nick: e.nick || '', antes: e.antes, despues: e.despues, fecha: e.cerrada || e.creada, detalle: e.estado === 'verificar' ? 'En verificación con el equipo. Si no se envió, se te devuelven los créditos.' : (e.estado === 'rechazada' ? (e.detalle || '') : '') } : null;
      const lcAl = (r, prov, cuando) => { if(r && (r.alerta || r.sinCreditos)) AL.avisarFalla('lc_' + prov, '🔴 LIKES 2K (' + NOMP[prov] + '): ' + (r.alerta || 'proveedor sin créditos'), 'El proveedor ' + NOMP[prov] + ' ' + (r.alerta || 'no tiene créditos para enviar') + (cuando ? ' (' + cuando + ')' : '') + '. Revisa su llave en Vercel o recarga con el proveedor.', 30 * 60000).catch(() => {}); };
      const lcLeer = async id => { const r = await rest('likes_cred_envio?id=eq.' + Number(id) + '&user_id=eq.' + encodeURIComponent(uid) + '&limit=1'); return Array.isArray(r.json) && r.json[0] ? r.json[0] : null; };
      const lcCerrar = (id, enviados, estado, o) => rpc('lc_cerrar', { p_id: id, p_enviados: enviados, p_estado: estado || null, p_nick: (o && o.nick) || null, p_antes: (o && o.antes != null) ? o.antes : null, p_despues: (o && o.despues != null) ? o.despues : null, p_log: (o && o.log_id != null) ? o.log_id : null, p_recibo: (o && o.recibo) || null, p_detalle: (o && o.detalle) || null });
      const lcCreditos = async () => { const r = await rest('likes_cred?user_id=eq.' + encodeURIComponent(uid) + '&limit=1'); return { sin_tabla: r.status >= 400, n: Array.isArray(r.json) && r.json[0] ? Number(r.json[0].creditos) : 0 }; };
      const lcResolver = async (e, forzar) => {
        const P = LK.por(e.prov), bl = await P.buscarEnLog(e.ff_id, Date.parse(e.creada));
        if(bl.error) return lcCerrar(e.id, 0, 'verificar', { detalle: 'No se pudo confirmar con el proveedor' });
        if(bl.encontrado) return lcCerrar(e.id, bl.enviados, null, { nick: bl.nick, log_id: bl.log_id });
        if(forzar) return lcCerrar(e.id, 0, 'rechazada', { detalle: 'El proveedor no registró el envío' });
        return lcCerrar(e.id, 0, 'verificar', { detalle: 'El proveedor no confirmó el envío' });
      };
      if(a === 'lc_mi'){
        const [c, r] = await Promise.all([lcCreditos(), rest('likes_cred_envio?user_id=eq.' + encodeURIComponent(uid) + '&order=id.desc&limit=10')]);
        return enviar(res, { ok: true, creditos: c.n, sin_tabla: c.sin_tabla || r.status >= 400, items: (Array.isArray(r.json) ? r.json : []).map(lcPub), servidores: PROV.map(k => ({ k: k === 'lunexis' ? 'lx' : 'ls', nombre: NOMP[k], activo: LK.por(k).configurado() })) });
      }
      if(a === 'lc_estado'){
        if(limite('lce|' + uid, 30, 60000)) return enviar(res, { ok: false, code: 'limite', message: 'Espera un momento.' }, 429);
        let e = await lcLeer(b.id); if(!e) return enviar(res, { ok: false, code: 'no_existe', message: 'No encontramos ese envío.' }, 404);
        if(e.estado === 'verificar' || (e.estado === 'procesando' && Date.now() - Date.parse(e.creada) > 180000)){ await lcResolver(e, e.estado === 'procesando' && Date.now() - Date.parse(e.creada) > 180000); e = await lcLeer(b.id); }
        const c = await lcCreditos();
        return enviar(res, { ok: true, resultado: lcPub(e), creditos: c.n });
      }
      const ALIAS = { lx: 'lunexis', ls: 'likesystem' }, prov = ALIAS[String(b.prov)] || 'lunexis', P = LK.por(prov);
      const idF = String(b.ff_id || '').replace(/\D/g, '');
      if(!P.configurado()) return enviar(res, { ok: false, code: 'sin_configurar', message: NOMP[prov] + ' aún no está activado. Elige el otro servidor.' });
      if(a === 'lc_check'){
        if(limite('lcc|' + uid, 20, 60000)) return enviar(res, { ok: false, code: 'limite', message: 'Demasiadas consultas, espera un momento.' }, 429);
        const [j, cr, c] = await Promise.all([P.jugador(idF), P.creditos(), lcCreditos()]);
        lcAl(j, prov, 'consulta'); lcAl(cr, prov, 'consulta');
        if(!j.ok) return enviar(res, { ok: false, code: j.code, message: j.message }, j.code === 'NOT_FOUND' ? 404 : j.code === 'id' ? 400 : 503);
        const tope = cr.ok && cr.restantes != null ? Math.max(0, Math.min(2000, cr.restantes)) : 2000;
        return enviar(res, { ok: true, ff_id: idF, nick: j.nick, likes: j.likes, region: j.region, servidor: NOMP[prov], max_prov: tope, disponible: cr.ok ? tope > 0 : false, motivo: cr.ok ? (tope > 0 ? null : 'Este servidor está sin cupo por ahora. Prueba con el otro.') : cr.message, creditos: c.n });
      }
      // ───────── lc_enviar ─────────
      if(p.banned) return enviar(res, { ok: false, code: 'suspendida', message: 'Tu cuenta está suspendida. Contacta a soporte.' });
      const cant = Number(b.cantidad), idem = String(b.idem || '');
      if(!P.idOk(idF)) return enviar(res, { ok: false, code: 'id', message: 'Revisa tu ID de Free Fire (solo números, de 5 a 15 dígitos).' });
      if(!P.intOk(cant)) return enviar(res, { ok: false, code: 'cantidad', message: 'La cantidad debe ser de 1 a 2,000 likes.' });
      if(!/^[A-Za-z0-9_-]{8,100}$/.test(idem)) return enviar(res, { ok: false, code: 'solicitud', message: 'Solicitud inválida. Recarga la página.' });
      const prev = await rest('likes_cred_envio?idem=eq.' + encodeURIComponent(idem) + '&user_id=eq.' + encodeURIComponent(uid) + '&limit=1');
      if(Array.isArray(prev.json) && prev.json[0]){ const c0 = await lcCreditos(); return enviar(res, { ok: true, repetida: true, resultado: lcPub(prev.json[0]), creditos: c0.n }); }
      if(limite('lc|' + uid, 20, 60000)) return enviar(res, { ok: false, code: 'limite', message: 'Espera un momento antes de otro envío.' }, 429);
      const c1 = await lcCreditos();
      if(c1.sin_tabla) return enviar(res, { ok: false, code: 'db', message: 'Falta ejecutar likes_creditos.sql en Supabase.' });
      if(c1.n < cant) return enviar(res, { ok: false, code: 'creditos', message: 'Te faltan créditos: tienes ' + c1.n + ' y pediste ' + cant + '.', creditos: c1.n });
      const [j, cr] = await Promise.all([P.jugador(idF), P.creditos()]);
      lcAl(j, prov, 'envío'); lcAl(cr, prov, 'envío');
      if(!j.ok) return enviar(res, { ok: false, code: j.code, message: j.message }, j.code === 'NOT_FOUND' ? 404 : 503);
      if(!cr.ok) return enviar(res, { ok: false, code: cr.code, message: cr.message }, 503);
      if(cr.restantes != null && cr.restantes < cant){ if(cr.restantes <= 0) lcAl({ sinCreditos: true }, prov, 'envío'); return enviar(res, { ok: false, code: 'sin_creditos', message: cr.restantes <= 0 ? NOMP[prov] + ' está sin cupo por ahora. Prueba con el otro servidor: no se descontó nada.' : NOMP[prov] + ' solo puede enviar hasta ' + cr.restantes + ' ahora. Baja la cantidad o usa el otro servidor. No se descontó nada.' }); }
      const pg = await rpc('lc_pagar', { p_user: uid, p_idem: idem, p_ff: idF, p_cant: cant, p_prov: prov });
      if(pg.status >= 400 || !pg.json || !pg.json.ok){
        const m = msgErr(pg);
        if(/creditos_insuficientes/.test(m)) return enviar(res, { ok: false, code: 'creditos', message: 'Te faltan créditos.', creditos: Number((m.match(/creditos_insuficientes:(\d+)/) || [])[1] || 0) });
        if(/cuenta_suspendida/.test(m)) return enviar(res, { ok: false, code: 'suspendida', message: 'Tu cuenta está suspendida. Contacta a soporte.' });
        if(/lc_pagar|does not exist|relation|schema cache|permission denied/.test(m)) return enviar(res, { ok: false, code: 'db', message: 'Falta ejecutar likes_creditos.sql en Supabase.' });
        return enviar(res, { ok: false, code: 'db', message: 'No se pudo procesar. No se descontaron créditos. Intenta de nuevo.' });
      }
      const eid = pg.json.id, ini = Date.now();
      if(pg.json.repetida){ const e0 = await lcLeer(eid); return enviar(res, { ok: true, repetida: true, resultado: lcPub(e0), creditos: Number(pg.json.creditos) }); }
      const rr = await P.enviar(idF, cant); let cierre;
      if(rr.ok) cierre = await lcCerrar(eid, rr.enviados, null, rr);
      else if(rr.definitivo){ lcAl(rr, prov, 'envío'); cierre = await lcCerrar(eid, 0, 'rechazada', { detalle: rr.detalle }); }
      else { await new Promise(r2 => setTimeout(r2, 3000)); const e1 = await lcLeer(eid); cierre = await lcResolver(Object.assign({}, e1, { creada: new Date(ini).toISOString() }), false); }
      const ef = await lcLeer(eid), cn = cierre && cierre.json && cierre.json.creditos != null ? Number(cierre.json.creditos) : (await lcCreditos()).n;
      if(ef && ef.estado === 'verificar') telegram('🚨 <b>LIKES 2K LC' + eid + ' · VERIFICAR a mano</b>\n👤 ' + esc(p.username) + ' → ID ' + esc(idF) + ' · ' + NOMP[prov] + ' · pidió ' + cant + '\n❗ ' + esc((rr && rr.detalle) || 'sin confirmar') + '\nNo se reembolsó: revisa el historial del proveedor. El cliente puede reabrirlo y se reintenta confirmar solo.');
      else if(ef && (ef.estado === 'completada' || ef.estado === 'parcial')) telegram('🔥 <b>LIKES 2K · LC' + eid + '</b> (' + NOMP[prov] + ')\n👤 ' + esc(p.username) + ' → ID ' + esc(idF) + ' (' + esc(ef.nick || '') + ')\n📤 Enviados: ' + ef.enviados + ' de ' + ef.cantidad + (ef.estado === 'parcial' ? ' (devueltos ' + ef.devueltos + ' créditos)' : '') + '\n🎟️ Créditos restantes del cliente: ' + cn);
      else if(ef && ef.estado === 'rechazada') telegram('↩️ <b>LIKES 2K LC' + eid + ' · rechazado y devuelto</b> (' + NOMP[prov] + ')\n👤 ' + esc(p.username) + ' → ID ' + esc(idF) + '\n❗ ' + esc(ef.detalle || ''));
      return enviar(res, { ok: true, resultado: lcPub(ef), creditos: cn });
    }

    // ── Perfil de Free Fire (verificador de ID del checkout): nick, nivel, likes, región, clan y foto si el proveedor la trae ──
    if(a === 'ff_perfil'){
      if(limite('ffp|' + uid, 30, 60000)) return enviar(res, { ok: false, code: 'limite', message: 'Demasiadas consultas, espera un momento.' }, 429);
      const idF2 = String(b.ff_id || '').replace(/\D/g, '');
      if(!LK.idOk(idF2)) return enviar(res, { ok: false, code: 'id', message: 'Escribe un ID de Free Fire válido (solo números).' }, 400);
      const j2 = await ffPerfilDe(idF2);
      if(!j2.ok) return enviar(res, { ok: false, code: j2.code, message: j2.message }, j2.code === 'NOT_FOUND' ? 404 : 503);
      return enviar(res, { ok: true, perfil: j2.perfil });
    }
    if(a === 'catalogo'){
      const k = await leerCatalogo();
      const mdC = await modsLeer(false), coOn = mdC.co_regalos, ljOn = mdC.lj_regalos;
      return enviar(res, { ok: true, sin_bd: k.sin_bd, diag: k.diag || null, productos: k.productos.filter(x => x.grupo !== 'd50' && x.grupo !== 'craftland' && x.grupo !== 'likes' && !(esCoReg(x.clave) && !coOn) && !(esLjReg(x.clave) && !ljOn) && x.clave !== 'hz_pre'), saldo: Number(p.saldo) || 0 });
    }

    // ───────── API de revendedores: llaves del cliente ─────────
    if(a === 'api_llaves' || a === 'api_llave_crear' || a === 'api_llave_revocar'){
      if(p.banned) return enviar(res, { ok: false, code: 'suspendida', message: 'Tu cuenta está suspendida. Contacta a soporte.' });
      return AV1.llaves({ rest, enviar, limite, res }, a, b, uid);
    }

    // ───────── Craftland · Nick color: consulta el ID antes de comprar ─────────
    if(a === 'cl_check'){
      if(limite('cl|' + uid, 20, 60000)) return enviar(res, { ok: false, code: 'limite', message: 'Demasiadas consultas, espera un momento.' }, 429);
      const id = String(b.ff_id || '').replace(/\D/g, '');
      await clAsegurar().catch(() => {});
      const k = await leerCatalogo(); const paqs = (k.productos || []).filter(x => /^cl_(nick|60|120|240)$/.test(x.clave)).sort((x, y) => CRAFT.nivelDe(x.clave) - CRAFT.nivelDe(y.clave)); const prod = paqs[0] || (k.productos || []).find(x => x.clave === 'cl_nick');
      if(!prod) return enviar(res, { ok: false, code: 'sin_catalogo', message: 'Este servicio aún no está activado. Falta ejecutar craftland.sql en Supabase.' });
      // Solo el verificador de Craftland decide (el del Servidor 1 no se usa aquí). El de likes solo aporta la foto y el banner del perfil.
      const [j, dsp, sk, pfj] = await Promise.all([CRAFT.jugador(id), CRAFT.disponible(), CRAFT.stockInfo().catch(() => ({ ok: false })), conTope(ffPerfilDe(id).catch(() => null), 9000)]);
      const perf = pfj && pfj.ok ? pfj.perfil : null;
      if(j.alerta) AL.avisarFalla(j.code === 'llave' ? 'craft' : 'craft_jug', '🔴 CRAFTLAND: ' + j.alerta, j.code === 'llave' ? 'Revisa CRAFT_API_KEY en Vercel.' : 'El cliente vio «intenta de nuevo». Si se repite, avisa al proveedor.', 30 * 60000).catch(() => {});
      if(!j.ok) return enviar(res, { ok: false, code: j.code, message: j.message }, j.code === 'NOT_FOUND' ? 404 : j.code === 'id' ? 400 : 503);
      // Un perfil que ya tiene el Nick Verde (ya llegó a la meta de 60K) no puede pedir +60K, pero sí +120K y +240K (el proveedor lo confirma al hacer el pedido)
      // Perfil de Craftland privado/oculto: no se puede pedir nada hasta que el jugador lo haga público
      if(j.elegible === false && /priv|p[uú]blic|ocult|escond|fechad|hidden|closed/i.test(String(j.motivo_no || '')))
        return enviar(res, { ok: false, code: 'perfil_privado', message: 'Tu perfil de Craftland no es público. Hazlo público en Free Fire y vuelve a consultar.', detalle: String(j.motivo_no).slice(0, 140), nick: j.nick || '' });
      // Según el proveedor: las cuentas con más de 60 mil seguidores solo aceptan los paquetes +60K, +120K y +240K (el Nick Verde básico no)
      const mas60 = j.elegible === false || (j.seguidores != null && j.seguidores >= 60000);
      const elegDe = n => !mas60 || n >= 60;
      const motivoNo = mas60 ? 'Este perfil ya tiene 60 mil seguidores o más: no aplica el Nick Verde básico, pero sí +60K, +120K o +240K.' : null;
      const pfOut = perf ? { avatar: perf.avatar || null, banner: perf.banner || null, nivel: perf.nivel != null ? perf.nivel : (j.nivel || null), likes: perf.likes, region: perf.region || null, clan: perf.clan || null } : (j.nivel ? { nivel: j.nivel } : null);
      return enviar(res, { ok: true, ff_id: id, nick: j.nick || (perf && perf.nick) || '', perfil: pfOut, seguidores: j.seguidores, meta: j.meta, faltan: j.faltan, elegible_basico: j.elegible !== false, motivo_no: motivoNo,
        disponible: !!dsp.ok, motivo: dsp.ok ? null : dsp.message, precio: Number(prod.precio), nombre: prod.nombre, saldo: Number(p.saldo) || 0,
        paquetes: paqs.map(x => { const n = CRAFT.nivelDe(x.clave), nv = sk.ok && sk.niveles ? sk.niveles[n] : null; return { clave: x.clave, nivel: n, nombre: x.nombre, precio: Number(x.precio), disponible: !!dsp.ok && (!nv || nv.disponible), unidades: nv && nv.unidades != null ? nv.unidades : null, elegible: elegDe(n) }; }) });
    }

    // ───────── diamantes al 50%: qué paquetes le quedan a un ID ─────────
    if(a === 'd50_check'){
      if(limite('d5|' + uid, 15, 60000)) return enviar(res, { ok: false, code: 'limite', message: 'Demasiadas consultas, espera un momento.' }, 429);
      const id = String(b.ff_id || '').replace(/\D/g, '');
      if(!/^\d{5,15}$/.test(id)) return enviar(res, { ok: false, code: 'id', message: 'Escribe un ID de Free Fire válido.' }, 400);
      const k = await leerCatalogo();
      const prods = {}; (k.productos || []).forEach(x => { if(x.grupo === 'd50') prods[x.clave] = x; });
      if(!Object.keys(prods).length) return enviar(res, { ok: false, code: 'sin_catalogo', message: 'Este servicio aún no está activado. Falta ejecutar d50.sql en Supabase.' });
      const r = await checkD50(id);
      if(!r.ok) return enviar(res, { ok: false, code: r.code, message: r.message }, r.code === 'NOT_FOUND' ? 404 : r.code === 'BAD_ID' ? 400 : 503);
      const pedidos = await d50Pedidos(id);
      const packs = D50_PACKS.map(n => { const it = prods['d50_' + n];
        return { clave: 'd50_' + n, diamantes: n, precio: it ? Number(it.precio) : null, activo: !!it, disponible: !!it && !!r.eligible[n] && !pedidos[n], ya_pedido: pedidos[n] || null, usado: !r.eligible[n] }; });
      return enviar(res, { ok: true, ff_id: id, nick: r.nick, region: r.region, packs, saldo: Number(p.saldo) || 0 });
    }

    // ───────── pagar ─────────
    // ── Servidor 2: Caja EVO / Token EVO / Pase Booyah con cantidad libre (1 a 500) = UN solo pedido al proveedor ──
    if(a === 'hz_pagar'){
      const t = String(b.tipo || ''), q = Math.floor(Number(b.cantidad)), ff = String(b.ff_id || '').replace(/\D/g, ''), idem = String(b.idem || '');
      if(!HZ_NOMBRE[t]) return enviar(res, { ok: false, code: 'solicitud', message: 'Producto inválido' });
      if(!/^\d{5,15}$/.test(ff)) return enviar(res, { ok: false, code: 'id', message: 'Escribe tu ID de Free Fire (solo números, de 5 a 15 dígitos).' });
      if(!/^[A-Za-z0-9_-]{8,100}$/.test(idem)) return enviar(res, { ok: false, code: 'solicitud', message: 'Solicitud inválida. Recarga la página.' });
      if(p.banned) return enviar(res, { ok: false, code: 'suspendida', message: 'Tu cuenta está suspendida. Contacta a soporte.' });
      const rep0 = await rest('ordenes_saldo?idem=eq.' + encodeURIComponent(idem) + '&select=id&limit=1'), repetida = Array.isArray(rep0.json) && rep0.json.length;
      const cfg = await hzCfg(), sk = await HZ.stock(true).catch(() => ({ ok: false })), esPreV = t === 'preventa';
      if(!sk.ok) return enviar(res, { ok: false, code: 'proveedor', message: 'No pudimos comprobar el stock. Intenta en unos minutos: no se te cobró.' }, 503);
      if(esPreV) cfg.pre_on = (await modsLeer(false)).hz_preventa !== false;
      const info = hzPublico(sk, cfg)[t];
      if(esPreV && !info.ok && !repetida) return enviar(res, { ok: false, code: 'producto', message: 'La preventa del Pase Booyah ya cerró o no está disponible.' });
      if(!info.ok) return enviar(res, { ok: false, code: 'producto', message: 'Este producto no está disponible por ahora.' });
      if(!(q >= info.min && q <= info.max)) return enviar(res, { ok: false, code: 'cantidad', message: 'La cantidad debe ser de ' + info.min + ' a ' + info.max + '.' });
      if(!repetida && esPreV){
        if(limite('hzp|' + uid, 20, 3600000)) return enviar(res, { ok: false, code: 'limite', message: 'Hiciste muchas compras seguidas. Espera un poco.' }, 429);
        // una sola preventa por jugador (las devueltas no cuentan)
        const ya = await rest('ordenes_saldo_items?clave=eq.hz_pre&ff_id=eq.' + ff + '&select=estado&limit=20');
        if(Array.isArray(ya.json) && ya.json.some(x => !/reembols|fallid|cancel|rechaz/i.test(String(x.estado || '')))) return enviar(res, { ok: false, code: 'repetida', message: 'Ese ID ya tiene su Pase Booyah reservado (solo se permite uno por jugador). No se te cobró.' });
        const v = await HZ.validar(sk.pase.id, ff).catch(() => null);
        if(v && v.valido === false){
          if(v.motivo === 'wrong_region') return enviar(res, { ok: false, code: 'region', message: 'Esa cuenta' + (v.nombre ? ' (' + v.nombre + ')' : '') + ' es de la región ' + (v.region || 'otra') + ': la preventa solo es para cuentas de SUR (Latinoamérica) o US. No se te cobró.' });
          if(v.motivo === 'player_not_found') return enviar(res, { ok: false, code: 'id', message: 'Ese ID de Free Fire no existe. Revísalo: no se te cobró.' });
          if(v.motivo === 'invalid_format') return enviar(res, { ok: false, code: 'id', message: 'Revisa tu ID de Free Fire (solo números).' });
        }
        const reg = v && v.region_prod === 'US' ? 'US' : 'SUR';
        if(!preAbierta(reg)) return enviar(res, { ok: false, code: 'cerrada', message: 'La preventa para cuentas de ' + reg + ' ya cerró. No se te cobró.' });
      }
      if(!repetida && !esPreV){
        if(limite('hzp|' + uid, 20, 3600000)) return enviar(res, { ok: false, code: 'limite', message: 'Hiciste muchas compras seguidas. Espera un poco.' }, 429);
        const costo = Number(sk[t].precio_usd);
        if(costo > 0 && costo > info.usd + 1e-9) return enviar(res, { ok: false, code: 'precio', message: 'Precio en actualización: intenta en unos minutos. No se te cobró.' }, 409);
        if(!info.disponible) return enviar(res, { ok: false, code: 'sin_stock', message: 'Sin stock por este momento. No se te cobró.' }, 409);
        if(t !== 'pase'){ const rv = await HZ.reservaOk(costo * q).catch(() => ({ ok: true })); if(!rv.ok) return enviar(res, { ok: false, code: 'sin_stock', message: 'Sin stock por este momento. No se te cobró.' }, 409); }
        // ID y región de la cuenta (el pedido va solo a su región: SUR o US). Se cobra solo si su región tiene stock para esa cantidad.
        const v = await HZ.validar(sk[t].id, ff).catch(() => null);
        if(v && v.valido === false){
          if(v.motivo === 'wrong_region') return enviar(res, { ok: false, code: 'region', message: 'Esa cuenta' + (v.nombre ? ' (' + v.nombre + ')' : '') + ' es de la región ' + (v.region || 'otra') + ': este producto solo llega a cuentas de SUR (Latinoamérica) o US. No se te cobró.' });
          if(v.motivo === 'player_not_found') return enviar(res, { ok: false, code: 'id', message: 'Ese ID de Free Fire no existe. Revísalo: no se te cobró.' });
          if(v.motivo === 'invalid_format') return enviar(res, { ok: false, code: 'id', message: 'Revisa tu ID de Free Fire (solo números).' });
        }
        const enReg = v && v.region_stock != null ? v.region_stock : null, regTxt = v && v.region_prod === 'US' ? 'US' : 'SUR';
        const disp = enReg != null ? enReg : (info.total != null ? info.total : null);
        if(disp != null && disp < q) return enviar(res, { ok: false, code: 'sin_stock', message: disp < 1 ? 'No hay stock en ' + (enReg != null ? regTxt : 'el servidor') + ' por ahora. No se te cobró.' : 'Solo hay ' + disp + ' disponibles' + (enReg != null ? ' en ' + regTxt : '') + '. Baja la cantidad: no se te cobró.' }, 409);
      }
      const total = Math.ceil(info.usd * q * HZ.TC() * 100 - 1e-9) / 100, nombre = HZ_NOMBRE[t] + (q > 1 ? ' x' + q : '');
      if(esPreV) await preFila().catch(() => {});
      const r = await rpc('hz_pagar', { p_user: uid, p_idem: idem, p_clave: 'hz_' + HZ_COD[t], p_nombre: esPreV ? 'Pase Booyah · Preventa (próxima temporada)' : nombre, p_grupo: esPreV ? 'pase' : t, p_srv: 'hz_' + HZ_COD[t] + '_' + q, p_img: HZ_IMG[t], p_total: total, p_ff: ff });
      if(r.status >= 400 || !r.json || !r.json.ok){
        const e = errorSql(msgErr(r)); if(e) return enviar(res, Object.assign({ ok: false }, e));
        if(/hz_pagar|does not exist|schema cache/.test(msgErr(r))) return enviar(res, { ok: false, code: 'db', message: 'Falta activar esta compra (servidor2_cantidad.sql). No se te cobró.' });
        return enviar(res, { ok: false, code: 'db', message: 'No se pudo procesar el pago. No se te cobró. Intenta de nuevo.' });
      }
      const oid = r.json.orden_id;
      if(!r.json.repetida){
        try{
          const ri = await rest('ordenes_saldo_items?orden_id=eq.' + oid + '&select=id&limit=1'), it0 = Array.isArray(ri.json) ? ri.json[0] : null;
          const rp = await rest('pedidos', { method: 'POST', headers: { Prefer: 'return=representation' }, body: J({ username: p.username, producto: nombre + ' (AUTO · SALDO · OS' + oid + ')', cantidad: String(q), tipo: 'otro', ff_id: ff, precio: total, progreso_total: 0, estado: 'pendiente' }) });
          const ped = Array.isArray(rp.json) ? rp.json[0] : null;
          if(ped && ped.id != null && it0) await rest('ordenes_saldo_items?id=eq.' + it0.id, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: J({ pedido_id: String(ped.id) }) });
        }catch(e){}
        telegram('🛒 <b>COMPRA CON SALDO · OS' + oid + '</b>\n👤 ' + esc(p.username) + '\n🎁 ' + esc(nombre) + ' → ID ' + esc(ff) + ' (automática)\n💳 Método: saldo CiberStore\n💰 Total: ' + dinero(total) + '\n🏦 Saldo restante: ' + dinero(r.json.saldo));
        aviso(uid, 'Compra realizada', 'Pedido OS' + oid + ' por ' + dinero(total) + ' pagado con tu saldo.');
      }
      return enviar(res, { ok: true, repetida: !!r.json.repetida, saldo: Number(r.json.saldo), orden: await snapshot(oid) });
    }
    if(a === 'pagar'){
      if(p.banned) return enviar(res, { ok: false, code: 'suspendida', message: 'Tu cuenta está suspendida. Contacta a soporte.' });
      const items = Array.isArray(b.items) ? b.items : [];
      if(!items.length || items.length > 100) return enviar(res, { ok: false, code: 'solicitud', message: 'Tu pedido está vacío.' });
      const lim = items.map(x => ({ clave: String((x && x.clave) || '').slice(0, 40), ff_id: String((x && x.ff_id) || '').replace(/\s+/g, '') }));
      if(lim.some(x => esLjReg(x.clave)) && !(await modsLeer(false)).lj_regalos) return enviar(res, { ok: false, code: 'sin_stock', message: 'Ese servidor no está disponible por ahora. Compra el Pase Booyah en el Servidor 1. No se te cobró.' }, 409);
      if(lim.some(x => esCoReg(x.clave)) && !(await modsLeer(false)).co_regalos) return enviar(res, { ok: false, code: 'sin_stock', message: 'Ese servidor no está disponible por ahora. Compra en otro servidor. No se te cobró.' }, 409);
      const idem = String(b.idem || '');
      if(!/^[A-Za-z0-9_-]{8,100}$/.test(idem)) return enviar(res, { ok: false, code: 'solicitud', message: 'Solicitud inválida. Recarga la página.' });
      // Diamantes al 50%: se compran solos, de a un paquete, y solo si la cuenta aún tiene ese descuento (consulta nueva a Volsever)
      const d50 = lim.filter(x => /^d50_\d+$/.test(x.clave));
      if(d50.length){
        if(d50.length !== lim.length || d50.length !== 1) return enviar(res, { ok: false, code: 'solicitud', message: 'Los diamantes al 50% se piden de uno en uno, sin otros productos.' });
        const x = d50[0], n = Number(x.clave.slice(4));
        if(!/^\d{5,15}$/.test(x.ff_id)) return enviar(res, { ok: false, code: 'id', message: 'Revisa tu ID de Free Fire (solo números, de 5 a 15 dígitos).' });
        const rep = await rest('ordenes_saldo?idem=eq.' + encodeURIComponent(idem) + '&select=id&limit=1');
        if(!(Array.isArray(rep.json) && rep.json.length)){   // si es el reintento de un pedido ya hecho, no se vuelve a validar
          if(limite('d5b|' + uid, 3, 60000)) return enviar(res, { ok: false, code: 'limite', message: 'Espera un momento antes de otro pedido al 50%.' }, 429);
          const ya = await d50Pedidos(x.ff_id);
          if(ya[n]) return enviar(res, { ok: false, code: 'd50_ya', message: 'Ya hay un pedido de ' + n.toLocaleString('en-US') + ' diamantes al 50% para ese ID. Cada paquete se usa una sola vez por cuenta.' }, 409);
          const chk = await checkD50(x.ff_id, true);
          if(!chk.ok) return enviar(res, { ok: false, code: chk.code, message: chk.message }, chk.code === 'NOT_FOUND' ? 404 : 503);
          if(!chk.eligible[n]) return enviar(res, { ok: false, code: 'd50_usado', message: 'Esa cuenta ya usó el descuento del paquete de ' + n.toLocaleString('en-US') + ' diamantes. Elige otro paquete.' }, 409);
        }
      }
      // Nick color (Craftland): se compra solo, de a uno, y solo si el proveedor tiene stock (así no se cobra algo que no se puede entregar)
      const cl = lim.filter(x => /^cl_/.test(x.clave));
      if(cl.length){
        if(cl.length !== lim.length || cl.length !== 1) return enviar(res, { ok: false, code: 'solicitud', message: 'El Nick color se pide de uno en uno, sin otros productos.' });
        if(!CRAFT.idOk(cl[0].ff_id)) return enviar(res, { ok: false, code: 'id', message: 'Revisa tu ID de Free Fire (solo números, de 6 a 15 dígitos).' });
        const rep = await rest('ordenes_saldo?idem=eq.' + encodeURIComponent(idem) + '&select=id&limit=1');
        if(!(Array.isArray(rep.json) && rep.json.length)){   // un reintento de un pedido ya hecho no se vuelve a validar
          if(limite('clp|' + uid, 20, 60000)) return enviar(res, { ok: false, code: 'limite', message: 'Espera un momento antes de otro pedido.' }, 429);
          const dsp = await CRAFT.disponible(CRAFT.nivelDe(cl[0].clave));
          if(dsp.alerta) AL.avisarFalla('craft', '🔴 CRAFTLAND: ' + dsp.alerta, 'Revisa CRAFT_API_KEY en Vercel.', 30 * 60000).catch(() => {});
          if(!dsp.ok) return enviar(res, { ok: false, code: dsp.code, message: dsp.message }, 503);
        }
      }
      // Producto marcado SIN STOCK por una falla reciente del proveedor: no se cobra (un reintento de un pedido ya hecho sí pasa)
      {
        const m0 = await agotadoMapa();
        if(Object.keys(m0).some(k => agotadoVigente(m0, k))){
          const kc0 = await leerCatalogo().catch(() => ({ productos: [] })), mal = lim.map(x => (kc0.productos || []).find(y => y.clave === x.clave)).filter(c => c && agotadoVigente(m0, srvDe(c)));
          if(mal.length){
            const rep0 = await rest('ordenes_saldo?idem=eq.' + encodeURIComponent(idem) + '&select=id&limit=1');
            if(!(Array.isArray(rep0.json) && rep0.json.length)) return enviar(res, { ok: false, code: 'sin_stock', message: (mal[0].grupo === 'pase' ? 'Los pases' : mal[0].nombre) + ' están sin stock por ahora. Intenta más tarde: no se te cobró.' }, 409);
          }
        }
      }
      // Pase Booyah automático (Lojaff): mensaje personalizado + stock según la billetera del proveedor (así no se cobra algo que no se puede enviar)
      {
        const kc = await leerCatalogo().catch(() => ({ productos: [] })), esPase = x => { const c = (kc.productos || []).find(y => y.clave === x.clave); return !!c && c.grupo === 'pase' && c.entrega === 'auto' && !HZ.esHz(x.clave); };
        const ps = lim.filter(esPase);
        if(ps.length){
          const msj = LJ.limpiarMensaje(b.mensaje);
          lim.forEach(x => { if(esPase(x)) x.mensaje = msj; });
          const rep = await rest('ordenes_saldo?idem=eq.' + encodeURIComponent(idem) + '&select=id&limit=1');
          if(!(Array.isArray(rep.json) && rep.json.length)){   // un reintento de un pedido ya hecho no se vuelve a validar
            const sd = await paseStock();
            if(!sd.ok) return enviar(res, { ok: false, code: 'proveedor', message: sd.code === 'sin_configurar' ? 'El envío automático del pase aún no está activado.' : 'No pudimos comprobar el stock de pases. Intenta en unos minutos: no se te cobró.' }, 503);
            if(sd.unidades != null && sd.unidades < ps.length) return enviar(res, { ok: false, code: 'sin_stock', message: sd.unidades < 1 ? 'Los pases están agotados por ahora. Intenta más tarde: no se te cobró.' : 'Solo hay ' + sd.unidades + ' pases disponibles ahora. Baja la cantidad: no se te cobró.' }, 409);
          }
        }
      }
      // Servidor 2 (Hexz): se comprueba stock y que el paquete se pueda enviar ANTES de cobrar
      {
        const hzs = lim.filter(x => HZ.esHz(x.clave));
        if(hzs.length){
          const rep = await rest('ordenes_saldo?idem=eq.' + encodeURIComponent(idem) + '&select=id&limit=1');
          if(!(Array.isArray(rep.json) && rep.json.length)){   // un reintento de un pedido ya hecho no se vuelve a validar
            if(hzs.length !== lim.length) return enviar(res, { ok: false, code: 'solicitud', message: 'Los productos del Servidor 2 se compran aparte de los demás.' });
            const sk = await HZ.stock(true);
            if(!sk.ok) return enviar(res, { ok: false, code: 'proveedor', message: sk.code === 'sin_configurar' ? 'El Servidor 2 aún no está activado.' : 'No pudimos comprobar el stock del Servidor 2. Intenta en unos minutos: no se te cobró.' }, 503);
            const need = {}; hzs.forEach(x => { const sp = HZ.SRV[x.clave]; if(sp){ need[sp[0]] = (need[sp[0]] || 0) + sp[1]; } });
            for(const t of Object.keys(need)){
              const r = sk[t];
              if(!r || !r.ok || !r.disponible) return enviar(res, { ok: false, code: 'sin_stock', message: 'Sin stock en el Servidor 2 por este momento. Prueba con el Servidor 1: no se te cobró.' }, 409);
              if(r.total != null && r.total < need[t]) return enviar(res, { ok: false, code: 'sin_stock', message: 'Solo hay ' + r.total + ' disponibles en el Servidor 2. Baja la cantidad o usa el Servidor 1: no se te cobró.' }, 409);
            }
          }
        }
      }
      if(limite('p|' + uid, 25, 3600000)) return enviar(res, { ok: false, code: 'limite', message: 'Hiciste muchas compras seguidas. Espera un poco.' }, 429);
      const r = await rpc('checkout_pagar', { p_user: uid, p_idem: idem, p_items: lim });
      if(r.status >= 400 || !r.json || !r.json.ok){
        const e = errorSql(msgErr(r));
        if(e) return enviar(res, Object.assign({ ok: false }, e));
        const det = ' [Supabase ' + r.status + ': ' + msgErr(r).slice(0, 180) + ' · llave: ' + rolLlave() + ' · proyecto: ' + hostBd() + ']';
        if(/checkout_pagar|does not exist|relation|schema cache|permission denied/.test(msgErr(r))) return enviar(res, { ok: false, code: 'db', message: 'No se pudo usar el pago con saldo.' + det });
        return enviar(res, { ok: false, code: 'db', message: 'No se pudo procesar el pago. No se te cobró. Intenta de nuevo.' + det });
      }
      const oid = r.json.orden_id;
      if(!r.json.repetida){
        // Pedidos del panel (uno por producto+ID para lo manual, uno por unidad para lo automático)
        try{
          const ri = await rest('ordenes_saldo_items?orden_id=eq.' + oid + '&order=id.asc'); const its = Array.isArray(ri.json) ? ri.json : [];
          const grupos = new Map();
          its.forEach(i => { const k = i.entrega === 'manual' ? 'm|' + i.clave + '|' + i.ff_id : 'a|' + i.id; if(!grupos.has(k)) grupos.set(k, []); grupos.get(k).push(i); });
          for(const g of grupos.values()){
            const f = g[0], q = g.length, suma = g.reduce((s, x) => s + Number(x.precio), 0);
            const nombre = f.nombre + (q > 1 ? ' x' + q : '') + (f.entrega === 'auto' ? ' (AUTO · SALDO · OS' + oid + ')' : ' (SALDO · OS' + oid + ')');
            const rp = await rest('pedidos', { method: 'POST', headers: { Prefer: 'return=representation' }, body: J({ username: p.username, producto: nombre, cantidad: String(q), tipo: 'otro', ff_id: f.ff_id, precio: Math.round(suma * 100) / 100, progreso_total: 0, estado: 'pendiente' }) });
            const ped = Array.isArray(rp.json) ? rp.json[0] : null;
            if(ped && ped.id != null) await rest('ordenes_saldo_items?id=in.(' + g.map(x => x.id).join(',') + ')', { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: J({ pedido_id: String(ped.id) }) });
          }
        }catch(e){ /* el cobro y la orden ya están guardados; el panel también las muestra en Órdenes con saldo */ }
        const resumen = new Map(); (await (async () => { const ri = await rest('ordenes_saldo_items?orden_id=eq.' + oid); return Array.isArray(ri.json) ? ri.json : []; })()).forEach(i => { const k = i.nombre; const x = resumen.get(k) || { n: 0, ids: new Set(), auto: i.entrega === 'auto' }; x.n++; x.ids.add(i.ff_id); resumen.set(k, x); });
        const lineas = Array.from(resumen.entries()).map(([n, x]) => '🎁 ' + esc(n) + ' x' + x.n + ' → ID ' + esc(Array.from(x.ids).join(', ')) + (x.auto ? ' (automática)' : ' (regalo manual)'));
        telegram('🛒 <b>COMPRA CON SALDO · OS' + oid + '</b>\n👤 ' + esc(p.username) + '\n' + lineas.join('\n') + '\n💳 Método: saldo CiberStore\n💰 Total: ' + dinero(r.json.total) + '\n🏦 Saldo restante: ' + dinero(r.json.saldo));
        aviso(uid, 'Compra realizada', 'Pedido OS' + oid + ' por ' + dinero(r.json.total) + ' pagado con tu saldo.');
      }
      const snap = await snapshot(oid);
      return enviar(res, { ok: true, repetida: !!r.json.repetida, saldo: Number(r.json.saldo), orden: snap });
    }

    // ───────── entregar (una unidad automática por llamada) ─────────
    if(a === 'entregar'){
      const oid = Number(b.orden_id); if(!(oid > 0)) return enviar(res, { ok: false, code: 'solicitud', message: 'Pedido inválido' });
      const ro = await rest('ordenes_saldo?id=eq.' + oid + '&user_id=eq.' + encodeURIComponent(uid) + '&select=id'); if(!(Array.isArray(ro.json) && ro.json.length)) return enviar(res, { ok: false, code: 'no_existe', message: 'No encontramos ese pedido' }, 404);
      if(limite('e|' + uid, 60, 60000)) return enviar(res, { ok: false, code: 'limite', message: 'Espera un momento' }, 429);
      const rc = await rpc('checkout_item_reclamar', { p_orden: oid });
      if(rc.status >= 400 || !rc.json) return enviar(res, { ok: false, code: 'db', message: 'No se pudo continuar la entrega' });
      const item = rc.json.item;
      if(item){
        const rfx = /^rbx/.test(String(item.srv || '')) ? await refRbx(item.id) : '';
        const ped = await (async () => { const ri = await rest('ordenes_saldo_items?id=eq.' + item.id + '&select=pedido_id'); return Array.isArray(ri.json) && ri.json[0] ? ri.json[0].pedido_id : null; })();
        const llave = 'cs-os' + oid + '-' + item.id;
        // Craftland no tiene llave de idempotencia: si un intento anterior se cortó, NO se vuelve a pedir (podría duplicarse): se manda a verificar a mano
        let intentosCl = 1; if(/^(cl|lj)_/.test(String(item.srv || ''))){ const ri2 = await rest('ordenes_saldo_items?id=eq.' + item.id + '&select=intentos'); intentosCl = Number(Array.isArray(ri2.json) && ri2.json[0] ? ri2.json[0].intentos : 1) || 1; }
        const pr = intentosCl > 1 ? { success: false, code: 'PROVIDER_ERROR', error: 'Un intento anterior se cortó: revisa en el panel del proveedor (' + (/^lj_/.test(String(item.srv || '')) ? 'Lojaff' : 'Craftland') + ') si el pedido del ID ' + item.ff_id + ' ya existe antes de repetirlo (reembolsa si no existe)' }
          : await llamarProveedor({ action: 'comprar', producto: item.srv, player_id: item.ff_id, client_name: p.username, idempotency_key: llave, precio_mxn: HZ.esHz(item.srv) ? Number(item.precio) : undefined, mensaje: /^lj_/.test(String(item.srv || '')) ? await (async () => { try{ const rm = await rest('ordenes_saldo_items?id=eq.' + item.id + '&select=mensaje'); return Array.isArray(rm.json) && rm.json[0] ? rm.json[0].mensaje || '' : ''; }catch(e){ return ''; } })() : undefined }, req);
        if(/^lj_/.test(String(item.srv || ''))){   // avisos del proveedor del Pase: llave mala, billetera vacía o saldo bajo
          if(pr && pr.success && pr.respaldo && pr.p1 && (!global.__p2Av || Date.now() - global.__p2Av > 600000)){ global.__p2Av = Date.now(); telegram('🔁 <b>Pase Booyah · entregó el RESPALDO</b>\nEl proveedor principal falló (' + esc(String(pr.p1.error || '').slice(0, 120)) + ') y el pedido OS' + oid + ' salió por el proveedor 2. Revisa el principal.'); }
          if(pr && (pr.http === 401 || pr.http === 402)){ global.__ljAv = global.__ljAv || {}; if(!global.__ljAv[pr.http] || Date.now() - global.__ljAv[pr.http] > 600000){ global.__ljAv[pr.http] = Date.now(); telegram('🚨 <b>LOJAFF · ' + (pr.http === 401 ? 'llave API inválida' : 'SIN SALDO en la billetera') + '</b>\nLos pases se están reembolsando a los clientes. ' + (pr.http === 402 ? 'Recarga tu billetera en lojaff.com.' : 'Revisa LOJAFF_API_KEY en Vercel.') + '\n❗ ' + esc(pr.error || '')); } }
          else if(pr && pr.success && pr.saldo_restante != null && pr.saldo_restante < Math.max(20, (Number(pr.debitado) || 0) * 6) && (!global.__ljBajo || Date.now() - global.__ljBajo > 6 * 3600000)){ global.__ljBajo = Date.now(); telegram('⚠️ <b>LOJAFF · saldo bajo</b>\nTe quedan ' + pr.saldo_restante + ' en tu billetera de lojaff.com. Recarga antes de que se acabe.'); }
        }
        let est, err = null, ref = null;
        if(pr && pr.success && pr.status === 'COMPLETED'){ est = 'completada'; ref = { order_id: pr.order_id || null, reference: pr.reference || null, via: pr.via || null };
          if(/^rbx/.test(String(item.srv || ''))){
            if(Array.isArray(pr.codigos) && pr.codigos.length) ref.codigos = pr.codigos;
            else { est = 'verificar'; err = 'El proveedor entregó el Robux pero no se pudo leer el código: revísalo en Central One (' + (pr.reference || '') + ') y envíaselo al cliente'; ref.forma = pr.forma || null; }
          }
        }
        else if(pr && pr.success && pr.status === 'PENDING'){ est = 'enviada'; ref = { order_id: pr.order_id || null, reference: pr.reference || null, via: pr.via || null }; }
        else {
          err = String((pr && (pr.error || pr.status)) || 'sin confirmar'); const code = String((pr && pr.code) || '');
          est = (code === 'PURCHASE_FAILED' || code === 'PRODUCT_INACTIVE' || code === 'ENDPOINT_DISABLED') ? 'rechazada' : 'verificar';
        }
        if(est === 'rechazada' && item.srv && ((pr && pr.sin_stock) || (pr && pr.code === 'PURCHASE_FAILED' && !/^lj_/.test(String(item.srv)) && RX_SINSTOCK.test(String(err || ''))))){ await agotadoMarcar(item.srv, err); telegram('🚫 <b>' + esc(item.nombre) + ' BLOQUEADO por falta de stock</b>\nNo se podrá comprar durante ' + Math.round(AGOTADO_MS / 60000) + ' min (luego se prueba una compra). Puedes reabrirlo ya en Estado del Sistema.'); }
        else if((est === 'completada' || est === 'enviada') && item.srv){ const m1 = await agotadoMapa(); if(m1[item.srv]) await agotadoQuitar(item.srv); }
        const rr = await rpc('checkout_item_resultado', { p_item: item.id, p_estado: est, p_ref: ref, p_error: err });
        if(rr.status >= 400){
          // no se pudo guardar el resultado: queda "procesando" y se reintentará con la MISMA llave (el proveedor no entrega dos veces)
          telegram('🔥 <b>OS' + oid + ' · no se pudo guardar el resultado</b>\n' + esc(item.nombre) + ' → ID ' + esc(item.ff_id) + '\nResultado: ' + est + ' · ' + esc(err || '') + '\nLlave: ' + llave);
        } else {
          await pedidoEstado(ped, PEDIDO_EST[est] || 'procesando', est === 'rechazada' ? 'Reembolsado a tu saldo: ' + (paraCliente(err) || '') : (est === 'verificar' ? 'En verificación por el equipo' : null));
          if(est === 'rechazada' && pr && pr.sin_stock) telegram('📦 <b>SIN STOCK · OS' + oid + ' reembolsada automáticamente</b>\n👤 ' + esc(p.username) + '\n🎁 ' + esc(item.nombre) + ' → ID ' + esc(item.ff_id) + '\n❗ ' + esc(err) + (pr.detalle ? '\n' + esc(pr.detalle) : '') + '\nLojaff no pudo enviar el pase (cuentas/stock agotados o caído). El saldo ya volvió al cliente. Recarga o revisa tu billetera/cuentas en lojaff.com.');
          else if(est === 'rechazada') telegram('↩️ <b>OS' + oid + ' · unidad rechazada y reembolsada</b>\n👤 ' + esc(p.username) + '\n🎁 ' + esc(item.nombre) + ' → ID ' + esc(item.ff_id) + '\n❗ ' + esc(err));
          if(est === 'verificar' && ref && ref.forma) telegram('🔎 <b>OS' + oid + ' · formato que mandó Central One (sin códigos)</b>\n<code>' + esc(String(ref.forma).slice(0, 2600)) + '</code>\nPásaselo a tu desarrollador para que el código se lea solo.');
          if(est === 'verificar') telegram('🚨 <b>OS' + oid + ' · VERIFICAR a mano</b>\n👤 ' + esc(p.username) + '\n🎁 ' + esc(item.nombre) + (rfx ? ' · <b>' + rfx + '</b>' : ' → ID ' + esc(item.ff_id)) + '\n❗ ' + esc(err) + '\n🔑 ' + llave + '\nNo se reembolsó: revisa con el proveedor y resuélvelo en el panel (Órdenes con saldo).');
          if(est === 'enviada' || est === 'completada') telegram('⚡ <b>OS' + oid + ' · entrega automática ' + (est === 'completada' ? '✅ completada' : '⏳ en proceso') + '</b>\n👤 ' + esc(p.username) + '\n🎁 ' + esc(item.nombre) + ' → ID ' + esc(item.ff_id) + (ref && ref.via ? '\n📡 ' + esc(ref.via) : '') + gananciaTxt(item.precio, pr && pr.costo_usd));
        }
      }
      const snap = await snapshot(oid);
      return enviar(res, { ok: true, orden: snap, siguiente: !!(snap && snap.por_entregar > 0 && item) });
    }

    // ───────── refrescar unidades "en proceso" con el proveedor ─────────
    if(a === 'refrescar'){
      const oid = Number(b.orden_id); if(!(oid > 0)) return enviar(res, { ok: false, code: 'solicitud', message: 'Pedido inválido' });
      const ro = await rest('ordenes_saldo?id=eq.' + oid + '&user_id=eq.' + encodeURIComponent(uid) + '&select=id'); if(!(Array.isArray(ro.json) && ro.json.length)) return enviar(res, { ok: false, code: 'no_existe', message: 'No encontramos ese pedido' }, 404);
      if(limite('r|' + uid, 30, 60000)) return enviar(res, { ok: false, code: 'limite', message: 'Espera un momento' }, 429);
      const ri = await rest('ordenes_saldo_items?orden_id=eq.' + oid + '&estado=in.(enviada,verificar)&select=id,estado,grupo,proveedor,pedido_id,nombre,ff_id,srv'); const its = Array.isArray(ri.json) ? ri.json : [];
      let consultadas = 0, cambios = 0;
      for(const i of its){
        let oidp = i.proveedor && i.proveedor.order_id;
        if(!oidp && i.estado === 'verificar' && i.grupo === 'craftland'){
          // Craftland "en verificación": se busca un pedido reciente de ese ID en el proveedor
          const bu = await llamarProveedor({ action: 'buscar', craftland: true, player_id: i.ff_id }, req).catch(() => null); consultadas++;
          if(bu && bu.success && bu.order_id){ await rpc('checkout_item_resultado', { p_item: i.id, p_estado: bu.status === 'COMPLETED' ? 'completada' : 'enviada', p_ref: { order_id: bu.order_id, reference: bu.reference || null, via: bu.via || null }, p_error: null }); cambios++; }
          continue;
        }
        if(!oidp && i.estado === 'verificar' && i.grupo !== 'craftland'){
          // Unidad "en verificación" (se cortó la espera): se busca el pedido en el proveedor por su clave
          const bu = await llamarProveedor({ action: 'buscar', producto: HZ.esHz(i.srv) ? i.srv : undefined, client_name: p.username, idempotency_key: 'cs-os' + oid + '-' + i.id, regalo: true, robux: i.grupo === 'robux' }, req); consultadas++;
          if(bu && bu.success && bu.status === 'COMPLETED' && i.grupo === 'robux' && !(Array.isArray(bu.codigos) && bu.codigos.length)){ continue; }
          if(bu && bu.success && bu.status === 'COMPLETED'){ await rpc('checkout_item_resultado', { p_item: i.id, p_estado: 'completada', p_ref: { order_id: bu.order_id || null, reference: bu.reference || null, via: bu.via || null, codigos: (bu.codigos && bu.codigos.length) ? bu.codigos : undefined }, p_error: null }); await pedidoEstado(i.pedido_id, 'completado'); cambios++; }
          else if(bu && bu.success && bu.status === 'PENDING'){ await rpc('checkout_item_resultado', { p_item: i.id, p_estado: 'enviada', p_ref: { order_id: bu.order_id || null, reference: bu.reference || null, via: bu.via || null }, p_error: null }); cambios++; }
          continue;   // si no se encuentra o figura fallido, se queda en verificación para revisarlo a mano (no se reembolsa solo)
        }
        if(!oidp) continue; consultadas++;
        const pr = await llamarProveedor({ action: 'estado', order_id: oidp, robux: i.grupo === 'robux', craftland: i.grupo === 'craftland' }, req);
        if(pr && pr.success && pr.status === 'COMPLETED'){
          if(i.grupo === 'robux' && !(Array.isArray(pr.codigos) && pr.codigos.length)) continue;   // sin código leído no se marca entregada: se queda para revisar
          await rpc('checkout_item_resultado', { p_item: i.id, p_estado: 'completada', p_ref: (i.grupo === 'robux' ? Object.assign({}, i.proveedor || {}, { codigos: pr.codigos }) : null), p_error: null }); await pedidoEstado(i.pedido_id, 'completado'); cambios++; }
        else if(pr && pr.success && (pr.status === 'FAILED' || pr.status === 'REFUNDED')){
          await rpc('checkout_item_resultado', { p_item: i.id, p_estado: 'rechazada', p_ref: null, p_error: String(pr.error || 'El proveedor canceló la entrega') }); await pedidoEstado(i.pedido_id, 'rechazado', 'Reembolsado a tu saldo'); cambios++;
          telegram('↩️ <b>OS' + oid + ' · el proveedor canceló una unidad (reembolsada)</b>\n👤 ' + esc(p.username) + '\n🎁 ' + esc(i.nombre) + ' → ID ' + esc(i.ff_id));
        }
      }
      return enviar(res, { ok: true, consultadas, cambios, orden: await snapshot(oid) });
    }

    // ───────── mis compras ─────────
    // ───────── Mis pedidos de Craftland: cada pedido con su avance en vivo ─────────
    if(a === 'cl_mis'){
      if(limite('clm|' + uid, 30, 60000)) return enviar(res, { ok: false, code: 'limite', message: 'Espera unos segundos.' }, 429);
      const ro = await rest('ordenes_saldo?user_id=eq.' + encodeURIComponent(uid) + '&select=id,creada&order=id.desc&limit=400');
      if(ro.status >= 400) return enviar(res, { ok: true, pedidos: [] });
      const os = Array.isArray(ro.json) ? ro.json : []; if(!os.length) return enviar(res, { ok: true, pedidos: [] });
      const fch = {}; os.forEach(o => { fch[o.id] = o.creada; });
      const ri = await rest('ordenes_saldo_items?orden_id=in.(' + os.map(o => o.id).join(',') + ')&grupo=eq.craftland&select=id,orden_id,clave,nombre,precio,ff_id,estado,proveedor&order=id.desc&limit=40');
      const its = Array.isArray(ri.json) ? ri.json : [];
      const c = (global.__sgc || (global.__sgc = new Map()));
      const vivo = async code => {
        const x = c.get(code); if(x && Date.now() - x.t < 8000) return x.v;
        const v = await CRAFT.seguir(code).catch(() => ({ ok: false, code: 'proveedor' }));
        if(v.ok || v.code === 'no_existe'){ if(c.size > 500) c.clear(); c.set(code, { t: Date.now(), v }); }
        return v;
      };
      const pedidos = await Promise.all(its.map(async (i, n) => {
        const code = i.proveedor && /^CL-/.test(String(i.proveedor.order_id || '')) ? String(i.proveedor.order_id).slice(3) : null;
        const fin = /reembols|fallid|cancel/.test(String(i.estado || ''));
        const v = code && n < 20 ? await vivo(code) : null;
        return { id: i.id, codigo: 'OS' + i.orden_id, nombre: i.nombre, nivel: CRAFT.nivelDe(i.clave), precio: Number(i.precio), ff_id: i.ff_id, creada: fch[i.orden_id] || null,
          estado_item: i.estado, devuelto: fin, seguir: code, vivo: v && v.ok ? v : null };
      }));
      return enviar(res, { ok: true, pedidos });
    }
    if(a === 'mis_ordenes'){
      const off = Math.max(0, Math.min(5000, Number(b.offset) || 0)), lim = Math.max(1, Math.min(50, Number(b.limit) || 20));
      const x = await cargarOrdenes('user_id=eq.' + encodeURIComponent(uid), '&limit=' + lim + '&offset=' + off);
      if(x.error) return enviar(res, { ok: true, ordenes: [], sin_tabla: true });
      const ordenes = x.os.map(o => armar(o, x.items, x.peds));
      return enviar(res, { ok: true, ordenes, hay_mas: x.os.length === lim, saldo: Number(p.saldo) || 0 });
    }

    return enviar(res, { ok: false, code: 'accion', message: 'Acción desconocida' });
  }catch(e){
    return enviar(res, { ok: false, code: 'error', message: 'Error del servidor. Si se descontó saldo, revisa Mis Compras: nunca se cobra sin dejar tu pedido registrado.' });
  }
};

module.exports.resumenGanancias = resumenGanancias;

// ── Correo de compra en tiempo real: justo después de pagar, entregar o refrescar una orden, se mandan los comprobantes
//    de lo que ya quedó ENTREGADO (antes de responder, máximo ~5 s; si tarda más, lo termina el siguiente barrido). ──
const _handlerCompras = module.exports, _resumenG = module.exports.resumenGanancias;
const AVISAR = new Set(['pagar', 'hz_pagar', 'entregar', 'refrescar', 'mis_ordenes']);
let PERFIL = null; try{ PERFIL = require('./perfil.js'); }catch(e){ PERFIL = null; }
module.exports = async function(req, res){
  const a = req && req.body && typeof req.body === 'object' ? String(req.body.action || '') : '';
  if(!AVISAR.has(a) || !PERFIL || typeof PERFIL.barrerCompras !== 'function') return _handlerCompras(req, res);
  const end = res.end.bind(res); let pend = null;
  res.end = function(){ pend = arguments; return res; };
  try{ await _handlerCompras(req, res); }
  finally{
    res.end = end;
    if(pend){
      try{ const ok = res.statusCode < 400 && /"ok":true/.test(String(pend[0] || '')); if(ok) await Promise.race([PERFIL.barrerCompras({ ms: 4500 }), new Promise(r => setTimeout(r, 5000))]); }catch(e){}
      end.apply(res, pend);
    }
  }
};
module.exports.resumenGanancias = _resumenG;
