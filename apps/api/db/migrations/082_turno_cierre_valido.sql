-- Informe del ing (05/12/2026): un lote cerrado ANTES de la hora de inicio de su turno (p. ej. el turno día del 05/12
-- cerrado el 04/12, antes de que existiera el bloqueo por horario) no cuenta como «turno cerrado»: la tarde de ese día
-- sigue recibiendo pedidos y el maestro puede cerrar el turno a su hora. Hoy ya no se puede cerrar antes de hora.
CREATE OR REPLACE FUNCTION core.entrega_libre(p_fecha date, p_turno text) RETURNS date AS $$
  SELECT coalesce((SELECT min(d)::date FROM generate_series(p_fecha, p_fecha + 60, interval '1 day') d
                   WHERE NOT EXISTS (
                     SELECT 1 FROM core.hoja_produccion h LEFT JOIN core.turno_produccion t ON t.codigo = p_turno
                     WHERE h.fecha = d::date AND (p_turno IS NULL OR h.turno IS NULL OR h.turno = p_turno)
                       AND (t.hora_inicio IS NULL OR (h.creado_en AT TIME ZONE 'America/Lima')
                            >= (d::date - CASE WHEN t.dia_anterior THEN 1 ELSE 0 END) + t.hora_inicio::time))), p_fecha)
$$ LANGUAGE sql STABLE;
