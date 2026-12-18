// Aviso por Telegram cuando el proveedor (Hexz) cambia sus precios en USD.
// Ej.: "Free Fire 100 Diamantes + 10 Bono: 0.046 → 0.060 USD (▲ +30.4%)"
// Se compara contra la tabla prov_precios de Supabase (precios_hexz_aviso.sql).
// Solo corre cuando el catálogo llega nuevo (si Hexz responde 304 "sin cambios", no hace nada),
// así casi no gasta CPU. La primera vez solo guarda los precios, sin avisar.
const A = require('./_alerta.js');

function cfg(){
  const url = String(process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').replace(/\/+$/, '');
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_SERVICE_ROLE || process.env.SUPABASE_SECRET_KEY || '';
  return { url, key };
}
const apagado = () => /^(0|no|off|false)$/i.test(String(process.env.HZ_AVISO_PRECIOS || '').trim());

let firma = null, enCurso = null;
function num(v){ const n = Number(v); return isFinite(n) && n > 0 ? Math.round(n * 1e6) / 1e6 : null; }
function fmt(n){ return String(Number(n.toFixed(4))); }

async function vigilar(items){
  try{
    if(apagado() || !Array.isArray(items) || !items.length) return;
    const c = cfg(); if(!c.url || !c.key) return;
    const lista = [];
    for(const it of items){
      const id = it && it.product_id, p = num(it && (it.reseller_price != null ? it.reseller_price : it.price));
      if(id && p != null) lista.push({ id: String(id), n: String(it.name || id).slice(0, 120), p });
    }
    if(!lista.length) return;
    const f = lista.map(x => x.id + '=' + x.p).sort().join('|');
    if(f === firma) return;                     // mismos precios que la última revisión de esta instancia
    if(enCurso) return enCurso;
    enCurso = (async () => {
      const ctrl = new AbortController(), to = setTimeout(() => ctrl.abort(), 6000);
      try{
        const r = await fetch(c.url + '/rest/v1/rpc/prov_precios_sync', { method: 'POST', signal: ctrl.signal,
          headers: { apikey: c.key, Authorization: 'Bearer ' + c.key, 'Content-Type': 'application/json' }, body: JSON.stringify({ p: lista }) });
        if(!r.ok) return;                         // tabla o función aún no creadas: no pasa nada
        firma = f;
        const cambios = await r.json().catch(() => []);
        if(Array.isArray(cambios) && cambios.length) await avisar(cambios);
      }finally{ clearTimeout(to); }
    })();
    try{ await enCurso; } finally { enCurso = null; }
  }catch(e){}
}

async function avisar(cambios){
  const sube = cambios.filter(x => Number(x.ahora) > Number(x.antes)).length, baja = cambios.length - sube;
  const lineas = cambios.sort((a, b) => String(a.nombre).localeCompare(String(b.nombre))).map(x => {
    const a = Number(x.antes), b = Number(x.ahora), pct = a > 0 ? ((b - a) / a * 100) : 0;
    return (b > a ? '🔺 ' : '🔻 ') + x.nombre + '\n     ' + fmt(a) + ' → ' + fmt(b) + ' USD (' + (pct >= 0 ? '+' : '') + pct.toFixed(1) + '%)';
  });
  let txt = '', n = 0;
  for(const l of lineas){ if(txt.length + l.length > 3300) break; txt += (txt ? '\n' : '') + l; n++; }
  if(n < lineas.length) txt += '\n\n…y ' + (lineas.length - n) + ' cambios más.';
  txt += '\n\nRevisa tus precios de venta en Admin → Precios para no vender con pérdida.';
  await A.enviarAviso('💲 HEXZ CAMBIÓ PRECIOS (USD)', cambios.length + ' producto(s): ' + sube + ' subieron · ' + baja + ' bajaron', txt);
}

module.exports = { vigilar, _reset(){ firma = null; enCurso = null; } };
