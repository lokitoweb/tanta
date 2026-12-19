import type { FastifyInstance } from 'fastify';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { q, tx, uno, num } from '../db.js';
import { autenticar, exigir, error } from '../seguridad.js';
import { auditar } from '../auditoria.js';
import { notificar } from './notificaciones.js';
import { actor, fallo, responder } from './almacen.js';
import { medioPago, exigirOperacion } from './catalogos.js';
import { guardarImagen } from './sistema.js';
import { moverCaja, anularMovimientos, cuentaEfectivo } from './cajaGrande.js';
import { cerrarOtrosMedios } from './cobranza.js';

/**
 * Deudas por pagar y cajas (informe de compra de insumos v1.1, secciones 3.2, 5.5 y RN-10 a RN-13).
 * Saldo de una compra = total − pagos vigentes. Caja chica: apertura de quien cobra o paga; saldo disponible =
 * fondo inicial + cobros en tienda − pagos y gastos vigentes contra esa apertura.
 */

/** Saldo disponible de una apertura de caja chica (pagos a proveedores y pagos de costos: core.saldo_caja). */
const saldoCaja = async (c: PoolClient | null, aperturaId: string) => {
  const sql = 'SELECT core.saldo_caja($1) saldo';
  return num((c ? (await c.query<{ saldo: string }>(sql, [aperturaId])).rows[0] : await uno<{ saldo: string }>(sql, [aperturaId]))?.saldo ?? '0');
};

/** Recalcula el estado del pago de la compra (3.2). */
export async function actualizarEstadoPago(c: PoolClient, compraId: string) {
  const k = (await c.query<{ codigo: string; estado_pago: string }>(`UPDATE core.compra k SET estado_pago = CASE WHEN x.pagado <= 0 THEN 'PENDIENTE' WHEN x.pagado + 0.005 >= k.total THEN 'PAGADO' ELSE 'PARCIAL' END
    FROM (SELECT coalesce(sum(monto), 0) pagado FROM core.pago_compra WHERE compra_id = $1 AND estado = 'VIGENTE') x WHERE k.id = $1 RETURNING k.codigo, k.estado_pago`, [compraId])).rows[0];
  // REQ-02: pagada la deuda, su aviso «por pagar» queda leído.
  if (k?.estado_pago === 'PAGADO') await c.query('UPDATE core.notificacion SET leida_en = now() WHERE ref = $1 AND leida_en IS NULL', [`deuda:${k.codigo}`]);
}

/** RN-09: al anular una compra, sus pagos vigentes pasan a ANULADO (el dinero vuelve a su caja). */
export async function anularPagosDeCompra(c: PoolClient, compraId: string, usuarioId: string, motivo: string) {
  const r = await c.query<{ id: string }>(`UPDATE core.pago_compra SET estado = 'ANULADO', anulado_por = $2, anulado_en = now(), motivo_anulacion = $3
    WHERE compra_id = $1 AND estado = 'VIGENTE' RETURNING id`, [compraId, usuarioId, `Compra anulada: ${motivo}`.slice(0, 300)]);
  for (const g of r.rows) await anularMovimientos(c, g.id, usuarioId, `Compra anulada: ${motivo}`);
  await actualizarEstadoPago(c, compraId);
  return r.rowCount ?? 0;
}

/**
 * Caja chica de la que sale un pago: la que indique quien paga (Administración elige entre las abiertas)
 * o la propia abierta. Se bloquea para que dos pagos no la sobregiren.
 */
async function aperturaPara(c: PoolClient, usuario: { id: string; permisos: Set<string> }, codigo: string | null) {
  if (codigo && !usuario.permisos.has('compras.pagar')) throw fallo(403, 'Solo Administración paga desde la caja chica de otra persona.');
  const a = (await c.query<{ id: string; codigo: string }>("SELECT id, codigo FROM core.caja_apertura WHERE estado = 'ABIERTA' AND (codigo = $1 OR ($1::text IS NULL AND abierta_por = $2)) FOR UPDATE",
    [codigo, usuario.id])).rows[0];
  if (!a) throw fallo(409, codigo ? `La caja chica ${codigo} no está abierta.` : 'No tienes una caja chica abierta: ábrela o paga desde caja grande.');
  return a;
}

/** Caja grande: cuenta de la que sale el pago (la elegida o la asignada al medio). */
function cuentaDeSalida(d: { cuentaCaja: string | null }, medio: { cuenta_caja: string | null; nombre: string }) {
  const cuenta = d.cuentaCaja ?? medio.cuenta_caja;
  if (!cuenta) throw fallo(422, `Elige la cuenta de caja grande de la que sale el pago (${medio.nombre.toLowerCase()} no tiene una asignada).`);
  return cuenta;
}

