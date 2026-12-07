/* Servidor MCP de Vidiclip: https://<sitio>/vidiclip-mcp
 *
 * Reemplaza el flujo del navegador (site/taller/vidiclip) para que un agente prepare el reel
 * y la portada de una historia y los baje a su máquina como archivos, nunca como descargas
 * dentro de una pestaña.
 *
 *   POST /vidiclip-mcp   JSON-RPC 2.0, transporte «Streamable HTTP» sin sesión (igual que el
 *                        MCP de Cúbica 3D): initialize, ping, tools/list, tools/call.
 *
 * Llave (Netlify → Environment variables): VIDICLIP_MCP_KEY. Se manda como
 * `X-Api-Key: <llave>` o `Authorization: Bearer <llave>` (o `?llave=` si el cliente sólo
 * acepta una URL).
 *
 * Reglas fijas: nunca escribe en Notion; el video es MP4 1080×1920 H.264 a 30 fps constantes;
 * personaje.mp4 y musica.MP3 viven en el servidor. El render del MP4 corre en
 * vidiclip-render-background.js (hasta 15 min) y aquí sólo se consulta su estado. */
import { timingSafeEqual, createHash, randomBytes } from 'node:crypto';
// Imports estáticos sólo para que el empaquetador de Netlify vea estas dependencias y las
// copie al zip: el núcleo (CommonJS) las pide con require() y eso no lo rastrea desde un .mjs
// (en producción fallaba con "Cannot find module '@notionhq/client'").
import '@notionhq/client';
import '@netlify/blobs';
import '@napi-rs/canvas';
import 'ffmpeg-static';
import core from './_shared/vidiclip-mcp-core.js';

const {
  VERSION, REEL_SEG, PREVIEW_W, PREVIEW_H, OUT_W, OUT_H, LAYOUT_DEFAULT, LIMITES, VIDEO,
  ErrorDeHerramienta, fallar, slugDe,
  ESTADO_VIDICLIP, listarHistorias, resolverHistoria, prepararFuentes, normalizarLayout, calcularLayout, mejorLetraHistoria,
  renderPreviewPng, renderPortadaPng,
  store, claveLayout, claveJob, claveArchivo, leerLayout, urlFirmada, mcpKey,
} = core;

const VERSIONES = ['2025-06-18', '2025-03-26', '2024-11-05'];
const huella = (v) => createHash('sha256').update(String(v)).digest();
const mismaLlave = (a, b) => !!a && !!b && timingSafeEqual(huella(a), huella(b));

