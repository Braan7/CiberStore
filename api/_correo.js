// Envío de correos por Gmail (SMTP seguro, sin librerías: no hace falta package.json).
// Variables en Vercel:
//   GMAIL_USER          → tu correo de Gmail, ej. ciberstore.soporte@gmail.com
//   GMAIL_APP_PASSWORD  → la "contraseña de aplicación" de 16 letras que da Google (NO tu contraseña normal)
//   GMAIL_NOMBRE        → (opcional) nombre del remitente, por defecto "CiberStore"
// Gmail permite ~500 correos al día con una cuenta normal.
'use strict';
const tls = require('tls');
const crypto = require('crypto');

const usuario = () => String(process.env.GMAIL_USER || '').trim();
const clave = () => String(process.env.GMAIL_APP_PASSWORD || '').replace(/\s+/g, '');
const listo = () => !!(usuario() && clave());

const b64 = s => Buffer.from(String(s), 'utf8').toString('base64');
const enc = s => /^[\x20-\x7e]*$/.test(s) ? s : '=?UTF-8?B?' + b64(s) + '?=';
const lineas = s => s.replace(/.{1,76}/g, '$&\r\n');

function smtp(acciones){
  return new Promise((ok, mal) => {
    const sock = tls.connect({ host: 'smtp.gmail.com', port: 465, servername: 'smtp.gmail.com' });
    let buf = '', paso = 0, listoFin = false;
    const fin = (e) => { if(listoFin) return; listoFin = true; clearTimeout(to); try{ sock.end(); }catch(x){} e ? mal(e) : ok(); };
    const to = setTimeout(() => { fin(new Error('Gmail tardó demasiado')); try{ sock.destroy(); }catch(x){} }, 15000);
    sock.setEncoding('utf8');
    sock.on('error', e => fin(e));
    sock.on('close', () => { if(paso >= acciones.length - 1) fin(); else fin(new Error('Gmail cerró la conexión')); });
    sock.on('data', d => {
      buf += d;
      // espera la última línea de la respuesta ("250 ..." y no "250-...")
      const ls = buf.split('\r\n'); if(ls[ls.length - 1] !== '') return;
      const ult = ls[ls.length - 2] || ''; if(!/^\d{3} /.test(ult)) return;
      const cod = Number(ult.slice(0, 3)), resp = buf; buf = '';
      const a = acciones[paso];
      if(!a) return fin();
      if(a.espera.indexOf(cod) < 0) return fin(new Error('Gmail respondió ' + resp.trim().split('\r\n').pop()));
      paso++;
      if(paso >= acciones.length) return fin();
      sock.write(acciones[paso].envia + '\r\n');
    });
  });
}

// enviar({ para, asunto, texto, html })
async function enviar(m){
  if(!listo()) throw new Error('Falta GMAIL_USER y GMAIL_APP_PASSWORD en Vercel');
  const de = usuario(), nombre = String(process.env.GMAIL_NOMBRE || 'CiberStore');
  const para = String(m.para || '').trim();
  if(!/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(para)) throw new Error('Correo no válido');
  const lim = 'cs' + crypto.randomBytes(12).toString('hex');
  const msg = [
    'From: ' + enc(nombre) + ' <' + de + '>',
    'To: <' + para + '>',
    'Subject: ' + enc(m.asunto || 'CiberStore'),
    'Date: ' + new Date().toUTCString(),
    'Message-ID: <' + crypto.randomBytes(12).toString('hex') + '@' + de.split('@')[1] + '>',
    'MIME-Version: 1.0',
    'Content-Type: multipart/alternative; boundary="' + lim + '"',
    '',
    '--' + lim,
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    lineas(b64(m.texto || '')),
    '--' + lim,
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    lineas(b64(m.html || m.texto || '')),
    '--' + lim + '--',
    ''
  ].join('\r\n');
  await smtp([
    { espera: [220] },
    { envia: 'EHLO ciberstore.lat', espera: [250] },
    { envia: 'AUTH LOGIN', espera: [334] },
    { envia: b64(de), espera: [334] },
    { envia: b64(clave()), espera: [235] },
    { envia: 'MAIL FROM:<' + de + '>', espera: [250] },
    { envia: 'RCPT TO:<' + para + '>', espera: [250, 251] },
    { envia: 'DATA', espera: [354] },
    { envia: msg.replace(/\r\n\./g, '\r\n..') + '\r\n.', espera: [250] },
    { envia: 'QUIT', espera: [221] }
  ]);
}

