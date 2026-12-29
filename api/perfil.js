// ════════════════════════════════════════════════════════════════════════
// api/perfil.js · Mi Perfil de CiberStore (validado en el servidor).
//
// Todo lo que cambia la cuenta pasa por aquí. Cada llamada se identifica con {username, hash} (el mismo usuario y huella de
// contraseña que usa el login) y se verifica contra la tabla profiles: un usuario SOLO puede tocar su propia cuenta.
//
//   foto_subir {imagen}              → guarda la foto en Supabase Storage (bucket "avatares") y la asocia a la cuenta
//   foto_borrar                      → elimina la foto y vuelve al avatar con iniciales
//   perfil_editar {nombre, whatsapp} → actualiza solo los campos que el sistema permite editar
//   pass_cambiar {actual, nuevo}     → cambia la contraseña (verifica la actual), cierra las demás sesiones y deja un aviso
//   sesion_ping {sid}                → registra/actualiza esta sesión, marca la última actividad y avisa si fue cerrada desde otro lado
//   sesiones {sid}                   → lista de sesiones activas de la cuenta
//   sesion_cerrar {sid, objetivo}    → cierra UNA sesión de la cuenta
//   sesion_cerrar_otras {sid}        → cierra todas menos la actual
//   sesion_salir {sid}               → cierra la sesión actual (al pulsar "Cerrar sesión")
//   notif_lista / notif_leer         → avisos de la cuenta (cambios de contraseña, sesiones, foto…)
//   email_estado / email_enviar {email} / email_confirmar {codigo}  → verificar el correo con código (Gmail)
//   recuperar_enviar {dato} / recuperar_confirmar {dato,codigo,nuevo} → recuperar contraseña sin sesión
//   registro_codigo {email} / registro_verificar {email,codigo} → código al registrarse; email_ligar {token} lo liga a la cuenta nueva
//   admin_correos {token}             → (panel admin) lista de correos verificados
//   ruleta_estado / ruleta_girar      → Ruleta Navideña (giros por compras de $100+, cupones de reembolso)
//
// Variables de entorno (las mismas del chat y el ranking):  SUPABASE_URL · SUPABASE_SERVICE_ROLE_KEY
// Base de datos: ejecutar perfil_cuenta.sql una vez (columna avatar_url, bucket, tablas de sesiones y avisos).
// ════════════════════════════════════════════════════════════════════════
'use strict';
const crypto = require('crypto');
const CRED = require('./_cred.js');   // huella de contraseña (privada tras seguridad_paso2.sql)

const BUCKET = 'avatares';
const MAX_BYTES = 600 * 1024;                      // tope real de la foto (el navegador ya la reduce a ~50-150 KB)
const FORMATOS = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

function enviar(res, body, status){ res.statusCode = status || 200; res.setHeader('Content-Type', 'application/json; charset=utf-8'); res.setHeader('Cache-Control', 'no-store'); res.end(JSON.stringify(body)); }
function ipDe(req){ return String((req.headers['x-forwarded-for'] || (req.socket && req.socket.remoteAddress) || 'x')).split(',')[0].trim(); }
const cfg = () => ({ url: String((process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.VITE_SUPABASE_URL) || '').replace(/\/+$/, ''), key: (process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_SERVICE_ROLE || process.env.SUPABASE_SECRET_KEY || process.env.SERVICE_ROLE_KEY) });
const sha = s => crypto.createHash('sha256').update(String(s)).digest();
const iguales = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));

const cubos = new Map();
function limite(clave, max, ms){
  const t = Date.now(), l = (cubos.get(clave) || []).filter(x => t - x < ms);
  if(l.length >= max){ cubos.set(clave, l); return true; }
  l.push(t); cubos.set(clave, l); if(cubos.size > 5000) cubos.clear(); return false;
}

async function db(path, opts){
  const c = cfg(), ctrl = new AbortController(), t = setTimeout(() => ctrl.abort(), 10000);
  try{
    const r = await fetch(c.url + path, Object.assign({ signal: ctrl.signal }, opts, { headers: Object.assign({ apikey: c.key, Authorization: 'Bearer ' + c.key }, (opts && opts.headers) || {}) }));
    let j = null; try{ j = await r.json(); }catch(e){}
    return { status: r.status, json: j };
  } finally { clearTimeout(t); }
}
const rest = (path, opts) => db('/rest/v1/' + path, Object.assign({}, opts, { headers: Object.assign({ 'Content-Type': 'application/json' }, (opts && opts.headers) || {}) }));
const J = o => JSON.stringify(o);

function dispositivo(ua){
  ua = String(ua || '');
  const so = /Android/i.test(ua) ? 'Android' : /iPhone|iPad|iOS/i.test(ua) ? 'iPhone/iPad' : /Windows/i.test(ua) ? 'Windows' : /Mac OS/i.test(ua) ? 'Mac' : /Linux/i.test(ua) ? 'Linux' : 'Dispositivo';
  const nav = /Edg\//i.test(ua) ? 'Edge' : /OPR\/|Opera/i.test(ua) ? 'Opera' : /Chrome\//i.test(ua) ? 'Chrome' : /Firefox\//i.test(ua) ? 'Firefox' : /Safari\//i.test(ua) ? 'Safari' : 'Navegador';
  return (nav + ' en ' + so).slice(0, 60);
}
function ipMasc(ip){ ip = String(ip || ''); if(ip.includes('.')) return ip.split('.').slice(0, 2).join('.') + '.*.*'; if(ip.includes(':')) return ip.split(':').slice(0, 2).join(':') + ':*'; return '—'; }
const SID = /^[a-f0-9]{24,48}$/;

