// node tests/correr.mjs tests/pago-adelantado.test.mjs
// Informe QA/UX (REQ-VEN-01, 03/12/2026): el vendedor cobra por adelantado (total o parcial) un pedido confirmado y aún no
// entregado, sin cambiar su estado; el cliente no queda debiendo antes del despacho; al despachar se descuenta lo pagado.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { sql } from './_sql.mjs';

const B = process.env.API ?? 'http://127.0.0.1:3001/api/v1';
const login = async (u) => {
  for (let i = 0; i < 10; i++) {
    const r = await fetch(B + '/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ usuario: u, clave: 'tanta' }) });
    if (r.status !== 429) return (await r.json()).accessToken;
    await new Promise((ok) => setTimeout(ok, 7000));
  }
  throw new Error('login bloqueado por el límite');
};
const api = (t, m, ruta, body) => fetch(B + ruta, {
  method: m, headers: { Authorization: 'Bearer ' + t, ...(body ? { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() } : {}) },
  body: body ? JSON.stringify(body) : undefined,
}).then(async (r) => ({ s: r.status, b: await r.json().catch(() => null) }));
const manana = () => new Date(Date.now() - 5 * 3_600_000 + 86_400_000).toISOString().slice(0, 10);

const sufijo = randomUUID().slice(0, 6).toUpperCase();
let ven, alm, adm, productoId, clienteId;
const deuda = () => Number(sql(`SELECT coalesce(sum(saldo), 0) FROM core.cuenta_por_cobrar WHERE cliente_id = '${clienteId}' AND estado IN ('PENDIENTE','PARCIAL')`));
const pedidoDe = async (codigo) => (await api(ven, 'GET', '/pedidos')).b.find((x) => x.codigo === codigo);

/** Pedido de 10 panes a S/ 2.00 (S/ 20), confirmado. */
async function confirmado() {
  const p = (await api(ven, 'POST', '/pedidos', { clienteId, items: [{ productoId, cantidad: 10 }], fechaEntrega: manana() })).b;
  assert.ok(p?.codigo, JSON.stringify(p));
  // El pedido que registra el vendedor ya nace confirmado; uno «por confirmar» se confirma.
  if (sql(`SELECT estado FROM core.pedido WHERE codigo = '${p.codigo}'`) === 'REGISTRADO') assert.equal((await api(ven, 'PATCH', `/pedidos/${p.codigo}/estado`, { estado: 'CONFIRMADO' })).s, 200);
  return { ...p, pedId: sql(`SELECT id FROM core.pedido WHERE codigo = '${p.codigo}'`) };
}
const pagar = (codigo, monto, medio = 'EFECTIVO') => api(ven, 'POST', `/pedidos/${codigo}/pagos`, { pagos: [{ monto, medio, ...(medio === 'EFECTIVO' ? {} : { referencia: 'OP-' + sufijo }) }] });
async function despachar(p) {
  assert.equal((await api(ven, 'PATCH', `/pedidos/${p.codigo}/estado`, { estado: 'LISTO' })).s, 200);
  const v = await api(ven, 'POST', '/ventas', { items: [{ productoId, cantidad: 10 }], formaPago: 'EFECTIVO', pedidoId: p.pedId });
  assert.equal(v.s, 201, JSON.stringify(v.b));
  return v.b;
}

before(async () => {
  [ven, alm, adm] = await Promise.all(['cmedina', 'jramos', 'lbermudez'].map(login));
  productoId = sql(`WITH p AS (INSERT INTO core.producto (codigo, nombre, categoria_id, precio_con_igv, estado, anticipacion_horas)
    SELECT 'PA-${sufijo}', 'Pan adelanto ${sufijo}', id, 2.00, 'ACTIVO', 0 FROM core.categoria ORDER BY orden LIMIT 1 RETURNING id) SELECT id FROM p`);
  assert.equal((await api(alm, 'POST', '/inventario/productos', { productoId, cantidad: 100, motivoTipo: 'DEVOLUCION', motivo: 'Stock de prueba' })).s, 200);
  clienteId = sql(`WITH c AS (INSERT INTO core.cliente (codigo, nombre, limite_credito, condicion_pago) VALUES ('PA-${sufijo}', 'Cliente adelanto ${sufijo}', 0, 'CONTADO') RETURNING id) SELECT id FROM c`);
});

test('pago adelantado total: el pedido queda «pagado» sin cambiar de estado; no se anula con el pago vigente; al despachar no queda deuda', async () => {
  const p = await confirmado();
  const r1 = await pagar(p.codigo, 5);
  assert.equal(r1.s, 201, JSON.stringify(r1.b));
  assert.deepEqual([r1.b.pagado, r1.b.falta], [5, 15]);
  assert.equal(deuda(), 0, 'antes del despacho el cliente no debe nada');
  assert.equal((await pagar(p.codigo, 16)).s, 422, 'no se paga más de lo que falta');
  assert.equal((await pagar(p.codigo, 15, 'YAPE')).s, 201);
  const ped = await pedidoDe(p.codigo);
  assert.equal(ped.estado, 'CONFIRMADO', 'el estado de entrega no cambia');
  assert.equal(ped.pagado, 20);
  assert.equal((await pagar(p.codigo, 1)).s, 409, 'ya está pagado');
  assert.equal((await api(ven, 'PATCH', `/pedidos/${p.codigo}/estado`, { estado: 'CANCELADO', motivo: 'Prueba' })).s, 409, 'no se anula con un pago vigente');
  await despachar(p);
  assert.equal(deuda(), 0, 'pagado por adelantado: al despachar no queda deuda');
  assert.equal(sql(`SELECT count(*) FROM core.cuenta_por_cobrar WHERE pedido_id = '${p.pedId}'`), '1', 'una sola cuenta: sin cobrar dos veces');
  const e = await api(ven, 'PATCH', `/pedidos/${p.codigo}/estado`, { estado: 'ENTREGADO' });
  assert.equal(e.s, 200, JSON.stringify(e.b));
  assert.equal(e.b.quedaPorCobrar, 0);
  assert.equal((await pedidoDe(p.codigo)).pagado, 20);
});

test('pago adelantado parcial: al despachar solo se debe lo que falta; ya despachado se cobra como siempre', async () => {
  const p = await confirmado();
  assert.equal((await pagar(p.codigo, 8)).s, 201);
  await despachar(p);
  assert.equal(deuda(), 12, 'debe solo lo que faltó pagar');
  assert.equal((await pagar(p.codigo, 1)).s, 409, 'despachado: se cobra al entregar o en Cobranza');
  const e = await api(ven, 'PATCH', `/pedidos/${p.codigo}/estado`, { estado: 'ENTREGADO', pagos: [{ monto: 12, medio: 'EFECTIVO' }] });
  assert.equal(e.s, 200, JSON.stringify(e.b));
  assert.equal(e.b.quedaPorCobrar, 0);
  assert.equal(deuda(), 0);
});

test('anular el pago adelantado: no deja deuda y luego el pedido sí se puede anular', async () => {
  const p = await confirmado();
  const r = await pagar(p.codigo, 6);
  assert.equal(r.s, 201, JSON.stringify(r.b));
  const an = await api(adm, 'POST', `/cobranza/recibos/${r.b.numero}/anular`, { motivo: 'Pago de prueba anulado' });
  assert.equal(an.s, 200, JSON.stringify(an.b));
  assert.equal(deuda(), 0, 'anular un adelanto no crea deuda antes del despacho');
  assert.equal((await pedidoDe(p.codigo)).pagado, 0);
  assert.equal((await api(ven, 'PATCH', `/pedidos/${p.codigo}/estado`, { estado: 'CANCELADO', motivo: 'Prueba' })).s, 200);
});
