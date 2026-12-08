import { useEffect, useState } from 'react';
import { api } from '@/core/api';
import { money } from '@/core/format';
import { Boton, Encabezado, Insignia, Kpi, PilaEsqueleto, Tarjeta, TablaEsqueleto, Vacio } from '@/ui/primitives';
import { DialogoLiquidacion } from '@/ui/Liquidacion';
import { useMediosCobro } from './LineasPago';

interface Apertura {
  codigo: string; estado: 'ABIERTA' | 'CERRADA'; montoInicial: number; cobrado: number; pagado: number; saldo: number; abiertaEn: string; abiertaPor: string;
  cerradaEn: string | null; cerradaPor: string | null; montoContado: number | null; observacion: string | null;
  /** Movimientos: INGRESO = cobro en tienda (proveedor = cliente); EGRESO = pago a proveedor o gasto; EGRESO_CUENTA = gasto por Yape u otro medio: no sale del cajón. */
  pagos: Array<{ tipo: 'INGRESO' | 'EGRESO' | 'EGRESO_CUENTA'; codigo: string; compra: string | null; proveedor: string; monto: number; fecha: string; estado: string; medio: string }>;
  /** Yape, transferencias… de la misma persona con la caja abierta: no entran al cajón; pasan a su cuenta al cerrar la caja. */
  otros?: Array<{ codigo: string; cliente: string; medio: string; monto: number; pendiente: boolean }>;
}
const fecha = (x: string) => new Date(x).toLocaleString('es-PE', { dateStyle: 'short', timeStyle: 'short' });

/**
 * Caja chica de tienda (informe del ing, 01/12/2026): se abre con un fondo de caja grande (puede ser 0), recibe el efectivo
 * que cobra en tienda quien la abrió, paga los gastos menores y al cerrarla lo contado pasa a caja grande. El cierre se imprime
 * con firma del responsable. Yape, transferencias y demás no entran al cajón, pero se cierran con ella: pasan a su cuenta.
 */
