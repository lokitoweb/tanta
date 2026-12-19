import { VerComprobante } from '@/ui/VerComprobante';
import { useEffect, useState } from 'react';
import { api, urlApi } from '@/core/api';
import { useCatalogos } from '@/core/catalogos';
import { useApp } from '@/core/app-state';
import { money } from '@/core/format';
import { exportarExcel } from '@/core/exportar';
import { Dialogo } from '@/ui/Dialogo';
import { Boton, Encabezado, Insignia, Kpi, Tarjeta, TablaEsqueleto, Vacio } from '@/ui/primitives';
import { SelectorOrigen, disponible, origenInicial, useCajas } from './OrigenPago';
import { InputNumero } from '@/ui/InputNumero';
import { ComprobanteInput } from './Deudas';

interface PagoCosto {
  codigo: string; concepto: string; cif: string | null; fecha: string; periodoMes: number; periodoAnio: number; monto: number; caja: 'CHICA' | 'GRANDE';
  apertura: string | null; medio: string; nroOperacion: string | null; estado: 'VIGENTE' | 'ANULADO'; motivoAnulacion: string | null; usuario: string; comprobanteUrl: string | null;
  tipoGastoNombre: string | null; docTipo: string | null; docSerie: string | null; docNumero: string | null; autorizadoPor: string | null;
}
/** Qué se paga: un costo del catálogo (alquiler, luz…), un gasto (menú, gasolina…) u otro concepto. */
type Clase = 'COSTO' | 'GASTO' | 'OTRO';
const CLASES: Record<Clase, string> = { COSTO: 'Costo', GASTO: 'Gasto', OTRO: 'Otro' };
const claseDe = (p: PagoCosto): Clase => (p.cif ? 'COSTO' : p.tipoGastoNombre ? 'GASTO' : 'OTRO');
interface Cif { id: string; codigo: string; concepto: string; montoMensual: number; activo: boolean }
interface Form { clase: Clase; tipoGasto: string; docTipo: string; docSerie: string; docNumero: string; autorizadoPor: string; costoIndirectoId: string; concepto: string; fechaOperacion: string; periodoMes: number; periodoAnio: number; monto: string; caja: 'CHICA' | 'GRANDE'; aperturaCodigo: string; cuentaCaja: string; medio: string; nroOperacion: string; comprobante: string | null }

const MESES = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
const hoy = () => new Date(Date.now() - 5 * 3_600_000).toISOString().slice(0, 10);

/**
 * Pago de caja (informe final del ing, REQ-05/06): una sola pantalla para lo que sale de caja. Costos del mes (alquiler, luz…,
 * del catálogo Costos), gastos (menú, gasolina… con su tipo, documento y quién autorizó) u otros conceptos. Sale de Caja grande
 * por defecto; quien solo registra gastos (vendedor) paga desde su caja chica. Muestra lo pagado contra lo presupuestado.
 */
