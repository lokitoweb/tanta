// node tests/correr.mjs tests/reportes-ing.test.mjs
// Reportes pedidos por el ing (05/12/2026): tortas de participación, comparativos por año, operativo diario,
// liquidación de caja por medio, movimiento de cuenta y reclamos por mes.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';

const B = process.env.API ?? 'http://127.0.0.1:3001/api/v1';
let t;
before(async () => {
  for (let i = 0; i < 10 && !t; i++) {
    const r = await fetch(B + '/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ usuario: 'lbermudez', clave: 'tanta' }) });
    if (r.status !== 429) t = (await r.json()).accessToken; else await new Promise((ok) => setTimeout(ok, 7000));
  }
});
const rep = async (c, q = '?desde=2026-01-01&hasta=2027-12-31') => {
  const r = await fetch(`${B}/reportes/${c}${q}`, { headers: { Authorization: 'Bearer ' + t } });
  return { s: r.status, b: await r.json() };
};

test('tortas: cada parte con su monto y participación; suman 100 %', async () => {
  for (const c of ['E-01', 'E-02', 'E-03', 'E-04', 'E-05']) {
    const { s, b } = await rep(c);
    assert.equal(s, 200, `${c}: ${JSON.stringify(b)}`);
    assert.deepEqual(b.columnas.map((x) => x.key), ['nombre', 'valor', 'part']);
    if (b.filas.length) {
      assert.ok(Math.abs(b.filas.reduce((a, f) => a + f.part, 0) - 1) < 1e-6, `${c}: participación total`);
      assert.ok(b.filas.length <= 10, `${c}: las chicas se juntan en «Otros»`);
    }
  }
});

test('comparativos por año: una fila por año con los 12 meses y su total', async () => {
  for (const c of ['G-17', 'G-18']) {
    const { s, b } = await rep(c, '');
    assert.equal(s, 200, JSON.stringify(b));
    for (const f of b.filas) {
      assert.match(f.nombre, /^\d{4}$/);
      const suma = Array.from({ length: 12 }, (_, i) => f[`m${i + 1}`]).reduce((a, x) => a + x, 0);
      assert.ok(Math.abs(suma - f.total) < 0.05, `${c}: total del año`);
    }
  }
});

test('operativo diario, liquidación de caja, movimiento de cuenta y reclamos', async () => {
  const g = await rep('G-19');
  assert.equal(g.s, 200, JSON.stringify(g.b));
  assert.ok(g.b.columnas.some((x) => x.key === 'comprasAm') && g.b.columnas.some((x) => x.key === 'utilidad'));
  for (const f of g.b.filas) assert.ok(Math.abs(f.utilidad - (f.ingresos - f.costo)) < 0.05);

  const c1 = await rep('C-01');
  assert.equal(c1.s, 200, JSON.stringify(c1.b));
  for (const f of c1.b.filas) assert.ok(Math.abs(f.diferencia - (f.entregado - f.esperadoEf)) < 0.01);

  const c2 = await rep('C-02');
  assert.equal(c2.s, 200, JSON.stringify(c2.b));
  const r = c2.b.resumen;
  assert.ok(Math.abs(r.saldoInicial + r.ingresos - r.egresos - r.saldoFinal) < 0.01, 'saldo final = inicial + ingresos − egresos');
  assert.equal(c2.b.filas.at(-1).saldo, r.saldoFinal, 'el saldo acumulado termina en el saldo final');

  const v = await rep('V-05', '?anio=2026');
  assert.equal(v.s, 200, JSON.stringify(v.b));
  assert.equal(v.b.filas.length, 12);
  assert.equal(v.b.filas.reduce((a, f) => a + f.reclamos, 0), v.b.resumen.total);
  assert.equal(v.b.resumen.tabla.filas.length, v.b.resumen.total, 'el detalle trae cada reclamo');
});