export async function rutasPagos(app: FastifyInstance) {
  /* --------------------------------------------------------------- caja chica */
  app.get('/cajas/chica', { preHandler: autenticar }, async (req, reply) => {
    if (!['caja.abrir', 'compras.pagar'].some((x) => req.usuario!.permisos.has(x))) return reply.code(403).send(error(403, 'SIN_PERMISO', 'Falta el permiso caja.abrir.'));
    // Cada uno ve su caja; Administración (paga desde cualquiera) y quien ve caja grande ven todas.
    const todas = ['compras.pagar', 'caja.grande.ver'].some((x) => req.usuario!.permisos.has(x));
    const filas = await q<Record<string, string>>(`
      SELECT a.id, a.codigo, a.estado, a.monto_inicial, a.abierta_en::text abierta_en, a.cerrada_en::text cerrada_en, a.monto_contado, a.observacion,
             ua.nombre abierta_por, a.abierta_por abierta_por_id, uc.nombre cerrada_por,
             core.saldo_caja(a.id) saldo,
             coalesce((SELECT sum(b.monto) FROM core.cobranza b WHERE b.apertura_id = a.id AND b.estado = 'VIGENTE'), 0) cobrado,
             coalesce((SELECT json_agg(x ORDER BY x.fecha DESC) FROM (
               SELECT 'EGRESO' tipo, p.codigo, k.codigo compra, pr.razon_social proveedor, p.monto, p.fecha_pago fecha, p.estado, p.medio_pago medio
               FROM core.pago_compra p JOIN core.compra k ON k.id = p.compra_id JOIN core.proveedor pr ON pr.id = k.proveedor_id WHERE p.apertura_id = a.id
               UNION ALL
               -- El gasto por Yape o transferencia sale de su cuenta de caja grande: se lista, pero no es salida del cajón (como core.saldo_caja).
               SELECT CASE WHEN g.cuenta_caja IS NULL THEN 'EGRESO' ELSE 'EGRESO_CUENTA' END, g.codigo, NULL, g.concepto, g.monto, g.creado_en, g.estado, g.medio_pago FROM core.pago_costo g WHERE g.apertura_id = a.id
               UNION ALL
               -- Ingresos: cobros en tienda (un recibo puede repartirse en varios documentos: se agrupa).
               SELECT 'INGRESO', coalesce(r.numero, 'Cobro'), NULL, cl.nombre, sum(b.monto), min(b.creado_en), b.estado, b.medio
               FROM core.cobranza b JOIN core.cuenta_por_cobrar xc ON xc.id = b.cxc_id JOIN core.cliente cl ON cl.id = xc.cliente_id LEFT JOIN core.recibo r ON r.id = b.recibo_id
               WHERE b.apertura_id = a.id GROUP BY r.numero, cl.nombre, b.estado, b.medio, CASE WHEN r.numero IS NULL THEN b.id END) x), '[]') pagos,
             -- Otros cobros de la misma persona (Yape, transferencia…): no entran al cajón, pasan a su cuenta al cerrar la caja.
             -- Los de mientras estuvo abierta, los que esta caja cerró y, si sigue abierta, los que cerrará de ese día.
             coalesce((SELECT json_agg(o ORDER BY o.fecha) FROM (
               SELECT coalesce(r.numero, 'Cobro') codigo, cl.nombre cliente, b.medio, sum(b.monto) monto, min(b.creado_en) fecha, bool_or(rc.id IS NULL OR rc.estado = 'PENDIENTE') pendiente
               FROM core.cobranza b JOIN core.cuenta_por_cobrar xc ON xc.id = b.cxc_id JOIN core.cliente cl ON cl.id = xc.cliente_id LEFT JOIN core.recibo r ON r.id = b.recibo_id
                 LEFT JOIN core.rendicion_cobranza rc ON rc.id = b.rendicion_id LEFT JOIN core.medio_pago mp ON mp.codigo = b.medio
               WHERE b.registrado_por = a.abierta_por AND b.apertura_id IS NULL AND b.estado = 'VIGENTE'
                 AND (rc.apertura_id = a.id OR (rc.apertura_id IS NULL AND b.creado_en >= a.abierta_en AND b.creado_en <= coalesce(a.cerrada_en, now()))
                   OR (a.estado = 'ABIERTA' AND NOT mp.caja_chica AND (rc.id IS NULL OR rc.estado = 'PENDIENTE')
                       AND (b.creado_en AT TIME ZONE 'America/Lima')::date >= (a.abierta_en AT TIME ZONE 'America/Lima')::date))
               GROUP BY r.numero, cl.nombre, b.medio, CASE WHEN r.numero IS NULL THEN b.id END) o), '[]') otros
      FROM core.caja_apertura a JOIN core.usuario ua ON ua.id = a.abierta_por LEFT JOIN core.usuario uc ON uc.id = a.cerrada_por
      WHERE $1::boolean OR a.abierta_por = $2
      ORDER BY (a.estado = 'ABIERTA') DESC, a.abierta_en DESC LIMIT 60`, [todas, req.usuario!.id]);
    const lista = filas.map((f) => ({
      id: f.id, codigo: f.codigo, estado: f.estado, propia: f.abierta_por_id === req.usuario!.id, montoInicial: num(f.monto_inicial), cobrado: num(f.cobrado),
      pagado: Number((num(f.monto_inicial) + num(f.cobrado) - num(f.saldo)).toFixed(2)), saldo: num(f.saldo),
      abiertaEn: f.abierta_en, abiertaPor: f.abierta_por, cerradaEn: f.cerrada_en, cerradaPor: f.cerrada_por,
      montoContado: f.monto_contado === null ? null : num(f.monto_contado), observacion: f.observacion,
      pagos: (f.pagos as unknown as Array<Record<string, string>>).map((p) => ({ ...p, monto: num(p.monto) })),
      otros: (f.otros as unknown as Array<Record<string, string>>).map((o) => ({ ...o, monto: num(o.monto) })),
    }));
    return { abierta: lista.find((a) => a.estado === 'ABIERTA' && a.propia) ?? null, abiertas: lista.filter((a) => a.estado === 'ABIERTA'), historial: lista };
  });

  // Cada usuario que cobra abre su caja chica (una abierta por persona). El fondo sale del efectivo de caja grande; puede ser 0.
  app.post('/cajas/chica/abrir', { preHandler: autenticar }, async (req, reply) => {
    if (!exigir(req, reply, 'caja.abrir')) return;
    const p = z.object({ montoInicial: z.number().min(0).max(1_000_000) }).safeParse(req.body);
    if (!p.success) return reply.code(422).send(error(422, 'DATOS_INVALIDOS', 'Indica el fondo inicial (0 o más).'));
    return responder(reply, 'CAJA_INVALIDA', async () => {
      const r = await tx(async (c) => {
        if ((await c.query(`SELECT 1 FROM core.caja_apertura WHERE estado = 'ABIERTA' AND abierta_por = $1`, [req.usuario!.id])).rowCount) throw fallo(409, 'Ya tienes una caja chica abierta: ciérrala antes de abrir otra.');
        const cuenta = await cuentaEfectivo(c);
        const codigo = `CCH-${String(num((await c.query<{ n: string }>(`SELECT coalesce(max(substring(codigo from 5)::int), 0) + 1 n FROM core.caja_apertura WHERE codigo ~ '^CCH-[0-9]+$'`)).rows[0].n)).padStart(5, '0')}`;
        const a = (await c.query<{ id: string }>('INSERT INTO core.caja_apertura (codigo, monto_inicial, abierta_por, cuenta_origen) VALUES ($1,$2,$3,$4) RETURNING id',
          [codigo, p.data.montoInicial.toFixed(2), req.usuario!.id, cuenta])).rows[0];
        await moverCaja(c, { cuenta, monto: -p.data.montoInicial, tipo: 'FONDO_CAJA_CHICA', concepto: `Fondo de la caja chica ${codigo} (${req.usuario!.nombre})`, referencia: codigo, origenId: a.id, usuarioId: req.usuario!.id });
        return codigo;
      });
      await auditar({ ...actor(req), accion: 'CAJA_CHICA_ABIERTA', entidad: 'caja_apertura', entidadId: r, detalle: p.data });
      return reply.code(201).send({ codigo: r, estado: 'ABIERTA', montoInicial: p.data.montoInicial, saldo: p.data.montoInicial });
    });
  });

  // Cierre: se registra lo contado y la diferencia contra el saldo esperado. Cierra todo: el efectivo y también Yape, transferencias…
  app.post('/cajas/chica/:codigo/cerrar', { preHandler: autenticar }, async (req, reply) => {
    if (!['caja.abrir', 'compras.pagar'].some((x) => req.usuario!.permisos.has(x))) return reply.code(403).send(error(403, 'SIN_PERMISO', 'Falta el permiso caja.abrir.'));
    const { codigo } = req.params as { codigo: string };
    const p = z.object({ montoContado: z.number().min(0).max(1_000_000), observacion: z.string().trim().max(200).default('') }).safeParse(req.body);
    if (!p.success) return reply.code(422).send(error(422, 'DATOS_INVALIDOS', 'Indica el efectivo contado.'));
    return responder(reply, 'CAJA_INVALIDA', async () => {
      const r = await tx(async (c) => {
        const a = (await c.query<{ id: string; abierta_por: string; cuenta_origen: string | null }>(`SELECT id, abierta_por, cuenta_origen FROM core.caja_apertura WHERE codigo = $1 AND estado = 'ABIERTA' FOR UPDATE`, [codigo])).rows[0];
        if (!a) throw fallo(409, 'La caja no está abierta.');
        if (a.abierta_por !== req.usuario!.id && !req.usuario!.permisos.has('compras.pagar')) throw fallo(403, 'Solo cierras tu propia caja chica.');
        const esperado = await saldoCaja(c, a.id);
        await c.query(`UPDATE core.caja_apertura SET estado = 'CERRADA', cerrada_por = $2, cerrada_en = now(), monto_contado = $3, observacion = NULLIF($4,'') WHERE id = $1`,
          [a.id, req.usuario!.id, p.data.montoContado.toFixed(2), p.data.observacion]);
        // Lo contado vuelve al efectivo de caja grande (la diferencia queda registrada en la caja).
        await moverCaja(c, { cuenta: a.cuenta_origen ?? await cuentaEfectivo(c), monto: p.data.montoContado, tipo: 'CIERRE_CAJA_CHICA',
          concepto: `Cierre de la caja chica ${codigo}`, referencia: codigo, origenId: a.id, usuarioId: req.usuario!.id });
        const otros = await cerrarOtrosMedios(c, { aperturaId: a.id, codigo, vendedorId: a.abierta_por, usuarioId: req.usuario!.id });
        return { esperado, diferencia: Math.round((p.data.montoContado - esperado) * 100) / 100, ...otros };
      });
      await auditar({ ...actor(req), accion: 'CAJA_CHICA_CERRADA', entidad: 'caja_apertura', entidadId: codigo, detalle: { ...p.data, ...r } });
      return { codigo, estado: 'CERRADA', ...r };
    });
  });

  /* ----------------------------------------------------------- deudas por pagar */
  app.get('/deudas-compra', { preHandler: autenticar }, async (req, reply) => {
    if (!exigir(req, reply, 'deudas.ver')) return;
    const p = z.object({ estadoPago: z.enum(['PENDIENTE', 'PARCIAL', 'PAGADO']).optional() }).safeParse(req.query);
    if (!p.success) return reply.code(422).send(error(422, 'DATOS_INVALIDOS', 'Filtro inválido.'));
    const filas = await q<Record<string, unknown>>(`
      SELECT k.codigo, k.estado_pago, k.doc_tipo, k.serie, k.nro, k.fecha_compra::text fecha, k.vence_pago::text vence_pago, k.total,
             pr.razon_social proveedor, coalesce(pr.ruc, '') ruc,
             coalesce((SELECT json_agg(json_build_object('banco', b.nombre, 'numero', x.numero) ORDER BY x.orden)
               FROM core.proveedor_cuenta x JOIN core.banco b ON b.codigo = x.banco WHERE x.proveedor_id = pr.id), '[]') cuentas,
             coalesce((SELECT sum(monto) FROM core.pago_compra WHERE compra_id = k.id AND estado = 'VIGENTE'), 0) pagado,
             CASE WHEN k.vence_pago IS NULL THEN NULL ELSE k.vence_pago - (now() AT TIME ZONE 'America/Lima')::date END dias,
             coalesce((SELECT json_agg(json_build_object('codigo', g.codigo, 'fecha', g.fecha_pago, 'caja', g.caja, 'medio', g.medio_pago, 'monto', g.monto,
               'nroOperacion', g.nro_operacion, 'estado', g.estado, 'autoriza', u.nombre, 'cuenta', (SELECT nombre FROM core.cuenta_caja WHERE codigo = g.cuenta_caja), 'motivoAnulacion', g.motivo_anulacion, 'apertura', a.codigo,
               'comprobanteUrl', CASE WHEN g.comprobante_id IS NULL THEN NULL ELSE '/comprobantes/' || g.comprobante_id END) ORDER BY g.fecha_pago)
               FROM core.pago_compra g JOIN core.usuario u ON u.id = g.usuario_autoriza LEFT JOIN core.caja_apertura a ON a.id = g.apertura_id WHERE g.compra_id = k.id), '[]') pagos
      FROM core.compra k JOIN core.proveedor pr ON pr.id = k.proveedor_id
      WHERE k.estado = 'VERIFICADA' AND ($1::text IS NULL OR k.estado_pago = $1)
      ORDER BY (k.estado_pago = 'PAGADO'), k.vence_pago NULLS LAST, k.fecha_compra LIMIT 300`, [p.data.estadoPago ?? null]);
    return filas.map((f) => ({
      codigo: f.codigo, estadoPago: f.estado_pago, documento: `${String(f.doc_tipo).replace('_', ' ')} ${f.serie ? `${f.serie}-` : ''}${f.nro}`, fecha: f.fecha, vencePago: f.vence_pago,
      dias: f.dias === null ? null : num(f.dias as string), proveedor: f.proveedor, ruc: f.ruc, cuentas: f.cuentas,
      total: num(f.total as string), pagado: num(f.pagado as string), saldo: Math.round((num(f.total as string) - num(f.pagado as string)) * 100) / 100,
      pagos: (f.pagos as Array<Record<string, string>>).map((g) => ({ ...g, monto: num(g.monto) })),
    }));
  });

  /* ------------------------------------------------------------------- pagos */
  const Pago = z.object({
    caja: z.enum(['CHICA', 'GRANDE']),
    medio: z.string().trim().toUpperCase().max(20),
    monto: z.number().positive().max(10_000_000),
    nroOperacion: z.string().trim().toUpperCase().max(30).default(''),
    // Excel: imagen del comprobante (voucher, captura de Yape…), opcional. Data URL PNG/JPEG/WebP.
    comprobante: z.string().max(1_500_000).startsWith('data:').nullable().default(null),
    // Caja grande: cuenta de la que sale (vacío = la del medio). Caja chica: cuál (vacío = la propia).
    cuentaCaja: z.string().trim().toUpperCase().max(20).nullable().default(null).transform((v) => v || null),
    aperturaCodigo: z.string().trim().toUpperCase().max(20).nullable().default(null).transform((v) => v || null),
  });
  /** Guarda el comprobante (si llega) antes de la transacción: una imagen inválida no deja el pago a medias. */
  const comprobante = async (img: string | null, usuarioId: string) => (img ? guardarImagen(img, usuarioId, true) : null);

  // RN-10 a RN-13: Administración decide caja y medio; varios pagos por compra; nunca más que el saldo.
  app.post('/compras/:codigo/pagos', { preHandler: autenticar, bodyLimit: 2_000_000 }, async (req, reply) => {
    if (!exigir(req, reply, 'compras.pagar')) return;
    const { codigo } = req.params as { codigo: string };
    const p = Pago.safeParse(req.body);
    if (!p.success) return reply.code(422).send(error(422, 'DATOS_INVALIDOS', p.error.issues[0]?.message ?? 'Pago inválido.'));
    const d = p.data;
    const clave = (req.headers['idempotency-key'] as string | undefined) ?? null;
    if (clave) {
      const previo = await uno<{ codigo: string }>('SELECT codigo FROM core.pago_compra WHERE idempotency_key = $1', [clave]);
      if (previo) return reply.code(201).send({ codigo: previo.codigo, repetido: true });
    }
    return responder(reply, 'PAGO_INVALIDO', async () => {
      const comprobanteId = await comprobante(d.comprobante, req.usuario!.id);
      const r = await tx(async (c) => {
        // Catálogo: medio habilitado para compras; RN-12 n.° de operación si el medio lo exige; caja chica solo con medios de caja.
        const medio = await medioPago(c, d.medio, 'compras');
        exigirOperacion(medio, d.nroOperacion);
        if (d.caja === 'CHICA' && !medio.caja_chica) throw fallo(422, `La caja chica no paga con ${medio.nombre.toLowerCase()}.`);
        const k = (await c.query<{ id: string; estado: string; total: string }>('SELECT id, estado, total FROM core.compra WHERE codigo = $1 FOR UPDATE', [codigo])).rows[0];
        if (!k) throw fallo(404, 'La compra no existe.');
        // Se paga lo que Almacén confirmó: una compra sin verificar todavía puede cambiar de monto.
        if (k.estado !== 'VERIFICADA') throw fallo(409, `Solo se paga una compra verificada (esta está ${k.estado.replace('_', ' ').toLowerCase()}).`);
        const pagado = num((await c.query<{ s: string }>(`SELECT coalesce(sum(monto), 0) s FROM core.pago_compra WHERE compra_id = $1 AND estado = 'VIGENTE'`, [k.id])).rows[0].s);
        const saldo = Math.round((num(k.total) - pagado) * 100) / 100;
        if (d.monto > saldo + 0.005) throw fallo(422, `RN-13: el pago supera el saldo de la compra (S/ ${saldo.toFixed(2)}).`);
        let aperturaId: string | null = null;
        let cuenta: string | null = null;
        if (d.caja === 'CHICA') {
          // RN-11: apertura vigente y sin superar su saldo.
          const a = await aperturaPara(c, req.usuario!, d.aperturaCodigo);
          const disponible = await saldoCaja(c, a.id);
          if (d.monto > disponible + 0.005) throw fallo(422, `RN-11: la caja chica ${a.codigo} solo tiene S/ ${disponible.toFixed(2)} disponibles. Las deudas mayores se pagan desde caja grande.`);
          aperturaId = a.id;
        } else cuenta = cuentaDeSalida(d, medio);
        const cod = `PAG-${String(num((await c.query<{ n: string }>(`SELECT coalesce(max(substring(codigo from 5)::int), 0) + 1 n FROM core.pago_compra WHERE codigo ~ '^PAG-[0-9]+$'`)).rows[0].n)).padStart(6, '0')}`;
        const pago = (await c.query<{ id: string }>(`INSERT INTO core.pago_compra (codigo, compra_id, caja, medio_pago, monto, nro_operacion, apertura_id, usuario_autoriza, idempotency_key, comprobante_id, cuenta_caja)
          VALUES ($1,$2,$3,$4,$5,NULLIF($6,''),$7,$8,$9,$10,$11) RETURNING id`, [cod, k.id, d.caja, d.medio, d.monto.toFixed(2), d.nroOperacion, aperturaId, req.usuario!.id, clave, comprobanteId, cuenta])).rows[0];
        if (cuenta) await moverCaja(c, { cuenta, monto: -d.monto, tipo: 'PAGO_COMPRA', concepto: `Pago ${cod} · compra ${codigo}`, referencia: cod, origenId: pago.id, usuarioId: req.usuario!.id });
        await actualizarEstadoPago(c, k.id);
        const estado = (await c.query<{ estado_pago: string }>('SELECT estado_pago FROM core.compra WHERE id = $1', [k.id])).rows[0].estado_pago;
        return { codigo: cod, estadoPago: estado, saldo: Math.round((saldo - d.monto) * 100) / 100 };
      });
      await auditar({ ...actor(req), accion: 'PAGO_COMPRA_REGISTRADO', entidad: 'pago_compra', entidadId: r.codigo, detalle: { compra: codigo, ...d, comprobante: comprobanteId ? 'adjunto' : null } });
      return reply.code(201).send({ ...r, compra: codigo });
    });
  });

  // Un pago mal registrado se anula con motivo (no se borra: RN-15); el saldo de la compra y de la caja se recupera.
  app.post('/pagos-compra/:codigo/anular', { preHandler: autenticar }, async (req, reply) => {
    if (!exigir(req, reply, 'compras.pagar')) return;
    const { codigo } = req.params as { codigo: string };
    const p = z.object({ motivo: z.string().trim().min(5).max(300) }).safeParse(req.body);
    if (!p.success) return reply.code(422).send(error(422, 'DATOS_INVALIDOS', 'Indica el motivo (mínimo 5 caracteres).'));
    return responder(reply, 'PAGO_INVALIDO', async () => {
      const compra = await tx(async (c) => {
        const g = (await c.query<{ id: string; compra_id: string; codigo: string }>(`UPDATE core.pago_compra g SET estado = 'ANULADO', anulado_por = $2, anulado_en = now(), motivo_anulacion = $3
          FROM core.compra k WHERE g.codigo = $1 AND g.estado = 'VIGENTE' AND k.id = g.compra_id RETURNING g.id, g.compra_id, k.codigo`, [codigo, req.usuario!.id, p.data.motivo])).rows[0];
        if (!g) throw fallo(409, 'El pago no existe o ya está anulado.');
        await anularMovimientos(c, g.id, req.usuario!.id, `Pago ${codigo} anulado: ${p.data.motivo}`);
        await actualizarEstadoPago(c, g.compra_id);
        return g.codigo;
      });
      await auditar({ ...actor(req), accion: 'PAGO_COMPRA_ANULADO', entidad: 'pago_compra', entidadId: codigo, detalle: { compra, motivo: p.data.motivo } });
      return { codigo, estado: 'ANULADO', compra };
    });
  });
}

