import { useEffect, useState } from 'react';
import { api } from '@/core/api';
import { useApp } from '@/core/app-state';
import { exportarExcel, imprimirSolo } from '@/core/exportar';
import { cant, money, num } from '@/core/format';
import { Dialogo } from '@/ui/Dialogo';
import { InputNumero } from '@/ui/InputNumero';
import { Boton, Encabezado, Insignia, PilaEsqueleto, Segmentado, Tarjeta, TarjetaTitulo, Vacio } from '@/ui/primitives';
import { useCatalogos } from '@/core/catalogos';

const aNumero = (x: string): number | '' => (x === '' ? '' : Number(x));

interface Cliente { id: string; nombre: string }
interface Fila { productoId: string; producto: string; porCliente: Record<string, number>; pedido: number }
interface InsumoHoja { insumoId: string; insumo: string; unidad: string; cantidad: number; stock: number; restante: number; minimo: number; costoUnitario?: number; costoTotal?: number; estado: 'NORMAL' | 'ALERTA' | 'FALTA' }
interface Abierta { fecha: string; turno?: string | null; turnoSugerido?: string | null; disponible?: string | null; atrasados?: Array<{ codigo: string; cliente?: string; fecha: string; entrega: string | null }>; fechas: string[]; clientes: Cliente[]; filas: Fila[]; insumos: InsumoHoja[]; sinReceta: string[] }
interface Hoja { codigo: string; fecha: string; estado: 'EN_PRODUCCION' | 'CERRADA'; cerradaEn: string | null; productos: number; unidades: number; detalle?: Array<{ producto: string; cantidad: number }>; turno?: string | null; turnoNombre?: string | null }
interface Resumen { op: string; productoId: string; producto: string; pedido: number; real: number | null; costo?: number | null; venta?: number | null; rentabilidad?: number | null; pctRentabilidad?: number | null }
interface Detalle extends Omit<Hoja, 'productos' | 'unidades'> { tolerancia: number; clientes: Cliente[]; filas: Fila[]; resumen: Resumen[];
  insumosUsados: Array<{ insumo: string; unidad: string; cantidad: number; costo?: number }>;
  insumosPorComprar: Array<{ insumo: string; unidad: string; stock: number; minimo: number; falta: number }> }

const dma = (x: string) => x.split('-').reverse().join('/');
const TONO = { NORMAL: 'ok', ALERTA: 'warn', FALTA: 'danger' } as const;

/** id y titulo: lo que se imprime con el botón PDF (el título solo aparece en el papel). */
function Matriz({ id, titulo, clientes, filas, reales }: { id: string; titulo: string; clientes: Cliente[]; filas: Fila[]; reales?: Record<string, number | null> }) {
  return (
    <div id={id}><h3 className="solo-impresion">{titulo}</h3><div className="table-wrap"><table className="table table--compacta">
      <thead><tr><th>Pedido</th>{clientes.map((c) => <th key={c.id} className="t-right">{c.nombre}</th>)}<th className="t-right">Pedido sistema</th>{reales && <th className="t-right">Producción real</th>}</tr></thead>
      <tbody>{filas.map((f) => (
        <tr key={f.productoId}><td><strong>{f.producto}</strong></td>
          {clientes.map((c) => <td key={c.id} className="t-right">{f.porCliente[c.id] ? num(f.porCliente[c.id]) : ''}</td>)}
          <td className="t-right"><strong>{num(f.pedido)}</strong></td>
          {reales && <td className="t-right">{reales[f.productoId] ?? '—'}</td>}</tr>
      ))}</tbody>
    </table></div></div>
  );
}

/** Excel de la hoja: una columna por cliente, igual que en pantalla. */
const aExcel = (nombre: string, clientes: Cliente[], filas: Fila[]) => exportarExcel(nombre, filas.map((f) => ({
  Pedido: f.producto, ...Object.fromEntries(clientes.map((c) => [c.nombre, f.porCliente[c.id] ?? ''])), 'Pedido sistema': f.pedido })));

