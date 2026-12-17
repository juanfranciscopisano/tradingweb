// Series macro que el navegador no puede bajar directo (el BCRA no habilita CORS en sus planillas) o que no tienen
// historia pública. El Índice de Tipo de Cambio Real Multilateral (ITCRM) diario y los bilaterales con Brasil, Estados Unidos,
// China y la Zona Euro, de la planilla del ITCRM del BCRA (itcrm.json), los cierres del MSCI MERVAL
// (merval.json), la caución a 1 día (cauciones.json) y los tipos de cambio oficiales de la región (fx.json).
// Escribe en la raíz del repo.
//   node scripts/macro.mjs
import { readFile, writeFile } from "node:fs/promises";
import { inflateRawSync } from "node:zlib";
import { pathToFileURL } from "node:url";

// el BCRA mudó la página del ITCRM el 19/10/2026 y la planilla pasó a otra dirección; la vieja sigue respondiendo, pero con
// el archivo congelado al 16/10. Se prueban las dos y queda la que llega más lejos (la nueva, si empatan)
export const ITCRM_PAGINA = "https://www.bcra.gob.ar/indices-de-tipo-de-cambio-multilateral/";
export const ITCRM_URLS = [
  "https://www.bcra.gob.ar/archivos/Pdfs/PublicacionesEstadisticas/itcrm-serie.xlsx",
  "https://www.bcra.gob.ar/Pdfs/PublicacionesEstadisticas/ITCRMSerie.xlsx",
];
// columnas que se guardan: nombre en el archivo de salida y cómo se reconoce el encabezado de la planilla
export const ITCRM_COLS = [
  ["itcrm", /^itcrm$/i],
  ["brasil", /^(itcrb )?brasil$/i],          // en la planilla: "ITCRB Brasil" (bilateral)
  ["eeuu", /^(itcrb )?estados unidos$/i],
  ["china", /^(itcrb )?china$/i],
  ["euro", /^(itcrb )?zona euro$/i],
];

// ---- lector mínimo de .xlsx (un zip con XML adentro), sin dependencias
export function unzip(buf) {
  const files = {};
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 66000); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error("no es un zip");
  const n = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let k = 0; k < n; k++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("directorio del zip roto");
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20);
    const nlen = buf.readUInt16LE(p + 28), elen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32), off = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nlen);
    const start = off + 30 + buf.readUInt16LE(off + 26) + buf.readUInt16LE(off + 28), data = buf.subarray(start, start + csize);
    files[name] = method === 8 ? inflateRawSync(data) : method === 0 ? data : null;
    p += 46 + nlen + elen + clen;
  }
  return files;
}
const unesc = s => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, d) => String.fromCharCode(+d)).replace(/&amp;/g, "&");
const colIdx = ref => { let c = 0; for (const ch of ref.replace(/\d+$/, "")) c = c * 26 + ch.charCodeAt(0) - 64; return c - 1; };