// Correo con código (verificar correo / recuperar contraseña). Estilo sobrio.
function plantillaCodigo(codigo, tipo, usuarioTxt){
  const rec = tipo === 'recuperar';
  const titulo = rec ? 'Recupera tu contraseña' : 'Verifica tu correo';
  const intro = rec ? 'Recibimos una solicitud para cambiar la contraseña de tu cuenta' : 'Usa este código para verificar el correo de tu cuenta';
  const u = String(usuarioTxt || '').replace(/[<>&"]/g, '');
  const texto = titulo + '\n\n' + intro + (u ? ' (' + u + ')' : '') + ' en CiberStore:\n\n' + codigo + '\n\nEl código vence en 10 minutos. Si no fuiste tú, ignora este correo; nadie puede entrar sin el código.\n\nciberstore.lat';
  const html = '<!doctype html><html><body style="margin:0;background:#f3f4f6;font-family:Arial,Helvetica,sans-serif;color:#111827">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="padding:24px 12px"><tr><td align="center">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:460px;background:#ffffff;border-radius:10px;border:1px solid #e5e7eb">' +
    '<tr><td style="padding:22px 26px;border-bottom:1px solid #e5e7eb;font-weight:800;letter-spacing:.06em;font-size:15px">CIBER<span style="color:#2563eb">STORE</span></td></tr>' +
    '<tr><td style="padding:26px">' +
    '<div style="font-size:20px;font-weight:700;margin-bottom:8px">' + titulo + '</div>' +
    '<div style="font-size:14px;line-height:1.5;color:#4b5563">' + intro + (u ? ' (<b>' + u + '</b>)' : '') + ':</div>' +
    '<div style="margin:20px 0;padding:16px;text-align:center;background:#f3f4f6;border-radius:8px;font-size:32px;font-weight:800;letter-spacing:8px;font-family:Consolas,Menlo,monospace">' + codigo + '</div>' +
    '<div style="font-size:13px;line-height:1.5;color:#6b7280">El código vence en <b>10 minutos</b>. Si no fuiste tú, ignora este correo: nadie puede entrar a tu cuenta sin el código.</div>' +
    '</td></tr><tr><td style="padding:16px 26px;border-top:1px solid #e5e7eb;font-size:12px;color:#9ca3af">ciberstore.lat</td></tr>' +
    '</table></td></tr></table></body></html>';
  return { asunto: codigo + ' es tu código de CiberStore', texto, html };
}

// ── Rebotes: Gmail acepta el correo y después avisa si no se pudo entregar ("Mail Delivery Subsystem").
// Se revisa la bandeja de entrada del Gmail de la tienda por IMAP (misma contraseña de aplicación).
function imap(pasos){
  return new Promise((ok, mal) => {
    const sock = tls.connect({ host: 'imap.gmail.com', port: 993, servername: 'imap.gmail.com' });
    let buf = '', i = -1, fin = false; const salida = [];
    const terminar = (e, v) => { if(fin) return; fin = true; clearTimeout(to); try{ sock.end(); }catch(x){} e ? mal(e) : ok(v); };
    const to = setTimeout(() => { terminar(new Error('IMAP tardó demasiado')); try{ sock.destroy(); }catch(x){} }, 12000);
    const siguiente = () => { i++; if(i >= pasos.length) return terminar(null, salida); buf = ''; sock.write('a' + i + ' ' + pasos[i] + '\r\n'); };
    sock.setEncoding('utf8');
    sock.on('error', e => terminar(e));
    sock.on('close', () => terminar(null, salida));
    sock.on('data', d => {
      buf += d;
      if(i < 0){ if(/\r\n$/.test(buf)){ if(!/^\* OK/.test(buf)) return terminar(new Error('IMAP: ' + buf.trim())); siguiente(); } return; }
      const m = new RegExp('(?:^|\\r\\n)a' + i + ' (OK|NO|BAD)[^\\r\\n]*\\r\\n$').exec(buf);
      if(!m) return;
      if(m[1] !== 'OK') return terminar(new Error('IMAP ' + pasos[i].split(' ')[0] + ': ' + m[0].trim()));
      salida.push(buf); siguiente();
    });
  });
}
const qi = s => '"' + String(s).replace(/["\\]/g, '') + '"';
// Devuelve null si no hay rebote, o { tipo: 'llena'|'no_existe'|'otro', detalle }
async function buscarRebote(email){
  if(!listo()) return null;
  email = String(email || '').trim().toLowerCase();
  const r = await imap([
    'LOGIN ' + qi(usuario()) + ' ' + qi(clave()),
    'EXAMINE INBOX',
    'SEARCH X-GM-RAW ' + qi('from:mailer-daemon newer_than:1d ' + email)
  ]);
  const ids = ((/\* SEARCH([ \d]*)/.exec(r[2] || '') || [])[1] || '').trim().split(/\s+/).filter(Boolean);
  if(!ids.length) return null;
  const f = await imap([ 'LOGIN ' + qi(usuario()) + ' ' + qi(clave()), 'EXAMINE INBOX', 'FETCH ' + ids[ids.length - 1] + ' BODY.PEEK[TEXT]<0.12000>', 'LOGOUT' ]).catch(() => null);
  let t = f ? String(f[2] || '') : '';
  // el aviso puede venir en base64: se decodifica lo que parezca base64 para buscar el motivo
  t += ' ' + (t.match(/(?:[A-Za-z0-9+/]{60,}\r?\n)+[A-Za-z0-9+/=]*/g) || []).map(b => { try{ return Buffer.from(b.replace(/\s+/g, ''), 'base64').toString('utf8'); }catch(e){ return ''; } }).join(' ');
  t = t.replace(/=\r?\n/g, '');
  if(t && t.toLowerCase().indexOf(email) < 0 && !/5\.\d\.\d/.test(t)) return null;
  const cod = (/\b(5\.\d{1,2}\.\d{1,3})\b/.exec(t) || [])[1] || '';
  if(/5\.2\.2|over ?quota|quota exceeded|mailbox (is )?full|bandeja de entrada .*llena|insufficient storage/i.test(t)) return { tipo: 'llena', detalle: cod || '5.2.2' };
  if(/5\.1\.1|5\.1\.10|does ?n.t exist|no such user|user unknown|unknown user|address not found|no existe|invalid recipient|recipient address rejected/i.test(t)) return { tipo: 'no_existe', detalle: cod || '5.1.1' };
  return { tipo: 'otro', detalle: cod };
}

module.exports = { enviar, listo, plantillaCodigo, buscarRebote };
