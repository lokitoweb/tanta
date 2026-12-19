import { useEffect, useState } from 'react';
import { api } from '@/core/api';
import { exportarExcel, exportarPdf } from '@/core/exportar';
import { Dialogo } from '@/ui/Dialogo';
import { useApp } from '@/core/app-state';
import { money, num, pct } from '@/core/format';
import { Boton, Encabezado, Insignia, Kpi, PilaEsqueleto, Progreso, Tarjeta, TarjetaTitulo, Vacio } from '@/ui/primitives';
import { Tabla, type Columna } from '@/ui/Tabla';
import type { Cliente } from '@/core/types';
import { DialogoEstadoCuenta, type EstadoCuenta } from './EstadoCuenta';
import { LineasPago, useMediosCobro, type LineaPago } from './LineasPago';
import { ComprobanteInput } from '@/modules/almacen/Deudas';
import { DialogoLiquidacion } from '@/ui/Liquidacion';

interface Rendicion { id: string; estado: 'PENDIENTE' | 'RECIBIDA'; fecha: string; porMedio: Record<string, number>; recibidoEn: string | null; total: number; efectivoEsperado: number; efectivoEntregado: number; efectivoRecibido: number | null;
  nota: string | null; notaCaja: string | null; recibidoPor: string | null; diferencia: number; desactualizada: boolean }
interface CajaVendedor { vendedorId: string; vendedor: string; porMedio: Record<string, number>; pagos: number; total: number; efectivo: number; rendicion: Rendicion | null;
  /** Lo que aún no entró a caja (sin rendir o en la rendición pendiente). */ porRendir: { porMedio: Record<string, number>; total: number; efectivo: number } }
interface Cierre { fecha: string; total: number; porMedio: Array<{ medio: string; monto: number }>; lineas: Array<{ medio: string; vendedor: string; pagos: number; monto: number }>;
  /** Efectivo del día que entró a una caja chica, y quién tiene la suya abierta (al cerrarla se cierra todo). */
  cajasChicas: Array<{ codigo: string; estado: string; vendedorId: string; vendedor: string; pagos: number; monto: number }>; conCajaAbierta: string[];
  liquidacion: { ingresos: Array<{ medio: string; monto: number }>; gastos: Array<{ medio: string; monto: number }>; totalIngresos: number; totalGastos: number; neto: number;
    detalleGastos: Array<{ codigo: string; concepto: string; tipo: string; medio: string; monto: number; documento?: string | null; usuarioId?: string; caja?: string }> };
  /** Cada cobro del día: el detalle de la liquidación y lo que firma el vendedor. */
  cobros?: Array<{ recibo: string; cliente: string; medio: string; monto: number; vendedorId: string; hora: string; enCajaChica: boolean }>;
  vendedores: CajaVendedor[]; pendientes: Array<{ fecha: string; vendedor: string; total: number; estado: string }> }
interface Cxc { id: string; clienteId: string; documento: string; saldo: number; pagado: number; venceEn: string; diasVencido: number; vencida: boolean }
const hoy = () => new Date(Date.now() - 5 * 3_600_000).toISOString().slice(0, 10);

