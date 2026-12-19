import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { q, tx, uno, num } from '../db.js';
import { autenticar, exigir, error } from '../seguridad.js';
import { auditar } from '../auditoria.js';
import { calcularOrden, fechaEntregaSugerida, reservarListo, turnosActivos, turnoDeLaHoja, fechaDelTurno, puedeIniciarTurno } from './flujo.js';
import { cierreOP, congelarReceta } from './operaciones.js';
import { avisar } from './notificaciones.js';

/**
 * Hoja de producción (LOT 1001…): el maestro ve en tiempo real los pedidos confirmados por cliente, cierra los pedidos
 * (pasan a producción y nace una OP por producto) y cierra la producción con lo realmente horneado. Reutiliza el motor
 * de las OP: sin requisición, los insumos se descargan al cerrar y el pan entra al almacén a su costo real.
 * Las líneas de promoción no entran: salen del stock.
 */

type Fila = { productoId: string; producto: string; porCliente: Record<string, number>; pedido: number };

/** Word 04: sin produccion.ver_clientes no se ve a qué cliente va cada pan (Producción solo ve cuánto hacer). */
async function matriz(filtro: string, params: unknown[], verClientes = true) {
  const lineas = await q<Record<string, string>>(`
    SELECT p.cliente_id, p.cliente, d.producto_id, d.producto, sum(d.cantidad) cantidad
    FROM core.pedido p JOIN core.pedido_detalle d ON d.pedido_id = p.id
    WHERE d.promocion_id IS NULL AND ${filtro}
    GROUP BY p.cliente_id, p.cliente, d.producto_id, d.producto ORDER BY p.cliente, d.producto`, params);
  const clientes = new Map<string, string>();
  const filas = new Map<string, Fila>();
  for (const l of lineas) {
    clientes.set(l.cliente_id, l.cliente);
    const f = filas.get(l.producto_id) ?? { productoId: l.producto_id, producto: l.producto, porCliente: {}, pedido: 0 };
    f.porCliente[l.cliente_id] = num(l.cantidad);
    f.pedido += num(l.cantidad);
    filas.set(l.producto_id, f);
  }
  if (!verClientes) return { clientes: [], filas: [...filas.values()].map((f) => ({ ...f, porCliente: {} })) };
  return { clientes: [...clientes].map(([id, nombre]) => ({ id, nombre })), filas: [...filas.values()] };
}

/** Kárdex de la hoja: lo que consumirán los panes pedidos, su costo (solo con costos.ver) y cómo queda cada insumo frente a su mínimo. */
async function insumosDe(filas: Fila[], verCostos: boolean) {
  const acumulado = new Map<string, { insumoId: string; insumo: string; unidad: string; cantidad: number; stock: number; costoTotal: number }>();
  const sinReceta: string[] = [];
  for (const f of filas) {
    const calc = await calcularOrden(f.productoId, f.pedido, 'PROPORCIONAL');
    if (!calc) { sinReceta.push(f.producto); continue; }
    for (const i of calc.insumos) {
      const a = acumulado.get(i.insumoId) ?? { insumoId: i.insumoId, insumo: i.insumo, unidad: i.unidad, cantidad: 0, stock: i.stock, costoTotal: 0 };
      a.cantidad += i.necesario;
      a.costoTotal += i.costo;
      acumulado.set(i.insumoId, a);
    }
  }
  const minimos = new Map((await q<{ id: string; minimo: string }>('SELECT id, minimo FROM core.insumo WHERE id = ANY($1::uuid[])', [[...acumulado.keys()]])).map((m) => [m.id, num(m.minimo)]));
  const insumos = [...acumulado.values()].map(({ costoTotal, ...a }) => {
    const restante = a.stock - a.cantidad, minimo = minimos.get(a.insumoId) ?? 0;
    return { ...a, ...(verCostos ? { costoUnitario: a.cantidad > 0 ? Number((costoTotal / a.cantidad).toFixed(4)) : 0, costoTotal: Number(costoTotal.toFixed(2)) } : {}), cantidad: Number(a.cantidad.toFixed(4)), restante: Number(restante.toFixed(4)), minimo, estado: restante < 0 ? 'FALTA' : restante < minimo ? 'ALERTA' : 'NORMAL' };
  });
  return { insumos, sinReceta };
}