// hojas del libro: { nombre: [[celdas de la fila 1], [fila 2], ...] } (texto o número; vacías = null)
export function readXlsx(buf) {
  const f = unzip(buf), txt = k => (f[k] ? f[k].toString("utf8") : "");
  const shared = [...txt("xl/sharedStrings.xml").matchAll(/<si>([\s\S]*?)<\/si>/g)].map(m => unesc([...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map(t => t[1]).join("")));
  const rels = Object.fromEntries([...txt("xl/_rels/workbook.xml.rels").matchAll(/<Relationship\b[^>]*>/g)].map(m => [m[0].match(/Id="([^"]+)"/)?.[1], m[0].match(/Target="([^"]+)"/)?.[1]]));
  const out = {};
  for (const m of txt("xl/workbook.xml").matchAll(/<sheet\b[^>]*>/g)) {
    const name = unesc(m[0].match(/name="([^"]*)"/)?.[1] || ""), rid = m[0].match(/r:id="([^"]+)"/)?.[1];
    let target = rels[rid] || ""; target = target.startsWith("/") ? target.slice(1) : "xl/" + target.replace(/^\.\//, "");
    const xml = txt(target); if (!xml) continue;
    const rows = [];
    for (const r of xml.matchAll(/<row\b[^>]*?(?:\/>|>([\s\S]*?)<\/row>)/g)) {
      const ri = +(r[0].match(/\br="(\d+)"/)?.[1] || rows.length + 1) - 1, row = [];
      for (const c of (r[1] || "").matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const ref = c[1].match(/\br="([A-Z]+\d+)"/)?.[1], t = c[1].match(/\bt="(\w+)"/)?.[1], body = c[2] || "";
        const v = body.match(/<v>([\s\S]*?)<\/v>/)?.[1];
        let val = null;
        if (t === "s" && v != null) val = shared[+v] ?? null;
        else if (t === "inlineStr") val = unesc([...body.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map(x => x[1]).join(""));
        else if (t === "str" && v != null) val = unesc(v);
        else if (v != null && v !== "") val = isFinite(+v) ? +v : unesc(v);
        if (ref) row[colIdx(ref)] = val;
      }
      rows[ri] = row;
    }
    out[name] = Array.from(rows, r => r || []);
  }
  return out;
}

// fecha de Excel (número de serie) o texto dd/mm/aaaa a ISO
export function toISO(v) {
  if (typeof v === "number" && v > 20000 && v < 80000) return new Date(Date.UTC(1899, 11, 30) + Math.round(v) * 86400000).toISOString().slice(0, 10);
  const m = typeof v === "string" && v.trim().match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  return m ? `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}` : null;
}

// la hoja diaria: la que tiene una fila de encabezados con "ITCRM" y más filas con fecha debajo
export function parseItcrm(sheets) {
  let best = null;
  for (const [name, rows] of Object.entries(sheets)) {
    const h = rows.slice(0, 40).findIndex(r => r.some(c => typeof c === "string" && /^itcrm$/i.test(c.trim())));
    if (h < 0) continue;
    // los bilaterales pueden estar en la misma fila o en la de al lado (encabezado en dos filas)
    const clean = r => (r || []).map(c => (typeof c === "string" ? c.trim().replace(/\s+/g, " ") : ""));
    const heads = [rows[h], rows[h + 1], rows[h - 1]].map(clean);
    const idx = ITCRM_COLS.map(([, re]) => { for (const hd of heads) { const i = hd.findIndex(c => re.test(c)); if (i >= 0) return i; } return -1; });
    const head = heads[0];
    if (idx[0] < 0) continue;
    let dc = -1;   // columna de fechas: la primera con fechas en las filas de abajo
    for (let c = 0; c < head.length && dc < 0; c++) if (rows.slice(h + 1, h + 30).filter(r => toISO(r[c])).length >= 10) dc = c;
    if (dc < 0) continue;
    const data = [];
    for (const r of rows.slice(h + 1)) {
      const d = toISO(r[dc]), v = r[idx[0]];
      if (!d || typeof v !== "number" || !(v > 0)) continue;
      data.push([d, ...idx.map(i => (i >= 0 && typeof r[i] === "number" && r[i] > 0 ? +r[i].toFixed(2) : null))]);
    }
    // si hay dos hojas (diaria y promedio mensual), la de más filas
    if (data.length > (best?.data.length || 0)) best = { sheet: name, data, encabezado: [rows[h - 1], rows[h], rows[h + 1]].map(r => (r || []).slice(0, 40)) };
  }
  if (!best || best.data.length < 100) throw new Error("no encontré la serie diaria del ITCRM en la planilla (hojas: " + Object.keys(sheets).join(", ") + ")");
  best.data.sort((a, b) => a[0].localeCompare(b[0]));
  return best;
}

// baja las planillas de ITCRM_URLS y se queda con la que tiene el último dato más nuevo; avisa si igual quedó vieja
export async function bajarItcrm({ fetchImpl = fetch, log = console.log, now = new Date() } = {}) {
  let best = null; const errores = [];
  const ult = p => p.data[p.data.length - 1][0];
  for (const url of ITCRM_URLS) {
    try {
      const r = await fetchImpl(url, { headers: { "User-Agent": "Mozilla/5.0 (tradingweb; serie ITCRM)" }, signal: AbortSignal.timeout(90000) });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const p = parseItcrm(readXlsx(Buffer.from(await r.arrayBuffer())));
      log(`ITCRM: ${url} llega al ${ult(p)}`);
      if (!best || ult(p) > ult(best)) best = { ...p, url };
    } catch (e) { errores.push(`${url}: ${e.message || e}`); log(`ITCRM: ${url}: ${e.message || e}`); }
  }
  if (!best) throw new Error("BCRA ITCRM: " + errores.join("; "));
  const dias = Math.round((now - Date.parse(ult(best) + "T12:00:00Z")) / 864e5);
  // el BCRA publica con pocos días de demora: más de 10 es que la planilla dejó de actualizarse o cambió de lugar
  if (dias > 10) log(`::warning::el ITCRM del BCRA termina el ${ult(best)} (hace ${dias} días); revisar la dirección de la planilla en ${ITCRM_PAGINA}`);
  return best;
}

// MSCI MERVAL: desde el 19/10/2026 MSCI calcula el Merval (S&P lo calculó hasta el 16/10) y no hay historia pública
// del índice nuevo. Se guarda el cierre de cada día de los datos abiertos de BYMA: a la noche, el precio del día; y el
// cierre anterior si falta (sirve para la primera corrida y si un día no corrió).
export const BYMA_INDEX_URL = "https://open.bymadata.com.ar/vanoms-be-core/rest/api/bymadata/free/index-price";
const prevWeekday = d => { const t = new Date(d + "T12:00:00Z"); do t.setUTCDate(t.getUTCDate() - 1); while (t.getUTCDay() % 6 === 0); return t.toISOString().slice(0, 10); };
// fecha y hora de Buenos Aires (UTC−3, sin horario de verano). Las corridas programadas de GitHub llegan con horas de
// atraso, a veces pasada la medianoche UTC: qué rueda cerró se decide con la hora de acá, no con la UTC
export function horaBA(now) {
  const t = new Date(now.getTime() - 3 * 3600000);
  return { fecha: t.toISOString().slice(0, 10), min: t.getUTCHours() * 60 + t.getUTCMinutes(), hhmm: t.toISOString().slice(11, 16) };
}
const CIERRE_BA = 17 * 60;   // 17 hs de Buenos Aires: cerró la rueda del día
// aviso en el resumen de la corrida de GitHub Actions (y una línea común en el log)
const aviso = (log, msg) => log((process.env.GITHUB_ACTIONS ? "::warning::" : "") + msg);
// días hábiles (de lunes a viernes, sin feriados) entre a, excluido, y b, incluido
const habilesEntre = (a, b) => { let n = 0; for (let d = b; d > a; d = prevWeekday(d)) n++; return n; };
export function addMsci(hist, m, now = new Date()) {
  const rows = new Map(hist);
  if (!(m && m.date && m.price > 0)) return [...rows].sort((a, b) => a[0].localeCompare(b[0]));
  const last = [...rows.keys()].sort().pop() || "";
  const pd = prevWeekday(m.date), lastV = last ? rows.get(last) : null;
  // cierre anterior: solo si falta ese día y no repite el último guardado (si el día hábil anterior fue feriado, es el mismo)
  if (m.previousClosingPrice > 0 && !rows.has(pd) && pd > last && m.previousClosingPrice !== lastV) rows.set(pd, +m.previousClosingPrice.toFixed(2));
  // el del día: después de las 17 de Buenos Aires, o una corrida atrasada que ya cae en otro día (m.date es la fecha de la rueda)
  const { fecha: hoy, min } = horaBA(now);
  if ((m.date === hoy && min >= CIERRE_BA) || m.date < hoy) rows.set(m.date, +m.price.toFixed(2));
  return [...rows].sort((a, b) => a[0].localeCompare(b[0]));
}
// La serie diaria del MSCI MERVAL que BYMA usa en el gráfico de su página (cierre de cada rueda): completa los días que
// faltan, corrige los que difieren y saca los que no son ruedas (dentro del tramo que cubre BYMA). Así una corrida que no
// entró a tiempo se recupera sola
export const BYMA_INDEX_HIST_URL = "https://open.bymadata.com.ar/vanoms-be-core/rest/api/bymadata/free/chart/index-historical-series/history";
export function msciConHistoria(rows, h, log = () => {}) {
  if (!h || h.s !== "ok" || !Array.isArray(h.t) || !h.t.length) return rows;
  const byma = new Map(h.t.map((t, i) => [new Date(t * 1000 - 3 * 3600000).toISOString().slice(0, 10), h.c[i]]).filter(([d, c]) => /^\d{4}-\d{2}-\d{2}$/.test(d) && c > 0));
  if (!byma.size) return rows;
  const desde = [...byma.keys()].sort()[0], hasta = [...byma.keys()].sort().pop();
  const m = new Map(rows), nuevos = [], cambiados = [], sacados = [];
  for (const [d, c] of byma) { const v = +c.toFixed(2); if (!m.has(d)) nuevos.push(d); else if (Math.abs(m.get(d) - v) > 0.005) cambiados.push(`${d} ${m.get(d)}→${v}`); m.set(d, v); }
  for (const d of [...m.keys()]) if (d >= desde && d <= hasta && !byma.has(d)) { sacados.push(d); m.delete(d); }
  if (nuevos.length || cambiados.length || sacados.length) log(`MSCI MERVAL con la serie de BYMA (${desde} a ${hasta}): ` + [nuevos.length && "completados " + nuevos.join(", "), cambiados.length && "corregidos " + cambiados.join(", "), sacados.length && "sacados (no hubo rueda) " + sacados.join(", ")].filter(Boolean).join("; "));
  return [...m].sort((a, b) => a[0].localeCompare(b[0]));
}
async function msciMerval({ fetchImpl, root, log, now }) {
  const r = await fetchImpl(BYMA_INDEX_URL, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  if (!r.ok) throw new Error("BYMA índices HTTP " + r.status);
  const j = await r.json(), m = (j.data || j).find?.(x => x.symbol === "MMSCI");
  let prev = { msci: [] };
  try { prev = JSON.parse(await readFile(new URL("merval.json", root), "utf8")); } catch (e) { /* primera vez */ }
  let msci = addMsci(prev.msci || [], m, now);
  try {
    const desde = Math.floor(now.getTime() / 1000) - 45 * 86400, hasta = Math.floor(now.getTime() / 1000) + 86400;
    const rh = await fetchImpl(`${BYMA_INDEX_HIST_URL}?symbol=MMSCI&resolution=D&from=${desde}&to=${hasta}`);
    if (!rh.ok) throw new Error("HTTP " + rh.status);
    msci = msciConHistoria(msci, await rh.json(), log);
  } catch (e) { log("MSCI MERVAL, serie histórica de BYMA: " + e.message); }
  await writeFile(new URL("merval.json", root), JSON.stringify({ asOf: now.toISOString(), src: "BYMA, datos abiertos (MSCI MERVAL)", desde: "2026-10-16", nota: prev.nota, msci }));
  log(`merval.json: ${msci.length} cierres del MSCI MERVAL` + (msci.length ? `, último ${msci[msci.length - 1].join(" ")}` : ""));
}

// Caución a 1 día: BYMA no publica la historia. A la noche se guarda la más corta del día (1 día, o 3 un viernes) con su
// promedio ponderado y el monto operado: cauciones.json, c1 = [[fecha, días, TNA promedio ponderada %, monto en millones]].
export const BYMA_CAU_URL = "https://open.bymadata.com.ar/vanoms-be-core/rest/api/bymadata/free/cauciones";
// La rueda de una caución: el vencimiento menos los días corridos al vencimiento (la respuesta no trae la fecha de la
// rueda, pero sí las dos cosas). null si falta alguna
export function ruedaCaucion(c) {
  if (!c || !/^\d{4}-\d{2}-\d{2}$/.test(c.maturityDate || "") || !(c.daysToMaturity > 0)) return null;
  const t = new Date(c.maturityDate + "T12:00:00Z"); t.setUTCDate(t.getUTCDate() - c.daysToMaturity);
  return t.toISOString().slice(0, 10);
}
// Qué fecha guardar, con la hora de Buenos Aires. Después de las 17: la de hoy, salvo que la respuesta diga que es otra
// rueda (un feriado, en que BYMA sigue mostrando la anterior). Antes de las 17: la de la rueda que trae la respuesta, si ya
// cerró (una corrida atrasada que cae a la madrugada); durante la rueda, o si la respuesta no la trae, nada.
// Devuelve { fecha } o { motivo } con por qué no se guarda
export function fechaCaucion(c, now) {
  const { fecha: hoy, min, hhmm } = horaBA(now), r = ruedaCaucion(c);
  if (min >= CIERRE_BA) return { fecha: r && r !== hoy && r < hoy ? r : hoy };
  if (!r) return { motivo: `son las ${hhmm} de Buenos Aires (antes del cierre) y la respuesta de BYMA no trae la fecha de la rueda` };
  if (r >= hoy) return { motivo: `la rueda del ${r} todavía no cerró (son las ${hhmm} de Buenos Aires)` };
  if (habilesEntre(r, hoy) > 5) return { motivo: `la respuesta de BYMA es de la rueda del ${r}, de hace más de una semana` };
  return { fecha: r };
}
export function addCaucion(hist, list, now = new Date(), log = () => {}) {
  const rows = new Map(hist.map(r => [r[0], r]));
  const fin = () => [...rows.values()].sort((a, b) => a[0].localeCompare(b[0]));
  const { fecha: hoy, min } = horaBA(now);
  const ultimo = [...rows.keys()].sort().pop() || "";
  // la rueda que ya debería estar guardada: la de hoy después del cierre, si no la del día hábil anterior
  const debida = min >= CIERRE_BA ? hoy : prevWeekday(hoy);
  const saltea = motivo => {
    const msg = `cauciones: no se guarda: ${motivo}. Último día guardado: ${ultimo || "ninguno"}`;
    if (ultimo && habilesEntre(ultimo, debida) >= 2) aviso(log, msg + ` (faltan ${habilesEntre(ultimo, debida)} días hábiles hasta el ${debida}, contando feriados)`);
    else log(msg);
    return fin();
  };
  const c = (list || []).filter(x => x.denominationCcy === "ARS" && x.daysToMaturity > 0 && x.vwap > 0 && x.volumeAmount > 0).sort((a, b) => a.daysToMaturity - b.daysToMaturity)[0];
  if (!c) return saltea("BYMA no trajo cauciones en pesos con operaciones");
  const f = fechaCaucion(c, now);
  if (!f.fecha) return saltea(f.motivo);
  // fuera de horario no se pisa un día que ya estaba (lo guardó una corrida de la noche)
  if (min < CIERRE_BA && rows.has(f.fecha)) { log(`cauciones: el ${f.fecha} ya estaba guardado`); return fin(); }
  const fila = [f.fecha, c.daysToMaturity, +(c.vwap * 100).toFixed(2), Math.round(c.volumeAmount / 1e6)];
  if (ultimo && ultimo < f.fecha && habilesEntre(ultimo, f.fecha) >= 2) aviso(log, `cauciones: entre el ${ultimo} y el ${f.fecha} faltan ${habilesEntre(ultimo, f.fecha) - 1} días hábiles (contando feriados): BYMA no publica la historia, no se pueden recuperar de ahí`);
  rows.set(f.fecha, fila);
  log(`cauciones: guardada la rueda del ${f.fecha} (${fila[1]} días, ${fila[2]}%)` + (f.fecha !== hoy ? `, con la fecha de la respuesta de BYMA (son las ${horaBA(now).hhmm} del ${hoy} en Buenos Aires)` : ""));
  return fin();
}
export function conCaucionesManuales(c1, filas, log = () => {}) {
  const m = new Map(c1.map(r => [r[0], r])), manual = [], nuevos = [];
  for (const f of filas || []) {
    if (!Array.isArray(f) || !/^\d{4}-\d{2}-\d{2}$/.test(f[0]) || !(f[1] > 0) || !(f[2] > 0 && f[2] < 300)) continue;
    const r = m.get(f[0]);
    if (r && r[3] != null) continue;   // lo de BYMA manda
    if (!r) nuevos.push(f[0]);
    m.set(f[0], [f[0], f[1], +(+f[2]).toFixed(2), null]); manual.push(f[0]);
  }
  if (nuevos.length) log(`cauciones: ${nuevos.length} días de cauciones_manual.json (${nuevos.join(", ")})`);
  return { c1: [...m.values()].sort((a, b) => a[0].localeCompare(b[0])), manual: manual.sort() };
}
async function caucion({ fetchImpl, root, log, now }) {
  const r = await fetchImpl(BYMA_CAU_URL, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ excludeZeroPxAndQty: true, T2: true, T1: true, T0: true }) });
  if (!r.ok) throw new Error("BYMA cauciones HTTP " + r.status);
  const j = await r.json();
  let prev = { c1: [] };
  try { prev = JSON.parse(await readFile(new URL("cauciones.json", root), "utf8")); } catch (e) { /* primera vez */ }
  let c1 = addCaucion(prev.c1 || [], Array.isArray(j) ? j : j.data || [], now, log);
  // días cargados a mano (cauciones_manual.json): solo los que no tiene la serie, sin monto
  let manual = [];
  try {
    const man = JSON.parse(await readFile(new URL("cauciones_manual.json", root), "utf8"));
    ({ c1, manual } = conCaucionesManuales(c1, man.filas, log));
  } catch (e) { if (e.code !== "ENOENT") log("cauciones_manual.json: " + e.message); }
  await writeFile(new URL("cauciones.json", root), JSON.stringify({ asOf: now.toISOString(), src: prev.src || "BYMA, datos abiertos (cauciones en pesos)", cols: ["fecha", "dias", "tna_vwap", "monto_millones"], manual, c1 }));
  log(`cauciones.json: ${c1.length} días` + (c1.length ? `, último ${c1[c1.length - 1].join(" ")}` : ""));
}

// Bonos (pestaña Bonos): el cierre de cada día de los bonos del Tesoro, para la columna "Ayer" cuando BYMA no contesta y
// la página va con data912, que no da el cierre anterior. Fuente: BYMA, 24 hs (el cierre del día, si no el último operado
// y si no operó, el cierre anterior); si BYMA no contesta, data912 (el último operado, y el cierre anterior sale de la
// variación del día, redondeada a dos decimales: hasta 1 bip de diferencia, y queda marcado como estimado).
// bonos.json: { dias: { fecha: { fuente, px: { ticker: precio } } } }, los últimos 15 días.
export const BONOS_RE = /^([ST]\d{2}[EFMAYJLGSOND]\d|TT[EFMAYJLGSOND]\d{2}|TXM[EFMAYJLGSOND]\d|TMV[EFMAYJLGSOND]\d|D\d{2}[EFMAYJLGSOND]\d|TZV\d{2}|TZV[EFMAYJLGSOND]\d|TM[EFMAYJLGSOND]\d{2}|M\d{2}[EFMAYJLGSOND]\d|TX\d{2}|TZX\d{2}|TZX[EFMAYJLGSOND]\d|X\d{2}[EFMAYJLGSOND]\d|DICP|PARP|CUAP|DIP0|PAP0|TY\d{2}P|TO\d{2}|PR\d{2}|TB\d{2}P?|TD\d{2}|BPO([A-D]\d|\d{2})|BP[A-D]\d[CD]|(A[ELNO]\d{2}|GD\d{2}|PAY0)[CD]?)$/;
const BYMA_FREE = "https://open.bymadata.com.ar/vanoms-be-core/rest/api/bymadata/free/";
// qué rueda cerró según la hora de Buenos Aires: después de las 17:05, la del día; antes de las 11, la del día hábil
// anterior (una corrida demorada pasada la medianoche); durante la rueda, ninguna (solo el cierre anterior)
export function ruedaBonos(now) {
  const art = new Date(now.getTime() - 3 * 3600000), d = art.toISOString().slice(0, 10), hm = art.getUTCHours() * 60 + art.getUTCMinutes(), dow = art.getUTCDay();
  if (dow === 0 || dow === 6) { const c = prevWeekday(d); return { cierre: c, anterior: prevWeekday(c) }; }
  if (hm >= 17 * 60 + 5) return { cierre: d, anterior: prevWeekday(d) };
  if (hm < 11 * 60) { const c = prevWeekday(d); return { cierre: c, anterior: prevWeekday(c) }; }
  return { cierre: null, anterior: prevWeekday(d) };
}
export function preciosBonos(filas, fuente) {
  const hoy = {}, ant = {};
  for (const x of filas || []) {
    const s = String(x.symbol || "").trim(); if (!BONOS_RE.test(s)) continue;
    if (fuente === "byma") {
      if (String(x.settlementType) !== "2") continue;
      const h = x.closingPrice > 0 ? x.closingPrice : x.trade > 0 ? x.trade : x.previousClosingPrice > 0 ? x.previousClosingPrice : null;
      if (h) hoy[s] = h; if (x.previousClosingPrice > 0) ant[s] = x.previousClosingPrice;
    } else if (x.c > 0) {
      hoy[s] = x.c; if (isFinite(x.pct_change) && x.pct_change > -100) ant[s] = +(x.c / (1 + x.pct_change / 100)).toPrecision(8);
    }
  }
  return { hoy, ant };
}
export function addBonos(dias, { fuente, hoy, ant }, now = new Date()) {
  const out = { ...(dias || {}) }, { cierre, anterior } = ruedaBonos(now), est = fuente === "data912";
  if (cierre && Object.keys(hoy).length) out[cierre] = { fuente: est ? "data912" : "BYMA (24 hs)", px: hoy };
  if (anterior && Object.keys(ant).length && !out[anterior]) out[anterior] = { fuente: est ? "data912, estimado con la variación del día" : "BYMA (24 hs)", px: ant };
  return Object.fromEntries(Object.entries(out).sort((a, b) => a[0].localeCompare(b[0])).slice(-15));
}
async function bonos({ fetchImpl, root, log, now }) {
  let filas = [], fuente = "byma";
  try {
    for (const panel of ["public-bonds", "lebacs"]) for (let pg = 1; pg <= 10; pg++) {
      const r = await fetchImpl(BYMA_FREE + panel, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ excludeZeroPxAndQty: false, T2: true, T1: true, T0: true, page_number: pg }), signal: AbortSignal.timeout(20000) });
      if (!r.ok) throw new Error(panel + " HTTP " + r.status);
      const j = await r.json(), d = Array.isArray(j) ? j : j.data || [];
      filas.push(...d); if (!d.length || pg >= (j?.content?.page_count ?? 1)) break;
    }
    if (!filas.length) throw new Error("sin especies");
  } catch (e) {
    log("bonos: BYMA no contestó (" + e.message + "), van los de data912");
    fuente = "data912";
    filas = (await Promise.all(["arg_bonds", "arg_notes"].map(x => fetchImpl("https://data912.com/live/" + x, { signal: AbortSignal.timeout(20000) })
      .then(r => { if (!r.ok) throw new Error("data912 " + x + " HTTP " + r.status); return r.json(); })))).flat();
  }
  const p = preciosBonos(filas, fuente);
  let prev = { dias: {} };
  try { prev = JSON.parse(await readFile(new URL("bonos.json", root), "utf8")); } catch (e) { /* primera vez */ }
  const dias = addBonos(prev.dias, { fuente, ...p }, now);
  await writeFile(new URL("bonos.json", root), JSON.stringify({ asOf: now.toISOString(), src: "BYMA, datos abiertos (24 hs); si no contesta, data912", dias }));
  const f = Object.keys(dias);
  log(`bonos.json: ${f.length} días (${f[0]} a ${f.at(-1)}), ${Object.keys(p.hoy).length} especies de ${fuente}`);
}

