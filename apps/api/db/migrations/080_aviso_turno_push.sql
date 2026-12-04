-- Informe QA/UX (03/12/2026): el aviso a los clientes para pedir es una notificación push (noche desde las 20:00, día desde
-- las 07:00, horas de Maestros → Catálogos → Turnos de producción). Una por turno y día: este registro evita repetirla
-- aunque la API se reinicie o haya varias instancias.
CREATE TABLE IF NOT EXISTS core.aviso_turno_enviado (
  turno     text NOT NULL REFERENCES core.turno_produccion(codigo),
  dia       date NOT NULL,
  enviado_en timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (turno, dia)
);