/** Qué ve cada rol de la hoja (Sistema → Roles): clientes con produccion.ver_clientes; insumos y consumos con inventario.ver; costos con costos.ver. */
const vista = (permisos: Set<string>) => ({ clientes: permisos.has('produccion.ver_clientes'), insumos: permisos.has('inventario.ver'), costos: permisos.has('costos.ver') });

async function detalleHoja(codigo: string, ver: ReturnType<typeof vista>) {
  const verCostos = ver.costos;
  const h = await uno<Record<string, string>>(`SELECT h.id, h.codigo, h.fecha::text, h.estado, h.creado_en::text, h.cerrada_en::text, u.nombre cerrada_por, h.turno, t.nombre turno_nombre
    FROM core.hoja_produccion h LEFT JOIN core.usuario u ON u.id = h.cerrada_por LEFT JOIN core.turno_produccion t ON t.codigo = h.turno WHERE h.codigo = $1`, [codigo]);
  if (!h) return null;
  const { clientes, filas } = await matriz('p.hoja_id = $1', [h.id], ver.clientes);
  const ops = await q<Record<string, string>>(`SELECT o.codigo, o.producto_id, o.producto, o.cantidad, o.cantidad_producida, o.costo_total, p.precio_con_igv
    FROM core.orden_produccion o JOIN core.producto p ON p.id = o.producto_id WHERE o.hoja_id = $1 AND o.estado <> 'ANULADA' ORDER BY o.producto`, [h.id]);
  // Lo solicitado es lo de la orden: un pedido al que le faltó pan ya pasó a otra hoja, pero el lote se hizo también para él.
  for (const o of ops) {
    const f = filas.find((x) => x.productoId === o.producto_id);
    if (f) f.pedido = num(o.cantidad);
    else filas.push({ productoId: o.producto_id, producto: o.producto, porCliente: {}, pedido: num(o.cantidad) });
  }
  const igv = num((await uno<{ valor: string }>("SELECT valor FROM core.parametro WHERE clave = 'igv'"))?.valor ?? '0.18');
  const resumen = ops.map((o) => {
    const real = o.cantidad_producida === null ? null : num(o.cantidad_producida);
    const venta = real === null ? null : Number((real * num(o.precio_con_igv) / (1 + igv)).toFixed(2));
    const costo = o.costo_total === null ? null : num(o.costo_total);
    const rentabilidad = venta === null || costo === null ? null : Number((venta - costo).toFixed(2));
    return { op: o.codigo, productoId: o.producto_id, producto: o.producto, pedido: num(o.cantidad), real,
      ...(verCostos ? { costo, venta, rentabilidad, pctRentabilidad: venta && rentabilidad !== null ? Number((rentabilidad / venta * 100).toFixed(2)) : null } : {}) };
  });
  const usados = !ver.insumos ? [] : await q<Record<string, string>>(`SELECT i.nombre insumo, i.unidad_inventario unidad, sum(-m.cantidad) cantidad, sum(-m.valor) costo
    FROM core.movimiento_inventario m JOIN core.insumo i ON i.id = m.insumo_id
    WHERE m.tipo = 'CONSUMO_OP' AND m.documento = ANY($1::text[]) GROUP BY i.nombre, i.unidad_inventario ORDER BY i.nombre`, [ops.map((o) => o.codigo)]);
  const porComprar = !ver.insumos ? [] : await q<Record<string, string>>(`SELECT nombre insumo, unidad_inventario unidad, stock, minimo, minimo - stock falta FROM core.insumo
    WHERE activo AND maneja_stock AND stock < minimo ORDER BY (minimo - stock) DESC LIMIT 100`);
  const n = (x: string) => num(x);
  return {
    tolerancia: num((await uno<{ valor: string }>("SELECT valor FROM core.parametro WHERE clave = 'tolerancia_produccion'"))?.valor ?? '0.10'),
    codigo: h.codigo, fecha: h.fecha, estado: h.estado, turno: h.turno, turnoNombre: h.turno_nombre, creadoEn: h.creado_en, cerradaEn: h.cerrada_en, cerradaPor: h.cerrada_por, clientes, filas, resumen,
    insumosUsados: usados.map((u) => ({ insumo: u.insumo, unidad: u.unidad, cantidad: n(u.cantidad), ...(verCostos ? { costo: n(u.costo) } : {}) })),
    insumosPorComprar: porComprar.map((p) => ({ insumo: p.insumo, unidad: p.unidad, stock: n(p.stock), minimo: n(p.minimo), falta: n(p.falta) })),
  };
}

