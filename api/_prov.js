// ═══════════════════════════════════════════════════════════════════════════
// api/_prov.js · ¿Qué proveedor atiende Free Fire? (diamantes de todas las regiones, tarjetas, niveles,
// Pase Booyah, cajas y fragmentos, y la verificación del ID)
//
//   CO_PROVEEDOR=hexz  → todo eso va a Hexz con tu llave HEXZ_API_KEY (Central One queda apagado)
//   (vacío)            → Central One, como siempre (CO_API_KEY)
//
// Central One y Hexz hablan la misma API (catálogo, /player/validate, /orders, /balance); la única
// diferencia es cómo nombran el precio y el juego en el catálogo, y eso se iguala aquí (normalizar).
// Con Hexz cada petición va FIRMADA (HMAC-SHA256, el secreto no viaja): sirve aunque la llave sea «solo firmadas».
// HEXZ_AUTH=bearer manda la llave completa en su lugar (solo si la llave NO es «solo firmadas»).
// ═══════════════════════════════════════════════════════════════════════════
'use strict';

function esHexz(){ return /^hexz$/i.test(String(process.env.CO_PROVEEDOR || '').trim()); }
function base(){
  if(esHexz()) return String(process.env.HEXZ_URL || 'https://distribution.hexzrecargas.com').replace(/\/+$/, '').replace(/\/api\/v1$/i, '') + '/api/v1';
  return String(process.env.CO_BASE || 'https://portal.centraloneglobal.com/api/v1').replace(/\/+$/, '');
}
function llave(){ return esHexz() ? String(process.env.HEXZ_API_KEY || '').trim() : String(process.env.CO_API_KEY || '').trim(); }
function nombre(){ return esHexz() ? 'Hexz' : 'Central One'; }

// Hexz: "price" y "family_name"; Central One: "reseller_price" y "product_family_name". El resto del código usa los de Central One.
function normalizar(it){
  if(!it || typeof it !== 'object') return it;
  if((it.reseller_price === undefined || it.reseller_price === null) && it.price !== undefined && it.price !== null) it.reseller_price = it.price;
  if(!it.product_family_name && it.family_name) it.product_family_name = it.family_name;
  return it;
}

// Región de la cuenta para mostrarla al cliente (Free Fire: SAC = Sur/Latinoamérica)
const REG_TXT = { SAC: 'LATAM (Sur)', SUR: 'LATAM (Sur)', LATAM: 'LATAM', NA: 'Norteamérica', US: 'US', BR: 'Brasil', EU: 'Europa', IND: 'India', ID: 'Indonesia', TH: 'Tailandia', VN: 'Vietnam', SG: 'Singapur', TW: 'Taiwán', CIS: 'Rusia y CIS', BD: 'Bangladés', PK: 'Pakistán', ME: 'Medio Oriente', MENA: 'Medio Oriente' };
function regionTxt(r){ const k = String(r || '').toUpperCase().trim(); return k ? (REG_TXT[k] || k) : null; }

// Ficha pública de la cuenta (lo que devuelve /player/validate): nombre, foto, nivel, región y clan. Nunca se inventa: lo que no venga queda en null.
function ficha(j){
  const p = (j && j.player) || {};
  let foto = p.avatar_url || p.avatar || null;
  if(typeof foto !== 'string' || !/^https:\/\/[^\s"'<>]{4,600}$/i.test(foto.trim())) foto = null; else foto = foto.trim();
  const nivel = p.level != null && isFinite(Number(p.level)) ? Number(p.level) : null;
  return { nombre: p.name || p.username || '', foto, nivel, region: p.region || null, region_txt: regionTxt(p.region), clan: p.clan || null };
}

// Cabeceras de autenticación para una petición a la URL completa "url" con el cuerpo crudo "raw" ('' si no hay)
function auth(method, url, raw){
  const k = llave();
  if(!esHexz()) return { Authorization: 'Bearer ' + k };
  const m = /^(hxd_(?:live|test)_.+)_([A-Za-z0-9_-]{43})$/.exec(k);
  if(!m || /^bearer$/i.test(String(process.env.HEXZ_AUTH || ''))) return { Authorization: 'Bearer ' + k };
  const CR = require('crypto'), u = new URL(url), ts = String(Math.floor(Date.now() / 1000)), nonce = CR.randomBytes(16).toString('hex');
  const base = [ts, nonce, String(method || 'GET').toUpperCase(), u.pathname + u.search, CR.createHash('sha256').update(raw || '').digest('hex')].join('\n');
  return { 'X-Hexz-Key': m[1], 'X-Hexz-Timestamp': ts, 'X-Hexz-Nonce': nonce, 'X-Hexz-Signature': CR.createHmac('sha256', m[2]).update(base).digest('hex') };
}

module.exports = { auth, esHexz, base, llave, nombre, normalizar, ficha, regionTxt };
