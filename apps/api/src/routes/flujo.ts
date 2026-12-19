import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { tieneAnticipo, MSG_ANTICIPO } from './cobranza.js';
import { z } from 'zod';
import { q, tx, uno, num, type Cliente } from '../db.js';
import { autenticar, exigir, error, proyectarCostos } from '../seguridad.js';
import { auditar } from '../auditoria.js';
import { emitirEvento, guardarPdf } from './sistema.js';
import { avisar, notificar, resolver } from './notificaciones.js';

import { presentacionesDe, congelarReceta } from './operaciones.js';
import { preciosCliente, escalar } from '../precios.js';
import { enCartera, pedidoVisible, vendedorDe } from '../cartera.js';

/**
 * Flujo operativo del PDF (Fig. 2): el cliente registra su pedido → Producción consolida y
 * genera la OP con el requerimiento de insumos → (cierre de OP y venta en operaciones.ts).
 */

const fallo = (status: number, mensaje: string) => Object.assign(new Error(mensaje), { status });
const hoyLima = () => new Date(Date.now() - 5 * 3_600_000).toISOString().slice(0, 10);

export type Criterio = 'PROPORCIONAL' | 'LOTES_COMPLETOS';

/**
 * Lotes de una orden (RN-18/19): equivalentes = cantidad ÷ unidades esperadas por lote;
 * con "lotes completos" se redondea hacia arriba. Devuelve unidades que se obtendrían y masa.
 */
/** Consumo de un insumo que se usa entero: 0.25 huevo → 1 (con tolerancia a decimales de la receta). */
export const usarEntero = (cantidad: number, entero: boolean) => (entero && cantidad > 0 ? Math.ceil(cantidad - 1e-6) : cantidad);

export async function calcularOrden(productoId: string, cantidad: number, criterio: Criterio) {
  const r = await uno<Record<string, string>>(
    `SELECT r.id, r.producto, r.merma_estandar, r.unidades_esperadas, r.masa_lote_kg, r.costo_lote
     FROM core.receta r WHERE r.producto_id = $1 AND r.estado = 'VIGENTE'`, [productoId]);
  if (!r || !(num(r.unidades_esperadas) > 0)) return null;
  const porLote = num(r.unidades_esperadas);
  const equivalentes = cantidad / porLote;
  const lotes = criterio === 'LOTES_COMPLETOS' ? Math.ceil(equivalentes - 1e-9) : equivalentes;
  const lineas = await q<Record<string, string>>(`
    SELECT i.id, i.nombre, i.unidad_inventario unidad, i.stock, i.cpp, i.consumo_entero, d.cantidad * core.factor_inventario(i.id) cantidad
    FROM core.receta_detalle d JOIN core.insumo i ON i.id = d.insumo_id WHERE d.receta_id = $1 ORDER BY d.orden`, [r.id]);
  // RN-20: consumo = cantidad de receta × lotes · RN-21: saldo = stock − consumo; negativo = FALTA.
  const insumos = lineas.map((l) => {
    // Insumo que se usa entero (huevos): no se fracciona, se redondea hacia arriba.
    const necesario = usarEntero(num(l.cantidad) * lotes, l.consumo_entero as unknown as boolean), stock = num(l.stock), saldo = stock - necesario;
    return {
      insumoId: l.id, insumo: l.nombre, unidad: l.unidad, necesario: Math.round(necesario * 10000) / 10000,
      costo: Math.round(necesario * num(l.cpp) * 100) / 100, stock, saldo: Math.round(saldo * 10000) / 10000,
      falta: Math.max(0, Math.round(-saldo * 10000) / 10000), estado: saldo < -1e-9 ? 'FALTA' : 'OK',
    };
  });
  return {
    recetaId: r.id, producto: r.producto, mermaEstandar: num(r.merma_estandar), criterio,
    unidadesPorLote: Math.round(porLote * 100) / 100, lotesEquivalentes: Math.round(equivalentes * 1000) / 1000,
    lotes: Math.round(lotes * 1000) / 1000, unidadesObtenidas: Math.round(lotes * porLote * 10) / 10,
    masaKg: Math.round(lotes * num(r.masa_lote_kg) * 1000) / 1000,
    costoInsumos: Math.round(insumos.reduce((s, i) => s + i.costo, 0) * 100) / 100, insumos,
  };
}

const hoyMasDias = (ms: number) => new Date(Date.now() - 5 * 3_600_000 + ms).toISOString();

