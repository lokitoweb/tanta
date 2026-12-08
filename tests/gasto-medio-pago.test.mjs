// node tests/correr.mjs tests/gasto-medio-pago.test.mjs
// Informe QA #02, caso 01: todo gasto identifica su medio de pago. En efectivo sale de la caja chica abierta; con Yape, Plin o
// transferencia pide n.° de operación, sale de la cuenta de caja grande vinculada a ese medio y no descuenta el efectivo de la caja.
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
const CTA = `QY_${sufijo}`;
const hoy = () => new Date(Date.now() - 5 * 3_600_000).toISOString().slice(0, 10);
const EF = `QE_${sufijo}`;
let adm, ven, previo, previoEf;
const gasto = (monto, medio, extra = {}) => {
  const a = new Date(Date.now() - 5 * 3_600_000);
  return api(ven, 'POST', '/pagos-costos', { concepto: `Movilidad ${sufijo}`, fechaOperacion: hoy(), periodoMes: a.getUTCMonth() + 1, periodoAnio: a.getUTCFullYear(), monto,
    caja: 'CHICA', medio, tipoGasto: sql('SELECT codigo FROM core.tipo_gasto WHERE activo ORDER BY orden LIMIT 1'), autorizadoPor: 'Gerencia', ...extra });
};

before(async () => {
  [adm, ven] = await Promise.all(['lbermudez', 'cmedina'].map(entrar));
  assert.equal((await api(adm, 'POST', '/catalogos/cuentas-caja', { codigo: CTA, nombre: `Yape Panadería ${sufijo}`, tipo: 'BILLETERA', numero: '999888777', orden: 91 })).s, 201);
  assert.equal((await api(adm, 'POST', '/caja-grande/movimientos', { tipo: 'SALDO_INICIAL', cuenta: CTA, monto: 300 })).s, 201);
  // El fondo de la caja chica sale del efectivo de caja grande: una caja fuerte propia con saldo (la base limpia de CI casi no tiene).
  assert.equal((await api(adm, 'POST', '/catalogos/cuentas-caja', { codigo: EF, nombre: `Caja fuerte ${sufijo}`, tipo: 'EFECTIVO', orden: 92 })).s, 201);
  assert.equal((await api(adm, 'POST', '/caja-grande/movimientos', { tipo: 'SALDO_INICIAL', cuenta: EF, monto: 200 })).s, 201);
  previoEf = sql(`SELECT cuenta_caja FROM core.medio_pago WHERE codigo = 'EFECTIVO'`);
  previo = sql(`SELECT cuenta_caja FROM core.medio_pago WHERE codigo = 'YAPE'`);
  sqlScript(`UPDATE core.caja_apertura SET estado = 'CERRADA', cerrada_en = now(), monto_contado = 0, observacion = 'Cierre por prueba' WHERE estado = 'ABIERTA';
    UPDATE core.medio_pago SET cuenta_caja = '${CTA}' WHERE codigo = 'YAPE';
    UPDATE core.medio_pago SET cuenta_caja = '${EF}' WHERE codigo = 'EFECTIVO';`);
});
after(() => {
  sql(`UPDATE core.medio_pago SET cuenta_caja = ${previo ? `'${previo}'` : 'NULL'} WHERE codigo = 'YAPE'`);
  sql(`UPDATE core.medio_pago SET cuenta_caja = ${previoEf ? `'${previoEf}'` : 'NULL'} WHERE codigo = 'EFECTIVO'`);
});

test('gasto con Yape: pide n.° de operación, sale de su cuenta y no del efectivo de la caja chica', async () => {
  const caja = await api(ven, 'POST', '/cajas/chica/abrir', { montoInicial: 20 });
  assert.equal(caja.s, 201, JSON.stringify(caja.b));
  try {
    assert.equal((await gasto(5, 'EFECTIVO')).s, 201);
    assert.equal((await gasto(30, 'EFECTIVO')).s, 422, 'el efectivo no alcanza');
    assert.equal((await gasto(30, 'YAPE')).s, 422, 'Yape sin n.° de operación');
    const y = await gasto(30, 'YAPE', { nroOperacion: 'OP-' + sufijo });
    assert.equal(y.s, 201, JSON.stringify(y.b));
    const vista = (await api(ven, 'GET', '/cajas/chica')).b.abierta;
    assert.equal(vista.saldo, 15, 'el efectivo solo baja por el gasto en efectivo');
    assert.ok(vista.pagos.some((p) => p.medio === 'YAPE' && p.monto === 30 && p.tipo === 'EGRESO_CUENTA'), 'el gasto con Yape queda en la liquidación del día');
    assert.equal(Number(sql(`SELECT core.saldo_cuenta('${CTA}')`)), 270, 'sale de la cuenta del Yape');
    assert.equal((await gasto(1, 'CREDITO')).s, 422, 'crédito no paga gastos');
  } finally {
    await api(ven, 'POST', `/cajas/chica/${caja.b.codigo}/cerrar`, { montoContado: 15 });
  }
});
