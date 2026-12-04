import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { q, uno, num } from '../db.js';
import { autenticar, exigir, error } from '../seguridad.js';
import { auditar } from '../auditoria.js';
import { notificar } from './notificaciones.js';
import { libroExcel } from '../xlsx.js';

/**
 * Despacho y promociones. Cargar un pedido a la móvil es el mismo POST /ventas de siempre (descuenta stock, genera la
 * cuenta por cobrar y pasa el pedido a DESPACHADO, «En tránsito»), con el vehículo y los empaques usados.
 */

const Vehiculo = z.object({
  placa: z.string().trim().toUpperCase().regex(/^[A-Z0-9-]{3,12}$/, 'Placa inválida'),
  descripcion: z.string().trim().max(80).default(''),
  conductor: z.string().trim().max(80).default(''),
  activo: z.boolean().default(true),
});

// Unidades tomadas en pedidos vivos y lo que queda: lo ofrecido menos lo tomado, sin pasar del stock libre.
const VENDIDAS = `coalesce((SELECT sum(d.cantidad) FROM core.pedido_detalle d JOIN core.pedido k ON k.id = d.pedido_id WHERE d.promocion_id = x.id AND k.estado NOT IN ('CANCELADO','RECHAZADO')), 0)`;
// Lo que queda de la oferta sin pasar del pan libre (stock − apartado − vencido).
const DISPONIBLE = `greatest(least(core.stock_libre(p.id), coalesce(x.cantidad - ${VENDIDAS}, core.stock_libre(p.id))), 0)`;

const hoyLima = () => new Date(Date.now() - 5 * 3_600_000).toISOString().slice(0, 10);

const Promocion = z.object({
  productoId: z.string().uuid(),
  titulo: z.string().trim().min(3, 'Escribe el título.').max(80),
  precioConIgv: z.number().positive('Indica el precio de promoción.').max(100_000),
  desde: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  hasta: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  activa: z.boolean().default(true),
  avisar: z.boolean().default(false),
  // Unidades que se ofrecen (10 panes en oferta); vacío = hasta agotar el stock del producto.
  cantidad: z.number().int().positive().max(100_000).nullable().default(null),
}).refine((d) => d.hasta >= d.desde, { message: 'La fecha final no puede ser anterior a la inicial.', path: ['hasta'] });

