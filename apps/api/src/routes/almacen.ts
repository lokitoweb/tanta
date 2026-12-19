import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { q, tx, uno, num } from '../db.js';
import { autenticar, exigir, error } from '../seguridad.js';
import { auditar } from '../auditoria.js';
import { invalidar } from '../cache.js';
import { emitirEvento } from './sistema.js';
import { avisar, notificar, resolver } from './notificaciones.js';

/**
 * Almacén del INF-TEC-001 (M05): proveedores (MAE-09), compras con documento y costo promedio ponderado,
 * y conteo físico cuyas diferencias solo se ajustan con la aprobación del Gerente.
 */

export const fallo = (status: number, mensaje: string) => Object.assign(new Error(mensaje), { status });
export const actor = (req: { usuario?: { id: string; nombre: string; rol: string } | null; ip: string }) =>
  ({ actorId: req.usuario!.id, actor: req.usuario!.nombre, rol: req.usuario!.rol, ip: req.ip });

/** Ejecuta fn y traduce los errores previstos (con status) a la respuesta de la API. */
export async function responder<T>(reply: { code: (n: number) => { send: (b: unknown) => unknown } }, codigo: string, fn: () => Promise<T>) {
  try { return await fn(); } catch (e) {
    const err = e as Error & { status?: number; code?: string };
    if (err.code === '23505') return reply.code(409).send(error(409, 'DUPLICADO', 'Ya existe un registro con esos datos.'));
    if (err.code === '23514') return reply.code(422).send(error(422, 'DATOS_INVALIDOS', 'Un dato no cumple las reglas (formato o valor fuera de rango).'));
    if (!err.status) throw e;
    return reply.code(err.status).send(error(err.status, codigo, err.message));
  }
}

