// ═════════════════════════════════════════════════════════════════
// Proveedor CRAFTLAND · "Nick Verde" (craftnew.squareweb.app)  — reemplaza al proveedor anterior
//   GET  /api/v1/balance        → balance_cents, cost_cents (costo por pedido) y sale_price_cents (tu precio en su Perfil). Valores en centavos (R$).
//   GET  /api/v1/player/{id}    → found, nick, level, likes, clan, eligible (+ message) y followers { current, target, missing }. No cobra. 60/min.
//   POST /api/v1/order {player_id} → crea el pedido y descuenta tu costo al instante; devuelve order.code y order.status
//   GET  /api/v1/order/{code}   → status: criando · fila · processando · concluido · falhou · analise (+ done / total / left / percent)
// Errores: 401 invalid_key · 403 not_reseller / banned · 429 rate_limited · 400 invalid_player_id · 404 player_not_found / order_not_found
//          402 saldo insuficiente · 409 perfil no elegible / pedido en curso para el ID / precio de venta no definido · 503 unavailable
// La llave vive SOLO en Vercel: CRAFT_API_KEY (la del proveedor nuevo). Opcional CRAFTNEW_BASE. Aquí no hay ninguna llave.
// Este archivo empieza con "_": NO cuenta como función de Vercel (límite del plan Hobby).
// ═════════════════════════════════════════════════════════════════
'use strict';
const BASE = () => String(process.env.CRAFTNEW_BASE || 'https://craftnew.squareweb.app').replace(/\/+$/, '');
const KEY = () => String(process.env.CRAFT_API_KEY || '').trim();
const dormir = ms => new Promise(r => setTimeout(r, ms));

async function http(path, opts, ms){
  opts = opts || {}; const ctrl = new AbortController(), t = setTimeout(() => ctrl.abort(), ms || 12000);
  try{
    const r = await fetch(BASE() + path, { method: opts.method || 'GET', signal: ctrl.signal,
      headers: Object.assign({ 'X-API-Key': KEY(), Authorization: 'Bearer ' + KEY(), Accept: 'application/json' }, opts.body ? { 'Content-Type': 'application/json' } : {}),
      body: opts.body ? JSON.stringify(opts.body) : undefined });
    let j = null; const txt = await r.text(); try{ j = JSON.parse(txt); }catch(e){}
    return { status: r.status, json: j, text: txt.slice(0, 300) };
  }finally{ clearTimeout(t); }
}
const err = j => String((j && (j.error || j.message)) || '').slice(0, 200);
const codigo = j => String((j && j.code) || '');

// Paquetes del proveedor ("level" en POST /api/v1/order): 6 = Nick Verde · 60 / 120 / 240 = +60k / +120k / +240k seguidores
// Costo por paquete en centavos de R$ (el proveedor solo informa el del nivel básico). Se puede cambiar en Vercel: CRAFT_COSTOS="6:1350,60:1400,120:2700,240:4800"
const NIVELES = [6, 60, 120, 240];
// Precios por paquete que manda el proveedor en /balance ("prices_cents"): { "6": 1350, "60": 1400, … } o [{ level, cents }]
function preciosProv(pc){
  const out = {}; if(!pc) return out;
  if(Array.isArray(pc)) pc.forEach(x => { const n = Number(x && (x.level != null ? x.level : x.nivel)), c = Number(x && (x.cents != null ? x.cents : (x.price_cents != null ? x.price_cents : x.cost_cents))); if(NIVELES.includes(n) && c > 0) out[n] = c; });
  else if(typeof pc === 'object') Object.keys(pc).forEach(k => { const n = Number(String(k).replace(/\D/g, '')), v = pc[k], c = Number(v && typeof v === 'object' ? (v.cents != null ? v.cents : (v.cost_cents != null ? v.cost_cents : v.price_cents)) : v); if(NIVELES.includes(n) && c > 0) out[n] = c; });
  return out;
}
function costos(prov){
  const c = { 6: 1350, 60: 1400, 120: 2700, 240: 4800 };
  Object.assign(c, prov || {});   // lo que diga el proveedor manda
  String(process.env.CRAFT_COSTOS || '').split(',').forEach(x => { const m = /^\s*(\d+)\s*:\s*(\d+)\s*$/.exec(x); if(m && NIVELES.includes(Number(m[1]))) c[m[1]] = Number(m[2]); });
  return c;
}
// clave del catálogo → nivel: cl_60 → 60, cl_120 → 120, cl_240 → 240; cl_nick (o cualquier otra) → 6
function nivelDe(clave){ const m = /^cl_(\d+)$/.exec(String(clave || '')); const n = m ? Number(m[1]) : 6; return NIVELES.includes(n) ? n : 6; }
function mapEstado(s){
  s = String(s || '').toLowerCase();
  if(/conclu|complet|done|entreg/.test(s)) return 'COMPLETED';
  if(/falh|fail|cancel|reemb|estorn/.test(s)) return 'FAILED';
  return 'PENDING';   // criando · fila · processando · analise → se sigue consultando
}
function leerPedido(j){
  const o = (j && j.order) || j || {};
  return { code: o.code != null ? String(o.code) : null, estado: mapEstado(o.status), crudo: o.status != null ? String(o.status).slice(0, 40) : null,
    texto: o.status_text ? String(o.status_text).slice(0, 60) : null, hecho: Number(o.done) || 0, total: Number(o.total) || 0, pct: Number(o.percent) || 0, seguimiento: o.track_url || null };
}
const idOk = id => /^\d{6,15}$/.test(String(id || ''));