// Detecta el formato REAL de la imagen por sus primeros bytes (no se confía en lo que diga el navegador)
function formatoReal(buf){
  if(buf.length > 3 && buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'image/jpeg';
  if(buf.length > 8 && buf[0] === 0x89 && buf.slice(1, 4).toString() === 'PNG') return 'image/png';
  if(buf.length > 12 && buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP') return 'image/webp';
  return null;
}

async function aviso(userId, tipo, titulo, cuerpo){
  try{ await rest('notificaciones_cuenta', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: J({ user_id: userId, tipo, titulo, cuerpo }) }); }catch(e){}
}
async function borrarFotos(userId, conservar){
  const c = cfg();
  try{ await db('/storage/v1/object/' + BUCKET, { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: J({ prefixes: ['jpg', 'png', 'webp'].filter(x => x !== conservar).map(x => userId + '.' + x) }) }); }catch(e){}
  return c;
}


// ════════════ CORREO: verificar correo y recuperar contraseña por código (Gmail) ════════════
// Requiere correo_verificacion.sql en Supabase y GMAIL_USER + GMAIL_APP_PASSWORD en Vercel.
// Cupo diario (Gmail ≈ 500/día): EMAIL_LIMITE_DIA (480 por defecto). Siempre se guarda una reserva
// para recuperar contraseña (EMAIL_RESERVA_RECUPERAR, 60): las verificaciones paran antes.
const CORREO = require('./_correo.js');
const CAMPOS_PERFIL = 'id,username,role,saldo,nombre,whatsapp,ref_code,banned,created_at';
const RX_MAIL = /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[a-z]{2,}$/i;
const nEnv = (k, d) => { const v = Number(process.env[k]); return isFinite(v) && v >= 0 && String(process.env[k] || '').trim() !== '' ? v : d; };
const LIM_DIA = () => nEnv('EMAIL_LIMITE_DIA', 480);
const RESERVA = () => Math.min(nEnv('EMAIL_RESERVA_RECUPERAR', 60), LIM_DIA());
const obligatorio = () => !/^(0|no|off|false)$/i.test(String(process.env.EMAIL_OBLIGATORIO || '').trim());
const VIGENCIA_MS = 10 * 60 * 1000, MAX_INTENTOS = 5;
const hashCodigo = (tipo, uid, cod) => crypto.createHash('sha256').update(String(cfg().key) + '|' + tipo + '|' + uid + '|' + cod).digest('hex');
function enmascarar(m){ m = String(m || ''); const [a, d] = m.split('@'); if(!d) return ''; return (a.length <= 2 ? a[0] + '•' : a.slice(0, 2) + '•'.repeat(Math.min(6, a.length - 2))) + '@' + d; }
async function enviadosHoy(){
  const r = await rest('rpc/correo_enviados_hoy', { method: 'POST', body: '{}' });
  if(r.status >= 400) return null;
  return Number(Array.isArray(r.json) ? r.json[0] : r.json) || 0;
}
async function cupo(tipo){
  const n = await enviadosHoy(); if(n == null) return { ok: false, n: 0 };
  const tope = tipo === 'recuperar' ? LIM_DIA() : LIM_DIA() - RESERVA();
  return { ok: n < tope, n };
}
// crea el código, lo guarda (solo su huella) y lo manda por Gmail
async function mandarCodigo(tipo, perfil, email, ip){
  const cod = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  const ins = await rest('codigos_correo', { method: 'POST', headers: { Prefer: 'return=representation' },
    body: J({ user_id: String(perfil.id), username: perfil.username, email, tipo, code_hash: hashCodigo(tipo, perfil.id, cod), expira: new Date(Date.now() + VIGENCIA_MS).toISOString(), ip }) });
  if(ins.status >= 400 || !Array.isArray(ins.json) || !ins.json[0]) return { ok: false, code: 'db', message: 'Falta ejecutar correo_verificacion.sql en Supabase' };
  const id = ins.json[0].id;
  try{
    const t = CORREO.plantillaCodigo(cod, tipo, perfil.username);
    await CORREO.enviar({ para: email, asunto: t.asunto, texto: t.texto, html: t.html });
  }catch(e){
    await rest('codigos_correo?id=eq.' + id, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: J({ usado: true }) });
    console.error('[correo]', e && e.message);
    return { ok: false, code: 'envio', message: /GMAIL_/.test(String(e && e.message)) ? 'El envío de correos aún no está configurado' : 'No se pudo enviar el correo. Revisa que esté bien escrito e intenta de nuevo.' };
  }
  await rest('codigos_correo?id=eq.' + id, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: J({ enviado: true }) });
  // los códigos anteriores del mismo tipo quedan sin valor
  await rest('codigos_correo?user_id=eq.' + encodeURIComponent(perfil.id) + '&tipo=eq.' + tipo + '&usado=eq.false&id=neq.' + id, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: J({ usado: true }) });
  return { ok: true };
}
// revisa el código escrito por el cliente
async function revisarCodigo(tipo, uid, cod){
  cod = String(cod || '').replace(/\D/g, '');
  if(cod.length !== 6) return { ok: false, code: 'codigo', message: 'El código tiene 6 números' };
  const r = await rest('codigos_correo?user_id=eq.' + encodeURIComponent(uid) + '&tipo=eq.' + tipo + '&usado=eq.false&enviado=eq.true&order=id.desc&limit=1&select=id,email,code_hash,expira,intentos');
  if(r.status >= 400) return { ok: false, code: 'db', message: 'Falta ejecutar correo_verificacion.sql en Supabase' };
  const c = Array.isArray(r.json) ? r.json[0] : null;
  if(!c || new Date(c.expira).getTime() < Date.now()) return { ok: false, code: 'vencido', message: 'El código venció. Pide uno nuevo.' };
  if(Number(c.intentos) >= MAX_INTENTOS) return { ok: false, code: 'intentos', message: 'Demasiados intentos. Pide un código nuevo.' };
  if(!iguales(hashCodigo(tipo, uid, cod), c.code_hash)){
    const n = Number(c.intentos) + 1;
    await rest('codigos_correo?id=eq.' + c.id, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: J(n >= MAX_INTENTOS ? { intentos: n, usado: true } : { intentos: n }) });
    return { ok: false, code: 'incorrecto', message: n >= MAX_INTENTOS ? 'Código incorrecto. Ya no quedan intentos: pide uno nuevo.' : 'Código incorrecto. Te quedan ' + (MAX_INTENTOS - n) + ' intento' + (MAX_INTENTOS - n === 1 ? '' : 's') + '.' };
  }
  await rest('codigos_correo?id=eq.' + c.id, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: J({ usado: true }) });
  return { ok: true, email: c.email };
}
// "pase" firmado que prueba que el correo ya se verificó durante el registro (vale 30 min)
function firmaReg(email){ const exp = Date.now() + 30 * 60000, p = Buffer.from(JSON.stringify({ e: email, exp })).toString('base64url'); return 'r1.' + p + '.' + crypto.createHmac('sha256', String(cfg().key) + '|reg').update(p).digest('base64url'); }
function leerReg(tok){
  try{
    const t = String(tok || '').split('.'); if(t.length !== 3 || t[0] !== 'r1') return null;
    const esp = crypto.createHmac('sha256', String(cfg().key) + '|reg').update(t[1]).digest('base64url');
    if(!iguales(esp, t[2])) return null;
    const d = JSON.parse(Buffer.from(t[1], 'base64url').toString('utf8'));
    return d && d.exp > Date.now() && RX_MAIL.test(d.e || '') ? d.e : null;
  }catch(e){ return null; }
}
async function correoOcupado(email, uid){
  const r = await rest('correos_cuenta?email=eq.' + encodeURIComponent(email) + (uid ? '&user_id=neq.' + encodeURIComponent(uid) : '') + '&select=user_id&limit=1');
  if(r.status >= 400) return { error: true };
  return Array.isArray(r.json) && r.json.length > 0;
}
// ── correos de compra entregada ──
const COMPRAS_DIA = () => nEnv('EMAIL_COMPRAS_DIA', 260);
const HOLGURA_VERIF = () => nEnv('EMAIL_HOLGURA_VERIFICAR', 150);       // siempre deja este cupo libre para códigos
function inicioDiaMX(){ const d = new Date(Date.now() - 6 * 3600000); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 6)).toISOString(); }
function idMasc(id){ id = String(id || ''); return id.length > 5 ? id.slice(0, 3) + '••••' + id.slice(-2) : id; }
function plantillaCompra(usuario, peds){
  const e = s => String(s == null ? '' : s).replace(/[<>&"]/g, '');
  const lim = s => e(s).replace(/\s*\((AUTO|MANUAL|OS\d+)\)\s*/gi, ' ').replace(/\s*#\d+\s*$/, '').replace(/\s*·\s*\d+\/\d+\s*$/, '').trim();
  const fecha = f => { try{ return new Date(f).toLocaleString('es-MX', { timeZone: 'America/Mexico_City', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }); }catch(x){ return ''; } };
  const uno = peds.length === 1;
  const titulo = uno ? 'Tu compra fue entregada' : 'Tus ' + peds.length + ' compras fueron entregadas';
  const filas = peds.map(p => '<tr><td style="padding:12px 0;border-bottom:1px solid #e5e7eb"><div style="font-weight:700;font-size:14px">' + lim(p.producto) + '</div>' +
    '<div style="font-size:12px;color:#6b7280;margin-top:3px">' + (p.ff_id ? 'ID ' + e(idMasc(p.ff_id)) + ' · ' : '') + fecha(p.created_at) + '</div></td>' +
    '<td style="padding:12px 0;border-bottom:1px solid #e5e7eb;text-align:right;font-size:12px;font-weight:700;color:#15803d;white-space:nowrap">Entregado</td></tr>').join('');
  const texto = titulo + '\n\n' + peds.map(p => '• ' + lim(p.producto) + (p.ff_id ? ' · ID ' + idMasc(p.ff_id) : '') + ' · ' + fecha(p.created_at)).join('\n') + '\n\nGracias por comprar en CiberStore.\nciberstore.lat';
  const html = '<!doctype html><html><body style="margin:0;background:#f3f4f6;font-family:Arial,Helvetica,sans-serif;color:#111827">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="padding:24px 12px"><tr><td align="center">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#ffffff;border-radius:10px;border:1px solid #e5e7eb">' +
    '<tr><td style="padding:22px 26px;border-bottom:1px solid #e5e7eb;font-weight:800;letter-spacing:.06em;font-size:15px">CIBER<span style="color:#2563eb">STORE</span></td></tr>' +
    '<tr><td style="padding:24px 26px 8px"><div style="font-size:20px;font-weight:700">' + titulo + '</div>' +
    '<div style="font-size:14px;color:#4b5563;margin-top:6px">Hola <b>' + e(usuario) + '</b>, ' + (uno ? 'tu pedido ya llegó' : 'tus pedidos ya llegaron') + ' a tu cuenta.</div></td></tr>' +
    '<tr><td style="padding:0 26px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0">' + filas + '</table></td></tr>' +
    '<tr><td style="padding:18px 26px 24px;font-size:13px;color:#6b7280">Puedes ver el detalle en <b>Mis compras</b>. ¿Algo no llegó bien? Escríbenos por WhatsApp desde la página.</td></tr>' +
    '<tr><td style="padding:16px 26px;border-top:1px solid #e5e7eb;font-size:12px;color:#9ca3af">ciberstore.lat · Este correo es automático, no lo respondas.</td></tr>' +
    '</table></td></tr></table></body></html>';
  return { asunto: uno ? 'Entregado: ' + lim(peds[0].producto) : titulo + ' · CiberStore', texto, html };
}


// ════════════ RULETA NAVIDEÑA ════════════
// 1 giro por cada compra completada de $100+ durante la temporada. Premios = cupón de reembolso en saldo
// para la SIGUIENTE compra de $100+ (válido 7 días). Calculado para ganancia de ~10%: el cupón más alto (5%)
// nunca se come más de la mitad de la ganancia de esa compra, y en promedio cada giro cuesta ~1.3% de una compra.
const RULETA = {
  desde: () => process.env.RULETA_DESDE || '2026-12-22T06:00:00Z',
  hasta: () => process.env.RULETA_HASTA || '2027-01-07T06:00:00Z',
  minimo: () => nEnv('RULETA_MINIMO', 100),
  dias: () => nEnv('RULETA_DIAS_CUPON', 7),
  // peso = probabilidad en %, suman 100
  premios: [
    { k: 'p5', nombre: 'Cupón 5%', pct: 5, tope: 25, peso: 3 },
    { k: 'p3', nombre: 'Cupón 3%', pct: 3, tope: 15, peso: 12 },
    { k: 'p2', nombre: 'Cupón 2%', pct: 2, tope: 10, peso: 25 },
    { k: 'p1', nombre: 'Cupón 1%', pct: 1, tope: 5, peso: 30 },
    { k: 'no', nombre: 'Sigue intentando', pct: 0, tope: 0, peso: 30 }
  ],
  // así se ve la ruleta (8 casillas)
  casillas: ['p5', 'no', 'p1', 'p2', 'no', 'p3', 'p1', 'p2']
};
const ruletaActiva = () => { const n = Date.now(); return n >= Date.parse(RULETA.desde()) && n < Date.parse(RULETA.hasta()); };
function ruletaSortear(){
  const tot = RULETA.premios.reduce((t, x) => t + x.peso, 0);
  let r = crypto.randomInt(0, tot * 100) / 100;
  const pr = RULETA.premios.find(x => (r -= x.peso) < 0) || RULETA.premios[RULETA.premios.length - 1];
  const segs = RULETA.casillas.map((k, i) => k === pr.k ? i : -1).filter(i => i >= 0);
  return { pr, seg: segs[crypto.randomInt(0, segs.length)] };
}
// convierte compras completadas en giros (cada compra una sola vez)
async function ruletaSincronizar(uid, username){
  const desde = new Date(Math.max(Date.parse(RULETA.desde()), Date.now() - 20 * 86400000)).toISOString();
  const rp = await rest('pedidos?username=eq.' + encodeURIComponent(username) + '&estado=eq.completado&precio=gte.' + RULETA.minimo() + '&created_at=gte.' + desde + '&created_at=lt.' + RULETA.hasta() + '&select=id,precio&order=id.asc&limit=200');
  if(rp.status >= 400 || !Array.isArray(rp.json) || !rp.json.length) return;
  await rest('ruleta_navidad?on_conflict=pedido_id', { method: 'POST', headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' },
    body: J(rp.json.map(x => ({ user_id: String(uid), username, pedido_id: Number(x.id), compra: Number(x.precio) || 0 }))) });
}
// usa los cupones activos en compras hechas DESPUÉS de girar (abona el reembolso al saldo)
async function ruletaCobrar(uid, username){
  const rc = await rest('ruleta_navidad?user_id=eq.' + encodeURIComponent(uid) + '&cupon_estado=eq.activo&vence=gt.' + new Date().toISOString() + '&select=id,pct,tope,girado_at&order=girado_at.asc&limit=20');
  const cupones = Array.isArray(rc.json) ? rc.json : []; if(!cupones.length) return [];
  const ru = await rest('ruleta_navidad?user_id=eq.' + encodeURIComponent(uid) + '&usado_pedido_id=not.is.null&select=usado_pedido_id&limit=500');
  const usados = new Set((Array.isArray(ru.json) ? ru.json : []).map(x => Number(x.usado_pedido_id)));
  const rp = await rest('pedidos?username=eq.' + encodeURIComponent(username) + '&estado=eq.completado&precio=gte.' + RULETA.minimo() + '&created_at=gte.' + encodeURIComponent(cupones[0].girado_at) + '&select=id,precio,producto,created_at&order=id.asc&limit=100');
  const peds = (Array.isArray(rp.json) ? rp.json : []).filter(x => !usados.has(Number(x.id)));
  const hechos = [];
  for(const c of cupones){
    const t0 = Date.parse(c.girado_at);
    const i = peds.findIndex(x => Date.parse(x.created_at) > t0);
    if(i < 0) continue;
    const ped = peds.splice(i, 1)[0];
    const monto = Math.round(Math.min(Number(ped.precio) * Number(c.pct) / 100, Number(c.tope)) * 100) / 100;
    if(!(monto > 0)) continue;
    const r = await rest('rpc/ruleta_nav_reembolsar', { method: 'POST', body: J({ p_giro: c.id, p_pedido: Number(ped.id), p_monto: monto }) });
    const v = Array.isArray(r.json) ? r.json[0] : r.json;
    if(r.status < 400 && Number(v) > 0){
      hechos.push({ monto, pct: Number(c.pct), producto: String(ped.producto || '').replace(/\s*\((AUTO|MANUAL)\)|\s*#\d+$/g, '').slice(0, 80) });
      await aviso(uid, 'compra', 'Cupón aplicado', 'Se abonaron $' + monto.toFixed(2) + ' a tu saldo por tu cupón ' + c.pct + '% de la Ruleta Navideña.');
    }
  }
  return hechos;
}
async function ruletaResumen(uid){
  const r = await rest('ruleta_navidad?user_id=eq.' + encodeURIComponent(uid) + '&select=id,estado,premio,pct,tope,cupon_estado,vence,reembolso,girado_at&order=id.desc&limit=60');
  if(r.status >= 400) return null;
  const l = Array.isArray(r.json) ? r.json : [], ahora = Date.now();
  return {
    disponibles: l.filter(x => x.estado === 'disponible').length,
    cupones: l.filter(x => x.cupon_estado === 'activo' && Date.parse(x.vence) > ahora).map(x => ({ pct: Number(x.pct), tope: Number(x.tope), vence: x.vence })),
    historial: l.filter(x => x.estado === 'girado').slice(0, 10).map(x => ({ premio: x.premio, fecha: x.girado_at, estado: x.cupon_estado === 'activo' && Date.parse(x.vence) <= ahora ? 'vencido' : (x.cupon_estado || ''), reembolso: x.reembolso != null ? Number(x.reembolso) : null }))
  };
}
const ruletaPublica = () => ({ minimo: RULETA.minimo(), dias: RULETA.dias(), hasta: RULETA.hasta(),
  premios: RULETA.premios.map(x => ({ k: x.k, nombre: x.nombre, pct: x.pct, tope: x.tope, prob: x.peso })), casillas: RULETA.casillas });

// correo verificado de una cuenta (tabla privada correos_cuenta)
// ════════════ CORREO DE COMPRA EN TIEMPO REAL ════════════
// Barre los pedidos ENTREGADOS sin correo de los últimos 3 días (de todos los clientes, o de uno) y manda el comprobante.
// Lo llama el servidor justo después de entregar una compra (api/comprar.js) y también cualquier visita a la tienda,
// así el correo ya no depende de que el comprador deje la página abierta. Cada pedido se "aparta" antes de enviar: nunca se manda doble.
async function barrerCompras(o){
  o = o || {};
  if(/^(0|no|off|false)$/i.test(String(process.env.EMAIL_COMPRAS || '').trim()) || !CORREO.listo()) return { enviados: 0 };
  if(!o.username){ if(global.__acpT && Date.now() - global.__acpT < 15000) return { enviados: 0, espera: true }; global.__acpT = Date.now(); }
  const desde = new Date(Date.now() - 3 * 86400000).toISOString();
  const rp = await rest('pedidos?estado=eq.completado&correo_enviado=is.null&created_at=gte.' + desde + (o.username ? '&username=eq.' + encodeURIComponent(o.username) : '') + '&select=id,username&order=id.asc&limit=80');
  if(rp.status >= 400 || !Array.isArray(rp.json) || !rp.json.length) return { enviados: 0 };
  const porUsuario = {}; rp.json.forEach(x => { if(x.username) (porUsuario[x.username] = porUsuario[x.username] || []).push(Number(x.id)); });
  let enviados = 0; const fin = Date.now() + (o.ms || 7000);
  for(const user of Object.keys(porUsuario).slice(0, o.username ? 1 : 12)){
    if(Date.now() > fin) break;
    const hoy = await enviadosHoy();
    if(hoy == null || hoy >= LIM_DIA() - RESERVA() - HOLGURA_VERIF()) break;
    const rc = await rest('codigos_correo?tipo=eq.compra&enviado=eq.true&created_at=gte.' + inicioDiaMX() + '&select=id&limit=1000');
    if(rc.status >= 400 || (Array.isArray(rc.json) && rc.json.length >= COMPRAS_DIA())) break;
    const ids = porUsuario[user].filter(n => n > 0).join(',');
    let uid = o.username === user ? o.uid : null;
    if(!uid){ const pr = await rest('profiles?username=eq.' + encodeURIComponent(user) + '&select=id&limit=1'); uid = Array.isArray(pr.json) && pr.json[0] ? pr.json[0].id : null; }
    const email = uid ? await correoDe(uid) : null;
    if(!email || email.error){
      // sin correo verificado: se marcan para no revisarlos en cada barrido (si después verifica su correo, los siguientes sí le llegan)
      if(!email) await rest('pedidos?id=in.(' + ids + ')&correo_enviado=is.null', { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: J({ correo_enviado: false }) });
      continue;
    }
    const ap = await rest('pedidos?id=in.(' + ids + ')&correo_enviado=is.null&select=id,producto,cantidad,ff_id,created_at', { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: J({ correo_enviado: true }) });
    const peds = Array.isArray(ap.json) ? ap.json : [];
    if(!peds.length) continue;
    try{ const t = plantillaCompra(user, peds); await CORREO.enviar({ para: email, asunto: t.asunto, texto: t.texto, html: t.html }); }
    catch(e){ await rest('pedidos?id=in.(' + peds.map(x => x.id).join(',') + ')', { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: J({ correo_enviado: null }) }); continue; }
    await rest('codigos_correo', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: J({ user_id: String(uid), username: user, email, tipo: 'compra', code_hash: '-', expira: new Date().toISOString(), usado: true, enviado: true, ip: o.ip || 'auto' }) });
    enviados += peds.length;
  }
  return { enviados };
}
async function correoDe(uid){
  const r = await rest('correos_cuenta?user_id=eq.' + encodeURIComponent(uid) + '&select=email&limit=1');
  if(r.status >= 400) return { error: true };
  return (Array.isArray(r.json) && r.json[0]) ? r.json[0].email : null;
}
// busca la cuenta por usuario o por correo verificado (para recuperar contraseña)
async function cuentaPorDato(dato){
  dato = String(dato || '').trim().slice(0, 120);
  if(!dato) return null;
  let uid = null, email = null;
  if(RX_MAIL.test(dato)){
    const r = await rest('correos_cuenta?email=eq.' + encodeURIComponent(dato.toLowerCase()) + '&select=user_id,email&limit=1');
    if(r.status >= 400) return { error: true };
    const c = Array.isArray(r.json) ? r.json[0] : null; if(!c) return null;
    uid = c.user_id; email = c.email;
  }
  // por usuario: sin distinguir mayúsculas ("gonzoa" encuentra a "GonzoA")
  const q = uid ? 'id=eq.' + encodeURIComponent(uid) : 'username=ilike.' + encodeURIComponent(dato.replace(/[\\%_]/g, c => '\\' + c));
  const r = await rest('profiles?' + q + '&select=id,username,banned&limit=5');
  if(r.status >= 400) return { error: true };
  const filas = Array.isArray(r.json) ? r.json : [];
  const p = uid ? filas[0] : (filas.find(x => x.username === dato) || filas.find(x => String(x.username).toLowerCase() === dato.toLowerCase()));
  if(!p) return null;
  if(!email){ email = await correoDe(p.id); if(email && email.error) return { error: true }; }
  return Object.assign({}, p, { email: email || null, email_verificado: !!email });
}

module.exports = async function handler(req, res){
  try{
    if(req.method !== 'POST') return enviar(res, { ok: false, code: 'metodo' }, 405);
    const b = (req.body && typeof req.body === 'object') ? req.body : {}, ip = ipDe(req), a = String(b.action || '');
    const c = cfg();
    if(!c.url || !c.key) return enviar(res, { ok: false, code: 'sin_configurar', message: 'Falta SUPABASE_URL y SUPABASE_SERVICE_ROLE_KEY en Vercel' });
    if(limite('g|' + ip, 300, 60000)) return enviar(res, { ok: false, code: 'limite', message: 'Demasiadas solicitudes, espera un momento' }, 429);




    // ═════ INICIAR SESIÓN (la contraseña ya no se compara en el navegador) ═════
    if(a === 'login'){
      const usr = String(b.username || '').trim().slice(0, 60), hh = String(b.hash || '').slice(0, 200), viejo = String(b.viejo || '').slice(0, 200);
      if(!usr || !hh) return enviar(res, { ok: false, code: 'datos', message: 'Ingresa usuario y contraseña' });
      if(limite('li|' + ip, 25, 600000)) return enviar(res, { ok: false, code: 'limite', message: 'Demasiados intentos. Espera 10 minutos.' }, 429);
      if(limite('lu|' + usr.toLowerCase(), 12, 600000)) return enviar(res, { ok: false, code: 'limite', message: 'Demasiados intentos con esa cuenta. Espera 10 minutos.' }, 429);
      const pat = usr.replace(/[\\%_]/g, c => '\\' + c);
      const r = await rest('profiles?username=ilike.' + encodeURIComponent(pat) + '&select=' + CAMPOS_PERFIL + ',password_hash&limit=5');
      if(r.status >= 400) return enviar(res, { ok: false, code: 'db', message: 'No se pudo revisar la cuenta. Intenta de nuevo.' });
      const filas = Array.isArray(r.json) ? r.json : [];
      const p = filas.find(x => x.username === usr) || filas.find(x => String(x.username).toLowerCase() === usr.toLowerCase());
      if(!p) return enviar(res, { ok: false, code: 'no_existe', message: 'Usuario no encontrado' });
      let bien = await CRED.ok(p, hh);
      if(!bien && viejo && await CRED.ok(p, viejo)){                       // contraseña guardada con el método viejo: se actualiza
        await rest('profiles?id=eq.' + encodeURIComponent(p.id), { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: J({ password_hash: hh }) });
        CRED.olvidar(p.id); bien = true;
      }
      if(!bien) return enviar(res, { ok: false, code: 'credenciales', message: 'Contraseña incorrecta' });
      if(p.banned) return enviar(res, { ok: false, code: 'cuenta_suspendida', message: 'Cuenta suspendida. Contacta soporte.' });
      const perfil = Object.assign({}, p); delete perfil.password_hash;
      return enviar(res, { ok: true, perfil });
    }


    // ═════ ¿REBOTÓ EL CÓDIGO? (bandeja llena, correo que no existe…) — sin sesión ═════
    if(a === 'correo_rebote'){
      const email = String(b.email || '').trim().toLowerCase().slice(0, 120);
      if(!RX_MAIL.test(email)) return enviar(res, { ok: true, rebote: false });
      if(limite('cr|' + ip, 20, 600000)) return enviar(res, { ok: true, rebote: false });
      // solo se revisa si de verdad se le mandó un código a ese correo hace poco (no sirve para espiar correos ajenos)
      const rc = await rest('codigos_correo?email=eq.' + encodeURIComponent(email) + '&enviado=eq.true&created_at=gte.' + new Date(Date.now() - 30 * 60000).toISOString() + '&select=id&limit=1');
      if(rc.status >= 400 || !Array.isArray(rc.json) || !rc.json.length) return enviar(res, { ok: true, rebote: false });
      global.__reb = global.__reb || new Map();
      const c = global.__reb.get(email);
      let rb = c && Date.now() - c.t < 20000 ? c.r : undefined;
      if(rb === undefined){
        try{ rb = await CORREO.buscarRebote(email); }catch(e){ console.error('[rebote]', e && e.message); rb = null; }
        global.__reb.set(email, { t: Date.now(), r: rb });
      }
      if(!rb) return enviar(res, { ok: true, rebote: false });
      await rest('codigos_correo?email=eq.' + encodeURIComponent(email) + '&usado=eq.false', { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: J({ usado: true }) });
      const msg = rb.tipo === 'llena' ? 'Tu bandeja de correo está llena y el código no pudo llegar. Libera espacio (borra correos) o usa otro correo.'
        : rb.tipo === 'no_existe' ? 'Ese correo no existe. Revisa que esté bien escrito o usa otro.'
        : 'Tu proveedor de correo rechazó el código. Prueba con otro correo, de preferencia Gmail.';
      return enviar(res, { ok: true, rebote: true, tipo: rb.tipo, message: msg });
    }

    // ═════ REGISTRO: verificar el correo ANTES de crear la cuenta (sin sesión) ═════
    if(a === 'registro_codigo' || a === 'registro_verificar'){
      const email = String(b.email || '').trim().toLowerCase().slice(0, 120);
      if(!RX_MAIL.test(email)) return enviar(res, { ok: false, code: 'email', message: 'Escribe un correo válido, ej. tunombre@gmail.com' });
      const oc = await correoOcupado(email);
      if(oc && oc.error) return enviar(res, { ok: false, code: 'db', message: 'Falta ejecutar correo_verificacion.sql en Supabase' });
      if(oc) return enviar(res, { ok: false, code: 'email_repetido', message: 'Ese correo ya tiene una cuenta. Inicia sesión o recupera tu contraseña.' });
      const pre = { id: 'pre:' + email, username: '' };
      if(a === 'registro_codigo'){
        if(!CORREO.listo()) return enviar(res, { ok: false, code: 'sin_correo', message: 'Verificación por correo no disponible' });
        const cu = await cupo('recuperar');
        if(!cu.ok) return enviar(res, { ok: false, code: 'cupo', message: 'Por hoy se alcanzó el límite de correos' });
        if(limite('rg|' + ip, 6, 3600000)) return enviar(res, { ok: false, code: 'limite', message: 'Pediste muchos códigos. Intenta en una hora.' }, 429);
        if(limite('rgm|' + email, 1, 60000)) return enviar(res, { ok: false, code: 'espera', message: 'Espera un minuto para pedir otro código.' });
        const m = await mandarCodigo('verificar', pre, email, ip);
        if(!m.ok) return enviar(res, m);
        return enviar(res, { ok: true, destino: enmascarar(email) });
      }
      if(limite('rv|' + ip, 20, 3600000)) return enviar(res, { ok: false, code: 'limite', message: 'Demasiados intentos. Intenta en una hora.' }, 429);
      const v = await revisarCodigo('verificar', pre.id, b.codigo);
      if(!v.ok) return enviar(res, v);
      return enviar(res, { ok: true, token: firmaReg(email) });
    }


    // ═════ ADMIN: cuentas sin correo verificado (ver / suspender / reactivar / eliminar) ═════
    if(a === 'admin_limpieza'){
      const d = require('./_sesion.js').verificar(b.token);
      if(!d) return enviar(res, { ok: false, code: 'sesion_invalida', message: 'Tu sesión del panel venció. Entra de nuevo.' }, 401);
      const acc = String(b.accion || 'ver'), conSaldo = b.incluir_saldo === true;
      let todos = [];
      for(let off = 0; off < 50000; off += 1000){
        const r = await rest('profiles?select=id,username,saldo,role,email_verificado,suspendido_correo&order=id.asc&offset=' + off + '&limit=1000');
        if(r.status >= 400) return enviar(res, { ok: false, code: 'db', message: 'Falta ejecutar seguridad_paso1.sql en Supabase' });
        const l = Array.isArray(r.json) ? r.json : []; todos = todos.concat(l); if(l.length < 1000) break;
      }
      const sin = todos.filter(x => x.role !== 'admin' && !x.email_verificado);
      const conS = sin.filter(x => Number(x.saldo) > 0), sinS = sin.filter(x => !(Number(x.saldo) > 0));
      const resumen = () => ({ ok: true, total: todos.length, verificados: todos.filter(x => x.email_verificado).length, sin_correo: sin.length,
        con_saldo: conS.length, saldo_total: Math.round(conS.reduce((t, x) => t + Number(x.saldo || 0), 0) * 100) / 100, sin_saldo: sinS.length,
        suspendidas: todos.filter(x => x.suspendido_correo).length,
        lista_con_saldo: conS.sort((a, b) => Number(b.saldo) - Number(a.saldo)).slice(0, 200).map(x => ({ usuario: x.username, saldo: Number(x.saldo) })) });
      if(acc === 'ver') return enviar(res, resumen());
      const objetivo = (acc === 'eliminar' || !conSaldo) ? sinS : sin;
      const lotes = async (fn) => { let n = 0; for(let i = 0; i < objetivo.length; i += 100){ const ids = objetivo.slice(i, i + 100).map(x => '"' + String(x.id).replace(/"/g, '') + '"').join(','); n += await fn(ids); } return n; };
      if(acc === 'suspender'){
        const n = await lotes(async ids => { const r = await rest('profiles?id=in.(' + encodeURIComponent(ids) + ')&email_verificado=eq.false&select=id', { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: J({ suspendido_correo: true }) }); return Array.isArray(r.json) ? r.json.length : 0; });
        return enviar(res, Object.assign(resumen(), { hecho: 'suspendidas', n }));
      }
      if(acc === 'reactivar'){
        const r = await rest('profiles?suspendido_correo=eq.true&select=id', { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: J({ suspendido_correo: false }) });
        return enviar(res, Object.assign(resumen(), { hecho: 'reactivadas', n: Array.isArray(r.json) ? r.json.length : 0 }));
      }
      if(acc === 'eliminar'){
        if(String(b.confirmar || '') !== 'ELIMINAR') return enviar(res, { ok: false, code: 'confirmar', message: 'Escribe ELIMINAR para confirmar' });
        let err = null;
        const n = await lotes(async ids => { const r = await rest('profiles?id=in.(' + encodeURIComponent(ids) + ')&email_verificado=eq.false&or=(saldo.lte.0,saldo.is.null)&select=id', { method: 'DELETE', headers: { Prefer: 'return=representation' } }); if(r.status >= 400){ err = (r.json && r.json.message) || ('HTTP ' + r.status); return 0; } return Array.isArray(r.json) ? r.json.length : 0; });
        return enviar(res, Object.assign(resumen(), { hecho: 'eliminadas', n, error: err }));
      }
      return enviar(res, { ok: false, code: 'accion', message: 'Acción no válida' });
    }

    // ═════ ADMIN: correos registrados ═════
    if(a === 'admin_correos'){
      const d = require('./_sesion.js').verificar(b.token);
      if(!d) return enviar(res, { ok: false, code: 'sesion_invalida', message: 'Tu sesión del panel venció. Entra de nuevo.' }, 401);
      const rc = await rest('correos_cuenta?select=user_id,email,verificado_at&order=verificado_at.desc&limit=10000');
      if(rc.status >= 400) return enviar(res, { ok: false, code: 'db', message: 'Falta ejecutar correo_verificacion.sql en Supabase' });
      const lista = Array.isArray(rc.json) ? rc.json : [], nombres = {};
      for(let i = 0; i < lista.length; i += 150){
        const ids = lista.slice(i, i + 150).map(x => '"' + String(x.user_id).replace(/"/g, '') + '"').join(',');
        const rp = await rest('profiles?id=in.(' + encodeURIComponent(ids) + ')&select=id,username,whatsapp');
        (Array.isArray(rp.json) ? rp.json : []).forEach(p => { nombres[String(p.id)] = p; });
      }
      const hoy = await enviadosHoy();
      return enviar(res, { ok: true, total: lista.length, hoy: hoy == null ? null : hoy, limite: LIM_DIA(), reserva: RESERVA(), configurado: CORREO.listo(),
        lista: lista.map(x => ({ usuario: (nombres[String(x.user_id)] || {}).username || '—', whatsapp: (nombres[String(x.user_id)] || {}).whatsapp || '', email: x.email, fecha: x.verificado_at })) });
    }

    // ═════ RECUPERAR CONTRASEÑA (sin sesión) ═════
    if(a === 'recuperar_enviar' || a === 'recuperar_confirmar'){
      if(limite('r|' + ip, a === 'recuperar_enviar' ? 8 : 20, 3600000)) return enviar(res, { ok: false, code: 'limite', message: 'Demasiados intentos. Intenta en una hora.' }, 429);
      const p = await cuentaPorDato(b.dato);
      if(p && p.error) return enviar(res, { ok: false, code: 'db', message: 'Falta ejecutar correo_verificacion.sql en Supabase' });
      const conCorreo = p && !p.banned && p.email && p.email_verificado;
      if(a === 'recuperar_enviar'){
        const generico = { ok: true, message: 'Si la cuenta tiene un correo verificado, te llegará un código en unos segundos. Revisa también la carpeta de spam.' };
        if(!conCorreo) return enviar(res, generico);
        if(limite('ru|' + p.id, 1, 60000)) return enviar(res, { ok: false, code: 'espera', message: 'Espera un minuto para pedir otro código.' });
        if(limite('rh|' + p.id, 5, 3600000)) return enviar(res, { ok: false, code: 'limite', message: 'Pediste muchos códigos. Intenta en una hora.' }, 429);
        const cu = await cupo('recuperar');
        if(!cu.ok) return enviar(res, { ok: false, code: 'cupo', message: 'Por hoy se alcanzó el límite de correos. Intenta mañana o escríbenos por WhatsApp.' });
        const m = await mandarCodigo('recuperar', p, p.email, ip);
        if(!m.ok) return enviar(res, m);
        return enviar(res, Object.assign({}, generico, { destino: enmascarar(p.email) }));
      }
      // recuperar_confirmar {dato, codigo, nuevo}
      const nue = String(b.nuevo || '').slice(0, 200);
      if(!/^[0-9a-z]{2,60}$/.test(nue)) return enviar(res, { ok: false, code: 'nueva_invalida', message: 'Contraseña nueva no válida' });
      if(!conCorreo) return enviar(res, { ok: false, code: 'vencido', message: 'El código venció. Pide uno nuevo.' });
      const v = await revisarCodigo('recuperar', p.id, b.codigo);
      if(!v.ok) return enviar(res, v);
      const pr = await rest('profiles?id=eq.' + encodeURIComponent(p.id), { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: J({ password_hash: nue }) });
      if(pr.status >= 400) return enviar(res, { ok: false, code: 'db', message: 'No se pudo cambiar la contraseña' });
      CRED.olvidar(p.id);
      await rest('sesiones_cuenta?user_id=eq.' + encodeURIComponent(p.id) + '&revocada=eq.false', { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: J({ revocada: true }) });
      await aviso(p.id, 'seguridad', 'Contraseña recuperada', 'Cambiaste tu contraseña con un código enviado a tu correo desde ' + dispositivo(req.headers['user-agent']) + '. Las sesiones abiertas se cerraron.');
      return enviar(res, { ok: true, username: p.username });
    }

    // ── identidad: usuario + huella de contraseña (se compara en tiempo constante) ──
    const u = String(b.username || '').trim().slice(0, 60), h = String(b.hash || '').slice(0, 200);
    if(!u || !h) return enviar(res, { ok: false, code: 'credenciales', message: 'Inicia sesión de nuevo' }, 401);
    if(limite('a|' + ip, 80, 600000)) return enviar(res, { ok: false, code: 'limite', message: 'Demasiados intentos, espera unos minutos' }, 429);
    const r0 = await rest('profiles?username=eq.' + encodeURIComponent(u) + '&select=id,username,password_hash,nombre,whatsapp,banned,avatar_url&limit=1');
    if(r0.status >= 400) return enviar(res, { ok: false, code: 'db', message: 'Falta ejecutar perfil_cuenta.sql en Supabase (columna avatar_url)' });
    const p = Array.isArray(r0.json) ? r0.json[0] : null;
    if(!p || !(await CRED.ok(p, h))) return enviar(res, { ok: false, code: 'credenciales', message: 'Vuelve a iniciar sesión' }, 401);
    if(p.banned) return enviar(res, { ok: false, code: 'cuenta_suspendida', message: 'Tu cuenta está suspendida' }, 403);
    const uid = p.id, ua = dispositivo(req.headers['user-agent']);


    // ═════ CORREO DE LA CUENTA ═════
    if(a === 'ruleta_estado' || a === 'ruleta_girar'){
      if(limite('rl|' + uid, 30, 60000)) return enviar(res, { ok: false, code: 'limite', message: 'Espera un momento.' }, 429);
      const cobrados = await ruletaCobrar(uid, p.username).catch(() => []);
      if(ruletaActiva()) await ruletaSincronizar(uid, p.username).catch(() => {});
      if(a === 'ruleta_estado'){
        const rs = await ruletaResumen(uid);
        if(!rs) return enviar(res, { ok: false, code: 'db', message: 'Falta ejecutar navidad_ruleta.sql en Supabase' });
        return enviar(res, Object.assign({ ok: true, activa: ruletaActiva(), cobrados, config: ruletaPublica() }, rs));
      }
      if(!ruletaActiva()) return enviar(res, { ok: false, code: 'fuera', message: 'La Ruleta Navideña ya terminó. ¡Gracias por participar!' });
      const { pr, seg } = ruletaSortear();
      const rg = await rest('rpc/ruleta_nav_girar', { method: 'POST', body: J({ p_user: String(uid), p_premio: pr.nombre, p_pct: pr.pct, p_tope: pr.tope, p_seg: seg, p_dias: RULETA.dias() }) });
      if(rg.status >= 400) return enviar(res, { ok: false, code: 'db', message: 'Falta ejecutar navidad_ruleta.sql en Supabase' });
      const gid = Array.isArray(rg.json) ? rg.json[0] : rg.json;
      if(!gid) return enviar(res, { ok: false, code: 'sin_giros', message: 'No tienes giros. Gana uno con cada compra de $' + RULETA.minimo() + ' o más.' });
      const rs = await ruletaResumen(uid);
      return enviar(res, Object.assign({ ok: true, segmento: seg, premio: { k: pr.k, nombre: pr.nombre, pct: pr.pct, tope: pr.tope }, cobrados }, rs || {}));
    }
    if(a === 'aviso_compras'){
      if(limite('ac|' + uid, 6, 60000)) return enviar(res, { ok: true, enviados: 0 });
      const mio = await barrerCompras({ username: p.username, uid, ip, ms: 6000 }).catch(() => ({ enviados: 0 }));
      await barrerCompras({ ip, ms: 4000 }).catch(() => {});   // de paso, los de otros clientes que ya cerraron la página
      return enviar(res, { ok: true, enviados: mio.enviados || 0 });
    }
    if(a === 'email_ligar'){
      const email = leerReg(b.token);
      if(!email) return enviar(res, { ok: false, code: 'token', message: 'La verificación venció. Verifica tu correo de nuevo.' });
      const oc = await correoOcupado(email, uid);
      if(oc && oc.error) return enviar(res, { ok: false, code: 'db', message: 'Falta ejecutar correo_verificacion.sql en Supabase' });
      if(oc) return enviar(res, { ok: false, code: 'email_repetido', message: 'Ese correo ya está registrado en otra cuenta' });
      const pr = await rest('correos_cuenta?on_conflict=user_id', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: J({ user_id: String(uid), email, verificado_at: new Date().toISOString() }) });
      if(pr.status >= 400) return enviar(res, { ok: false, code: pr.status === 409 ? 'email_repetido' : 'db', message: 'No se pudo guardar el correo' });
      await rest('profiles?id=eq.' + encodeURIComponent(uid), { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: J({ email_verificado: true, suspendido_correo: false }) }).then(r => r.status >= 400 ? rest('profiles?id=eq.' + encodeURIComponent(uid), { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: J({ email_verificado: true }) }) : r);
      return enviar(res, { ok: true, email: enmascarar(email) });
    }
    if(a === 'email_estado' || a === 'email_enviar' || a === 'email_confirmar'){
      const ce = await correoDe(uid);
      if(ce && ce.error) return enviar(res, { ok: false, code: 'db', message: 'Falta ejecutar correo_verificacion.sql en Supabase' });
      const pe = { email: ce || null, email_verificado: !!ce };
      if(a === 'email_estado'){
        const cu = pe.email_verificado ? { ok: true } : await cupo('verificar');
        let susp = false;
        if(!pe.email_verificado){ const rs = await rest('profiles?id=eq.' + encodeURIComponent(uid) + '&select=suspendido_correo&limit=1'); susp = !!(Array.isArray(rs.json) && rs.json[0] && rs.json[0].suspendido_correo); }
        return enviar(res, { ok: true, email: pe.email_verificado ? enmascarar(pe.email) : null, verificado: !!pe.email_verificado, obligatorio: (obligatorio() && CORREO.listo()) || susp, cupo: !!cu.ok, suspendido: susp });
      }
      if(a === 'email_enviar'){
        const email = String(b.email || '').trim().toLowerCase().slice(0, 120);
        if(!RX_MAIL.test(email)) return enviar(res, { ok: false, code: 'email', message: 'Escribe un correo válido, ej. tunombre@gmail.com' });
        if(pe.email_verificado && pe.email === email) return enviar(res, { ok: false, code: 'ya', message: 'Ese correo ya está verificado en tu cuenta' });
        const dup = await rest('correos_cuenta?email=eq.' + encodeURIComponent(email) + '&user_id=neq.' + encodeURIComponent(uid) + '&select=user_id&limit=1');
        if(Array.isArray(dup.json) && dup.json.length) return enviar(res, { ok: false, code: 'email_repetido', message: 'Ese correo ya está registrado en otra cuenta' });
        const cu = await cupo('verificar');
        if(!cu.ok) return enviar(res, { ok: false, code: 'cupo', message: 'Por hoy ya no hay cupo para verificar correos. Podrás hacerlo mañana.' });
        if(limite('eu|' + uid, 1, 60000)) return enviar(res, { ok: false, code: 'espera', message: 'Espera un minuto para pedir otro código.' });
        if(limite('eh|' + uid, 5, 3600000)) return enviar(res, { ok: false, code: 'limite', message: 'Pediste muchos códigos. Intenta en una hora.' }, 429);
        const m = await mandarCodigo('verificar', p, email, ip);
        if(!m.ok) return enviar(res, m);
        return enviar(res, { ok: true, destino: enmascarar(email) });
      }
      // email_confirmar {codigo}
      if(limite('ec|' + uid, 15, 3600000)) return enviar(res, { ok: false, code: 'limite', message: 'Demasiados intentos. Intenta en una hora.' }, 429);
      const v = await revisarCodigo('verificar', uid, b.codigo);
      if(!v.ok) return enviar(res, v);
      const pr = await rest('correos_cuenta?on_conflict=user_id', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: J({ user_id: String(uid), email: v.email, verificado_at: new Date().toISOString() }) });
      if(pr.status === 409) return enviar(res, { ok: false, code: 'email_repetido', message: 'Ese correo ya está registrado en otra cuenta' });
      if(pr.status >= 400) return enviar(res, { ok: false, code: 'db', message: 'No se pudo guardar el correo' });
      await rest('profiles?id=eq.' + encodeURIComponent(uid), { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: J({ email_verificado: true, suspendido_correo: false }) }).then(r => r.status >= 400 ? rest('profiles?id=eq.' + encodeURIComponent(uid), { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: J({ email_verificado: true }) }) : r);
      await aviso(uid, 'seguridad', 'Correo verificado', 'Tu cuenta quedó ligada a ' + enmascarar(v.email) + '. Con él puedes recuperar tu contraseña.');
      return enviar(res, { ok: true, email: enmascarar(v.email) });
    }

    // ═════ FOTO ═════
    if(a === 'foto_subir'){
      if(limite('f|' + uid, 10, 3600000)) return enviar(res, { ok: false, code: 'limite', message: 'Cambiaste tu foto muchas veces. Intenta en una hora.' }, 429);
      const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(b.imagen || ''));
      if(!m) return enviar(res, { ok: false, code: 'formato', message: 'Solo se aceptan imágenes JPG, PNG o WEBP' });
      const buf = Buffer.from(m[2], 'base64');
      if(!buf.length || buf.length > MAX_BYTES) return enviar(res, { ok: false, code: 'tamano', message: 'La imagen es demasiado grande (máximo ' + Math.round(MAX_BYTES / 1024) + ' KB)' });
      const tipo = formatoReal(buf);
      if(!tipo) return enviar(res, { ok: false, code: 'formato', message: 'El archivo no es una imagen válida (JPG, PNG o WEBP)' });
      // Primero se SUBE la foto nueva; la anterior solo se retira cuando la nueva ya quedó guardada y asociada
      // (antes se borraba primero: si la subida fallaba, la foto vieja se perdía y el perfil quedaba apuntando a un archivo inexistente)
      const ruta = uid + '.' + FORMATOS[tipo];
      const up = await db('/storage/v1/object/' + BUCKET + '/' + ruta, { method: 'POST', headers: { 'Content-Type': tipo, 'x-upsert': 'true', 'Cache-Control': 'max-age=3600' }, body: buf });
      if(up.status >= 400) return enviar(res, { ok: false, code: 'storage', message: 'No se pudo guardar la foto. ¿Ejecutaste perfil_cuenta.sql (crea el almacenamiento "avatares")?' });
      const url = c.url + '/storage/v1/object/public/' + BUCKET + '/' + ruta + '?v=' + Date.now().toString(36);
      const pr = await rest('profiles?id=eq.' + encodeURIComponent(uid), { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: J({ avatar_url: url }) });
      if(pr.status >= 400) return enviar(res, { ok: false, code: 'db', message: 'No se pudo asociar la foto a tu cuenta' });
      await borrarFotos(uid, FORMATOS[tipo]);                   // una sola foto por cuenta: se retiran las de otros formatos
      return enviar(res, { ok: true, avatar_url: url });
    }
    if(a === 'foto_borrar'){
      await borrarFotos(uid);
      const pr = await rest('profiles?id=eq.' + encodeURIComponent(uid), { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: J({ avatar_url: null }) });
      if(pr.status >= 400) return enviar(res, { ok: false, code: 'db', message: 'No se pudo quitar la foto' });
      return enviar(res, { ok: true, avatar_url: null });
    }

    // ═════ EDITAR PERFIL (solo nombre y WhatsApp) ═════
    if(a === 'perfil_editar'){
      const cambios = {};
      if(b.nombre != null){
        const n = String(b.nombre).replace(/\s+/g, ' ').trim();
        if(n.length < 2 || n.length > 60) return enviar(res, { ok: false, code: 'nombre', message: 'El nombre debe tener entre 2 y 60 caracteres' });
        cambios.nombre = n;
      }
      if(b.whatsapp != null){
        const w = String(b.whatsapp).replace(/\D/g, '');
        if(w.length < 10 || w.length > 15) return enviar(res, { ok: false, code: 'whatsapp', message: 'El WhatsApp debe tener entre 10 y 15 dígitos (con lada)' });
        if(w !== String(p.whatsapp || '')){
          const dup = await rest('profiles?whatsapp=eq.' + encodeURIComponent(w) + '&id=neq.' + encodeURIComponent(uid) + '&select=id&limit=1');
          if(Array.isArray(dup.json) && dup.json.length) return enviar(res, { ok: false, code: 'whatsapp_repetido', message: 'Ese número de WhatsApp ya está registrado en otra cuenta' });
        }
        cambios.whatsapp = w;
      }
      if(!Object.keys(cambios).length) return enviar(res, { ok: false, code: 'vacio', message: 'No hay nada que guardar' });
      const pr = await rest('profiles?id=eq.' + encodeURIComponent(uid), { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: J(cambios) });
      if(pr.status >= 400) return enviar(res, { ok: false, code: 'db', message: 'No se pudo guardar' });
      return enviar(res, { ok: true, nombre: cambios.nombre != null ? cambios.nombre : p.nombre, whatsapp: cambios.whatsapp != null ? cambios.whatsapp : p.whatsapp });
    }

    // ═════ CONTRASEÑA ═════
    if(a === 'pass_cambiar'){
      if(limite('p|' + uid, 8, 3600000)) return enviar(res, { ok: false, code: 'limite', message: 'Demasiados intentos. Intenta en una hora.' }, 429);
      const act = String(b.actual || '').slice(0, 200), nue = String(b.nuevo || '').slice(0, 200);
      if(!act || !(await CRED.ok(p, act))) return enviar(res, { ok: false, code: 'actual_incorrecta', message: 'La contraseña actual es incorrecta' });
      if(await CRED.ok(p, nue)) return enviar(res, { ok: false, code: 'igual', message: 'La nueva contraseña debe ser distinta a la actual' });
      if(!/^[0-9a-z]{2,60}$/.test(nue)) return enviar(res, { ok: false, code: 'nueva_invalida', message: 'Contraseña nueva no válida' });
      const pr = await rest('profiles?id=eq.' + encodeURIComponent(uid), { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: J({ password_hash: nue }) });
      if(pr.status >= 400) return enviar(res, { ok: false, code: 'db', message: 'No se pudo cambiar la contraseña' });
      CRED.olvidar(uid);
      const sid = SID.test(String(b.sid || '')) ? String(b.sid) : null;
      // por seguridad se cierran las demás sesiones abiertas
      await rest('sesiones_cuenta?user_id=eq.' + encodeURIComponent(uid) + '&revocada=eq.false' + (sid ? '&sid=neq.' + sid : ''), { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: J({ revocada: true }) });
      await aviso(uid, 'seguridad', 'Contraseña cambiada', 'Cambiaste la contraseña desde ' + ua + '. Las demás sesiones se cerraron. Si no fuiste tú, contacta a soporte.');
      return enviar(res, { ok: true });
    }

    // ═════ SESIONES ═════
    if(a === 'sesion_ping'){
      let sid = SID.test(String(b.sid || '')) ? String(b.sid) : '', ses = null;
      if(sid){
        const r = await rest('sesiones_cuenta?sid=eq.' + sid + '&user_id=eq.' + encodeURIComponent(uid) + '&select=sid,revocada&limit=1');
        if(r.status >= 400) return enviar(res, { ok: false, code: 'db', message: 'Falta ejecutar perfil_cuenta.sql (tabla sesiones_cuenta)' });
        ses = Array.isArray(r.json) ? r.json[0] : null;
      }
      if(ses && ses.revocada) return enviar(res, { ok: true, revocada: true });
      const ahora = new Date().toISOString();
      if(!ses){
        sid = crypto.randomBytes(16).toString('hex');
        const ins = await rest('sesiones_cuenta', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: J({ sid, user_id: uid, dispositivo: ua, ip, ultima: ahora }) });
        if(ins.status >= 400) return enviar(res, { ok: false, code: 'db', message: 'Falta ejecutar perfil_cuenta.sql (tabla sesiones_cuenta)' });
      } else {
        await rest('sesiones_cuenta?sid=eq.' + sid, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: J({ ultima: ahora, dispositivo: ua, ip }) });
      }
      await rest('profiles?id=eq.' + encodeURIComponent(uid), { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: J({ last_seen: ahora }) });
      return enviar(res, { ok: true, revocada: false, sid, ultima: ahora, avatar_url: p.avatar_url || null, nombre: p.nombre || '', whatsapp: p.whatsapp || '' });
    }
    if(a === 'sesiones'){
      const r = await rest('sesiones_cuenta?user_id=eq.' + encodeURIComponent(uid) + '&revocada=eq.false&ultima=gt.' + encodeURIComponent(new Date(Date.now() - 60 * 864e5).toISOString()) + '&select=sid,dispositivo,ip,creada,ultima&order=ultima.desc&limit=15');
      if(r.status >= 400) return enviar(res, { ok: false, code: 'db', message: 'Falta ejecutar perfil_cuenta.sql' });
      const actual = String(b.sid || '');
      return enviar(res, { ok: true, sesiones: (r.json || []).map(s => ({ id: s.sid.slice(0, 8), actual: s.sid === actual, dispositivo: s.dispositivo, ip: ipMasc(s.ip), creada: s.creada, ultima: s.ultima, _sid: s.sid })).map(s => ({ id: s.id, actual: s.actual, dispositivo: s.dispositivo, ip: s.ip, creada: s.creada, ultima: s.ultima })) });
    }
    if(a === 'sesion_cerrar'){
      const sid = String(b.sid || ''), obj = String(b.objetivo || '').replace(/[^a-f0-9]/g, '').slice(0, 8);
      if(obj.length !== 8) return enviar(res, { ok: false, code: 'objetivo', message: 'Sesión no válida' });
      const r = await rest('sesiones_cuenta?user_id=eq.' + encodeURIComponent(uid) + '&revocada=eq.false&sid=like.' + obj + '*&select=sid');
      const lista = (r.json || []).filter(s => s.sid !== sid);
      if(!lista.length) return enviar(res, { ok: false, code: 'objetivo', message: 'No se encontró esa sesión' });
      await rest('sesiones_cuenta?user_id=eq.' + encodeURIComponent(uid) + '&sid=eq.' + lista[0].sid, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: J({ revocada: true }) });
      return enviar(res, { ok: true });
    }
    if(a === 'sesion_salir'){
      const sid = SID.test(String(b.sid || '')) ? String(b.sid) : null;
      if(sid) await rest('sesiones_cuenta?user_id=eq.' + encodeURIComponent(uid) + '&sid=eq.' + sid, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: J({ revocada: true }) });
      return enviar(res, { ok: true });
    }
    if(a === 'sesion_cerrar_otras'){
      const sid = SID.test(String(b.sid || '')) ? String(b.sid) : null;
      if(!sid) return enviar(res, { ok: false, code: 'sid', message: 'Sesión actual no válida' });
      const r = await rest('sesiones_cuenta?user_id=eq.' + encodeURIComponent(uid) + '&revocada=eq.false&sid=neq.' + sid, { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: J({ revocada: true }) });
      const n = Array.isArray(r.json) ? r.json.length : 0;
      if(n) await aviso(uid, 'seguridad', 'Sesiones cerradas', 'Cerraste ' + n + ' sesión(es) desde ' + ua + '.');
      return enviar(res, { ok: true, cerradas: n });
    }

    // ═════ AVISOS DE LA CUENTA ═════
    if(a === 'notif_lista'){
      const r = await rest('notificaciones_cuenta?user_id=eq.' + encodeURIComponent(uid) + '&select=id,tipo,titulo,cuerpo,leida,created_at&order=created_at.desc&limit=40');
      if(r.status >= 400) return enviar(res, { ok: false, code: 'db', message: 'Falta ejecutar perfil_cuenta.sql' });
      return enviar(res, { ok: true, items: r.json || [] });
    }
    if(a === 'notif_leer'){
      const ids = Array.isArray(b.ids) ? b.ids.map(Number).filter(Number.isInteger).slice(0, 100) : null;
      await rest('notificaciones_cuenta?user_id=eq.' + encodeURIComponent(uid) + '&leida=eq.false' + (ids && ids.length ? '&id=in.(' + ids.join(',') + ')' : ''), { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: J({ leida: true }) });
      return enviar(res, { ok: true });
    }
    return enviar(res, { ok: false, code: 'accion', message: 'Acción no permitida' }, 400);
  }catch(e){ return enviar(res, { ok: false, code: 'error', message: 'Error del servidor' }); }
};
module.exports.barrerCompras = barrerCompras;
