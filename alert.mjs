// Alertas de RSI (14) para Binance Futuros -> notificación al teléfono con ntfy.
// Sin dependencias. Requiere Node 18 o más nuevo.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

/* RSI de Wilder, igual que el de Caja Diaria */
export function rsi(cl) {
  const n = 14, out = [];
  if (cl.length <= n) return out;
  let g = 0, l = 0, d;
  for (let i = 1; i <= n; i++) { d = cl[i] - cl[i - 1]; if (d >= 0) g += d; else l -= d; }
  g /= n; l /= n; out[n] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  for (let i = n + 1; i < cl.length; i++) {
    d = cl[i] - cl[i - 1];
    g = (g * (n - 1) + Math.max(d, 0)) / n; l = (l * (n - 1) + Math.max(-d, 0)) / n;
    out[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  }
  return out;
}

/* Solo velas YA cerradas. Avisa cuando el RSI CRUZA el nivel en la última vela cerrada. */
export function detectar(klines, now, cfg) {
  const cerradas = klines.filter(k => +k[6] < now);
  if (cerradas.length < 20) return null;
  const r = rsi(cerradas.map(k => +k[4]));
  const i = cerradas.length - 1, cur = r[i], prev = r[i - 1];
  const cierre = +cerradas[i][6];
  if (cur == null || prev == null) return null;
  if (now - cierre > cfg.ventana_minutos * 60000) return null;
  let tipo = null;
  if (cur >= cfg.sobrecompra && prev < cfg.sobrecompra) tipo = 'sobrecompra';
  else if (cur <= cfg.sobreventa && prev > cfg.sobreventa) tipo = 'sobreventa';
  return tipo ? { tipo, rsi: cur, precio: +cerradas[i][4], cierre } : null;
}

const NOMBRE_TF = { '1h': '1H', '4h': '4H', '1d': '1D', '1w': '1S' };

export async function enviarNtfy(topic, a, fetchFn = fetch) {
  const r = await fetchFn('https://ntfy.sh/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      topic, title: a.titulo, message: a.mensaje, priority: 4,
      tags: [a.tipo === 'sobrecompra' ? 'red_circle' : a.tipo === 'sobreventa' ? 'green_circle' : 'bell']
    })
  });
  if (!r.ok) throw new Error('ntfy respondió HTTP ' + r.status);
}

async function velas(sym, tf, fetchFn) {
  const r = await fetchFn(`https://fapi.binance.com/fapi/v1/klines?symbol=${sym}&interval=${tf}&limit=200`);
  if (r.status === 451 || r.status === 403) throw new Error(`Binance bloquea esta ubicación (HTTP ${r.status})`);
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const d = await r.json();
  if (!Array.isArray(d)) throw new Error('respuesta inesperada');
  return d;
}

export async function correr({ cfg, state = {}, now = Date.now(), fetchFn = fetch, enviar }) {
  const trabajos = [];
  for (const sym of Object.keys(cfg.simbolos)) for (const tf of cfg.temporalidades) trabajos.push([sym, tf]);
  const alertas = [], errores = [];
  let idx = 0;
  async function obrero() {
    while (idx < trabajos.length) {
      const [sym, tf] = trabajos[idx++];
      try {
        const a = detectar(await velas(sym, tf, fetchFn), now, cfg);
        const key = sym + '|' + tf;
        if (a && state[key] !== a.cierre) alertas.push({ ...a, sym, tf, key });
      } catch (e) { errores.push(`${sym} ${tf}: ${e.message}`); }
    }
  }
  await Promise.all(Array.from({ length: 5 }, obrero));
  const enviadas = [];
  for (const a of alertas) {
    const nombre = cfg.simbolos[a.sym], tf = NOMBRE_TF[a.tf] || a.tf;
    a.titulo = `${nombre} ${a.tipo} (${tf})`;
    a.mensaje = `RSI ${a.rsi.toFixed(1)} en ${tf} · precio ${+a.precio.toPrecision(6)}`;
    try { await enviar(a); state[a.key] = a.cierre; enviadas.push(a); }
    catch (e) { errores.push('envío ' + a.titulo + ': ' + e.message); }
  }
  return { enviadas, errores, total: trabajos.length, state };
}

/* ---- ejecución desde la terminal ---- */
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const cfg = JSON.parse(fs.readFileSync(new URL('./config.json', import.meta.url), 'utf8'));
  const topic = process.env.NTFY_TOPIC;
  const stateFile = process.env.STATE_FILE || 'state.json';
  const enviar = topic ? a => enviarNtfy(topic, a) : async a => console.log('[sin NTFY_TOPIC, solo muestro]', a.titulo, '-', a.mensaje);
  if (process.argv.includes('--test')) {
    if (!topic) { console.error('Falta NTFY_TOPIC'); process.exit(1); }
    await enviarNtfy(topic, { tipo: 'prueba', titulo: 'Prueba de alertas RSI', mensaje: 'Si ves esto en tu teléfono, las notificaciones funcionan.' });
    console.log('Prueba enviada'); process.exit(0);
  }
  let state = {}; try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch {}
  const res = await correr({ cfg, state, enviar });
  fs.writeFileSync(stateFile, JSON.stringify(res.state));
  console.log(`Revisados ${res.total} · alertas enviadas ${res.enviadas.length} · errores ${res.errores.length}`);
  res.errores.forEach(e => console.log(' !', e));
  if (res.errores.length === res.total || res.errores.some(e => e.startsWith('envío'))) process.exit(1);
}
