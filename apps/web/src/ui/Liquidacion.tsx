import { useApp } from '@/core/app-state';
import { imprimirSolo } from '@/core/exportar';
import { money } from '@/core/format';
import { Dialogo } from './Dialogo';
import { Boton } from './primitives';

export interface SeccionLiquidacion { titulo: string; filas: Array<[string, number]>; total?: string }

/**
 * Documento imprimible con firma (informe del ing, 01/12/2026): la liquidación del vendedor que avala lo recibido en Cobranza
 * y el cierre de caja chica de tienda. Mismo membrete que el estado de cuenta; se imprime o se guarda como PDF.
 */
export function DialogoLiquidacion({ abierto, titulo, archivo, datos, secciones, resumen, nota, firmas, onCerrar }: {
  abierto: boolean; titulo: string; archivo: string; datos: Array<[string, string]>; secciones: SeccionLiquidacion[];
  resumen: Array<[string, number, boolean?]>; nota?: string | null; firmas: string[]; onCerrar: () => void;
}) {
  const n = useApp().dataset.negocio;
  return (
    <Dialogo abierto={abierto} titulo={titulo} onCerrar={onCerrar}
      acciones={<><Boton icono="report" onClick={() => imprimirSolo('liquidacion', archivo)}>Imprimir / PDF</Boton><Boton variant="primary" onClick={onCerrar}>Cerrar</Boton></>}>
      <div id="liquidacion" className="edc liq">
        <header className="edc__membrete">
          <div>
            <strong className="edc__empresa">{n.nombre}</strong>
            <span>RUC {n.ruc}{n.direccion ? ` · ${n.direccion}` : ''}</span>
          </div>
          <div className="edc__doc"><span className="edc__etiqueta">{titulo}</span><span>Impreso el {new Date().toLocaleString('es-PE', { dateStyle: 'short', timeStyle: 'short' })}</span></div>
        </header>
        <dl className="liq__datos">{datos.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
        {secciones.map((s) => (
          <table key={s.titulo} className="table table--compacta liq__tabla">
            <thead><tr><th>{s.titulo}</th><th className="t-right">Monto</th></tr></thead>
            <tbody>{s.filas.length ? s.filas.map(([c, m], i) => <tr key={i}><td>{c}</td><td className="t-right">{money(m)}</td></tr>)
              : <tr><td className="t-muted" colSpan={2}>Sin movimientos</td></tr>}</tbody>
            {s.total && <tfoot><tr><td><strong>{s.total}</strong></td><td className="t-right"><strong>{money(s.filas.reduce((a, [, m]) => a + m, 0))}</strong></td></tr></tfoot>}
          </table>
        ))}
        <table className="table table--compacta liq__resumen"><tbody>
          {resumen.map(([c, m, fuerte]) => <tr key={c}><td>{fuerte ? <strong>{c}</strong> : c}</td><td className="t-right">{fuerte ? <strong>{money(m)}</strong> : money(m)}</td></tr>)}
        </tbody></table>
        {nota && <p className="edc__nota">{nota}</p>}
        <div className="liq__firmas">{firmas.map((f) => <div key={f}><span />{f}</div>)}</div>
      </div>
    </Dialogo>
  );
}
