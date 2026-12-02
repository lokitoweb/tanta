-- El margen de una venta es informativo: nunca debe impedir venderla. Con numeric(9,6) (máx. ±999) una venta se rechazaba
-- («valor fuera de rango») si el costo del pan quedaba muy por encima del precio, p. ej. a inicio de mes, cuando el costo
-- indirecto se reparte entre poca producción. Se amplía sin cambiar ningún dato.
ALTER TABLE core.venta ALTER COLUMN margen TYPE numeric(18,6);
ALTER TABLE core.venta_detalle ALTER COLUMN margen TYPE numeric(18,6);
