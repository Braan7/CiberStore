// ═══════════════════════════════════════════════════════════════════════════
// api/_alerta.js · Protección de saldo con el proveedor + aviso por Telegram.
// Lo usan api/recarga.js (clientes) y api/co.js (tu panel). El guion bajo evita que Vercel lo publique como ruta.
//
// Cuando el saldo DISPONIBLE en Central One baja a CO_SALDO_MINIMO_USD (por defecto US$ 5) o menos, o no alcanza para el pedido:
//   · las recargas automáticas se pausan (la tienda lo muestra y no deja comprar),
//   · te llega un aviso por Telegram para que metas saldo, y otro cuando lo repones.
//
// Variables de entorno en Vercel (todas opcionales):
//   CO_SALDO_MINIMO_USD   saldo mínimo de seguridad en US$ (por defecto 5). Pon 0 para apagar la protección.
//   CO_ALERTA_CADA_MIN    cada cuántos minutos se repite el aviso mientras siga bajo (por defecto 60)
//   TG_BOT_TOKEN + TG_CHAT_ID   si las pones, el aviso va directo por tu bot de Telegram.
//   CO_ALERTA_URL         si no pones lo anterior, el aviso se manda por la función bright-task de tu Supabase (la de los comprobantes).
// ═══════════════════════════════════════════════════════════════════════════
'use strict';

const P = require('./_prov.js');   // Central One o Hexz (CO_PROVEEDOR=hexz)
const BASE = P.base();
const ALERTA_URL_DEFECTO = 'https://pnotsqsudqpwqzssevig.supabase.co/functions/v1/bright-task';

function umbral(){ const v = process.env.CO_SALDO_MINIMO_USD; if(v === undefined || String(v).trim() === '') return 5; const n = Number(v); return (isFinite(n) && n >= 0) ? n : 5; }
function cadaMin(){ const v = process.env.CO_ALERTA_CADA_MIN; if(v === undefined || String(v).trim() === '') return 60; const n = Number(v); return (isFinite(n) && n >= 0) ? n : 60; }
const usd = n => 'US$ ' + Number(n).toFixed(2);

async function conTiempo(url, opts, ms){
  const ctrl = new AbortController(), t = setTimeout(() => ctrl.abort(), ms || 6000);
  try{ return await fetch(url, Object.assign({}, opts, { signal: ctrl.signal })); } finally { clearTimeout(t); }
}

// ── Saldo disponible del proveedor (se recuerda 15 segundos para no consultarlo en cada visita) ──
let cache = { t: 0, saldo: null };
function invalidar(){ cache = { t: 0, saldo: null }; }
async function leerSaldo(){
  if(cache.saldo !== null && Date.now() - cache.t < 15000) return cache.saldo;
  try{
    const r = await conTiempo(BASE + '/balance', { headers: Object.assign({ Accept: 'application/json' }, P.auth('GET', BASE + '/balance', ''))  }, 6000);
    if(r.status !== 200) return null;
    const j = await r.json(), n = parseFloat(j && j.available_balance);
    if(!isFinite(n)) return null;
    cache = { t: Date.now(), saldo: n }; return n;
  }catch(e){ return null; }
}

// costo = lo que cuesta el pedido en el proveedor (0 si solo se quiere saber si hay saldo).
// Si no se puede leer el saldo, NO se bloquea (el proveedor igual rechazaría si no alcanza).
async function estado(costo){
  const um = umbral();
  if(um <= 0) return { pausa: false, saldo: null, umbral: um, verificado: false };
  const saldo = await leerSaldo();
  if(saldo === null) return { pausa: false, saldo: null, umbral: um, verificado: false };
  const bajo = saldo <= um, noAlcanza = costo > 0 && saldo < costo;
  return { pausa: bajo || noAlcanza, saldo, umbral: um, verificado: true, motivo: bajo ? 'saldo_bajo' : (noAlcanza ? 'no_alcanza' : null) };
}

// ── Avisos por Telegram ──
async function enviarAviso(titulo, saldoTxt, detalle){
  try{
    const tok = (process.env.TG_BOT_TOKEN || process.env.TG_TOKEN || process.env.BOT_TOKEN), chat = (process.env.TG_CHAT_ID || process.env.TG_CHAT || process.env.TG_ID);
    if(tok && chat){
      const r = await conTiempo('https://api.telegram.org/bot' + tok + '/sendMessage', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chat, text: titulo + '\n' + saldoTxt + '\n\n' + detalle }) }, 5000);
      return { enviado: r.status >= 200 && r.status < 300, via: 'telegram', http: r.status };
    }
    const r = await conTiempo(process.env.CO_ALERTA_URL || ALERTA_URL_DEFECTO, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ usuario: 'SISTEMA CIBERSTORE', metodo: titulo, monto: saldoTxt, extra: detalle, foto_base64: '' }) }, 5000);
    return { enviado: r.status >= 200 && r.status < 300, via: 'supabase', http: r.status };
  }catch(e){ return { enviado: false, via: 'error' }; }
}
let ultimaAlerta = 0, estabaEnPausa = false;
async function avisarSaldoBajo(saldo, motivo){
  estabaEnPausa = true;
  if(Date.now() - ultimaAlerta < cadaMin() * 60000) return { enviado: false, motivo: 'espera' };
  ultimaAlerta = Date.now();
  const r = await enviarAviso('⚠️ SALDO BAJO CON EL PROVEEDOR', 'Saldo disponible: ' + usd(saldo) + ' · mínimo: ' + usd(umbral()),
    'Mete saldo en ' + P.nombre() + '. Las recargas automáticas quedaron EN PAUSA y la tienda no deja comprar hasta que lo repongas.' + (motivo === 'no_alcanza' ? ' (Un cliente intentó un pedido que el saldo no cubre.)' : ''));
  if(!r.enviado) ultimaAlerta = 0;   // si no salió, que se reintente en la próxima ocasión
  return r;
}
async function avisarRecuperado(saldo){
  if(!estabaEnPausa) return { enviado: false };
  estabaEnPausa = false;
  return enviarAviso('✅ SALDO REPUESTO CON EL PROVEEDOR', 'Saldo disponible: ' + usd(saldo), 'Las recargas automáticas se reanudaron.');
}
// Después de una compra: el saldo acaba de bajar, ¿quedó en pausa?
async function despuesDeCompra(){
  invalidar(); const e = await estado(0);
  if(e.verificado && e.pausa) await avisarSaldoBajo(e.saldo, e.motivo);
  return e;
}
async function enviarPrueba(){
  return enviarAviso('🔔 PRUEBA DE AVISO · CIBERSTORE', 'Esto es una prueba', 'Si lo ves, los avisos de saldo bajo te van a llegar por aquí.');
}

