// Núcleo del MCP de Vidiclip: lo comparten vidiclip-mcp.mjs (las herramientas),
// vidiclip-render-background.js (el render del MP4) y vidiclip-files.mjs (las descargas).
//
// Replica en el servidor lo que hoy hace site/taller/vidiclip/index.html en el navegador:
//   · fondo = imagen de la historia estirada a 1080×1920 + capa negra al 35 %
//   · personaje.mp4 (pantalla verde) al 65 % del ancho, pegado abajo, con el mismo chroma key
//     (distancia RGB a #07BA05, tolerancia 50, suavizado 15)
//   · título «Historias Medievales», subtítulo «www.vidigoztv.com» y la historia, con la misma
//     sombra y contorno que drawTextAt1080()
//   · portada 1080×1920 como autoExportCover()
// Las diferencias con el navegador son a propósito: el MP4 sale de ffmpeg a 30 fps CONSTANTES
// (TikTok rechaza el frame rate variable de MediaRecorder) y nada se descarga en una pestaña.
//
// El MCP NUNCA escribe en Notion: aquí sólo hay consultas.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { Client } = require('@notionhq/client');
const { getNotionConfig, formatDbId } = require('./notion-historias');

const VERSION = '1.0';

// ── Medidas (las mismas constantes que el navegador) ─────────────────────────
const REF_H = 720;               // lienzo de referencia del navegador (CH): los px de letra y offsets son en esta escala
const OUT_W = 1080, OUT_H = 1920;
const PREVIEW_W = 540, PREVIEW_H = 960;
const FPS = 30;
const SCALE = OUT_H / REF_H;     // 2.666…
const FONT_SANS = "'Proxima Nova','Instrument Sans',sans-serif"; // primera opción de los <select>; en el servidor cae en Instrument Sans
const VIDEO = {
  titulo: 'Historias Medievales',
  subtitulo: 'www.vidigoztv.com',
  tituloColor: '#ffffff', subtituloColor: '#f5c842', historiaColor: '#ffffff',
  tituloStroke: 2, subtituloStroke: 1.5, historiaStroke: 1.0,
  tituloLineHeight: 1.3, subtituloLineHeight: 1.3,
  tituloTopPct: 8,               // APP.layers.title.y
  fondoOscuro: 0.35,             // APP.bgDarken
  personajeEscala: 0.65,         // APP.charScale
  chroma: { r: 7, g: 186, b: 5, tol: 50, smooth: 15 },
};
const PORTADA = {
  titulo: 'Historias Medievales', tituloPx: 42, tituloColor: '#ffffff', tituloYPct: 50,
  subtituloPx: 22, subtituloColor: '#f5c842', subtituloYPct: 68,
  fondoOscuro: 0.40,
};
const SUBTITULO_GAP_PX = 6;      // separación título → subtítulo (px de referencia)
const REEL_SEG = 21;

const LAYOUT_DEFAULT = {
  title_font_px: 28, subtitle_font_px: 18, story_font_px: 14,
  line_spacing: 1.30, story_offset_y_px: 0, subtitle_offset_y_px: 0,
};
const LIMITES = {
  title_font_px: [14, 60], subtitle_font_px: [10, 40], story_font_px: [10, 36],
  line_spacing: [1.0, 2.5], story_offset_y_px: [-360, 360], subtitle_offset_y_px: [-200, 200],
};

class ErrorDeHerramienta extends Error {}
const fallar = (m) => { throw new ErrorDeHerramienta(m); };
const sinAcentos = (v) => String(v == null ? '' : v).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();

// «El pastor del Monte Garzón» → «el_pastor_del_monte_garzon» (como hoy, pero quitando acentos primero).
function slugDe(titulo) {
  const s = sinAcentos(titulo || 'historia').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return s || 'historia';
}