export function CajaChica() {
  const [datos, setDatos] = useState<{ abierta: Apertura | null; abiertas: Apertura[]; historial: Apertura[] } | null>(null);
  const [monto, setMonto] = useState('');
  const [contado, setContado] = useState('');
  const [obs, setObs] = useState('');
  const [aviso, setAviso] = useState<{ tono: 'ok' | 'danger'; texto: string } | null>(null);
  const [cargaError, setCargaError] = useState<string | null>(null);
  const cargar = () => api<{ abierta: Apertura | null; abiertas: Apertura[]; historial: Apertura[] }>('/cajas/chica').then((d) => { setDatos(d); setCargaError(null); }).catch((e) => setCargaError(e.message));
  useEffect(() => { void cargar(); }, []);
  const accion = async (fn: () => Promise<string>) => {
    try { setAviso({ tono: 'ok', texto: await fn() }); await cargar(); } catch (e) { setAviso({ tono: 'danger', texto: e instanceof Error ? e.message : 'No se pudo completar.' }); }
  };
  const a = datos?.abierta;
  const [liq, setLiq] = useState<Apertura | null>(null);
  const { nombre: nombreMedio } = useMediosCobro();
  const vigentes = (x: Apertura, t: 'INGRESO' | 'EGRESO' | 'EGRESO_CUENTA') => x.pagos.filter((p) => p.tipo === t && p.estado === 'VIGENTE');

  // Lo que se cerrará junto con el efectivo, por medio de pago.
  const porCerrar = Object.entries((a?.otros ?? []).filter((o) => o.pendiente).reduce<Record<string, number>>((m, o) => ({ ...m, [o.medio]: (m[o.medio] ?? 0) + o.monto }), {}));
  const enTexto = (l: Array<[string, number]>) => l.map(([m, x]) => `${nombreMedio(m).toLowerCase()} ${money(x)}`).join(' · ');

  return (
    <>
      <Encabezado titulo="Caja chica" descripcion="Caja de tienda: el efectivo que cobras entra aquí, de aquí salen los gastos menores y, al cerrarla, se cierra todo: lo contado y lo cobrado por Yape y otros medios pasan a caja grande." />
      {liq && <DialogoLiquidacion abierto titulo="Liquidación de caja chica" archivo={`liquidacion-${liq.codigo.toLowerCase()}`} onCerrar={() => setLiq(null)}
        datos={[['Caja', liq.codigo], ['Responsable', liq.abiertaPor], ['Abierta', fecha(liq.abiertaEn)], ['Cerrada', liq.cerradaEn ? `${fecha(liq.cerradaEn)} · ${liq.cerradaPor}` : 'Abierta (vista previa)']]}
        secciones={[
          { titulo: 'Ingresos: cobros en tienda', filas: vigentes(liq, 'INGRESO').map((p) => [`${p.codigo} · ${p.proveedor}`, p.monto]), total: 'Total cobrado' },
          { titulo: 'Egresos: gastos y pagos', filas: vigentes(liq, 'EGRESO').map((p) => [`${p.codigo} · ${p.proveedor}${p.compra ? ` (${p.compra})` : ''}`, p.monto]), total: 'Total egresos' },
          ...(vigentes(liq, 'EGRESO_CUENTA').length ? [{ titulo: 'Gastos pagados por Yape y otros medios (no salen del efectivo)', filas: vigentes(liq, 'EGRESO_CUENTA').map((p) => [`${p.codigo} · ${p.proveedor} · ${nombreMedio(p.medio)}`, p.monto] as [string, number]), total: 'Total por otros medios' }] : []),
          ...(liq.otros?.length ? [{ titulo: 'Yape y otros medios (pasan a su cuenta al cerrar la caja)', filas: liq.otros.map((o) => [`${o.codigo} · ${o.cliente} · ${nombreMedio(o.medio)}`, o.monto] as [string, number]), total: 'Total otros medios' }] : []),
        ]}
        resumen={[['Fondo inicial', liq.montoInicial], ['(+) Cobros en tienda', liq.cobrado], ['(−) Gastos y pagos', liq.pagado], ['Saldo esperado', liq.saldo, true],
          ...(liq.montoContado === null ? [] : [['Efectivo contado (pasa a caja grande)', liq.montoContado] as [string, number], ['Diferencia', liq.montoContado - liq.saldo, true] as [string, number, boolean]])]}
        nota={liq.observacion} firmas={[`Responsable: ${liq.abiertaPor}`, 'Recibido por (caja grande)']} />}
      {aviso && <div className={`aviso aviso--${aviso.tono}`} role="status"><span className="aviso__icono">{aviso.tono === 'ok' ? '✓' : '!'}</span><div><p>{aviso.texto}</p></div></div>}
      {datos === null && !cargaError && <Tarjeta><PilaEsqueleto lineas={3} /></Tarjeta>}
      {a ? (<>
        <div className="grid grid--auto">
          <Kpi label="Disponible" valor={money(a.saldo)} nota={`${a.codigo} · abierta por ${a.abiertaPor}`} icono="wallet" />
          <Kpi label="Fondo inicial" valor={money(a.montoInicial)} nota={fecha(a.abiertaEn)} icono="clock" />
          <Kpi label="Cobrado en tienda" valor={money(a.cobrado)} nota={`${vigentes(a, 'INGRESO').length} cobro(s) en efectivo`} icono="wallet" />
          <Kpi label="Gastos y pagos" valor={money(a.pagado)} nota={`${vigentes(a, 'EGRESO').length} movimiento(s)`} icono="chart" />
        </div>
        {a.pagos.length > 0 && <Tarjeta padding="none">
          <div className="card__head card__head--padded"><div><h3 className="card__title">Movimientos de {a.codigo}</h3><p className="card__sub">Cobros en tienda (entran) y gastos o pagos (salen)</p></div>
            <Boton icono="report" onClick={() => setLiq(a)}>Liquidación</Boton></div>
          <div className="table-wrap"><table className="table table--compacta">
            <thead><tr><th>Fecha</th><th>Documento</th><th>Detalle</th><th className="t-right">Entra</th><th className="t-right">Sale</th></tr></thead>
            <tbody>{a.pagos.map((p, i) => <tr key={i} className={p.estado !== 'VIGENTE' ? 't-muted' : ''}><td>{fecha(p.fecha)}</td><td>{p.codigo}{p.estado !== 'VIGENTE' && ' (anulado)'}</td><td>{p.proveedor}{p.compra ? ` · ${p.compra}` : ''}{p.tipo === 'EGRESO_CUENTA' && <div className="t-muted">{money(p.monto)} por {nombreMedio(p.medio).toLowerCase()}: no sale del efectivo</div>}</td>
              <td className="t-right">{p.tipo === 'INGRESO' ? money(p.monto) : ''}</td><td className="t-right">{p.tipo === 'EGRESO' ? money(p.monto) : ''}</td></tr>)}</tbody>
          </table></div>
        </Tarjeta>}
        <Tarjeta>
          <h3 className="card__title">Cerrar caja</h3>
          <p className="t-muted">Cuenta solo el efectivo. Al cerrar, el efectivo y lo cobrado por Yape y otros medios pasan juntos a la caja grande, y se imprime la liquidación para firmar.</p>
          {porCerrar.length > 0 && <p className="dialogo__nota">También se cierra: <b>{enTexto(porCerrar)}</b></p>}
          <div className="form form--2col">
            <label className="field"><span className="field__label">Efectivo contado (S/)</span>
              <input className="field__input" type="number" min="0" step="0.01" value={contado} onChange={(e) => setContado(e.target.value)} /></label>
            <label className="field"><span className="field__label">Observación</span>
              <input className="field__input" maxLength={200} value={obs} onChange={(e) => setObs(e.target.value)} /></label>
          </div>
          {contado !== '' && <p className="dialogo__nota">Esperado {money(a.saldo)} · diferencia {money(Number(contado) - a.saldo)}</p>}
          <div className="form__acciones"><Boton variant="primary" disabled={contado === '' || Number(contado) < 0} onClick={() => void accion(async () => {
            const r = await api<{ diferencia: number; otrosMedios: { porMedio: Record<string, number>; total: number }; quedaPorRendir: number }>(`/cajas/chica/${a.codigo}/cerrar`, { method: 'POST', body: { montoContado: Number(contado), observacion: obs } });
            setContado(''); setObs('');
            // Al cerrar se abre la liquidación para imprimir y firmar.
            const d = await api<{ historial: Apertura[] }>('/cajas/chica');
            setLiq(d.historial.find((x) => x.codigo === a.codigo) ?? null);
            return `Caja ${a.codigo} cerrada${r.diferencia ? ` con una diferencia de ${money(r.diferencia)}` : ' sin diferencias'}: efectivo ${money(Number(contado))}${r.otrosMedios.total ? ` · ${enTexto(Object.entries(r.otrosMedios.porMedio))}` : ''} en caja grande.${r.quedaPorRendir > 0.009 ? ` Quedan ${money(r.quedaPorRendir)} por rendir en Cobranza (cobrados fuera de esta caja).` : ''}`;
          })}>Cerrar caja</Boton></div>
        </Tarjeta>
      </>) : datos && (
        <Tarjeta>
          <h3 className="card__title">Abrir caja chica</h3>
          <p className="t-muted">No tienes una caja abierta. El fondo sale del efectivo de la caja grande; puede ser 0. Mientras esté abierta, el efectivo que cobres entra a ella.</p>
          <div className="form form--2col">
            <label className="field"><span className="field__label">Fondo inicial (S/)</span>
              <input className="field__input" type="number" min="0" step="0.01" value={monto} onChange={(e) => setMonto(e.target.value)} /></label>
          </div>
          <div className="form__acciones"><Boton variant="primary" disabled={monto === '' || !(Number(monto) >= 0)} onClick={() => void accion(async () => {
            const r = await api<{ codigo: string }>('/cajas/chica/abrir', { method: 'POST', body: { montoInicial: Number(monto) } });
            setMonto('');
            return `Caja ${r.codigo} abierta con ${money(Number(monto))}.`;
          })}>Abrir caja</Boton></div>
        </Tarjeta>
      )}
      <Tarjeta padding="none">
        {datos && datos.abiertas.some((x) => x.codigo !== a?.codigo) && (
          <div className="card__head card__head--padded"><div><h3 className="card__title">Cajas abiertas ahora</h3>
            <p className="card__sub">{datos.abiertas.filter((x) => x.codigo !== a?.codigo).map((x) => `${x.codigo} · ${x.abiertaPor} · ${money(x.saldo)}`).join('  ·  ')}</p></div></div>
        )}
        {cargaError ? <Vacio titulo="No se pudo cargar" detalle={cargaError} onReintentar={() => { setCargaError(null); setDatos(null); void cargar(); }} />
          : datos === null ? <TablaEsqueleto columnas={9} />
          : !datos.historial.length ? <Vacio titulo="Sin aperturas de caja" icono="wallet" /> : (
          <div className="table-wrap"><table className="table">
            <thead><tr><th>Caja</th><th>Abierta</th><th>Cerrada</th><th className="t-right">Inicial</th><th className="t-right">Cobrado</th><th className="t-right">Pagado</th><th className="t-right">Contado</th><th>Estado</th><th /></tr></thead>
            <tbody>{datos.historial.map((h) => (
              <tr key={h.codigo}><td><strong>{h.codigo}</strong></td><td>{fecha(h.abiertaEn)} · {h.abiertaPor}</td><td>{h.cerradaEn ? `${fecha(h.cerradaEn)} · ${h.cerradaPor}` : '—'}</td>
                <td className="t-right">{money(h.montoInicial)}</td><td className="t-right">{money(h.cobrado)}</td><td className="t-right">{money(h.pagado)}</td>
                <td className="t-right">{h.montoContado === null ? '—' : <>{money(h.montoContado)}{Math.abs(h.montoContado - h.saldo) > 0.005 && <small className="t-neg"> ({money(h.montoContado - h.saldo)})</small>}</>}</td>
                <td>{h.estado === 'ABIERTA' ? <Insignia tono="ok" punto>Abierta</Insignia> : <Insignia tono="neutral">Cerrada</Insignia>}</td>
                <td className="t-right"><Boton icono="report" onClick={() => setLiq(h)}>Liquidación</Boton></td></tr>
            ))}</tbody>
          </table></div>
        )}
      </Tarjeta>
    </>
  );
}