const ID = { type: 'string', description: 'Id de la página de Notion (de list_stories).' };
const HERRAMIENTAS = [
  {
    name: 'ping',
    description: 'Verifica la conexión. Devuelve { ok: true, version }.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'list_stories',
    description: 'Lista las historias en estado LISTO de la base de Notion de Vidiclip (igual que Vidiclip en el navegador: sólo trabaja con las LISTO). Sólo lectura.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'load_story',
    description: 'Carga una historia en LISTO (por id o por título) con su texto y su layout actual, más una revisión de si algo se encima.',
    inputSchema: { type: 'object', properties: { id: ID, titulo: { type: 'string', description: 'Título exacto o parte de él, si no tienes el id.' } } },
  },
  {
    name: 'set_layout',
    description: 'Ajusta tamaños de letra y posiciones del video de una historia. Sólo cambia lo que mandes; se guarda para export_video. ' +
      'Todos los px están en la escala de referencia 405×720 (la misma de los tamaños de letra): ×1.333 en el preview 540×960, ×2.667 en el video 1080×1920. ' +
      'El título queda fijo arriba; el subtítulo va 6 px debajo del título (+ subtitle_offset_y_px); la historia va centrada verticalmente (+ story_offset_y_px, positivo = más abajo). ' +
      'story_font_px acepta "auto": la mayor entre 16, 15 y 14 que quepa sin encimarse. Devuelve el layout completo y la revisión (encimados, cajas de cada bloque).',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: ID,
        title_font_px: { type: 'number', minimum: LIMITES.title_font_px[0], maximum: LIMITES.title_font_px[1] },
        subtitle_font_px: { type: 'number', minimum: LIMITES.subtitle_font_px[0], maximum: LIMITES.subtitle_font_px[1] },
        story_font_px: { oneOf: [{ type: 'number', minimum: LIMITES.story_font_px[0], maximum: LIMITES.story_font_px[1] }, { type: 'string', enum: ['auto'] }] },
        line_spacing: { type: 'number', minimum: LIMITES.line_spacing[0], maximum: LIMITES.line_spacing[1] },
        story_offset_y_px: { type: 'number', minimum: LIMITES.story_offset_y_px[0], maximum: LIMITES.story_offset_y_px[1] },
        subtitle_offset_y_px: { type: 'number', minimum: LIMITES.subtitle_offset_y_px[0], maximum: LIMITES.subtitle_offset_y_px[1] },
        reset: { type: 'boolean', description: 'true = volver al layout por defecto antes de aplicar los cambios.' },
      },
    },
  },
  {
    name: 'get_preview',
    description: `Devuelve el preview vertical (${PREVIEW_W}×${PREVIEW_H} PNG) tal como se verá el primer cuadro del video: fondo, personaje y textos con el layout guardado. Viene como imagen y también como preview_url de descarga directa.`,
    inputSchema: { type: 'object', required: ['id'], properties: { id: ID } },
  },
  {
    name: 'export_video',
    description: `Empieza a renderizar el reel (MP4 ${OUT_W}×${OUT_H}, H.264, 30 fps constantes, ${REEL_SEG} s con la música) con el layout guardado. Devuelve un job_id al instante; consulta export_status cada ~10 s. NO toca Notion.`,
    inputSchema: { type: 'object', required: ['id'], properties: { id: ID } },
  },
  {
    name: 'export_status',
    description: 'Estado de un render: { status: "rendering", progress } o { status: "done", file: { filename, download_url, size_bytes, duration_sec, fps, fps_mode, width, height } } o { status: "error", error }. download_url es descarga directa por HTTPS, sin login, vigente 24 h.',
    inputSchema: { type: 'object', required: ['job_id'], properties: { job_id: { type: 'string' } } },
  },
  {
    name: 'export_cover',
    description: 'Genera la portada PNG 1080×1920 (imagen de la historia, «Historias Medievales» y el título) y devuelve su download_url directa (24 h) y size_bytes.',
    inputSchema: { type: 'object', required: ['id'], properties: { id: ID } },
  },
  {
    name: 'get_story_status',
    description: 'Estado y fecha de publicación de cualquier historia en Notion (aunque ya no esté en LISTO). Sólo lectura: el MCP nunca escribe en Notion.',
    inputSchema: { type: 'object', required: ['id'], properties: { id: ID } },
  },
];

function layoutPublico(L) {
  const out = {};
  for (const k of Object.keys(LAYOUT_DEFAULT)) out[k] = L[k];
  return out;
}

async function guardarArchivo(st, carpeta, nombre, datos, tipo) {
  await st.set(claveArchivo(carpeta, nombre), datos, {
    metadata: { contentType: tipo, size: datos.length, creado: new Date().toISOString() },
  });
}