export async function rutasDespacho(app: FastifyInstance) {
  // Excel real desde cualquier pantalla: recibe solo las filas que el usuario ya ve y las devuelve como .xlsx; no consulta datos.
  const Exportar = z.object({ nombre: z.string().trim().min(1).max(80), filas: z.array(z.record(z.string(), z.unknown())).max(100_000) });
  app.post('/exportar/excel', { preHandler: autenticar, bodyLimit: 20_000_000, config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req, reply) => {
    const p = Exportar.safeParse(req.body);
    if (!p.success) return reply.code(422).send(error(422, 'DATOS_INVALIDOS', 'No se pudo armar el Excel.'));
    const archivo = p.data.nombre.replace(/[^\p{L}\p{N}._-]+/gu, '-');
    return reply.header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .header('Content-Disposition', `attachment; filename="${encodeURIComponent(archivo)}.xlsx"`)
      .header('Cache-Control', 'no-store').send(libroExcel(p.data.nombre, p.data.filas));
  });

  /* ---------------------------------------------------------------- despacho */
  app.get('/despacho', { preHandler: autenticar }, async (req, reply) => {
    if (!exigir(req, reply, 'despacho.ver')) return;
    const pedidos = await q<Record<string, unknown>>(`
      SELECT p.id, p.codigo, p.cliente, p.estado, p.total, p.direccion, p.fecha_entrega::text fecha, p.observaciones, ve.placa vehiculo, p.es_oferta "esStock",
             -- Informe QA/UX: franja de entrega (mañana, tarde) del turno que produjo el pedido.
             (SELECT t.entrega FROM core.turno_produccion t WHERE t.codigo = p.turno) "turnoEntrega",
             coalesce((SELECT json_agg(json_build_object('productoId', d.producto_id, 'producto', d.producto, 'cantidad', d.cantidad, 'presentacion', d.presentacion_codigo,
               'cantidadPresentacion', d.cantidad_presentacion) ORDER BY d.id) FROM core.pedido_detalle d WHERE d.pedido_id = p.id), '[]') items,
             coalesce((SELECT json_agg(json_build_object('insumo', e.insumo, 'cantidad', e.cantidad) ORDER BY e.id) FROM core.pedido_empaque e WHERE e.pedido_id = p.id), '[]') empaques
      FROM core.pedido p LEFT JOIN core.vehiculo ve ON ve.id = p.vehiculo_id
      WHERE p.estado IN ('LISTO','DESPACHADO') ORDER BY p.estado DESC, p.fecha_entrega, p.creado_en LIMIT 200`);
    const vehiculos = await q<Record<string, unknown>>('SELECT id, placa, descripcion, conductor, activo FROM core.vehiculo ORDER BY activo DESC, placa');
    const empaques = await q<Record<string, string>>(`SELECT i.id, i.nombre, i.unidad_inventario unidad, i.stock FROM core.insumo i JOIN core.tipo_insumo t ON t.codigo = i.tipo
      WHERE t.es_empaque AND i.activo ORDER BY i.nombre`);
    return {
      pedidos: pedidos.map((p) => ({ ...p, total: num(p.total as string) })),
      vehiculos, empaques: empaques.map((e) => ({ ...e, stock: num(e.stock) })),
    };
  });

  app.post('/vehiculos', { preHandler: autenticar }, async (req, reply) => {
    if (!exigir(req, reply, 'despacho.gestionar')) return;
    const p = Vehiculo.safeParse(req.body);
    if (!p.success) return reply.code(422).send(error(422, 'DATOS_INVALIDOS', p.error.issues[0]?.message ?? 'Vehículo inválido.'));
    const d = p.data;
    if (await uno('SELECT 1 FROM core.vehiculo WHERE placa = $1', [d.placa])) return reply.code(409).send(error(409, 'PLACA_REPETIDA', 'Ya existe un vehículo con esa placa.'));
    const f = await uno<{ id: string }>('INSERT INTO core.vehiculo (placa, descripcion, conductor, activo) VALUES ($1,$2,$3,$4) RETURNING id', [d.placa, d.descripcion, d.conductor, d.activo]);
    await auditar({ actorId: req.usuario!.id, actor: req.usuario!.nombre, rol: req.usuario!.rol, accion: 'VEHICULO_CREADO', entidad: 'vehiculo', entidadId: f!.id, detalle: d, ip: req.ip });
    return reply.code(201).send({ id: f!.id, ...d });
  });

  app.patch('/vehiculos/:id', { preHandler: autenticar }, async (req, reply) => {
    if (!exigir(req, reply, 'despacho.gestionar')) return;
    const { id } = req.params as { id: string };
    const p = Vehiculo.safeParse(req.body);
    if (!p.success || !z.string().uuid().safeParse(id).success) return reply.code(422).send(error(422, 'DATOS_INVALIDOS', p.success ? 'Vehículo inválido.' : p.error.issues[0]?.message ?? 'Vehículo inválido.'));
    const d = p.data;
    if (await uno('SELECT 1 FROM core.vehiculo WHERE placa = $1 AND id <> $2', [d.placa, id])) return reply.code(409).send(error(409, 'PLACA_REPETIDA', 'Ya existe un vehículo con esa placa.'));
    const r = await q('UPDATE core.vehiculo SET placa=$2, descripcion=$3, conductor=$4, activo=$5 WHERE id=$1 RETURNING id', [id, d.placa, d.descripcion, d.conductor, d.activo]);
    if (!r.length) return reply.code(404).send(error(404, 'NO_ENCONTRADO', 'El vehículo no existe.'));
    await auditar({ actorId: req.usuario!.id, actor: req.usuario!.nombre, rol: req.usuario!.rol, accion: 'VEHICULO_EDITADO', entidad: 'vehiculo', entidadId: id, detalle: d, ip: req.ip });
    return { id, ...d };
  });

  /* ------------------------------------------------------------- promociones */
  // Lo que ve el cliente: promociones vigentes con unidades: lo que queda de la oferta, sin pasar del stock libre.
  app.get('/promociones/vigentes', { preHandler: autenticar }, async () => {
    // Respuesta del ingeniero: el cliente ve el aviso (precio y cuánto queda) y la pide al vendedor, salvo que Parámetros lo permita.
    const pedible = (await uno<{ valor: string }>("SELECT valor FROM core.parametro WHERE clave = 'ofertas_pedido_cliente'"))?.valor === 'true';
    const igv = num((await uno<{ valor: string }>("SELECT valor FROM core.parametro WHERE clave = 'igv'"))?.valor ?? '0.18');
    const filas = await q<Record<string, string>>(`SELECT x.id, x.producto_id, p.nombre producto, x.titulo, x.precio_con_igv, p.precio_con_igv precio_normal, x.hasta::text, p.imagen_id,
        ${DISPONIBLE} disponible
      FROM core.promocion x JOIN core.producto p ON p.id = x.producto_id
      WHERE x.activa AND p.estado = 'ACTIVO' AND $1::date BETWEEN x.desde AND x.hasta AND ${DISPONIBLE} >= 1 ORDER BY x.hasta, p.nombre`, [hoyLima()]);
    return filas.map((f) => ({ id: f.id, productoId: f.producto_id, producto: f.producto, titulo: f.titulo, precioConIgv: num(f.precio_con_igv), precioNormal: num(f.precio_normal),
      hasta: f.hasta, imagenId: f.imagen_id, disponible: Math.floor(num(f.disponible)), precioNeto: Number((num(f.precio_con_igv) / (1 + igv)).toFixed(4)), pedible }));
  });

  app.get('/promociones', { preHandler: autenticar }, async (req, reply) => {
    if (!exigir(req, reply, 'promociones.gestionar')) return;
    const filas = await q<Record<string, string>>(`SELECT x.id, x.producto_id, p.nombre producto, x.titulo, x.precio_con_igv, p.precio_con_igv precio_normal, x.desde::text, x.hasta::text, x.activa, x.cantidad, x.agotada_en::text agotada_en,
        ${DISPONIBLE} disponible, ${VENDIDAS} vendidas
      FROM core.promocion x JOIN core.producto p ON p.id = x.producto_id ORDER BY x.hasta DESC, x.creado_en DESC LIMIT 200`);
    return filas.map((f) => ({ id: f.id, productoId: f.producto_id, producto: f.producto, titulo: f.titulo, precioConIgv: num(f.precio_con_igv), precioNormal: num(f.precio_normal),
      desde: f.desde, hasta: f.hasta, activa: Boolean(f.activa), cantidad: f.cantidad === null ? null : num(f.cantidad), agotadaEn: f.agotada_en,
      disponible: Math.floor(num(f.disponible)), vendidas: num(f.vendidas) }));
  });

  const avisarPromocion = async (d: z.infer<typeof Promocion>, id: string) => {
    const cuentas = await q<{ id: string }>(`SELECT u.id FROM core.usuario u JOIN core.cliente c ON c.id = u.cliente_id WHERE u.estado = 'ACTIVO' AND c.estado = 'ACTIVO'`);
    const pedible = (await uno<{ valor: string }>("SELECT valor FROM core.parametro WHERE clave = 'ofertas_pedido_cliente'"))?.valor === 'true';
    // Cuánto queda de verdad (oferta limitada o pan libre), como pidió el ingeniero: «de S/ 1 a 0.80, me quedan 10».
    const queda = Math.floor(num((await uno<{ n: string }>(`SELECT ${DISPONIBLE} n FROM core.promocion x JOIN core.producto p ON p.id = x.producto_id WHERE x.id = $1`, [id]))?.n ?? '0'));
    const normal = num((await uno<{ p: string }>('SELECT precio_con_igv p FROM core.producto WHERE id = $1', [d.productoId]))?.p ?? '0');
    await notificar(cuentas.map((u) => ({ usuarioId: u.id })), { tipo: 'promocion', titulo: d.titulo,
      cuerpo: `De S/ ${normal.toFixed(2)} a S/ ${d.precioConIgv.toFixed(2)} c/u${queda > 0 ? ` · quedan ${queda} unidades` : ''} · hasta el ${d.hasta.split('-').reverse().join('/')}. ${pedible ? 'Pídela en el catálogo.' : 'Pídesela a tu vendedor.'}`, ruta: '/catalogo' });
  };

  app.post('/promociones', { preHandler: autenticar }, async (req, reply) => {
    if (!exigir(req, reply, 'promociones.gestionar')) return;
    const p = Promocion.safeParse(req.body);
    if (!p.success) return reply.code(422).send(error(422, 'DATOS_INVALIDOS', p.error.issues[0]?.message ?? 'Promoción inválida.'));
    const d = p.data;
    if (!(await uno(`SELECT 1 FROM core.producto WHERE id = $1 AND estado = 'ACTIVO'`, [d.productoId]))) return reply.code(422).send(error(422, 'PRODUCTO_INVALIDO', 'El producto no existe o está inactivo.'));
    const f = await uno<{ id: string }>(`INSERT INTO core.promocion (producto_id, titulo, precio_con_igv, desde, hasta, activa, creado_por, cantidad) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [d.productoId, d.titulo, d.precioConIgv.toFixed(4), d.desde, d.hasta, d.activa, req.usuario!.id, d.cantidad]);
    await auditar({ actorId: req.usuario!.id, actor: req.usuario!.nombre, rol: req.usuario!.rol, accion: 'PROMOCION_CREADA', entidad: 'promocion', entidadId: f!.id, detalle: d, ip: req.ip });
    if (d.avisar && d.activa) await avisarPromocion(d, f!.id);
    return reply.code(201).send({ id: f!.id });
  });

  app.patch('/promociones/:id', { preHandler: autenticar }, async (req, reply) => {
    if (!exigir(req, reply, 'promociones.gestionar')) return;
    const { id } = req.params as { id: string };
    const p = Promocion.safeParse(req.body);
    if (!p.success || !z.string().uuid().safeParse(id).success) return reply.code(422).send(error(422, 'DATOS_INVALIDOS', p.success ? 'Promoción inválida.' : p.error.issues[0]?.message ?? 'Promoción inválida.'));
    const d = p.data;
    // Editarla (más unidades, otra fecha) la reabre si estaba agotada; lo tomado se cuenta siempre de los pedidos vivos.
    const r = await q('UPDATE core.promocion SET producto_id=$2, titulo=$3, precio_con_igv=$4, desde=$5, hasta=$6, activa=$7, cantidad=$8, agotada_en = NULL WHERE id=$1 RETURNING id',
      [id, d.productoId, d.titulo, d.precioConIgv.toFixed(4), d.desde, d.hasta, d.activa, d.cantidad]);
    if (!r.length) return reply.code(404).send(error(404, 'NO_ENCONTRADO', 'La promoción no existe.'));
    await auditar({ actorId: req.usuario!.id, actor: req.usuario!.nombre, rol: req.usuario!.rol, accion: 'PROMOCION_EDITADA', entidad: 'promocion', entidadId: id, detalle: d, ip: req.ip });
    if (d.avisar && d.activa) await avisarPromocion(d, id);
    return { id };
  });
}