export async function rutasAlmacen(app: FastifyInstance) {
  /* ------------------------------------------------------------ proveedores */
  const Proveedor = z.object({
    // Excel «INTERFACES TANTA»: RUC OPCIONAL (las notas de pedido no lo traen); si se escribe, es válido y único.
    ruc: z.union([z.literal(''), z.string().trim().regex(/^(10|15|17|20)\d{9}$/, 'El RUC tiene 11 dígitos y empieza en 10, 15, 17 o 20')]).default(''),
    codigo: z.string().trim().toUpperCase().regex(/^([A-Z0-9][A-Z0-9-]{0,19})?$/, 'El código lleva hasta 20 letras, números o guiones').default(''),
    // Una o más cuentas (banco del catálogo + n.° de cuenta o CCI).
    cuentas: z.array(z.object({
      banco: z.string().trim().toUpperCase().min(2).max(20),
      numero: z.string().trim().regex(/^[0-9][0-9 -]{4,38}[0-9]$/, 'N.° de cuenta o CCI: de 6 a 40 dígitos (se permiten guiones)'),
    })).max(10).default([]),
    razonSocial: z.string().trim().min(2).max(160),
    contacto: z.string().trim().max(120).default(''),
    telefono: z.string().trim().max(30).regex(/^[0-9+ ()-]*$/, 'Teléfono inválido').default(''),
    email: z.union([z.literal(''), z.string().trim().email().max(160)]).default(''),
    estado: z.enum(['ACTIVO', 'INACTIVO']).default('ACTIVO'),
    direccion: z.string().trim().max(200).default(''),
    vendedor: z.string().trim().max(100).default(''),
    banco: z.string().trim().max(60).default(''),
    cci: z.union([z.literal(''), z.string().trim().regex(/^\d{20}$/, 'El CCI tiene 20 dígitos')]).default(''),
  });

  /** Reemplaza las cuentas bancarias del proveedor; cada banco debe estar activo en el catálogo. */
  async function guardarCuentas(c: import('pg').PoolClient, proveedorId: string, cuentas: Array<{ banco: string; numero: string }>) {
    const nums = cuentas.map((k) => k.numero.replace(/[ -]/g, ''));
    if (new Set(nums).size !== nums.length) throw fallo(422, 'Una cuenta aparece dos veces.');
    if (cuentas.length) {
      const ok = (await c.query<{ codigo: string }>('SELECT codigo FROM core.banco WHERE codigo = ANY($1) AND activo', [cuentas.map((k) => k.banco)])).rows.map((x) => x.codigo);
      const falta = cuentas.find((k) => !ok.includes(k.banco));
      if (falta) throw fallo(422, `El banco ${falta.banco} no existe o está inactivo (Maestros → Tablas auxiliares → Bancos).`);
    }
    await c.query('DELETE FROM core.proveedor_cuenta WHERE proveedor_id = $1', [proveedorId]);
    for (const [i, k] of cuentas.entries()) {
      await c.query('INSERT INTO core.proveedor_cuenta (proveedor_id, banco, numero, orden) VALUES ($1,$2,$3,$4)', [proveedorId, k.banco, k.numero, i + 1]);
    }
  }

  app.get('/proveedores', { preHandler: autenticar }, async (req, reply) => {
    if (!['proveedores.gestionar', 'compras.registrar', 'maestros.ver'].some((x) => req.usuario!.permisos.has(x)))
      return reply.code(403).send(error(403, 'SIN_PERMISO', 'Falta el permiso proveedores.gestionar.'));
    const filas = await q<Record<string, string>>(`
      SELECT p.id, p.codigo, coalesce(p.ruc, '') ruc,
             coalesce((SELECT json_agg(json_build_object('banco', k.banco, 'bancoNombre', b.nombre, 'numero', k.numero) ORDER BY k.orden)
               FROM core.proveedor_cuenta k JOIN core.banco b ON b.codigo = k.banco WHERE k.proveedor_id = p.id), '[]') cuentas, p.razon_social, p.contacto, p.telefono, p.email, p.estado, p.direccion, p.vendedor, p.banco, coalesce(p.cci, '') cci,
             (SELECT string_agg(i.nombre, ', ' ORDER BY i.nombre) FROM core.insumo i WHERE i.proveedor_id = p.id) insumos,
             (SELECT count(*) FROM core.compra c WHERE c.proveedor_id = p.id) compras
      FROM core.proveedor p ORDER BY p.estado, p.razon_social`);
    return filas.map((f) => ({ id: f.id, codigo: f.codigo, cuentas: f.cuentas, ruc: f.ruc, razonSocial: f.razon_social, contacto: f.contacto, telefono: f.telefono, email: f.email,
      estado: f.estado, direccion: f.direccion, vendedor: f.vendedor, banco: f.banco, cci: f.cci, insumos: f.insumos ?? '', compras: num(f.compras) }));
  });

  app.post('/proveedores', { preHandler: autenticar }, async (req, reply) => {
    if (!exigir(req, reply, 'proveedores.gestionar')) return;
    const p = Proveedor.safeParse(req.body);
    if (!p.success) return reply.code(422).send(error(422, 'DATOS_INVALIDOS', p.error.issues[0]?.message ?? 'Proveedor inválido.'));
    const d = p.data;
    return responder(reply, 'PROVEEDOR_INVALIDO', async () => {
      const r = await tx(async (c) => {
        const x = (await c.query<{ id: string; codigo: string }>(`INSERT INTO core.proveedor (ruc, razon_social, contacto, telefono, email, estado, direccion, vendedor, banco, cci, codigo)
          VALUES (NULLIF($1,''),$2,$3,$4,$5,$6,$7,$8,$9,NULLIF($10,''),NULLIF($11,'')) RETURNING id, codigo`,
          [d.ruc, d.razonSocial, d.contacto, d.telefono, d.email, d.estado, d.direccion, d.vendedor, d.banco, d.cci, d.codigo])).rows[0];
        await guardarCuentas(c, x.id, d.cuentas);
        return x;
      });
      await auditar({ ...actor(req), accion: 'PROVEEDOR_CREADO', entidad: 'proveedor', entidadId: r.id, detalle: { ruc: d.ruc, razonSocial: d.razonSocial, codigo: r.codigo } });
      return reply.code(201).send({ ...d, id: r.id, codigo: r.codigo });
    });
  });

  app.patch('/proveedores/:id', { preHandler: autenticar }, async (req, reply) => {
    if (!exigir(req, reply, 'proveedores.gestionar')) return;
    const { id } = req.params as { id: string };
    const p = Proveedor.safeParse(req.body);
    if (!p.success || !z.string().uuid().safeParse(id).success) return reply.code(422).send(error(422, 'DATOS_INVALIDOS', p.error?.issues[0]?.message ?? 'Proveedor inválido.'));
    const d = p.data;
    return responder(reply, 'PROVEEDOR_INVALIDO', async () => {
      await tx(async (c) => {
        const r = await c.query(`UPDATE core.proveedor SET ruc = NULLIF($2,''), razon_social = $3, contacto = $4, telefono = $5, email = $6, estado = $7,
          direccion = $8, vendedor = $9, banco = $10, cci = NULLIF($11,''), codigo = coalesce(NULLIF($12,''), codigo) WHERE id = $1 RETURNING id`,
          [id, d.ruc, d.razonSocial, d.contacto, d.telefono, d.email, d.estado, d.direccion, d.vendedor, d.banco, d.cci, d.codigo]);
        if (!r.rowCount) throw fallo(404, 'El proveedor no existe.');
        await guardarCuentas(c, id, d.cuentas);
      });
      await auditar({ ...actor(req), accion: 'PROVEEDOR_EDITADO', entidad: 'proveedor', entidadId: id, detalle: { razonSocial: d.razonSocial, estado: d.estado } });
      return { id, ...d };
    });
  });

  // MAE-09: un proveedor con compras no se borra, solo se inactiva.
  app.delete('/proveedores/:id', { preHandler: autenticar }, async (req, reply) => {
    if (!exigir(req, reply, 'proveedores.gestionar')) return;
    const { id } = req.params as { id: string };
    if (!z.string().uuid().safeParse(id).success) return reply.code(422).send(error(422, 'DATOS_INVALIDOS', 'Proveedor inválido.'));
    if (await uno('SELECT 1 FROM core.compra WHERE proveedor_id = $1 LIMIT 1', [id]))
      return reply.code(409).send(error(409, 'TIENE_COMPRAS', 'El proveedor tiene compras: inactívalo en lugar de eliminarlo.'));
    await q('UPDATE core.insumo SET proveedor_id = NULL WHERE proveedor_id = $1', [id]);
    const r = await q('DELETE FROM core.proveedor WHERE id = $1 RETURNING id', [id]);
    if (!r.length) return reply.code(404).send(error(404, 'NO_ENCONTRADO', 'El proveedor no existe.'));
    await auditar({ ...actor(req), accion: 'PROVEEDOR_ELIMINADO', entidad: 'proveedor', entidadId: id, detalle: {} });
    return reply.code(204).send();
  });

  /* ------------------------------------------------------------ conteo físico */
  app.get('/conteos', { preHandler: autenticar }, async (req, reply) => {
    if (!exigir(req, reply, 'inventario.ver')) return;
    const valoriza = req.usuario!.permisos.has('costos.ver') || req.usuario!.permisos.has('conteo.aprobar');
    const filas = await q<Record<string, unknown>>(`
      SELECT k.id, k.codigo, k.estado, k.observacion, k.motivo_rechazo, k.creado_en::text, u.nombre registrado_por, r.nombre resuelto_por,
             json_agg(json_build_object('insumo', i.nombre, 'unidad', i.unidad, 'sistema', d.stock_sistema, 'contado', d.contado, 'cpp', i.cpp) ORDER BY i.nombre) items
      FROM core.conteo k JOIN core.conteo_detalle d ON d.conteo_id = k.id JOIN core.insumo i ON i.id = d.insumo_id
      LEFT JOIN core.usuario u ON u.id = k.registrado_por LEFT JOIN core.usuario r ON r.id = k.resuelto_por
      GROUP BY k.id, u.nombre, r.nombre ORDER BY (k.estado = 'PENDIENTE') DESC, k.creado_en DESC LIMIT 100`);
    return filas.map((f) => ({
      id: f.id, codigo: f.codigo, estado: f.estado, observacion: f.observacion, motivoRechazo: f.motivo_rechazo, fecha: f.creado_en,
      registradoPor: f.registrado_por, resueltoPor: f.resuelto_por,
      items: (f.items as Array<Record<string, string>>).map((i) => {
        const diferencia = Number((num(i.contado) - num(i.sistema)).toFixed(6));
        return { insumo: i.insumo, unidad: i.unidad, sistema: num(i.sistema), contado: num(i.contado), diferencia, ...(valoriza ? { valor: Number((diferencia * num(i.cpp)).toFixed(2)) } : {}) };
      }),
    }));
  });

  const Conteo = z.object({
    observacion: z.string().trim().max(200).default(''),
    items: z.array(z.object({ insumoId: z.string().uuid(), contado: z.number().min(0).max(1_000_000) })).min(1).max(500)
      .refine((l) => new Set(l.map((i) => i.insumoId)).size === l.length, 'Un insumo aparece dos veces'),
  });

  // El Almacén registra lo contado; el stock del sistema se congela en ese momento para la comparación.
  app.post('/conteos', { preHandler: autenticar }, async (req, reply) => {
    if (!exigir(req, reply, 'inventario.mover')) return;
    const p = Conteo.safeParse(req.body);
    if (!p.success) return reply.code(422).send(error(422, 'DATOS_INVALIDOS', p.error.issues[0]?.message ?? 'Conteo inválido.'));
    return responder(reply, 'CONTEO_INVALIDO', async () => {
    const r = await tx(async (c) => {
      const codigo = `CNT-${String(num((await c.query<{ n: string }>(`SELECT coalesce(max(substring(codigo from 5)::int), 0) + 1 n FROM core.conteo WHERE codigo ~ '^CNT-[0-9]+$'`)).rows[0].n)).padStart(5, '0')}`;
      const k = (await c.query<{ id: string }>('INSERT INTO core.conteo (codigo, observacion, registrado_por) VALUES ($1,$2,$3) RETURNING id', [codigo, p.data.observacion, req.usuario!.id])).rows[0];
      let diferencias = 0;
      for (const it of p.data.items) {
        const ins = (await c.query<{ stock: string }>('SELECT stock FROM core.insumo WHERE id = $1', [it.insumoId])).rows[0];
        if (!ins) throw fallo(404, 'Un insumo del conteo no existe.');
        if (Math.abs(num(ins.stock) - it.contado) > 0.000001) diferencias++;
        await c.query('INSERT INTO core.conteo_detalle (conteo_id, insumo_id, stock_sistema, contado) VALUES ($1,$2,$3,$4)', [k.id, it.insumoId, ins.stock, it.contado.toFixed(6)]);
      }
      return { id: k.id, codigo, diferencias };
    });
    await auditar({ ...actor(req), accion: 'CONTEO_REGISTRADO', entidad: 'conteo', entidadId: r.codigo, detalle: { items: p.data.items.length, diferencias: r.diferencias } });
    avisar([{ permiso: 'conteo.aprobar' }], { tipo: 'conteo', titulo: 'Conteo por aprobar', cuerpo: `${r.codigo}: ${r.diferencias} diferencia(s)`, ruta: '/almacen/conteos', ref: `conteo:${r.codigo}` });
    return reply.code(201).send({ ...r, estado: 'PENDIENTE' });
    });
  });

  // Aprobar = ajustar cada insumo por la diferencia contada (contado − sistema al contar), sin pisar los movimientos posteriores.
  app.post('/conteos/:id/resolver', { preHandler: autenticar }, async (req, reply) => {
    if (!exigir(req, reply, 'conteo.aprobar')) return;
    const { id } = req.params as { id: string };
    const p = z.object({ aprobar: z.boolean(), motivo: z.string().trim().max(200).default('') })
      .refine((d) => d.aprobar || d.motivo.length >= 3, { message: 'Indica el motivo del rechazo.' }).safeParse(req.body);
    if (!p.success || !z.string().uuid().safeParse(id).success) return reply.code(422).send(error(422, 'DATOS_INVALIDOS', p.error?.issues[0]?.message ?? 'Solicitud inválida.'));
    return responder(reply, 'CONTEO_INVALIDO', async () => {
      const r = await tx(async (c) => {
        const k = (await c.query<{ codigo: string; registrado_por: string }>(`UPDATE core.conteo SET estado = $2, resuelto_por = $3, resuelto_en = now(), motivo_rechazo = NULLIF($4,'')
          WHERE id = $1 AND estado = 'PENDIENTE' RETURNING codigo, registrado_por`, [id, p.data.aprobar ? 'APROBADO' : 'RECHAZADO', req.usuario!.id, p.data.motivo])).rows[0];
        if (!k) throw fallo(409, 'El conteo ya fue resuelto o no existe.');
        let ajustes = 0;
        if (p.data.aprobar) {
          const lineas = (await c.query<{ insumo_id: string; stock_sistema: string; contado: string }>(
            'SELECT insumo_id, stock_sistema, contado FROM core.conteo_detalle WHERE conteo_id = $1 ORDER BY insumo_id', [id])).rows;
          for (const l of lineas) {
            const delta = num(l.contado) - num(l.stock_sistema);
            if (Math.abs(delta) < 0.000001) continue;
            const ins = (await c.query<{ nombre: string; stock: string; cpp: string }>('SELECT nombre, stock, cpp FROM core.insumo WHERE id = $1 FOR UPDATE', [l.insumo_id])).rows[0];
            const nuevo = num(ins.stock) + delta, cpp = num(ins.cpp);
            if (nuevo < -0.000001) throw fallo(409, `${ins.nombre}: el ajuste dejaría stock negativo; vuelve a contar.`);
            await c.query(`INSERT INTO core.movimiento_inventario
                (tipo,item_tipo,insumo_id,documento,cantidad,costo_unitario,valor,saldo_cantidad,saldo_valor,cpp,registrado_por,motivo_tipo)
              VALUES ('AJUSTE','INSUMO',$1,$2,$3,$4,$5,$6,$7,$4,$8,'AJUSTE')`,
              [l.insumo_id, `Conteo ${k.codigo}`, delta.toFixed(6), cpp.toFixed(6), (delta * cpp).toFixed(4), nuevo.toFixed(6), (nuevo * cpp).toFixed(4), req.usuario!.id]);
            await c.query('UPDATE core.insumo SET stock = $1, actualizado_en = now() WHERE id = $2', [nuevo.toFixed(6), l.insumo_id]);
            ajustes++;
          }
        }
        return { codigo: k.codigo, registradoPor: k.registrado_por, ajustes };
      });
      invalidar('cat:');
      await auditar({ ...actor(req), accion: p.data.aprobar ? 'CONTEO_APROBADO' : 'CONTEO_RECHAZADO', entidad: 'conteo', entidadId: r.codigo, detalle: { ajustes: r.ajustes, motivo: p.data.motivo } });
      resolver(`conteo:${r.codigo}`);
      avisar([{ usuarioId: r.registradoPor }], { tipo: 'conteo', titulo: 'Conteo', cuerpo: `${r.codigo} ${p.data.aprobar ? `aprobado: ${r.ajustes} ajuste(s)` : 'rechazado'}`, ruta: '/almacen/conteos' });
      return { codigo: r.codigo, estado: p.data.aprobar ? 'APROBADO' : 'RECHAZADO', ajustes: r.ajustes };
    });
  });
}

