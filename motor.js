const BASE = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const KEY = process.env.SUPABASE_SECRET_KEY;
// Por defecto corre en modo simulado para evitar envíos pagos accidentales.
// Para enviar por Meta Cloud API, definir MODO_SIMULADO=false y META_WHATSAPP_TOKEN.
const MODO_SIMULADO = (process.env.MODO_SIMULADO ?? 'true').toLowerCase() !== 'false';
const META_TOKEN = process.env.META_WHATSAPP_TOKEN || '';
const META_API_VERSION = process.env.META_API_VERSION || 'v21.0';
const TAMANO_LOTE = 50;
const MAX_POR_CORRIDA = 2000;

if (!BASE || !KEY) {
  console.error('Faltan variables de entorno (SUPABASE_URL, SUPABASE_SECRET_KEY)');
  process.exit(1);
}

if (!MODO_SIMULADO && !META_TOKEN) {
  console.error('MODO_SIMULADO=false requiere META_WHATSAPP_TOKEN');
  process.exit(1);
}

const headers = {
  apikey: KEY,
  'Content-Type': 'application/json',
  ...(KEY.startsWith('eyJ') ? { Authorization: `Bearer ${KEY}` } : {}),
};

// Nunca se incluye el cuerpo de la respuesta en los errores (podría tener datos de clientes)
async function api(path, options = {}) {
  const res = await fetch(`${BASE}/rest/v1/${path}`, {
    ...options,
    headers: { ...headers, ...(options.headers || {}) },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} en ${path.split('?')[0]}`);
  const texto = await res.text();
  return texto ? JSON.parse(texto) : null;
}

// Convierte el teléfono guardado a formato internacional solo dígitos que exige Meta (ej: 5493425123456)
function telefonoParaMeta(tel) {
  if (!tel) return null;
  const texto = String(tel).trim();
  const teniaMas = texto.startsWith('+');
  let d = texto.replace(/\D/g, '');
  if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  if (d.length === 10) return '549' + d;
  if (d.length === 12 && d.startsWith('54')) return '549' + d.slice(2);
  if (d.length === 13 && d.startsWith('549')) return d;
  if (teniaMas && d.length >= 10 && d.length <= 15) return d;
  return null;
}

// Meta rechaza saltos de línea, tabs o 4+ espacios seguidos dentro de parámetros de plantilla
function limpiarParametroMeta(valor, fallback = '-') {
  const limpio = String(valor ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/ {4,}/g, '   ')
    .trim();
  return limpio || fallback;
}

function armarTextoPreview(campana, cliente) {
  const variables = (campana && campana.variables) || {};
  const nombre = cliente && cliente.nombre ? cliente.nombre.trim() : null;
  const saludo = nombre ? `¡Hola ${nombre}!` : '¡Hola!';
  const titulo = variables.titulo || 'Tenemos una novedad';
  const detalle = variables.detalle ? `\n${variables.detalle}` : '';
  const vigencia = variables.vigencia ? `\n\n*Válido:* ${variables.vigencia}` : '';
  return `${saludo} 📢 *${titulo}*${detalle}${vigencia}`;
}

// Precarga campañas (+ plantilla), negocios y clientes del lote en hasta 3 consultas por lote
async function precargarDatosLote(lote, cacheCampanas, cacheNegocios) {
  const campIdsNuevos = [...new Set(lote.map((e) => e.campana_id))].filter(
    (id) => id && !cacheCampanas.has(id)
  );
  const negIdsNuevos = [...new Set(lote.map((e) => e.negocio_id))].filter(
    (id) => id && !cacheNegocios.has(id)
  );
  const cliIds = [...new Set(lote.map((e) => e.cliente_id))].filter(Boolean);

  const promesas = [];

  if (campIdsNuevos.length > 0) {
    promesas.push(
      api(
        `campanas?id=in.(${campIdsNuevos.join(',')})&select=id,variables,plantillas(nombre_meta,idioma,variables,estado_meta)`
      ).then((filas) => {
        for (const c of filas || []) cacheCampanas.set(c.id, c);
      })
    );
  }

  if (negIdsNuevos.length > 0) {
    promesas.push(
      api(`negocios?id=in.(${negIdsNuevos.join(',')})&select=id,phone_number_id`).then((filas) => {
        for (const n of filas || []) cacheNegocios.set(n.id, n);
      })
    );
  }

  const mapaClientes = new Map();
  if (cliIds.length > 0) {
    promesas.push(
      api(`clientes?id=in.(${cliIds.join(',')})&select=id,nombre,telefono`).then((filas) => {
        for (const cli of filas || []) mapaClientes.set(cli.id, cli);
      })
    );
  }

  await Promise.all(promesas);
  return mapaClientes;
}

// Envío simulado (sin costo): valida datos, arma texto y devuelve ID simulado
function enviarSimulado(envio, campana, cliente) {
  const destino = telefonoParaMeta(cliente && cliente.telefono);
  if (!destino) {
    return { ok: false, error: 'cliente sin telefono valido' };
  }
  return {
    ok: true,
    waMessageId: `SIM-${envio.id}`,
    texto: armarTextoPreview(campana, cliente),
  };
}

// Envío real por Meta WhatsApp Cloud API (usa plantilla aprobada + variables de campaña)
async function enviarMeta(envio, campana, negocio, cliente) {
  const destino = telefonoParaMeta(cliente && cliente.telefono);
  if (!destino) {
    return { ok: false, error: 'cliente sin telefono valido para Meta' };
  }

  if (!negocio || !negocio.phone_number_id) {
    return { ok: false, error: 'negocio sin phone_number_id configurado' };
  }

  const plantilla = campana && campana.plantillas;
  if (!plantilla || !plantilla.nombre_meta) {
    return { ok: false, error: 'campana sin plantilla de Meta asociada' };
  }

  const variables = (campana && campana.variables) || {};
  const nombreMeta = plantilla.nombre_meta.trim();
  const idioma = nombreMeta === 'hello_world' ? 'en_US' : (plantilla.idioma || 'es_AR');

  const templatePayload = {
    name: nombreMeta,
    language: { code: idioma },
  };

  // Las plantillas con variables envían sus parámetros en el orden definido en plantillas.variables
  const clavesVars = Array.isArray(plantilla.variables) ? plantilla.variables : [];
  if (nombreMeta !== 'hello_world' && clavesVars.length > 0) {
    const parameters = clavesVars.map((clave) => {
      let valor;
      if (clave === 'nombre') {
        valor = cliente && cliente.nombre ? cliente.nombre : 'cliente';
      } else {
        valor = variables[clave];
      }
      const fallback = clave === 'vigencia' ? 'Válido en el local' : '-';
      return {
        type: 'text',
        text: limpiarParametroMeta(valor, fallback),
      };
    });
    templatePayload.components = [{ type: 'body', parameters }];
  }

  const res = await fetch(
    `https://graph.facebook.com/${META_API_VERSION}/${negocio.phone_number_id}/messages`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${META_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: destino,
        type: 'template',
        template: templatePayload,
      }),
    }
  );

  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }

  if (!res.ok) {
    const codigo = data && data.error && data.error.code ? data.error.code : res.status;
    const msg =
      data && data.error && data.error.message
        ? String(data.error.message).slice(0, 180)
        : `HTTP ${res.status}`;
    return { ok: false, error: `Meta (${codigo}): ${msg}` };
  }

  const waMessageId = data && data.messages && data.messages[0] && data.messages[0].id;
  if (!waMessageId) {
    return { ok: false, error: 'Meta respondio sin id de mensaje' };
  }

  return {
    ok: true,
    waMessageId,
    texto: armarTextoPreview(campana, cliente),
  };
}

