-- Informe del ing (01/12/2026), 2.3: el efectivo que cobra en tienda quien tiene su caja chica abierta entra a esa caja
-- (no a la rendición del día); de ahí salen los gastos menores y, al cerrarla, lo contado pasa a caja grande.
-- Yape, transferencias y demás siguen yendo a su cuenta de caja grande al rendirse. Sin caja abierta, todo igual que antes.
ALTER TABLE core.cobranza ADD COLUMN IF NOT EXISTS apertura_id uuid REFERENCES core.caja_apertura(id);
CREATE INDEX IF NOT EXISTS ix_cobranza_apertura ON core.cobranza (apertura_id) WHERE apertura_id IS NOT NULL;

-- Un solo lugar para todos los caminos que registran un cobro (Cobranza, entrega del pedido, cobro suelto).
-- FOR SHARE: si la caja se está cerrando en ese momento, espera; ya cerrada, el cobro va a la rendición.
CREATE OR REPLACE FUNCTION core.cobranza_a_caja_chica() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.apertura_id IS NULL AND EXISTS (SELECT 1 FROM core.medio_pago WHERE codigo = NEW.medio AND caja_chica) THEN
    SELECT id INTO NEW.apertura_id FROM core.caja_apertura
     WHERE estado = 'ABIERTA' AND abierta_por = NEW.registrado_por ORDER BY abierta_en DESC LIMIT 1 FOR SHARE;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS tg_cobranza_caja_chica ON core.cobranza;
CREATE TRIGGER tg_cobranza_caja_chica BEFORE INSERT ON core.cobranza FOR EACH ROW EXECUTE FUNCTION core.cobranza_a_caja_chica();

-- Saldo de la caja chica: fondo + cobros en tienda − pagos a proveedores − gastos.
CREATE OR REPLACE FUNCTION core.saldo_caja(p_apertura uuid) RETURNS numeric LANGUAGE sql STABLE AS $$
  SELECT a.monto_inicial
       + coalesce((SELECT sum(b.monto) FROM core.cobranza b WHERE b.apertura_id = a.id AND b.estado = 'VIGENTE'), 0)
       - coalesce((SELECT sum(p.monto) FROM core.pago_compra p WHERE p.apertura_id = a.id AND p.estado = 'VIGENTE'), 0)
       - coalesce((SELECT sum(g.monto) FROM core.pago_costo g WHERE g.apertura_id = a.id AND g.estado = 'VIGENTE'), 0)
  FROM core.caja_apertura a WHERE a.id = p_apertura
$$;