// ── Archivos del servidor (fuentes, personaje, música) ───────────────────────
function buscarArchivo(relativos) {
  const raices = [
    path.resolve(__dirname, '..'),                     // netlify/functions
    path.resolve(__dirname, '..', '..', '..'),         // raíz del repo
    process.env.LAMBDA_TASK_ROOT || '',
    process.cwd(),
  ].filter(Boolean);
  for (const rel of relativos) {
    for (const r of raices) {
      for (const p of [path.join(r, rel), path.join(r, 'netlify', 'functions', rel)]) {
        if (fs.existsSync(p)) return p;
      }
    }
  }
  throw new Error('No encontré ' + relativos[0] + ' en el servidor');
}
const ASSETS = {
  personaje: () => buscarArchivo(['site/taller/vidiclip/files/personaje.mp4']),
  musica: () => buscarArchivo(['site/taller/vidiclip/files/musica.MP3']),
  personajeCuadro0: () => buscarArchivo(['_assets/personaje-cuadro0.png']),
  fuente: (peso) => buscarArchivo([`_assets/fonts/InstrumentSans-${peso}.ttf`]),
};
function ffmpegPath() {
  if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH;
  try { const p = require('ffmpeg-static'); if (p && fs.existsSync(p)) return p; } catch { /* sin paquete */ }
  return 'ffmpeg';
}

// ── Canvas (carga perezosa: ping/list_stories no necesitan el binario nativo) ─
let _canvas = null;
function canvasLib() {
  if (_canvas) return _canvas;
  _canvas = require('@napi-rs/canvas');
  for (const peso of ['400', '700']) {
    _canvas.GlobalFonts.registerFromPath(ASSETS.fuente(peso), 'Instrument Sans');
  }
  return _canvas;
}

// Proxima Nova (la primera opción de la herramienta web) es comercial: no va en el repo, que es
// público. Vive en Netlify Blobs (store vidiclip-mcp, claves fonts/ProximaNova-*.ttf), subida con
// `netlify blobs:set`. Si no está, todo cae en Instrument Sans como respaldo.
const FUENTES_BLOBS = [
  { clave: 'fonts/ProximaNova-Regular.ttf', peso: '400' },
  { clave: 'fonts/ProximaNova-Bold.ttf', peso: '700' },
];
let _fuentes = null;
function prepararFuentes() {
  if (_fuentes) return _fuentes;
  _fuentes = (async () => {
    const { GlobalFonts } = canvasLib();
    const pesos = [];
    for (const f of FUENTES_BLOBS) {
      try {
        const datos = await store('eventual').get(f.clave, { type: 'arrayBuffer' });
        if (datos && GlobalFonts.register(Buffer.from(datos), 'Proxima Nova')) pesos.push(f.peso);
      } catch (e) { console.warn('[vidiclip] no pude cargar ' + f.clave + ': ' + e.message); }
    }
    return pesos.length ? { fuente: 'Proxima Nova', pesos } : { fuente: 'Instrument Sans (respaldo)', pesos: ['400', '700'] };
  })();
  return _fuentes;
}

// ── Notion (sólo lectura) ────────────────────────────────────────────────────
function notionClient() {
  const { dbId, token } = getNotionConfig();
  if (!dbId || !token) throw new Error('Faltan credenciales de Notion en el servidor (db_id / integration_token)');
  return { notion: new Client({ auth: token }), dbId: formatDbId(dbId) };
}
const plano = (prop) => {
  if (!prop) return '';
  if (prop.type === 'title') return (prop.title || []).map((t) => t.plain_text).join('');
  if (prop.type === 'rich_text') return (prop.rich_text || []).map((t) => t.plain_text).join('');
  if (prop.type === 'number') return prop.number == null ? '' : String(prop.number);
  if (prop.type === 'select') return prop.select?.name || '';
  return '';
};
function archivoUrl(prop) {
  const f = prop?.files?.[0];
  if (!f) return null;
  return f.type === 'external' ? f.external?.url : f.file?.url || null;
}
function historiaDePagina(page) {
  const p = page.properties || {};
  const titleProp = p['Titulo'] || p['Título'] || Object.values(p).find((v) => v?.type === 'title');
  return {
    id: page.id,
    titulo: plano(titleProp),
    historia: plano(p['Historia']),
    oficio: plano(p['Oficio']),
    lugar: plano(p['Lugar']),
    ano: plano(p['Año']),
    estado: p['Estado']?.status?.name || p['Estado']?.select?.name || '',
    fecha_publicacion: (p['Fecha de Publicacion'] || p['Fecha de Publicación'])?.date?.start || null,
    imagen_url: archivoUrl(p['Imagen']) || archivoUrl(p['Imagen 1:1']),
  };
}

