// Render del reel de Vidiclip (Netlify Background Function: contesta 202 al instante y
// sigue trabajando hasta 15 minutos). La lanza la herramienta export_video de
// vidiclip-mcp.mjs; el progreso y el resultado quedan en Netlify Blobs (jobs/<id>) y
// export_status los lee de ahí.
//
// Sólo acepta jobs firmados con VIDICLIP_MCP_KEY (cabecera X-Vidiclip-Job-Key), así que
// nadie de fuera puede ponerla a renderizar. Nunca escribe en Notion.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { connectLambda } = require('@netlify/blobs');
const core = require('./_shared/vidiclip-mcp-core');

// La firma cubre el cuerpo completo (el job tal cual lo armó export_video).
function firmaJob(llave, cuerpo) {
  return crypto.createHash('sha256').update('vidiclip-job|' + llave + '|' + cuerpo).digest('hex');
}

// Borra archivos y jobs de más de 2 días. Best effort.
async function limpiarViejos(st) {
  try {
    const limite = Date.now() - 2 * 24 * 3600 * 1000;
    for (const prefijo of ['files/', 'jobs/']) {
      const { blobs } = await st.list({ prefix: prefijo });
      for (const b of blobs) {
        const r = await st.getMetadata(b.key);
        const creado = Date.parse((r && r.metadata && r.metadata.creado) || '');
        if (creado && creado < limite) await st.delete(b.key);
      }
    }
  } catch (e) { console.warn('[vidiclip-render] limpieza:', e.message); }
}

exports.handler = async (event) => {
  connectLambda(event);
  const llave = core.mcpKey();
  const cuerpo = event.body || '';
  const dada = String((event.headers && (event.headers['x-vidiclip-job-key'] || event.headers['X-Vidiclip-Job-Key'])) || '');
  let job = null;
  try { job = JSON.parse(cuerpo); } catch { /* cuerpo inválido */ }
  if (!llave || !job || !/^j[0-9a-z]+$/.test(job.job_id || '') || dada !== firmaJob(llave, cuerpo)) {
    console.warn('[vidiclip-render] job rechazado');
    return { statusCode: 401 };
  }
  const jobId = job.job_id;
  const st = core.store('eventual');
  const clave = core.claveJob(jobId);
  const meta = { metadata: { creado: job.creado } };
  // Escrituras en fila: un progreso atrasado nunca pisa el «done» final.
  let fila = Promise.resolve();
  const guardar = (cambios) => {
    const foto = JSON.stringify(Object.assign(job, cambios));
    fila = fila.catch(() => {}).then(() => st.set(clave, foto, meta));
    return fila;
  };

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vidiclip-'));
  try {
    // La URL de la imagen en Notion vence en 1 h: se vuelve a leer la página justo ahora.
    const story = await core.historiaPorId(job.story_id);
    const L = core.normalizarLayout(job.layout, null);
    const r = await core.renderVideoMp4(story, L, {
      duracion: core.REEL_SEG,
      dir,
      onProgreso: (pct) => { guardar({ progress: pct }).catch(() => {}); },
    });
    const datos = fs.readFileSync(r.archivo);
    const carpeta = 'v' + crypto.randomBytes(9).toString('hex');
    await st.set(core.claveArchivo(carpeta, job.filename), datos, {
      metadata: { contentType: 'video/mp4', size: datos.length, creado: new Date().toISOString() },
    });
    await guardar({
      status: 'done', progress: 100, carpeta,
      file: {
        filename: job.filename, size_bytes: datos.length, duration_sec: r.duration_sec,
        fps: r.fps, fps_mode: r.fps_mode, frames: r.frames, width: r.width, height: r.height,
        codec: 'h264', sha256: crypto.createHash('sha256').update(datos).digest('hex'),
      },
      terminado: new Date().toISOString(),
    });
    console.log(`[vidiclip-render] ${jobId} listo: ${job.filename} ${datos.length} bytes`);
  } catch (e) {
    console.error('[vidiclip-render] ' + jobId + ' falló', e);
    await guardar({ status: 'error', error: e instanceof core.ErrorDeHerramienta ? e.message : 'El render falló: ' + e.message }).catch(() => {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  await limpiarViejos(st);
  return { statusCode: 200 };
};