export function Cobranza() {
  const { dataset, puede, refrescarDatos, sesion } = useApp();
  const { nombre: nombreMedio, lineaNueva, revisar, aPagos } = useMediosCobro();
  const k = dataset.kpis;
  const totalAging = dataset.aging.reduce((s, a) => s + a.monto, 0);
  const limiteTotal = dataset.clientes.reduce((s, c) => s + c.limiteCredito, 0);
  const deudores = dataset.clientes.filter((c) => c.saldo > 0);
  // Un pago puede llegar en varias formas (p. ej. efectivo + Yape): una línea por forma, un solo recibo.
  // «marcadas»: compras que el cliente paga ahora; sin marcar se cobra de la más antigua a la más nueva.
  const [pago, setPago] = useState<{ clienteId: string; lineas: LineaPago[]; marcadas: string[]; voucher: string | null } | null>(null);
  const [cxc, setCxc] = useState<Cxc[]>([]);
  // Caja: el vendedor rinde su día; la persona encargada de caja recibe y anota lo que llegó.
  const [rendir, setRendir] = useState<{ efectivo: string; nota: string } | null>(null);
  const [recibir, setRecibir] = useState<{ v: CajaVendedor; efectivo: string; nota: string } | null>(null);
  const [cierre, setCierre] = useState<Cierre | null>(null);
  // Aval impreso de la liquidación del vendedor (se abre al recibir; también desde su fila).
  const [aval, setAval] = useState<string | null>(null);
  // REQ-04: liquidación del día para imprimir y firmar; '*' = todo el día, o el id de un vendedor.
  const [imprimir, setImprimir] = useState<string | null>(null);
  const [fecha, setFecha] = useState(hoy());
  const [estado, setEstado] = useState<EstadoCuenta | null>(null);
  const [estadoCliente, setEstadoCliente] = useState<string | null>(null);
  const [cierreError, setCierreError] = useState<string | null>(null);
  const cargarCierre = () => { setCierre(null); setCierreError(null); api<Cierre>(`/cobranza/cierre?fecha=${fecha}`).then(setCierre).catch((e) => setCierreError(e.message)); };
  useEffect(cargarCierre, [fecha, dataset]);
  const [aviso, setAviso] = useState<{ tono: 'ok' | 'danger'; texto: string } | null>(null);
  const [guardando, setGuardando] = useState(false);

  const abrirPago = (c = deudores[0]) => {
    setAviso(null); setCxc([]);
    setPago({ clienteId: c?.id ?? '', lineas: [lineaNueva(c?.saldo ?? 0)], marcadas: [], voucher: null });
    api<Cxc[]>('/cxc').then(setCxc).catch((e) => setAviso({ tono: 'danger', texto: e.message }));
  };
  const cuenta = deudores.find((c) => c.id === pago?.clienteId);
  const compras = cxc.filter((x) => x.clienteId === pago?.clienteId);
  const sumaMarcadas = (ids: string[]) => compras.filter((x) => ids.includes(x.id)).reduce((s, x) => s + x.saldo, 0);
  const debe = pago?.marcadas.length ? sumaMarcadas(pago.marcadas) : cuenta?.saldo ?? 0;
  const otras = (cuenta?.saldo ?? 0) - debe;
  const marcar = (id: string) => {
    if (!pago) return;
    const marcadas = pago.marcadas.includes(id) ? pago.marcadas.filter((x) => x !== id) : [...pago.marcadas, id];
    setPago({ ...pago, marcadas, lineas: [lineaNueva(marcadas.length ? sumaMarcadas(marcadas) : cuenta?.saldo ?? 0)] });
  };
  const { suma, queda, problema: falta } = revisar(pago?.lineas ?? [], debe);
  const problema = !pago || !cuenta ? 'Elige el cliente.' : falta;
  const mio = cierre?.vendedores.find((v) => v.vendedorId === sesion.usuario.id);
  // Quienes cobraron ese día (también lo de caja chica), para imprimir la liquidación de cada uno.
  const vendedoresDia = [...new Map([...(cierre?.vendedores ?? []).map((v) => [v.vendedorId, v.vendedor] as const), ...(cierre?.cajasChicas ?? []).map((k) => [k.vendedorId, k.vendedor] as const)]).entries()]
    .map(([id, nombre]) => ({ id, nombre }));
  const nombreVendedor = (id: string) => vendedoresDia.find((v) => v.id === id)?.nombre ?? '—';
  const accionCaja = async (fn: () => Promise<string>) => {
    setGuardando(true);
    try { const t = await fn(); setRendir(null); setRecibir(null); cargarCierre(); setAviso({ tono: 'ok', texto: t }); }
    catch (e) { setAviso({ tono: 'danger', texto: e instanceof Error ? e.message : 'No se pudo registrar.' }); }
    finally { setGuardando(false); }
  };
  const enviarRendicion = () => accionCaja(async () => {
    await api('/cobranza/rendiciones', { method: 'POST', body: { fecha, efectivoEntregado: Number(rendir!.efectivo), nota: rendir!.nota.trim() } });
    return 'Rendición enviada: caja la confirmará al recibir el dinero.';
  });
  const confirmarRecepcion = () => accionCaja(async () => {
    const r = await api<{ diferencia: number }>(`/cobranza/rendiciones/${recibir!.v.rendicion!.id}/recibir`, { method: 'POST', body: { efectivoRecibido: Number(recibir!.efectivo), nota: recibir!.nota.trim() } });
    setAval(recibir!.v.vendedorId);
    return `Rendición de ${recibir!.v.vendedor} recibida${Math.abs(r.diferencia) > 0.009 ? ` · diferencia ${money(r.diferencia)}` : ' · cuadra'}.`;
  });
  const registrar = async () => {
    if (!pago) return;
    setGuardando(true);
    try {
      // RN-34: un recibo se aplica a los documentos más antiguos primero.
      const pagos = aPagos(pago.lineas);
      const r = await api<{ numero: string; aplicaciones: unknown[] }>('/cobranza/recibos', { method: 'POST', conIdempotencia: true, body: { clienteId: pago.clienteId, pagos, cxcIds: pago.marcadas.length ? pago.marcadas : undefined, voucher: pago.voucher } });
      setPago(null);
      await refrescarDatos();
      setAviso({ tono: 'ok', texto: `Recibo ${r.numero}: ${money(suma)} de ${cuenta?.nombre ?? 'el cliente'}${pagos.length > 1 ? ` (${pagos.map((p) => `${nombreMedio(p.medio).toLowerCase()} ${money(p.monto)}`).join(' + ')})` : ''} aplicado a ${r.aplicaciones.length} documento(s).${queda + otras > 0.009 ? ` Queda ${money(queda + otras)} por cobrar.` : ' Cuenta saldada.'}` });
    } catch (e) { setAviso({ tono: 'danger', texto: e instanceof Error ? e.message : 'No se pudo registrar.' }); }
    finally { setGuardando(false); }
  };

  const columnas: Array<Columna<Cliente>> = [
    {
      key: 'nombre', header: 'Cliente',
      render: (c) => (
        <div className="celda-doble">
          <strong>{c.nombre}</strong>
          <span>{c.docTipo} · lista {c.listaPrecio.toLowerCase()}</span>
        </div>
      ),
    },
    { key: 'saldo', header: 'Deuda', align: 'right', render: (c) => <strong>{money(c.saldo)}</strong> },
    {
      key: 'vencido', header: 'Vencido', align: 'right',
      render: (c) => c.vencido > 0
        ? <span className="t-neg">{money(c.vencido)}</span>
        : <span className="t-muted">—</span>,
    },
    { key: 'diasPromedio', header: 'Días prom.', align: 'right', render: (c) => <span className="t-muted">{c.diasPromedio}</span> },
    { key: 'limiteCredito', header: 'Límite', align: 'right', render: (c) => (
      <div className="credito">
        <span className="t-muted">{money(c.limiteCredito)}</span>
        <Progreso valor={c.saldo / Math.max(c.limiteCredito, 1)} tono={c.saldo / Math.max(c.limiteCredito, 1) > 0.8 ? 'danger' : 'ok'} />
      </div>
    ) },
    {
      key: 'estado', header: 'Estado', align: 'right',
      render: (c) => c.vencido > 0
        ? <Insignia tono="danger" punto>Vencido</Insignia>
        : c.saldo > 0 ? <Insignia tono="warn" punto>Al día</Insignia> : <Insignia tono="ok" punto>Sin deuda</Insignia>,
    },
    {
      key: 'id', header: '', align: 'right',
      render: (c) => <div className="fila-acciones">
        {puede('cobranza.registrar') && <Boton onClick={() => abrirPago(c)}>Cobrar</Boton>}
        <Boton onClick={() => void api<EstadoCuenta>(`/estado-cuenta?clienteId=${c.id}`).then((e) => { setEstadoCliente(c.id); setEstado(e); }).catch((e) => setAviso({ tono: 'danger', texto: e.message }))}>Estado de cuenta</Boton>
      </div>,
    },
  ];

  return (
    <>
      <Encabezado
        titulo="Cobranza"
        descripcion="Cartera por cliente y antigüedad de saldos · pagos totales o parciales con referencia de operación"
        acciones={<><Boton icono="download" onClick={() => exportarExcel('cuentas-por-cobrar', dataset.clientes.map(({ saldo, ...c }) => ({ ...c, deuda: saldo })))}>Excel</Boton><Boton icono="report" onClick={exportarPdf}>PDF</Boton>{puede('cobranza.registrar') && <Boton variant="primary" icono="plus" onClick={() => abrirPago()}>Registrar pago</Boton>}</>}
      />
      {aviso && <div className={`aviso aviso--${aviso.tono}`} role="status"><span className="aviso__icono">{aviso.tono === 'ok' ? '✓' : '!'}</span><div><p>{aviso.texto}</p></div></div>}
      <Dialogo abierto={pago !== null} titulo="Registrar pago" descripcion="Total o parcial. Marca las compras que paga; sin marcar se aplica a las más antiguas. Genera un recibo."
        onCerrar={() => setPago(null)}
        acciones={<><Boton onClick={() => setPago(null)}>Cancelar</Boton><Boton variant="primary" disabled={guardando || problema !== null} onClick={() => void registrar()}>{guardando ? 'Registrando…' : `Cobrar ${money(suma)}`}</Boton></>}>
        {pago && (deudores.length ? (
          <div className="form form--2col form--dialogo">
            <label className="field field--ancho"><span className="field__label">Cliente</span>
              <select className="field__input" value={pago.clienteId} onChange={(e) => { const c = deudores.find((x) => x.id === e.target.value); setPago({ clienteId: e.target.value, lineas: [lineaNueva(c?.saldo ?? 0)], marcadas: [], voucher: null }); }}>
                {deudores.map((c) => <option key={c.id} value={c.id}>{c.nombre} · debe {money(c.saldo)}</option>)}
              </select></label>
            {compras.length > 1 && (
              <fieldset className="cobro-compras field--ancho">
                <legend className="field__label">Compras por pagar</legend>
                {compras.map((x) => (
                  <label key={x.id} className="cobro-compra">
                    <input type="checkbox" checked={pago.marcadas.includes(x.id)} onChange={() => marcar(x.id)} />
                    <span className="celda-doble"><strong>{x.documento}</strong>
                      <span className={x.vencida ? 't-neg' : ''}>vence {x.venceEn.split('-').reverse().join('/')}{x.vencida ? ` · ${x.diasVencido} días vencida` : ''}{x.pagado > 0.009 ? ' · pago parcial' : ''}</span></span>
                    <b>{money(x.saldo)}</b>
                  </label>
                ))}
              </fieldset>
            )}
            <LineasPago lineas={pago.lineas} onChange={(lineas) => setPago({ ...pago, lineas })} debe={debe} otras={otras} />
            <ComprobanteInput valor={pago.voucher} onChange={(voucher) => setPago({ ...pago, voucher })} onError={(texto) => setAviso({ tono: 'danger', texto })} />
            {!cuenta && <span className="field__aviso field--ancho">Elige el cliente.</span>}
          </div>
        ) : <p className="t-muted">No hay cuentas por cobrar pendientes.</p>)}
      </Dialogo>

      <DialogoEstadoCuenta estado={estado} onCerrar={() => setEstado(null)} onAnular={puede('cobranza.anular') ? async (p, motivo) => {
        const r = await api<{ referencia: string; monto: number; salioDeCajaGrande: boolean }>(p.recibo !== '—' ? `/cobranza/recibos/${p.recibo}/anular` : `/cobranza/cobros/${p.id}/anular`, { method: 'POST', body: { motivo } });
        if (estadoCliente) setEstado(await api<EstadoCuenta>(`/estado-cuenta?clienteId=${estadoCliente}`));
        await refrescarDatos(); cargarCierre();
        setAviso({ tono: 'ok', texto: `Pago anulado (${money(r.monto)}): la deuda volvió al cliente${r.salioDeCajaGrande ? ' y el dinero salió de caja grande' : ''}.` });
      } : undefined} />

      <Dialogo abierto={rendir !== null && !!mio} titulo={`Rendir mi día · ${fecha.split('-').reverse().join('/')}`}
        descripcion="Lo que cobraste y aún no entregaste, según el sistema. Entrega el efectivo a la persona encargada de caja; ella confirma lo que recibe. Si tienes tu caja chica abierta, el efectivo que cobras entra a ella y no se rinde aquí."
        onCerrar={() => setRendir(null)}
        acciones={<><Boton onClick={() => setRendir(null)}>Cancelar</Boton><Boton variant="primary" disabled={guardando || !(Number(rendir?.efectivo) >= 0) || rendir?.efectivo === ''} onClick={() => void enviarRendicion()}>{guardando ? 'Enviando…' : 'Enviar rendición'}</Boton></>}>
        {rendir && mio && (
          <div className="form form--2col form--dialogo">
            <table className="table table--compacta field--ancho"><tbody>
              {Object.entries(mio.porRendir.porMedio).map(([m, x]) => <tr key={m}><td>{nombreMedio(m)}</td><td className="t-right">{money(x)}</td></tr>)}
              <tr><td><strong>Por rendir</strong></td><td className="t-right"><strong>{money(mio.porRendir.total)}</strong></td></tr>
            </tbody></table>
            <label className="field"><span className="field__label">Efectivo que entregas (S/)</span>
              <input className="field__input" type="number" min="0" step="0.01" value={rendir.efectivo} onChange={(e) => setRendir({ ...rendir, efectivo: e.target.value })} />
              <span className="field__ayuda">Esperado en efectivo: {money(mio.porRendir.efectivo)}{Math.abs(Number(rendir.efectivo) - mio.porRendir.efectivo) > 0.009 ? ` · ${Number(rendir.efectivo) < mio.porRendir.efectivo ? 'faltan' : 'sobran'} ${money(Math.abs(Number(rendir.efectivo) - mio.porRendir.efectivo))}` : ''}</span></label>
            <label className="field"><span className="field__label">Nota (opcional)</span>
              <input className="field__input" maxLength={300} value={rendir.nota} onChange={(e) => setRendir({ ...rendir, nota: e.target.value })} /></label>
          </div>
        )}
      </Dialogo>

      <Dialogo abierto={recibir !== null} titulo={`Recibir rendición · ${recibir?.v.vendedor ?? ''}`}
        descripcion={recibir ? `Rinde ${money(recibir.v.rendicion!.total)} (${Object.entries(recibir.v.porRendir.porMedio).map(([m, x]) => `${nombreMedio(m).toLowerCase()} ${money(x)}`).join(' · ')}). Declara ${money(recibir.v.rendicion!.efectivoEntregado)} en efectivo.` : ''}
        onCerrar={() => setRecibir(null)}
        acciones={<><Boton onClick={() => setRecibir(null)}>Cancelar</Boton><Boton variant="primary" disabled={guardando || recibir?.efectivo === '' || !(Number(recibir?.efectivo) >= 0)} onClick={() => void confirmarRecepcion()}>{guardando ? 'Guardando…' : 'Confirmar recepción'}</Boton></>}>
        {recibir && (
          <div className="form form--2col form--dialogo">
            <label className="field"><span className="field__label">Efectivo recibido (S/)</span>
              <input className="field__input" type="number" min="0" step="0.01" value={recibir.efectivo} onChange={(e) => setRecibir({ ...recibir, efectivo: e.target.value })} />
              <span className="field__ayuda">Cobró en efectivo {money(recibir.v.efectivo)}{Math.abs(Number(recibir.efectivo) - recibir.v.efectivo) > 0.009 ? ` · diferencia ${money(Number(recibir.efectivo) - recibir.v.efectivo)}` : ' · cuadra'}</span></label>
            <label className="field"><span className="field__label">Nota de caja (opcional)</span>
              <input className="field__input" maxLength={300} value={recibir.nota} onChange={(e) => setRecibir({ ...recibir, nota: e.target.value })} /></label>
            {recibir.v.rendicion?.desactualizada && <span className="field__aviso field--ancho">Cobró después de rendir: lo cobrado hoy ya no coincide con su rendición.</span>}
          </div>
        )}
      </Dialogo>

      {cierre && imprimir && (() => {
        // REQ-04: liquidación del día (o de un vendedor) con el detalle de cobros y egresos, para firmar con DNI y huella.
        const todo = imprimir === '*', v = cierre.vendedores.find((x) => x.vendedorId === imprimir), r = v?.rendicion;
        const cobros = (cierre.cobros ?? []).filter((c) => todo || c.vendedorId === imprimir);
        const egresos = cierre.liquidacion.detalleGastos.filter((g) => todo || g.usuarioId === imprimir);
        const cobrado = cobros.reduce((s, c) => s + c.monto, 0), gastado = egresos.reduce((s, g) => s + g.monto, 0);
        const nombre = todo ? 'Todos los vendedores' : nombreVendedor(imprimir);
        return <DialogoLiquidacion abierto titulo="Liquidación diaria" archivo={`liquidacion-${todo ? 'dia' : nombre.toLowerCase().replace(/\s+/g, '-')}-${cierre.fecha}`} onCerrar={() => setImprimir(null)}
          datos={[['Día', cierre.fecha.split('-').reverse().join('/')], ['Vendedor', nombre], ['Impreso por', sesion.usuario.nombre]]}
          secciones={[
            { titulo: 'Ingresos: cobros recibidos', filas: cobros.map((c) => [`${c.hora} · ${c.recibo} · ${c.cliente} · ${nombreMedio(c.medio)}${c.enCajaChica ? ' (caja chica)' : ''}${todo ? ` · ${nombreVendedor(c.vendedorId)}` : ''}`, c.monto] as [string, number]), total: 'Total cobrado' },
            { titulo: 'Egresos: gastos y pagos', filas: egresos.map((g) => [`${g.codigo}${g.documento ? ` · ${g.documento}` : ''} · ${g.concepto} (${g.tipo.toLowerCase()}) · ${nombreMedio(g.medio)}`, g.monto] as [string, number]), total: 'Total egresos' },
          ]}
          resumen={[['Total cobrado', cobrado], ['(−) Gastos y pagos', gastado], ['Neto', cobrado - gastado, true],
            ...(r ? [['Efectivo cobrado', r.efectivoEsperado] as [string, number], ['Total rendido / entregado', r.efectivoRecibido ?? r.efectivoEntregado] as [string, number],
              [r.diferencia > 0.009 ? 'Sobrante' : r.diferencia < -0.009 ? 'Faltante' : 'Diferencia', r.diferencia, true] as [string, number, boolean]] : [])]}
          nota={!todo && !r ? 'Aún sin rendición registrada: lo entregado y la diferencia se completan al rendir.' : null}
          firmas={[todo ? 'Responsable de caja' : `Vendedor: ${nombre} · DNI ________ · Huella`, 'Recibido por (caja)']} />;
      })()}
      {(() => {
        const v = cierre?.vendedores.find((x) => x.vendedorId === aval), r = v?.rendicion;
        return v && r ? <DialogoLiquidacion abierto titulo="Liquidación de vendedor" archivo={`liquidacion-${v.vendedor.toLowerCase().replace(/\s+/g, '-')}-${r.fecha}`} onCerrar={() => setAval(null)}
          datos={[['Vendedor', v.vendedor], ['Día', r.fecha.split('-').reverse().join('/')], ['Estado', r.estado === 'RECIBIDA' ? `Recibida por ${r.recibidoPor ?? 'caja'}${r.recibidoEn ? ` el ${new Date(r.recibidoEn).toLocaleString('es-PE', { dateStyle: 'short', timeStyle: 'short' })}` : ''}` : 'Por recibir en caja']]}
          secciones={[{ titulo: 'Rendido por forma de pago', filas: Object.entries(r.porMedio).map(([m, x]) => [nombreMedio(m), x]), total: 'Total rendido (pasa a caja grande)' }]}
          resumen={[['Efectivo cobrado', r.efectivoEsperado], ['Efectivo entregado por el vendedor', r.efectivoEntregado], ...(r.efectivoRecibido === null ? [] : [['Efectivo recibido por caja', r.efectivoRecibido] as [string, number]]), ['Diferencia de efectivo', r.diferencia, true]]}
          nota={[r.nota && `Vendedor: ${r.nota}`, r.notaCaja && `Caja: ${r.notaCaja}`].filter(Boolean).join(' · ') || null}
          firmas={[`Vendedor: ${v.vendedor}`, `Recibido por (caja)${r.recibidoPor ? `: ${r.recibidoPor}` : ''}`]} /> : null;
      })()}

      <div className="grid grid--auto">
        <Kpi label="Total por cobrar" valor={money(k.porCobrar)} nota={`${dataset.clientes.filter((c) => c.saldo > 0).length} clientes`} icono="wallet" />
        <Kpi label="Monto vencido" valor={money(k.vencido)} nota={pct(k.vencido / Math.max(k.porCobrar, 1)) + ' de la cartera'} icono="alert" />
        <Kpi label="Días promedio de cobro" valor={`${k.diasPromedioCobro ?? 0} d`} nota="emisión → pago, últimos 90 días" icono="clock" />
        <Kpi label="Límite de crédito usado" valor={limiteTotal > 0 ? pct(k.porCobrar / limiteTotal) : '—'} nota="sobre el total autorizado" icono="chart" />
      </div>

      <div className="grid grid--12">
        <Tarjeta className="col-8" padding="none">
          <div className="card__head card__head--padded">
            <div>
              <h3 className="card__title">Cartera por cliente</h3>
              <p className="card__sub">V-01 · deudas por cobrar con antigüedad</p>
            </div>
          </div>
          <Tabla columnas={columnas} filas={dataset.clientes.filter((c) => c.saldo > 0)} clave={(c) => c.id} buscar="Buscar cliente…"
            vacio={<Vacio titulo="Sin clientes con deuda" icono="wallet" />} />
        </Tarjeta>

        <Tarjeta className="col-4">
          <TarjetaTitulo titulo="Antigüedad de saldos" subtitulo="El reporte que evita perder la cartera" />
          <ul className="aging">
            {dataset.aging.map((a) => (
              <li key={a.rango}>
                <div className="aging__top">
                  <span>{a.rango}</span>
                  <b>{money(a.monto)}</b>
                </div>
                <Progreso valor={totalAging > 0 ? a.monto / totalAging : 0} tono={a.rango.includes('Más de 30') ? 'danger' : a.rango.includes('16') ? 'warn' : 'ink'} />
                <small>{num(a.documentos)} documentos · {totalAging > 0 ? pct(a.monto / totalAging) : '—'}</small>
              </li>
            ))}
          </ul>
        </Tarjeta>

        <Tarjeta className="col-12">
          <TarjetaTitulo titulo="Cierre del día y caja" subtitulo={`COB-09 · cobrado ${money(cierre?.total ?? 0)} · al cerrar la caja chica se cierra todo; quien no usa caja rinde su día`}
            accion={<div className="fila-acciones">
              {mio && mio.porRendir.total > 0 && puede('cobranza.registrar') &&
                <Boton variant="primary" icono="wallet" onClick={() => setRendir({ efectivo: (mio.rendicion?.estado === 'PENDIENTE' ? mio.rendicion.efectivoEntregado : mio.porRendir.efectivo).toFixed(2), nota: mio.rendicion?.estado === 'PENDIENTE' ? mio.rendicion.nota ?? '' : '' })}>
                  {mio.rendicion?.estado === 'PENDIENTE' ? 'Actualizar mi rendición' : mio.rendicion ? `Rendir lo cobrado después (${money(mio.porRendir.total)})` : 'Rendir mi día'}</Boton>}
              <input className="field__input" type="date" value={fecha} max={hoy()} onChange={(e) => setFecha(e.target.value)} />
            </div>} />
          {cierreError ? <Vacio titulo="No se pudo cargar" detalle={cierreError} onReintentar={cargarCierre} />
            : cierre === null ? <PilaEsqueleto lineas={3} />
            : cierre.vendedores.length || cierre.cajasChicas.length ? (<>
            <p className="t-muted">{cierre.porMedio.map((m) => `${nombreMedio(m.medio).toLowerCase()} ${money(m.monto)}`).join(' · ')}</p>
            <div className="table-wrap"><table className="table table--compacta">
              <thead><tr><th>Vendedor</th><th>Cobrado por forma de pago</th><th className="t-right">Total</th><th className="t-right">Efectivo</th><th className="t-right">Entregó</th><th className="t-right">Diferencia</th><th className="t-right">Rendición</th><th /></tr></thead>
              <tbody>{cierre.vendedores.map((v) => {
                const r = v.rendicion;
                return (
                  <tr key={v.vendedorId}>
                    <td><strong>{v.vendedor}</strong><div className="t-muted">{v.pagos} cobro(s)</div></td>
                    <td className="t-muted">{Object.entries(v.porMedio).map(([m, x]) => `${nombreMedio(m).toLowerCase()} ${money(x)}`).join(' · ') || '—'}</td>
                    <td className="t-right"><strong>{money(v.total)}</strong></td>
                    <td className="t-right">{money(v.efectivo)}</td>
                    <td className="t-right">{r ? money(r.efectivoRecibido ?? r.efectivoEntregado) : '—'}</td>
                    <td className="t-right">{r ? <span className={Math.abs(r.diferencia) > 0.009 ? 't-neg' : 't-ok'}>{Math.abs(r.diferencia) > 0.009 ? money(r.diferencia) : 'Cuadra'}</span> : '—'}</td>
                    <td className="t-right">
                      {!r ? (cierre.conCajaAbierta.includes(v.vendedorId) ? <Insignia tono="info" punto>Se cierra con su caja</Insignia> : <Insignia tono="warn" punto>Sin rendir</Insignia>)
                        : r.estado === 'RECIBIDA' ? <Insignia tono="ok" punto>Recibida{r.recibidoPor ? ` · ${r.recibidoPor}` : ''}</Insignia>
                        : <Insignia tono="info" punto>Por recibir</Insignia>}
                      {r?.desactualizada && <div className="t-warn">cobró después de rendir</div>}
                      {(r?.nota || r?.notaCaja) && <div className="t-muted">{[r?.nota, r?.notaCaja].filter(Boolean).join(' · ')}</div>}
                    </td>
                    <td className="t-right"><div className="fila-acciones">{r?.estado === 'PENDIENTE' && puede('caja.rendiciones') &&
                      <Boton onClick={() => setRecibir({ v, efectivo: r.efectivoEntregado.toFixed(2), nota: '' })}>Recibir</Boton>}
                      {r && <Boton icono="report" onClick={() => setAval(v.vendedorId)}>Liquidación</Boton>}</div></td>
                  </tr>
                );
              })}
              {cierre.cajasChicas.map((k) => (
                <tr key={k.codigo}>
                  <td><strong>{k.vendedor}</strong><div className="t-muted">{k.pagos} cobro(s)</div></td>
                  <td className="t-muted">efectivo {money(k.monto)} · caja chica {k.codigo}</td>
                  <td className="t-right"><strong>{money(k.monto)}</strong></td>
                  <td className="t-right">{money(k.monto)}</td><td className="t-right">—</td><td className="t-right">—</td>
                  <td className="t-right">{k.estado === 'ABIERTA' ? <Insignia tono="info" punto>Caja abierta</Insignia> : <Insignia tono="ok" punto>Caja cerrada</Insignia>}</td><td />
                </tr>))}</tbody>
            </table></div>
          </>) : <p className="t-muted">Sin cobros en esta fecha.</p>}
          {cierre && (cierre.liquidacion.totalIngresos > 0 || cierre.liquidacion.totalGastos > 0) && (
            <div className="liquidacion">
              <b>Liquidación diaria</b>
              <div className="table-wrap"><table className="table table--compacta">
                <thead><tr><th>Medio de pago</th><th className="t-right">Ingresos por cobranza</th><th className="t-right">Gastos y pagos</th><th className="t-right">Neto por medio</th></tr></thead>
                <tbody>{[...new Set([...cierre.liquidacion.ingresos, ...cierre.liquidacion.gastos].map((x) => x.medio))].map((m) => {
                  const entra = cierre.liquidacion.ingresos.find((x) => x.medio === m)?.monto ?? 0, sale = cierre.liquidacion.gastos.find((x) => x.medio === m)?.monto ?? 0;
                  return <tr key={m}><td>{nombreMedio(m)}</td><td className="t-right">{money(entra)}</td><td className="t-right">{money(sale)}</td><td className="t-right">{money(entra - sale)}</td></tr>;
                })}</tbody>
                <tfoot><tr><td><strong>Total</strong></td><td className="t-right"><strong>{money(cierre.liquidacion.totalIngresos)}</strong></td><td className="t-right"><strong>{money(cierre.liquidacion.totalGastos)}</strong></td><td /></tr></tfoot>
              </table></div>
              {/* REQ-04 (informe final): el detalle completo y la impresión para la firma del vendedor. */}
              <details className="liq-detalle">
                <summary>Ver detalle de la liquidación ({(cierre.cobros ?? []).length} cobro(s) · {cierre.liquidacion.detalleGastos.length} gasto(s) y pago(s))</summary>
                <div className="table-wrap"><table className="table table--compacta">
                  <thead><tr><th>Hora</th><th>Recibo</th><th>Cliente</th><th>Medio</th><th>Vendedor</th><th className="t-right">Monto</th></tr></thead>
                  <tbody>{(cierre.cobros ?? []).map((c, i) => <tr key={i}><td>{c.hora}</td><td className="mono">{c.recibo}</td><td>{c.cliente}</td><td>{nombreMedio(c.medio)}{c.enCajaChica && <span className="t-muted"> · caja chica</span>}</td>
                    <td>{nombreVendedor(c.vendedorId)}</td><td className="t-right">{money(c.monto)}</td></tr>)}</tbody>
                  <tfoot><tr><td colSpan={5}><strong>Total cobrado</strong></td><td className="t-right"><strong>{money(cierre.liquidacion.totalIngresos)}</strong></td></tr></tfoot>
                </table></div>
                {cierre.liquidacion.detalleGastos.length > 0 && <div className="table-wrap"><table className="table table--compacta">
                  <thead><tr><th>Documento</th><th>Concepto</th><th>Tipo</th><th>Origen</th><th>Medio</th><th className="t-right">Monto</th></tr></thead>
                  <tbody>{cierre.liquidacion.detalleGastos.map((g) => <tr key={g.codigo}><td className="mono">{g.codigo}{g.documento && <div className="t-muted">{g.documento}</div>}</td><td>{g.concepto}</td><td>{g.tipo}</td><td>{g.caja ?? '—'}</td><td>{nombreMedio(g.medio)}</td><td className="t-right">{money(g.monto)}</td></tr>)}</tbody>
                  <tfoot><tr><td colSpan={5}><strong>Total gastos y pagos</strong></td><td className="t-right"><strong>{money(cierre.liquidacion.totalGastos)}</strong></td></tr></tfoot>
                </table></div>}
                <p className="t-muted">Neto del día {money(cierre.liquidacion.neto)} · lo entregado y la diferencia de cada vendedor están en la tabla de arriba y en su liquidación impresa.</p>
              </details>
              <div className="fila-acciones">
                <select className="field__input" aria-label="Liquidación a imprimir" value="" onChange={(e) => e.target.value && setImprimir(e.target.value)}>
                  <option value="">Imprimir liquidación…</option>
                  <option value="*">Todo el día</option>
                  {vendedoresDia.map((v) => <option key={v.id} value={v.id}>{v.nombre}</option>)}
                </select>
              </div>
            </div>
          )}
          {cierre && cierre.pendientes.length > 0 && (
            <div className="caja-pendientes">
              <b>Días anteriores sin recibir en caja</b>
              <ul>{cierre.pendientes.map((x, i) => (
                <li key={i}><button type="button" className="enlace" onClick={() => setFecha(x.fecha)}>{x.fecha.split('-').reverse().join('/')}</button>
                  {' · '}{x.vendedor} · {money(x.total)} · {x.estado === 'PENDIENTE' ? 'rendida, por recibir' : 'sin rendir'}</li>
              ))}</ul>
            </div>
          )}
        </Tarjeta>

      </div>
    </>
  );
}