let _estados = null;
// Nombre exacto del estado en Notion («LISTO» → «Listo»), sin distinguir mayúsculas ni acentos.
async function nombreDeEstado(notion, dbId, pedido) {
  if (!_estados) {
    const db = await notion.databases.retrieve({ database_id: dbId });
    const prop = db.properties['Estado'];
    _estados = (prop?.status?.options || prop?.select?.options || []).map((o) => o.name);
  }
  const hit = _estados.find((n) => sinAcentos(n) === sinAcentos(pedido));
  if (!hit) fallar(`El estado «${pedido}» no existe. Estados: ${_estados.join(', ')}.`);
  return hit;
}

async function listarHistorias(estado) {
  const { notion, dbId } = notionClient();
  let filter;
  if (estado && sinAcentos(estado) !== 'todos') {
    const nombre = await nombreDeEstado(notion, dbId, estado);
    filter = { property: 'Estado', status: { equals: nombre } };
  }
  const out = [];
  let cursor;
  do {
    const r = await notion.databases.query({ database_id: dbId, filter, start_cursor: cursor, page_size: 100 });
    out.push(...r.results.map(historiaDePagina));
    cursor = r.has_more ? r.next_cursor : undefined;
  } while (cursor);
  return out;
}

async function historiaPorId(id) {
  const limpio = String(id || '').trim().replace(/-/g, '');
  if (!/^[0-9a-f]{32}$/i.test(limpio)) fallar('«id» no parece un id de página de Notion.');
  const { notion } = notionClient();
  try {
    return historiaDePagina(await notion.pages.retrieve({ page_id: limpio }));
  } catch (e) {
    if (e && (e.code === 'object_not_found' || e.status === 404)) fallar('No existe ninguna historia con ese id.');
    throw e;
  }
}

// Como Vidiclip en el navegador, el MCP sólo trabaja con historias en estado «Listo».
const ESTADO_VIDICLIP = 'Listo';
const esListo = (h) => sinAcentos(h.estado) === sinAcentos(ESTADO_VIDICLIP);

// { id } o { titulo }. Por título busca sólo entre las Listo (exacto y luego parcial).
// soloListo: false sólo para get_story_status, que es de lectura.
async function resolverHistoria(args, { soloListo = true } = {}) {
  if (args && args.id) {
    const h = await historiaPorId(args.id);
    if (soloListo && !esListo(h)) {
      fallar(`«${h.titulo}» está en ${h.estado || 'sin estado'}, no en ${ESTADO_VIDICLIP}. Vidiclip sólo trabaja con historias en ${ESTADO_VIDICLIP}.`);
    }
    return h;
  }
  const t = sinAcentos(args && args.titulo);
  if (!t) fallar('Pasa «id» o «titulo».');
  const todas = await listarHistorias(soloListo ? ESTADO_VIDICLIP : 'todos');
  const exactas = todas.filter((h) => sinAcentos(h.titulo) === t);
  const lista = exactas.length ? exactas : todas.filter((h) => sinAcentos(h.titulo).includes(t));
  if (!lista.length) {
    fallar(`No encontré ninguna historia${soloListo ? ' en ' + ESTADO_VIDICLIP : ''} con el título «${args.titulo}».`);
  }
  if (lista.length > 1) {
    fallar('Hay varias historias con ese título; usa el «id»: ' +
      lista.slice(0, 8).map((h) => `${h.titulo} (${h.id}, ${h.estado})`).join(' · '));
  }
  return lista[0];
}

