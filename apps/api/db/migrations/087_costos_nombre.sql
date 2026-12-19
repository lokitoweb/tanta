-- Informe final del ing (18/12/2026), REQ-07: «Costos indirectos» se llama «Costos» en todo el sistema.
UPDATE core.navegacion SET etiqueta = 'Costos' WHERE id = 'n-cif';
UPDATE core.parametro SET descripcion = replace(descripcion, 'costos indirectos', 'costos') WHERE descripcion ILIKE '%costos indirectos%';