export function PagoCaja() {
  const { puede } = useApp();
  const ahora = new Date(Date.now() - 5 * 3_600_000);
  const [anio, setAnio] = useState(ahora.getUTCFullYear());
  const [mes, setMes] = useState(ahora.getUTCMonth() + 1);
  const [lista, setLista] = useState<PagoCosto[] | null>(null);
  const [cifs, setCifs] = useState<Cif[]>([]);
  const [form, setForm] = useState<Form | null>(null);
  const [anular, setAnular] = useState<{ codigo: string; motivo: string } | null>(null);
  const [aviso, setAviso] = useState<{ tono: 'ok' | 'danger'; texto: string } | null>(null);
  const [ocupado, setOcupado] = useState(false);
  const [cargaError, setCargaError] = useState<string | null>(null);
  // compras.pagar: todo, desde Caja grande o chica. Solo gastos.registrar: gastos desde su caja chica.
  const paga = puede('compras.pagar'), soloGastos = !paga && puede('gastos.registrar'), registra = paga || soloGastos;
  const cat = useCatalogos();
  const medios = cat.mediosPago.filter((m) => m.enCompras && !m.esCredito);
  const cajas = useCajas(registra);
  const [verClase, setVerClase] = useState<Clase | 'TODO'>('TODO');

  const cargar = () => {
    api<PagoCosto[]>(`/pagos-costos?anio=${anio}&mes=${mes}`).then((l) => { setLista(l); setCargaError(null); }).catch((e) => setCargaError(e.message));
    cajas.recargar();
  };
  useEffect(() => { setLista(null); cargar(); }, [anio, mes]);
  useEffect(() => { if (puede('maestros.editar')) api<{ items: Cif[] }>('/costos-indirectos').then((r) => setCifs(r.items)).catch(() => setCifs([])); }, []);

  const filas = (lista ?? []).filter((p) => verClase === 'TODO' || claseDe(p) === verClase);
  const vigentes = (lista ?? []).filter((p) => p.estado === 'VIGENTE');
  const pagado = vigentes.reduce((s, p) => s + p.monto, 0);
  const presupuesto = cifs.filter((c) => c.activo).reduce((s, c) => s + c.montoMensual, 0);
  const pagadoDe = (id: string) => vigentes.filter((p) => p.cif === cifs.find((c) => c.id === id)?.codigo).reduce((s, p) => s + p.monto, 0);

  const nuevo = () => {
    cajas.recargar();
    const propia = cajas.abiertas.find((a) => a.propia) ?? cajas.abiertas[0];
    const efectivo = medios.find((m) => m.cajaChica);
    setForm({ clase: soloGastos ? 'GASTO' : cifs.some((c) => c.activo) ? 'COSTO' : 'GASTO', tipoGasto: '', docTipo: '', docSerie: '', docNumero: '', autorizadoPor: '',
      costoIndirectoId: '', concepto: '', fechaOperacion: hoy(), periodoMes: mes, periodoAnio: anio, monto: '',
      // Caja grande por defecto; el vendedor, desde su caja chica abierta.
      ...(soloGastos ? { caja: 'CHICA' as const, aperturaCodigo: propia?.codigo ?? '', cuentaCaja: '' } : origenInicial(cajas.cuentas, medios[0])),
      medio: (soloGastos ? efectivo?.codigo : medios[0]?.codigo) ?? '', nroOperacion: '', comprobante: null });
  };
  const origen = form ? disponible(form, cajas) : null;
  const digital = !!form && !!medios.find((m) => m.codigo === form.medio)?.requiereOperacion;
  const monto = Number(form?.monto);
  const errorForm = !form ? '' : form.clase === 'COSTO' && cifs.length && !form.costoIndirectoId ? 'Elige el costo.'
    : form.concepto.trim().length < 2 ? 'Escribe el concepto o glosa.'
    : form.clase === 'GASTO' && !form.tipoGasto ? 'Elige el tipo de gasto.'
    : form.clase === 'GASTO' && form.autorizadoPor.trim().length < 2 ? 'Indica quién autorizó el gasto.'
    : !(monto > 0) ? 'Indica el monto.' : !origen ? (form.caja === 'CHICA' ? 'Elige la caja chica.' : 'Elige la cuenta de caja grande.')
      : monto > origen.saldo + 0.005 ? `${origen.nombre} solo tiene ${money(origen.saldo)} disponibles.`
        : digital && form.nroOperacion.trim().length < 3 ? 'Indica el número de operación.' : '';

  const registrar = async () => {
    if (!form) return;
    setOcupado(true);
    try {
      const r = await api<{ codigo: string }>('/pagos-costos', { method: 'POST', conIdempotencia: true, body: { costoIndirectoId: form.clase === 'COSTO' && form.costoIndirectoId ? form.costoIndirectoId : null, concepto: form.concepto.trim(), fechaOperacion: form.fechaOperacion,
        periodoMes: form.periodoMes, periodoAnio: form.periodoAnio, monto, caja: form.caja, aperturaCodigo: form.aperturaCodigo || null, cuentaCaja: form.cuentaCaja || null,
        medio: form.medio, nroOperacion: form.nroOperacion.trim(), comprobante: form.comprobante,
        ...(form.clase === 'GASTO' ? { tipoGasto: form.tipoGasto, docTipo: form.docTipo || null, docSerie: form.docSerie, docNumero: form.docNumero, autorizadoPor: form.autorizadoPor.trim() } : {}) } });
      setForm(null); setAviso({ tono: 'ok', texto: `Pago ${r.codigo} registrado por ${money(monto)}.` }); cargar();
    } catch (e) { setAviso({ tono: 'danger', texto: e instanceof Error ? e.message : 'No se pudo registrar.' }); }
    finally { setOcupado(false); }
  };
  const confirmarAnular = async () => {
    if (!anular) return;
    setOcupado(true);
    try {
      await api(`/pagos-costos/${anular.codigo}/anular`, { method: 'POST', body: { motivo: anular.motivo } });
      setAviso({ tono: 'ok', texto: `Pago ${anular.codigo} anulado.` }); setAnular(null); cargar();
    } catch (e) { setAviso({ tono: 'danger', texto: e instanceof Error ? e.message : 'No se pudo anular.' }); }
    finally { setOcupado(false); }
  };

  return (
    <>
      <Encabezado titulo="Pago de caja" descripcion={soloGastos ? 'Tus gastos (menú, gasolina…): salen de tu caja chica y entran a la liquidación del día'
        : 'Costos del mes (alquiler, luz…), gastos y otros pagos: de qué caja salió, con qué medio y su comprobante · por defecto, de Caja grande'}
        acciones={<>
          <Boton icono="download" disabled={!filas.length} onClick={() => exportarExcel(`pago-caja-${anio}-${mes}`, filas.map((p) => ({ Código: p.codigo, Tipo: CLASES[claseDe(p)], Concepto: p.concepto, Costo: p.cif ?? '', 'Tipo de gasto': p.tipoGastoNombre ?? '',
            Documento: [p.docTipo, p.docSerie, p.docNumero].filter(Boolean).join(' '), Autorizó: p.autorizadoPor ?? '',
            Período: `${MESES[p.periodoMes - 1]} ${p.periodoAnio}`, Fecha: p.fecha, Monto: p.monto, Origen: p.caja === 'CHICA' ? `Caja chica ${p.apertura ?? ''}` : 'Caja grande',
            Usuario: p.usuario, 'Medio de pago': p.medio, Operación: p.nroOperacion ?? '', Estado: p.estado })))}>Excel</Boton>
          {registra && <Boton variant="primary" icono="plus" onClick={nuevo}>{soloGastos ? 'Registrar gasto' : 'Registrar pago'}</Boton>}
        </>} />
      {aviso && <div className={`aviso aviso--${aviso.tono}`} role="status"><span className="aviso__icono">{aviso.tono === 'ok' ? '✓' : '!'}</span><div><p>{aviso.texto}</p></div></div>}
      <div className="toolbar">
        <div className="form form--2col" style={{ maxWidth: 420 }}>
          <label className="field"><span className="field__label">Período</span>
            <select className="field__input" value={mes} onChange={(e) => setMes(Number(e.target.value))}>{MESES.map((m, i) => <option key={m} value={i + 1}>{m}</option>)}</select></label>
          <label className="field"><span className="field__label">Año</span>
            <input className="field__input" type="number" min={2020} max={2100} value={anio} onChange={(e) => setAnio(Number(e.target.value))} /></label>
        </div>
        <div className="chips" role="group" aria-label="Filtrar por tipo">
          {(['TODO', 'COSTO', 'GASTO', 'OTRO'] as const).map((k) => (
            <button key={k} className={`chipfilter ${verClase === k ? 'is-active' : ''}`} onClick={() => setVerClase(k)}>
              {k === 'TODO' ? 'Todos' : `${CLASES[k]}s`} <b>{(lista ?? []).filter((p) => k === 'TODO' || claseDe(p) === k).length}</b></button>))}
        </div>
      </div>
      <div className="grid grid--auto">
        <Kpi label="Pagado en el período" valor={money(pagado)} nota={`${vigentes.length} pago(s)`} icono="wallet" />
        {cifs.length > 0 && <Kpi label="Presupuesto mensual" valor={money(presupuesto)} nota={`por pagar ${money(Math.max(0, presupuesto - pagado))}`} icono="ledger" />}
        {puede('caja.grande.ver') && <Kpi label="Caja grande" valor={money(cajas.cuentas.reduce((t, k) => t + (k.saldo ?? 0), 0))} nota={`${cajas.cuentas.length} cuenta(s) · ${cajas.abiertas.length} caja(s) chica(s) abierta(s)`} icono="wallet" />}
      </div>

      <Dialogo abierto={form !== null} titulo={soloGastos ? 'Registrar gasto' : 'Registrar pago de caja'}
        descripcion={form?.caja === 'CHICA' ? 'Sale de la caja chica elegida (o, si es Yape o transferencia, de su cuenta) y entra a su liquidación del día.'
          : 'Sale de Caja grande: descuenta el saldo de la cuenta elegida y entra a la liquidación del día.'}
        onCerrar={() => setForm(null)}
        acciones={<><Boton onClick={() => setForm(null)}>Cancelar</Boton><Boton variant="primary" disabled={!!errorForm || ocupado} onClick={() => void registrar()}>{ocupado ? 'Registrando…' : `Pagar ${money(monto || 0)}`}</Boton></>}>
        {form && (
          <div className="form form--2col form--dialogo">
            {!soloGastos && <label className="field field--ancho"><span className="field__label">Qué se paga</span>
              <select className="field__input" value={form.clase} onChange={(e) => setForm({ ...form, clase: e.target.value as Clase, costoIndirectoId: '' })}>
                {cifs.some((c) => c.activo) && <option value="COSTO">Costo (alquiler, luz, gas… del catálogo Costos)</option>}
                <option value="GASTO">Gasto (menú, gasolina, distribución…)</option>
                <option value="OTRO">Otro concepto</option>
              </select></label>}
            {form.clase === 'COSTO' && <label className="field field--ancho"><span className="field__label">Costo</span>
              <select className="field__input" value={form.costoIndirectoId} onChange={(e) => {
                const c = cifs.find((x) => x.id === e.target.value);
                setForm({ ...form, costoIndirectoId: e.target.value, concepto: c?.concepto ?? form.concepto, monto: c && !form.monto ? String(Math.max(0, c.montoMensual - pagadoDe(c.id)).toFixed(2)) : form.monto });
              }}>
                <option value="">Elige</option>
                {cifs.filter((c) => c.activo).map((c) => <option key={c.id} value={c.id}>{c.codigo} · {c.concepto} ({money(c.montoMensual)}/mes · pagado {money(pagadoDe(c.id))})</option>)}</select></label>}
            {form.clase === 'GASTO' && <>
              <label className="field"><span className="field__label">Tipo de gasto</span>
                <select className="field__input" value={form.tipoGasto} onChange={(e) => setForm({ ...form, tipoGasto: e.target.value })}><option value="">Elige</option>{cat.tiposGasto.map((t) => <option key={t.codigo} value={t.codigo}>{t.nombre}</option>)}</select></label>
              <label className="field"><span className="field__label">Autorizado por</span>
                <input className="field__input" maxLength={80} value={form.autorizadoPor} onChange={(e) => setForm({ ...form, autorizadoPor: e.target.value })} /></label>
              <label className="field"><span className="field__label">Documento</span>
                <select className="field__input" value={form.docTipo} onChange={(e) => setForm({ ...form, docTipo: e.target.value })}><option value="">Sin documento</option>{cat.tiposDocumento.map((t) => <option key={t.codigo} value={t.codigo}>{t.nombre}</option>)}</select></label>
              <div className="pago-linea">
                <label className="field"><span className="field__label">Serie</span><input className="field__input" maxLength={10} value={form.docSerie} onChange={(e) => setForm({ ...form, docSerie: e.target.value })} /></label>
                <label className="field"><span className="field__label">N.°</span><input className="field__input" maxLength={20} value={form.docNumero} onChange={(e) => setForm({ ...form, docNumero: e.target.value })} /></label>
              </div>
            </>}
            <label className="field field--ancho"><span className="field__label">{form.clase === 'GASTO' ? 'Glosa' : 'Concepto'}</span>
              <input className="field__input" maxLength={120} value={form.concepto} onChange={(e) => setForm({ ...form, concepto: e.target.value })} placeholder={form.clase === 'GASTO' ? 'Gasto de menú' : 'Alquiler del local'} /></label>
            <label className="field"><span className="field__label">Fecha de la operación</span>
              <input className="field__input" type="date" max={hoy()} value={form.fechaOperacion} onChange={(e) => setForm({ ...form, fechaOperacion: e.target.value })} /></label>
            <label className="field"><span className="field__label">Período (mes y año)</span>
              <div style={{ display: 'flex', gap: 8 }}>
                <select className="field__input" value={form.periodoMes} onChange={(e) => setForm({ ...form, periodoMes: Number(e.target.value) })}>{MESES.map((m, i) => <option key={m} value={i + 1}>{m}</option>)}</select>
                <input className="field__input" style={{ maxWidth: 100 }} type="number" min={2000} max={2100} aria-label="Año" value={form.periodoAnio} onChange={(e) => setForm({ ...form, periodoAnio: Number(e.target.value) })} />
              </div></label>
            <label className="field"><span className="field__label">Monto (S/)</span>
              <InputNumero className="field__input" valor={form.monto === '' ? '' : Number(form.monto)} onValor={(n) => setForm((x) => x && { ...x, monto: String(n) })} /></label>
            <SelectorOrigen soloChica={soloGastos} valor={form} onChange={(o) => setForm((x) => x && { ...x, ...o })} cajas={cajas} medios={medios}
              medio={form.medio} onMedio={(m) => setForm((x) => x && { ...x, medio: m })} />
            <label className="field"><span className="field__label">N.° de operación{digital ? '' : ' (opcional)'}</span>
              <input className="field__input" maxLength={30} value={form.nroOperacion} onChange={(e) => setForm({ ...form, nroOperacion: e.target.value.toUpperCase() })} /></label>
            <ComprobanteInput valor={form.comprobante} onChange={(c) => setForm({ ...form, comprobante: c })} onError={(t) => setAviso({ tono: 'danger', texto: t })} />
            {errorForm && <span className="field__aviso field--ancho">{errorForm}</span>}
          </div>
        )}
      </Dialogo>

      <Dialogo abierto={anular !== null} titulo={`Anular ${anular?.codigo ?? ''}`} descripcion="El pago no se borra: queda anulado con su motivo y, si salió de caja chica, el dinero vuelve a su saldo."
        onCerrar={() => setAnular(null)}
        acciones={<><Boton onClick={() => setAnular(null)}>Volver</Boton><Boton variant="danger" disabled={!anular || anular.motivo.trim().length < 5 || ocupado} onClick={() => void confirmarAnular()}>Anular pago</Boton></>}>
        {anular && <label className="field"><span className="field__label">Motivo</span>
          <input className="field__input" autoFocus maxLength={300} value={anular.motivo} onChange={(e) => setAnular({ ...anular, motivo: e.target.value })} /></label>}
      </Dialogo>

      <Tarjeta padding="none">
        {cargaError ? <Vacio titulo="No se pudo cargar" detalle={cargaError} onReintentar={cargar} />
          : lista === null ? <TablaEsqueleto columnas={8} />
          : !filas.length ? <Vacio titulo={`Sin pagos en ${MESES[mes - 1].toLowerCase()} ${anio}`} icono="wallet" /> : (
          <div className="table-wrap"><table className="table">
            <thead><tr><th>Código</th><th>Tipo</th><th>Concepto</th><th>Fecha</th><th>Origen</th><th>Medio</th><th className="t-right">Monto</th><th>Usuario</th><th>Estado</th><th /></tr></thead>
            <tbody>{filas.map((p) => (
              <tr key={p.codigo}>
                <td><strong>{p.codigo}</strong></td>
                <td>{CLASES[claseDe(p)]}{p.tipoGastoNombre && <div className="t-muted">{p.tipoGastoNombre}</div>}</td>
                <td>{p.concepto}{p.cif && <><br /><small className="t-muted">{p.cif}</small></>}
                  {(p.docTipo || p.autorizadoPor) && <div className="t-muted">{[[p.docTipo, p.docSerie, p.docNumero].filter(Boolean).join(' '), p.autorizadoPor && `autorizó ${p.autorizadoPor}`].filter(Boolean).join(' · ')}</div>}</td>
                <td>{p.fecha}</td>
                <td>{p.caja === 'CHICA' ? `Caja chica ${p.apertura ?? ''}` : 'Caja grande'}</td>
                <td>{p.medio.toLowerCase()}{p.nroOperacion ? ` · ${p.nroOperacion}` : ''}{p.comprobanteUrl && <> · <VerComprobante url={p.comprobanteUrl} texto="comprobante" /></>}</td>
                <td className="t-right">{money(p.monto)}</td><td>{p.usuario}</td>
                <td>{p.estado === 'VIGENTE' ? <Insignia tono="ok">Vigente</Insignia> : <Insignia tono="neutral">Anulado</Insignia>}</td>
                <td>{paga && p.estado === 'VIGENTE' && <Boton size="sm" onClick={() => setAnular({ codigo: p.codigo, motivo: '' })}>Anular</Boton>}</td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </Tarjeta>
    </>
  );
}
