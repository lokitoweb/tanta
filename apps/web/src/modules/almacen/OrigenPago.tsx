import { useEffect, useState } from 'react';
import { api } from '@/core/api';
import { money } from '@/core/format';
import type { MedioPago } from '@/core/catalogos';

export interface Origen { caja: 'CHICA' | 'GRANDE'; aperturaCodigo: string; cuentaCaja: string }
interface Abierta { codigo: string; saldo: number; abiertaPor: string; propia?: boolean }
/** saldo: solo llega a quien ve la caja grande; al pagar no se muestra. */
interface Cuenta { codigo: string; nombre: string; saldo?: number }

/** Cajas abiertas y cuentas de caja grande con su saldo, para elegir de dónde sale un pago. */
export function useCajas(activo: boolean) {
  const [abiertas, setAbiertas] = useState<Abierta[]>([]);
  const [cuentas, setCuentas] = useState<Cuenta[]>([]);
  const [error, setError] = useState<string | null>(null);
  const cargar = () => {
    if (!activo) return;
    // Cada lista por separado: quien solo paga desde su caja chica (vendedor) no ve las cuentas de caja grande.
    api<{ abiertas: Abierta[] }>('/cajas/chica').then((c) => { setAbiertas(c.abiertas ?? []); setError(null); }).catch((e) => setError(e instanceof Error ? e.message : 'No se pudieron leer las cajas.'));
    api<Cuenta[]>('/caja-grande/cuentas').then(setCuentas).catch(() => setCuentas([]));
  };
  useEffect(cargar, [activo]); // eslint-disable-line react-hooks/exhaustive-deps
  return { abiertas, cuentas, error, recargar: cargar };
}

/** Origen inicial de un pago: caja grande, con la cuenta del medio (sin cuenta asignada, se elige). */
export const origenInicial = (cuentas: Cuenta[], medio?: MedioPago): Origen =>
  ({ caja: 'GRANDE', aperturaCodigo: '', cuentaCaja: medio?.cuentaCaja ?? '' });

/** Cuánto hay disponible en el origen elegido (para avisar antes de enviar). */
export function disponible(o: Origen, cajas: { abiertas: Abierta[]; cuentas: Cuenta[] }) {
  if (o.caja === 'CHICA') {
    const a = cajas.abiertas.find((x) => x.codigo === o.aperturaCodigo);
    return a ? { saldo: a.saldo, nombre: `la caja chica ${a.codigo}` } : null;
  }
  // Caja grande: si alcanza lo valida el servidor al registrar (sin mostrar cuánto hay).
  const k = cajas.cuentas.find((x) => x.codigo === o.cuentaCaja);
  return k ? { saldo: Number.POSITIVE_INFINITY, nombre: k.nombre } : null;
}

/**
 * Caja (grande o chica) y de dónde sale el dinero. Caja grande (Informe del ing, 04/12/2026): la cuenta es la raíz y el medio
 * cuelga de ella, así que se elige en un solo campo «Paga con» (Yape · BCP Cuenta soles); la cuenta sale del medio («Llega a»
 * en Medios de pago). Sin saldos a la vista. Caja chica: medio y caja abierta, como antes.
 */
export function SelectorOrigen({ valor, onChange, cajas, medios, medio, onMedio, soloChica = false }: {
  soloChica?: boolean; valor: Origen; onChange: (o: Origen) => void; cajas: { abiertas: Abierta[]; cuentas: Cuenta[] };
  medios: MedioPago[]; medio: string; onMedio: (m: string) => void;
}) {
  // Desde la caja chica: su efectivo o un medio con n.° de operación (Yape, transferencia), que sale de su cuenta.
  const deCaja = (c: string) => medios.filter((m) => c !== 'CHICA' || m.cajaChica || m.requiereOperacion);
  const cambiarCaja = (caja: 'CHICA' | 'GRANDE') => {
    const ms = deCaja(caja);
    const m = ms.some((x) => x.codigo === medio) ? medio : (ms[0]?.codigo ?? '');
    onMedio(m);
    const propia = cajas.abiertas.find((a) => a.propia) ?? cajas.abiertas[0];
    onChange({ caja, aperturaCodigo: caja === 'CHICA' ? (propia?.codigo ?? '') : '',
      cuentaCaja: caja === 'GRANDE' ? (medios.find((x) => x.codigo === m)?.cuentaCaja ?? cajas.cuentas[0]?.codigo ?? '') : '' });
  };
  return (
    <>
      <label className="field"><span className="field__label">Caja</span>
        <select className="field__input" value={valor.caja} onChange={(e) => cambiarCaja(e.target.value as 'CHICA' | 'GRANDE')}>
          {!soloChica && <option value="GRANDE">Caja grande</option>}
          <option value="CHICA" disabled={!cajas.abiertas.length}>Caja chica{cajas.abiertas.length ? '' : ' (ninguna abierta)'}</option>
        </select></label>
      {valor.caja === 'GRANDE' ? (<>
        <label className="field field--ancho"><span className="field__label">Paga con</span>
          <select className="field__input" value={medio} onChange={(e) => {
            onMedio(e.target.value);
            const cta = medios.find((x) => x.codigo === e.target.value)?.cuentaCaja;
            onChange({ ...valor, cuentaCaja: cta ?? '' });
          }}>
            {medios.map((m) => <option key={m.codigo} value={m.codigo}>{m.nombre} · {cajas.cuentas.find((k) => k.codigo === m.cuentaCaja)?.nombre ?? 'elige la cuenta'}</option>)}
          </select>
          <span className="field__ayuda">Sale del saldo de esa cuenta; al registrar se valida que alcance.</span></label>
        {/* Un medio sin cuenta asignada (Medios de pago → «Llega a» vacío): se elige la cuenta aquí. */}
        {!medios.find((m) => m.codigo === medio)?.cuentaCaja && (
          <label className="field field--ancho"><span className="field__label">Sale de la cuenta</span>
            <select className="field__input" value={valor.cuentaCaja} onChange={(e) => onChange({ ...valor, cuentaCaja: e.target.value })}>
              <option value="">Elige</option>
              {cajas.cuentas.map((k) => <option key={k.codigo} value={k.codigo}>{k.nombre}</option>)}
            </select></label>
        )}
      </>) : (<>
      <label className="field"><span className="field__label">Medio</span>
        <select className="field__input" value={medio} onChange={(e) => onMedio(e.target.value)}>
          {deCaja(valor.caja).map((m) => <option key={m.codigo} value={m.codigo}>{m.nombre}</option>)}
        </select></label>
        <label className="field field--ancho"><span className="field__label">Caja chica</span>
          <select className="field__input" value={valor.aperturaCodigo} onChange={(e) => onChange({ ...valor, aperturaCodigo: e.target.value })}>
            {cajas.abiertas.map((a) => <option key={a.codigo} value={a.codigo}>{a.codigo} · {a.abiertaPor} · {money(a.saldo)} disponible</option>)}
          </select></label>
      </>)}
    </>
  );
}