/**
 * CP-21: envía una sola vez cada alerta de stock mínimo que registró la base (trigger core.estado_insumo)
 * a quien tiene el permiso alertas.stock. SKIP LOCKED: con varias instancias, cada alerta sale una vez.
 */
export async function despacharAlertasStock(): Promise<number> {
  const alertas = (await tx(async (c) => (await c.query<{ insumo: string; unidad: string; stock: string; minimo: string; maneja_stock: boolean }>(`
    UPDATE core.alerta_stock a SET enviada_en = now() FROM core.insumo i
    WHERE a.id IN (SELECT id FROM core.alerta_stock WHERE enviada_en IS NULL ORDER BY id LIMIT 50 FOR UPDATE SKIP LOCKED) AND i.id = a.insumo_id
    RETURNING i.nombre insumo, i.unidad, a.stock, a.minimo, i.maneja_stock`)).rows))
    // «Maneja stock = N»: la alerta se marca enviada pero no se avisa.
    .filter((x) => x.maneja_stock !== false);
  if (!alertas.length) return 0;
  for (const a of alertas) {
    const texto = `${a.insumo}: quedan ${num(a.stock).toFixed(2)} ${a.unidad.toLowerCase()} (mínimo ${num(a.minimo).toFixed(2)})`;
    void emitirEvento('stock.bajo_minimo', { insumo: a.insumo, stock: num(a.stock), minimo: num(a.minimo) });
    await notificar([{ permiso: 'alertas.stock' }], { tipo: 'stock', titulo: 'Stock bajo el mínimo', cuerpo: texto, ruta: '/almacen' });
  }
  return alertas.length;
}

