'use strict';
// Bloqueo de saldo "solo admin" (ver bloqueo_saldo.sql). Si el SQL no se ha ejecutado o falla la consulta, NO bloquea (la tienda sigue normal).
const MSG = 'Estamos en mantenimiento de saldo por unos minutos. Intenta de nuevo en un rato. No se te cobró.';
const cache = new Map();
async function bloqueado(user){
  const u = process.env.SUPABASE_URL, k = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY;
  const n = String(user || '').toLowerCase().slice(0, 60);
  if(!u || !k || !n) return false;
  const h = cache.get(n); if(h && Date.now() - h.t < 4000) return h.v;
  let v = false;
  try{
    const ctrl = new AbortController(), t = setTimeout(() => ctrl.abort(), 4000);
    try{
      const r = await fetch(u.replace(/\/+$/, '') + '/rest/v1/rpc/saldo_bloqueado', { method: 'POST', signal: ctrl.signal, headers: { apikey: k, Authorization: 'Bearer ' + k, 'Content-Type': 'application/json' }, body: JSON.stringify({ p_user: n }) });
      if(r.ok) v = (await r.json()) === true;
    } finally { clearTimeout(t); }
  }catch(e){}
  cache.set(n, { t: Date.now(), v }); if(cache.size > 500) cache.clear();
  return v;
}
module.exports = { bloqueado, MSG };
