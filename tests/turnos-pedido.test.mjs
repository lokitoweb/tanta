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
const hoy = () => sql('SELECT core.hoy_lima()::text');
const dias = (n) => sql(`SELECT (core.hoy_lima() + ${n})::text`);

test('franjas (Informe QA #02, casos 02 y 04): en orden cronológico, mañana antes que tarde, hasta 1 a 1,5 días', async () => {
  const r = await api(ven, 'GET', '/pedidos/turnos');
  assert.equal(r.s, 200, JSON.stringify(r.b));
  const l = r.b.filter((x) => ['MANANA', 'NOCHE'].includes(x.codigo));
  assert.ok(l.length >= 2, 'siempre al menos dos opciones: ' + JSON.stringify(l));
  const clave = (x) => x.fecha + (x.codigo === 'NOCHE' ? '0' : '1');
  assert.deepEqual(l.map(clave), [...l.map(clave)].sort(), 'orden cronológico: ' + JSON.stringify(l));
  assert.ok(l.every((x) => x.fecha >= hoy() && x.fecha <= dias(2)), 'horizonte corto');
  assert.ok(l.filter((x) => x.fecha > dias(1)).length <= 1, 'pasado mañana solo si hace falta para tener dos opciones');
  const noche = l.find((x) => x.codigo === 'NOCHE');
  if (noche) assert.equal(noche.entrega, 'Mañana');
});

test('el cliente elige la franja (turno y fecha) y se valida que siga abierta', async () => {
  const cli = await login('mfernandez');
  const prod = sql(`SELECT p.id FROM core.producto p WHERE p.estado = 'ACTIVO' AND p.insumo_id IS NULL AND p.anticipacion_horas = 0 ORDER BY p.nombre LIMIT 1`);
  const f = (await api(cli, 'GET', '/pedidos/turnos')).b[0];
  const ok = await api(cli, 'POST', '/pedidos', { items: [{ productoId: prod, cantidad: 1 }], turno: f.codigo, fechaEntrega: f.fecha });
  assert.equal(ok.s, 201, JSON.stringify(ok.b));
  assert.deepEqual([ok.b.turno, ok.b.fechaEntrega], [f.codigo, f.fecha]);
  const cerrada = await api(cli, 'POST', '/pedidos', { items: [{ productoId: prod, cantidad: 1 }], turno: f.codigo, fechaEntrega: dias(30) });
  assert.equal(cerrada.s, 409, 'una franja fuera de las ofrecidas no se acepta');
  sql(`UPDATE core.pedido SET estado = 'CANCELADO', motivo = 'Prueba' WHERE codigo = '${ok.b.codigo}'`);
});

test('cada hoja toma solo su turno y el corte de un turno no oculta los pendientes de otro (caso 05)', async () => {
  // Turnos de prueba sin horario: el flujo no depende del reloj.
  const tm = 'QM' + sufijo.slice(0, 4), tt = 'QT' + sufijo.slice(0, 4);
  sql(`INSERT INTO core.turno_produccion (codigo, nombre, entrega, dia_anterior, orden) VALUES ('${tm}', 'Noche ${sufijo}', 'Mañana ${sufijo}', true, 97), ('${tt}', 'Día ${sufijo}', 'Tarde ${sufijo}', false, 96)`);
  try {
    const m = await pedir(tm), t = await pedir(tt);
    assert.equal(m.s, 201, JSON.stringify(m.b));
    assert.equal(t.s, 201, JSON.stringify(t.b));
    assert.equal((await pedir('XX')).s, 422, 'turno inexistente');

    const hoja = await api(maestro, 'GET', `/produccion/hoja?fecha=${fecha}&turno=${tm}`);
    assert.equal(hoja.s, 200, JSON.stringify(hoja.b));
    assert.equal(hoja.b.filas.find((x) => x.productoId === productoId)?.pedido, 3, 'la hoja del turno solo suma su pedido');

    const pend = async () => (await api(maestro, 'GET', '/produccion/pendientes')).b;
    let p = await pend();
    assert.ok(p.some((x) => x.codigo === m.b.codigo) && p.some((x) => x.codigo === t.b.codigo), 'ambos en cola');
    assert.ok(p.some((x) => x.codigo === t.b.codigo && x.produce === fecha), 'la tarde se produce el mismo día');

    const c = await api(maestro, 'POST', '/produccion/hoja/cerrar-pedidos', { fecha, turno: tm });
    assert.equal(c.s, 201, JSON.stringify(c.b));
    assert.equal(sql(`SELECT estado FROM core.pedido WHERE codigo = '${m.b.codigo}'`), 'EN_PRODUCCION');
    const nuevo = await pedir(tt, dias(1) > fecha ? dias(1) : sql(`SELECT ('${fecha}'::date + 1)::text`));
    assert.equal(nuevo.s, 201, JSON.stringify(nuevo.b));
    p = await pend();
    assert.ok(p.some((x) => x.codigo === t.b.codigo), 'tras el corte del otro turno, el pedido en cola sigue visible');
    assert.ok(p.some((x) => x.codigo === nuevo.b.codigo), 'y el nuevo también');
    assert.ok(!p.some((x) => x.codigo === m.b.codigo), 'el que ya está en lote sale de la cola');

    assert.equal((await pedir(tm)).s, 409, 'turno ya cerrado para esa fecha');
    assert.equal(sql(`SELECT core.entrega_libre('${fecha}'::date, '${tm}')::text`), sql(`SELECT ('${fecha}'::date + 1)::text`), 'el siguiente pasa al día siguiente');
    const d = await api(maestro, 'POST', '/produccion/hoja/cerrar-pedidos', { fecha, turno: tt });
    assert.equal(d.s, 201, JSON.stringify(d.b));
  } finally {
    sql(`UPDATE core.turno_produccion SET activo = false WHERE codigo IN ('${tm}', '${tt}')`);
  }
});