/** MAE-10 / W12: almacenes con responsable; el principal de cada tipo recibe los movimientos. */
export async function rutasAlmacenes(app: FastifyInstance) {
  const Almacen = z.object({
    nombre: z.string().trim().min(3).max(80), tipo: z.enum(['INSUMOS', 'PRODUCTOS']),
    responsableId: z.union([z.literal(''), z.string().uuid()]).default(''), ubicacion: z.string().trim().max(160).default(''),
    principal: z.boolean().default(false), estado: z.enum(['ACTIVO', 'INACTIVO']).default('ACTIVO'),
    codigo: z.string().trim().toUpperCase().regex(/^([A-Z0-9][A-Z0-9-]{0,19})?$/, 'El código lleva hasta 20 letras, números o guiones').default(''),
  }).refine((d) => !d.principal || d.estado === 'ACTIVO', { message: 'El almacén principal debe estar activo.', path: ['estado'] });

  app.get('/almacenes', { preHandler: autenticar }, async (req, reply) => {
    if (!['inventario.ver', 'maestros.ver', 'maestros.editar'].some((x) => req.usuario!.permisos.has(x)))
      return reply.code(403).send(error(403, 'SIN_PERMISO', 'Falta el permiso inventario.ver.'));
    const filas = await q<Record<string, string>>(`
      SELECT a.id, a.codigo, a.nombre, a.tipo, coalesce(a.responsable_id::text, '') responsable_id, coalesce(u.nombre, '') responsable, a.ubicacion, a.principal, a.estado,
             (SELECT count(*) FROM core.movimiento_inventario m WHERE m.almacen_id = a.id) movimientos
      FROM core.almacen a LEFT JOIN core.usuario u ON u.id = a.responsable_id ORDER BY a.tipo, NOT a.principal, a.nombre`);
    return filas.map((f) => ({ id: f.id, codigo: f.codigo, nombre: f.nombre, tipo: f.tipo, responsableId: f.responsable_id, responsable: f.responsable, ubicacion: f.ubicacion,
      principal: Boolean(f.principal), estado: f.estado, movimientos: num(f.movimientos) }));
  });

  // Personas que pueden responder por un almacén: usuarios activos del personal (no clientes).
  app.get('/almacenes/responsables', { preHandler: autenticar }, async (req, reply) => {
    if (!exigir(req, reply, 'maestros.editar')) return;
    return q(`SELECT id, nombre FROM core.usuario WHERE estado = 'ACTIVO' AND cliente_id IS NULL ORDER BY nombre`);
  });

  const guardar = async (id: string | null, d: z.infer<typeof Almacen>) => tx(async (c) => {
    // Solo un principal por tipo: marcar uno nuevo desmarca al anterior.
    if (d.principal) await c.query('UPDATE core.almacen SET principal = false WHERE tipo = $1 AND principal AND id IS DISTINCT FROM $2', [d.tipo, id]);
    else if (id && (await c.query('SELECT 1 FROM core.almacen WHERE id = $1 AND principal', [id])).rowCount)
      throw fallo(409, 'Marca otro almacén como principal antes de quitarle ese rol a este.');
    const r = id
      ? await c.query(`UPDATE core.almacen SET nombre = $2, tipo = $3, responsable_id = NULLIF($4,'')::uuid, ubicacion = $5, principal = $6, estado = $7,
          codigo = coalesce(NULLIF($8,''), codigo) WHERE id = $1 RETURNING id`,
        [id, d.nombre, d.tipo, d.responsableId, d.ubicacion, d.principal, d.estado, d.codigo])
      : await c.query(`INSERT INTO core.almacen (nombre, tipo, responsable_id, ubicacion, principal, estado, codigo) VALUES ($1,$2,NULLIF($3,'')::uuid,$4,$5,$6,NULLIF($7,'')) RETURNING id`,
        [d.nombre, d.tipo, d.responsableId, d.ubicacion, d.principal, d.estado, d.codigo]);
    if (!r.rowCount) throw fallo(404, 'El almacén no existe.');
    return r.rows[0].id as string;
  });

  app.post('/almacenes', { preHandler: autenticar }, async (req, reply) => {
    if (!exigir(req, reply, 'maestros.editar')) return;
    const p = Almacen.safeParse(req.body);
    if (!p.success) return reply.code(422).send(error(422, 'DATOS_INVALIDOS', p.error.issues[0]?.message ?? 'Almacén inválido.'));
    return responder(reply, 'ALMACEN_INVALIDO', async () => {
      const id = await guardar(null, p.data);
      await auditar({ ...actor(req), accion: 'ALMACEN_CREADO', entidad: 'almacen', entidadId: id, detalle: p.data });
      return reply.code(201).send({ id, ...p.data });
    });
  });

  app.patch('/almacenes/:id', { preHandler: autenticar }, async (req, reply) => {
    if (!exigir(req, reply, 'maestros.editar')) return;
    const { id } = req.params as { id: string };
    const p = Almacen.safeParse(req.body);
    if (!p.success || !z.string().uuid().safeParse(id).success) return reply.code(422).send(error(422, 'DATOS_INVALIDOS', p.error?.issues[0]?.message ?? 'Almacén inválido.'));
    return responder(reply, 'ALMACEN_INVALIDO', async () => {
      await guardar(id, p.data);
      await auditar({ ...actor(req), accion: 'ALMACEN_EDITADO', entidad: 'almacen', entidadId: id, detalle: p.data });
      return { id, ...p.data };
    });
  });

  // MAE-08: vendedores que se pueden asignar a un cliente.
  app.get('/vendedores', { preHandler: autenticar }, async (req, reply) => {
    if (!exigir(req, reply, 'clientes.gestionar')) return;
    return q(`SELECT DISTINCT u.id, u.nombre FROM core.usuario u JOIN core.usuario_rol ur ON ur.usuario_id = u.id
      JOIN core.rol_permiso rp ON rp.rol_id = ur.rol_id WHERE rp.permiso_id = 'ventas.registrar' AND u.estado = 'ACTIVO' AND u.cliente_id IS NULL ORDER BY u.nombre`);
  });
}