const Fecha = z.object({ fecha: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), turno: z.string().trim().toUpperCase().max(20).optional(), atrasados: z.enum(['0', '1']).optional() });
/** Pedidos del turno: los de ese turno y los que no tienen turno (anteriores o sin franja), que entran a la primera hoja de su fecha. */
const DEL_TURNO = (n: number) => `($${n}::text IS NULL OR p.turno IS NULL OR p.turno = $${n})`;
/** Lo que entra a la hoja: los pedidos de su fecha ($1) y turno ($2) y, con $3, los atrasados (no se pudieron producir en su turno). */
const EN_HOJA = `p.estado = 'CONFIRMADO' AND ((p.fecha_entrega = $1::date AND ${DEL_TURNO(2)}) OR ($3::boolean AND p.hoja_id IS NULL AND core.pedido_atrasado(p.fecha_entrega, p.turno)))`;
const fallo = (status: number, mensaje: string) => Object.assign(new Error(mensaje), { status });

export async function rutasHojas(app: FastifyInstance) {
  // Pedidos confirmados que aún no se cierran, por fecha de entrega: es lo que el maestro ve llenarse en tiempo real.
  app.get('/produccion/hoja', { preHandler: autenticar }, async (req, reply) => {
    if (!exigir(req, reply, 'produccion.ver')) return;
    const p = Fecha.safeParse(req.query);
    if (!p.success) return reply.code(422).send(error(422, 'DATOS_INVALIDOS', 'Fecha inválida.'));
    // Informe QA #02, caso 06: sin turno elegido se propone el que toca (tras cerrar el día pasa a la noche) y la fecha sale del turno.
    const sugerido = await turnoDeLaHoja();
    const turno = p.data.turno || sugerido?.turno.codigo || null;
    const cat = turno ? (await turnosActivos()).find((t) => t.codigo === turno) : undefined;
    const fechas = (await q<{ fecha: string }>(`SELECT DISTINCT p.fecha_entrega::text fecha FROM core.pedido p JOIN core.pedido_detalle d ON d.pedido_id = p.id
      WHERE p.estado = 'CONFIRMADO' AND d.promocion_id IS NULL AND ${DEL_TURNO(1)} ORDER BY 1 LIMIT 30`, [turno])).map((f) => f.fecha);
    const fecha = p.data.fecha ?? (cat?.hora_fin ? fechaDelTurno(cat) : fechas[0] ?? await fechaEntregaSugerida());
    const ver = vista(req.usuario!.permisos);
    // Los atrasados solo se suman a la hoja que toca producir ahora, no al mirar otras fechas.
    const actual = !!cat && fecha === fechaDelTurno(cat);
    const atrasados = !actual ? [] : await q<{ codigo: string; cliente: string; fecha: string; entrega: string | null }>(`SELECT p.codigo, p.cliente, p.fecha_entrega::text fecha, t.entrega
      FROM core.pedido p LEFT JOIN core.turno_produccion t ON t.codigo = p.turno
      WHERE p.estado = 'CONFIRMADO' AND p.hoja_id IS NULL AND core.pedido_atrasado(p.fecha_entrega, p.turno)
        AND EXISTS (SELECT 1 FROM core.pedido_detalle d WHERE d.pedido_id = p.id AND d.promocion_id IS NULL) ORDER BY p.fecha_entrega, p.creado_en`);
    const { clientes, filas } = await matriz(EN_HOJA, [fecha, turno, actual && p.data.atrasados !== '0'], ver.clientes);
    // Sin receta se avisa a todos; el kárdex (consumos y totales) solo a quien ve el inventario.
    const { insumos, sinReceta } = await insumosDe(filas, ver.costos);
    // Si aún no es hora de iniciar ese turno (o la fecha no es la que produce), el mensaje se muestra y «Cerrar pedidos» se desactiva.
    return { fecha, turno, turnoSugerido: sugerido?.turno.codigo ?? null, disponible: cat ? puedeIniciarTurno(cat, fecha) : null,
      atrasados: atrasados.map(({ cliente, ...a }) => ({ ...a, ...(ver.clientes ? { cliente } : {}) })), fechas, clientes, filas, insumos: ver.insumos ? insumos : [], sinReceta };
  });

  // Informe QA #02, caso 05: todos los pedidos confirmados que aún no están en un lote (el corte de un turno no oculta los de otros),
  // por día de producción y turno: el de su entrega, o la víspera si su turno es de noche; sin turno, la víspera (como antes).
  app.get('/produccion/pendientes', { preHandler: autenticar }, async (req, reply) => {
    if (!exigir(req, reply, 'produccion.ver')) return;
    const ver = vista(req.usuario!.permisos);
    const filas = await q<Record<string, string>>(`
      SELECT p.codigo, p.cliente, p.fecha_entrega::text fecha, p.turno, t.nombre turno_nombre, t.entrega, core.pedido_atrasado(p.fecha_entrega, p.turno) atrasado, p.falto_lote,
             (p.fecha_entrega - CASE WHEN coalesce(t.dia_anterior, true) THEN 1 ELSE 0 END)::text produce,
             json_agg(json_build_object('producto', d.producto, 'cantidad', d.cantidad) ORDER BY d.producto) items
      FROM core.pedido p JOIN core.pedido_detalle d ON d.pedido_id = p.id AND d.promocion_id IS NULL LEFT JOIN core.turno_produccion t ON t.codigo = p.turno
      WHERE p.estado = 'CONFIRMADO' AND p.hoja_id IS NULL
      GROUP BY p.id, t.codigo ORDER BY 8, p.turno NULLS LAST, p.creado_en LIMIT 300`);
    return filas.map((f) => ({ codigo: f.codigo, ...(ver.clientes ? { cliente: f.cliente } : {}), fecha: f.fecha, turno: f.turno, turnoNombre: f.turno_nombre, entrega: f.entrega, produce: f.produce, atrasado: Boolean(f.atrasado), faltoLote: f.falto_lote,
      items: (f.items as unknown as Array<{ producto: string; cantidad: string }>).map((i) => ({ producto: i.producto, cantidad: num(i.cantidad) })) }));
  });

  // Historial: toda hoja, en curso o cerrada.
  app.get('/produccion/hojas', { preHandler: autenticar }, async (req, reply) => {
    if (!exigir(req, reply, 'produccion.ver')) return;
    // Turno opcional: el reporte de producción por turno (mañana, noche…) sale de este mismo listado.
    const t = z.object({ turno: z.string().trim().toUpperCase().max(20).optional() }).safeParse(req.query);
    const filas = await q<Record<string, string>>(`SELECT h.codigo, h.fecha::text, h.estado, h.cerrada_en::text, h.turno, t.nombre turno_nombre,
        (SELECT count(*) FROM core.orden_produccion o WHERE o.hoja_id = h.id) productos,
        (SELECT coalesce(sum(o.cantidad_producida), 0) FROM core.orden_produccion o WHERE o.hoja_id = h.id) unidades,
        -- REQ-01 (informe final): qué panes y cuántos tiene el lote, sin abrirlo (lo producido; en curso, lo solicitado).
        (SELECT coalesce(json_agg(json_build_object('producto', o.producto, 'cantidad', coalesce(o.cantidad_producida, o.cantidad)) ORDER BY o.producto), '[]')
           FROM core.orden_produccion o WHERE o.hoja_id = h.id AND o.estado <> 'ANULADA') detalle
      FROM core.hoja_produccion h LEFT JOIN core.turno_produccion t ON t.codigo = h.turno
      WHERE ($1::text IS NULL OR h.turno = $1) ORDER BY h.creado_en DESC LIMIT 200`, [t.success && t.data.turno ? t.data.turno : null]);
    return filas.map((f) => ({ codigo: f.codigo, fecha: f.fecha, estado: f.estado, turno: f.turno, turnoNombre: f.turno_nombre, cerradaEn: f.cerrada_en, productos: num(f.productos), unidades: num(f.unidades),
      detalle: (f.detalle as unknown as Array<{ producto: string; cantidad: string }>).map((d) => ({ producto: d.producto, cantidad: num(d.cantidad) })) }));
  });

  app.get('/produccion/hojas/:codigo', { preHandler: autenticar }, async (req, reply) => {
    if (!exigir(req, reply, 'produccion.ver')) return;
    const d = await detalleHoja((req.params as { codigo: string }).codigo, vista(req.usuario!.permisos));
    return d ?? reply.code(404).send(error(404, 'NO_ENCONTRADO', 'La hoja no existe.'));
  });

  // Cerrar pedidos: pasan a producción, nace el lote y una OP por producto (sin requisición: se descarga al cerrar).
  app.post('/produccion/hoja/cerrar-pedidos', { preHandler: autenticar }, async (req, reply) => {
    if (!exigir(req, reply, 'produccion.planificar')) return;
    const p = z.object({ fecha: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Elige la fecha de entrega.'), turno: z.string().trim().toUpperCase().max(20).optional(),
      // Pedidos que no se pudieron producir en su turno: entran a este lote salvo que el maestro los desmarque.
      atrasados: z.boolean().default(true) }).safeParse(req.body);
    if (!p.success) return reply.code(422).send(error(422, 'DATOS_INVALIDOS', p.error.issues[0]?.message ?? 'Fecha inválida.'));
    try {
      const { codigo, movidos } = await tx(async (c) => {
        // Turno del catálogo (Maestros → Tablas auxiliares → Turnos de producción): obligatorio mientras haya alguno activo.
        const turnos = (await c.query<{ codigo: string }>('SELECT codigo FROM core.turno_produccion WHERE activo')).rows.map((x) => x.codigo);
        if (turnos.length && !p.data.turno) throw fallo(422, 'Elige el turno de esta producción.');
        if (p.data.turno && !turnos.includes(p.data.turno)) throw fallo(422, 'Ese turno no existe o está inactivo.');
        const cat = p.data.turno ? (await turnosActivos()).find((t) => t.codigo === p.data.turno) : undefined;
        const bloqueo = cat ? puedeIniciarTurno(cat, p.data.fecha) : null;
        if (bloqueo) throw fallo(409, bloqueo);
        // Los pedidos de este turno (y los sin turno) y los atrasados; los de otro turno que aún está a tiempo esperan su hoja.
        const conAtrasados = p.data.atrasados && !!cat && p.data.fecha === fechaDelTurno(cat);
        const elegidos = (await c.query<{ id: string; codigo: string; atrasado: boolean }>(`SELECT p.id, p.codigo, NOT (p.fecha_entrega = $1::date AND ${DEL_TURNO(2)}) atrasado FROM core.pedido p WHERE ${EN_HOJA}
          AND EXISTS (SELECT 1 FROM core.pedido_detalle d WHERE d.pedido_id = p.id AND d.promocion_id IS NULL) ORDER BY p.id FOR UPDATE`, [p.data.fecha, p.data.turno ?? null, conAtrasados])).rows;
        const pedidos = elegidos.map((x) => x.id), atrasados = elegidos.filter((x) => x.atrasado);
        if (!pedidos.length) throw fallo(409, p.data.turno ? 'No hay pedidos confirmados de ese turno para esa fecha.' : 'No hay pedidos confirmados para esa fecha.');
        const lineas = (await c.query<{ producto_id: string; cantidad: string }>(`SELECT producto_id, sum(cantidad) cantidad FROM core.pedido_detalle
          WHERE pedido_id = ANY($1::uuid[]) AND promocion_id IS NULL GROUP BY producto_id ORDER BY producto_id`, [pedidos])).rows;
        const cod = (await c.query<{ n: string }>(`SELECT 'LOT ' || nextval('core.hoja_produccion_seq') n`)).rows[0].n;
        const hojaId = (await c.query<{ id: string }>('INSERT INTO core.hoja_produccion (codigo, fecha, creado_por, turno) VALUES ($1,$2,$3,$4) RETURNING id', [cod, p.data.fecha, req.usuario!.id, p.data.turno ?? null])).rows[0].id;
        for (const l of lineas) {
          const rec = (await c.query<{ id: string; producto: string; merma_estandar: string }>(`SELECT r.id, r.producto, r.merma_estandar FROM core.receta r WHERE r.producto_id = $1 AND r.estado = 'VIGENTE'`, [l.producto_id])).rows[0];
          const calc = rec ? await calcularOrden(l.producto_id, num(l.cantidad), 'PROPORCIONAL') : null;
          if (!rec || !calc) {
            const n = (await c.query<{ nombre: string }>('SELECT nombre FROM core.producto WHERE id = $1', [l.producto_id])).rows[0]?.nombre;
            throw fallo(422, `${n ?? 'Un producto'} no tiene receta vigente: créala en Recetas antes de cerrar los pedidos.`);
          }
          const op = (await c.query<{ n: string }>(`SELECT 'OP-' || to_char(now(),'YYYY') || '-' || lpad(nextval('core.op_correlativo_seq')::text, 6, '0') n`)).rows[0].n;
          // lotes NULL: el maestro puede producir más que lo pedido (460 de 450); el costo se calcula con lo real.
          const opId = (await c.query<{ id: string }>(`INSERT INTO core.orden_produccion (codigo, producto_id, producto, receta_id, cantidad, estado, entrega, responsable, merma_esperada, criterio,
              unidades_esperadas, masa_kg, hoja_id, iniciada_en, avance) VALUES ($1,$2,$3,$4,$5,'EN_PROCESO',$6,$7,$8,'PROPORCIONAL',$9,$10,$11,now(),0.05) RETURNING id`,
            [op, l.producto_id, rec.producto, rec.id, l.cantidad, p.data.fecha, req.usuario!.nombre, rec.merma_estandar, calc.unidadesObtenidas, calc.masaKg, hojaId])).rows[0].id;
          await congelarReceta(c, opId, rec.id);
        }
        await c.query(`UPDATE core.pedido SET estado = 'EN_PRODUCCION', hoja_id = $2, falto_lote = NULL WHERE id = ANY($1::uuid[])`, [pedidos, hojaId]);
        // El atrasado toma la entrega de esta hoja: Despacho y el cliente ven la fecha correcta.
        if (atrasados.length) await c.query('UPDATE core.pedido SET fecha_entrega = $2::date, turno = $3 WHERE id = ANY($1::uuid[])', [atrasados.map((x) => x.id), p.data.fecha, p.data.turno ?? null]);
        return { codigo: cod, movidos: atrasados.map((x) => x.codigo) };
      });
      await auditar({ actorId: req.usuario!.id, actor: req.usuario!.nombre, rol: req.usuario!.rol, accion: 'HOJA_PEDIDOS_CERRADOS', entidad: 'hoja_produccion', entidadId: codigo, detalle: { ...p.data, pedidosAtrasados: movidos }, ip: req.ip });
      return reply.code(201).send({ codigo, estado: 'EN_PRODUCCION', atrasados: movidos });
    } catch (e) {
      const err = e as Error & { status?: number };
      if (!err.status) throw e;
      return reply.code(err.status).send(error(err.status, 'HOJA_INVALIDA', err.message));
    }
  });

  const Cierre = z.object({ lineas: z.array(z.object({ productoId: z.string().uuid(), real: z.number().min(0).max(100_000), merma: z.number().min(0).max(100_000).default(0) })).min(1).max(100), confirmar: z.boolean().default(false) });

  // Cerrar producción: cada pan entra al almacén con lo real, se descargan los insumos y los pedidos quedan listos.
  app.post('/produccion/hojas/:codigo/cerrar', { preHandler: autenticar }, async (req, reply) => {
    if (!exigir(req, reply, 'produccion.ejecutar')) return;
    const { codigo } = req.params as { codigo: string };
    const p = Cierre.safeParse(req.body);
    if (!p.success) return reply.code(422).send(error(422, 'DATOS_INVALIDOS', 'Indica la producción real de cada pan.'));
    try {
      const r = await tx(async (c) => {
        const h = (await c.query<{ id: string; estado: string }>('SELECT id, estado FROM core.hoja_produccion WHERE codigo = $1 FOR UPDATE', [codigo])).rows[0];
        if (!h) throw fallo(404, 'La hoja no existe.');
        if (h.estado !== 'EN_PRODUCCION') throw fallo(409, 'La producción de esta hoja ya se cerró.');
        const ops = (await c.query<{ codigo: string; producto_id: string; producto: string; cantidad: string }>(`SELECT codigo, producto_id, producto, cantidad FROM core.orden_produccion
          WHERE hoja_id = $1 AND estado = 'EN_PROCESO' ORDER BY producto_id`, [h.id])).rows;
        const reales = new Map(p.data.lineas.map((l) => [l.productoId, l]));
        // Word 04 (200 pedidos, 2,080 producidos): una diferencia grande se confirma antes de mover el almacén.
        const tol = num((await c.query<{ valor: string }>("SELECT valor FROM core.parametro WHERE clave = 'tolerancia_produccion'")).rows[0]?.valor ?? '0');
        const fuera = ops.filter((o) => { const l = reales.get(o.producto_id), ped = num(o.cantidad); return tol > 0 && l && ped > 0 && Math.abs(l.real - ped) / ped > tol; });
        if (fuera.length && !p.data.confirmar) throw fallo(409, `Lo producido de ${fuera.map((o) => o.producto).join(', ')} se aleja de lo solicitado: revísalo y confirma para grabar.`);
        for (const op of ops) {
          const l = reales.get(op.producto_id);
          if (!l) throw fallo(422, `Falta la producción real de ${op.producto}.`);
          const total = l.real + l.merma;
          await cierreOP(c, { codigo: op.codigo, cantidadProducida: l.real, unidadesMerma: l.merma, mermaReal: total > 0 ? l.merma / total : 0, motivoMerma: '', usuarioId: req.usuario!.id, sinRecalcular: true });
        }
        await c.query('SELECT core.recalcular_costos()');
        await c.query(`UPDATE core.hoja_produccion SET estado = 'CERRADA', cerrada_por = $2, cerrada_en = now() WHERE id = $1`, [h.id, req.usuario!.id]);
        // Con lo producido, los pedidos del lote quedan listos por orden de llegada. Al que no le alcance vuelve a pendientes y entra en la siguiente hoja.
        const pedidos = (await c.query<{ id: string; codigo: string }>(`SELECT id, codigo FROM core.pedido WHERE hoja_id = $1 AND estado = 'EN_PRODUCCION' ORDER BY creado_en FOR UPDATE`, [h.id])).rows;
        const lote = new Map(ops.map((o) => [o.producto_id, reales.get(o.producto_id)!.real]));
        const sinStock: string[] = [];
        for (const x of pedidos) {
          if (await reservarListo(c, x.id, false, false, lote)) await c.query(`UPDATE core.pedido SET estado = 'LISTO' WHERE id = $1`, [x.id]);
          else {
            await c.query(`UPDATE core.pedido SET estado = 'CONFIRMADO', hoja_id = NULL, falto_lote = $2 WHERE id = $1`, [x.id, codigo]);
            sinStock.push(x.codigo);
          }
        }
        return { listos: pedidos.length - sinStock.length, sinStock };
      });
      await auditar({ actorId: req.usuario!.id, actor: req.usuario!.nombre, rol: req.usuario!.rol, accion: 'HOJA_PRODUCCION_CERRADA', entidad: 'hoja_produccion', entidadId: codigo, detalle: { ...p.data, ...r }, ip: req.ip });
      if (r.sinStock.length) avisar([{ permiso: 'pedidos.gestionar' }], { tipo: 'pedido', titulo: `${codigo}: faltó producción`, cuerpo: `No alcanzó para ${r.sinStock.join(', ')}: vuelven a pendientes y entran en la siguiente hoja.`, ruta: '/ventas/pedidos' });
      return { codigo, estado: 'CERRADA', ...r };
    } catch (e) {
      const err = e as Error & { status?: number };
      if (!err.status) throw e;
      return reply.code(err.status).send(error(err.status, 'HOJA_INVALIDA', err.message.replace(/^STOCK_INSUFICIENTE:/, 'Stock insuficiente de ')));
    }
  });
}