async function balance(){
  const r = await http('/api/v1/balance', null, 8000);
  if(r.status === 401 || r.status === 403) return { ok: false, code: 'llave', alerta: 'rechazó la llave o la cuenta (' + r.status + ' ' + codigo(r.json) + ')' };
  if(r.status !== 200 || !r.json || r.json.ok === false) return { ok: false, code: 'proveedor' };
  const b = r.json, saldo = Number(b.balance_cents), costo = Number(b.cost_cents), venta = Number(b.sale_price_cents);
  return { ok: true, saldo: isFinite(saldo) ? saldo : null, costo: isFinite(costo) ? costo : null, venta: isFinite(venta) ? venta : null, texto: b.balance || null, precios: preciosProv(b.prices_cents) };
}

// Antes de cobrar al cliente: el proveedor responde y tiene saldo para un pedido
async function disponible(nivel){
  if(!KEY()) return { ok: false, code: 'sin_configurar', message: 'Este servicio aún no está activado.' };
  let b; try{ b = await balance(); }catch(e){ return { ok: false, code: 'proveedor', message: 'El servicio no responde. Intenta en unos minutos.' }; }
  if(!b.ok) return b.code === 'llave' ? { ok: false, code: 'llave', alerta: b.alerta, message: 'Servicio en mantenimiento. Intenta más tarde.' } : { ok: false, code: 'proveedor', message: 'El servicio no responde. Intenta en unos minutos.' };
  const C = costos(b.precios), cn = nivel && nivel !== 6 ? (C[nivel] || b.costo) : (b.precios[6] || b.costo);
  if(cn > 0 && b.saldo != null && b.saldo < cn) return { ok: false, code: 'sin_saldo_prov', alerta: 'sin saldo para entregar (tiene ' + (b.texto || (b.saldo / 100).toFixed(2)) + ', el paquete cuesta R$ ' + (cn / 100).toFixed(2) + ')', message: 'Sin stock por ahora. Vuelve a intentar más tarde: no se te cobró.' };
  if(!(b.venta > 0)) return { ok: false, code: 'sin_precio', alerta: 'no tienes precio de venta definido en tu Perfil del proveedor (sin eso no acepta pedidos)', message: 'Servicio en mantenimiento. Intenta más tarde.' };
  return { ok: true };
}