async function ejecutar(nombre, args, ctx) {
  args = args || {};
  let _st;
  const st = new Proxy({}, { get: (_, k) => { _st = _st || store(); const v = _st[k]; return typeof v === 'function' ? v.bind(_st) : v; } });

  if (nombre === 'ping') return { ok: true, version: VERSION };

  if (nombre === 'list_stories') {
    const lista = await listarHistorias(ESTADO_VIDICLIP);
    return {
      ok: true,
      total: lista.length,
      stories: lista.map((h) => ({
        id: h.id, titulo: h.titulo, oficio: h.oficio, lugar: h.lugar, ano: h.ano, estado: (h.estado || '').toUpperCase(),
      })),
    };
  }

  if (nombre === 'load_story') {
    const h = await resolverHistoria(args);
    const fuente = await prepararFuentes();
    const L = await leerLayout(st, h.id);
    const calc = calcularLayout(h.historia, L);
    return {
      ok: true,
      id: h.id, titulo: h.titulo, subtitulo: VIDEO.subtitulo, titulo_en_video: VIDEO.titulo,
      historia: h.historia, estado: (h.estado || '').toUpperCase(), tiene_imagen: !!h.imagen_url,
      layout: layoutPublico(L),
      revision: calc.revision,
      story_font_px_sugerida: mejorLetraHistoria(h.historia, L),
      fuente: fuente.fuente,
    };
  }

  if (nombre === 'set_layout') {
    if (!args.id) fallar('Falta «id».');
    const h = await resolverHistoria({ id: args.id });
    await prepararFuentes();
    const base = args.reset ? LAYOUT_DEFAULT : await leerLayout(st, h.id);
    let L = normalizarLayout(base, args);
    let aviso;
    if (args.story_font_px === 'auto') {
      const px = mejorLetraHistoria(h.historia, L);
      if (px) L.story_font_px = px;
      else { L.story_font_px = 14; aviso = 'Ni con 14 px cabe sin encimarse: ajusta story_offset_y_px o line_spacing.'; }
    }
    await st.setJSON(claveLayout(h.id), layoutPublico(L));
    const calc = calcularLayout(h.historia, L);
    return { ok: true, id: h.id, layout: layoutPublico(L), revision: calc.revision, ...(aviso ? { aviso } : {}) };
  }

  if (nombre === 'get_preview') {
    if (!args.id) fallar('Falta «id».');
    const h = await resolverHistoria({ id: args.id });
    const L = await leerLayout(st, h.id);
    const { png, revision } = await renderPreviewPng(h, L);
    const carpeta = 'p' + randomBytes(9).toString('hex');
    const filename = `preview_${slugDe(h.titulo)}.png`;
    await guardarArchivo(st, carpeta, filename, png, 'image/png');
    const { url, expira } = urlFirmada(ctx.base, ctx.llave, carpeta, filename);
    return {
      __imagen: png.toString('base64'),
      ok: true, id: h.id, preview_url: url, expira, width: PREVIEW_W, height: PREVIEW_H, size_bytes: png.length,
      layout: layoutPublico(L), revision,
    };
  }

  if (nombre === 'export_video') {
    if (!args.id) fallar('Falta «id».');
    const h = await resolverHistoria({ id: args.id });
    const L = await leerLayout(st, h.id);
    await prepararFuentes();
    const calc = calcularLayout(h.historia, L);
    const jobId = 'j' + Date.now().toString(36) + randomBytes(6).toString('hex');
    const job = {
      job_id: jobId, status: 'rendering', progress: 0, story_id: h.id, titulo: h.titulo,
      filename: `vidiclip_${slugDe(h.titulo)}_reel.mp4`, layout: layoutPublico(L), creado: new Date().toISOString(),
    };
    await st.setJSON(claveJob(jobId), job, { metadata: { creado: job.creado } });
    // La background function contesta 202 al instante y sigue trabajando hasta 15 min.
    const r = await fetch(new URL('/.netlify/functions/vidiclip-render-background', ctx.base), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Vidiclip-Job-Key': ctx.firmaJob(JSON.stringify(job)) },
      body: JSON.stringify(job),
    });
    if (r.status !== 202 && !r.ok) {
      await st.setJSON(claveJob(jobId), { ...job, status: 'error', error: `No arrancó el render (HTTP ${r.status})` }, { metadata: { creado: job.creado } });
      fallar(`No arrancó el render (HTTP ${r.status}).`);
    }
    return {
      ok: true, job_id: jobId, status: 'rendering', filename: job.filename,
      ...(calc.revision.ok ? {} : { aviso: 'Ojo: el layout tiene textos encimados: ' + calc.revision.encimados.join(' ') }),
    };
  }

  if (nombre === 'export_status') {
    const id = String(args.job_id || '').trim();
    if (!/^j[0-9a-z]+$/.test(id)) fallar('«job_id» inválido.');
    const job = await st.get(claveJob(id), { type: 'json' });
    if (!job) fallar('No existe ese job (o ya expiró: duran 2 días).');
    if (job.status === 'done') {
      const { url, expira } = urlFirmada(ctx.base, ctx.llave, job.carpeta, job.file.filename);
      return { ok: true, job_id: id, status: 'done', progress: 100, file: { ...job.file, download_url: url, expira } };
    }
    if (job.status === 'error') return { ok: false, job_id: id, status: 'error', error: job.error };
    // Si la background function murió sin avisar (más de 16 min), lo damos por fallido.
    if (Date.now() - Date.parse(job.creado) > 16 * 60 * 1000) {
      return { ok: false, job_id: id, status: 'error', error: 'El render no terminó a tiempo. Vuelve a llamar export_video.' };
    }
    return { ok: true, job_id: id, status: 'rendering', progress: job.progress || 0 };
  }

  if (nombre === 'export_cover') {
    if (!args.id) fallar('Falta «id».');
    const h = await resolverHistoria({ id: args.id });
    const png = await renderPortadaPng(h);
    const carpeta = 'c' + randomBytes(9).toString('hex');
    const filename = `portada_${slugDe(h.titulo)}.png`;
    await guardarArchivo(st, carpeta, filename, png, 'image/png');
    const { url, expira } = urlFirmada(ctx.base, ctx.llave, carpeta, filename);
    return { ok: true, file: { filename, download_url: url, expira, size_bytes: png.length, width: OUT_W, height: OUT_H } };
  }

  if (nombre === 'get_story_status') {
    if (!args.id) fallar('Falta «id».');
    const h = await resolverHistoria({ id: args.id }, { soloListo: false });
    return { ok: true, id: h.id, titulo: h.titulo, estado: (h.estado || '').toUpperCase(), fecha_publicacion: h.fecha_publicacion };
  }

  fallar('Herramienta desconocida: ' + nombre);
}

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Api-Key, Mcp-Session-Id, Mcp-Protocol-Version',
  'Access-Control-Max-Age': '86400',
};
const json = (cuerpo, estado, extra) => new Response(cuerpo == null ? null : JSON.stringify(cuerpo), {
  status: estado || 200,
  headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...(extra || {}) },
});