/** AIN-11: lotes de insumos con saldo, del que vence antes al que vence después (orden de consumo FEFO). */
export async function rutasLotes(app: FastifyInstance) {
  app.get('/lotes', { preHandler: autenticar }, async (req, reply) => {
    if (!exigir(req, reply, 'inventario.ver')) return;
    const p = z.object({ insumoId: z.string().uuid().optional(), dias: z.coerce.number().int().min(0).max(365).optional() }).safeParse(req.query);
    if (!p.success) return reply.code(422).send(error(422, 'DATOS_INVALIDOS', 'Filtro inválido.'));
    const filas = await q<Record<string, string>>(`
      SELECT l.id, i.codigo, i.nombre insumo, i.unidad, l.lote, l.vence_en::text vence, l.cantidad_inicial, l.saldo, l.creado_en::date::text ingreso,
             CASE WHEN l.vence_en IS NULL THEN NULL ELSE l.vence_en - (now() AT TIME ZONE 'America/Lima')::date END dias
      FROM core.lote_insumo l JOIN core.insumo i ON i.id = l.insumo_id
      WHERE l.saldo > 0 AND (i.activo OR $1::uuid IS NOT NULL) AND ($1::uuid IS NULL OR l.insumo_id = $1) AND ($2::int IS NULL OR l.vence_en <= (now() AT TIME ZONE 'America/Lima')::date + $2::int)
      ORDER BY l.vence_en NULLS LAST, l.id LIMIT 500`, [p.data.insumoId ?? null, p.data.dias ?? null]);
    return filas.map((f) => {
      const dias = f.dias === null ? null : num(f.dias);
      return { id: num(f.id), codigo: f.codigo, insumo: f.insumo, unidad: f.unidad, lote: f.lote, vence: f.vence, ingreso: f.ingreso,
        cantidadInicial: num(f.cantidad_inicial), saldo: num(f.saldo), dias, estado: dias === null ? 'SIN_VENCIMIENTO' : dias < 0 ? 'VENCIDO' : 'VIGENTE' };
    });
  });
}

