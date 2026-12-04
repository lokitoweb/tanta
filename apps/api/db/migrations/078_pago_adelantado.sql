-- Informe QA/UX (REQ-VEN-01, 03/12/2026): pago por adelantado de un pedido aún no entregado.
-- El adelanto se guarda como cuenta por cobrar del pedido (sin venta todavía) con lo pagado y saldo 0: el cliente no
-- queda debiendo antes del despacho. Al despachar, esa misma cuenta pasa a la venta con su total y el saldo es lo que falte.
ALTER TABLE core.cuenta_por_cobrar ADD COLUMN IF NOT EXISTS pedido_id uuid REFERENCES core.pedido(id);
CREATE INDEX IF NOT EXISTS ix_cxc_pedido ON core.cuenta_por_cobrar (pedido_id) WHERE pedido_id IS NOT NULL;