// ── Layout ───────────────────────────────────────────────────────────────────
function normalizarLayout(base, cambios) {
  const L = { ...LAYOUT_DEFAULT, ...(base || {}) };
  for (const k of Object.keys(LAYOUT_DEFAULT)) {
    if (!cambios || cambios[k] === undefined || cambios[k] === null) continue;
    if (k === 'story_font_px' && cambios[k] === 'auto') continue; // se resuelve después
    const n = Number(cambios[k]);
    const [min, max] = LIMITES[k];
    if (!Number.isFinite(n) || n < min || n > max) fallar(`«${k}» tiene que ser un número entre ${min} y ${max}.`);
    L[k] = k === 'line_spacing' ? Math.round(n * 100) / 100 : Math.round(n);
  }
  return L;
}

// Parte el texto en renglones igual que el navegador (por palabras, ancho máximo 86 %).
function renglones(ctx, txt, maxW) {
  const lines = [];
  let cur = '';
  for (const word of txt.split(' ')) {
    const t = cur ? cur + ' ' + word : word;
    if (ctx.measureText(t).width > maxW && cur) { lines.push(cur); cur = word; } else cur = t;
  }
  if (cur) lines.push(cur);
  return lines;
}

// Mide un bloque de texto a 1080×1920. firstBaseline se fija después según el layout.
function medirBloque(ctx, txt, sizeRef, lineHeight, peso = 400) {
  const fs = Math.round(sizeRef * SCALE);
  ctx.font = `${peso} ${fs}px ${FONT_SANS}`;
  const lines = txt ? renglones(ctx, txt, OUT_W * 0.86) : [];
  let asc = fs * 0.72, desc = fs * 0.2;
  for (const l of lines) {
    const m = ctx.measureText(l);
    if (m.actualBoundingBoxAscent) asc = Math.max(asc, m.actualBoundingBoxAscent);
    if (m.actualBoundingBoxDescent) desc = Math.max(desc, m.actualBoundingBoxDescent);
  }
  const lh = fs * lineHeight;
  return { fs, lh, lines, asc, desc, inkH: lines.length ? asc + (lines.length - 1) * lh + desc : 0 };
}

// Dónde va cada bloque (a 1080×1920) y si algo se encima. Todo lo que se reporta va en px de referencia (720).
function calcularLayout(historiaTexto, L) {
  const { createCanvas } = canvasLib();
  const ctx = createCanvas(10, 10).getContext('2d');
  ctx.textAlign = 'center';

  const t = medirBloque(ctx, VIDEO.titulo, L.title_font_px, VIDEO.tituloLineHeight);
  const s = medirBloque(ctx, VIDEO.subtitulo, L.subtitle_font_px, VIDEO.subtituloLineHeight);
  const h = medirBloque(ctx, (historiaTexto || '').trim(), L.story_font_px, L.line_spacing);

  // Título: arriba en el 8 % (como APP.layers.title); su primera línea de base = top + fs.
  t.baseline = (VIDEO.tituloTopPct / 100) * OUT_H + t.fs;
  t.top = t.baseline - t.asc;
  t.bottom = t.baseline + (t.lines.length - 1) * t.lh + t.desc;
  // Subtítulo: justo debajo del título (6 px de tinta a tinta) + su offset.
  s.top = t.bottom + (SUBTITULO_GAP_PX + L.subtitle_offset_y_px) * SCALE;
  s.baseline = s.top + s.asc;
  s.bottom = s.baseline + (s.lines.length - 1) * s.lh + s.desc;
  // Historia: centrada verticalmente en el cuadro + su offset.
  h.top = (OUT_H - h.inkH) / 2 + L.story_offset_y_px * SCALE;
  h.baseline = h.top + h.asc;
  h.bottom = h.top + h.inkH;

  const ref = (v) => Math.round((v / SCALE) * 10) / 10;
  const caja = (b) => ({ top_px: ref(b.top), bottom_px: ref(b.bottom), renglones: b.lines.length });
  const problemas = [];
  if (s.top < t.bottom - 0.5) problemas.push('El subtítulo se encima con el título.');
  if (h.lines.length && h.top < s.bottom - 0.5) problemas.push('La historia se encima con el subtítulo.');
  if (h.lines.length && h.top < t.bottom - 0.5) problemas.push('La historia se encima con el título.');
  if (h.lines.length && h.bottom > OUT_H) problemas.push('La historia se sale por abajo del cuadro.');
  if (t.top < 0 || s.top < 0 || (h.lines.length && h.top < 0)) problemas.push('Hay texto fuera del cuadro por arriba.');

  return {
    bloques: { titulo: t, subtitulo: s, historia: h },
    revision: {
      ok: problemas.length === 0,
      encimados: problemas,
      espacio_subtitulo_historia_px: ref(h.top - s.bottom),
      cajas: { titulo: caja(t), subtitulo: caja(s), historia: caja(h) },
      unidad: 'px del lienzo de referencia 405×720 (la misma escala que los tamaños de letra; ×1.333 en el preview 540×960, ×2.667 en el video)',
    },
  };
}