// Monedas de la región con las fuentes oficiales (el FX de Yahoo para emergentes tiene datos malos: CLP=X marcó 959,6 el
// 26/10/2026 con el observado en 990,35; PEN=X alterna entre dos niveles 3% separados día por medio):
//   real: PTAX venta del Banco Central do Brasil (SGS, serie 1)
//   peso chileno: dólar observado del Banco Central de Chile (vía mindicador.cl)
//   sol: tipo de cambio interbancario venta del BCRP (PD04638PD)
//   peso mexicano: tipo de referencia del BCE (USD/MXN cruzado, vía Frankfurter); el FIX de Banxico pide token
//   índices del dólar de la Reserva Federal (H.10), vía FRED: el amplio y el de monedas emergentes
// fx.json: { brl|clp|pen|mxn|cny|dtw|eme: [[fecha, valor]] }, 5 años. Si una fuente no responde se queda lo que había.
const FX_MESES = { Ene: 1, Feb: 2, Mar: 3, Abr: 4, May: 5, Jun: 6, Jul: 7, Ago: 8, Set: 9, Sep: 9, Oct: 10, Nov: 11, Dic: 12 };
// una serie diaria de FRED, sin clave
const fredFx = id => async (f, d0) => parseFredCsv(await f(`https://fred.stlouisfed.org/graph/fredgraph.csv?id=${id}&cosd=${d0}`, { texto: true }));
export const FX_FUENTES = {
  brl: { src: "Banco Central do Brasil (PTAX)", get: async (f, d0, d1) => {
    const ddmm = d => d.slice(8, 10) + "/" + d.slice(5, 7) + "/" + d.slice(0, 4);
    const j = await f(`https://api.bcb.gov.br/dados/serie/bcdata.sgs.1/dados?formato=json&dataInicial=${ddmm(d0)}&dataFinal=${ddmm(d1)}`);
    return j.map(x => { const [dd, mm, yy] = x.data.split("/"); return [`${yy}-${mm}-${dd}`, +x.valor]; });
  } },
  // dólar observado: con clave de la CMF (secreto CMF_KEY), todo; sin clave, el último mes de mindicador.cl, que se va
  // acumulando (para atrás, la página completa con Yahoo sin saltos)
  clp: { src: "Banco Central de Chile (dólar observado)", get: async (f, d0, d1) => {
    const out = [], key = process.env.CMF_KEY;
    for (let y = +d0.slice(0, 4); y <= +d1.slice(0, 4); y++) {
      if (key) {
        const j = await f(`https://api.cmfchile.cl/api-sbifv3/recursos_api/dolar/${y}?apikey=${encodeURIComponent(key)}&formato=json`);
        for (const x of j.Dolares || []) out.push([x.Fecha, +String(x.Valor).replace(/\./g, "").replace(",", ".")]);
      } else {
        // sin clave: el último mes de mindicador.cl (el endpoint por año no responde); se acumula día a día en fx.json
        const j = await f("https://mindicador.cl/api/dolar");
        for (const x of j.serie || []) out.push([new Date(Date.parse(x.fecha) + 3 * 3600000).toISOString().slice(0, 10), +x.valor]);
        break;
      }
    }
    return out.filter(x => x[1] > 0);
  } },
  pen: { src: "Banco Central de Reserva del Perú (interbancario venta)", get: async (f, d0, d1) => {
    const j = await f(`https://estadisticas.bcrp.gob.pe/estadisticas/series/api/PD04638PD/json/${d0}/${d1}`);
    return (j.periods || []).map(p => { const m = p.name.match(/^(\d{1,2})\.(\w{3})\.(\d{2})$/), v = +p.values?.[0]; return m && FX_MESES[m[2]] && isFinite(v) && v > 0 ? [`20${m[3]}-${String(FX_MESES[m[2]]).padStart(2, "0")}-${m[1].padStart(2, "0")}`, v] : null; }).filter(Boolean);
  } },
  mxn: { src: "Banco Central Europeo (referencia, vía Frankfurter)", get: async (f, d0, d1) => {
    const j = await f(`https://api.frankfurter.dev/v1/${d0}..${d1}?from=USD&to=MXN`);
    return Object.entries(j.rates || {}).map(([d, r]) => [d, +r.MXN]).filter(x => x[1] > 0);
  } },
  // índices del dólar de la Reserva Federal (H.10), ponderados por el comercio con EE.UU.: el amplio, contra 26 monedas
  // (en 2026, el euro 21%, el peso mexicano 15%, el dólar canadiense 13% y el yuan 11%), y el de emergentes, contra 19
  // (el peso mexicano 29% y el yuan 21%). La Fed los publica los lunes con los datos diarios hasta el viernes anterior, y
  // al revisar las ponderaciones (una vez por año) cambia la historia: se bajan enteros cada vez
  dtw: { src: "Reserva Federal (índice H.10, vía FRED)", entero: true, get: fredFx("DTWEXBGS") },
  eme: { src: "Reserva Federal (índice H.10, vía FRED)", entero: true, get: fredFx("DTWEXEMEGS") },
  // yuan: para pasar a dólares el swap con China en las reservas netas
  cny: { src: "Banco Central Europeo (referencia, vía Frankfurter)", get: async (f, d0, d1) => {
    const j = await f(`https://api.frankfurter.dev/v1/${d0}..${d1}?from=USD&to=CNY`);
    return Object.entries(j.rates || {}).map(([d, r]) => [d, +r.CNY]).filter(x => x[1] > 0);
  } },
};
export function mergeFx(prev, nuevo) {
  const m = new Map(prev || []); for (const [d, v] of nuevo || []) if (v > 0) m.set(d, +(+v).toFixed(4));
  return [...m].sort((a, b) => a[0].localeCompare(b[0]));
}
export async function fxLatam({ fetchImpl, root, log, now }) {
  let prev = {};
  try { prev = JSON.parse(await readFile(new URL("fx.json", root), "utf8")); } catch (e) { /* primera vez */ }
  const d1 = now.toISOString().slice(0, 10), d0 = new Date(now.getTime() - 5.3 * 365.25 * 86400000).toISOString().slice(0, 10);
  // hasta 3 intentos de 30 segundos (mindicador a veces tarda)
  const f = async (u, { texto = false } = {}) => {
    let err;
    for (let k = 0; k < 3; k++) {
      try {
        const r = await fetchImpl(u, { headers: { "User-Agent": "Mozilla/5.0 (tradingweb; tipos de cambio)", Accept: texto ? "text/csv, */*" : "application/json" }, signal: AbortSignal.timeout(30000) });
        if (!r.ok) throw new Error(u.split("/")[2] + " HTTP " + r.status);
        return texto ? await r.text() : await r.json();
      } catch (e) { err = e; await new Promise(res => setTimeout(res, 2000 * (k + 1))); }
    }
    throw err;
  };
  const out = { asOf: now.toISOString(), src: {}, errores: {} };
  for (const [k, F] of Object.entries(FX_FUENTES)) {
    // con historia guardada alcanza con los últimos 40 días (salvo las que se bajan enteras, porque se revisan)
    const desde = !F.entero && (prev[k] || []).length > 200 ? new Date(now.getTime() - 40 * 86400000).toISOString().slice(0, 10) : d0;
    try {
      const nuevo = await F.get(f, desde, d1);
      if (F.entero && nuevo.length < 100) throw new Error("devolvió " + nuevo.length + " datos");
      out[k] = mergeFx(F.entero ? [] : prev[k], nuevo); out.src[k] = F.src;
    }
    catch (e) { out[k] = prev[k] || []; out.src[k] = prev.src?.[k] || F.src; out.errores[k] = String(e.message || e).slice(0, 200); log(`fx ${k}: ${e.message} (queda lo que había)`); }
    log(`fx ${k}: ${out[k].length} días` + (out[k].length ? `, último ${out[k][out[k].length - 1].join(" ")}` : ""));
  }
  try { await estimarFed({ f, out, now, log }); }
  catch (e) { out.errores.est = String(e.message || e).slice(0, 200); log(`índices de la Fed, estimado: ${e.message}`); }
  await writeFile(new URL("fx.json", root), JSON.stringify(out));
}

