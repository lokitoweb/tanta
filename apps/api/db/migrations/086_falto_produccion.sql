-- Pedido del ing (08/12/2026): un pedido cuyo lote se cerró sin alcanzarle el pan no queda en el aire «En producción»:
-- vuelve a Confirmado (Pedidos pendientes) y entra en la siguiente hoja. Aquí queda el lote en que faltó.
ALTER TABLE core.pedido ADD COLUMN IF NOT EXISTS falto_lote text;
