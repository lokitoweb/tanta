-- Pedido del ing (06/12/2026): un pedido confirmado que no se pudo producir en su turno no queda atascado; entra en la hoja actual.
-- Atrasado = ya terminó la ventana del turno que debía producirlo (sin turno u horario: ya pasó su día de entrega).
CREATE OR REPLACE FUNCTION core.pedido_atrasado(p_fecha date, p_turno text) RETURNS boolean AS $$
  SELECT coalesce(
    (SELECT (now() AT TIME ZONE 'America/Lima') >= (p_fecha
              - CASE WHEN t.dia_anterior THEN 1 ELSE 0 END
              + CASE WHEN t.hora_inicio IS NOT NULL AND t.hora_fin <= t.hora_inicio THEN 1 ELSE 0 END) + t.hora_fin::time
       FROM core.turno_produccion t WHERE t.codigo = p_turno AND t.hora_fin IS NOT NULL),
    p_fecha < core.hoy_lima())
$$ LANGUAGE sql STABLE;