/* ------------------------------------------------ turnos de producción y franjas de entrega (Informe QA #02) */
// Día 06:00–15:00 produce las entregas de la tarde del mismo día; Noche desde las 20:00 produce las de la mañana siguiente.
// Las horas son del catálogo (Maestros → Tablas auxiliares → Turnos de producción). Momentos como texto 'YYYY-MM-DD HH:MM' (Lima).
export type TurnoCat = { codigo: string; nombre: string; entrega: string | null; dia_anterior: boolean; hora_inicio: string | null; hora_fin: string | null };
export const momentoLima = () => { const a = hoyMasDias(0); return `${a.slice(0, 10)} ${a.slice(11, 16)}`; };
export const masDias = (f: string, n: number) => new Date(Date.parse(`${f}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
export const turnosActivos = () => q<TurnoCat>('SELECT codigo, nombre, entrega, dia_anterior, hora_inicio, hora_fin FROM core.turno_produccion WHERE activo ORDER BY orden, codigo');
/** 20:00 → «08:00 p.m.» */
export const hora12 = (h: string) => { const [x, m] = h.split(':').map(Number); return `${String(x % 12 || 12).padStart(2, '0')}:${String(m).padStart(2, '0')} ${x < 12 ? 'a.m.' : 'p.m.'}`; };

/** Cuándo empieza y termina la producción de las entregas de `fecha` en ese turno (la noche produce la víspera y cruza la medianoche). */
export function ventanaTurno(t: TurnoCat, fecha: string) {
  const dia = t.dia_anterior ? masDias(fecha, -1) : fecha;
  const cruza = !!t.hora_inicio && !!t.hora_fin && t.hora_fin <= t.hora_inicio;
  return { inicio: t.hora_inicio ? `${dia} ${t.hora_inicio}` : null, fin: t.hora_fin ? `${cruza ? masDias(dia, 1) : dia} ${t.hora_fin}` : null };
}

/** Fecha de entrega que el turno produce ahora (o en su próxima ventana): la primera cuya producción aún no terminó. */
export function fechaDelTurno(t: TurnoCat, ahora = momentoLima()) {
  const hoy = ahora.slice(0, 10);
  for (let n = 0; n < 3; n++) { const f = masDias(hoy, n), v = ventanaTurno(t, f); if (!v.fin || ahora < v.fin) return f; }
  return masDias(hoy, 1);
}

type HojaTurno = { fecha: string; turno: string | null; creada: string };
/** ¿Ya se cerró ese turno para esa fecha? Un lote cerrado antes de la hora de inicio del turno no cuenta (igual que core.entrega_libre). */
const hojaCierra = (hojas: HojaTurno[], fecha: string, t: TurnoCat) => {
  const inicio = ventanaTurno(t, fecha).inicio;
  return hojas.some((h) => h.fecha === fecha && (h.turno === null || h.turno === t.codigo) && (!inicio || h.creada >= inicio));
};
const leerHojas = (desde: string) => q<HojaTurno>(`SELECT fecha::text fecha, turno, to_char(creado_en AT TIME ZONE 'America/Lima', 'YYYY-MM-DD HH24:MI') creada
  FROM core.hoja_produccion WHERE fecha >= $1::date`, [desde]);

/**
 * Franjas que el cliente puede elegir, en orden cronológico (mañana antes que tarde). Una franja se cierra cuando Producción
 * cierra los pedidos de ese turno (ya hay hoja) o cuando termina el horario del turno que la produce.
 * Horizonte (Informe QA #02): hasta el día siguiente completo, y al menos dos opciones (máx. 1,5 días). `todas`: sin horizonte.
 */
export async function franjasEntrega(op: { todas?: boolean; minima?: string } = {}) {
  const ahora = momentoLima(), hoy = ahora.slice(0, 10);
  const ts = (await turnosActivos()).filter((t) => t.entrega);
  const hojas = await leerHojas(hoy);
  const libres: Array<{ codigo: string; nombre: string; entrega: string; fecha: string; inicio: string | null }> = [];
  for (let n = 0; n < 8; n++) {
    const fecha = masDias(hoy, n);
    if (op.minima && fecha < op.minima) continue;
    for (const t of ts) {
      const v = ventanaTurno(t, fecha);
      if (hojaCierra(hojas, fecha, t) || (v.fin && ahora >= v.fin)) continue;
      libres.push({ codigo: t.codigo, nombre: t.nombre, entrega: t.entrega!, fecha, inicio: v.inicio });
    }
  }
  libres.sort((a, b) => a.fecha.localeCompare(b.fecha) || (a.inicio ?? '').localeCompare(b.inicio ?? ''));
  if (op.todas) return libres;
  const lista = libres.filter((f) => f.fecha <= masDias(hoy, 1));
  while (lista.length < 2 && lista.length < libres.length) lista.push(libres[lista.length]);
  return lista;
}

/** Turno que toca en la hoja: el de la ventana en curso o la próxima, saltando el que ya se cerró (tras el día pasa a la noche). */
export async function turnoDeLaHoja(): Promise<{ turno: TurnoCat; fecha: string } | null> {
  const ahora = momentoLima();
  const ts = await turnosActivos();
  if (!ts.length) return null;
  const hojas = await leerHojas(masDias(ahora.slice(0, 10), -1));
  const c = ts.map((t) => ({ turno: t, fecha: fechaDelTurno(t, ahora) })).map((x) => ({ ...x, inicio: ventanaTurno(x.turno, x.fecha).inicio ?? '9999', cerrado: hojaCierra(hojas, x.fecha, x.turno) }));
  const abiertos = c.filter((x) => !x.cerrado).sort((a, b) => a.inicio.localeCompare(b.inicio));
  const x = abiertos[0] ?? c[0];
  return { turno: x.turno, fecha: x.fecha };
}

/** Informe QA #02, caso 06: los pedidos de un turno se cierran (empieza su producción) solo desde su hora de inicio y para la fecha que produce. */
export function puedeIniciarTurno(t: TurnoCat, fecha: string, ahora = momentoLima()): string | null {
  if (!t.hora_inicio) return null;
  const esperada = fechaDelTurno(t, ahora);
  if (fecha !== esperada) return `El turno ${t.nombre.toLowerCase()} produce ahora las entregas del ${esperada.split('-').reverse().join('/')}.`;
  const v = ventanaTurno(t, fecha);
  return v.inicio && ahora < v.inicio ? `Turno ${t.nombre.toLowerCase()}: disponible a partir de las ${hora12(t.hora_inicio)}` : null;
}

/** Entrega al día siguiente; el mismo día si se pide antes de la hora de corte (parámetro administrable). */
export async function fechaEntregaSugerida(horasMinimas = 0, turno: string | null = null): Promise<string> {
  const corte = (await uno<{ valor: string }>("SELECT valor FROM core.parametro WHERE clave = 'hora_corte_mismo_dia'"))?.valor ?? '00:00';
  const ahora = hoyMasDias(0);
  const base = ahora.slice(11, 16) < corte ? ahora.slice(0, 10) : hoyMasDias(86_400_000).slice(0, 10);
  // Un producto con anticipación propia corre la entrega en lugar de rechazar el pedido.
  const minima = hoyMasDias(horasMinimas * 3_600_000).slice(0, 10);
  // Word 04: iniciada la producción de una fecha (ya tiene hoja), los pedidos nuevos pasan a la siguiente.
  // Con turno (Informe QA/UX): cerrado ese turno, el pedido pasa al mismo turno del día siguiente; los otros turnos siguen abiertos.
  if (turno) {
    const f = (await franjasEntrega({ todas: true, minima })).find((x) => x.codigo === turno);
    if (f) return f.fecha;
    return (await uno<{ f: string }>('SELECT core.entrega_libre($1::date, $2)::text f', [base > minima ? base : minima, turno]))!.f;
  }
  return (await uno<{ f: string }>('SELECT core.entrega_libre($1::date)::text f', [base > minima ? base : minima]))!.f;
}

/**
 * Informe QA/UX: push a los clientes para que hagan su pedido, al llegar la hora «aviso desde» de cada turno
 * (noche 20:00, día 07:00; administrable). Una vez por turno y día (core.aviso_turno_enviado); dice la fecha de entrega
 * que tendría el pedido, que ya considera si Producción cerró el turno.
 */
export async function despacharAvisosTurno(): Promise<void> {
  const ahora = hoyMasDias(0), hora = ahora.slice(11, 16), dia = ahora.slice(0, 10);
  const ts = await q<{ codigo: string; nombre: string; entrega: string; aviso_desde: string; hora_fin: string | null }>(
    `SELECT codigo, nombre, entrega, aviso_desde, hora_fin FROM core.turno_produccion WHERE activo AND entrega IS NOT NULL AND aviso_desde IS NOT NULL`);
  for (const t of ts) {
    // Desde la hora de aviso hasta el fin del turno, o hasta medianoche si el turno la cruza (noche): así sale una sola vez por día.
    if (hora < t.aviso_desde || (t.hora_fin && t.hora_fin > t.aviso_desde && hora >= t.hora_fin)) continue;
    const nuevo = await uno('INSERT INTO core.aviso_turno_enviado (turno, dia) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING turno', [t.codigo, dia]);
    if (!nuevo) continue;
    const f = (await franjasEntrega({ todas: true })).find((x) => x.codigo === t.codigo);
    if (!f) continue;
    const fecha = f.fecha.split('-').reverse().join('/');
    const clientes = await q<{ id: string }>(`SELECT id FROM core.usuario WHERE cliente_id IS NOT NULL AND estado = 'ACTIVO'`);
    await notificar(clientes.map((u) => ({ usuarioId: u.id })), { tipo: 'pedido', titulo: `Haz tu pedido para la ${t.entrega.toLowerCase()} del ${fecha}`,
      cuerpo: `Ya puedes pedir. Se recibe hasta que Producción cierre el turno ${t.nombre.toLowerCase()}; después pasa al día siguiente.`, ruta: '/catalogo' });
  }
}

/** Turno elegido para la entrega: activo y ofrecido al cliente (tiene franja de entrega). */
async function turnoEntrega(c: Cliente, codigo: string) {
  const t = (await c.query<{ codigo: string; nombre: string; entrega: string }>('SELECT codigo, nombre, entrega FROM core.turno_produccion WHERE codigo = $1 AND activo AND entrega IS NOT NULL', [codigo])).rows[0];
  if (!t) throw Object.assign(new Error('Ese turno de entrega no existe o está inactivo.'), { status: 422 });
  return t;
}

type ItemPedido = { productoId: string; cantidad: number; presentacion?: string; promocionId?: string };
type LineaPedido = ItemPedido & { unidades: number; precioUnidad: number; importe: number; nombre: string; precioLista?: number };

/**
 * Valida productos, presentaciones y promociones contra la base y calcula el precio de cada línea. El cliente nunca fija el precio.
 * Precio: el de la lista del cliente (o el del catálogo); la oferta vale para todos y manda sobre la lista.
 */
async function armarLineas(c: Cliente, items: ItemPedido[], clienteId: string) {
  const ids = [...new Set(items.map((i) => i.productoId))];
  const prods = await c.query<{ id: string; nombre: string; precio_con_igv: string; anticipacion_horas: number }>(
    "SELECT id, nombre, precio_con_igv, anticipacion_horas FROM core.producto WHERE id = ANY($1::uuid[]) AND estado = 'ACTIVO' AND insumo_id IS NULL", [ids]);
  if (prods.rowCount !== ids.length) throw Object.assign(new Error('Hay un producto inexistente o inactivo.'), { status: 422 });
  const mapa = new Map(prods.rows.map((x) => [x.id, x]));
  const pres = await presentacionesDe(c, items);
  const lista = await preciosCliente(clienteId, c);
  const hoy = hoyMasDias(0).slice(0, 10);
  const lineas: LineaPedido[] = [];
  for (const i of items) {
    const p = mapa.get(i.productoId)!;
    const catalogo = num(p.precio_con_igv), unidad = lista.get(i.productoId) ?? catalogo;
    if (i.promocionId) {
      if (items.some((x) => x.productoId === i.productoId && x !== i)) throw Object.assign(new Error(`${p.nombre} va una sola vez: con promoción o sin ella.`), { status: 422 });
      const promo = (await c.query<{ precio_con_igv: string }>('SELECT precio_con_igv FROM core.promocion WHERE id = $1 AND producto_id = $2 AND activa AND $3::date BETWEEN desde AND hasta', [i.promocionId, i.productoId, hoy])).rows[0];
      if (!promo) throw Object.assign(new Error(`La promoción de ${p.nombre} ya no está vigente.`), { status: 409 });
      lineas.push({ ...i, nombre: p.nombre, presentacion: undefined, unidades: i.cantidad, precioUnidad: num(promo.precio_con_igv), importe: num(promo.precio_con_igv) * i.cantidad, precioLista: unidad });
    } else if (!i.presentacion) {
      lineas.push({ ...i, nombre: p.nombre, unidades: i.cantidad, precioUnidad: unidad, importe: unidad * i.cantidad, precioLista: unidad });
    } else {
      const x = pres.get(`${i.productoId}|${i.presentacion}`);
      if (!x) throw Object.assign(new Error(`${p.nombre} no se vende en la presentación ${i.presentacion}.`), { status: 422 });
      const paquete = escalar(x.precio, catalogo, lista.get(i.productoId));
      lineas.push({ ...i, nombre: p.nombre, unidades: i.cantidad * x.equivalencia, precioUnidad: paquete / x.equivalencia, importe: paquete * i.cantidad, precioLista: paquete / x.equivalencia });
    }
  }
  return { lineas, total: lineas.reduce((s, i) => s + i.importe, 0), horas: Math.max(0, ...prods.rows.map((x) => Number(x.anticipacion_horas))) };
}

/** Unidades de una promoción ya tomadas en pedidos vivos (lo cancelado o rechazado vuelve a la oferta). */
const TOMADAS = `coalesce((SELECT sum(d.cantidad) FROM core.pedido_detalle d JOIN core.pedido k ON k.id = d.pedido_id
  WHERE d.promocion_id = $1 AND k.estado NOT IN ('CANCELADO','RECHAZADO')), 0)`;

/**
 * Las promociones venden lo que hay: se reserva al pedir y no pasa a producción. Respeta las unidades ofrecidas
 * (si la promoción las limita) y el stock libre. Devuelve las que se acaban de agotar para avisar a los clientes.
 */
async function reservarPromos(c: Cliente, lineas: LineaPedido[]): Promise<Array<{ id: string; titulo: string }>> {
  const agotadas: Array<{ id: string; titulo: string }> = [];
  for (const l of lineas.filter((x) => x.promocionId).sort((a, b) => a.productoId.localeCompare(b.productoId))) {
    await c.query('SELECT 1 FROM core.producto WHERE id = $1 FOR UPDATE', [l.productoId]);
    // La fila de la promoción se bloquea: dos clientes no pueden tomar la última unidad a la vez.
    const pr = (await c.query<{ titulo: string; cantidad: number | null; tomadas: string }>(
      `SELECT titulo, cantidad, ${TOMADAS} tomadas FROM core.promocion WHERE id = $1 FOR UPDATE`, [l.promocionId])).rows[0];
    // Libre = stock − apartado − vencido (el pan vencido no se ofrece: Almacén lo retira).
    const libre = num((await c.query<{ n: string }>('SELECT core.stock_libre($1) n', [l.productoId])).rows[0].n);
    const disponible = pr.cantidad == null ? libre : Math.min(libre, pr.cantidad - num(pr.tomadas));
    if (disponible + 1e-6 < l.unidades) {
      throw Object.assign(new Error(disponible < 1 ? `La promoción «${pr.titulo}» ya se agotó.` : `Solo quedan ${Math.floor(disponible)} de ${l.nombre} en promoción.`), { status: 409 });
    }
    await c.query('UPDATE core.producto SET reservado = reservado + $2 WHERE id = $1', [l.productoId, l.unidades]);
    if (disponible - l.unidades < 1 - 1e-6) {
      const r = await c.query('UPDATE core.promocion SET agotada_en = now() WHERE id = $1 AND agotada_en IS NULL RETURNING id', [l.promocionId]);
      if (r.rowCount) agotadas.push({ id: l.promocionId!, titulo: pr.titulo });
    }
  }
  return agotadas;
}

/** Aviso a todos los clientes con cuenta: la oferta ya no está (otro cliente se la llevó). */
export function avisarAgotadas(agotadas: Array<{ titulo: string }>) {
  for (const a of agotadas) {
    void q<{ id: string }>(`SELECT u.id FROM core.usuario u JOIN core.cliente c ON c.id = u.cliente_id WHERE u.estado = 'ACTIVO' AND c.estado = 'ACTIVO'`)
      .then((cuentas) => avisar(cuentas.map((u) => ({ usuarioId: u.id })), { tipo: 'promocion', titulo: `Promoción agotada: ${a.titulo}`,
        cuerpo: 'Otro cliente ya tomó las unidades de esta oferta. ¡Atento a las próximas!', ruta: '/catalogo' }))
      .catch(() => {});
  }
}

export async function liberarPromos(c: Cliente, pedidoId: string) {
  for (const l of (await c.query<{ producto_id: string; cantidad: string }>('SELECT producto_id, sum(cantidad) cantidad FROM core.pedido_detalle WHERE pedido_id = $1 AND promocion_id IS NOT NULL GROUP BY producto_id ORDER BY producto_id', [pedidoId])).rows) {
    await c.query('UPDATE core.producto SET reservado = greatest(reservado - $2, 0) WHERE id = $1', [l.producto_id, l.cantidad]);
  }
  // Lo devuelto vuelve a la oferta: deja de estar agotada (se llama ya con el pedido cancelado o por corregir).
  await c.query(`UPDATE core.promocion SET agotada_en = NULL WHERE agotada_en IS NOT NULL
    AND id IN (SELECT promocion_id FROM core.pedido_detalle WHERE pedido_id = $1 AND promocion_id IS NOT NULL)`, [pedidoId]);
}

/**
 * RN-29 / APT-04: un pedido listo aparta su pan (lo de promoción ya está apartado, salvo `todas`: al volver de un despacho
 * anulado, que liberó todo). Solo cuenta el pan que se puede vender (sin lo vencido). Sin stock: error, o false si no es estricto.
 * `lote`: lo recién producido para los pedidos de una hoja. Es suyo aunque el stock libre salga menor (el pan vencido que además
 * está apartado para otro pedido se resta dos veces en core.stock_libre); se descuenta a medida que se reparte.
 */
export async function reservarListo(c: Cliente, pedidoId: string, estricto = false, todas = false, lote?: Map<string, number>): Promise<boolean> {
  const lineas = (await c.query<{ producto_id: string; producto: string; cantidad: string }>(
    `SELECT producto_id, producto, sum(cantidad) cantidad FROM core.pedido_detalle WHERE pedido_id = $1 AND ($2 OR promocion_id IS NULL)
     GROUP BY producto_id, producto ORDER BY producto_id`, [pedidoId, todas])).rows;
  for (const l of lineas) {
    await c.query('SELECT 1 FROM core.producto WHERE id = $1 FOR UPDATE', [l.producto_id]);
    const s = (await c.query<{ libre: string; sin_apartar: string }>('SELECT core.stock_libre(id) libre, stock - reservado sin_apartar FROM core.producto WHERE id = $1', [l.producto_id])).rows[0];
    const disponible = Math.max(num(s.libre), Math.min(lote?.get(l.producto_id) ?? 0, num(s.sin_apartar)));
    if (disponible + 1e-6 < num(l.cantidad)) {
      if (!estricto) return false;
      throw Object.assign(new Error(`No alcanza el pan de ${l.producto} para completar este pedido desde el almacén: hay ${Math.floor(disponible)} libres y el pedido lleva ${num(l.cantidad).toFixed(0)}. `
        + 'Un pedido de producción pasa a Listo solo al grabar la producción en la Hoja de producción.'), { status: 409 });
    }
  }
  for (const l of lineas) {
    await c.query('UPDATE core.producto SET reservado = reservado + $2 WHERE id = $1', [l.producto_id, l.cantidad]);
    lote?.set(l.producto_id, Math.max(0, (lote.get(l.producto_id) ?? 0) - num(l.cantidad)));
  }
  return true;
}

/** Parámetros administrables (Seguridad → Parámetros). */
export const parametro = async (clave: string) => (await uno<{ valor: string }>('SELECT valor FROM core.parametro WHERE clave = $1', [clave]))?.valor;
export const parametroSi = async (clave: string) => (await parametro(clave)) === 'true';

/** La principal (registro o ficha que mantiene la empresa) va primero y no se borra desde la app; luego las guardadas. */
export const direccionesDe = (cli: string) => q<{ id: string | null; alias: string; direccion: string; referencia: string; telefono: string; principal: boolean }>(
  `SELECT id, alias, direccion, referencia, telefono, principal FROM (
     SELECT NULL::text id, direccion_alias alias, direccion, direccion_referencia referencia, direccion_telefono telefono, true principal, NULL::timestamptz creado_en
       FROM core.cliente WHERE id = $1 AND length(trim(direccion)) >= 5
     UNION ALL SELECT id::text, alias, direccion, coalesce(referencia, ''), telefono, false, creado_en FROM core.direccion_cliente WHERE cliente_id = $1) d
   ORDER BY principal DESC, creado_en`, [cli]);
export const maxDirecciones = async () => {
  const v = Number(await parametro('cliente_max_direcciones'));
  return Number.isInteger(v) && v >= 1 ? v : 4;
};

/** La dirección de un pedido se elige de las registradas del cliente; no se escribe a mano. */
async function exigirDireccionDelCliente(clienteId: string, direccion: string, esCliente: boolean) {
  if (!direccion) return;
  const suyas = (await direccionesDe(clienteId)).map((x) => x.direccion.trim().toLowerCase());
  if (!suyas.includes(direccion.trim().toLowerCase())) {
    throw Object.assign(new Error(esCliente ? 'Elige una de tus direcciones de entrega (agrégala en Mi perfil si no está).'
      : 'Elige una de las direcciones del cliente (agrégala en Maestros → Clientes si no está).'), { status: 422 });
  }
}

async function guardarLineas(c: Cliente, pedidoId: string, lineas: LineaPedido[]) {
  for (const i of lineas) {
    await c.query(`INSERT INTO core.pedido_detalle (pedido_id, producto_id, producto, cantidad, precio_con_igv, presentacion_codigo, cantidad_presentacion, promocion_id, precio_lista)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [pedidoId, i.productoId, i.nombre, i.unidades, i.precioUnidad.toFixed(4), i.presentacion ?? null, i.presentacion ? i.cantidad : null, i.promocionId ?? null,
        i.precioLista === undefined ? null : i.precioLista.toFixed(4)]);
  }
}

