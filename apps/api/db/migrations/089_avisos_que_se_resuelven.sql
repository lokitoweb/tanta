-- Informe final del ing (18/12/2026), REQ-02: la campana se quedaba en «99+» porque ningún aviso se marcaba solo al atenderse.
-- ref = de qué asunto es el aviso (pedido:PED-…, requisicion:REQ-…, deuda:COM-…): al resolverse, sus avisos pendientes quedan leídos.
ALTER TABLE core.notificacion ADD COLUMN IF NOT EXISTS ref text;
CREATE INDEX IF NOT EXISTS ix_notificacion_ref ON core.notificacion (ref) WHERE leida_en IS NULL AND ref IS NOT NULL;
-- Lo que ya se atendió antes de este cambio: pedidos que ya pasaron de estado, requisiciones atendidas y deudas pagadas.
UPDATE core.notificacion n SET leida_en = now() WHERE n.leida_en IS NULL AND n.tipo = 'pedido' AND n.ruta = '/ventas/pedidos'
  AND EXISTS (SELECT 1 FROM core.pedido p WHERE n.titulo LIKE p.codigo || ' ·%'
    AND ((n.cuerpo LIKE 'Pedido nuevo por confirmar%' OR n.cuerpo LIKE 'Tomó una oferta%') AND p.estado <> 'REGISTRADO'
      OR n.cuerpo LIKE 'Pedido confirmado para producir%' AND p.estado <> 'CONFIRMADO'
      OR n.cuerpo LIKE 'Pedido listo para despachar%' AND p.estado <> 'LISTO'));
UPDATE core.notificacion n SET leida_en = now() WHERE n.leida_en IS NULL AND n.tipo = 'requisicion'
  AND EXISTS (SELECT 1 FROM core.requisicion q JOIN core.orden_produccion o ON o.id = q.op_id WHERE n.titulo = 'Requisición de ' || o.codigo AND q.estado NOT IN ('PENDIENTE', 'PARCIAL'));
UPDATE core.notificacion n SET leida_en = now() WHERE n.leida_en IS NULL AND n.tipo = 'compra'
  AND EXISTS (SELECT 1 FROM core.compra k WHERE n.titulo = 'Deuda ' || k.codigo || ' por pagar' AND k.estado_pago = 'PAGADO');
