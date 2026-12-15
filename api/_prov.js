// ═══════════════════════════════════════════════════════════════════════════
// api/_prov.js · ¿Qué proveedor atiende Free Fire? (diamantes de todas las regiones, tarjetas, niveles,
// Pase Booyah, cajas y fragmentos, y la verificación del ID)
//
//   CO_PROVEEDOR=hexz  → todo eso va a Hexz con tu llave HEXZ_API_KEY (Central One queda apagado)
//   (vacío)            → Central One, como siempre (CO_API_KEY)
//
// Central One y Hexz hablan la misma API (catálogo, /player/validate, /orders, /balance); la única
// diferencia es cómo nombran el precio y el juego en el catálogo, y eso se iguala aquí (normalizar).
// La llave se manda como "Authorization: Bearer" (la forma simple de la documentación de Hexz).
// Si en el portal de Hexz marcaste la llave como «solo firmadas», desmárcalo para esta llave.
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

module.exports = { esHexz, base, llave, nombre, normalizar, ficha, regionTxt };
