'use strict';
// Lee las respuestas del proveedor sin depender de nombres exactos (la documentación no trae ejemplos de /resumo, /contas ni /reservas).
// Siempre devuelve números o null; lo crudo se guarda aparte para ajustar si hace falta.
const POR_PASE = 250;
function flat(o, p, out) { out = out || {}; p = p || ''; if (o && typeof o === 'object' && !Array.isArray(o)) { for (const k of Object.keys(o)) flat(o[k], p ? p + '.' + k : k, out); } else if (!Array.isArray(o)) out[p.toLowerCase()] = o; return out; }
const num = v => { if (typeof v === 'boolean') return null; const n = Number(typeof v === 'string' ? v.replace(/[^\d.\-]/g, '') : v); return v === '' || v == null || !isFinite(n) ? null : n; };
function pick(f, incl, excl) { for (const k of Object.keys(f)) { const h = k.split('.').pop(); if (incl.test(k) && !(excl && excl.test(k))) { const n = num(f[k]); if (n != null) return n; } } return null; }
function resumen(j) {
  const f = flat(j && (j.dados || j.data) ? Object.assign({}, j, j.dados || j.data) : j || {});
  const dia = pick(f, /diamante|diamond/, /por_|cada|restante|gasto|insuf/);
  let porPase = pick(f, /(por_?pas|cada|custo|valor|preco).*(diamante|passe)|diamantes?_(por|cada)/) || POR_PASE; if (porPase < 50) porPase = POR_PASE;
  let pases = pick(f, /pas+[ea]s?.*(dispon|restan|possiv)|dispon.*pas+e|^pases?$|^passes?$/, /envi/);
  if (pases == null && dia != null) pases = Math.floor(dia / porPase);
  const hoy = pick(f, /(envi).*(hoje|hoy|today)|(hoje|hoy|today).*envi|^(hoje|hoy|today)$/);
  const env = pick(f, /envi|sent/, /hoje|hoy|today|mes|month/);
  const total = pick(f, /(conta|cuenta|account).*(total|guard|salv|cadastr)|total.*(conta|cuenta)|^contas?$|^accounts?$/);
  const listas = pick(f, /(conta|cuenta|account).*(pront|list|ativ|ok|ready|dispon)|(pront|ready).*(conta|account)/);
  return { diamantes: dia, pases, porPase, cuentasListas: listas, cuentasTotal: total, enviados: env, enviadosHoy: hoy };
}
function lista(j, claves) { if (Array.isArray(j)) return j; if (!j || typeof j !== 'object') return null; for (const k of claves) if (Array.isArray(j[k])) return j[k]; for (const k of Object.keys(j)) { if (Array.isArray(j[k])) return j[k]; if (j[k] && typeof j[k] === 'object') { const r = lista(j[k], claves); if (r) return r; } } return null; }
function cuentas(j) {
  const a = lista(j, ['contas', 'cuentas', 'accounts', 'dados', 'data']); if (!a) return null;
  return a.map(c => { c = c || {}; const d = num(c.diamantes != null ? c.diamantes : (c.diamonds != null ? c.diamonds : (c.saldo != null ? c.saldo : c.diamantes_restantes)));
    return { id: String(c.id != null ? c.id : (c.conta_id != null ? c.conta_id : (c.uid != null ? c.uid : ''))), nick: String(c.nick || c.nickname || c.nome || c.apelido || c.name || ''), diamantes: d, estado: String(c.status || c.estado || c.state || ''), bloqueada: /bloq|block|ban/i.test(JSON.stringify(c.status || c.estado || '')) || c.bloqueada === true, pases: d == null ? null : Math.floor(d / POR_PASE) }; });
}
function reservas(j) {
  const a = lista(j, ['reservas', 'reservations', 'dados', 'data']); if (!a) return null;
  return a.map(r => { r = r || {}; const s = String(r.status || r.estado || r.state || '').toLowerCase();
    return { id: String(r.id != null ? r.id : (r.reserva_id != null ? r.reserva_id : '')), target_id: String(r.target_id || r.uid || r.id_jogador || ''), mensaje: String(r.message || r.mensagem || ''), estado: /envi|sent|conclu|complet|ok/.test(s) ? 'enviada' : (/cancel/.test(s) ? 'cancelada' : (/falh|fail|erro|error/.test(s) ? 'fallida' : 'reservada')), bruto: s }; });
}
module.exports = { resumen, cuentas, reservas, POR_PASE, flat };