// ── Avisos genéricos con memoria: "se cayó algo" (se repite cada cierto tiempo) y "ya volvió" (una sola vez) ──
// clave: 'proveedor', 'stock', 'volsever'… La memoria se guarda en la base (tabla estado_config, clave "aviso:<clave>") para que TODAS las instancias de Vercel
// compartan el mismo recuerdo (antes cada instancia tenía el suyo y el aviso se repetía cada pocos minutos). Si la base no responde, usa la memoria de la instancia.
const _fallas = {};
const SB = () => ({ url: String((process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.VITE_SUPABASE_URL) || '').replace(/\/+$/, ''), key: process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_SERVICE_ROLE || process.env.SUPABASE_SECRET_KEY || process.env.SERVICE_ROLE_KEY });
async function sbq(path, opts){
  const c = SB(); if(!c.url || !c.key) return null;
  try{ const r = await conTiempo(c.url + '/rest/v1/' + path, Object.assign({}, opts, { headers: Object.assign({ apikey: c.key, Authorization: 'Bearer ' + c.key, 'Content-Type': 'application/json' }, (opts && opts.headers) || {}) }), 4000);
    let j = null; try{ j = await r.json(); }catch(e){} return { status: r.status, json: j }; }catch(e){ return null; }
}
async function leerFalla(clave){
  const m = _fallas[clave] || { mal: false, t: 0, firma: '' };
  const r = await sbq('estado_config?clave=eq.' + encodeURIComponent('aviso:' + clave) + '&select=clave,valor');
  if(r && r.status === 200 && Array.isArray(r.json)){
    const fila = r.json.filter(x => x && x.clave === 'aviso:' + clave)[0] || (r.json.length === 1 && r.json[0] && r.json[0].clave === undefined ? r.json[0] : null);
    if(!fila) return r.json.every(x => x && x.clave !== undefined) ? { mal: false, t: 0, firma: '', db: true } : Object.assign({}, m, { db: false });
    try{ const v = JSON.parse(fila.valor); return { mal: !!v.mal, t: Number(v.t) || 0, firma: String(v.firma || ''), db: true }; }catch(e){}
  }
  return Object.assign({}, m, { db: false });
}
async function guardarFalla(clave, f){
  _fallas[clave] = { mal: f.mal, t: f.t, firma: f.firma };
  await sbq('estado_config?on_conflict=clave', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify([{ clave: 'aviso:' + clave, valor: JSON.stringify({ mal: f.mal, t: f.t, firma: f.firma }), actualizado: new Date().toISOString() }]) });
}
// ¿la lista nueva trae algo que no estaba en la anterior? (solo eso justifica avisar otra vez antes de tiempo; que algo se arregle o "parpadee" no)
const lineas = t => String(t || '').split('\n').map(x => x.trim()).filter(Boolean);
const hayNuevo = (viejo, nuevo) => { const v = new Set(lineas(viejo)); return lineas(nuevo).some(x => !v.has(x)); };
async function avisarFalla(clave, titulo, detalle, cadaMs){
  const f = await leerFalla(clave), firma = String(detalle || '');
  const nuevo = f.mal && f.firma !== firma && hayNuevo(f.firma, firma) && Date.now() - f.t > 30 * 60000;   // algo nuevo se agotó, y no más de 1 aviso por media hora
  if(f.mal && !nuevo && Date.now() - f.t < (cadaMs || 3 * 3600000)) return { enviado: false, motivo: 'espera' };
  const r = await enviarAviso(titulo, 'Revisa tu proveedor', detalle || '');
  if(r.enviado) await guardarFalla(clave, { mal: true, t: Date.now(), firma });
  else if(!f.mal) await guardarFalla(clave, { mal: true, t: 0, firma });   // que se reintente en la próxima ocasión
  return r;
}
// reinicia el recuerdo de una falla SIN mandar mensaje (p. ej. cuando se reabre un producto)
async function limpiarFalla(clave){ const f = await leerFalla(clave); if(f.mal) await guardarFalla(clave, { mal: false, t: 0, firma: '' }); }
async function avisarVolvio(clave, titulo, detalle){
  const f = await leerFalla(clave); if(!f.mal) return { enviado: false };
  await guardarFalla(clave, { mal: false, t: 0, firma: '' });
  return enviarAviso(titulo, 'Todo normal otra vez', detalle || '');
}
module.exports = { limpiarFalla, avisarFalla, avisarVolvio, enviarAviso, umbral, cadaMin, estado, leerSaldo, invalidar, avisarSaldoBajo, avisarRecuperado, despuesDeCompra, enviarPrueba };
