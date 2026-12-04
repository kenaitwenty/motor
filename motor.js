const BASE = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const KEY = process.env.SUPABASE_SECRET_KEY;
const TAMANO_LOTE = 50;
const MAX_POR_CORRIDA = 2000;

if (!BASE || !KEY) {
  console.error('Faltan variables de entorno (SUPABASE_URL, SUPABASE_SECRET_KEY)');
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

// Precarga campañas y clientes del lote en 2 consultas en lugar de 2 por envío
async function precargarDatosLote(lote, cacheCampanas) {
  const campIdsNuevos = [...new Set(lote.map((e) => e.campana_id))].filter(
    (id) => id && !cacheCampanas.has(id)
  );
  const cliIds = [...new Set(lote.map((e) => e.cliente_id))].filter(Boolean);

  const promesas = [];

  if (campIdsNuevos.length > 0) {
    promesas.push(
      api(`campanas?id=in.(${campIdsNuevos.join(',')})&select=id,variables`).then((filas) => {
        for (const c of filas || []) cacheCampanas.set(c.id, c);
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

// SIMULADO (paso previo a Meta Cloud API): arma el mensaje y devuelve el texto para guardar en envios
async function enviar(envio, campana, cliente) {
  if (!cliente || !cliente.telefono) {
    return { ok: false, error: 'cliente sin telefono valido' };
  }

  const variables = (campana && campana.variables) || {};
  const nombre = cliente.nombre ? cliente.nombre.trim() : null;

  // Armamos el texto simulado de WhatsApp
  const saludo = nombre ? `¡Hola ${nombre}!` : '¡Hola!';
  const titulo = variables.titulo || 'Tenemos una novedad';
  const detalle = variables.detalle ? `\n${variables.detalle}` : '';
  const vigencia = variables.vigencia ? `\n\n*Válido:* ${variables.vigencia}` : '';

  const textoMensaje = `${saludo} 📢 *${titulo}*${detalle}${vigencia}`;

  return {
    ok: true,
    waMessageId: `SIM-${envio.id}`,
    texto: textoMensaje,
  };
}

async function main() {
  const generados = await api('rpc/generar_envios', { method: 'POST', body: '{}' });

  let reclamados = 0;
  let enviados = 0;
  let fallidos = 0;
  const cacheCampanas = new Map();

  while (reclamados < MAX_POR_CORRIDA) {
    const lote = await api('rpc/reclamar_envios', {
      method: 'POST',
      body: JSON.stringify({ limite: TAMANO_LOTE }),
    });
    if (!lote || lote.length === 0) break;
    reclamados += lote.length;

    const mapaClientes = await precargarDatosLote(lote, cacheCampanas);

    for (const envio of lote) {
      const ahoraIso = new Date().toISOString();
      let cambio;
      try {
        const r = await enviar(
          envio,
          cacheCampanas.get(envio.campana_id),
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

  console.log(`generados: ${generados} | reclamados: ${reclamados} | enviados: ${enviados} | fallidos: ${fallidos}`);
}

main().catch((e) => {
  console.error('Error del motor:', e.message);
  process.exit(1);
});
