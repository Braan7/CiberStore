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
//
// Variables de entorno (las mismas del chat y el ranking):  SUPABASE_URL · SUPABASE_SERVICE_ROLE_KEY
// Base de datos: ejecutar perfil_cuenta.sql una vez (columna avatar_url, bucket, tablas de sesiones y avisos).
// ════════════════════════════════════════════════════════════════════════
'use strict';
const crypto = require('crypto');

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
// correo verificado de una cuenta (tabla privada correos_cuenta)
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
    if(!p || !p.password_hash || !iguales(h, p.password_hash)) return enviar(res, { ok: false, code: 'credenciales', message: 'Vuelve a iniciar sesión' }, 401);
    if(p.banned) return enviar(res, { ok: false, code: 'cuenta_suspendida', message: 'Tu cuenta está suspendida' }, 403);
    const uid = p.id, ua = dispositivo(req.headers['user-agent']);


    // ═════ CORREO DE LA CUENTA ═════
    if(a === 'email_ligar'){
      const email = leerReg(b.token);
      if(!email) return enviar(res, { ok: false, code: 'token', message: 'La verificación venció. Verifica tu correo de nuevo.' });
      const oc = await correoOcupado(email, uid);
      if(oc && oc.error) return enviar(res, { ok: false, code: 'db', message: 'Falta ejecutar correo_verificacion.sql en Supabase' });
      if(oc) return enviar(res, { ok: false, code: 'email_repetido', message: 'Ese correo ya está registrado en otra cuenta' });
      const pr = await rest('correos_cuenta?on_conflict=user_id', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: J({ user_id: String(uid), email, verificado_at: new Date().toISOString() }) });
      if(pr.status >= 400) return enviar(res, { ok: false, code: pr.status === 409 ? 'email_repetido' : 'db', message: 'No se pudo guardar el correo' });
      await rest('profiles?id=eq.' + encodeURIComponent(uid), { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: J({ email_verificado: true }) });
      return enviar(res, { ok: true, email: enmascarar(email) });
    }
    if(a === 'email_estado' || a === 'email_enviar' || a === 'email_confirmar'){
      const ce = await correoDe(uid);
      if(ce && ce.error) return enviar(res, { ok: false, code: 'db', message: 'Falta ejecutar correo_verificacion.sql en Supabase' });
      const pe = { email: ce || null, email_verificado: !!ce };
      if(a === 'email_estado'){
        const cu = pe.email_verificado ? { ok: true } : await cupo('verificar');
        return enviar(res, { ok: true, email: pe.email_verificado ? enmascarar(pe.email) : null, verificado: !!pe.email_verificado, obligatorio: obligatorio() && CORREO.listo(), cupo: !!cu.ok });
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
      await rest('profiles?id=eq.' + encodeURIComponent(uid), { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: J({ email_verificado: true }) });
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
      if(!act || !iguales(act, p.password_hash)) return enviar(res, { ok: false, code: 'actual_incorrecta', message: 'La contraseña actual es incorrecta' });
      if(iguales(nue, p.password_hash)) return enviar(res, { ok: false, code: 'igual', message: 'La nueva contraseña debe ser distinta a la actual' });
      if(!/^[0-9a-z]{2,60}$/.test(nue)) return enviar(res, { ok: false, code: 'nueva_invalida', message: 'Contraseña nueva no válida' });
      const pr = await rest('profiles?id=eq.' + encodeURIComponent(uid), { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: J({ password_hash: nue }) });
      if(pr.status >= 400) return enviar(res, { ok: false, code: 'db', message: 'No se pudo cambiar la contraseña' });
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
