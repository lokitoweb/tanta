-- Informe QA/UX (03/12/2026), turnos de producción (respuesta del ing.):
--   DÍA 06:00–15:00 produce lo que se entrega en la tarde; NOCHE 20:00–06:00 produce lo que se entrega a la mañana siguiente.
--   El cliente elige si quiere su pedido en la mañana o en la tarde; eso define el turno que lo produce.
--   Cerrado el turno por el maestro (ya hay hoja de ese turno y fecha), los pedidos nuevos pasan al mismo turno del día siguiente.
--   Aviso a los clientes para pedir: NOCHE desde las 20:00, DÍA desde las 07:00, hasta el fin del turno.
-- Todo administrable en Maestros → Catálogos → Turnos de producción.
ALTER TABLE core.turno_produccion
  ADD COLUMN IF NOT EXISTS entrega      text,                          -- lo que elige el cliente: «Mañana», «Tarde»
  ADD COLUMN IF NOT EXISTS dia_anterior boolean NOT NULL DEFAULT false, -- se produce la víspera de la entrega (NOCHE)
  ADD COLUMN IF NOT EXISTS hora_inicio  text CHECK (hora_inicio ~ '^([01]\d|2[0-3]):[0-5]\d$'),
  ADD COLUMN IF NOT EXISTS hora_fin     text CHECK (hora_fin ~ '^([01]\d|2[0-3]):[0-5]\d$'),
  ADD COLUMN IF NOT EXISTS aviso_desde  text CHECK (aviso_desde ~ '^([01]\d|2[0-3]):[0-5]\d$');                           -- desde qué hora se avisa a los clientes

UPDATE core.turno_produccion SET nombre = CASE WHEN nombre = 'Mañana' THEN 'Día' ELSE nombre END,
  entrega = coalesce(entrega, 'Tarde'), hora_inicio = coalesce(hora_inicio, '06:00'), hora_fin = coalesce(hora_fin, '15:00'), aviso_desde = coalesce(aviso_desde, '07:00')
  WHERE codigo = 'MANANA';
UPDATE core.turno_produccion SET entrega = coalesce(entrega, 'Mañana'), dia_anterior = true,
  hora_inicio = coalesce(hora_inicio, '20:00'), hora_fin = coalesce(hora_fin, '06:00'), aviso_desde = coalesce(aviso_desde, '20:00')
  WHERE codigo = 'NOCHE';

-- Turno que produce el pedido (según la franja de entrega que eligió el cliente). NULL: pedido anterior, entra a la primera hoja de su fecha.
ALTER TABLE core.pedido ADD COLUMN IF NOT EXISTS turno text REFERENCES core.turno_produccion(codigo);

-- Primera fecha de entrega cuyo turno aún no se cierra: una hoja de ese turno (o una sin turno) cierra la fecha solo para ese turno.
CREATE OR REPLACE FUNCTION core.entrega_libre(p_fecha date, p_turno text) RETURNS date AS $$
  SELECT coalesce((SELECT min(d)::date FROM generate_series(p_fecha, p_fecha + 60, interval '1 day') d
                   WHERE NOT EXISTS (SELECT 1 FROM core.hoja_produccion h WHERE h.fecha = d::date AND (p_turno IS NULL OR h.turno IS NULL OR h.turno = p_turno))), p_fecha)
$$ LANGUAGE sql STABLE;