async function jugador(id){
  if(!idOk(id)) return { ok: false, code: 'id', message: 'Escribe un ID de Free Fire válido (de 6 a 15 números).' };
  if(!KEY()) return { ok: false, code: 'sin_configurar', message: 'Este servicio aún no está activado.' };
  // El proveedor consulta a Free Fire en vivo y a veces tarda o falla una vez: se reintenta (2 intentos, hasta ~20 s en total)
  let r = null, ultimo = '';
  for(let n = 0; n < 2; n++){
    try{ r = await http('/api/v1/player/' + encodeURIComponent(id), null, n ? 9000 : 11000); }
    catch(e){ r = null; ultimo = e && e.name === 'AbortError' ? 'tardó más de ' + (n ? 9 : 11) + ' s' : 'sin conexión (' + String((e && e.message) || e).slice(0, 60) + ')'; }
    if(r && !(r.status >= 500 || r.status === 429 || r.status === 408 || (r.status === 200 && !r.json))) break;
    if(r) ultimo = 'respondió ' + r.status + ' ' + (codigo(r.json) || err(r.json) || r.text || '').slice(0, 80);
    if(n === 0) await dormir(r && r.status === 429 ? 1500 : 600);
  }
  if(!r) return { ok: false, code: 'proveedor', alerta: 'consulta de jugador falló: ' + ultimo, message: 'El servicio tardó en responder. Intenta de nuevo en unos segundos.' };
  if(r.status === 401 || r.status === 403) return { ok: false, code: 'llave', alerta: 'rechazó la llave (' + r.status + ' ' + codigo(r.json) + ')', message: 'Servicio en mantenimiento. Intenta más tarde.' };
  if(r.status === 429) return { ok: false, code: 'limite', message: 'Muchas consultas en este momento. Espera unos segundos.' };
  // la respuesta puede venir directa o dentro de data / player
  const raiz = r.json || {}, o = (raiz.data && typeof raiz.data === 'object' ? raiz.data : null) || (raiz.player && typeof raiz.player === 'object' ? raiz.player : null) || raiz;
  if(r.status === 404 || r.status === 400 || o.found === false || raiz.found === false) return { ok: false, code: 'NOT_FOUND', message: 'No encontramos ese ID. Revísalo.' };
  // "eligible: false" es sobre el Nick Verde básico (meta de 60K). El ID sí existe: se devuelve como encontrado y cada paquete decide (api/comprar.js)
  const noEleg = o.eligible === false || raiz.eligible === false || r.status === 409, motivoNo = noEleg ? String(o.message || raiz.message || err(raiz) || '').slice(0, 140) : '';
  if((r.status !== 200 && !(r.status === 409 && (o.nick || o.found))) || !r.json || (raiz.ok === false && !o.nick && !noEleg)) return { ok: false, code: 'proveedor', alerta: 'consulta de jugador falló: ' + (ultimo || ('respondió ' + r.status + ' ' + (codigo(raiz) || err(raiz) || r.text || '').slice(0, 80))), message: 'No se pudo consultar el jugador. Intenta de nuevo.' };
  const f = o.followers || raiz.followers || {}, num = v => (v != null && v !== '' && isFinite(Number(v))) ? Number(v) : null;
  return { ok: true, elegible: !noEleg, motivo_no: motivoNo, nick: (o.nick || o.nickname || o.name) ? String(o.nick || o.nickname || o.name).slice(0, 40) : '', nivel: num(o.level),
    seguidores: num(f.current != null ? f.current : o.followers_current), meta: num(f.target != null ? f.target : o.followers_target), faltan: num(f.missing != null ? f.missing : o.followers_missing) };
}