/**
 * Excel «REGISTRAR PAGOS - COSTOS»: pago de un costo indirecto (alquiler, luz, gas…) o de otro concepto, por período
 * (mes y año), desde caja grande o caja chica (con apertura vigente y sin superar su saldo), con medio, n.° de
 * operación y comprobante. Un pago mal registrado se anula con motivo; el dinero vuelve a su caja.
 */
export async function rutasPagosCostos(app: FastifyInstance) {
  const PagoCosto = z.object({
    costoIndirectoId: z.union([z.literal(''), z.string().uuid()]).nullable().default(null).transform((v) => v || null),
    concepto: z.string().trim().max(120).default(''),
    fechaOperacion: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    periodoMes: z.number().int().min(1).max(12),
    periodoAnio: z.number().int().min(2000).max(2100),
    monto: z.number().positive().max(10_000_000),
    caja: z.enum(['CHICA', 'GRANDE']),
    medio: z.string().trim().toUpperCase().max(20),
    nroOperacion: z.string().trim().toUpperCase().max(30).default(''),
    comprobante: z.string().max(1_500_000).startsWith('data:').nullable().default(null),
    // Gasto de caja chica (menú, gasolina…): documento del gasto, tipo (catálogo) y quién lo autorizó.
    tipoGasto: z.string().trim().toUpperCase().max(20).nullable().default(null),
    docTipo: z.string().trim().toUpperCase().max(20).nullable().default(null).transform((v) => v || null),
    docSerie: z.string().trim().toUpperCase().max(10).default(''),
    docNumero: z.string().trim().toUpperCase().max(20).default(''),
    autorizadoPor: z.string().trim().max(80).default(''),
    cuentaCaja: z.string().trim().toUpperCase().max(20).nullable().default(null).transform((v) => v || null),
    aperturaCodigo: z.string().trim().toUpperCase().max(20).nullable().default(null).transform((v) => v || null),
  }).refine((d) => d.costoIndirectoId || d.concepto.length >= 2, { message: 'Elige el costo o escribe el concepto.', path: ['concepto'] });

  app.get('/pagos-costos', { preHandler: autenticar }, async (req, reply) => {
    const permisos = req.usuario!.permisos;
    if (!['compras.pagar', 'costos.ver', 'gastos.registrar'].some((x) => permisos.has(x))) return reply.code(403).send(error(403, 'SIN_PERMISO', 'Falta el permiso compras.pagar.'));
    // Quien solo registra gastos ve los suyos.
    const soloPropios = !permisos.has('compras.pagar') && !permisos.has('costos.ver') ? req.usuario!.id : null;
    const p = z.object({ anio: z.coerce.number().int().min(2000).max(2100).optional(), mes: z.coerce.number().int().min(1).max(12).optional() }).safeParse(req.query);
    if (!p.success) return reply.code(422).send(error(422, 'DATOS_INVALIDOS', 'Período inválido.'));
    const filas = await q<Record<string, unknown>>(`
      SELECT g.codigo, g.concepto, k.codigo cif, g.fecha_operacion::text fecha, g.periodo_mes, g.periodo_anio, g.monto, g.caja, a.codigo apertura,
             g.medio_pago, g.nro_operacion, g.estado, g.motivo_anulacion, u.nombre usuario, g.creado_en::text creado_en,
             g.tipo_gasto, t.nombre tipo_gasto_nombre, g.doc_tipo, g.doc_serie, g.doc_numero, g.autorizado_por,
             CASE WHEN g.comprobante_id IS NULL THEN NULL ELSE '/comprobantes/' || g.comprobante_id END comprobante_url
      FROM core.pago_costo g JOIN core.usuario u ON u.id = g.usuario_id LEFT JOIN core.costo_indirecto k ON k.id = g.costo_indirecto_id
      LEFT JOIN core.caja_apertura a ON a.id = g.apertura_id LEFT JOIN core.tipo_gasto t ON t.codigo = g.tipo_gasto
      WHERE ($1::int IS NULL OR g.periodo_anio = $1) AND ($2::int IS NULL OR g.periodo_mes = $2) AND ($3::uuid IS NULL OR g.usuario_id = $3)
      ORDER BY g.fecha_operacion DESC, g.creado_en DESC LIMIT 500`, [p.data.anio ?? null, p.data.mes ?? null, soloPropios]);
    return filas.map((f) => ({ codigo: f.codigo, concepto: f.concepto, cif: f.cif, fecha: f.fecha, periodoMes: f.periodo_mes, periodoAnio: f.periodo_anio,
      monto: num(f.monto as string), caja: f.caja, apertura: f.apertura, medio: f.medio_pago, nroOperacion: f.nro_operacion, estado: f.estado,
      motivoAnulacion: f.motivo_anulacion, usuario: f.usuario, creadoEn: f.creado_en, comprobanteUrl: f.comprobante_url,
      tipoGasto: f.tipo_gasto, tipoGastoNombre: f.tipo_gasto_nombre, docTipo: f.doc_tipo, docSerie: f.doc_serie, docNumero: f.doc_numero, autorizadoPor: f.autorizado_por }));
  });

  app.post('/pagos-costos', { preHandler: autenticar, bodyLimit: 2_000_000 }, async (req, reply) => {
    // Quien solo registra gastos paga desde caja chica y debe indicar tipo, glosa y autorización.
    const soloGastos = !req.usuario!.permisos.has('compras.pagar') && req.usuario!.permisos.has('gastos.registrar');
    if (!soloGastos && !exigir(req, reply, 'compras.pagar')) return;
    const p = PagoCosto.safeParse(req.body);
    if (!p.success) return reply.code(422).send(error(422, 'DATOS_INVALIDOS', p.error.issues[0]?.message ?? 'Pago inválido.'));
    const d = p.data;
    if (soloGastos && d.caja !== 'CHICA') return reply.code(403).send(error(403, 'SIN_PERMISO', 'Los gastos se registran desde caja chica.'));
    if (soloGastos && (!d.tipoGasto || d.autorizadoPor.length < 2)) return reply.code(422).send(error(422, 'DATOS_INVALIDOS', 'Indica el tipo de gasto y quién lo autorizó.'));
    const clave = (req.headers['idempotency-key'] as string | undefined) ?? null;
    if (clave) {
      const previo = await uno<{ codigo: string }>('SELECT codigo FROM core.pago_costo WHERE idempotency_key = $1 AND usuario_id = $2', [clave, req.usuario!.id]);
      if (previo) return reply.code(201).send({ codigo: previo.codigo, repetido: true });
    }
    return responder(reply, 'PAGO_INVALIDO', async () => {
      const comprobanteId = d.comprobante ? await guardarImagen(d.comprobante, req.usuario!.id, true) : null;
      const r = await tx(async (c) => {
        const medio = await medioPago(c, d.medio, 'compras');
        if (d.tipoGasto && !(await c.query('SELECT 1 FROM core.tipo_gasto WHERE codigo = $1 AND activo', [d.tipoGasto])).rowCount) throw fallo(422, 'El tipo de gasto no existe o está inactivo.');
        exigirOperacion(medio, d.nroOperacion);
        // Informe QA #02, caso 01: desde la caja chica se paga en efectivo o con un medio con n.° de operación (Yape, Plin, transferencia).
        if (d.caja === 'CHICA' && !medio.caja_chica && !medio.requiere_operacion) throw fallo(422, `La caja chica no paga con ${medio.nombre.toLowerCase()}.`);
        let concepto = d.concepto;
        if (d.costoIndirectoId) {
          const k = (await c.query<{ concepto: string }>('SELECT concepto FROM core.costo_indirecto WHERE id = $1', [d.costoIndirectoId])).rows[0];
          if (!k) throw fallo(422, 'El costo no existe.');
          concepto = concepto || k.concepto;
        }
        let aperturaId: string | null = null;
        let cuenta: string | null = null;
        if (d.caja === 'CHICA') {
          const a = await aperturaPara(c, req.usuario!, d.aperturaCodigo);
          aperturaId = a.id;
          if (medio.caja_chica) {
            const disponible = await saldoCaja(c, a.id);
            if (d.monto > disponible + 0.005) throw fallo(422, `La caja chica ${a.codigo} solo tiene S/ ${disponible.toFixed(2)} disponibles.`);
          } else cuenta = cuentaDeSalida(d, medio); // Yape, Plin, transferencia: sale de su cuenta; no del efectivo de la caja.
        } else cuenta = cuentaDeSalida(d, medio);
        const cod = `PGC-${String(num((await c.query<{ n: string }>(`SELECT coalesce(max(substring(codigo from 5)::int), 0) + 1 n FROM core.pago_costo WHERE codigo ~ '^PGC-[0-9]+$'`)).rows[0].n)).padStart(6, '0')}`;
        const pago = (await c.query<{ id: string }>(`INSERT INTO core.pago_costo (codigo, costo_indirecto_id, concepto, fecha_operacion, periodo_mes, periodo_anio, monto, caja, apertura_id,
            medio_pago, nro_operacion, comprobante_id, usuario_id, idempotency_key, tipo_gasto, doc_tipo, doc_serie, doc_numero, autorizado_por, cuenta_caja)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,NULLIF($11,''),$12,$13,$14,$15,$16,NULLIF($17,''),NULLIF($18,''),NULLIF($19,''),$20) RETURNING id`,
          [cod, d.costoIndirectoId, concepto, d.fechaOperacion, d.periodoMes, d.periodoAnio, d.monto.toFixed(2), d.caja, aperturaId, d.medio, d.nroOperacion,
            comprobanteId, req.usuario!.id, clave, d.tipoGasto, d.docTipo, d.docSerie, d.docNumero, d.autorizadoPor, cuenta])).rows[0];
        if (cuenta) await moverCaja(c, { cuenta, monto: -d.monto, tipo: 'PAGO_COSTO', concepto: `Pago ${cod} · ${concepto}`, referencia: cod, origenId: pago.id, usuarioId: req.usuario!.id });
        return { codigo: cod, concepto };
      });
      await auditar({ ...actor(req), accion: 'PAGO_COSTO_REGISTRADO', entidad: 'pago_costo', entidadId: r.codigo,
        detalle: { ...d, concepto: r.concepto, comprobante: comprobanteId ? 'adjunto' : null } });
      return reply.code(201).send({ codigo: r.codigo });
    });
  });

  app.post('/pagos-costos/:codigo/anular', { preHandler: autenticar }, async (req, reply) => {
    if (!exigir(req, reply, 'compras.pagar')) return;
    const { codigo } = req.params as { codigo: string };
    const p = z.object({ motivo: z.string().trim().min(5).max(300) }).safeParse(req.body);
    if (!p.success) return reply.code(422).send(error(422, 'DATOS_INVALIDOS', 'Indica el motivo (mínimo 5 caracteres).'));
    const r = await tx(async (c) => {
      const g = (await c.query<{ id: string }>(`UPDATE core.pago_costo SET estado = 'ANULADO', anulado_por = $2, anulado_en = now(), motivo_anulacion = $3
        WHERE codigo = $1 AND estado = 'VIGENTE' RETURNING id`, [codigo, req.usuario!.id, p.data.motivo])).rows[0];
      if (g) await anularMovimientos(c, g.id, req.usuario!.id, `Pago ${codigo} anulado: ${p.data.motivo}`);
      return g;
    });
    if (!r) return reply.code(409).send(error(409, 'PAGO_INVALIDO', 'El pago no existe o ya está anulado.'));
    await auditar({ ...actor(req), accion: 'PAGO_COSTO_ANULADO', entidad: 'pago_costo', entidadId: codigo, detalle: { motivo: p.data.motivo } });
    return { codigo, estado: 'ANULADO' };
  });
}