/**
 * Pan por lote (respuesta del ingeniero): cuánto queda de cada producción, cuántos días lleva y cuándo vence.
 * Lo vencido no se vende ni se aparta; Almacén lo retira con «Retirar vencidos» (merma por vencimiento) y el stock se actualiza.
 */
export async function rutasLotesProducto(app: FastifyInstance) {
  app.get('/lotes-producto', { preHandler: autenticar }, async (req, reply) => {
    if (!exigir(req, reply, 'inventario.ver')) return;
    const p = z.object({ productoId: z.string().uuid().optional(), dias: z.coerce.number().int().min(0).max(365).optional() }).safeParse(req.query);
    if (!p.success) return reply.code(422).send(error(422, 'DATOS_INVALIDOS', 'Filtro inválido.'));
    const filas = await q<Record<string, string>>(`
      SELECT l.id, p.id producto_id, p.codigo, p.nombre producto, l.lote, l.vence_en::text vence, l.cantidad_inicial, l.saldo, l.creado_en::date::text ingreso,
             core.hoy_lima() - (l.creado_en AT TIME ZONE 'America/Lima')::date dias_en_almacen,
             CASE WHEN l.vence_en IS NULL THEN NULL ELSE l.vence_en - core.hoy_lima() END dias
      FROM core.lote_producto l JOIN core.producto p ON p.id = l.producto_id
      WHERE l.saldo > 0 AND ($1::uuid IS NULL OR l.producto_id = $1) AND ($2::int IS NULL OR l.vence_en <= core.hoy_lima() + $2::int)
      ORDER BY l.vence_en NULLS LAST, l.id LIMIT 1000`, [p.data.productoId ?? null, p.data.dias ?? null]);
    return filas.map((f) => {
      const dias = f.dias === null ? null : num(f.dias);
      return { id: num(f.id), productoId: f.producto_id, codigo: f.codigo, producto: f.producto, lote: f.lote, vence: f.vence, ingreso: f.ingreso,
        diasEnAlmacen: num(f.dias_en_almacen), cantidadInicial: num(f.cantidad_inicial), saldo: num(f.saldo), dias,
        estado: dias === null ? 'SIN_VENCIMIENTO' : dias < 0 ? 'VENCIDO' : dias === 0 ? 'VENCE_HOY' : 'VIGENTE' };
    });
  });

  // Retira todo lo vencido (de los productos elegidos o de todos): una merma VENCIMIENTO por producto, al costo del pan.
  app.post('/lotes-producto/retirar-vencidos', { preHandler: autenticar }, async (req, reply) => {
    if (!exigir(req, reply, 'inventario.mover')) return;
    const p = z.object({ productoIds: z.array(z.string().uuid()).max(500).optional(), motivo: z.string().trim().max(200).default('') }).safeParse(req.body ?? {});
    if (!p.success) return reply.code(422).send(error(422, 'DATOS_INVALIDOS', 'Elige los productos a retirar.'));
    return responder(reply, 'RETIRO_INVALIDO', async () => {
      const retirados = await tx(async (c) => {
        const prods = (await c.query<{ id: string; nombre: string; stock: string; reservado: string; costo_unitario: string; vencido: string }>(`
          SELECT p.id, p.nombre, p.stock, p.reservado, p.costo_unitario, core.producto_vencido(p.id) vencido FROM core.producto p
          WHERE ($1::uuid[] IS NULL OR p.id = ANY($1)) AND core.producto_vencido(p.id) > 0 ORDER BY p.id FOR UPDATE`, [p.data.productoIds ?? null])).rows;
        const hechos: Array<{ producto: string; cantidad: number }> = [];
        for (const x of prods) {
          // El pan apartado para un pedido listo no se retira: se despacha o se cancela el pedido.
          const cant = Math.min(num(x.vencido), num(x.stock) - num(x.reservado));
          if (cant <= 0) continue;
          const saldo = num(x.stock) - cant, costo = num(x.costo_unitario);
          await c.query(`INSERT INTO core.movimiento_inventario
              (tipo,item_tipo,producto_id,documento,cantidad,costo_unitario,valor,saldo_cantidad,saldo_valor,cpp,registrado_por,motivo_tipo)
            VALUES ('MERMA','PRODUCTO',$1,$2,$3,$4,$5,$6,$7,$4,$8,'VENCIMIENTO')`,
            [x.id, (p.data.motivo || 'Retiro de pan vencido').slice(0, 200), (-cant).toFixed(6), costo.toFixed(6), (-cant * costo).toFixed(4), saldo.toFixed(6), (saldo * costo).toFixed(4), req.usuario!.id]);
          await c.query('UPDATE core.producto SET stock = $2 WHERE id = $1', [x.id, saldo.toFixed(6)]);
          hechos.push({ producto: x.nombre, cantidad: Number(cant.toFixed(3)) });
        }
        if (prods.length && !hechos.length) throw fallo(409, 'El pan vencido está apartado para pedidos listos: despáchalos o cancélalos para retirarlo.');
        return hechos;
      });
      if (!retirados.length) throw fallo(409, 'No hay pan vencido por retirar.');
      invalidar('cat:');
      await auditar({ ...actor(req), accion: 'PAN_VENCIDO_RETIRADO', entidad: 'producto', detalle: { retirados } });
      void emitirEvento('inventario.movimiento', { retirados });
      return { retirados, unidades: retirados.reduce((s, r) => s + r.cantidad, 0) };
    });
  });
}