// Compra: misma forma que api/recarga.js (success · status · order_id · reference · via · code · error)
async function comprar(b){
  const pid = String(b.player_id || '').trim();
  if(!KEY()) return { success: false, code: 'ENDPOINT_DISABLED', error: 'Servicio no configurado' };
  if(!idOk(pid)) return { success: false, code: 'PURCHASE_FAILED', error: 'ID inválido' };
  let r;
  const nivel = nivelDe(b.producto), cuerpo = nivel === 6 ? { player_id: pid } : { player_id: pid, level: nivel }, t0 = Date.now();
  try{ r = await http('/api/v1/order', { method: 'POST', body: cuerpo }, 25000); }
  catch(e){
    // Se cortó la espera: el pedido pudo crearse o no. 1) se busca en el proveedor; 2) si no se puede saber, se reintenta UNA vez:
    //    el proveedor no acepta dos pedidos en curso para el mismo ID (responde 409), así que nunca se crean dos.
    await dormir(2500);
    const bu = await buscar(pid, t0).catch(() => null);
    if(bu && bu.success) return bu;
    try{ r = await http('/api/v1/order', { method: 'POST', body: cuerpo }, 15000); }
    catch(e2){ return { success: false, code: 'PROVIDER_ERROR', error: 'El proveedor tardó en responder: se está verificando (no se reembolsa solo)' }; }
    if(r.status === 409 && /andamento|curso|progress|ativo|activo|existe/i.test(err(r.json) + ' ' + codigo(r.json)))
      return { success: false, code: 'PROVIDER_ERROR', error: 'El proveedor tardó, pero el pedido SÍ quedó en curso para este ID: búscalo en su panel (no se reembolsa solo)' };
  }
  if(r.status === 401 || r.status === 403) return { success: false, code: 'ENDPOINT_DISABLED', error: 'Proveedor no disponible', alerta: 'rechazó la llave o la cuenta (' + r.status + ' ' + codigo(r.json) + ')' };
  if(r.status === 429 || r.status === 503) return { success: false, code: 'ENDPOINT_DISABLED', error: 'El servicio está saturado. Se te devolvió el saldo: intenta de nuevo en un momento.' };
  if(r.status === 402) return { success: false, code: 'ENDPOINT_DISABLED', error: 'Proveedor sin saldo', alerta: 'sin saldo para entregar (402)' };
  if(r.status === 409) return { success: false, code: 'PURCHASE_FAILED', error: err(r.json) || 'Este ID no puede recibir el pedido ahora (ya tiene uno en curso o no es elegible)' };
  if(r.status === 400 || r.status === 404) return { success: false, code: 'PURCHASE_FAILED', error: err(r.json) || 'Jugador no encontrado' };
  if(r.status !== 200 && r.status !== 201 && r.status !== 202) return { success: false, code: 'PROVIDER_ERROR', error: 'Sin respuesta clara del proveedor (' + r.status + ')' };
  const p = leerPedido(r.json);
  if(!p.code) return { success: false, code: 'PROVIDER_ERROR', error: 'El proveedor aceptó el pedido pero no dio su código: verifícalo en su panel' };
  let est = p.estado; const fin = Date.now() + 5000;
  while(est === 'PENDING' && Date.now() < fin){
    await dormir(2000);
    try{ const s = await http('/api/v1/order/' + encodeURIComponent(p.code), null, 6000); if(s.status === 200 && s.json) est = leerPedido(s.json).estado; }catch(e){ break; }
  }
  const base = { order_id: 'CL-' + p.code, reference: p.code, via: 'Craftland ' + p.code };
  if(est === 'COMPLETED') return Object.assign({ success: true, status: 'COMPLETED' }, base);
  if(est === 'FAILED') return Object.assign({ success: false, code: 'PURCHASE_FAILED', error: 'El proveedor no pudo completar el pedido (devolvió su costo)' }, base);
  return Object.assign({ success: true, status: 'PENDING' }, base);
}

// Busca un pedido reciente de ese ID en el proveedor (si su API lo permite). null = no se pudo saber.
async function buscar(pid, desde){
  pid = String(pid || ''); if(!idOk(pid)) return null;
  let r; try{ r = await http('/api/v1/orders?limit=50', null, 6000); }catch(e){ return null; }
  if(r.status !== 200 || !r.json) return null;
  const j = r.json, lista = Array.isArray(j) ? j : (Array.isArray(j.orders) ? j.orders : Array.isArray(j.data) ? j.data : Array.isArray(j.items) ? j.items : null);
  if(!lista) return null;
  const lim = desde ? Number(desde) - 5 * 60000 : 0;
  const o = lista.filter(x => x && String(x.player_id || '') === pid && x.code != null && (!lim || !x.created || Number(x.created) * (Number(x.created) < 1e12 ? 1000 : 1) >= lim))
    .sort((a, b) => Number(b.created || 0) - Number(a.created || 0))[0];
  if(!o) return { success: false, code: 'NOT_FOUND', error: 'No encontrado en el proveedor' };
  const p = leerPedido({ order: o }), base = { order_id: 'CL-' + p.code, reference: p.code, via: 'Craftland ' + p.code };
  if(p.estado === 'FAILED') return Object.assign({ success: false, code: 'PURCHASE_FAILED', error: 'El proveedor no pudo completar el pedido' }, base);
  return Object.assign({ success: true, status: p.estado }, base);
}

async function estado(code){
  let r; try{ r = await http('/api/v1/order/' + encodeURIComponent(code), null, 10000); }catch(e){ return { success: false, error: 'No se pudo consultar' }; }
  if(r.status === 404) return { success: false, error: 'No encontrado' };
  if(r.status !== 200 || !r.json) return { success: false, error: 'No se pudo consultar' };
  const p = leerPedido(r.json);
  return { success: true, status: p.estado, reference: code, estado_proveedor: p.texto || p.crudo, progreso: p.total ? { hecho: p.hecho, total: p.total, pct: p.pct } : null };
}