/** Sección 8: recordatorio diario a Administración de compras con saldo que vencen pronto o ya vencieron. */
export async function despacharAvisosPago(): Promise<number> {
  const filas = await tx(async (c) => (await c.query<{ codigo: string; proveedor: string; saldo: string; dias: number }>(`
    UPDATE core.compra k SET alerta_pago_en = (now() AT TIME ZONE 'America/Lima')::date FROM core.proveedor pr
    WHERE k.id IN (SELECT id FROM core.compra WHERE estado = 'VERIFICADA' AND estado_pago <> 'PAGADO'
        -- Informe de compras §8: toda compra con saldo pendiente; sin vencimiento = al contado (vence al comprar).
        AND coalesce(vence_pago, fecha_compra) <= (now() AT TIME ZONE 'America/Lima')::date + coalesce((SELECT valor::int FROM core.parametro WHERE clave = 'dias_alerta_pago'), 3)
        AND (alerta_pago_en IS NULL OR alerta_pago_en < (now() AT TIME ZONE 'America/Lima')::date)
      ORDER BY id LIMIT 500 FOR UPDATE SKIP LOCKED) AND pr.id = k.proveedor_id
    RETURNING k.codigo, pr.razon_social proveedor,
      k.total - coalesce((SELECT sum(monto) FROM core.pago_compra WHERE compra_id = k.id AND estado = 'VIGENTE'), 0) saldo,
      coalesce(k.vence_pago, k.fecha_compra) - (now() AT TIME ZONE 'America/Lima')::date dias`)).rows);
  // Una sola deuda: aviso con su detalle; varias: un resumen (no se inunda la campana).
  if (filas.length === 1) {
    const f = filas[0];
    const cuando = f.dias < 0 ? `venció hace ${-f.dias} día(s)` : f.dias === 0 ? 'vence hoy' : `vence en ${f.dias} día(s)`;
    await notificar([{ permiso: 'compras.pagar' }], { tipo: 'compra', ref: `deuda:${f.codigo}`, titulo: `Deuda ${f.codigo} por pagar`, cuerpo: `${f.proveedor}: S/ ${num(f.saldo).toFixed(2)} ${cuando}`, ruta: '/compras/deudas' });
  } else if (filas.length > 1) {
    const total = filas.reduce((t, x) => t + num(x.saldo), 0);
    const provs = [...new Set(filas.map((x) => x.proveedor))];
    // El resumen de hoy reemplaza al de ayer.
    await notificar([{ permiso: 'compras.pagar' }], { tipo: 'compra', ref: 'deudas:resumen', titulo: `${filas.length} compras con saldo por pagar`,
      cuerpo: `S/ ${total.toFixed(2)} · ${provs.slice(0, 3).join(', ')}${provs.length > 3 ? ` y ${provs.length - 3} más` : ''}`, ruta: '/compras/deudas' });
  }
  return filas.length;
}