/** Pan: avisa una vez por lote que vence (o venció) y sigue en el almacén, para que Almacén lo retire a tiempo. */
async function alertasVencimientoPan(): Promise<number> {
  const lotes = await tx(async (c) => (await c.query<{ producto: string; lote: string; vence: string; saldo: string; dias: number }>(`
    UPDATE core.lote_producto l SET alerta_en = now() FROM core.producto p
    WHERE l.id IN (SELECT id FROM core.lote_producto WHERE alerta_en IS NULL AND saldo > 0 AND vence_en IS NOT NULL
                     AND vence_en <= core.hoy_lima() + coalesce((SELECT valor::int FROM core.parametro WHERE clave = 'dias_alerta_vencimiento_pan'), 1)
                   ORDER BY id LIMIT 50 FOR UPDATE SKIP LOCKED) AND p.id = l.producto_id
    RETURNING p.nombre producto, l.lote, l.vence_en::text vence, l.saldo, (l.vence_en - core.hoy_lima()) dias`)).rows);
  for (const l of lotes) {
    const cuando = l.dias < 0 ? `venció hace ${-l.dias} día(s): retíralo` : l.dias === 0 ? 'vence hoy' : `vence en ${l.dias} día(s)`;
    await notificar([{ permiso: 'alertas.stock' }, { permiso: 'ventas.stock' }], { tipo: 'stock', titulo: 'Pan por vencer', ruta: '/almacen/vencimientos',
      cuerpo: `${l.producto} · lote ${l.lote}: ${cuando} (${l.vence}); quedan ${Math.floor(num(l.saldo))} unidades` });
  }
  return lotes.length;
}