/** Hoja de producción: pedidos confirmados por cliente, kárdex de insumos, cierre de pedidos y de producción, e historial con rentabilidad. */
export function HojaProduccion() {
  const { puede, refrescarDatos } = useApp();
  const [vista, setVista] = useState<'hoja' | 'pendientes' | 'historial'>('hoja');
  // Informe QA/UX: pedidos confirmados que no entran a la hoja de hoy por su turno de entrega.
  const [pendientes, setPendientes] = useState<Array<{ codigo: string; cliente?: string; fecha: string; turnoNombre: string | null; entrega: string | null; produce: string; atrasado?: boolean; faltoLote?: string | null; items: Array<{ producto: string; cantidad: number }> }>>([]);
  const [fecha, setFecha] = useState<string | undefined>();
  // Pedidos que no se pudieron producir en su turno: entran a la hoja actual salvo que se desmarquen.
  const [conAtrasados, setConAtrasados] = useState(true);
  const [hoja, setHoja] = useState<Abierta | null>(null);
  const [hojas, setHojas] = useState<Hoja[]>([]);
  const [det, setDet] = useState<Detalle | null>(null);
  const [reales, setReales] = useState<Record<string, string>>({});
  const [aviso, setAviso] = useState<{ tono: 'ok' | 'danger'; texto: string } | null>(null);
  const [cargaError, setCargaError] = useState<string | null>(null);
  const [ocupado, setOcupado] = useState(false);
  // Diferencia grande entre lo solicitado y lo producido: se graba solo tras confirmarla.
  const [confirmado, setConfirmado] = useState(false);
  // Turno de la producción (Maestros → Tablas auxiliares → Turnos de producción) y filtro del historial por turno.
  const { turnosProduccion } = useCatalogos();
  const [turno, setTurno] = useState('');
  const [filtroTurno, setFiltroTurno] = useState('');
  // Informe QA #02, caso 06: sin elegir, la hoja abre en el turno que toca (tras cerrar el día pasa a la noche) y con su fecha.
  useEffect(() => { if (!turno && hoja?.turno) setTurno(hoja.turno); }, [hoja, turno]);
  // El turno elegido va en el título de la hoja impresa y en el nombre del archivo (quien cierra pedidos es quien lo elige).
  // Informe QA/UX: el turno filtra la hoja (noche → entrega en la mañana, día → en la tarde).
  const turnoNombre = turnosProduccion.find((t) => t.codigo === turno)?.nombre.toLowerCase();
  const archivoHoja = (f: string) => `hoja-produccion-${f}${turnoNombre ? `-turno-${turno.toLowerCase()}` : ''}`;

  const cargar = () => Promise.all([
    api<Abierta>(`/produccion/hoja?${[fecha && `fecha=${fecha}`, turno && `turno=${turno}`, !conAtrasados && 'atrasados=0'].filter(Boolean).join('&')}`).then(setHoja),
    api<typeof pendientes>('/produccion/pendientes').then(setPendientes),
    api<Hoja[]>(`/produccion/hojas${filtroTurno ? `?turno=${filtroTurno}` : ''}`).then(setHojas),
  ]).then(() => setCargaError(null)).catch((e) => setCargaError(e.message));
  // Los pedidos entran mientras el maestro mira la hoja.
  useEffect(() => { void cargar(); const t = setInterval(() => void cargar(), 20_000); return () => clearInterval(t); }, [fecha, filtroTurno, turno, conAtrasados]);

  const abrir = async (codigo: string) => {
    const d = await api<Detalle>(`/produccion/hojas/${encodeURIComponent(codigo)}`);
    setDet(d); setConfirmado(false);
    setReales(Object.fromEntries(d.resumen.map((r) => [r.productoId, String(r.real ?? r.pedido)])));
  };
  const accion = async (fn: () => Promise<string>) => {
    setOcupado(true); setAviso(null);
    try { const t = await fn(); await Promise.all([cargar(), refrescarDatos()]); setAviso({ tono: 'ok', texto: t }); }
    catch (e) { setAviso({ tono: 'danger', texto: e instanceof Error ? e.message : 'No se pudo completar.' }); }
    finally { setOcupado(false); }
  };
  const cerrarPedidos = () => accion(async () => {
    const r = await api<{ codigo: string }>('/produccion/hoja/cerrar-pedidos', { method: 'POST', body: { fecha: hoja!.fecha, ...(turno ? { turno } : {}), atrasados: conAtrasados } });
    setTurno(''); setFecha(''); setConAtrasados(true);
    return `${r.codigo}${turno ? ` (turno ${turnosProduccion.find((t) => t.codigo === turno)?.nombre.toLowerCase() ?? turno})` : ''}: pedidos en producción. Al terminar, indica la producción real.`;
  });
  const cerrarProduccion = () => accion(async () => {
    const r = await api<{ listos: number; sinStock: string[] }>(`/produccion/hojas/${encodeURIComponent(det!.codigo)}/cerrar`, { method: 'POST',
      body: { lineas: det!.resumen.map((x) => ({ productoId: x.productoId, real: Number(reales[x.productoId]) || 0 })), confirmar: confirmado } });
    const c = det!.codigo;
    await abrir(c);
    setTurno(''); setFecha('');
    return `${c} grabada: los panes entraron al almacén y se descargaron los insumos · ${r.listos} pedido(s) listo(s) para despacho${r.sinStock.length ? ` · no alcanzó para ${r.sinStock.join(', ')}: vuelve a Pedidos pendientes y entra en la siguiente hoja` : ''}.`;
  });

  const enCurso = hojas.filter((h) => h.estado === 'EN_PRODUCCION');
  const faltaInsumo = hoja?.insumos.some((i) => i.estado === 'FALTA');
  const conCosto = hoja?.insumos.some((i) => i.costoTotal !== undefined) ?? false;
  const producido = (id: string) => Number(reales[id]) || 0;
  const fuera = det?.estado === 'EN_PRODUCCION' && det.tolerancia > 0 ? det.resumen.filter((r) => r.pedido > 0 && Math.abs(producido(r.productoId) - r.pedido) / r.pedido > det.tolerancia) : [];
  const fijar = (id: string, v: string) => { setConfirmado(false); setReales({ ...reales, [id]: v }); };

  return (
    <>
      <Encabezado titulo="Hoja de producción" descripcion="Los pedidos confirmados llenan la hoja · al cerrar la producción, los panes entran al almacén y se descargan los insumos"
        acciones={<Segmentado valor={vista} onChange={setVista} opciones={[{ id: 'hoja', etiqueta: 'Hoja' }, { id: 'pendientes', etiqueta: `Pedidos pendientes${pendientes.length ? ` (${pendientes.length})` : ''}` }, { id: 'historial', etiqueta: 'Producciones' }]} />} />
      {aviso && <div className={`aviso aviso--${aviso.tono}`} role="status"><span className="aviso__icono">{aviso.tono === 'ok' ? '✓' : '!'}</span><div><p>{aviso.texto}</p></div></div>}
      {cargaError && <Tarjeta><Vacio titulo="No se pudo cargar" detalle={cargaError} onReintentar={() => void cargar()} /></Tarjeta>}

      {vista === 'hoja' && !cargaError && (hoja === null ? <Tarjeta><PilaEsqueleto lineas={5} /></Tarjeta> : <>
        {enCurso.length > 0 && (
          <Tarjeta>
            <TarjetaTitulo titulo="En producción" subtitulo="Indica lo producido para cerrar" />
            <div className="fila-acciones">{enCurso.map((h) => <Boton key={h.codigo} variant="primary" onClick={() => void abrir(h.codigo)}>{h.codigo} · {dma(h.fecha)}{h.turnoNombre ? ` · ${h.turnoNombre.toLowerCase()}` : ''}</Boton>)}</div>
          </Tarjeta>
        )}
        <Tarjeta padding="none">
          <div className="card__head card__head--padded">
            {/* Informe del ing (05/12/2026): se dice qué día se produce (hoy) y cuándo se entrega; la noche produce hoy lo de mañana. */}
            {(() => {
              const t = turnosProduccion.find((x) => x.codigo === (hoja.turno ?? turno));
              const prod = t?.diaAnterior ? new Date(Date.parse(`${hoja.fecha}T12:00:00Z`) - 86_400_000).toISOString().slice(0, 10) : hoja.fecha;
              const hoyIso = new Date(Date.now() - 5 * 3_600_000).toISOString().slice(0, 10);
              return <TarjetaTitulo titulo={`Producción ${prod === hoyIso ? 'de hoy ' : 'del '}${dma(prod)}${t ? ` · turno ${t.nombre.toLowerCase()}` : ''}`}
                subtitulo={`Entrega ${dma(hoja.fecha)}${t?.entrega ? ` en la ${t.entrega.toLowerCase()}` : ''} · el código de lote se asigna al cerrar los pedidos`} />;
            })()}
            <div className="fila-acciones">
              <input className="field__input" type="date" aria-label="Fecha de entrega" value={hoja.fecha} onChange={(e) => setFecha(e.target.value)} />
              <Boton icono="download" disabled={!hoja.filas.length} onClick={() => aExcel(archivoHoja(hoja.fecha), hoja.clientes, hoja.filas)}>Excel</Boton>
              <Boton icono="report" disabled={!hoja.filas.length} onClick={() => imprimirSolo('hoja-abierta', archivoHoja(hoja.fecha))}>PDF</Boton>
              {turnosProduccion.length > 0 && <select className="field__input" aria-label="Turno" value={turno} onChange={(e) => { setTurno(e.target.value); setFecha(''); }}>
                {turnosProduccion.map((t) => <option key={t.codigo} value={t.codigo}>Turno {t.nombre.toLowerCase()}{t.entrega ? ` · entrega ${t.entrega.toLowerCase()}` : ''}</option>)}</select>}
              {puede('produccion.planificar') && <Boton variant="primary" disabled={ocupado || !hoja.filas.length || hoja.sinReceta.length > 0 || !!hoja.disponible} title={hoja.disponible ?? undefined} onClick={() => void cerrarPedidos()}>Cerrar pedidos</Boton>}
            </div>
          </div>
          {(hoja.atrasados?.length ?? 0) > 0 && (
            <div className="aviso aviso--warn" style={{ margin: '0 16px 12px' }}><span className="aviso__icono">!</span><div>
              <label><input type="checkbox" checked={conAtrasados} disabled={ocupado} onChange={(e) => setConAtrasados(e.target.checked)} /> <b>Incluir pedidos atrasados ({hoja.atrasados!.length})</b></label>
              <p>No se produjeron en su turno: {hoja.atrasados!.map((a) => `${a.codigo}${a.cliente ? ` ${a.cliente}` : ''} (${dma(a.fecha)}${a.entrega ? ` ${a.entrega.toLowerCase()}` : ''})`).join(', ')}. Al cerrar, pasan a la entrega de esta hoja.</p>
            </div></div>
          )}
          {hoja.filas.length ? <Matriz id="hoja-abierta" titulo={`Hoja de producción · entrega ${dma(hoja.fecha)}${turnoNombre ? ` · turno ${turnoNombre}` : ''}`} clientes={hoja.clientes} filas={hoja.filas} /> : <Vacio titulo="Sin pedidos confirmados para esta fecha" icono="clipboard" />}
        </Tarjeta>
        {hoja.disponible && <div className="aviso aviso--warn" role="status"><span className="aviso__icono">!</span><div><p>{hoja.disponible}</p></div></div>}
        {hoja.sinReceta.length > 0 && <div className="aviso aviso--danger" role="alert"><span className="aviso__icono">!</span><div><p>Sin receta vigente: {hoja.sinReceta.join(', ')}. Créala en Recetas para poder cerrar los pedidos.</p></div></div>}
        {hoja.insumos.length > 0 && (
          <Tarjeta padding="none">
            <div className="card__head card__head--padded"><TarjetaTitulo titulo="Kárdex de insumos" subtitulo={faltaInsumo ? 'Hay insumos que no alcanzan: al cerrar la producción se exige el stock' : 'Acumulado de lo pedido; se descarga al cerrar la producción'} /></div>
            <div className="table-wrap"><table className="table table--compacta">
              <thead><tr><th>Insumo</th><th className="t-right">Consumo</th>{conCosto && <th className="t-right">Costo unitario</th>}{conCosto && <th className="t-right">Costo total</th>}<th className="t-right">Stock actual</th><th className="t-right">Saldo después de producir</th><th className="t-right">Estado</th></tr></thead>
              <tbody>{hoja.insumos.map((i) => <tr key={i.insumoId}><td>{i.insumo}</td><td className="t-right">{cant(i.cantidad)} {i.unidad.toLowerCase()}</td>
                {conCosto && <td className="t-right t-muted">{money(i.costoUnitario ?? 0)}</td>}{conCosto && <td className="t-right">{money(i.costoTotal ?? 0)}</td>}
                <td className="t-right">{cant(i.stock)} {i.unidad.toLowerCase()}</td><td className={`t-right ${i.restante < 0 ? 't-neg' : ''}`}>{cant(i.restante)} {i.unidad.toLowerCase()}</td>
                <td className="t-right"><Insignia tono={TONO[i.estado]} punto>{i.estado === 'NORMAL' ? 'Normal' : i.estado === 'ALERTA' ? 'Alerta' : 'Falta'}</Insignia></td></tr>)}</tbody>
              {conCosto && <tfoot><tr><td><strong>Total</strong></td><td /><td /><td className="t-right"><strong>{money(hoja.insumos.reduce((a, i) => a + (i.costoTotal ?? 0), 0))}</strong></td><td /><td /><td /></tr></tfoot>}
            </table></div>
          </Tarjeta>
        )}
      </>)}

      {vista === 'pendientes' && !cargaError && (
        <Tarjeta padding="none">
          <div className="card__head card__head--padded"><TarjetaTitulo titulo="Pedidos pendientes" subtitulo="Confirmados que aún no están en un lote. Los atrasados no se produjeron en su turno y entran en la hoja actual" /></div>
          {pendientes.length === 0 ? <Vacio titulo="No hay pedidos pendientes" icono="clipboard" /> : (
            <div className="table-wrap"><table className="table">
              <thead><tr><th>Se produce</th><th>Turno</th><th>Pedido</th>{pendientes.some((p) => p.cliente) && <th>Cliente</th>}<th>Entrega</th><th>Productos</th></tr></thead>
              <tbody>{pendientes.map((p) => <tr key={p.codigo}><td>{dma(p.produce)}{p.atrasado && <> <Insignia tono="danger" punto>Atrasado</Insignia></>}{p.faltoLote && <div><Insignia tono="warn">Faltó producción · {p.faltoLote}</Insignia></div>}</td><td>{p.turnoNombre ?? '—'}</td><td><strong>{p.codigo}</strong></td>{pendientes.some((x) => x.cliente) && <td>{p.cliente}</td>}
                <td>{dma(p.fecha)}{p.entrega ? ` · ${p.entrega.toLowerCase()}` : ''}</td><td className="t-muted">{p.items.map((i) => `${num(i.cantidad)} ${i.producto}`).join(', ')}</td></tr>)}</tbody>
            </table></div>
          )}
        </Tarjeta>
      )}

      {vista === 'historial' && !cargaError && (
        <Tarjeta padding="none">
          {turnosProduccion.length > 0 && <div className="toolbar"><div className="chips">
            <button className={`chipfilter ${filtroTurno === '' ? 'is-active' : ''}`} onClick={() => setFiltroTurno('')}>Todos los turnos</button>
            {turnosProduccion.map((t) => <button key={t.codigo} className={`chipfilter ${filtroTurno === t.codigo ? 'is-active' : ''}`} onClick={() => setFiltroTurno(t.codigo)}>{t.nombre}</button>)}
            <Boton icono="download" size="sm" disabled={!hojas.length} onClick={() => exportarExcel(`producciones${filtroTurno ? `-${filtroTurno.toLowerCase()}` : ''}`, hojas.map((h) => ({ Lote: h.codigo, Fecha: h.fecha, Turno: h.turnoNombre ?? '', Productos: h.productos, Detalle: (h.detalle ?? []).map((d) => `${d.producto} ${d.cantidad}`).join(' · '), Unidades: h.unidades, Estado: h.estado === 'CERRADA' ? 'Cerrada' : 'En producción' })))}>Excel</Boton>
          </div></div>}
          {hojas.length === 0 ? <Vacio titulo="Aún no hay producciones" icono="clipboard" /> : (
            <div className="table-wrap"><table className="table">
              <thead><tr><th>Lote</th><th>Fecha</th><th>Turno</th><th>Productos</th><th className="t-right">Unidades</th><th className="t-right">Estado</th><th /></tr></thead>
              <tbody>{hojas.map((h) => <tr key={h.codigo}><td><strong>{h.codigo}</strong></td><td>{dma(h.fecha)}</td><td>{h.turnoNombre ?? '—'}</td><td><b>{h.productos}</b>{h.detalle?.length ? <div className="t-muted">{h.detalle.map((d) => `${d.producto} ${num(d.cantidad)}`).join(' · ')}</div> : null}</td><td className="t-right">{num(h.unidades)}</td>
                <td className="t-right"><Insignia tono={h.estado === 'CERRADA' ? 'ok' : 'warn'} punto>{h.estado === 'CERRADA' ? 'Cerrada' : 'En producción'}</Insignia></td>
                <td className="t-right"><Boton onClick={() => void abrir(h.codigo)}>Ver</Boton></td></tr>)}</tbody>
            </table></div>
          )}
        </Tarjeta>
      )}

      <Dialogo abierto={det !== null} titulo={`Hoja ${det?.codigo ?? ''} - Tanta`} descripcion={det ? `Entrega ${dma(det.fecha)}${det.turnoNombre ? ` · turno ${det.turnoNombre.toLowerCase()}` : ''} · ${det.estado === 'CERRADA' ? 'cerrada' : 'en producción'}` : ''} onCerrar={() => setDet(null)}
        acciones={<>
          <Boton icono="download" onClick={() => det && aExcel(`hoja-${det.codigo.replace(' ', '-')}`, det.clientes, det.filas)}>Excel</Boton>
          <Boton icono="report" onClick={() => det && imprimirSolo('hoja-detalle', `hoja-${det.codigo.replace(' ', '-')}`)}>PDF</Boton>
          {det?.estado === 'EN_PRODUCCION' && puede('produccion.ejecutar') && <Boton variant="primary" disabled={ocupado} onClick={() => (fuera.length && !confirmado ? setConfirmado(true) : void cerrarProduccion())}>{ocupado ? 'Grabando…' : fuera.length && confirmado ? 'Sí, grabar así' : 'Grabar producción'}</Boton>}
        </>}>
        {det && <>
          <Matriz id="hoja-detalle" titulo={`Hoja ${det.codigo} · entrega ${dma(det.fecha)}${det.turnoNombre ? ` · turno ${det.turnoNombre.toLowerCase()}` : ''}`} clientes={det.clientes} filas={det.filas} reales={Object.fromEntries(det.resumen.map((r) => [r.productoId, r.real]))} />
          {det.estado === 'EN_PRODUCCION' && (
            <>
              <h4 className="hoja__titulo">Resumen de lo producido</h4>
              <div className="table-wrap"><table className="table table--compacta">
                <thead><tr><th>Producto</th><th className="t-right">Solicitado</th><th className="t-right">Producido</th></tr></thead>
                <tbody>{det.resumen.map((r) => (
                  <tr key={r.productoId}><td><strong>{r.producto}</strong></td><td className="t-right">{num(r.pedido)}</td>
                    <td className={`t-right ${fuera.includes(r) ? 't-neg' : ''}`}><InputNumero className="field__input hoja__celda" aria-label={`${r.producto}: producido`} valor={aNumero(reales[r.productoId] ?? '')} onValor={(n) => fijar(r.productoId, String(n))} /></td></tr>))}</tbody>
              </table></div>
              {fuera.length > 0 && <div className="aviso aviso--danger" role="alert"><span className="aviso__icono">!</span><div><p>
                {fuera.map((r) => `${r.producto}: solicitado ${num(r.pedido)}, producido ${num(producido(r.productoId))}`).join(' · ')}. {confirmado ? 'Si la cantidad es correcta, pulsa «Sí, grabar así».' : 'Revisa la cantidad antes de grabar.'}</p></div></div>}
              <p className="dialogo__nota">Lo producido es lo que entra al almacén de productos (si se hizo más de lo solicitado, entra todo).</p>
            </>
          )}
          {det.estado === 'CERRADA' && puede('costos.ver') && (<>
            <h4 className="hoja__titulo">Resumen de la producción</h4>
            <div className="table-wrap"><table className="table table--compacta">
              <thead><tr><th>Pedido</th><th className="t-right">Producción real</th><th className="t-right">Costo s/IGV</th><th className="t-right">Venta s/IGV</th><th className="t-right">Rentabilidad</th><th className="t-right">% rentabilidad</th></tr></thead>
              <tbody>{det.resumen.map((r) => <tr key={r.op}><td>{r.producto}</td><td className="t-right">{num(r.real ?? 0)}</td><td className="t-right">{money(r.costo ?? 0)}</td><td className="t-right">{money(r.venta ?? 0)}</td>
                <td className="t-right">{money(r.rentabilidad ?? 0)}</td><td className="t-right">{(r.pctRentabilidad ?? 0).toFixed(2)}</td></tr>)}</tbody>
            </table></div>
          </>)}
          {det.insumosUsados.length > 0 && (<>
            <h4 className="hoja__titulo">Insumos utilizados</h4>
            <div className="table-wrap"><table className="table table--compacta"><tbody>
              {det.insumosUsados.map((i) => <tr key={i.insumo}><td>{i.insumo}</td><td className="t-right">{cant(i.cantidad)} {i.unidad.toLowerCase()}</td>{i.costo !== undefined && <td className="t-right">{money(i.costo)}</td>}</tr>)}
            </tbody></table></div>
          </>)}
          {det.estado === 'CERRADA' && (det.insumosPorComprar.length ? (<>
            <h4 className="hoja__titulo">Insumos por comprar (bajo el mínimo)</h4>
            <div className="table-wrap"><table className="table table--compacta">
              <thead><tr><th>Insumo</th><th className="t-right">Stock</th><th className="t-right">Mínimo</th><th className="t-right">Falta</th></tr></thead>
              <tbody>{det.insumosPorComprar.map((i) => <tr key={i.insumo}><td>{i.insumo}</td><td className="t-right">{cant(i.stock)}</td><td className="t-right">{cant(i.minimo)}</td><td className="t-right t-neg">{cant(i.falta)} {i.unidad.toLowerCase()}</td></tr>)}</tbody>
            </table></div>
          </>) : <p className="dialogo__nota">Ningún insumo está bajo su stock mínimo.</p>)}
        </>}
      </Dialogo>
    </>
  );
}
