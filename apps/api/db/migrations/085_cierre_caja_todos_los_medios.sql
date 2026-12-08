-- Pedido del ing (08/12/2026): al cerrar la caja chica se cierra todo, el efectivo y también Yape, transferencias y demás.
-- Lo que no es efectivo queda como una rendición ya recibida, ligada a la caja que la cerró (para su liquidación impresa).
ALTER TABLE core.rendicion_cobranza ADD COLUMN IF NOT EXISTS apertura_id uuid REFERENCES core.caja_apertura(id);
CREATE INDEX IF NOT EXISTS ix_rendicion_apertura ON core.rendicion_cobranza (apertura_id) WHERE apertura_id IS NOT NULL;