/** AIN-11: avisa una vez por lote cuando entra en la ventana de vencimiento (parámetro dias_alerta_vencimiento). */
export async function despacharAlertasVencimiento(): Promise<number> {
  const lotes = await tx(async (c) => (await c.query<{ insumo: string; unidad: string; lote: string; vence: string; saldo: string; dias: number }>(`
    UPDATE core.lote_insumo l SET alerta_en = now() FROM core.insumo i
    WHERE l.id IN (SELECT id FROM core.lote_insumo WHERE alerta_en IS NULL AND saldo > 0 AND vence_en IS NOT NULL
                     AND vence_en <= (now() AT TIME ZONE 'America/Lima')::date + coalesce((SELECT valor::int FROM core.parametro WHERE clave = 'dias_alerta_vencimiento'), 7)
                   ORDER BY id LIMIT 50 FOR UPDATE SKIP LOCKED) AND i.id = l.insumo_id AND i.activo
    RETURNING i.nombre insumo, i.unidad, l.lote, l.vence_en::text vence, l.saldo, (l.vence_en - (now() AT TIME ZONE 'America/Lima')::date) dias`)).rows);
  for (const l of lotes) {
    const cuando = l.dias < 0 ? `venció hace ${-l.dias} día(s)` : l.dias === 0 ? 'vence hoy' : `vence en ${l.dias} día(s)`;
    await notificar([{ permiso: 'alertas.stock' }], { tipo: 'stock', titulo: 'Lote por vencer', ruta: '/almacen',
      cuerpo: `${l.insumo} · lote ${l.lote}: ${cuando} (${l.vence}); quedan ${num(l.saldo).toFixed(2)} ${l.unidad.toLowerCase()}` });
  }
  return lotes.length + await alertasVencimientoPan();
}
