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

module.exports = { enviar, listo, plantillaCodigo };