// ---- Los índices del dólar de la Fed entre su publicación (los lunes, con los datos hasta el viernes) y hoy: se estiran
// con los tipos de cambio de referencia del BCE (vía Frankfurter) y el dólar observado de Chile, con las ponderaciones de
// la Fed. El índice es una media geométrica ponderada de los tipos de cambio (moneda por dólar): su variación es el
// producto de la de cada moneda elevada a su ponderación. Lo que el BCE no cubre (el dólar taiwanés, el dong, los pesos
// colombiano y argentino y el rublo) se supone que se movió como el resto; el riyal está fijo al dólar y entra sin cambio.
// Ponderaciones de 2026 (federalreserve.gov/releases/h10/weights); la Fed las revisa una vez por año
export const FED_PESOS = { EUR: 21.007, MXN: 14.801, CAD: 12.769, CNY: 10.891, GBP: 5.246, JPY: 5.182, KRW: 3.621, INR: 3.351, TWD: 2.983, CHF: 2.975, VND: 2.614, SGD: 2.212, BRL: 1.889, MYR: 1.439, AUD: 1.436, THB: 1.426, HKD: 1.070, ILS: 0.874, CLP: 0.691, IDR: 0.688, COP: 0.664, SEK: 0.624, PHP: 0.621, SAR: 0.462, ARS: 0.377, RUB: 0.087 };
export const FED_AFE = ["EUR", "CAD", "JPY", "GBP", "CHF", "AUD", "SEK"];
export const FED_MONEDAS = { dtw: Object.keys(FED_PESOS), eme: Object.keys(FED_PESOS).filter(m => !FED_AFE.includes(m)) };
const BCE_MONEDAS = ["EUR", "MXN", "CAD", "CNY", "GBP", "JPY", "KRW", "INR", "CHF", "SGD", "BRL", "MYR", "AUD", "THB", "HKD", "ILS", "IDR", "SEK", "PHP"];
const FED_FIJAS = ["SAR"];
const ultimoHasta = (arr, d) => { for (let i = arr.length - 1; i >= 0; i--) if (arr[i][0] <= d) return arr[i][1]; return null; };
// el índice en la fecha d estimado desde el dato publicado t0 = [fecha, valor]; tc: { MON: [[fecha, moneda por dólar]] }
export function estimarDesde(t0, d, tc, monedas) {
  let lg = 0, pc = 0;
  for (const m of monedas) {
    if (FED_FIJAS.includes(m)) { pc += FED_PESOS[m]; continue; }
    const a = tc[m] && ultimoHasta(tc[m], t0[0]), b = tc[m] && ultimoHasta(tc[m], d);
    if (!(a > 0 && b > 0)) continue;
    lg += FED_PESOS[m] * Math.log(b / a); pc += FED_PESOS[m];
  }
  return pc ? { v: t0[1] * Math.exp(lg / pc), cob: pc / monedas.reduce((x, m) => x + FED_PESOS[m], 0) } : null;
}
// los días del BCE después del último dato publicado
export function estirarFed(oficial, tc, monedas) {
  const t0 = oficial[oficial.length - 1]; if (!t0) return { serie: [], cob: 0 };
  let cob = 0;
  const serie = (tc.EUR || []).map(x => x[0]).filter(d => d > t0[0]).map(d => { const e = estimarDesde(t0, d, tc, monedas); if (!e) return null; cob = e.cob; return [d, +e.v.toFixed(4)]; }).filter(Boolean);
  return { serie, cob };
}
// contra lo que después publicó la Fed: cada día publicado desde "desde", estimado desde el dato de 1 a 5 días antes; y lo
// que daría dejar el último dato quieto, para comparar
export function errorEstimado(oficial, tc, monedas, desde) {
  const por = {};
  for (let i = 1; i < oficial.length; i++) {
    if (oficial[i][0] < desde) continue;
    for (let k = 1; k <= 5 && i - k >= 0; k++) {
      const t0 = oficial[i - k]; if (t0[0] < desde) continue;
      const e = estimarDesde(t0, oficial[i][0], tc, monedas); if (!e) continue;
      (por[k] ||= []).push([Math.abs(e.v / oficial[i][1] - 1) * 1e4, Math.abs(t0[1] / oficial[i][1] - 1) * 1e4]);
    }
  }
  const out = {};
  for (const [k, xs] of Object.entries(por)) out[k] = { n: xs.length, bips: +(xs.reduce((a, x) => a + x[0], 0) / xs.length).toFixed(1), max: +Math.max(...xs.map(x => x[0])).toFixed(1), quieto: +(xs.reduce((a, x) => a + x[1], 0) / xs.length).toFixed(1) };
  return out;
}
async function estimarFed({ f, out, now, log }) {
  const d1 = now.toISOString().slice(0, 10), d0 = new Date(now.getTime() - 200 * 86400000).toISOString().slice(0, 10);
  const j = await f(`https://api.frankfurter.dev/v1/${d0}..${d1}?from=USD&to=${BCE_MONEDAS.join(",")}`);
  const tc = {};
  for (const [d, r] of Object.entries(j.rates || {}).sort((a, b) => a[0].localeCompare(b[0]))) for (const [m, v] of Object.entries(r)) if (v > 0) (tc[m] ||= []).push([d, +v]);
  if (out.clp?.length) tc.CLP = out.clp;
  if (!tc.EUR?.length) throw new Error("el BCE no devolvió tipos de cambio");
  out.est = {}; out.estCob = {}; out.estErr = {};
  const desdeErr = new Date(Date.parse(d0) + 10 * 86400000).toISOString().slice(0, 10);
  for (const [k, monedas] of Object.entries(FED_MONEDAS)) {
    const of = out[k] || []; if (!of.length) continue;
    const { serie, cob } = estirarFed(of, tc, monedas);
    out.est[k] = serie; out.estCob[k] = +cob.toFixed(3);
    const err = out.estErr[k] = errorEstimado(of, tc, monedas, desdeErr);
    const r = n => err[n] ? `a ${n} día${n > 1 ? "s" : ""} ${err[n].bips} bips (máx. ${err[n].max}; sin estimar, ${err[n].quieto})` : "";
    log(`${k}: estimado ${serie.length} días desde ${of[of.length - 1][0]} (cubre ${Math.round(cob * 100)}% del índice); contra la Fed desde ${desdeErr}: ${[1, 3, 5].map(r).filter(Boolean).join("; ")}`);
  }
}