// Seguimiento público con la marca de la tienda (sin datos ni enlaces del proveedor)
const TXT_ES = { criando: 'Creando tu pedido', fila: 'En fila de envío', processando: 'Enviando seguidores', concluido: 'Completado', falhou: 'No se pudo completar', analise: 'En revisión' };
async function seguir(code){
  code = String(code || '').replace(/^CL-/i, '');
  if(!/^[A-Za-z0-9_-]{4,48}$/.test(code)) return { ok: false, code: 'codigo', message: 'Código de seguimiento inválido.' };
  if(!KEY()) return { ok: false, code: 'sin_configurar', message: 'Seguimiento no disponible por ahora.' };
  let r; try{ r = await http('/api/v1/order/' + encodeURIComponent(code), null, 9000); }catch(e){ return { ok: false, code: 'proveedor', message: 'No se pudo consultar. Intenta en un momento.' }; }
  if(r.status === 404) return { ok: false, code: 'no_existe', message: 'No encontramos ese pedido.' };
  if(r.status !== 200 || !r.json || !r.json.order) return { ok: false, code: 'proveedor', message: 'No se pudo consultar. Intenta en un momento.' };
  const o = r.json.order, st = String(o.status || '').toLowerCase(), est = mapEstado(st), pid = String(o.player_id || '');
  const n = v => isFinite(Number(v)) ? Number(v) : null;
  const out = { ok: true, estado: est === 'COMPLETED' ? 'completado' : est === 'FAILED' ? 'fallido' : (st === 'analise' ? 'revision' : st === 'fila' || st === 'criando' ? 'fila' : 'enviando'),
    texto: TXT_ES[st] || 'En proceso', nick: o.nick ? String(o.nick).slice(0, 40) : '', jugador: pid.length > 5 ? pid.slice(0, 3) + '••••' + pid.slice(-2) : pid,
    hecho: n(o.done), total: n(o.total), faltan: n(o.left), pct: Math.max(0, Math.min(100, n(o.percent) || 0)),
    creado: o.created ? Number(o.created) * 1000 : null, terminado: o.finished ? Number(o.finished) * 1000 : null,
    antes: n(o.followers_before != null ? o.followers_before : (o.before != null ? o.before : o.start)), nivel: n(o.player_level != null ? o.player_level : o.level_player), likes: n(o.likes) };
  Object.defineProperty(out, '_pid', { value: pid, enumerable: false });   // el ID completo NO se manda al navegador (solo sirve para leer el perfil en el servidor)
  return out;
}

// Para api/comprar.js (llamarProveedor): misma interfaz que api/recarga.js
async function proxy(b){
  if(b.action === 'estado') return estado(String(b.order_id || '').replace(/^CL-/, ''));
  if(b.action === 'comprar') return comprar(b);
  if(b.action === 'buscar') return (await buscar(b.player_id, b.desde).catch(() => null)) || { success: false, code: 'NOT_FOUND', error: 'No se pudo buscar' };
  return { success: false, code: 'ENDPOINT_DISABLED', error: 'Acción desconocida' };
}

// Stock para mostrar (público y admin): unidades = cuántos pedidos alcanza a pagar tu saldo en el proveedor
async function stockInfo(){
  if(!KEY()) return { ok: false, code: 'sin_configurar' };
  let b; try{ b = await balance(); }catch(e){ return { ok: false, code: 'proveedor' }; }
  if(!b.ok) return { ok: false, code: b.code };
  const unidades = b.costo > 0 && b.saldo != null ? Math.max(0, Math.floor(b.saldo / b.costo)) : null;
  const C = costos(b.precios); if(!b.precios[6]) C[6] = b.costo || C[6]; const niveles = {};
  NIVELES.forEach(n => { const u = C[n] > 0 && b.saldo != null ? Math.max(0, Math.floor(b.saldo / C[n])) : null; niveles[n] = { costo_cents: C[n], unidades: u, disponible: u !== 0 && b.venta > 0 }; });
  return { ok: true, disponible: unidades !== 0 && b.venta > 0, unidades, niveles, servidor: null, saldo_cents: b.saldo, precio_cents: b.costo, venta_cents: b.venta, moneda: 'BRL', saldo_texto: b.texto };
}
module.exports = { stockInfo, jugador, disponible, comprar, estado, proxy, idOk, seguir, nivelDe, costos, NIVELES };
