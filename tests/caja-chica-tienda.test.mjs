// node tests/correr.mjs tests/caja-chica-tienda.test.mjs
// Informe del ing (01/12/2026): el efectivo cobrado en tienda entra a la caja chica abierta de quien cobra (no a la rendición),
// de ahí salen los gastos menores y al cerrarla lo contado pasa a caja grande; el reporte de flujo lo muestra por medio de pago.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { sql, sqlScript } from './_sql.mjs';

const B = process.env.API ?? 'http://127.0.0.1:3001/api/v1';
const entrar = async (u) => {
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

const sufijo = randomUUID().slice(0, 4).toUpperCase();
const CTA = `QT_${sufijo}`;
const saldo = () => Number(sql(`SELECT core.saldo_cuenta('${CTA}')`));
const hoy = () => new Date(Date.now() - 5 * 3_600_000).toISOString().slice(0, 10);
let adm, ven, clienteId, previo;
const deuda = (monto) => sql(`WITH x AS (INSERT INTO core.cuenta_por_cobrar (cliente_id, monto, saldo, vence_en) VALUES ('${clienteId}', ${monto}, ${monto}, current_date + 2) RETURNING id) SELECT id FROM x`);
const gasto = (monto, caja) => {
  const a = new Date(Date.now() - 5 * 3_600_000);
  return api(adm, 'POST', '/pagos-costos', { concepto: `Menú tienda ${sufijo}`, fechaOperacion: hoy(), periodoMes: a.getUTCMonth() + 1, periodoAnio: a.getUTCFullYear(), monto, caja: 'CHICA', medio: 'EFECTIVO', aperturaCodigo: caja });
};

before(async () => {
  [adm, ven] = await Promise.all(['lbermudez', 'cmedina'].map(entrar));
  assert.equal((await api(adm, 'POST', '/catalogos/cuentas-caja', { codigo: CTA, nombre: `Caja fuerte tienda ${sufijo}`, tipo: 'EFECTIVO', orden: 90 })).s, 201);
  assert.equal((await api(adm, 'POST', '/caja-grande/movimientos', { tipo: 'SALDO_INICIAL', cuenta: CTA, monto: 500 })).s, 201);
  previo = sql(`SELECT cuenta_caja FROM core.medio_pago WHERE codigo = 'EFECTIVO'`);
  sqlScript(`UPDATE core.caja_apertura SET estado = 'CERRADA', cerrada_en = now(), monto_contado = 0, observacion = 'Cierre por prueba' WHERE estado = 'ABIERTA';
    UPDATE core.medio_pago SET cuenta_caja = '${CTA}' WHERE codigo = 'EFECTIVO';`);
  clienteId = sql(`WITH c AS (INSERT INTO core.cliente (codigo, nombre, limite_credito, condicion_pago) VALUES ('CT-${sufijo}', 'Cliente tienda ${sufijo}', 0, 'CONTADO') RETURNING id) SELECT id FROM c`);
});
// Al cerrar la caja se cierra todo (08/12/2026): Yape y demás pasan a su cuenta sin rendir aparte.
test('cerrar la caja cierra también el Yape (aun el de una rendición pendiente); el efectivo sin caja queda por rendir', async () => {
  const CY = `QY_${sufijo}`, enYape = () => Number(sql(`SELECT core.saldo_cuenta('${CY}')`));
  assert.equal((await api(adm, 'POST', '/catalogos/cuentas-caja', { codigo: CY, nombre: `Yape tienda ${sufijo}`, tipo: 'EFECTIVO', orden: 92 })).s, 201);
  const antes = sql("SELECT cuenta_caja FROM core.medio_pago WHERE codigo = 'YAPE'");
  // Parte limpia: lo que otras pruebas dejaron por rendir no cuenta aquí.
  sql("UPDATE core.cobranza SET estado = 'ANULADO' WHERE registrado_por = (SELECT id FROM core.usuario WHERE usuario = 'cmedina') AND estado = 'VIGENTE' AND apertura_id IS NULL AND (rendicion_id IS NULL OR rendicion_id IN (SELECT id FROM core.rendicion_cobranza WHERE estado = 'PENDIENTE'))");
  sql(`UPDATE core.medio_pago SET cuenta_caja = '${CY}' WHERE codigo = 'YAPE'`);
  const cobrar = async (monto, medio) => { const r = await api(ven, 'POST', '/cobranza/recibos', { clienteId, cxcIds: [deuda(monto)], pagos: [{ monto, medio, referencia: 'OP' + randomUUID().slice(0, 6) }] }); assert.equal(r.s, 201, JSON.stringify(r.b)); return r.b.numero; };
  try {
    sql("DELETE FROM core.rendicion_cobranza r WHERE estado = 'PENDIENTE' AND vendedor_id = (SELECT id FROM core.usuario WHERE usuario = 'cmedina') AND NOT EXISTS (SELECT 1 FROM core.cobranza b WHERE b.rendicion_id = r.id AND b.estado = 'VIGENTE') AND NOT EXISTS (SELECT 1 FROM core.cobranza b WHERE b.rendicion_id = r.id)");
    sql("UPDATE core.rendicion_cobranza SET estado = 'RECIBIDA', efectivo_recibido = 0 WHERE estado = 'PENDIENTE' AND vendedor_id = (SELECT id FROM core.usuario WHERE usuario = 'cmedina')");
    const y1 = await cobrar(7, 'YAPE'); // antes de abrir la caja, el mismo día
    assert.equal((await api(ven, 'POST', '/cobranza/rendiciones', { efectivoEntregado: 0 })).s, 201, 'rendición pendiente solo de Yape');
    const caja = await api(ven, 'POST', '/cajas/chica/abrir', { montoInicial: 0 });
    const y2 = await cobrar(5, 'YAPE'), ef = await cobrar(9, 'EFECTIVO');
    const vista = (await api(ven, 'GET', '/cajas/chica')).b.abierta;
    assert.equal(vista.otros.filter((o) => o.pendiente).reduce((s, o) => s + o.monto, 0), 12);
    const dia = (await api(adm, 'GET', '/cobranza/cierre')).b;
    assert.ok(dia.cajasChicas.some((k) => k.codigo === caja.b.codigo && k.monto === 9 && k.estado === 'ABIERTA'), 'Cobranza muestra el efectivo de la caja chica');
    const r = await api(ven, 'POST', `/cajas/chica/${caja.b.codigo}/cerrar`, { montoContado: 9 });
    assert.equal(r.s, 200, JSON.stringify(r.b));
    assert.deepEqual([r.b.otrosMedios.porMedio, r.b.quedaPorRendir, enYape()], [{ YAPE: 12 }, 0, 12], 'los dos Yape entraron a su cuenta una sola vez');
    assert.equal((await api(ven, 'POST', '/cobranza/rendiciones', { efectivoEntregado: 0 })).s, 422, 'ya no queda nada por rendir');
    const liq = (await api(ven, 'GET', '/cajas/chica')).b.historial.find((x) => x.codigo === caja.b.codigo);
    assert.deepEqual(liq.otros.map((o) => o.codigo).sort(), [y1, y2].sort(), 'la liquidación lista los Yape que cerró');
    // Efectivo cobrado sin caja abierta: no lo cierra la siguiente caja, se rinde contándolo.
    const suelto = await cobrar(4, 'EFECTIVO');
    const otra = await api(ven, 'POST', '/cajas/chica/abrir', { montoInicial: 0 });
    const r2 = await api(ven, 'POST', `/cajas/chica/${otra.b.codigo}/cerrar`, { montoContado: 0 });
    assert.deepEqual([r2.b.otrosMedios.total, r2.b.quedaPorRendir, enYape()], [0, 4, 12]);
    // Anular un Yape ya cerrado lo saca de su cuenta.
    assert.equal((await api(adm, 'POST', `/cobranza/recibos/${y2}/anular`, { motivo: 'Cobro de prueba anulado' })).s, 200);
    assert.equal(enYape(), 7);
    for (const n of [suelto, ef]) assert.equal((await api(adm, 'POST', `/cobranza/recibos/${n}/anular`, { motivo: 'Cobro de prueba anulado' })).s, 200);
  } finally { sql(`UPDATE core.medio_pago SET cuenta_caja = ${antes ? `'${antes}'` : 'NULL'} WHERE codigo = 'YAPE'`); }
});

after(() => sql(`UPDATE core.medio_pago SET cuenta_caja = ${previo ? `'${previo}'` : 'NULL'} WHERE codigo = 'EFECTIVO'`));

test('cobro en tienda con caja chica abierta: el efectivo entra a la caja (no a la rendición), el Yape no; gasto, cierre y anulación', async () => {
  const caja = await api(ven, 'POST', '/cajas/chica/abrir', { montoInicial: 20 });
  assert.equal(caja.s, 201, JSON.stringify(caja.b));
  assert.equal(saldo(), 480, 'el fondo salió de caja grande');
  const cxc = deuda(50);
  const r = await api(ven, 'POST', '/cobranza/recibos', { clienteId, cxcIds: [cxc], pagos: [{ monto: 30, medio: 'EFECTIVO' }, { monto: 10, medio: 'YAPE', referencia: 'OP-' + sufijo }] });
  assert.equal(r.s, 201, JSON.stringify(r.b));
  const lineas = (m) => sql(`SELECT count(*) FILTER (WHERE b.apertura_id IS NOT NULL) || '/' || count(*) FROM core.cobranza b JOIN core.recibo x ON x.id = b.recibo_id WHERE x.numero = '${r.b.numero}' AND b.medio = '${m}'`);
  assert.equal(lineas('EFECTIVO'), '1/1', 'el efectivo quedó en la caja chica');
  assert.equal(lineas('YAPE'), '0/1', 'el Yape va a la rendición (su cuenta de caja grande)');
  const dia = (await api(ven, 'GET', '/cobranza/mi-dia')).b;
  assert.ok(dia.enCajaChica >= 30, 'mi día muestra lo que entró a la caja chica');

  let vista = (await api(ven, 'GET', '/cajas/chica')).b.abierta;
  assert.deepEqual([vista.cobrado, vista.pagado, vista.saldo], [30, 0, 50]);
  assert.ok(vista.pagos.some((p) => p.tipo === 'INGRESO' && p.codigo === r.b.numero && p.monto === 30), 'el cobro aparece como ingreso de la caja');
  assert.ok(vista.otros.some((o) => o.codigo === r.b.numero && o.medio === 'YAPE' && o.monto === 10), 'el Yape sale aparte, informativo, en la liquidación');

  const g = await gasto(15, caja.b.codigo);
  assert.equal(g.s, 201, JSON.stringify(g.b));
  vista = (await api(ven, 'GET', '/cajas/chica')).b.abierta;
  assert.deepEqual([vista.cobrado, vista.pagado, vista.saldo], [30, 15, 35], 'el gasto sale del efectivo cobrado');

  const cierre = await api(ven, 'POST', `/cajas/chica/${caja.b.codigo}/cerrar`, { montoContado: 35 });
  assert.equal(cierre.s, 200, JSON.stringify(cierre.b));
  assert.equal(cierre.b.diferencia, 0);
  assert.equal(saldo(), 515, 'lo contado (fondo + cobros − gasto) pasó a caja grande');
  const liq = (await api(ven, 'GET', '/cajas/chica')).b.historial.find((x) => x.codigo === caja.b.codigo);
  assert.deepEqual([liq.montoInicial, liq.cobrado, liq.pagado, liq.montoContado], [20, 30, 15, 35], 'la liquidación tiene todo para imprimirse');

  // Flujo por medio de pago: el gasto de la caja chica y el cobro, separados por medio.
  const rep = await api(adm, 'GET', `/reportes/V-04?desde=${hoy()}&hasta=${hoy()}&caja=CHICA`);
  assert.equal(rep.s, 200, JSON.stringify(rep.b));
  assert.ok(rep.b.filas.some((f) => f.documento === g.b.codigo && f.egreso === 15 && f.caja === 'Caja chica'));
  assert.ok(rep.b.filas.some((f) => f.documento === r.b.numero && f.ingreso === 30));
  assert.ok(rep.b.filas.every((f) => f.caja === 'Caja chica'), 'filtra por caja');
  const efectivo = rep.b.resumen.porMedio.find((m) => m.medio === 'Efectivo');
  assert.ok(efectivo && Math.abs(efectivo.saldo - (efectivo.ingresos - efectivo.egresos)) < 0.01);

  // Anular el cobro con la caja ya cerrada: el efectivo ya está en caja grande y sale de ahí.
  const an = await api(adm, 'POST', `/cobranza/recibos/${r.b.numero}/anular`, { motivo: 'Cobro de prueba anulado' });
  assert.equal(an.s, 200, JSON.stringify(an.b));
  assert.equal(saldo(), 485, 'salieron de caja grande los 30 en efectivo');
  sql(`UPDATE core.pago_costo SET estado = 'ANULADO', motivo_anulacion = 'Limpieza de prueba' WHERE codigo = '${g.b.codigo}'`);
});

test('no se anula un cobro cuyo efectivo la caja chica abierta ya gastó', async () => {
  const caja = await api(ven, 'POST', '/cajas/chica/abrir', { montoInicial: 0 });
  assert.equal(caja.s, 201, JSON.stringify(caja.b));
  const r = await api(ven, 'POST', '/cobranza/recibos', { clienteId, cxcIds: [deuda(10)], pagos: [{ monto: 10, medio: 'EFECTIVO' }] });
  assert.equal(r.s, 201, JSON.stringify(r.b));
  const g = await gasto(10, caja.b.codigo);
  assert.equal(g.s, 201, JSON.stringify(g.b));
  const an = await api(adm, 'POST', `/cobranza/recibos/${r.b.numero}/anular`, { motivo: 'Intento de anulación' });
  assert.equal(an.s, 409, 'la caja quedaría en negativo');
  assert.match(an.b.detail, /ya no tiene ese efectivo/);
  sql(`UPDATE core.pago_costo SET estado = 'ANULADO', motivo_anulacion = 'Limpieza de prueba' WHERE codigo = '${g.b.codigo}'`);
  assert.equal((await api(ven, 'POST', `/cajas/chica/${caja.b.codigo}/cerrar`, { montoContado: 10 })).s, 200);
});

test('maestros: una cuenta bancaria necesita su banco', async () => {
  const sin = await api(adm, 'POST', '/catalogos/cuentas-caja', { codigo: `QB_${sufijo}`, nombre: `Cuenta sin banco ${sufijo}`, tipo: 'BANCO', orden: 91 });
  assert.equal(sin.s, 422);
  const banco = sql('SELECT codigo FROM core.banco ORDER BY codigo LIMIT 1');
  assert.equal((await api(adm, 'POST', '/catalogos/cuentas-caja', { codigo: `QB_${sufijo}`, nombre: `Cuenta BCP ${sufijo}`, tipo: 'BANCO', banco, numero: '123589798', orden: 91 })).s, 201);
});
