// Verificación de la "huella" de contraseña que manda la web (username + hash).
// Antes se comparaba contra profiles.password_hash, que el navegador podía leer con la llave pública.
// Con seguridad_paso2.sql la huella se mueve a la tabla privada `credenciales` (guardada con HMAC y un secreto
// que solo vive en la base) y profiles.password_hash queda vacío. Este módulo acepta los dos casos:
//   · si el perfil todavía trae password_hash (antes del paso 2) → compara como siempre
//   · si viene vacío (después del paso 2) → pregunta a la base con la función cred_ok
'use strict';
const crypto = require('crypto');

const cfg = () => ({
  url: String(process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').replace(/\/+$/, ''),
  key: process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_SERVICE_ROLE || process.env.SUPABASE_SECRET_KEY || ''
});
const sha = s => crypto.createHash('sha256').update(String(s)).digest();
const iguales = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));

// pequeño caché (60 s) para no preguntar a la base en cada clic del mismo cliente
const cache = new Map();
const clave = (id, h) => String(id) + '|' + crypto.createHash('sha256').update(String(h)).digest('hex').slice(0, 32);

async function rpc(fn, body){
  const c = cfg(); if(!c.url || !c.key) return { status: 0, json: null };
  const ctrl = new AbortController(), t = setTimeout(() => ctrl.abort(), 8000);
  try{
    const r = await fetch(c.url + '/rest/v1/rpc/' + fn, { method: 'POST', signal: ctrl.signal,
      headers: { apikey: c.key, Authorization: 'Bearer ' + c.key, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    let j = null; try{ j = await r.json(); }catch(e){}
    return { status: r.status, json: j };
  }catch(e){ return { status: 0, json: null }; } finally { clearTimeout(t); }
}

// p = fila de profiles con al menos {id, password_hash}; h = huella enviada por la web
async function ok(p, h){
  h = String(h || '').slice(0, 200);
  if(!p || !h || p.id == null) return false;
  if(p.password_hash) return iguales(h, p.password_hash);                // todavía sin migrar
  const k = clave(p.id, h), c = cache.get(k);
  if(c && Date.now() - c < 60000) return true;
  const r = await rpc('cred_ok', { p_id: String(p.id), p_hash: h });
  const bien = r.status === 200 && r.json === true;
  if(bien){ cache.set(k, Date.now()); if(cache.size > 5000) cache.clear(); }
  return bien;
}
// después de cambiar la contraseña: que la huella vieja deje de valer de inmediato en esta instancia
function olvidar(id){ const pre = String(id) + '|'; for(const k of cache.keys()) if(k.startsWith(pre)) cache.delete(k); }

module.exports = { ok, olvidar };
