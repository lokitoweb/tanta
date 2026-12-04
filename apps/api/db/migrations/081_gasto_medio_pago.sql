-- Informe QA #02, caso 01: todo gasto identifica su medio de pago (Efectivo, Yape, Plin, Transferencia…).
-- El gasto en efectivo sale de la caja chica abierta; el de Yape, Plin o transferencia (con n.° de operación) sale de la cuenta
-- de caja grande vinculada a ese medio y no descuenta el efectivo de la caja. Los dos quedan en la liquidación del día.
-- Saldo de la caja chica: fondo + cobros en tienda − pagos a proveedores − gastos en efectivo (los que no salen de una cuenta).
CREATE OR REPLACE FUNCTION core.saldo_caja(p_apertura uuid) RETURNS numeric LANGUAGE sql STABLE AS $$
  SELECT a.monto_inicial
       + coalesce((SELECT sum(b.monto) FROM core.cobranza b WHERE b.apertura_id = a.id AND b.estado = 'VIGENTE'), 0)
       - coalesce((SELECT sum(p.monto) FROM core.pago_compra p WHERE p.apertura_id = a.id AND p.estado = 'VIGENTE'), 0)
       - coalesce((SELECT sum(g.monto) FROM core.pago_costo g WHERE g.apertura_id = a.id AND g.estado = 'VIGENTE' AND g.cuenta_caja IS NULL), 0)
  FROM core.caja_apertura a WHERE a.id = p_apertura
$$;