// La mayor letra de historia entre 16, 15 y 14 que quepa sin encimarse.
function mejorLetraHistoria(historiaTexto, L) {
  for (const px of [16, 15, 14]) {
    if (calcularLayout(historiaTexto, { ...L, story_font_px: px }).revision.ok) return px;
  }
  return null;
}

// ── Dibujo ───────────────────────────────────────────────────────────────────
// Igual que drawT() de drawTextAt1080: sombra negra difusa + contorno opcional + relleno.
function dibujarBloque(ctx, b, color, strokeRef, peso = 400) {
  if (!b.lines.length) return;
  ctx.font = `${peso} ${b.fs}px ${FONT_SANS}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  ctx.shadowColor = 'rgba(0,0,0,0.9)';
  ctx.shadowBlur = b.fs * 0.7;
  b.lines.forEach((line, i) => {
    const y = b.baseline + i * b.lh;
    if (strokeRef > 0) {
      ctx.shadowBlur = 0;
      ctx.lineWidth = strokeRef * SCALE * 2.5;
      ctx.lineJoin = 'round';
      ctx.strokeStyle = '#000';
      ctx.strokeText(line, OUT_W / 2, y);
      ctx.shadowColor = 'rgba(0,0,0,0.9)';
      ctx.shadowBlur = b.fs * 0.7;
    }
    ctx.fillStyle = color;
    ctx.fillText(line, OUT_W / 2, y);
  });
  ctx.shadowBlur = 0;
}

async function cargarImagenHistoria(url) {
  if (!url) return null;
  const { loadImage } = canvasLib();
  const res = await fetch(url);
  if (!res.ok) throw new Error(`No se pudo bajar la imagen de la historia (HTTP ${res.status})`);
  return loadImage(Buffer.from(await res.arrayBuffer()));
}

// Fondo del video: imagen estirada a 1080×1920 (drawImage(img,0,0,w,h)) + negro al 35 %.
function lienzoFondo(img, oscuro, colorVacio) {
  const { createCanvas } = canvasLib();
  const c = createCanvas(OUT_W, OUT_H);
  const ctx = c.getContext('2d');
  ctx.fillStyle = colorVacio;
  ctx.fillRect(0, 0, OUT_W, OUT_H);
  if (img) ctx.drawImage(img, 0, 0, OUT_W, OUT_H);
  if (oscuro > 0) { ctx.fillStyle = `rgba(0,0,0,${oscuro})`; ctx.fillRect(0, 0, OUT_W, OUT_H); }
  return c;
}

function lienzoTextos(calc) {
  const { createCanvas } = canvasLib();
  const c = createCanvas(OUT_W, OUT_H);
  const ctx = c.getContext('2d');
  const { titulo, subtitulo, historia } = calc.bloques;
  dibujarBloque(ctx, titulo, VIDEO.tituloColor, VIDEO.tituloStroke);
  dibujarBloque(ctx, subtitulo, VIDEO.subtituloColor, VIDEO.subtituloStroke);
  dibujarBloque(ctx, historia, VIDEO.historiaColor, VIDEO.historiaStroke);
  return c;
}

// El mismo chroma key que applyChromaKey() del navegador.
function chromaKey(imageData) {
  const d = imageData.data;
  const { r: kr, g: kg, b: kb, tol, smooth } = VIDEO.chroma;
  for (let i = 0; i < d.length; i += 4) {
    const dist = Math.sqrt((d[i] - kr) ** 2 + (d[i + 1] - kg) ** 2 + (d[i + 2] - kb) ** 2);
    if (dist < tol) d[i + 3] = 0;
    else if (dist < tol + smooth) d[i + 3] = Math.floor(255 * (dist - tol) / smooth);
  }
}

// Preview: el primer cuadro del video tal cual (a 1080×1920) reducido a 540×960.
async function renderPreviewPng(story, L) {
  await prepararFuentes();
  const { createCanvas, loadImage } = canvasLib();
  const calc = calcularLayout(story.historia, L);
  const img = await cargarImagenHistoria(story.imagen_url);
  const full = lienzoFondo(img, VIDEO.fondoOscuro, '#000');
  const ctx = full.getContext('2d');

  const frame = await loadImage(fs.readFileSync(ASSETS.personajeCuadro0()));
  const fw = Math.round(OUT_W * VIDEO.personajeEscala);
  const fh = Math.round((fw / frame.width) * frame.height);
  const off = createCanvas(fw, fh);
  const octx = off.getContext('2d');
  octx.drawImage(frame, 0, 0, fw, fh);
  const id = octx.getImageData(0, 0, fw, fh);
  chromaKey(id);
  octx.putImageData(id, 0, 0);
  ctx.drawImage(off, Math.round((OUT_W - fw) / 2), OUT_H - fh);
  ctx.drawImage(lienzoTextos(calc), 0, 0);

  const small = createCanvas(PREVIEW_W, PREVIEW_H);
  const sctx = small.getContext('2d');
  sctx.imageSmoothingQuality = 'high';
  sctx.drawImage(full, 0, 0, PREVIEW_W, PREVIEW_H);
  return { png: await small.encode('png'), revision: calc.revision };
}

// Portada 1080×1920: imagen + negro 40 % + «Historias Medievales» (50 %) + título de la historia (68 %), 700.
async function renderPortadaPng(story) {
  await prepararFuentes();
  const img = await cargarImagenHistoria(story.imagen_url);
  const c = lienzoFondo(img, PORTADA.fondoOscuro, '#111');
  const ctx = c.getContext('2d');
  function texto(txt, size, color, yPct) {
    if (!txt) return;
    const fs = Math.round(size * SCALE);
    ctx.font = `700 ${fs}px ${FONT_SANS}`;
    ctx.textAlign = 'center';
    const lines = renglones(ctx, txt, OUT_W * 0.84);
    const lh = fs * 1.25;
    let y = OUT_H * (yPct / 100);
    ctx.shadowColor = 'rgba(0,0,0,0.9)';
    ctx.shadowBlur = fs * 0.6;
    for (const line of lines) { ctx.fillStyle = color; ctx.fillText(line, OUT_W / 2, y); y += lh; }
    ctx.shadowBlur = 0;
  }
  texto(PORTADA.titulo, PORTADA.tituloPx, PORTADA.tituloColor, PORTADA.tituloYPct);
  texto(story.titulo, PORTADA.subtituloPx, PORTADA.subtituloColor, PORTADA.subtituloYPct);
  return c.encode('png');
}

// ── Video (ffmpeg) ───────────────────────────────────────────────────────────
function correr(bin, args, onLinea) {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    let buf = '';
    p.stdout.on('data', (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { onLinea && onLinea(buf.slice(0, i).trim()); buf = buf.slice(i + 1); }
    });
    p.stderr.on('data', (d) => { err = (err + d.toString()).slice(-8000); });
    p.on('error', reject);
    p.on('close', (code) => resolve({ code, stderr: err }));
  });
}

async function duracionAudio(bin, archivo) {
  const { stderr } = await correr(bin, ['-hide_banner', '-i', archivo]);
  const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr);
  return m ? (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]) : null;
}

// Renderiza el reel. onProgreso(0-100). Devuelve { archivo, size_bytes, duration_sec, frames, fps, width, height }.
async function renderVideoMp4(story, L, { duracion = REEL_SEG, dir, onProgreso } = {}) {
  await prepararFuentes();
  const bin = ffmpegPath();
  const calc = calcularLayout(story.historia, L);
  const img = await cargarImagenHistoria(story.imagen_url);
  const fondoPng = path.join(dir, 'fondo.png');
  const textosPng = path.join(dir, 'textos.png');
  fs.writeFileSync(fondoPng, await lienzoFondo(img, VIDEO.fondoOscuro, '#000').encode('png'));
  fs.writeFileSync(textosPng, await lienzoTextos(calc).encode('png'));

  const musica = ASSETS.musica();
  const durAudio = await duracionAudio(bin, musica);
  const dur = Math.max(1, Math.min(duracion, durAudio || duracion));
  const salida = path.join(dir, 'salida.mp4');

  // Mismo chroma key que el navegador: ffmpeg colorkey usa distancia RGB / (255·√3).
  const norm = 255 * Math.sqrt(3);
  const sim = (VIDEO.chroma.tol / norm).toFixed(5);
  const blend = (VIDEO.chroma.smooth / norm).toFixed(5);
  const hex = '0x' + [VIDEO.chroma.r, VIDEO.chroma.g, VIDEO.chroma.b].map((v) => v.toString(16).padStart(2, '0')).join('');
  const fw = Math.round(OUT_W * VIDEO.personajeEscala);
  const filtro = [
    `[0:v]fps=${FPS},format=rgba[bg]`,
    `[1:v]fps=${FPS},scale=${fw}:-2:flags=bicubic,format=rgba,colorkey=${hex}:${sim}:${blend}[ch]`,
    `[bg][ch]overlay=x=(W-w)/2:y=H-h:format=auto[b]`,
    `[b][2:v]overlay=0:0:format=auto,format=yuv420p[v]`,
  ].join(';');

  const args = [
    '-hide_banner', '-y', '-nostats', '-progress', 'pipe:1',
    '-loop', '1', '-framerate', String(FPS), '-i', fondoPng,
    '-stream_loop', '-1', '-i', ASSETS.personaje(),
    '-loop', '1', '-framerate', String(FPS), '-i', textosPng,
    '-i', musica,
    '-filter_complex', filtro,
    '-map', '[v]', '-map', '3:a:0',
    '-t', dur.toFixed(3),
    '-r', String(FPS), '-fps_mode', 'cfr',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-maxrate', '4M', '-bufsize', '8M',
    '-profile:v', 'high', '-level', '4.1', '-pix_fmt', 'yuv420p', '-g', String(FPS * 2),
    '-c:a', 'aac', '-b:a', '160k', '-ar', '44100', '-ac', '2',
    '-movflags', '+faststart',
    salida,
  ];
  const totalUs = dur * 1e6;
  let ultimo = -1;
  const { code, stderr } = await correr(bin, args, (linea) => {
    const m = /^out_time_us=(\d+)/.exec(linea) || /^out_time_ms=(\d+)/.exec(linea);
    if (m && onProgreso) {
      const pct = Math.min(99, Math.floor((Number(m[1]) / totalUs) * 100));
      if (pct >= ultimo + 5) { ultimo = pct; onProgreso(pct); }
    }
  });
  if (code !== 0) throw new Error('ffmpeg falló: ' + stderr.split('\n').slice(-6).join(' | '));

  const info = await inspeccionarMp4(bin, salida);
  if (info.width !== OUT_W || info.height !== OUT_H) throw new Error(`El video salió de ${info.width}×${info.height}, no 1080×1920`);
  if (Math.abs(info.fps - FPS) > 0.01) throw new Error(`El video salió a ${info.fps} fps, no ${FPS}`);
  return { archivo: salida, size_bytes: fs.statSync(salida).size, ...info, revision: calc.revision };
}

// Verifica el MP4 ya hecho: resolución, fps y que el número de cuadros cuadre con fps × duración (CFR).
async function inspeccionarMp4(bin, archivo) {
  const { stderr } = await correr(bin, ['-hide_banner', '-i', archivo, '-map', '0:v:0', '-c', 'copy', '-f', 'null', '-']);
  const v = /Stream #0:\d+[^\n]*Video: h264[^\n]*?(\d{3,4})x(\d{3,4})[^\n]*?([\d.]+) fps/.exec(stderr);
  const d = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr);
  const fr = [...stderr.matchAll(/frame=\s*(\d+)/g)].pop();
  const duration = d ? (+d[1]) * 3600 + (+d[2]) * 60 + (+d[3]) : null;
  const frames = fr ? Number(fr[1]) : null;
  const fps = v ? Number(v[3]) : null;
  const cfr = frames != null && duration != null && Math.abs(frames - Math.round(duration * FPS)) <= 1;
  return {
    width: v ? Number(v[1]) : null, height: v ? Number(v[2]) : null,
    fps, fps_mode: cfr ? 'CFR' : 'desconocido', frames,
    duration_sec: duration != null ? Math.round(duration * 100) / 100 : null,
  };
}

// ── Blobs (jobs, layouts, archivos) ──────────────────────────────────────────
const STORE = 'vidiclip-mcp';
// consistency 'strong' para que export_status vea el progreso al momento; la background function
// sólo escribe y usa la default (en modo Lambda no siempre hay lectura fuerte disponible).
function store(consistency = 'strong') {
  const { getStore } = require('@netlify/blobs');
  return getStore({ name: STORE, consistency });
}
const claveLayout = (id) => 'layouts/' + String(id).replace(/-/g, '');
const claveJob = (id) => 'jobs/' + id;
const claveArchivo = (carpeta, nombre) => `files/${carpeta}/${nombre}`;

async function leerLayout(st, id) {
  return normalizarLayout(await st.get(claveLayout(id), { type: 'json' }), null);
}

// ── Firmas de descarga (URL directa, sin login; vence a las 24 h) ────────────
const VIGENCIA_SEG = 24 * 3600;
function firmar(llave, ruta, exp) {
  return crypto.createHmac('sha256', 'vidiclip-files|' + llave).update(ruta + '|' + exp).digest('hex').slice(0, 40);
}
function urlFirmada(base, llave, carpeta, nombre) {
  const ruta = `/vidiclip-mcp/files/${carpeta}/${encodeURIComponent(nombre)}`;
  const exp = Math.floor(Date.now() / 1000) + VIGENCIA_SEG;
  return { url: `${base}${ruta}?exp=${exp}&sig=${firmar(llave, ruta, exp)}`, expira: new Date(exp * 1000).toISOString() };
}
function firmaValida(llave, ruta, exp, sig) {
  if (!llave || !exp || !sig || Number(exp) < Date.now() / 1000) return false;
  const esperada = Buffer.from(firmar(llave, ruta, exp));
  const dada = Buffer.from(String(sig));
  return esperada.length === dada.length && crypto.timingSafeEqual(esperada, dada);
}

function mcpKey() {
  return (process.env.VIDICLIP_MCP_KEY || '').trim();
}

module.exports = {
  VERSION, REEL_SEG, OUT_W, OUT_H, PREVIEW_W, PREVIEW_H, FPS, VIDEO, LAYOUT_DEFAULT, LIMITES,
  ErrorDeHerramienta, fallar, sinAcentos, slugDe,
  ESTADO_VIDICLIP, listarHistorias, historiaPorId, resolverHistoria,
  prepararFuentes, normalizarLayout, calcularLayout, mejorLetraHistoria,
  renderPreviewPng, renderPortadaPng, renderVideoMp4,
  store, claveLayout, claveJob, claveArchivo, leerLayout,
  urlFirmada, firmaValida, mcpKey,
};
