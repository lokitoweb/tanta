// node tests/correr.mjs tests/turnos-pedido.test.mjs
// Informe QA/UX (03/12/2026), turnos: el cliente elige entrega en la mañana (turno noche, víspera) o en la tarde (turno día).
// Cada hoja toma solo los pedidos de su turno; cerrado un turno, los pedidos nuevos de ese turno pasan al día siguiente.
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

const sufijo = randomUUID().slice(0, 6).toUpperCase();
let ven, maestro, productoId, clienteId, fecha;

before(async () => {
  [ven, maestro] = await Promise.all(['cmedina', 'rquispe'].map(login));
  productoId = sql(`SELECT r.producto_id FROM core.receta r JOIN core.producto p ON p.id = r.producto_id WHERE r.estado = 'VIGENTE' AND p.estado = 'ACTIVO' ORDER BY p.nombre LIMIT 1`);
  clienteId = sql(`WITH c AS (INSERT INTO core.cliente (codigo, nombre, limite_credito, condicion_pago) VALUES ('TU-${sufijo}', 'Cliente turnos ${sufijo}', 0, 'CONTADO') RETURNING id) SELECT id FROM c`);
  // Una fecha lejana sin hojas, para no cruzarse con otras pruebas.
  fecha = sql(`SELECT min(d)::date::text FROM generate_series(core.hoy_lima() + 300, core.hoy_lima() + 400, interval '1 day') d WHERE NOT EXISTS (SELECT 1 FROM core.hoja_produccion h WHERE h.fecha = d::date)
    AND NOT EXISTS (SELECT 1 FROM core.pedido p WHERE p.fecha_entrega = d::date AND p.estado = 'CONFIRMADO')`);
});

const pedir = (turno, f = fecha) => api(ven, 'POST', '/pedidos', { clienteId, items: [{ productoId, cantidad: 3 }], fechaEntrega: f, ...(turno ? { turno } : {}) });

test('franjas de entrega: el catálogo trae mañana (noche, víspera) y tarde (día) con su horario', async () => {
  const r = await api(ven, 'GET', '/pedidos/turnos');
  assert.equal(r.s, 200, JSON.stringify(r.b));
  const noche = r.b.find((t) => t.codigo === 'NOCHE'), dia = r.b.find((t) => t.codigo === 'MANANA');
  assert.deepEqual([noche.entrega, noche.diaAnterior, noche.avisoDesde, noche.horaFin], ['Mañana', true, '20:00', '06:00']);
  assert.deepEqual([dia.entrega, dia.diaAnterior, dia.avisoDesde, dia.horaInicio, dia.horaFin], ['Tarde', false, '07:00', '06:00', '15:00']);
  assert.equal(typeof noche.aviso, 'boolean');
});

test('cada hoja toma solo su turno; cerrado el turno noche no se aceptan más pedidos de ese turno y fecha', async () => {
  const m = await pedir('NOCHE'), t = await pedir('MANANA');
  assert.equal(m.s, 201, JSON.stringify(m.b));
  assert.equal(t.s, 201, JSON.stringify(t.b));
  assert.equal(m.b.turno, 'NOCHE');
  assert.equal((await pedir('XX')).s, 422, 'turno inexistente');

  const hoja = await api(maestro, 'GET', `/produccion/hoja?fecha=${fecha}&turno=NOCHE`);
  assert.equal(hoja.s, 200, JSON.stringify(hoja.b));
  assert.equal(hoja.b.filas.find((f) => f.productoId === productoId)?.pedido, 3, 'la hoja noche solo suma el pedido de la mañana');

  const pend = await api(maestro, 'GET', '/produccion/pendientes');
  assert.equal(pend.s, 200, JSON.stringify(pend.b));
  assert.ok(pend.b.some((p) => p.codigo === t.b.codigo && p.produce === fecha), 'el de la tarde se produce el mismo día');
  assert.ok(pend.b.some((p) => p.codigo === m.b.codigo), 'fecha lejana: también pendiente');

  const c = await api(maestro, 'POST', '/produccion/hoja/cerrar-pedidos', { fecha, turno: 'NOCHE' });
  assert.equal(c.s, 201, JSON.stringify(c.b));
  assert.equal(sql(`SELECT estado FROM core.pedido WHERE codigo = '${m.b.codigo}'`), 'EN_PRODUCCION');
  assert.equal(sql(`SELECT estado FROM core.pedido WHERE codigo = '${t.b.codigo}'`), 'CONFIRMADO', 'el de la tarde espera la hoja del día');

  assert.equal((await pedir('NOCHE')).s, 409, 'turno noche de esa fecha ya cerrado');
  assert.equal((await pedir('MANANA')).s, 201, 'el turno día de esa fecha sigue abierto');
  assert.equal(sql(`SELECT core.entrega_libre('${fecha}'::date, 'NOCHE')::text`), sql(`SELECT ('${fecha}'::date + 1)::text`), 'el siguiente pedido de la mañana pasa al día siguiente');
  assert.equal(sql(`SELECT core.entrega_libre('${fecha}'::date, 'MANANA')::text`), fecha);

  const d = await api(maestro, 'POST', '/produccion/hoja/cerrar-pedidos', { fecha, turno: 'MANANA' });
  assert.equal(d.s, 201, JSON.stringify(d.b));
  assert.equal(sql(`SELECT estado FROM core.pedido WHERE codigo = '${t.b.codigo}'`), 'EN_PRODUCCION');
});

test('aviso por push: al llegar la hora del turno sale una notificación a los clientes, una sola vez por día', async () => {
  const cod = 'TP' + sufijo.slice(0, 4);
  sql(`INSERT INTO core.turno_produccion (codigo, nombre, entrega, aviso_desde, orden) VALUES ('${cod}', 'Turno ${sufijo}', 'Prueba ${sufijo}', '00:00', 99)`);
  const cli = sql(`SELECT id FROM core.usuario WHERE cliente_id IS NOT NULL AND estado = 'ACTIVO' LIMIT 1`);
  try {
    let n = '0';
    for (let i = 0; i < 12 && n === '0'; i++) { await new Promise((ok) => setTimeout(ok, 2500)); n = sql(`SELECT count(*) FROM core.aviso_turno_enviado WHERE turno = '${cod}'`); }
    assert.equal(n, '1', 'se registró el envío del día');
    await new Promise((ok) => setTimeout(ok, 1000));
    assert.equal(sql(`SELECT count(*) FROM core.notificacion WHERE usuario_id = '${cli}' AND titulo LIKE 'Haz tu pedido para la prueba ${sufijo.toLowerCase()} del %'`), '1', 'el cliente recibe el aviso');
    await new Promise((ok) => setTimeout(ok, 16000));
    assert.equal(sql(`SELECT count(*) FROM core.notificacion WHERE usuario_id = '${cli}' AND titulo LIKE 'Haz tu pedido para la prueba ${sufijo.toLowerCase()} del %'`), '1', 'no se repite');
  } finally {
    sql(`UPDATE core.turno_produccion SET activo = false WHERE codigo = '${cod}'`);
  }
});