export async function rutasFlujo(app: FastifyInstance) {
  // Cuándo llegaría un pedido hecho ahora: el cliente lo ve antes de confirmar.
  app.get('/pedidos/entrega-estimada', { preHandler: autenticar }, async () => ({ fecha: await fechaEntregaSugerida() }));

  // Informe QA/UX: franjas de entrega (mañana, tarde) con la fecha que tendría un pedido hecho ahora y si toca avisar a los clientes
  // (desde «aviso desde» hasta el fin del turno; al cerrarlo Producción, la fecha pasa al día siguiente).
  // Informe QA #02 (casos 02 y 04): franjas en orden cronológico — antes del corte del día: tarde de hoy, mañana y tarde de mañana;
  // cerrado un turno, su franja desaparece. Cada franja trae su fecha (el cliente la envía con el turno).
  app.get('/pedidos/turnos', { preHandler: autenticar }, async () =>
    (await franjasEntrega()).map((f) => ({ codigo: f.codigo, nombre: f.nombre, entrega: f.entrega, fecha: f.fecha })));

  /* --------------------------------------------------------------- pedidos */
  const NuevoPedido = z.object({
    clienteId: z.string().uuid().optional(),
    // Con presentación (paquete x 6) la cantidad va en presentaciones; sin ella, en unidades.
    items: z.array(z.object({ productoId: z.string().uuid(), cantidad: z.number().positive().max(10_000), presentacion: z.string().trim().toUpperCase().max(20).optional(), promocionId: z.string().uuid().optional() })).min(1).max(50),
    // Al cliente la entrega se le calcula; el personal puede indicar otra fecha por una excepción.
    fechaEntrega: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    horaEntrega: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).or(z.literal('')).default(''),
    observaciones: z.string().trim().max(500).default(''),
    // PED-03: recojo en tienda o delivery (con dirección).
    tipoEntrega: z.enum(['RECOJO', 'DELIVERY']).optional(),
    direccion: z.string().trim().max(200).default(''),
    // Boleta, factura o nota de pedido (Maestros → Tablas auxiliares → Comprobantes de venta).
    comprobanteTipo: z.string().trim().toUpperCase().max(20).optional(),
    // Informe QA/UX: entrega en la mañana (turno noche) o en la tarde (turno día). Sin turno: entra a la primera hoja de su fecha.
    turno: z.string().trim().toUpperCase().max(20).optional(),
    // Sin forma de pago: el cliente no paga al pedir. Cómo paga (o si queda debiendo) se registra al entregar.
  }).refine((d) => d.tipoEntrega !== 'DELIVERY' || d.direccion.length >= 5, { message: 'Indica la dirección de entrega.', path: ['direccion'] });

  app.post('/pedidos', { preHandler: autenticar }, async (req, reply) => {
    if (!exigir(req, reply, 'pedidos.crear')) return;
    const p = NuevoPedido.safeParse(req.body);
    if (!p.success) return reply.code(422).send(error(422, 'DATOS_INVALIDOS', p.error.issues[0]?.message ?? 'Pedido inválido.'));
    const d = p.data;
    // Un cliente solo pide a su nombre (aunque envíe otro clienteId): evita IDOR.
    const yo = await uno<{ cliente_id: string | null }>('SELECT cliente_id FROM core.usuario WHERE id = $1', [req.usuario!.id]);
    const clienteId = yo?.cliente_id ?? d.clienteId;
    if (!clienteId) return reply.code(422).send(error(422, 'SIN_CLIENTE', 'Elige el cliente del pedido.'));
    if (!yo?.cliente_id && !(await enCartera(req.usuario!, 'cliente', clienteId))) return reply.code(404).send(error(404, 'NO_ENCONTRADO', 'El cliente no existe o no es de tu cartera.'));
    const fechaPedida = yo?.cliente_id ? undefined : d.fechaEntrega;
    if (fechaPedida && fechaPedida < hoyLima()) return reply.code(422).send(error(422, 'FECHA_PASADA', 'La fecha de entrega no puede ser anterior a hoy.'));

    try {
      const r = await tx(async (c) => {
        const cli = (await c.query<{ nombre: string; estado: string; direccion: string; doc_tipo: string }>('SELECT c.nombre, c.estado, c.direccion, c.doc_tipo FROM core.cliente c WHERE c.id = $1 FOR UPDATE', [clienteId])).rows[0];
        if (!cli || cli.estado !== 'ACTIVO') throw Object.assign(new Error('El cliente no existe o está inactivo.'), { status: 422 });
        const comp = (await c.query<{ codigo: string; nombre: string; requiere_ruc: boolean }>(
          `SELECT codigo, nombre, requiere_ruc FROM core.tipo_comprobante_venta WHERE activo AND ($1::text IS NULL OR codigo = $1) ORDER BY orden, codigo LIMIT 1`, [d.comprobanteTipo ?? null])).rows[0];
        if (!comp) throw Object.assign(new Error('Ese tipo de comprobante no existe o está inactivo.'), { status: 422 });
        if (comp.requiere_ruc && cli.doc_tipo !== 'RUC') throw Object.assign(new Error(`La ${comp.nombre.toLowerCase()} requiere un cliente con RUC: elige otro comprobante o actualiza el documento.`), { status: 422 });
        // La dirección se elige de las del cliente (no se escribe): las agrega él en su perfil o el personal en su ficha.
        await exigirDireccionDelCliente(clienteId, d.direccion, Boolean(yo?.cliente_id));
        // Las ofertas las vende el vendedor (venta de stock); el cliente solo ve el aviso, salvo que Parámetros lo permita.
        if (yo?.cliente_id && d.items.some((i) => i.promocionId) && !(await parametroSi('ofertas_pedido_cliente'))) {
          throw Object.assign(new Error('Las ofertas se piden a tu vendedor: llámalo o escríbele y él te la separa.'), { status: 409 });
        }
        const { lineas, horas } = await armarLineas(c, d.items, clienteId);
        const agotadas = await reservarPromos(c, lineas);
        // Oferta y pedido regular van separados: la oferta sale del stock (sin producción) y se cobra aparte.
        const regulares = lineas.filter((l) => !l.promocionId), ofertas = lineas.filter((l) => l.promocionId);
        const turno = d.turno && regulares.length ? await turnoEntrega(c, d.turno) : null;
        let fechaEntrega: string;
        if (fechaPedida) fechaEntrega = fechaPedida;
        else if (turno && yo?.cliente_id && d.fechaEntrega) {
          // La franja que eligió el cliente: debe seguir abierta y respetar la anticipación de sus productos.
          const libres = await franjasEntrega({ todas: true, minima: hoyMasDias(horas * 3_600_000).slice(0, 10) });
          if (!libres.some((f) => f.codigo === turno.codigo && f.fecha === d.fechaEntrega)) {
            throw Object.assign(new Error(`La entrega de la ${turno.entrega.toLowerCase()} del ${d.fechaEntrega.split('-').reverse().join('/')} ya no está disponible: elige otra.`), { status: 409 });
          }
          fechaEntrega = d.fechaEntrega;
        } else fechaEntrega = await fechaEntregaSugerida(regulares.length ? horas : 0, turno?.codigo ?? null);
        // El personal fija la fecha: si Producción ya cerró ese turno de esa fecha, el pedido no entraría a ninguna hoja.
        if (fechaPedida && turno && (await c.query<{ f: string }>('SELECT core.entrega_libre($1::date, $2)::text f', [fechaPedida, turno.codigo])).rows[0].f !== fechaPedida) {
          throw Object.assign(new Error(`Producción ya cerró el turno ${turno.nombre.toLowerCase()} del ${fechaPedida.split('-').reverse().join('/')}: elige otra fecha o turno.`), { status: 409 });
        }
        // PED-04 / CP-09: si el personal fija la fecha, respeta la anticipación del producto más exigente (hora de Lima, UTC−5).
        const entrega = Date.parse(`${fechaEntrega}T${d.horaEntrega || '23:59'}:00-05:00`);
        if (fechaPedida && horas > 0 && entrega < Date.now() + horas * 3_600_000) {
          throw Object.assign(new Error(`Este pedido se pide con ${horas} h de anticipación: elige una entrega posterior.`), { status: 422 });
        }
        // La entrega es en la tienda del cliente: su dirección registrada, salvo que indique otra.
        const direccion = d.direccion || (await c.query<{ direccion: string }>('SELECT direccion FROM core.direccion_cliente WHERE cliente_id = $1 ORDER BY creado_en DESC LIMIT 1', [clienteId])).rows[0]?.direccion || cli.direccion || '';
        const tipoEntrega = d.tipoEntrega ?? (direccion ? 'DELIVERY' : 'RECOJO');
        // PED-09: el pedido que registra el vendedor ya queda confirmado; el del cliente espera confirmación (PED-08).
        const estadoInicial = yo?.cliente_id ? 'REGISTRADO' : 'CONFIRMADO';
        const insertar = async (ls: LineaPedido[], esOferta: boolean) => {
          const total = ls.reduce((s, i) => s + i.importe, 0);
          // Una oferta registrada por el personal ya está lista: es stock reservado, no se produce.
          const estado = esOferta && estadoInicial === 'CONFIRMADO' ? 'LISTO' : estadoInicial;
          const cod = (await c.query<{ n: string }>(`SELECT 'PED-' || to_char(now(),'YYYY') || '-' || lpad(nextval('core.pedido_correlativo_seq')::text, 6, '0') n`)).rows[0].n;
          const ped = (await c.query<{ id: string }>(
            `INSERT INTO core.pedido (codigo, cliente_id, cliente, vendedor, estado, total, fecha_entrega, hora_entrega, observaciones, creado_por, tipo_entrega, direccion, confirmado_en, comprobante_tipo, es_oferta, turno)
             VALUES ($1,$2,$3,$4,$10,$5,$6,$7,$8,$9,$11,$12, CASE WHEN $10 <> 'REGISTRADO' THEN now() END, $13, $14, $15) RETURNING id`,
            [cod, clienteId, cli.nombre, yo?.cliente_id ? 'App cliente' : req.usuario!.nombre, total.toFixed(4), fechaEntrega, d.horaEntrega, d.observaciones, req.usuario!.id,
              estado, tipoEntrega, tipoEntrega === 'DELIVERY' ? direccion : '', comp.codigo, esOferta, esOferta ? null : turno?.codigo ?? null])).rows[0];
          await guardarLineas(c, ped.id, ls);
          return { id: ped.id, codigo: cod, total: Number(total.toFixed(2)), estado, fechaEntrega, comprobanteTipo: comp.codigo, esOferta, turno: esOferta ? null : turno?.codigo ?? null };
        };
        const pedidos = [...(regulares.length ? [await insertar(regulares, false)] : []), ...(ofertas.length ? [await insertar(ofertas, true)] : [])];
        return { pedidos, agotadas };
      });
      for (const x of r.pedidos) {
        await auditar({ actorId: req.usuario!.id, actor: req.usuario!.nombre, rol: req.usuario!.rol, accion: 'PEDIDO_CREADO', entidad: 'pedido', entidadId: x.codigo,
          detalle: { total: x.total, oferta: x.esOferta || undefined, items: d.items.length }, ip: req.ip });
        void emitirEvento('pedido.estado', { codigo: x.codigo, de: null, a: x.estado });
      }
      avisarAgotadas(r.agotadas);
      // Compatible con las apps instaladas: los campos del primer pedido (el regular, si hay) y la lista completa.
      return reply.code(201).send({ ...r.pedidos[0], pedidos: r.pedidos });
    } catch (e) {
      const err = e as Error & { status?: number };
      if (!err.status) throw e;
      return reply.code(err.status).send(error(err.status, 'PEDIDO_INVALIDO', err.message));
    }
  });

  /* ------------------------------------------------------- venta de stock */
  // Lo que el vendedor puede ofrecer: pan hecho, sin lo apartado ni lo vencido, con lo que vence hoy y su oferta vigente.
  app.get('/ventas-stock/productos', { preHandler: autenticar }, async (req, reply) => {
    if (!exigir(req, reply, 'ventas.stock')) return;
    const { clienteId } = req.query as { clienteId?: string };
    const lista = await preciosCliente(clienteId && /^[0-9a-f-]{36}$/i.test(clienteId) ? clienteId : null);
    const filas = await q<Record<string, string>>(`
      SELECT p.id, p.codigo, p.nombre, p.precio_con_igv, p.stock, p.reservado, p.imagen_id, core.producto_vencido(p.id) vencido, core.stock_libre(p.id) libre,
             (SELECT coalesce(sum(l.saldo), 0) FROM core.lote_producto l WHERE l.producto_id = p.id AND l.saldo > 0 AND l.vence_en = core.hoy_lima()) vence_hoy,
             (SELECT min(l.vence_en)::text FROM core.lote_producto l WHERE l.producto_id = p.id AND l.saldo > 0 AND l.vence_en >= core.hoy_lima()) proximo_vence,
             (SELECT json_build_object('id', x.id, 'titulo', x.titulo, 'precio', x.precio_con_igv) FROM core.promocion x
               WHERE x.producto_id = p.id AND x.activa AND core.hoy_lima() BETWEEN x.desde AND x.hasta ORDER BY x.hasta LIMIT 1) promocion
      FROM core.producto p WHERE p.estado = 'ACTIVO' AND p.insumo_id IS NULL AND p.stock > 0 ORDER BY p.nombre`);
    return {
      descuentoMaximo: num(await parametro('venta_stock_descuento_maximo') ?? '0'),
      productos: filas.map((f) => ({ id: f.id, codigo: f.codigo, nombre: f.nombre, precio: lista.get(f.id) ?? num(f.precio_con_igv), precioCatalogo: num(f.precio_con_igv), stock: num(f.stock), apartado: num(f.reservado),
        vencido: num(f.vencido), libre: Math.floor(num(f.libre)), venceHoy: num(f.vence_hoy), proximoVence: f.proximo_vence, imagenId: f.imagen_id,
        promocion: f.promocion ? { ...(f.promocion as unknown as Record<string, unknown>), precio: num((f.promocion as unknown as { precio: string }).precio) } : null })),
    };
  });

  const VentaStock = z.object({
    clienteId: z.string().uuid(),
    items: z.array(z.object({ productoId: z.string().uuid(), cantidad: z.number().int('La cantidad va en unidades enteras.').positive().max(10_000),
      precio: z.number().min(0).max(100_000), promocionId: z.string().uuid().optional() })).min(1).max(50)
      .refine((xs) => new Set(xs.map((x) => x.productoId)).size === xs.length, 'Cada producto va una sola vez.'),
    fechaEntrega: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    horaEntrega: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).or(z.literal('')).default(''),
    tipoEntrega: z.enum(['RECOJO', 'DELIVERY']).optional(),
    direccion: z.string().trim().max(200).default(''),
    comprobanteTipo: z.string().trim().toUpperCase().max(20).optional(),
    observaciones: z.string().trim().max(500).default(''),
    // Precio por debajo del tope de Parámetros: aprobación vigente del Gerente (Ventas → Aprobaciones).
    aprobacionId: z.string().uuid().optional(),
  }).refine((d) => d.tipoEntrega !== 'DELIVERY' || d.direccion.length >= 5, { message: 'Elige la dirección de entrega.', path: ['direccion'] });

  // El vendedor vende pan ya producido: se aparta al registrar, no pasa por producción y nace Listo para despacho.
  // Sale del almacén al despachar, como todo pedido.
  app.post('/pedidos/stock', { preHandler: autenticar }, async (req, reply) => {
    if (!exigir(req, reply, 'ventas.stock')) return;
    const p = VentaStock.safeParse(req.body);
    if (!p.success) return reply.code(422).send(error(422, 'DATOS_INVALIDOS', p.error.issues[0]?.message ?? 'Venta inválida.'));
    const d = p.data;
    if (d.fechaEntrega && d.fechaEntrega < hoyLima()) return reply.code(422).send(error(422, 'FECHA_PASADA', 'La fecha de entrega no puede ser anterior a hoy.'));
    const tope = num(await parametro('venta_stock_descuento_maximo') ?? '0');
    try {
      const r = await tx(async (c) => {
        const cli = (await c.query<{ nombre: string; estado: string; doc_tipo: string }>('SELECT nombre, estado, doc_tipo FROM core.cliente WHERE id = $1 FOR UPDATE', [d.clienteId])).rows[0];
        if (!cli || cli.estado !== 'ACTIVO') throw Object.assign(new Error('El cliente no existe o está inactivo.'), { status: 422 });
        const comp = (await c.query<{ codigo: string; nombre: string; requiere_ruc: boolean }>(
          'SELECT codigo, nombre, requiere_ruc FROM core.tipo_comprobante_venta WHERE activo AND ($1::text IS NULL OR codigo = $1) ORDER BY orden, codigo LIMIT 1', [d.comprobanteTipo ?? null])).rows[0];
        if (!comp) throw Object.assign(new Error('Ese tipo de comprobante no existe o está inactivo.'), { status: 422 });
        if (comp.requiere_ruc && cli.doc_tipo !== 'RUC') throw Object.assign(new Error(`La ${comp.nombre.toLowerCase()} requiere un cliente con RUC.`), { status: 422 });
        await exigirDireccionDelCliente(d.clienteId, d.direccion, false);

        const lineas: LineaPedido[] = [];
        const agotadas: Array<{ id: string; titulo: string }> = [];
        const lista = await preciosCliente(d.clienteId, c);
        let mayorRebaja = 0;
        // En orden de id: dos vendedores a la vez bloquean igual y no se cruzan (sin deadlocks).
        for (const i of [...d.items].sort((a, b) => a.productoId.localeCompare(b.productoId))) {
          const pr = (await c.query<{ nombre: string; precio_con_igv: string }>(
            "SELECT nombre, precio_con_igv FROM core.producto WHERE id = $1 AND estado = 'ACTIVO' AND insumo_id IS NULL FOR UPDATE", [i.productoId])).rows[0];
          if (!pr) throw Object.assign(new Error('Hay un producto inexistente o inactivo.'), { status: 422 });
          let libre = num((await c.query<{ n: string }>('SELECT core.stock_libre($1) n', [i.productoId])).rows[0].n);
          const deLista = lista.get(i.productoId) ?? num(pr.precio_con_igv);
          let base = deLista;
          if (i.promocionId) {
            const promo = (await c.query<{ titulo: string; precio_con_igv: string; cantidad: number | null; tomadas: string }>(
              `SELECT titulo, precio_con_igv, cantidad, ${TOMADAS} tomadas FROM core.promocion WHERE id = $1 AND producto_id = $2 AND activa AND core.hoy_lima() BETWEEN desde AND hasta FOR UPDATE`,
              [i.promocionId, i.productoId])).rows[0];
            if (!promo) throw Object.assign(new Error(`La promoción de ${pr.nombre} ya no está vigente.`), { status: 409 });
            if (promo.cantidad != null) libre = Math.min(libre, promo.cantidad - num(promo.tomadas));
            base = num(promo.precio_con_igv);
            if (libre - i.cantidad < 1 - 1e-6) agotadas.push({ id: i.promocionId, titulo: promo.titulo });
          }
          if (libre + 1e-6 < i.cantidad) {
            throw Object.assign(new Error(libre < 1 ? `Ya no queda ${pr.nombre} para vender.` : `Solo quedan ${Math.floor(libre)} de ${pr.nombre}.`), { status: 409 });
          }
          if (base > 0) mayorRebaja = Math.max(mayorRebaja, 1 - i.precio / base);
          await c.query('UPDATE core.producto SET reservado = reservado + $2 WHERE id = $1', [i.productoId, i.cantidad]);
          lineas.push({ productoId: i.productoId, cantidad: i.cantidad, promocionId: i.promocionId, nombre: pr.nombre, unidades: i.cantidad,
            precioUnidad: i.precio, importe: i.precio * i.cantidad, precioLista: deLista });
        }
        let aprobacion: string | null = null;
        if (mayorRebaja > tope + 1e-6) {
          aprobacion = (await c.query<{ id: string }>(`SELECT id FROM core.descuento_aprobacion
            WHERE id = $1 AND estado = 'APROBADA' AND solicitado_por = $2 AND porcentaje + 0.000001 >= $3 AND expira_en > now() AND (cliente_id IS NULL OR cliente_id = $4) FOR UPDATE`,
            [d.aprobacionId ?? null, req.usuario!.id, mayorRebaja, d.clienteId])).rows[0]?.id ?? null;
          if (!aprobacion) {
            throw Object.assign(new Error(`Bajaste el precio ${Math.ceil(mayorRebaja * 100)} % y sin aprobación se puede hasta ${Math.round(tope * 100)} %: pide la aprobación del Gerente.`),
              { status: 422, codigo: 'REQUIERE_APROBACION', rebaja: Number(mayorRebaja.toFixed(4)) });
          }
        }
        const fechaEntrega = d.fechaEntrega ?? hoyLima();
        const direccion = d.direccion || (await direccionesDe(d.clienteId))[0]?.direccion || '';
        const tipoEntrega = d.tipoEntrega ?? (direccion ? 'DELIVERY' : 'RECOJO');
        const total = lineas.reduce((s, l) => s + l.importe, 0);
        const cod = (await c.query<{ n: string }>(`SELECT 'PED-' || to_char(now(),'YYYY') || '-' || lpad(nextval('core.pedido_correlativo_seq')::text, 6, '0') n`)).rows[0].n;
        const ped = (await c.query<{ id: string }>(
          `INSERT INTO core.pedido (codigo, cliente_id, cliente, vendedor, estado, total, fecha_entrega, hora_entrega, observaciones, creado_por, tipo_entrega, direccion, confirmado_en, comprobante_tipo, es_oferta)
           VALUES ($1,$2,$3,$4,'LISTO',$5,$6,$7,$8,$9,$10,$11, now(), $12, true) RETURNING id`,
          [cod, d.clienteId, cli.nombre, req.usuario!.nombre, total.toFixed(4), fechaEntrega, d.horaEntrega, d.observaciones, req.usuario!.id,
            tipoEntrega, tipoEntrega === 'DELIVERY' ? direccion : '', comp.codigo])).rows[0];
        await guardarLineas(c, ped.id, lineas);
        for (const a of agotadas) await c.query('UPDATE core.promocion SET agotada_en = now() WHERE id = $1 AND agotada_en IS NULL', [a.id]);
        if (aprobacion) await c.query("UPDATE core.descuento_aprobacion SET estado = 'USADA', pedido_id = $2 WHERE id = $1", [aprobacion, ped.id]);
        return { id: ped.id, codigo: cod, total: Number(total.toFixed(2)), estado: 'LISTO', fechaEntrega, comprobanteTipo: comp.codigo, esOferta: true, agotadas,
          rebaja: Number(mayorRebaja.toFixed(4)), aprobacion, lineas: lineas.map((l) => ({ producto: l.nombre, cantidad: l.unidades, precio: l.precioUnidad, lista: l.precioLista })) };
      });
      await auditar({ actorId: req.usuario!.id, actor: req.usuario!.nombre, rol: req.usuario!.rol, accion: 'PEDIDO_STOCK_CREADO', entidad: 'pedido', entidadId: r.codigo,
        detalle: { total: r.total, lineas: r.lineas, rebajaMaxima: r.rebaja, aprobacion: r.aprobacion ?? undefined }, ip: req.ip });
      void emitirEvento('pedido.estado', { codigo: r.codigo, de: null, a: 'LISTO' });
      avisarAgotadas(r.agotadas);
      const { agotadas: _a, ...cuerpo } = r;
      return reply.code(201).send(cuerpo);
    } catch (e) {
      const err = e as Error & { status?: number; codigo?: string; rebaja?: number };
      if (!err.status) throw e;
      return reply.code(err.status).send({ ...error(err.status, err.codigo ?? 'VENTA_STOCK_INVALIDA', err.message), ...(err.rebaja ? { rebaja: err.rebaja } : {}) });
    }
  });

  /** Mis pedidos (cliente) o todos (quien tiene pedidos.ver), con su detalle: historial y "repetir pedido". */
  app.get('/pedidos', { preHandler: autenticar }, async (req, reply) => {
    const yo = await uno<{ cliente_id: string | null }>('SELECT cliente_id FROM core.usuario WHERE id = $1', [req.usuario!.id]);
    if (!yo?.cliente_id && !req.usuario!.permisos.has('pedidos.ver')) return reply.code(403).send(error(403, 'SIN_PERMISO', 'Falta el permiso pedidos.ver.'));
    const filas = await q<Record<string, string>>(`
      SELECT p.id, p.codigo, p.cliente_id AS "clienteId", p.cliente, p.estado, p.vendedor,
             (SELECT v.codigo FROM core.venta v WHERE v.pedido_id = p.id AND v.estado = 'CONFIRMADA' LIMIT 1) AS venta, p.total, p.fecha_entrega::text fecha_entrega, p.hora_entrega, p.observaciones, p.creado_en::text creado_en,
             p.tipo_entrega AS "tipoEntrega", p.direccion, (SELECT ve.placa FROM core.vehiculo ve WHERE ve.id = p.vehiculo_id) vehiculo, p.motivo, p.entregado_en::text AS "entregadoEn", p.entrega_obs AS "entregaObs",
             p.observacion_vendedor AS "observacion", p.observado_en::text AS "observadoEn", p.comprobante_tipo AS "comprobanteTipo", p.es_oferta AS "esOferta",
             -- Informe QA/UX: turno que produce el pedido y su franja de entrega (mañana, tarde), visible en Producción, Almacén y Despacho.
             p.turno, (SELECT t.entrega FROM core.turno_produccion t WHERE t.codigo = p.turno) AS "turnoEntrega", (SELECT t.nombre FROM core.turno_produccion t WHERE t.codigo = p.turno) AS "turnoNombre",
             -- Factura de SUNAT subida en PDF: el cliente la descarga desde el detalle del pedido.
             CASE WHEN p.factura_id IS NULL THEN NULL ELSE json_build_object('numero', p.factura_numero, 'url', '/pedidos/' || p.codigo || '/factura', 'subidaEn', p.factura_subida_en) END AS factura,
             -- El comprobante emitido al despachar, para descargarlo (sin costos: solo lo que el cliente pagó).
             (SELECT json_build_object('tipo', v.comprobante_tipo, 'nombre', coalesce(t.nombre, v.comprobante_tipo), 'numero', v.serie || '-' || lpad(v.correlativo::text, 8, '0'),
                'fecha', v.creado_en, 'base', v.base, 'igv', v.igv, 'total', v.total_con_igv, 'vendedor', v.vendedor,
                'lineas', (SELECT json_agg(json_build_object('producto', vd.producto, 'cantidad', vd.cantidad, 'precio', vd.precio_con_igv) ORDER BY vd.id) FROM core.venta_detalle vd WHERE vd.venta_id = v.id))
              FROM core.venta v LEFT JOIN core.tipo_comprobante_venta t ON t.codigo = v.comprobante_tipo
              WHERE v.pedido_id = p.id AND v.estado = 'CONFIRMADA' AND v.serie IS NOT NULL LIMIT 1) AS comprobante,
             (SELECT sum(x.saldo) FROM core.venta v JOIN core.cuenta_por_cobrar x ON x.venta_id = v.id WHERE v.pedido_id = p.id AND v.estado = 'CONFIRMADA') AS "porCobrar",
             -- Lo pagado del pedido: por adelantado (antes del despacho) y después; «Pagado» cuando cubre el total.
             (SELECT coalesce(sum(x.monto - x.saldo), 0) FROM core.cuenta_por_cobrar x LEFT JOIN core.venta v ON v.id = x.venta_id
               WHERE x.estado <> 'ANULADA' AND (x.pedido_id = p.id OR (v.pedido_id = p.id AND v.estado = 'CONFIRMADA'))) AS pagado,
             -- Al entregar sin pago completo, el vendedor elige la fecha de pago: días propuestos y máximo (Parámetros y ficha del cliente).
             CASE WHEN p.estado = 'DESPACHADO' THEN json_build_object('propuesto', core.plazo_pago_propuesto(p.cliente_id), 'maximo', core.plazo_pago_max(p.cliente_id)) END AS "plazoPago",
             coalesce(json_agg(json_build_object('productoId', d.producto_id, 'producto', d.producto, 'cantidad', d.cantidad, 'precio', d.precio_con_igv, 'despachado', d.cantidad_despachada,
               'presentacion', d.presentacion_codigo, 'cantidadPresentacion', d.cantidad_presentacion, 'promocionId', d.promocion_id, 'precioLista', d.precio_lista) ORDER BY d.id)
                      FILTER (WHERE d.id IS NOT NULL), '[]') items
      FROM core.pedido p JOIN core.cliente cl ON cl.id = p.cliente_id LEFT JOIN core.pedido_detalle d ON d.pedido_id = p.id
      WHERE ($1::uuid IS NULL OR p.cliente_id = $1) AND ${pedidoVisible('p', 'cl', '$2')}
        -- Los 200 últimos y, por antiguos que sean, los que aún esperan la factura de SUNAT (filtro «Factura · por subir»).
        AND (p.id IN (SELECT p2.id FROM core.pedido p2 JOIN core.cliente c2 ON c2.id = p2.cliente_id
                      WHERE ($1::uuid IS NULL OR p2.cliente_id = $1) AND ${pedidoVisible('p2', 'c2', '$2')} ORDER BY p2.creado_en DESC LIMIT 200)
          OR (p.factura_id IS NULL AND p.estado NOT IN ('CANCELADO', 'RECHAZADO')
              AND p.comprobante_tipo IN (SELECT codigo FROM core.tipo_comprobante_venta WHERE requiere_ruc)))
      GROUP BY p.id ORDER BY p.creado_en DESC`, [yo?.cliente_id ?? null, yo?.cliente_id ? null : vendedorDe(req.usuario!)]);
    return filas.map((f) => ({ ...f, total: num(f.total), porCobrar: f.porCobrar === null ? null : num(f.porCobrar), pagado: num(f.pagado), items: (f.items as unknown as Array<Record<string, unknown>>).map((i) => ({ ...i, cantidad: num(i.cantidad), precio: num(i.precio), despachado: num(i.despachado as string),
      cantidadPresentacion: i.cantidadPresentacion === null ? null : num(i.cantidadPresentacion as string), precioLista: i.precioLista == null ? null : num(i.precioLista as string) })) }));
  });

  // PED-07: el cliente cancela su pedido, con motivo, solo antes de que pase a producción.
  app.post('/pedidos/:codigo/cancelar', { preHandler: autenticar }, async (req, reply) => {
    const { codigo } = req.params as { codigo: string };
    const p = z.object({ motivo: z.string().trim().min(3).max(200) }).safeParse(req.body);
    if (!p.success) return reply.code(422).send(error(422, 'DATOS_INVALIDOS', 'Indica el motivo de la cancelación.'));
    const yo = await uno<{ cliente_id: string | null }>('SELECT cliente_id FROM core.usuario WHERE id = $1', [req.usuario!.id]);
    const ped = await uno<{ id: string; estado: string; cliente_id: string }>('SELECT id, estado, cliente_id FROM core.pedido WHERE codigo = $1', [codigo]);
    // Un cliente solo ve y cancela lo suyo: a uno ajeno se le responde como si no existiera.
    if (!ped || (yo?.cliente_id && ped.cliente_id !== yo.cliente_id) || (!yo?.cliente_id && !req.usuario!.permisos.has('pedidos.gestionar'))) {
      return reply.code(404).send(error(404, 'PEDIDO_NO_EXISTE', 'El pedido no existe.'));
    }
    if (!['REGISTRADO', 'CONFIRMADO'].includes(ped.estado)) {
      return reply.code(409).send(error(409, 'PEDIDO_EN_CURSO', 'El pedido ya pasó a producción: solo el vendedor puede anularlo.'));
    }
    if (await tieneAnticipo(ped.id)) return reply.code(409).send(error(409, 'PAGO_ADELANTADO', MSG_ANTICIPO));
    const cambiado = await tx(async (c) => {
      const r = await c.query("UPDATE core.pedido SET estado = 'CANCELADO', motivo = $2 WHERE id = $1 AND estado = $3 RETURNING id", [ped.id, p.data.motivo, ped.estado]);
      if (r.rowCount) await liberarPromos(c, ped.id);
      return Boolean(r.rowCount);
    });
    if (!cambiado) return reply.code(409).send(error(409, 'PEDIDO_CAMBIADO', 'El pedido cambió: recarga e intenta de nuevo.'));
    await auditar({ actorId: req.usuario!.id, actor: req.usuario!.nombre, rol: req.usuario!.rol, accion: 'PEDIDO_CANCELADO', entidad: 'pedido', entidadId: codigo, detalle: p.data, ip: req.ip });
    void emitirEvento('pedido.estado', { codigo, de: ped.estado, a: 'CANCELADO' });
    return { codigo, estado: 'CANCELADO' };
  });

  // El vendedor revisa el pedido y, si algo no cuadra («siempre pides 48 y pediste 4»), le avisa al cliente.
  // El pedido no se mueve: el cliente lo anula y lo vuelve a hacer, o el vendedor lo confirma tras hablar con él.
  app.post('/pedidos/:codigo/observar', { preHandler: autenticar }, async (req, reply) => {
    if (!exigir(req, reply, 'pedidos.gestionar')) return;
    const { codigo } = req.params as { codigo: string };
    const p = z.object({ mensaje: z.string().trim().min(5, 'Escribe qué está mal en el pedido (mínimo 5 caracteres).').max(300) }).safeParse(req.body);
    if (!p.success) return reply.code(422).send(error(422, 'DATOS_INVALIDOS', p.error.issues[0]?.message ?? 'Mensaje inválido.'));
    const ped = await uno<{ cliente_id: string; cliente: string }>(`UPDATE core.pedido SET observacion_vendedor = $2, observado_en = now(), observado_por = $3
      WHERE codigo = $1 AND estado IN ('REGISTRADO','CONFIRMADO') RETURNING cliente_id, cliente`, [codigo, p.data.mensaje, req.usuario!.id]);
    if (!ped) return reply.code(409).send(error(409, 'NO_OBSERVABLE', 'Solo se observa un pedido por confirmar o confirmado (antes de producción).'));
    await auditar({ actorId: req.usuario!.id, actor: req.usuario!.nombre, rol: req.usuario!.rol, accion: 'PEDIDO_OBSERVADO', entidad: 'pedido', entidadId: codigo, detalle: p.data, ip: req.ip });
    avisar([{ clienteId: ped.cliente_id }], { tipo: 'pedido', titulo: `Revisa tu pedido ${codigo}`,
      cuerpo: `${req.usuario!.nombre}: ${p.data.mensaje} · Si está mal, anúlalo y vuelve a hacerlo.`, ruta: `/pedidos/${codigo}` });
    void emitirEvento('pedido.observado', { codigo });
    return { codigo, observacion: p.data.mensaje };
  });

  // El vendedor corrige lo pedido (antes de producción) tras hablar con el cliente: el total se recalcula y el cliente recibe el aviso.
  app.put('/pedidos/:codigo/items', { preHandler: autenticar }, async (req, reply) => {
    if (!exigir(req, reply, 'pedidos.gestionar')) return;
    const { codigo } = req.params as { codigo: string };
    const p = z.object({ items: NuevoPedido.innerType().shape.items }).safeParse(req.body);
    if (!p.success) return reply.code(422).send(error(422, 'DATOS_INVALIDOS', p.error.issues[0]?.message ?? 'Pedido inválido.'));
    try {
      const r = await tx(async (c) => {
        const ped = (await c.query<{ id: string; estado: string; cliente_id: string; total: string }>('SELECT id, estado, cliente_id, total FROM core.pedido WHERE codigo = $1 FOR UPDATE', [codigo])).rows[0];
        if (!ped) throw Object.assign(new Error('El pedido no existe.'), { status: 404 });
        if (!['REGISTRADO', 'CONFIRMADO'].includes(ped.estado)) throw Object.assign(new Error('Solo se corrige un pedido antes de producción.'), { status: 409 });
        const antes = (await c.query('SELECT producto, cantidad FROM core.pedido_detalle WHERE pedido_id = $1 ORDER BY id', [ped.id])).rows;
        await liberarPromos(c, ped.id);
        await c.query('DELETE FROM core.pedido_detalle WHERE pedido_id = $1', [ped.id]);
        const { lineas, total } = await armarLineas(c, p.data.items, ped.cliente_id);
        await reservarPromos(c, lineas);
        await guardarLineas(c, ped.id, lineas);
        await c.query('UPDATE core.pedido SET total = $2, observacion_vendedor = NULL, observado_en = NULL, observado_por = NULL WHERE id = $1', [ped.id, total.toFixed(4)]);
        return { clienteId: ped.cliente_id, total: Number(total.toFixed(2)), antes, despues: lineas.map((l) => ({ producto: l.nombre, cantidad: l.unidades })) };
      });
      await auditar({ actorId: req.usuario!.id, actor: req.usuario!.nombre, rol: req.usuario!.rol, accion: 'PEDIDO_CORREGIDO', entidad: 'pedido', entidadId: codigo, detalle: { antes: r.antes, despues: r.despues, total: r.total }, ip: req.ip });
      avisar([{ clienteId: r.clienteId }], { tipo: 'pedido', titulo: `Tu pedido ${codigo} fue corregido`, cuerpo: `${req.usuario!.nombre} ajustó tu pedido. Nuevo total: S/ ${r.total.toFixed(2)}.`, ruta: `/pedidos/${codigo}` });
      void emitirEvento('pedido.corregido', { codigo });
      return { codigo, total: r.total };
    } catch (e) {
      const err = e as Error & { status?: number };
      if (!err.status) throw e;
      return reply.code(err.status).send(error(err.status, 'PEDIDO_INVALIDO', err.message));
    }
  });

  /* ------------------------------------------------- direcciones (cliente) */
  const clienteDe = async (usuarioId: string) => (await uno<{ cliente_id: string | null }>('SELECT cliente_id FROM core.usuario WHERE id = $1', [usuarioId]))?.cliente_id ?? null;

  app.get('/mis-direcciones', { preHandler: autenticar }, async (req, reply) => {
    const cli = await clienteDe(req.usuario!.id);
    if (!cli) return reply.code(403).send(error(403, 'SOLO_CLIENTES', 'Solo para cuentas de cliente.'));
    return direccionesDe(cli);
  });

  // Ficha del cliente (rol Cliente): contacto, documento, celular y direcciones. El documento lo mantiene la empresa.
  app.get('/mi-ficha', { preHandler: autenticar }, async (req, reply) => {
    const cli = await clienteDe(req.usuario!.id);
    if (!cli) return reply.code(403).send(error(403, 'SOLO_CLIENTES', 'Solo para cuentas de cliente.'));
    const f = await uno<Record<string, string>>(`SELECT nombre, contacto, doc_tipo "docTipo", doc_numero "docNumero", telefono, email FROM core.cliente WHERE id = $1`, [cli]);
    return { ...f, direcciones: await direccionesDe(cli), maxDirecciones: await maxDirecciones() };
  });

  app.patch('/mi-ficha', { preHandler: autenticar }, async (req, reply) => {
    const cli = await clienteDe(req.usuario!.id);
    if (!cli) return reply.code(403).send(error(403, 'SOLO_CLIENTES', 'Solo para cuentas de cliente.'));
    const p = z.object({ contacto: z.string().trim().max(120), telefono: z.string().trim().min(6, 'Escribe tu celular.').max(30).regex(/^[0-9+ ()-]*$/, 'Celular inválido') }).safeParse(req.body);
    if (!p.success) return reply.code(422).send(error(422, 'DATOS_INVALIDOS', p.error.issues[0]?.message ?? 'Datos inválidos.'));
    await q('UPDATE core.cliente SET contacto = $2, telefono = $3 WHERE id = $1', [cli, p.data.contacto, p.data.telefono]);
    await auditar({ actorId: req.usuario!.id, actor: req.usuario!.nombre, rol: req.usuario!.rol, accion: 'CLIENTE_FICHA_ACTUALIZADA', entidad: 'cliente', entidadId: cli, detalle: p.data, ip: req.ip });
    return p.data;
  });

  /* ------------------------------------- direcciones de un cliente (personal) */
  // Maestros → Clientes: varias direcciones por cliente (la misma lista que el cliente ve y edita en su perfil).
  const clienteValido = async (id: string) => z.string().uuid().safeParse(id).success && !!(await uno('SELECT 1 FROM core.cliente WHERE id = $1', [id]));
  app.get('/clientes/:id/direcciones', { preHandler: autenticar }, async (req, reply) => {
    if (!req.usuario!.permisos.has('clientes.gestionar') && !req.usuario!.permisos.has('pedidos.crear')) return reply.code(403).send(error(403, 'SIN_PERMISO', 'Sin permiso.'));
    const { id } = req.params as { id: string };
    if (!(await clienteValido(id))) return reply.code(404).send(error(404, 'NO_ENCONTRADO', 'El cliente no existe.'));
    return { direcciones: await direccionesDe(id), maxDirecciones: await maxDirecciones() };
  });

  /*
   * Alta, edición, cambio de principal y baja: lo mismo para el cliente (Mi perfil) y para el personal (Maestros → Clientes).
   * «principal» es la dirección de la ficha del cliente; las demás viven en direccion_cliente. Los pedidos guardan su
   * copia del texto, así que editar o quitar una dirección no cambia el historial (OBS-03-04).
   */
  const DatosDir = z.object({
    alias: z.string().trim().max(40).default(''),
    direccion: z.string().trim().min(5, 'Escribe la dirección completa.').max(200),
    referencia: z.string().trim().max(120).default(''),
    telefono: z.string().trim().max(30).regex(/^[0-9+ ()-]*$/, 'Teléfono inválido.').default(''),
  });
  const rutasDirecciones = (base: string, dueno: (req: FastifyRequest, reply: FastifyReply) => Promise<string | null>) => {
    const registrar = (req: FastifyRequest, cli: string, accion: string, detalle: Record<string, unknown>) =>
      auditar({ actorId: req.usuario!.id, actor: req.usuario!.nombre, rol: req.usuario!.rol, accion, entidad: 'cliente', entidadId: cli, detalle, ip: req.ip });
    const leer = (req: FastifyRequest, reply: FastifyReply) => {
      const p = DatosDir.safeParse(req.body);
      if (!p.success) { void reply.code(422).send(error(422, 'DATOS_INVALIDOS', p.error.issues[0]?.message ?? 'Datos inválidos.')); return null; }
      return p.data;
    };
    // salvo: la que se está editando ('principal' o su id).
    const repetida = async (cli: string, direccion: string, salvo?: string) =>
      (await direccionesDe(cli)).some((x) => (x.id ?? 'principal') !== salvo && x.direccion.trim().toLowerCase() === direccion.toLowerCase());
    const dirValida = (dir: string) => dir === 'principal' || z.string().uuid().safeParse(dir).success;
    const noEncontrada = (reply: FastifyReply) => reply.code(404).send(error(404, 'NO_ENCONTRADO', 'Dirección no encontrada.'));

    app.post(base, { preHandler: autenticar }, async (req, reply) => {
      const cli = await dueno(req, reply); if (!cli) return;
      const d = leer(req, reply); if (!d) return;
      // Parámetros → cliente_max_direcciones, contando la dirección principal registrada.
      const [actuales, max] = [await direccionesDe(cli), await maxDirecciones()];
      if (actuales.length >= max) return reply.code(409).send(error(409, 'LIMITE', `Hasta ${max} direcciones por cliente (Parámetros → cliente_max_direcciones): quita una para agregar otra.`));
      if (await repetida(cli, d.direccion)) return reply.code(409).send(error(409, 'REPETIDA', 'Esa dirección ya está registrada.'));
      // Sin principal (cliente sin dirección en su ficha), la primera pasa a serlo.
      if (!actuales.some((x) => x.principal)) {
        await q('UPDATE core.cliente SET direccion = $2, direccion_alias = $3, direccion_referencia = $4, direccion_telefono = $5 WHERE id = $1', [cli, d.direccion, d.alias, d.referencia, d.telefono]);
        await registrar(req, cli, 'CLIENTE_DIRECCION_AGREGADA', { ...d, principal: true });
        return reply.code(201).send({ id: null, ...d, principal: true });
      }
      const r = await uno('INSERT INTO core.direccion_cliente (cliente_id, alias, direccion, referencia, telefono) VALUES ($1,$2,$3,$4,$5) RETURNING id, alias, direccion, referencia, telefono', [cli, d.alias, d.direccion, d.referencia, d.telefono]);
      await registrar(req, cli, 'CLIENTE_DIRECCION_AGREGADA', d);
      return reply.code(201).send({ ...r, principal: false });
    });

    app.patch(`${base}/:dir`, { preHandler: autenticar }, async (req, reply) => {
      const cli = await dueno(req, reply); if (!cli) return;
      const { dir } = req.params as { dir: string };
      if (!dirValida(dir)) return noEncontrada(reply);
      const d = leer(req, reply); if (!d) return;
      if (await repetida(cli, d.direccion, dir)) return reply.code(409).send(error(409, 'REPETIDA', 'Esa dirección ya está registrada.'));
      const r = dir === 'principal'
        ? await q('UPDATE core.cliente SET direccion = $2, direccion_alias = $3, direccion_referencia = $4, direccion_telefono = $5 WHERE id = $1 RETURNING id', [cli, d.direccion, d.alias, d.referencia, d.telefono])
        : await q('UPDATE core.direccion_cliente SET alias = $3, direccion = $4, referencia = $5, telefono = $6 WHERE id = $1 AND cliente_id = $2 RETURNING id', [dir, cli, d.alias, d.direccion, d.referencia, d.telefono]);
      if (!r.length) return noEncontrada(reply);
      await registrar(req, cli, 'CLIENTE_DIRECCION_EDITADA', { dir, ...d });
      return { id: dir === 'principal' ? null : dir, ...d };
    });

    // Marcar como principal: intercambia con la de la ficha (la anterior queda como una más). Una sola principal por cliente.
    app.post(`${base}/:dir/principal`, { preHandler: autenticar }, async (req, reply) => {
      const cli = await dueno(req, reply); if (!cli) return;
      const { dir } = req.params as { dir: string };
      if (!z.string().uuid().safeParse(dir).success) return noEncontrada(reply);
      const ok = await tx(async (c) => {
        const p = (await c.query<{ direccion: string; direccion_alias: string; direccion_referencia: string; direccion_telefono: string }>(
          'SELECT direccion, direccion_alias, direccion_referencia, direccion_telefono FROM core.cliente WHERE id = $1 FOR UPDATE', [cli])).rows[0];
        const n = (await c.query<{ alias: string; direccion: string; referencia: string; telefono: string }>(
          'SELECT alias, direccion, coalesce(referencia, \'\') referencia, telefono FROM core.direccion_cliente WHERE id = $1 AND cliente_id = $2 FOR UPDATE', [dir, cli])).rows[0];
        if (!p || !n) return false;
        await c.query('UPDATE core.cliente SET direccion = $2, direccion_alias = $3, direccion_referencia = $4, direccion_telefono = $5 WHERE id = $1', [cli, n.direccion, n.alias, n.referencia, n.telefono]);
        if ((p.direccion ?? '').trim().length >= 5) {
          await c.query('UPDATE core.direccion_cliente SET direccion = $2, alias = $3, referencia = $4, telefono = $5 WHERE id = $1', [dir, p.direccion.trim(), p.direccion_alias, p.direccion_referencia, p.direccion_telefono]);
        } else await c.query('DELETE FROM core.direccion_cliente WHERE id = $1', [dir]);
        return true;
      });
      if (!ok) return noEncontrada(reply);
      await registrar(req, cli, 'CLIENTE_DIRECCION_PRINCIPAL', { dir });
      return { ok: true };
    });

    app.delete(`${base}/:dir`, { preHandler: autenticar }, async (req, reply) => {
      const cli = await dueno(req, reply); if (!cli) return;
      const { dir } = req.params as { dir: string };
      if (!z.string().uuid().safeParse(dir).success) return noEncontrada(reply);
      const r = await q<{ direccion: string }>('DELETE FROM core.direccion_cliente WHERE id = $1 AND cliente_id = $2 RETURNING direccion', [dir, cli]);
      if (!r.length) return noEncontrada(reply);
      await registrar(req, cli, 'CLIENTE_DIRECCION_QUITADA', r[0]);
      return { ok: true };
    });
  };
  rutasDirecciones('/mis-direcciones', async (req, reply) => {
    const cli = await clienteDe(req.usuario!.id);
    if (!cli) void reply.code(403).send(error(403, 'SOLO_CLIENTES', 'Solo para cuentas de cliente.'));
    return cli;
  });
  rutasDirecciones('/clientes/:id/direcciones', async (req, reply) => {
    if (!exigir(req, reply, 'clientes.gestionar')) return null;
    const { id } = req.params as { id: string };
    if (!(await clienteValido(id))) { void reply.code(404).send(error(404, 'NO_ENCONTRADO', 'El cliente no existe.')); return null; }
    return id;
  });

  /* ------------------------------------------- cambio de comprobante del pedido */
  // Pedido del ing (11/12/2026): el cliente pidió nota de pedido y luego quiere factura (o al revés). Solo cambia el tipo:
  // la factura se genera en SUNAT y se sube aquí. Factura exige cliente con RUC; ya subida, no se vuelve a nota de pedido.
  app.patch('/pedidos/:codigo/comprobante', { preHandler: autenticar }, async (req, reply) => {
    if (!exigir(req, reply, 'pedidos.gestionar')) return;
    const { codigo } = req.params as { codigo: string };
    const p = z.object({ tipo: z.string().trim().toUpperCase().min(1, 'Elige el comprobante.').max(20) }).safeParse(req.body);
    if (!p.success) return reply.code(422).send(error(422, 'DATOS_INVALIDOS', p.error.issues[0]?.message ?? 'Elige el comprobante.'));
    if (!(await enCartera(req.usuario!, 'pedido', codigo))) return reply.code(404).send(error(404, 'PEDIDO_NO_EXISTE', 'El pedido no existe.'));
    const r = await tx(async (c) => {
      const ped = (await c.query<{ id: string; estado: string; tipo: string; factura_id: string | null; doc_tipo: string; cliente: string }>(`SELECT p.id, p.estado, p.comprobante_tipo tipo, p.factura_id, cl.doc_tipo, p.cliente
        FROM core.pedido p JOIN core.cliente cl ON cl.id = p.cliente_id WHERE p.codigo = $1 FOR UPDATE OF p`, [codigo])).rows[0];
      if (!ped) throw fallo(404, 'El pedido no existe.');
      if (['CANCELADO', 'RECHAZADO'].includes(ped.estado)) throw fallo(409, 'El pedido está anulado: ya no se cambia su comprobante.');
      const t = (await c.query<{ codigo: string; nombre: string; requiere_ruc: boolean }>('SELECT codigo, nombre, requiere_ruc FROM core.tipo_comprobante_venta WHERE activo AND codigo = $1', [p.data.tipo])).rows[0];
      if (!t) throw fallo(422, 'Ese tipo de comprobante no existe o está inactivo.');
      if (t.codigo === ped.tipo) throw fallo(409, `El pedido ya es ${t.nombre.toLowerCase()}.`);
      if (t.requiere_ruc && ped.doc_tipo !== 'RUC') throw fallo(422, `La ${t.nombre.toLowerCase()} requiere un cliente con RUC: actualiza el documento de ${ped.cliente} en su ficha (Maestros → Clientes).`);
      if (ped.factura_id && !t.requiere_ruc) throw fallo(409, 'El pedido ya tiene su factura de SUNAT subida: no vuelve a nota de pedido.');
      await c.query('UPDATE core.pedido SET comprobante_tipo = $2 WHERE id = $1', [ped.id, t.codigo]);
      return { de: ped.tipo, a: t.codigo, nombre: t.nombre, factura: t.requiere_ruc && !ped.factura_id };
    }).catch((e: Error & { status?: number }) => { if (!e.status) throw e; return e; });
    if (r instanceof Error) return reply.code((r as Error & { status: number }).status).send(error((r as Error & { status: number }).status, 'COMPROBANTE_INVALIDO', r.message));
    await auditar({ actorId: req.usuario!.id, actor: req.usuario!.nombre, rol: req.usuario!.rol, accion: 'PEDIDO_COMPROBANTE_CAMBIADO', entidad: 'pedido', entidadId: codigo, detalle: { de: r.de, a: r.a }, ip: req.ip });
    // Quien sube las facturas se entera de que hay una nueva por generar.
    if (r.factura) avisar([{ permiso: 'comprobantes.subir' }], { tipo: 'pedido', ref: `factura:${codigo}`, titulo: `${codigo}: factura por subir`, cuerpo: `El pedido pasó a ${r.nombre.toLowerCase()}: genérala en SUNAT y sube el PDF.`, ruta: '/ventas/pedidos' });
    return { codigo, comprobanteTipo: r.a };
  });

  /* ------------------------------------------------- factura de SUNAT (PDF) */
  // La oficina genera la factura en SUNAT y la sube al pedido; el cliente la descarga en la app o en la web.
  app.post('/pedidos/:codigo/factura', { preHandler: autenticar, bodyLimit: 15_000_000 }, async (req, reply) => {
    if (!exigir(req, reply, 'comprobantes.subir')) return;
    const { codigo } = req.params as { codigo: string };
    const p = z.object({ archivo: z.string().min(20).max(14_500_000), numero: z.string().trim().toUpperCase().min(3, 'Escribe el número de la factura (F001-123).').max(30) }).safeParse(req.body);
    if (!p.success) return reply.code(422).send(error(422, 'DATOS_INVALIDOS', p.error.issues[0]?.message ?? 'Adjunta el PDF.'));
    const ped = await uno<{ id: string; estado: string; cliente_id: string; factura_id: string | null }>('SELECT id, estado, cliente_id, factura_id FROM core.pedido WHERE codigo = $1', [codigo]);
    if (!ped) return reply.code(404).send(error(404, 'PEDIDO_NO_EXISTE', 'El pedido no existe.'));
    if (['CANCELADO', 'RECHAZADO'].includes(ped.estado)) return reply.code(409).send(error(409, 'PEDIDO_ANULADO', 'El pedido está anulado: no lleva factura.'));
    try {
      const archivo = await guardarPdf(p.data.archivo, req.usuario!.id, num(await parametro('factura_max_mb') ?? '3'));
      await q('UPDATE core.pedido SET factura_id = $2, factura_numero = $3, factura_subida_en = now(), factura_subida_por = $4 WHERE id = $1', [ped.id, archivo, p.data.numero, req.usuario!.id]);
      await auditar({ actorId: req.usuario!.id, actor: req.usuario!.nombre, rol: req.usuario!.rol, accion: ped.factura_id ? 'FACTURA_REEMPLAZADA' : 'FACTURA_SUBIDA', entidad: 'pedido', entidadId: codigo,
        detalle: { numero: p.data.numero, anterior: ped.factura_id ?? undefined }, ip: req.ip });
      resolver(`factura:${codigo}`);
      avisar([{ clienteId: ped.cliente_id }], { tipo: 'pedido', titulo: `Factura ${p.data.numero}`, cuerpo: `Ya puedes descargar la factura de tu pedido ${codigo}.`, ruta: `/pedidos/${codigo}` });
      void emitirEvento('pedido.factura', { codigo });
      return { codigo, factura: { numero: p.data.numero, url: `/pedidos/${codigo}/factura` } };
    } catch (e) {
      const err = e as Error & { status?: number; codigo?: string };
      if (!err.status) throw e;
      return reply.code(err.status).send(error(err.status, err.codigo ?? 'FACTURA_INVALIDA', err.message));
    }
  });

  // Descarga: el cliente dueño del pedido o el personal con pedidos.ver. A los demás, como si no existiera.
  app.get('/pedidos/:codigo/factura', { preHandler: autenticar }, async (req, reply) => {
    const { codigo } = req.params as { codigo: string };
    const yo = await clienteDe(req.usuario!.id);
    const f = await uno<{ datos: Buffer; numero: string; cliente_id: string }>(`SELECT a.datos, p.factura_numero numero, p.cliente_id FROM core.pedido p JOIN core.archivo a ON a.id = p.factura_id
      WHERE p.codigo = $1 AND a.mime = 'application/pdf'`, [codigo]);
    if (!f || (yo ? f.cliente_id !== yo : !req.usuario!.permisos.has('pedidos.ver'))) return reply.code(404).send(error(404, 'NO_ENCONTRADO', 'Factura no encontrada.'));
    return reply.header('Content-Type', 'application/pdf').header('Cache-Control', 'private, no-store').header('X-Content-Type-Options', 'nosniff')
      .header('Content-Disposition', `attachment; filename="factura-${f.numero.replace(/[^A-Z0-9-]/g, '')}.pdf"`).send(f.datos);
  });

  /* ------------------------------------------------------------ producción */
  /** Tablero consolidado: lo que piden los pedidos pendientes, por fecha de entrega y producto. */
  app.get('/produccion/consolidado', { preHandler: autenticar }, async (req, reply) => {
    if (!exigir(req, reply, 'produccion.ver')) return;
    const filas = await q<Record<string, string>>(`
      SELECT p.fecha_entrega::text fecha, d.producto_id, d.producto, sum(d.cantidad) pedido, count(DISTINCT p.id) pedidos,
             coalesce((SELECT sum(o.cantidad) FROM core.orden_produccion o WHERE o.producto_id = d.producto_id AND o.entrega = p.fecha_entrega AND o.estado <> 'ANULADA'), 0) planificado,
             (SELECT stock FROM core.producto x WHERE x.id = d.producto_id) stock
      FROM core.pedido p JOIN core.pedido_detalle d ON d.pedido_id = p.id
      WHERE p.estado IN ('CONFIRMADO','EN_PRODUCCION') AND p.fecha_entrega >= current_date - 1
      GROUP BY p.fecha_entrega, d.producto_id, d.producto ORDER BY p.fecha_entrega, d.producto`);
    return filas.map((f) => {
      const pedido = num(f.pedido), planificado = num(f.planificado);
      return { fecha: f.fecha, productoId: f.producto_id, producto: f.producto, pedido, pedidos: num(f.pedidos), planificado, stock: num(f.stock), porPlanificar: Math.max(0, pedido - planificado) };
    });
  });

  app.get('/produccion/requerimiento', { preHandler: autenticar }, async (req, reply) => {
    if (!exigir(req, reply, 'produccion.ver')) return;
    const p = z.object({ productoId: z.string().uuid(), cantidad: z.coerce.number().positive().max(100_000),
      criterio: z.enum(['PROPORCIONAL', 'LOTES_COMPLETOS']).default('PROPORCIONAL') }).safeParse(req.query);
    if (!p.success) return reply.code(422).send(error(422, 'DATOS_INVALIDOS', 'Producto y cantidad requeridos.'));
    const c = await calcularOrden(p.data.productoId, p.data.cantidad, p.data.criterio);
    if (!c) return reply.code(422).send(error(422, 'SIN_RECETA', 'El producto no tiene receta vigente.'));
    return proyectarCostos(req.usuario!, { ...c, suficiente: c.insumos.every((x) => x.falta === 0) });
  });

  // PRO-10 / RN-22 / RN-23: presupuesto de N panes. Los panes a preparar se redondean
  // hacia ARRIBA (corrige H-08: con ROUNDDOWN no se llega a lo pedido).
  app.get('/produccion/presupuesto', { preHandler: autenticar }, async (req, reply) => {
    if (!exigir(req, reply, 'produccion.ver')) return;
    const p = z.object({ productoId: z.string().uuid(), cantidad: z.coerce.number().int().positive().max(1_000_000),
      merma: z.coerce.number().min(0).max(0.9).optional() }).safeParse(req.query);
    if (!p.success) return reply.code(422).send(error(422, 'DATOS_INVALIDOS', 'Producto y cantidad requeridos.'));
    const r = await uno<Record<string, string>>(`SELECT r.id, r.merma_estandar, r.masa_lote_kg, r.unidades_teoricas, p.peso_masa_g, p.precio_con_igv, p.costo_unitario,
        (SELECT valor::numeric FROM core.parametro WHERE clave = 'igv') igv,
        (SELECT sum(d.peso_kg) FROM core.receta_detalle d JOIN core.insumo i ON i.id = d.insumo_id WHERE d.receta_id = r.id AND i.tipo = 'HARINA') harina
      FROM core.receta r JOIN core.producto p ON p.id = r.producto_id WHERE r.producto_id = $1 AND r.estado = 'VIGENTE'`, [p.data.productoId]);
    if (!r || !(num(r.unidades_teoricas) > 0)) return reply.code(422).send(error(422, 'SIN_RECETA', 'El producto no tiene receta vigente.'));
    const merma = p.data.merma ?? num(r.merma_estandar);
    const panes = Math.ceil(p.data.cantidad / (1 - merma) - 1e-9);
    const lotes = panes / num(r.unidades_teoricas);
    const masa = lotes * num(r.masa_lote_kg);
    const lineas = await q<Record<string, string>>(`SELECT i.id, i.nombre, i.unidad_inventario unidad, i.cpp, i.stock, d.cantidad * core.factor_inventario(i.id) cantidad, d.pct_panadero
      FROM core.receta_detalle d JOIN core.insumo i ON i.id = d.insumo_id WHERE d.receta_id = $1 ORDER BY d.orden`, [r.id]);
    const insumos = lineas.map((l) => {
      const consumo = num(l.cantidad) * lotes;
      return { insumoId: l.id, insumo: l.nombre, unidad: l.unidad, pctPanadero: l.pct_panadero === null ? null : num(l.pct_panadero),
        consumo: Math.round(consumo * 10000) / 10000, costo: Math.round(consumo * num(l.cpp) * 100) / 100, stock: num(l.stock), falta: consumo > num(l.stock) };
    });
    const costoInsumos = insumos.reduce((s, i) => s + i.costo, 0);
    const neto = num(r.precio_con_igv) / (1 + num(r.igv || '0.18'));
    return proyectarCostos(req.usuario!, {
      cantidad: p.data.cantidad, merma, panesAPreparar: panes, lotes: Math.round(lotes * 1000) / 1000,
      masaKg: Math.round(masa * 1000) / 1000, harinaKg: Math.round(lotes * num(r.harina ?? '0') * 1000) / 1000,
      costoInsumos: Math.round(costoInsumos * 100) / 100,
      costoEstimado: Math.round(p.data.cantidad * num(r.costo_unitario) * 100) / 100,
      ventaNeta: Math.round(p.data.cantidad * neto * 100) / 100,
      margenEstimado: neto > 0 ? (neto - num(r.costo_unitario)) / neto : 0,
      insumos,
    });
  });

  const NuevaOP = z.object({
    productoId: z.string().uuid(), cantidad: z.number().positive().max(100_000),
    entrega: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), pedidoId: z.string().uuid().optional(),
    criterio: z.enum(['PROPORCIONAL', 'LOTES_COMPLETOS']).default('PROPORCIONAL'),
  });

  app.post('/ordenes-produccion', { preHandler: autenticar }, async (req, reply) => {
    if (!exigir(req, reply, 'produccion.planificar')) return;
    const p = NuevaOP.safeParse(req.body);
    if (!p.success) return reply.code(422).send(error(422, 'DATOS_INVALIDOS', p.error.issues[0]?.message ?? 'Orden inválida.'));
    const d = p.data;
    const rec = await uno<{ id: string; producto: string; merma_estandar: string }>(
      "SELECT r.id, r.producto, r.merma_estandar FROM core.receta r JOIN core.producto x ON x.id = r.producto_id WHERE r.producto_id = $1 AND r.estado = 'VIGENTE' AND x.estado = 'ACTIVO'", [d.productoId]);
    if (!rec) return reply.code(422).send(error(422, 'SIN_RECETA', 'El producto no tiene receta vigente: créala en Recetas.'));
    const calc = await calcularOrden(d.productoId, d.cantidad, d.criterio);
    if (!calc) return reply.code(422).send(error(422, 'SIN_RECETA', 'La receta no tiene unidades por lote: revisa la receta.'));
    const req2 = calc.insumos;
    const op = await tx(async (c) => {
      const cod = (await c.query<{ n: string }>(`SELECT 'OP-' || to_char(now(),'YYYY') || '-' || lpad(nextval('core.op_correlativo_seq')::text, 6, '0') n`)).rows[0].n;
      const opId = (await c.query<{ id: string }>(`INSERT INTO core.orden_produccion (codigo, producto_id, producto, receta_id, cantidad, estado, entrega, responsable, merma_esperada, pedido_id,
                        criterio, lotes, unidades_esperadas, masa_kg)
                     VALUES ($1,$2,$3,$4,$5,'PENDIENTE',$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
        [cod, d.productoId, rec.producto, rec.id, d.cantidad, d.entrega, req.usuario!.nombre, rec.merma_estandar, d.pedidoId ?? null,
          d.criterio, calc.lotes, calc.unidadesObtenidas, calc.masaKg])).rows[0].id;
      await congelarReceta(c, opId, rec.id);
      // PRO-05: la OP genera su requisición; Almacén descuenta el stock al entregar (RN-27).
      const reqId = (await c.query<{ id: string }>(`INSERT INTO core.requisicion (codigo, op_id)
        VALUES ('REQ-' || to_char(now(),'YYYY') || '-' || lpad(nextval('core.requisicion_correlativo_seq')::text, 6, '0'), $1) RETURNING id`, [opId])).rows[0].id;
      for (const i of calc.insumos) {
        await c.query('INSERT INTO core.requisicion_detalle (requisicion_id, insumo_id, insumo, unidad, cant_solicitada) VALUES ($1,$2,$3,$4,$5)',
          [reqId, i.insumoId, i.insumo, i.unidad, i.necesario]);
      }
      // PED-08: solo un pedido confirmado pasa a producción.
      if (d.pedidoId) await c.query("UPDATE core.pedido SET estado = 'EN_PRODUCCION' WHERE id = $1 AND estado = 'CONFIRMADO'", [d.pedidoId]);
      return cod;
    });
    avisar([{ permiso: 'requisiciones.atender' }], { tipo: 'requisicion', ref: `requisicion:${op}`, titulo: `Requisición de ${op}`, cuerpo: `Producción pide insumos para ${d.cantidad} unidades${req2.some((x) => x.falta > 0) ? ' · hay insumos que faltan' : ''}`, ruta: '/almacen/requisiciones' });
    await auditar({ actorId: req.usuario!.id, actor: req.usuario!.nombre, rol: req.usuario!.rol, accion: 'OP_CREADA', entidad: 'orden_produccion', entidadId: op, detalle: d, ip: req.ip });
    // La OP se crea igual aunque falten insumos: Producción decide; la alerta queda en la respuesta.
    return reply.code(201).send(proyectarCostos(req.usuario!, { codigo: op, estado: 'PENDIENTE', calculo: { lotes: calc.lotes, unidadesObtenidas: calc.unidadesObtenidas, masaKg: calc.masaKg, costoInsumos: calc.costoInsumos },
      insumos: req2, insumosInsuficientes: req2.filter((x) => x.falta > 0) }));
  });

  /* --------------------------------------------------------- requisiciones */
  // A18/A19: Almacén ve lo pendiente y entrega; cada entrega es una salida del kárdex con la OP como documento.
  app.get('/requisiciones', { preHandler: autenticar }, async (req, reply) => {
    const u = req.usuario!;
    if (!u.permisos.has('requisiciones.atender') && !u.permisos.has('produccion.ver')) return reply.code(403).send(error(403, 'SIN_PERMISO', 'No tienes permiso.'));
    const p = z.object({ estado: z.enum(['PENDIENTES', 'TODAS']).default('PENDIENTES') }).safeParse(req.query);
    const filas = await q<Record<string, unknown>>(`
      SELECT q.codigo, q.estado, q.creado_en::text, o.codigo op, o.producto, o.cantidad, o.lotes, o.entrega::text,
             coalesce(json_agg(json_build_object('insumoId', d.insumo_id, 'insumo', d.insumo, 'unidad', d.unidad,
               'solicitada', d.cant_solicitada, 'entregada', d.cant_entregada, 'stock', i.stock) ORDER BY d.insumo), '[]') lineas
      FROM core.requisicion q JOIN core.orden_produccion o ON o.id = q.op_id
      JOIN core.requisicion_detalle d ON d.requisicion_id = q.id JOIN core.insumo i ON i.id = d.insumo_id
      WHERE ($1 = 'TODAS' OR q.estado IN ('PENDIENTE','PARCIAL'))
      GROUP BY q.id, o.id ORDER BY q.creado_en DESC LIMIT 200`, [p.success ? p.data.estado : 'PENDIENTES']);
    return filas.map((f) => ({ ...f, cantidad: num(f.cantidad as string), lotes: f.lotes === null ? null : num(f.lotes as string),
      lineas: (f.lineas as Array<Record<string, string>>).map((l) => ({ ...l, solicitada: num(l.solicitada), entregada: num(l.entregada), stock: num(l.stock) })) }));
  });

  const Entrega = z.object({ lineas: z.array(z.object({ insumoId: z.string().uuid(), cantidad: z.number().min(0).max(1_000_000) })).min(1).max(60) });

  app.post('/requisiciones/:codigo/atender', { preHandler: autenticar }, async (req, reply) => {
    if (!exigir(req, reply, 'requisiciones.atender')) return;
    const { codigo } = req.params as { codigo: string };
    const p = Entrega.safeParse(req.body);
    if (!p.success) return reply.code(422).send(error(422, 'DATOS_INVALIDOS', 'Revisa las cantidades entregadas.'));
    try {
      const r = await tx(async (c) => {
        const qq = (await c.query<{ id: string; estado: string; op: string; op_estado: string }>(`SELECT q.id, q.estado, o.codigo op, o.estado op_estado
          FROM core.requisicion q JOIN core.orden_produccion o ON o.id = q.op_id WHERE q.codigo = $1 FOR UPDATE OF q`, [codigo])).rows[0];
        if (!qq) throw Object.assign(new Error('La requisición no existe.'), { status: 404 });
        if (!['PENDIENTE', 'PARCIAL'].includes(qq.estado) || ['TERMINADA', 'ANULADA'].includes(qq.op_estado)) {
          throw Object.assign(new Error(`La requisición está ${qq.estado.toLowerCase()} y su OP ${qq.op_estado.toLowerCase()}.`), { status: 409 });
        }
        // Mismo orden de bloqueo que las compras (por id): sin deadlocks.
        for (const l of [...p.data.lineas].sort((a, b) => a.insumoId.localeCompare(b.insumoId))) {
          if (l.cantidad <= 0) continue;
          const det = (await c.query<{ cant_solicitada: string; cant_entregada: string }>(
            'SELECT cant_solicitada, cant_entregada FROM core.requisicion_detalle WHERE requisicion_id = $1 AND insumo_id = $2', [qq.id, l.insumoId])).rows[0];
          if (!det) throw Object.assign(new Error('Un insumo no pertenece a la requisición.'), { status: 422 });
          const ins = (await c.query<{ nombre: string; stock: string; cpp: string }>('SELECT nombre, stock, cpp FROM core.insumo WHERE id = $1 FOR UPDATE', [l.insumoId])).rows[0];
          const saldo = num(ins.stock) - l.cantidad;
          if (saldo < -1e-6) throw Object.assign(new Error(`Stock insuficiente de ${ins.nombre}: hay ${num(ins.stock).toFixed(4)}, se quiere entregar ${l.cantidad}.`), { status: 409 });
          const cpp = num(ins.cpp);
          await c.query(`INSERT INTO core.movimiento_inventario
              (tipo,item_tipo,insumo_id,documento,cantidad,costo_unitario,valor,saldo_cantidad,saldo_valor,cpp,motivo_tipo,registrado_por)
            VALUES ('CONSUMO_OP','INSUMO',$1,$2,$3,$4,$5,$6,$7,$4,'CONSUMO',$8)`,
            [l.insumoId, qq.op, (-l.cantidad).toFixed(6), cpp.toFixed(6), (-l.cantidad * cpp).toFixed(4), saldo.toFixed(6), (saldo * cpp).toFixed(4), req.usuario!.id]);
          await c.query(`UPDATE core.insumo SET stock = $1, estado = CASE WHEN $1::numeric < minimo THEN 'BAJO_MINIMO' ELSE 'OK' END, actualizado_en = now() WHERE id = $2`, [saldo.toFixed(6), l.insumoId]);
          await c.query('UPDATE core.requisicion_detalle SET cant_entregada = cant_entregada + $3, costo_entregado = costo_entregado + $4 WHERE requisicion_id = $1 AND insumo_id = $2',
            [qq.id, l.insumoId, l.cantidad.toFixed(6), (l.cantidad * cpp).toFixed(4)]);
        }
        const pend = (await c.query<{ n: string }>('SELECT count(*) n FROM core.requisicion_detalle WHERE requisicion_id = $1 AND cant_entregada + 0.000001 < cant_solicitada', [qq.id])).rows[0].n;
        const estado = Number(pend) === 0 ? 'ATENDIDA' : 'PARCIAL';
        await c.query('UPDATE core.requisicion SET estado = $2, atendida_en = now(), atendida_por = $3 WHERE id = $1', [qq.id, estado, req.usuario!.id]);
        return { codigo, op: qq.op, estado };
      });
      await auditar({ actorId: req.usuario!.id, actor: req.usuario!.nombre, rol: req.usuario!.rol, accion: 'REQUISICION_ATENDIDA', entidad: 'requisicion', entidadId: codigo, detalle: p.data, ip: req.ip });
      void emitirEvento('inventario.movimiento', r);
      if (r.estado === 'ATENDIDA') resolver(`requisicion:${r.op}`);
      return r;
    } catch (e) {
      const err = e as Error & { status?: number };
      if (!err.status) throw e;
      return reply.code(err.status).send(error(err.status, 'REQUISICION_INVALIDA', err.message));
    }
  });
}
