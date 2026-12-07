/* Descargas directas del MCP de Vidiclip:
 *   GET /vidiclip-mcp/files/<carpeta>/<archivo>?exp=…&sig=…
 *
 * Las URLs las arma el MCP (export_status, export_cover, get_preview) firmadas con
 * VIDICLIP_MCP_KEY y valen 24 h: se bajan con curl/wget sin login ni cabeceras. El archivo
 * sale por streaming desde Netlify Blobs (un MP4 de ~8 MB no cabe en una respuesta normal
 * de función, que tope en 6 MB). */
// Imports estáticos sólo para que el empaquetador de Netlify vea estas dependencias y las
// copie al zip: el núcleo (CommonJS) las pide con require() y eso no lo rastrea desde un .mjs
// (en producción fallaba con "Cannot find module '@notionhq/client'").
import '@notionhq/client';
import '@netlify/blobs';
import core from './_shared/vidiclip-mcp-core.js';

const { store, claveArchivo, firmaValida, mcpKey } = core;

export default async function manejar(request, context) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('Usa GET', { status: 405 });
  const url = new URL(request.url);
  const { carpeta, archivo } = context.params || {};
  if (!/^[pcv][0-9a-f]{18}$/.test(carpeta || '') || !/^[a-z0-9_]+\.(mp4|png)$/.test(archivo || '')) {
    return new Response('No encontrado', { status: 404 });
  }
  const ruta = `/vidiclip-mcp/files/${carpeta}/${encodeURIComponent(archivo)}`;
  if (!firmaValida(mcpKey(), ruta, url.searchParams.get('exp'), url.searchParams.get('sig'))) {
    return new Response('Enlace inválido o vencido', { status: 403 });
  }

  const st = store();
  const clave = claveArchivo(carpeta, archivo);
  const meta = await st.getMetadata(clave);
  if (!meta) return new Response('No encontrado (los archivos duran 2 días)', { status: 404 });
  const tipo = meta.metadata?.contentType || (archivo.endsWith('.mp4') ? 'video/mp4' : 'image/png');
  const headers = {
    'Content-Type': tipo,
    'Content-Disposition': `attachment; filename="${archivo}"`,
    'Cache-Control': 'private, no-store',
  };
  if (meta.metadata?.size) headers['Content-Length'] = String(meta.metadata.size);
  if (request.method === 'HEAD') return new Response(null, { status: 200, headers });

  const cuerpo = await st.get(clave, { type: 'stream' });
  if (!cuerpo) return new Response('No encontrado', { status: 404 });
  return new Response(cuerpo, { status: 200, headers });
}

export const config = { path: '/vidiclip-mcp/files/:carpeta/:archivo' };
