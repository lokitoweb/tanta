-- Informe final del ing (18/12/2026), REQ-05/06: «Pagos de costos» y «Gastos» son una sola opción, «Pago de caja».
-- Quedan las dos filas (cada una con su permiso: quien paga y quien solo registra gastos) apuntando a la misma pantalla;
-- el menú muestra una sola vez cada dirección.
UPDATE core.navegacion SET etiqueta = 'Pago de caja', ruta = '/finanzas/pago-caja' WHERE id IN ('n-pagos-costos', 'n-gastos');
