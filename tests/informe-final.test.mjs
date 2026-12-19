// node tests/correr.mjs tests/informe-final.test.mjs
// Informe de requerimientos finales del ing (18/12/2026): detalle de productos por lote, avisos que se resuelven solos,
// liquidación diaria con detalle, «Pago de caja» (Pagos de costos + Gastos) y «Costos» en lugar de «Costos indirectos».
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { sql } from './_sql.mjs';

const B = process.env.API ?? 'http://127.0.0.1:3001/api/v1';
const sesiones = new Map();
const entrar = async (u) => {
  for (let i = 0; i < 10; i++) {
    const r = await fetch(B + '/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ usuario: u, clave: 'tanta' }) });
    if (r.status !== 429) return (await r.json()).accessToken;
    await new Promise((ok) => setTimeout(ok, 7000));
  }
  throw new Error('login bloqueado por el límite');
};
const login = (u) => { if (!sesiones.has(u)) sesiones.set(u, entrar(u)); return sesiones.get(u); };
const api = (t, m, ruta, body) => fetch(B + ruta, {
  method: m, headers: { Authorization: 'Bearer ' + t, ...(body ? { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() } : {}) },
  body: body ? JSON.stringify(body) : undefined,
}).then(async (r) => ({ s: r.status, b: await r.json().catch(() => null) }));
const lima = () => new Date(Date.now() - 5 * 3_600_000).toISOString().slice(0, 10);
const sufijo = randomUUID().slice(0, 5).toUpperCase();

test('REQ-01: cada lote trae el detalle de sus productos', async () => {
  const r = await api(await login('rquispe'), 'GET', '/produccion/hojas');
  assert.equal(r.s, 200, JSON.stringify(r.b));
  for (const h of r.b.filter((x) => x.productos > 0)) {
    assert.equal(h.detalle.length, h.productos, `${h.codigo}: un renglón por producto`);
    assert.ok(h.detalle.every((d) => d.producto && typeof d.cantidad === 'number'));
  }
});

test('REQ-02: el aviso de un pedido queda leído cuando el pedido avanza', async () => {
  const ven = await login('cmedina'), ger = await login('osquilcate');
  const prod = sql(`SELECT p.id FROM core.producto p WHERE p.estado = 'ACTIVO' AND p.insumo_id IS NULL AND p.anticipacion_horas = 0 ORDER BY p.nombre LIMIT 1`);
  const cli = sql(`WITH c AS (INSERT INTO core.cliente (codigo, nombre, limite_credito, condicion_pago) VALUES ('IF-${sufijo}', 'Cliente informe ${sufijo}', 0, 'CONTADO') RETURNING id) SELECT id FROM c`);
  const p = await api(ven, 'POST', '/pedidos', { clienteId: cli, items: [{ productoId: prod, cantidad: 1 }] });
  assert.equal(p.s, 201, JSON.stringify(p.b));
  const ref = `pedido:${p.b.codigo}`;
  // El aviso «por confirmar» lo crea el despacho de avisos; aquí se simula para no depender del reloj del servidor.
  const yo = sql(`SELECT id FROM core.usuario WHERE usuario = 'osquilcate'`);
  sql(`INSERT INTO core.notificacion (usuario_id, tipo, titulo, cuerpo, ruta, ref) VALUES ('${yo}', 'pedido', '${p.b.codigo} · prueba', 'Pedido nuevo por confirmar', '/ventas/pedidos', '${ref}')`);
  const pendientes = () => Number(sql(`SELECT count(*) FROM core.notificacion WHERE ref = '${ref}' AND leida_en IS NULL AND cuerpo = 'Pedido nuevo por confirmar'`));
  assert.equal(pendientes(), 1);
  if (p.b.estado === 'REGISTRADO') assert.equal((await api(ven, 'PATCH', `/pedidos/${p.b.codigo}/estado`, { estado: 'CONFIRMADO' })).s, 200);
  sql(`UPDATE core.pedido_historial SET notificado_en = NULL WHERE pedido_id = (SELECT id FROM core.pedido WHERE codigo = '${p.b.codigo}')`);
  for (let i = 0; i < 20 && pendientes(); i++) await new Promise((ok) => setTimeout(ok, 1000));
  assert.equal(pendientes(), 0, 'confirmado el pedido, el aviso «por confirmar» ya no está pendiente');
  const campana = await api(ger, 'GET', '/notificaciones');
  assert.equal(campana.s, 200);
  assert.equal(await api(ven, 'PATCH', `/pedidos/${p.b.codigo}/estado`, { estado: 'CANCELADO', motivo: 'Fin de prueba' }).then((r) => r.s), 200);
});

test('REQ-04: la liquidación diaria trae cada cobro y el documento de cada gasto', async () => {
  const r = await api(await login('osquilcate'), 'GET', `/cobranza/cierre?fecha=${lima()}`);
  assert.equal(r.s, 200, JSON.stringify(r.b));
  assert.ok(Array.isArray(r.b.cobros));
  assert.equal(Number(r.b.cobros.reduce((s, c) => s + c.monto, 0).toFixed(2)), Number(r.b.liquidacion.totalIngresos.toFixed(2)), 'el detalle suma lo cobrado');
  assert.ok(r.b.cobros.every((c) => c.recibo && c.cliente && c.medio && c.vendedorId));
  assert.ok(r.b.liquidacion.detalleGastos.every((g) => 'documento' in g && 'caja' in g));
});

test('REQ-05/06/07: «Pago de caja» une Pagos de costos y Gastos; «Costos» en el menú', async () => {
  const ven = await login('cmedina'), adm = await login('lbermudez');
  const menu = async (t) => (await api(t, 'GET', '/auth/yo')).b.navegacion.flatMap((g) => g.items);
  for (const t of [ven, adm]) {
    const items = await menu(t);
    assert.equal(items.filter((i) => i.ruta === '/finanzas/pago-caja').length, 1, 'una sola entrada «Pago de caja»');
    assert.ok(!items.some((i) => ['/ventas/gastos', '/compras/pagos-costos'].includes(i.ruta)));
    assert.equal(items.find((i) => i.ruta === '/finanzas/pago-caja').etiqueta, 'Pago de caja');
  }
  assert.ok((await menu(adm)).some((i) => i.etiqueta === 'Costos' && i.ruta === '/maestros/cif'), '«Costos indirectos» ahora es «Costos»');
  // El vendedor paga desde su caja chica; Caja grande solo quien paga (compras.pagar).
  const gasto = { concepto: `Menú ${sufijo}`, fechaOperacion: lima(), periodoMes: Number(lima().slice(5, 7)), periodoAnio: Number(lima().slice(0, 4)), monto: 1,
    caja: 'GRANDE', medio: 'EFECTIVO', tipoGasto: sql("SELECT codigo FROM core.tipo_gasto WHERE activo ORDER BY orden LIMIT 1"), autorizadoPor: 'Gerencia' };
  assert.equal((await api(ven, 'POST', '/pagos-costos', gasto)).s, 403, 'el vendedor no paga desde Caja grande');
  const lista = await api(adm, 'GET', '/pagos-costos');
  assert.equal(lista.s, 200);
  assert.ok(lista.b.every((p) => 'tipoGastoNombre' in p && 'cif' in p), 'una sola lista con costos y gastos');
});