test('horario (caso 06): un turno no se inicia antes de su hora ni para una fecha que no produce', async () => {
  const h = Number(sql("SELECT to_char(now() AT TIME ZONE 'America/Lima', 'HH24')"));
  const hh = (n) => String((h + n) % 24).padStart(2, '0') + ':00';
  const th = 'QH' + sufijo.slice(0, 4);
  sql(`INSERT INTO core.turno_produccion (codigo, nombre, entrega, hora_inicio, hora_fin, orden) VALUES ('${th}', 'Horario ${sufijo}', 'Hora ${sufijo}', '${hh(2)}', '${hh(3)}', 95)`);
  try {
    const hoja = (await api(maestro, 'GET', `/produccion/hoja?turno=${th}`)).b;
    assert.match(hoja.disponible ?? '', /disponible a partir de las/, JSON.stringify(hoja));
    const r = await api(maestro, 'POST', '/produccion/hoja/cerrar-pedidos', { fecha: hoja.fecha, turno: th });
    assert.equal(r.s, 409);
    assert.match(r.b.detail, /disponible a partir de las/);
    const otra = await api(maestro, 'POST', '/produccion/hoja/cerrar-pedidos', { fecha: dias(40), turno: th });
    assert.match(otra.b.detail, /produce ahora las entregas del/);
    assert.ok(['MANANA', 'NOCHE', th].includes((await api(maestro, 'GET', '/produccion/hoja')).b.turnoSugerido), 'sugiere un turno activo');
  } finally {
    sql(`UPDATE core.turno_produccion SET activo = false WHERE codigo = '${th}'`);
  }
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

test('caso 03: el vendedor ve la cuenta de cada medio y la lista de avisos trae franjas y pedidos por cliente', async () => {
  const cat = (await api(ven, 'GET', '/catalogos')).b;
  assert.ok(cat.cuentasCaja.every((k) => 'numero' in k), 'quien cobra ve el número de la cuenta');
  const cli = await login('mfernandez');
  assert.ok((await api(cli, 'GET', '/catalogos')).b.cuentasCaja.every((k) => !('numero' in k)), 'el cliente no');
  const adm = await login('lbermudez');
  const r = await api(adm, 'GET', '/avisos-clientes');
  assert.equal(r.s, 200, JSON.stringify(r.b));
  assert.ok(Array.isArray(r.b.franjas) && r.b.franjas.length > 0);
  assert.ok(r.b.clientes.every((c) => Array.isArray(c.pedidos) && typeof c.mio === 'boolean'));
});

test('un lote cerrado antes de la hora de inicio de su turno no cierra el turno (Informe del ing, 05/12/2026)', async () => {
  const tv = 'QV' + sufijo.slice(0, 4);
  const d = sql("SELECT (core.hoy_lima() + 500)::text");
  sql(`INSERT INTO core.turno_produccion (codigo, nombre, entrega, dia_anterior, hora_inicio, hora_fin, orden) VALUES ('${tv}', 'Valida ${sufijo}', 'Valida ${sufijo}', false, '06:00', '15:00', 94)`);
  try {
    // Cerrado la víspera (antes de las 06:00 del día que produce): no cuenta.
    sql(`INSERT INTO core.hoja_produccion (codigo, fecha, creado_por, turno, creado_en) SELECT 'QV-A-${sufijo}', '${d}'::date, id, '${tv}', ('${d}'::date - 1 + time '07:45') AT TIME ZONE 'America/Lima' FROM core.usuario LIMIT 1`);
    assert.equal(sql(`SELECT core.entrega_libre('${d}'::date, '${tv}')::text`), d, 'la tarde de ese día sigue abierta');
    // Cerrado a su hora (ese día, 06:30): sí cierra y el siguiente pedido pasa al día siguiente.
    sql(`INSERT INTO core.hoja_produccion (codigo, fecha, creado_por, turno, creado_en) SELECT 'QV-B-${sufijo}', '${d}'::date, id, '${tv}', ('${d}'::date + time '06:30') AT TIME ZONE 'America/Lima' FROM core.usuario LIMIT 1`);
    assert.equal(sql(`SELECT core.entrega_libre('${d}'::date, '${tv}')::text`), sql(`SELECT ('${d}'::date + 1)::text`));
  } finally {
    sql(`UPDATE core.turno_produccion SET activo = false WHERE codigo = '${tv}'`);
  }
});

test('un pedido que no se produjo en su turno entra en la hoja actual, salvo que se desmarque', async () => {
  const ta = 'QA' + sufijo.slice(0, 4);
  // Otros confirmados de la base de pruebas se apartan un momento: aquí solo cuenta el pedido de la prueba.
  const otros = sql("SELECT coalesce(string_agg(quote_literal(id), ','), '') FROM core.pedido WHERE estado = 'CONFIRMADO' AND hoja_id IS NULL AND fecha_entrega <= core.hoy_lima()");
  if (otros) sql(`UPDATE core.pedido SET fecha_entrega = fecha_entrega + 2000 WHERE id IN (${otros})`);
  sql(`INSERT INTO core.turno_produccion (codigo, nombre, entrega, dia_anterior, hora_inicio, hora_fin, orden) VALUES ('${ta}', 'Atraso ${sufijo}', 'Atraso ${sufijo}', false, '00:00', '23:59', 93)`);
  let lote;
  try {
    const p = await pedir(ta);
    assert.equal(p.s, 201, JSON.stringify(p.b));
    sql(`UPDATE core.pedido SET fecha_entrega = core.hoy_lima() - 2 WHERE codigo = '${p.b.codigo}'`);
    assert.equal((await api(maestro, 'GET', '/produccion/pendientes')).b.find((x) => x.codigo === p.b.codigo)?.atrasado, true);
    const con = (await api(maestro, 'GET', `/produccion/hoja?turno=${ta}`)).b;
    assert.ok(con.atrasados.some((x) => x.codigo === p.b.codigo), JSON.stringify(con.atrasados));
    assert.equal(con.filas.find((x) => x.productoId === productoId)?.pedido, 3, 'se suma a la hoja actual');
    assert.equal((await api(maestro, 'GET', `/produccion/hoja?turno=${ta}&atrasados=0`)).b.filas.length, 0, 'desmarcado no se suma');
    assert.equal((await api(maestro, 'GET', `/produccion/hoja?turno=${ta}&fecha=${dias(30)}`)).b.atrasados.length, 0, 'no se suma a otras fechas');
    assert.equal((await api(maestro, 'POST', '/produccion/hoja/cerrar-pedidos', { fecha: hoy(), turno: ta, atrasados: false })).s, 409, 'desmarcado no hay nada que cerrar');
    const c = await api(maestro, 'POST', '/produccion/hoja/cerrar-pedidos', { fecha: hoy(), turno: ta });
    assert.equal(c.s, 201, JSON.stringify(c.b));
    lote = c.b.codigo;
    assert.deepEqual(c.b.atrasados, [p.b.codigo]);
    assert.equal(sql(`SELECT estado || ' ' || fecha_entrega || ' ' || turno FROM core.pedido WHERE codigo = '${p.b.codigo}'`), `EN_PRODUCCION ${hoy()} ${ta}`);
  } finally {
    if (otros) sql(`UPDATE core.pedido SET fecha_entrega = fecha_entrega - 2000 WHERE id IN (${otros})`);
    if (lote) sql(`UPDATE core.hoja_produccion SET fecha = fecha + 2000 WHERE codigo = '${lote}'`);
    sql(`UPDATE core.turno_produccion SET activo = false WHERE codigo = '${ta}'`);
  }
});

test('el pan del lote es de sus pedidos (aunque haya vencido apartado); si falta, el pedido vuelve a pendientes; el retiro respeta lo apartado', async () => {
  const alm = await login('jramos'), t = `LT${sufijo}`, estado = (c) => sql(`SELECT estado || '/' || coalesce(falto_lote, '-') FROM core.pedido WHERE codigo = '${c}'`);
  const f = sql(`SELECT ('${fecha}'::date + 60)::text`);
  const reservado = sql(`SELECT reservado FROM core.producto WHERE id = '${productoId}'`);
  sql(`INSERT INTO core.turno_produccion (codigo, nombre, orden) VALUES ('${t}', 'Lote ${sufijo}', 97)`);
  // 10 panes vencidos y todo el stock apartado para otros pedidos: el stock libre los resta dos veces.
  sql(`INSERT INTO core.lote_producto (producto_id, lote, vence_en, cantidad_inicial, saldo) VALUES ('${productoId}', 'V${sufijo}', core.hoy_lima() - 1, 10, 10)`);
  sql(`UPDATE core.producto SET stock = stock + 10, reservado = stock + 10 WHERE id = '${productoId}'`);
  const producir = async (real) => {
    const p = await pedir(null, f);
    assert.equal(p.s, 201, JSON.stringify(p.b));
    sql(`UPDATE core.pedido SET estado = 'CONFIRMADO', fecha_entrega = '${f}', turno = '${t}' WHERE codigo = '${p.b.codigo}'`);
    const h = await api(maestro, 'POST', '/produccion/hoja/cerrar-pedidos', { fecha: f, turno: t, atrasados: false });
    assert.equal(h.s, 201, JSON.stringify(h.b));
    const r = await api(maestro, 'POST', `/produccion/hojas/${encodeURIComponent(h.b.codigo)}/cerrar`, { lineas: [{ productoId, real }], confirmar: true });
    assert.equal(r.s, 200, JSON.stringify(r.b));
    return { ped: p.b.codigo, lote: h.b.codigo, r: r.b };
  };
  try {
    const a = await producir(3);
    assert.deepEqual([a.r.listos, a.r.sinStock, estado(a.ped)], [1, [], 'LISTO/-'], 'se hicieron sus 3 panes: queda listo');
    const ret = await api(alm, 'POST', '/lotes-producto/retirar-vencidos', { productoIds: [productoId] });
    assert.equal(ret.s, 409, 'todo el pan está apartado: no se retira');
    assert.match(ret.b.detail, /apartado para pedidos listos/);
    const b = await producir(1);
    assert.deepEqual([b.r.sinStock, estado(b.ped)], [[b.ped], `CONFIRMADO/${b.lote}`], 'faltó pan: vuelve a pendientes');
    assert.equal((await api(maestro, 'GET', '/produccion/pendientes')).b.find((x) => x.codigo === b.ped)?.faltoLote, b.lote);
    assert.ok((await api(maestro, 'GET', `/produccion/hoja?turno=${t}&fecha=${f}`)).b.filas.some((x) => x.productoId === productoId), 'y entra en la siguiente hoja');
    assert.equal((await api(maestro, 'GET', `/produccion/hojas/${encodeURIComponent(b.lote)}`)).b.filas[0]?.pedido, 3, 'el lote conserva lo solicitado');
    for (const c of [a.ped, b.ped]) assert.equal((await api(ven, 'PATCH', `/pedidos/${c}/estado`, { estado: 'CANCELADO', motivo: 'Fin de prueba' })).s, 200);
  } finally {
    sql(`UPDATE core.producto SET stock = stock - (SELECT saldo FROM core.lote_producto WHERE lote = 'V${sufijo}'), reservado = ${reservado} WHERE id = '${productoId}'`);
    sql(`UPDATE core.lote_producto SET saldo = 0 WHERE lote = 'V${sufijo}'`);
    sql(`UPDATE core.turno_produccion SET activo = false WHERE codigo = '${t}'`);
  }
});