// ---- Tasas de EE.UU. descompuestas (tasas_usa.json), de FRED sin clave:
// - Kim y Wright (Reserva Federal): rendimiento cupón cero ajustado (THREEFYn) y term premium (THREEFYTPn) a 1-10 años;
//   la tasa corta esperada es la diferencia.
// - TIPS: rendimiento real a plazo constante (DFIIn) y nominal (DGSn) a 5-30 años; la inflación implícita es la diferencia.
// Se guarda el último dato de cada mes desde 2006 y los diarios del último año.
export const TASAS_USA = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].flatMap(n => ["THREEFY" + n, "THREEFYTP" + n]).concat([5, 7, 10, 20, 30].flatMap(n => ["DFII" + n, "DGS" + n]));
// curva real de la Reserva Federal (Gürkaynak, Sack y Wright): rendimiento par real (TIPSPYnn) e inflación implícita par
// (BKEVENPYnn) de 2 a 20 años; el Tesoro publica la real a plazo constante solo desde 5 años
export const GSW_URL = "https://www.federalreserve.gov/data/yield-curve-tables/feds200805.csv";
export const GSW_COLS = [2, 3, 4, 5, 7, 10, 20].flatMap(n => ["TIPSPY" + String(n).padStart(2, "0"), "BKEVENPY" + String(n).padStart(2, "0")]);
export function parseGsw(txt, cols = GSW_COLS) {
  const lines = txt.split(/\r?\n/), h = lines.findIndex(l => /^"?date"?\s*,/i.test(l.trim()));
  if (h < 0) throw new Error("sin encabezado en la curva real de la Fed");
  const head = lines[h].split(",").map(x => x.trim().replace(/^"|"$/g, "")), idx = cols.map(c => head.indexOf(c)), out = Object.fromEntries(cols.map(c => [c, []]));
  for (const l of lines.slice(h + 1)) {
    const v = l.split(","), d0 = (v[0] || "").trim().replace(/^"|"$/g, "");
    const d = /^\d{4}-\d\d-\d\d$/.test(d0) ? d0 : /^\d\d-\d\d-\d{4}$/.test(d0) ? d0.slice(6) + "-" + d0.slice(3, 5) + "-" + d0.slice(0, 2) : null;
    if (!d) continue;
    cols.forEach((c, k) => { const x = parseFloat(v[idx[k]]); if (idx[k] >= 0 && isFinite(x)) out[c].push([d, x]); });
  }
  for (const c of cols) out[c].sort((a, b) => a[0] < b[0] ? -1 : 1);
  return out;
}
export function parseFredCsv(txt) {
  const out = [];
  for (const l of txt.trim().split(/\r?\n/).slice(1)) { const [d, v] = l.split(","); const x = parseFloat(v); if (/^\d{4}-\d\d-\d\d$/.test(d) && isFinite(x)) out.push([d, x]); }
  return out;
}
export function compactar(serie, desdeDiario) {
  const mes = new Map();
  for (const [d, v] of serie) if (d < desdeDiario) mes.set(d.slice(0, 7), [d, v]);
  return [...mes.values(), ...serie.filter(([d]) => d >= desdeDiario)];
}
async function tasasUsa({ fetchImpl, root, log, now }) {
  let prev = {};
  try { prev = JSON.parse(await readFile(new URL("tasas_usa.json", root), "utf8")); } catch (e) { /* primera vez */ }
  const out = { asOf: now.toISOString(), src: { kw: "Reserva Federal, modelo de Kim y Wright (FRED)", tips: "Tesoro de EE.UU., rendimientos a plazo constante (FRED)" }, series: {}, errores: {} };
  const desdeDiario = new Date(now.getTime() - 400 * 86400000).toISOString().slice(0, 10);
  for (const id of TASAS_USA) {
    try {
      const r = await fetchImpl("https://fred.stlouisfed.org/graph/fredgraph.csv?id=" + id + "&cosd=2006-01-01", { headers: { "User-Agent": "Mozilla/5.0 (tradingweb; tasas de EE.UU.)" }, signal: AbortSignal.timeout(30000) });
      if (!r.ok) throw new Error("FRED HTTP " + r.status);
      const s = parseFredCsv(await r.text());
      if (s.length < 100) throw new Error("FRED devolvió " + s.length + " datos");
      out.series[id] = compactar(s, desdeDiario).map(([d, v]) => [d, +v.toFixed(4)]);
    } catch (e) { out.series[id] = prev.series?.[id] || []; out.errores[id] = String(e.message || e).slice(0, 120); }
  }
  try {
    const r = await fetchImpl(GSW_URL, { headers: { "User-Agent": "Mozilla/5.0 (tradingweb; tasas de EE.UU.)" }, signal: AbortSignal.timeout(60000) });
    if (!r.ok) throw new Error("Reserva Federal HTTP " + r.status);
    const g = parseGsw(await r.text());
    for (const c of GSW_COLS) { if (g[c].length < 100) throw new Error(c + ": " + g[c].length + " datos"); out.series[c] = compactar(g[c].filter(([d]) => d >= "2006-01-01"), desdeDiario).map(([d, v]) => [d, +v.toFixed(4)]); }
  } catch (e) { for (const c of GSW_COLS) out.series[c] = prev.series?.[c] || []; out.errores.curvaReal = String(e.message || e).slice(0, 120); }
  out.src.gsw = "Reserva Federal, curva real de Gürkaynak, Sack y Wright";
  const ult = id => (out.series[id] || []).at(-1)?.join(" ");
  log(`tasas_usa.json: 10 años ${ult("THREEFY10")}, term premium ${ult("THREEFYTP10")}, TIPS ${ult("DFII10")}, real par 2 años ${ult("TIPSPY02")}` + (Object.keys(out.errores).length ? "; errores: " + Object.keys(out.errores).join(", ") : ""));
  await writeFile(new URL("tasas_usa.json", root), JSON.stringify(out));
}