async function enviar(envio, campana, negocio, cliente) {
  if (MODO_SIMULADO) {
    return enviarSimulado(envio, campana, cliente);
  }
  return enviarMeta(envio, campana, negocio, cliente);
}

async function main() {
  const generados = await api('rpc/generar_envios', { method: 'POST', body: '{}' });

  let reclamados = 0;
  let enviados = 0;
  let fallidos = 0;
  const cacheCampanas = new Map();
  const cacheNegocios = new Map();

  while (reclamados < MAX_POR_CORRIDA) {
    const lote = await api('rpc/reclamar_envios', {
      method: 'POST',
      body: JSON.stringify({ limite: TAMANO_LOTE }),
    });
    if (!lote || lote.length === 0) break;
    reclamados += lote.length;

    const mapaClientes = await precargarDatosLote(lote, cacheCampanas, cacheNegocios);

    for (const envio of lote) {
      const ahoraIso = new Date().toISOString();
      let cambio;
      try {
        const r = await enviar(
          envio,
          cacheCampanas.get(envio.campana_id),
          cacheNegocios.get(envio.negocio_id),
          mapaClientes.get(envio.cliente_id)
        );
        cambio = r.ok
          ? {
              estado: 'enviado',
              wa_message_id: r.waMessageId,
              texto: r.texto,
              enviado_en: ahoraIso,
              actualizado_en: ahoraIso,
              error: null,
            }
          : {
              estado: 'fallido',
              error: r.error || 'error desconocido',
              actualizado_en: ahoraIso,
            };
      } catch {
        cambio = {
          estado: 'fallido',
          error: 'excepcion al enviar',
          actualizado_en: ahoraIso,
        };
      }
      await api(`envios?id=eq.${envio.id}`, {
        method: 'PATCH',
        body: JSON.stringify(cambio),
      });
      if (cambio.estado === 'enviado') enviados++;
      else fallidos++;
    }
  }

  const etiquetaModo = MODO_SIMULADO ? 'MODO SIMULADO' : 'MODO META';
  console.log(
    `[${etiquetaModo}] generados: ${generados} | reclamados: ${reclamados} | enviados: ${enviados} | fallidos: ${fallidos}`
  );
}

main().catch((e) => {
  console.error('Error del motor:', e.message);
  process.exit(1);
});