async function atender(msg, ctx) {
  const esNotificacion = !msg || msg.id === undefined || msg.id === null;
  const id = msg && msg.id;
  const responder = (result) => (esNotificacion ? null : { jsonrpc: '2.0', id, result });
  const error = (code, message) => (esNotificacion ? null : { jsonrpc: '2.0', id: id ?? null, error: { code, message } });
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return error(-32600, 'Petición JSON-RPC inválida.');
  const params = msg.params || {};

  switch (msg.method) {
    case 'initialize': {
      const pedida = String(params.protocolVersion || '');
      return responder({
        protocolVersion: VERSIONES.includes(pedida) ? pedida : VERSIONES[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'vidiclip', title: 'Vidiclip (Historias Medievales)', version: VERSION },
        instructions: 'Prepara el reel y la portada de una historia de Notion en estado LISTO (las demás se rechazan). Flujo: ping → list_stories → load_story → set_layout → ' +
          'get_preview (revisa la imagen) → export_video + export_status (baja el MP4 de download_url y verifica size_bytes) → export_cover. ' +
          'Este servidor nunca escribe en Notion ni publica en redes.',
      });
    }
    case 'ping': return responder({});
    case 'tools/list':
      return responder({ tools: HERRAMIENTAS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
    case 'tools/call': {
      const nombre = String(params.name || '');
      try {
        const r = await ejecutar(nombre, params.arguments, ctx);
        const { __imagen, ...resultado } = r;
        const content = [];
        if (__imagen) content.push({ type: 'image', data: __imagen, mimeType: 'image/png' });
        content.push({ type: 'text', text: JSON.stringify(resultado, null, 2) });
        return responder({ content, structuredContent: resultado, isError: resultado.ok === false });
      } catch (e) {
        const mensaje = e instanceof ErrorDeHerramienta ? e.message : 'Algo falló en el servidor: ' + (e && e.message ? e.message : e);
        if (!(e instanceof ErrorDeHerramienta)) console.error('[vidiclip-mcp] falló ' + nombre, e);
        const cuerpo = { ok: false, error: mensaje };
        return responder({ content: [{ type: 'text', text: JSON.stringify(cuerpo) }], structuredContent: cuerpo, isError: true });
      }
    }
    default:
      if (msg.method.startsWith('notifications/')) return null;
      return error(-32601, 'Método no soportado: ' + msg.method);
  }
}

export default async function manejar(request) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  const llave = mcpKey();
  if (!llave) return json({ ok: false, error: 'El MCP no está configurado (falta VIDICLIP_MCP_KEY).' }, 503);
  if (request.method !== 'POST') return json({ ok: false, error: 'Usa POST (Streamable HTTP, sin SSE).' }, 405, { Allow: 'POST, OPTIONS' });

  const url = new URL(request.url);
  const cab = request.headers.get('Authorization') || '';
  const dada = ((cab.startsWith('Bearer ') ? cab.slice(7) : '') || request.headers.get('X-Api-Key') || url.searchParams.get('llave') || '').trim();
  if (!mismaLlave(dada, llave)) {
    return json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Llave inválida o ausente.' } }, 401,
      { 'WWW-Authenticate': 'Bearer realm="vidiclip"' });
  }

  let cuerpo;
  try { cuerpo = JSON.parse(await request.text()); } catch {
    return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON inválido.' } }, 400);
  }
  const ctx = {
    base: url.origin,
    llave,
    firmaJob: (cuerpo) => createHash('sha256').update('vidiclip-job|' + llave + '|' + cuerpo).digest('hex'),
  };
  if (Array.isArray(cuerpo)) {
    const rs = (await Promise.all(cuerpo.map((m) => atender(m, ctx)))).filter(Boolean);
    return rs.length ? json(rs) : new Response(null, { status: 202, headers: cors });
  }
  const r = await atender(cuerpo, ctx);
  return r ? json(r) : new Response(null, { status: 202, headers: cors });
}

export const config = { path: ['/vidiclip-mcp'] };