export async function main({ fetchImpl = fetch, root = new URL("../", import.meta.url), log = console.log, now = new Date() } = {}) {
  await fxLatam({ fetchImpl, root, log, now }).catch(e => log("fx: " + e.message));
  await tasasUsa({ fetchImpl, root, log, now }).catch(e => log("tasas de EE.UU.: " + e.message));
  // el MSCI MERVAL y la caución no frenan el ITCRM si BYMA no responde
  await msciMerval({ fetchImpl, root, log, now }).catch(e => log("MSCI MERVAL: " + e.message));
  await caucion({ fetchImpl, root, log, now }).catch(e => log("Caución: " + e.message));
  await bonos({ fetchImpl, root, log, now }).catch(e => log("bonos: " + e.message));
  const { sheet, data, encabezado, url } = await bajarItcrm({ fetchImpl, log, now });
  const faltan = ITCRM_COLS.filter((c, i) => !data.some(r => r[i + 1] != null)).map(c => c[0]);
  if (faltan.length) log("sin datos para " + faltan.join(", ") + "; encabezado: " + JSON.stringify(encabezado));
  const out = { asOf: new Date().toISOString(), src: url, hoja: sheet, base: "17-12-15=100", cols: ["fecha", ...ITCRM_COLS.map(c => c[0])], data,
    ...(faltan.length ? { encabezado } : {}) };
  await writeFile(new URL("itcrm.json", root), JSON.stringify(out));
  log(`itcrm.json: ${data.length} días (${data[0][0]} a ${data[data.length - 1][0]}), hoja "${sheet}", último ITCRM ${data[data.length - 1][1]}`);
  return out;
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) main().catch(e => { console.error(e); process.exit(1); });
