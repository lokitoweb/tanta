import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '@/core/api';
import { exportarExcel, exportarPdf } from '@/core/exportar';
import { money, num, pct } from '@/core/format';
import { Boton, Encabezado, Insignia, Tarjeta, TablaEsqueleto, Vacio } from '@/ui/primitives';
import { BarraFiltros, aQuery, rango, useEnVivo, type CampoFiltro, type Filtros } from '@/ui/Filtros';
import { BarrasV, Dona, LineasMultiples } from '@/ui/charts';
import { TablaReporte, type ColRep } from '@/ui/TablaReporte';
import { Dialogo } from '@/ui/Dialogo';
import { useApp } from '@/core/app-state';
import { Icon } from '@/ui/icons';
import { useCerrarAfuera } from '@/ui/useCerrarAfuera';

interface Catalogo { codigo: string; titulo: string; columnas: ColRep[] }
interface Resultado extends Catalogo { filas: Array<Record<string, unknown>>; resumen?: Record<string, unknown>; generadoEn: string }

/* ------------- Selector de reporte: arriba, con buscador y grupos (reemplaza la lista lateral) ------------- */
function SelectorReporte({ catalogo, codigo, cargando, onElegir }: { catalogo: Catalogo[]; codigo: string; cargando: boolean; onElegir: (codigo: string) => void }) {
  const [abierto, setAbierto] = useState(false);
  const [busca, setBusca] = useState('');
  const [grupo, setGrupo] = useState('');
  const cerrar = () => { setAbierto(false); setBusca(''); };
  const ref = useCerrarAfuera(abierto, cerrar);
  const entrada = useRef<HTMLInputElement>(null);
  useEffect(() => { if (abierto) entrada.current?.focus(); }, [abierto]);
  const actual = catalogo.find((c) => c.codigo === codigo);
  const grupos = [...new Set(catalogo.map((c) => c.codigo[0]))];
  // Sin tildes ni mayúsculas: «rentabilidad», «g-16» o «categoria» encuentran lo mismo.
  const norm = (t: string) => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const visibles = useMemo(() => catalogo.filter((c) => (!grupo || c.codigo[0] === grupo) && (!busca || norm(`${c.codigo} ${c.titulo} ${GRUPOS[c.codigo[0]] ?? ''}`).includes(norm(busca)))),
    [catalogo, grupo, busca]);
  const elegir = (c: string) => { onElegir(c); cerrar(); };

  return (
    <div className="filtros__campo selrep" ref={ref}>
      <span>Reporte</span>
      <button type="button" className="selrep__boton" aria-haspopup="dialog" aria-expanded={abierto} disabled={cargando && !actual} onClick={() => (abierto ? cerrar() : setAbierto(true))}>
        <span className="selrep__codigo mono">{actual?.codigo ?? '—'}</span>
        <b className="selrep__titulo">{actual?.titulo ?? (cargando ? 'Cargando reportes…' : 'Elige un reporte')}</b>
        <Icon name="chevron" size={16} className="selrep__flecha" />
      </button>
      {abierto && (
        <div className="selrep__panel" role="dialog" aria-label="Elegir reporte">
          <div className="selrep__buscar">
            <Icon name="search" size={18} />
            <input ref={entrada} value={busca} placeholder="Buscar reporte por nombre o código…" aria-label="Buscar reporte"
              onChange={(e) => setBusca(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && visibles[0]) elegir(visibles[0].codigo); }} />
            <span className="selrep__total">{visibles.length} de {catalogo.length}</span>
          </div>
          <div className="selrep__chips" role="group" aria-label="Área">
            <button type="button" className={!grupo ? 'is-active' : ''} aria-pressed={!grupo} onClick={() => setGrupo('')}>Todos</button>
            {grupos.map((g) => (
              <button key={g} type="button" className={grupo === g ? 'is-active' : ''} aria-pressed={grupo === g} onClick={() => setGrupo(grupo === g ? '' : g)}>
                {GRUPOS[g] ?? g}<span>{catalogo.filter((c) => c.codigo[0] === g).length}</span>
              </button>
            ))}
          </div>
          <div className="selrep__lista">
            {visibles.length === 0 && <p className="selrep__vacio">Ningún reporte coincide con «{busca}».</p>}
            {grupos.filter((g) => visibles.some((c) => c.codigo[0] === g)).map((g) => (
              <section key={g} className="selrep__grupo">
                <p className="selrep__grupo-t">{GRUPOS[g] ?? g}</p>
                {visibles.filter((c) => c.codigo[0] === g).map((c) => (
                  <button key={c.codigo} type="button" className={`selrep__item ${c.codigo === codigo ? 'is-active' : ''}`} onClick={() => elegir(c.codigo)}>
                    <span className="mono">{c.codigo}</span>{c.titulo}{GRAFICOS[c.codigo] && <em className="selrep__marca">Gráfico</em>}
                  </button>
                ))}
              </section>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

/* ------------- Reportes anuales (REQ-REP-02…04): gráfico sobre las mismas filas de la tabla ------------- */
const MESES = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Set', 'Oct', 'Nov', 'Dic'];
const GRAFICOS: Record<string, { titulo: string; medidas: Array<[string, string]> }> = {
  'G-14': { titulo: 'Utilidad por categoría, mes a mes', medidas: [['soles', 'Utilidad S/'], ['margen', 'Margen %']] },
  'G-15': { titulo: 'Ventas por producto, mes a mes', medidas: [['soles', 'Ventas S/'], ['unidades', 'Unidades']] },
  'G-16': { titulo: 'Rentabilidad mes a mes', medidas: [['utilidad', 'Utilidad bruta'], ['comparar', 'Ventas vs. costos vs. utilidad']] },
  // Comparativos: una línea por año (2026, 2027…), mes a mes.
  'G-17': { titulo: 'Ventas mensuales por año', medidas: [['soles', 'Ventas S/']] },
  'G-18': { titulo: 'Gastos mensuales por año', medidas: [['soles', 'Gastos S/']] },
  'V-05': { titulo: 'Reclamos por mes', medidas: [['reclamos', 'N.° de reclamos']] },
};
/** Estadísticas en torta: participación de cada parte (la tabla de abajo trae monto y %). */
const TORTAS: Record<string, { titulo: string; unidades?: string }> = {
  'E-01': { titulo: 'Participación de ventas por cliente' }, 'E-02': { titulo: 'Cobros por medio de pago' },
  'E-03': { titulo: 'Producción por turno', unidades: 'unid.' }, 'E-04': { titulo: 'Entregas por turno', unidades: 'pedidos' }, 'E-05': { titulo: 'Documentos emitidos' },
};
function GraficoTorta({ codigo, res }: { codigo: string; res: Resultado }) {
  const t = TORTAS[codigo];
  const total = Number((res.resumen as { total?: number } | undefined)?.total ?? 0);
  return (
    <div className="reportes__grafico">
      <div className="reportes__grafico-cab"><div><h3 className="card__title">{t.titulo}</h3><p className="card__sub">Participación en el período elegido</p></div></div>
      <Dona partes={res.filas.map((f) => ({ label: String(f.nombre), valor: Number(f.valor) || 0 }))}
        centro={t.unidades ? num(total) : money(total)} sub={t.unidades ?? 'Total'} />
    </div>
  );
}
const unidades = (n: number) => `${Math.round(n).toLocaleString('es-PE')} und.`;

function GraficoAnual({ codigo, res, medida, onMedida }: { codigo: string; res: Resultado; medida?: string; onMedida: (m: string) => void }) {
  const g = GRAFICOS[codigo];
  const actual = g.medidas.some(([m]) => m === medida) ? medida! : g.medidas[0][0];
  const anio = String((res.resumen as { anio?: number } | undefined)?.anio ?? '');
  let cuerpo;
  if (codigo === 'V-05') {
    cuerpo = <BarrasV titulo={`${g.titulo} ${anio}`} etiquetas={MESES} formato={(n) => `${Math.round(n)} reclamo(s)`} formatoEje={(n) => String(Math.round(n))} colorNegativo={false}
      series={[{ nombre: 'Reclamos', valores: res.filas.map((f) => Number(f.reclamos) || 0), color: 'var(--tanta-primario)' }]} />;
  } else if (codigo === 'G-16') {
    const col = (k: string) => res.filas.map((f) => Number(f[k]) || 0);
    cuerpo = actual === 'comparar'
      ? <BarrasV titulo={`${g.titulo} ${anio}`} etiquetas={MESES} formato={money} series={[
          { nombre: 'Ventas netas', valores: col('ventas'), color: 'var(--tanta-ink-800)' },
          { nombre: 'Costos totales', valores: col('costo'), color: 'var(--tanta-sand-400)' },
          { nombre: 'Utilidad bruta', valores: col('utilidad'), color: 'var(--tanta-state-ok)' }]} />
      : <BarrasV titulo={`${g.titulo} ${anio}`} etiquetas={MESES} formato={money} series={[{ nombre: 'Utilidad bruta', valores: col('utilidad'), color: 'var(--tanta-primario)' }]} />;
  } else {
    // Medida que pidió el API (la tabla ya viene en S/, % o unidades).
    const enPct = res.columnas.find((c) => c.key === 'm1')?.tipo === 'pct', enUnd = res.columnas.find((c) => c.key === 'm1')?.tipo === 'num';
    const formato = enPct ? pct : enUnd ? unidades : money;
    cuerpo = <LineasMultiples titulo={`${g.titulo} ${anio}`} etiquetas={MESES} formato={formato}
      formatoEje={enPct ? (n) => `${Math.round(n * 100)} %` : undefined}
      series={res.filas.map((f) => ({ nombre: String(f.nombre), valores: MESES.map((_, i) => Number(f[`m${i + 1}`]) || 0) }))} />;
  }
  return (
    <div className="reportes__grafico">
      <div className="reportes__grafico-cab">
        <div><h3 className="card__title">{g.titulo} · {anio}</h3>
          <p className="card__sub">{codigo === 'G-16' ? 'Barras en rojo: meses con pérdida' : codigo === 'V-05' ? 'Cuántos reclamos hubo cada mes' : 'Toca una serie en la leyenda para ocultarla o mostrarla'}</p></div>
        {g.medidas.length > 1 && <div className="segmentado" role="group" aria-label="Qué mostrar">
          {g.medidas.map(([m, label]) => <button key={m} type="button" className={actual === m ? 'is-active' : ''} aria-pressed={actual === m} onClick={() => onMedida(m)}>{label}</button>)}
        </div>}
      </div>
      {cuerpo}
    </div>
  );
}

const GRUPOS: Record<string, string> = { E: 'Estadísticas', G: 'Gerencia', V: 'Ventas y cobranza', C: 'Caja y cuentas', A: 'Almacén', P: 'Producción', M: 'Maestros' };
// Qué filtros tiene sentido mostrar en cada reporte (el resto no los usa).
const CAMPOS: Record<string, CampoFiltro[]> = {
  'G-06': ['cliente', 'vendedor', 'canal', 'condicion', 'estadoPago'],
  'G-14': ['anio', 'vendedor'], 'G-15': ['anio', 'categoria', 'top', 'vendedor'], 'G-16': ['anio', 'categoria', 'vendedor'],
  'E-01': ['categoria', 'vendedor'], 'E-02': [], 'E-03': [], 'E-04': [], 'E-05': [],
  'G-17': ['sinFechas', 'categoria', 'vendedor'], 'G-18': ['sinFechas'], 'G-19': [], 'C-01': [], 'C-02': ['cuenta'], 'V-05': ['anio'],
  'G-08': [], 'G-09': ['categoria'], 'G-10': [], 'G-11': [], 'G-12': [], 'G-13': [], 'V-01': ['cliente'], 'V-02': ['cliente'], 'V-04': ['caja', 'usuario'], 'A-01': ['producto'], 'A-02': [], 'P-01': [], 'P-02': ['producto'], 'M-01': ['producto'],
};

const RESUMEN: Record<string, (r: Record<string, unknown>) => Array<[string, string]>> = {
  'G-06': (r) => [['Documentos', String(r.documentos)], ['Total vendido (con IGV)', money(r.total as number)], ['Utilidad bruta', money(r.utilidad as number)],
    ['Margen', pct(r.margen as number)], ['Por cobrar', String(r.porCobrar)], ['Ventas con margen negativo', String(r.ventasConMargenNegativo)]],
  // Flujo por medio de pago: totales por cada medio (Efectivo, Yape, Transferencia, Plin…) y el saldo del periodo.
  'V-04': (r) => [['Total ingresos', money(r.ingresos as number)], ['Total egresos', money(r.egresos as number)], ['Saldo del periodo', money(r.saldo as number)]],
  'E-01': (r) => [['Total ventas netas', money(r.total as number)], ['Clientes en la torta', String(r.partes)]],
  'E-02': (r) => [['Total recaudado', money(r.total as number)]],
  'E-03': (r) => [['Total producido', `${num(r.total as number)} unid.`]],
  'E-04': (r) => [['Pedidos entregados', num(r.total as number)]],
  'E-05': (r) => [['Total documentado (con IGV)', money(r.total as number)]],
  'G-19': (r) => [['Producción (S/)', money(r.produccion as number)], ['Ingresos', money(r.ingresos as number)], ['Egresos', money(r.costo as number)], ['Utilidad', money(r.utilidad as number)], ['Compras de insumos', money(r.compras as number)]],
  'C-01': (r) => [['Liquidaciones', String(r.liquidaciones)], ['Total cobrado', money(r.cobrado as number)], ['Diferencia de efectivo', money(r.diferencia as number)], ['Medio predominante', String(r.predominante)]],
  'C-02': (r) => [['Cuenta', String(r.cuenta)], ['Saldo inicial', money(r.saldoInicial as number)], ['Total ingresos (+)', money(r.ingresos as number)], ['Total egresos (−)', money(r.egresos as number)], ['Saldo final', money(r.saldoFinal as number)]],
  'V-05': (r) => [['Año', String(r.anio)], ['Total de reclamos', String(r.total)], ['Promedio mensual', (r.promedio as number).toFixed(2)], ['Mes con más reclamos', String(r.pico)], ['Mes con menos', String(r.valle)]],
  'G-16': (r) => [['Año', String(r.anio)], ['Ventas netas', money(r.ventas as number)], ['Costos totales', money(r.costo as number)], ['Utilidad bruta', money(r.utilidad as number)], ['Margen', pct(r.margen as number)]],
  'G-09': (r) => [['Margen de contribución', pct(r.margenContribucion as number)], ['Punto de equilibrio', money(r.puntoEquilibrio as number)], ['Estado', r.cubierto ? 'Cubierto' : 'Por debajo']],
  'G-10': (r) => [['Merma valorizada', money(r.mermaValorizada as number)], ['% de la producción', pct(r.pctProduccion as number)]],
  'G-11': (r) => [['Por cobrar', money(r.totalPorCobrar as number)], ['Vencido', money(r.vencido as number)], ['Días promedio de cobro', String(r.diasPromedioCobro)]],
  'G-12': (r) => [['Valor del inventario', money(r.valorTotal as number)], ['Ítems críticos', String(r.criticos)]],
  'G-13': (r) => [['Pedidos entregados a tiempo', pct(r.cumplimientoPedidos as number)]],
  'M-01': (r) => [['Producto', String(r.producto)], ['Versión de receta', String(r.version)], ['Margen', pct(r.margen as number)], ['Markup', pct(r.markup as number)]],
};

/** Catálogo de reportes del PDF (Tabla 4), calculados en vivo por el API. */
export function Reportes() {
  // null = cargando el catálogo (esqueleto).
  const [catalogoCargado, setCatalogo] = useState<Catalogo[] | null>(null);
  const catalogo = catalogoCargado ?? [];
  const [codigo, setCodigo] = useState<string>('');
  const [filtros, setFiltros] = useState<Filtros>(rango(30));
  const [res, setRes] = useState<Resultado | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [cargando, setCargando] = useState(false);

  const cargarCatalogo = () => {
    // ?r=A-02 abre un reporte concreto (enlaces desde Almacén, Panel…).
    const pedido = new URLSearchParams(window.location.search).get('r');
    api<Catalogo[]>('/reportes')
      .then((c) => { setCatalogo(c); setError(null); setCodigo((x) => x || (c.some((r) => r.codigo === pedido) ? pedido! : c[0]?.codigo) || ''); })
      .catch((e) => setError(e instanceof Error ? e.message : 'No se pudo cargar el catálogo.'));
  };
  useEffect(cargarCatalogo, []);

  const cargar = async () => {
    if (!codigo) return;
    if (codigo === 'M-01' && !filtros.producto) { setRes(null); setError('Elige un producto para ver su ficha de costo.'); return; }
    setCargando(true);
    try { setRes(await api<Resultado>(`/reportes/${codigo}${aQuery(filtros)}`)); setError(null); }
    catch (e) { setError(e instanceof Error ? e.message : 'No se pudo generar.'); }
    finally { setCargando(false); }
  };
  useEnVivo(cargar, [codigo, JSON.stringify(filtros)], 60);

  // Registro de ventas (G-06): con permiso, un clic abre la anulación (devuelve stock y cancela la deuda).
  const { rol } = useApp();
  const puedeAnular = codigo === 'G-06' && rol.permisos.includes('ventas.anular');
  const [anular, setAnular] = useState<{ codigo: string; motivo: string; error?: string; ocupado?: boolean } | null>(null);
  const confirmarAnulacion = async () => {
    if (!anular) return;
    setAnular({ ...anular, ocupado: true, error: undefined });
    try {
      await api(`/ventas/${anular.codigo}/anular`, { method: 'POST', body: { motivo: anular.motivo } });
      setAnular(null);
      void cargar();
    } catch (e) { setAnular({ ...anular, ocupado: false, error: e instanceof Error ? e.message : 'No se pudo anular.' }); }
  };

  const actual = catalogo.find((c) => c.codigo === codigo);
  const resumen = res?.resumen && RESUMEN[codigo]?.(res.resumen);
  const faltaProducto = codigo === 'M-01' && !filtros.producto;
  const reintentar = () => { setError(null); if (codigo) void cargar(); else cargarCatalogo(); };

  return (
    <>
      <Encabezado titulo="Reportes" descripcion="Calculados en vivo desde ventas, kárdex y el motor de costeo. Montos sin IGV."
        acciones={res && <>
          <Boton icono="download" onClick={() => exportarExcel(`${codigo}-${res.titulo}`, res.filas.map((f) => Object.fromEntries(res.columnas.map((c) => [c.label, f[c.key]]))))}>Excel</Boton>
          <Boton icono="report" onClick={exportarPdf}>PDF</Boton>
        </>} />

      <div className="reportes">
        <div className="pila">
          <Tarjeta>
            {/* Una sola fila: el reporte es un filtro más, junto a los suyos. */}
            <div className={`reportes__barra ${cargando ? 'is-cargando' : ''}`}>
              <SelectorReporte catalogo={catalogo} cargando={catalogoCargado === null && !error} codigo={codigo}
                onElegir={(c) => { if (c !== codigo) { setCodigo(c); setRes(null); } }} />
              <BarraFiltros valor={filtros} onChange={setFiltros} campos={CAMPOS[codigo] ?? ['categoria', 'producto', 'cliente', 'vendedor']} />
            </div>
            {resumen && <div className="resumen">{resumen.map(([k, v]) => <div key={k}><span>{k}</span><b>{v}</b></div>)}</div>}
          </Tarjeta>

          {/* Flujo por medio de pago: totales por cada medio (Efectivo, Yape, Transferencia, Plin…) antes del detalle. */}
          {res && !error && res.codigo === 'V-04' && codigo === 'V-04' && (
            <Tarjeta padding="none">
              <div className="card__head card__head--padded"><div><h3 className="card__title">Totales por medio de pago</h3><p className="card__sub">Ingresos (cobros), egresos (pagos y gastos) y saldo del periodo</p></div></div>
              <div className="table-wrap"><table className="table table--compacta">
                <thead><tr><th>Medio de pago</th><th className="t-right">Movimientos</th><th className="t-right">Ingresos</th><th className="t-right">Egresos</th><th className="t-right">Saldo</th></tr></thead>
                <tbody>{(res.resumen?.porMedio as Array<{ medio: string; movimientos: number; ingresos: number; egresos: number; saldo: number }> | undefined ?? []).map((m) => (
                  <tr key={m.medio}><td><strong>{m.medio}</strong></td><td className="t-right">{m.movimientos}</td><td className="t-right">{money(m.ingresos)}</td><td className="t-right">{money(m.egresos)}</td>
                    <td className={`t-right ${m.saldo < 0 ? 't-neg' : ''}`}><strong>{money(m.saldo)}</strong></td></tr>))}</tbody>
              </table></div>
            </Tarjeta>
          )}
          {res && !error && res.codigo === codigo && TORTAS[codigo] && res.filas.length > 0 && (
            <Tarjeta><GraficoTorta codigo={codigo} res={res} /></Tarjeta>
          )}
          {res && !error && res.codigo === codigo && GRAFICOS[codigo] && res.filas.length > 0 && (
            <Tarjeta><GraficoAnual codigo={codigo} res={res} medida={filtros.medida} onMedida={(medida) => setFiltros({ ...filtros, medida })} /></Tarjeta>
          )}
          <Tarjeta padding="none">
            {error ? (faltaProducto ? <Vacio titulo="Sin datos" detalle={error} icono="report" />
              : <Vacio titulo="No se pudo cargar" detalle={error} icono="report" onReintentar={reintentar} />)
              : catalogoCargado && !codigo ? <Vacio titulo="Sin reportes disponibles" detalle="Tu rol no tiene reportes asignados." icono="report" />
              : !res ? <TablaEsqueleto />
              : res.filas.length === 0 ? <Vacio titulo="Sin resultados" detalle="No hay movimientos con estos filtros." icono="report" />
                : <TablaReporte columnas={res.columnas} filas={res.filas} totales={!['C-02', 'G-17', 'G-18'].includes(codigo)}
                  onFila={puedeAnular ? (f) => setAnular({ codigo: String(f.codigo), motivo: '' }) : undefined} />}
          </Tarjeta>
          {res && !error && res.codigo === codigo && (() => {
            const t = res.resumen?.tabla as { titulo: string; columnas: ColRep[]; filas: Array<Record<string, unknown>> } | undefined;
            return t && t.filas.length > 0 && (
              <Tarjeta padding="none">
                <div className="card__head card__head--padded"><div><h3 className="card__title">{t.titulo}</h3></div></div>
                <TablaReporte columnas={t.columnas} filas={t.filas} />
              </Tarjeta>
            );
          })()}
        </div>
      </div>

      <Dialogo abierto={anular !== null} titulo={`Anular venta ${anular?.codigo ?? ''}`}
        descripcion="El stock vuelve al almacén y la deuda se cancela. Queda registrado en la auditoría y no se puede deshacer."
        onCerrar={() => setAnular(null)}
        acciones={<>
          <Boton onClick={() => setAnular(null)}>Cancelar</Boton>
          <Boton variant="primary" disabled={!anular || anular.motivo.trim().length < 5 || anular.ocupado} onClick={() => void confirmarAnulacion()}>
            {anular?.ocupado ? 'Anulando…' : 'Anular venta'}
          </Boton>
        </>}>
        <label className="field"><span className="field__label">Motivo</span>
          <input className="field__input" autoFocus maxLength={200} placeholder="Ej.: error de digitación" value={anular?.motivo ?? ''}
            onChange={(e) => anular && setAnular({ ...anular, motivo: e.target.value })} />
        </label>
        {anular?.error && <p className="form__error" role="alert">{anular.error}</p>}
      </Dialogo>
    </>
  );
}
