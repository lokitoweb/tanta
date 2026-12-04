import 'package:flutter/material.dart';
import '../core/api.dart';
import '../core/catalogos.dart';
import '../core/tema.dart';
import '../core/tokens.dart';
import '../ui/comunes.dart';

/// Carrito del cliente (PED-02): compartido por el catálogo, "Mis pedidos" (Repetir) y la confirmación.
/// productoId → cantidad. Vive mientras la app está abierta.
final carrito = ValueNotifier<Map<String, int>>({});

/// Promociones vigentes como productos del carrito (clave promo:id): salen del stock y con precio propio.
final promociones = ValueNotifier<List<Map<String, dynamic>>>(const []);
const _prefijoPromo = 'promo:';

void ponerEnCarrito(String id, int cantidad) {
  final c = Map<String, int>.from(carrito.value);
  if (cantidad <= 0) {
    c.remove(id);
  } else {
    c[id] = cantidad;
  }
  carrito.value = c;
}

/// Tope de cantidad: lo que queda de una oferta, o el máximo por línea que acepta el servidor.
int maximoDe(Map<String, dynamic>? p) {
  final d = (p?['disponible'] as num?)?.floor();
  return p?['promocionId'] != null && d != null ? d.clamp(1, 10000) : 10000;
}

/// Base + IGV = total por línea (RN-31): el precio con IGV y el neto vienen del servidor.
({double base, double igv, double total}) totalesCarrito(List<Map<String, dynamic>> productos) {
  double base = 0, total = 0;
  for (final e in carrito.value.entries) {
    final p = productos.where((x) => x['id'] == e.key).firstOrNull;
    if (p == null) continue;
    total += e.value * ((p['precioConIgv'] as num?)?.toDouble() ?? 0);
    base += e.value * ((p['precioNeto'] as num?)?.toDouble() ?? 0);
  }
  base = (base * 100).roundToDouble() / 100;
  total = (total * 100).roundToDouble() / 100;
  return (base: base, igv: ((total - base) * 100).roundToDouble() / 100, total: total);
}

/// A04: catálogo para el cliente con búsqueda, categorías, detalle y carrito.
class Catalogo extends StatefulWidget {
  const Catalogo({super.key, required this.datos});
  final Map<String, dynamic> datos;

  @override
  State<Catalogo> createState() => _CatalogoState();
}

class _CatalogoState extends State<Catalogo> {
  String _categoria = 'todas';
  String _buscar = '';

  List<Map<String, dynamic>> get _soloProductos => (widget.datos['productos'] as List? ?? const [])
      .cast<Map<String, dynamic>>()
      // Los intermedios (masa madre) no se venden.
      .where((p) => (p['estado'] == null || p['estado'] == 'ACTIVO') && p['insumoId'] == null).toList();
  List<Map<String, dynamic>> get _productos => [..._soloProductos, ...promociones.value];

  @override
  void initState() {
    super.initState();
    Api.instancia.promocionesVigentes().then((l) {
      if (!mounted) return;
      setState(() => promociones.value = [
        for (final x in l.cast<Map<String, dynamic>>())
          {...x, 'id': '$_prefijoPromo${x['id']}', 'promocionId': x['id'], 'nombre': x['titulo']},
      ]);
    }).catchError((_) {});
  }

  /// Respuesta del ingeniero: la oferta se pide al vendedor; el cliente ve el precio y cuánto queda.
  bool _soloAviso(Map<String, dynamic> p) => p['promocionId'] != null && p['pedible'] != true;
  void _avisoVendedor() => ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('Esta oferta se pide a tu vendedor: llámalo o escríbele y él te la separa.')));

  /// A05: detalle con selector de cantidad.
  Future<void> _detalle(Map<String, dynamic> p) async {
    var cantidad = carrito.value[p['id']] ?? 1;
    final ok = await showModalBottomSheet<bool>(
      context: context, isScrollControlled: true,
      builder: (ctx) => StatefulBuilder(builder: (ctx, set) {
        final precio = (p['precioConIgv'] as num?)?.toDouble() ?? 0;
        final peso = p['pesoMasaG'] as num?;
        final anticipacion = (p['anticipacionHoras'] as num?) ?? 0;
        return Padding(
          // El teclado (al escribir la cantidad) empuja la hoja hacia arriba en vez de taparla.
          padding: EdgeInsets.fromLTRB(20, 20, 20, 28 + MediaQuery.of(ctx).viewPadding.bottom + MediaQuery.viewInsetsOf(ctx).bottom),
          child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text('${p['nombre']}', style: estiloDisplay.copyWith(fontSize: 22)),
            const SizedBox(height: 4),
            Text([
              'Precio por ${'${p['unidad']}'.toLowerCase()}: ${dinero(precio)} (incluye IGV)',
              if (peso != null && peso > 0) 'Peso aprox. ${peso.round()} g',
              if (anticipacion > 0) 'Se pide con $anticipacion h de anticipación',
            ].join('\n'), style: const TextStyle(color: TantaColors.textMuted, height: 1.5)),
            const SizedBox(height: 18),
            Row(children: [
              SelectorCantidad(valor: cantidad, maximo: maximoDe(p), onCambio: (n) => set(() => cantidad = n)),
              const Spacer(),
              Flexible(child: FittedBox(fit: BoxFit.scaleDown, child: Text(dinero(precio * cantidad), style: estiloDisplay.copyWith(fontSize: 18)))),
            ]),
            if (p['promocionId'] != null) Padding(padding: const EdgeInsets.only(top: 6),
                child: Text('Quedan ${maximoDe(p)} en oferta', style: const TextStyle(fontSize: 12.5, color: TantaColors.textMuted))),
            const SizedBox(height: 18),
            if (_soloAviso(p)) ...[
              const Text('Esta oferta se pide a tu vendedor: llámalo o escríbele y él te la separa.', style: TextStyle(fontWeight: FontWeight.w600)),
              const SizedBox(height: 10),
              SizedBox(width: double.infinity, child: OutlinedButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('Entendido'))),
            ] else
            SizedBox(width: double.infinity, child: FilledButton(onPressed: () => Navigator.pop(ctx, true), child: const Text('Agregar al pedido'))),
          ]),
        );
      }),
    );
    if (ok == true) ponerEnCarrito('${p['id']}', cantidad);
  }

  Future<void> _repetir() async {
    final aviso = ScaffoldMessenger.of(context);
    try {
      final pedidos = await Api.instancia.misPedidos();
      if (pedidos.isEmpty) { aviso.showSnackBar(const SnackBar(content: Text('Aún no tienes pedidos'))); return; }
      repetirPedido(pedidos.first as Map<String, dynamic>, _productos);
      aviso.showSnackBar(SnackBar(content: Text('Carrito listo con el pedido ${(pedidos.first as Map)['codigo']} a precios de hoy')));
    } catch (_) {
      aviso.showSnackBar(const SnackBar(content: Text('Sin conexión: intenta de nuevo')));
    }
  }

  @override
  Widget build(BuildContext context) {
    final productos = _productos;
    final categorias = (widget.datos['categorias'] as List? ?? const []).cast<Map<String, dynamic>>();
    final filtrados = _soloProductos.where((p) => (_categoria == 'todas' || p['categoriaId'] == _categoria)
        && '${p['nombre']}'.toLowerCase().contains(_buscar.toLowerCase())).toList();

    return ValueListenableBuilder<Map<String, int>>(
      valueListenable: carrito,
      builder: (context, c, _) {
        final items = c.values.fold<int>(0, (s, v) => s + v);
        final t = totalesCarrito(productos);
        final etiquetaCat = _categoria == 'todas' ? 'Todo'
            : '${categorias.where((x) => x['id'] == _categoria).firstOrNull?['nombre'] ?? 'Todo'}';
        return Column(children: [
          // Una sola línea (Android e iOS): buscador, categoría y repetir el último pedido.
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 10, 16, 12),
            child: SizedBox(
              height: 48,
              child: Row(children: [
                Expanded(child: TextField(
                  onChanged: (v) => setState(() => _buscar = v),
                  textInputAction: TextInputAction.search,
                  decoration: const InputDecoration(prefixIcon: Icon(Icons.search, size: 20), hintText: 'Buscar pan', isDense: true,
                      contentPadding: EdgeInsets.symmetric(vertical: 12)),
                )),
                const SizedBox(width: 8),
                PopupMenuButton<String>(
                  tooltip: 'Categoría',
                  initialValue: _categoria,
                  onSelected: (v) => setState(() => _categoria = v),
                  shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(8)),
                  itemBuilder: (_) => [
                    _opcion('todas', 'Todo'),
                    for (final x in categorias) _opcion(x['id'] as String, x['nombre'] as String),
                  ],
                  child: AnimatedContainer(
                    duration: const Duration(milliseconds: 180),
                    height: 48,
                    constraints: const BoxConstraints(maxWidth: 130),
                    padding: const EdgeInsets.symmetric(horizontal: 14),
                    decoration: BoxDecoration(
                      color: _categoria == 'todas' ? TantaColors.ink800 : TantaColors.honey500,
                      borderRadius: BorderRadius.circular(8),
                    ),
                    child: Row(mainAxisSize: MainAxisSize.min, children: [
                      Flexible(child: Text(etiquetaCat, overflow: TextOverflow.ellipsis,
                          style: const TextStyle(color: TantaColors.cream50, fontWeight: FontWeight.w600, fontSize: 13))),
                      const SizedBox(width: 4),
                      const Icon(Icons.expand_more, size: 18, color: TantaColors.cream50),
                    ]),
                  ),
                ),
                const SizedBox(width: 8),
                SizedBox(
                  width: 48, height: 48,
                  child: IconButton.outlined(
                    tooltip: 'Repetir mi último pedido',
                    style: IconButton.styleFrom(
                      backgroundColor: TantaColors.surfaceCard,
                      side: const BorderSide(color: TantaColors.borderDefault),
                      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(8)),
                    ),
                    onPressed: _repetir,
                    icon: const Icon(Icons.replay_rounded, size: 20, color: TantaColors.ink800),
                  ),
                ),
              ]),
            ),
          ),
          if (promociones.value.isNotEmpty) SizedBox(
            height: 92,
            child: ListView(scrollDirection: Axis.horizontal, padding: const EdgeInsets.fromLTRB(16, 0, 16, 10), children: [
              for (final x in promociones.value) Container(
                width: 250,
                margin: const EdgeInsets.only(right: 10),
                padding: const EdgeInsets.fromLTRB(12, 8, 4, 8),
                decoration: BoxDecoration(color: TantaColors.surfaceCard, borderRadius: BorderRadius.circular(8), border: Border.all(color: TantaColors.honey500)),
                child: Row(children: [
                  Expanded(child: Column(crossAxisAlignment: CrossAxisAlignment.start, mainAxisAlignment: MainAxisAlignment.center, children: [
                    Text('${x['titulo']}', maxLines: 1, overflow: TextOverflow.ellipsis, style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w700)),
                    Text('${x['producto']} · ${dinero((x['precioConIgv'] as num).toDouble())}', maxLines: 1, overflow: TextOverflow.ellipsis, style: const TextStyle(fontSize: 12)),
                    Text('Quedan ${x['disponible']}', style: const TextStyle(fontSize: 11, color: TantaColors.textMuted)),
                  ])),
                  IconButton(
                    tooltip: 'Agregar',
                    icon: const Icon(Icons.add_circle_outline),
                    onPressed: (c[x['id']] ?? 0) >= (x['disponible'] as num) ? null : () => ponerEnCarrito('${x['id']}', (c[x['id']] ?? 0) + 1),
                  ),
                ]),
              ),
            ]),
          ),
          Expanded(
            child: filtrados.isEmpty
                ? SingleChildScrollView(child: productos.isEmpty
                    ? const VacioMensaje('Todavía no hay panes a la venta. Vuelve más tarde.', icono: Icons.bakery_dining_outlined)
                    : VacioMensaje(_buscar.trim().isEmpty ? 'No hay panes en esta categoría' : 'No hay panes con ese nombre', icono: Icons.search_off))
                : GridView.builder(
                    padding: const EdgeInsets.fromLTRB(16, 4, 16, 120),
                    gridDelegate: const SliverGridDelegateWithMaxCrossAxisExtent(maxCrossAxisExtent: 230, mainAxisSpacing: 14, crossAxisSpacing: 14, childAspectRatio: 0.78),
                    itemCount: filtrados.length,
                    itemBuilder: (context, i) {
                      final p = filtrados[i];
                      return _Producto(
                        p: p, cantidad: c[p['id']] ?? 0, onAbrir: () => _detalle(p),
                        onAgregar: () => _soloAviso(p) ? _avisoVendedor() : ponerEnCarrito('${p['id']}', (c[p['id']] ?? 0) + 1),
                      );
                    },
                  ),
          ),
          AnimatedSwitcher(
            duration: const Duration(milliseconds: 220),
            transitionBuilder: (w, a) => SizeTransition(sizeFactor: a, alignment: Alignment.topCenter,
                child: SlideTransition(position: Tween(begin: const Offset(0, 0.4), end: Offset.zero).animate(a), child: w)),
            child: items == 0 ? const SizedBox(width: double.infinity) : Container(
              key: const ValueKey('carrito'),
              margin: const EdgeInsets.fromLTRB(16, 0, 16, 16),
              padding: const EdgeInsets.fromLTRB(18, 14, 14, 14),
              decoration: BoxDecoration(color: TantaColors.ink800, borderRadius: BorderRadius.circular(8),
                  boxShadow: [BoxShadow(color: TantaColors.ink900.withValues(alpha: 0.25), blurRadius: 16, offset: const Offset(0, 6))]),
              child: Row(children: [
                const Icon(Icons.shopping_basket_outlined, color: TantaColors.cream50),
                const SizedBox(width: 12),
                Expanded(child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Text('$items ${items == 1 ? 'producto' : 'productos'}',
                      style: const TextStyle(color: TantaColors.cream50, fontWeight: FontWeight.w600, fontSize: 13.5)),
                  Text('Total ${dinero(t.total)}', style: const TextStyle(color: TantaColors.sand300, fontSize: 11.5)),
                ])),
                FilledButton(
                  style: FilledButton.styleFrom(backgroundColor: TantaColors.cream50, foregroundColor: TantaColors.ink900,
                      minimumSize: const Size(0, 42), padding: const EdgeInsets.symmetric(horizontal: 18)),
                  onPressed: () => Navigator.push(context, MaterialPageRoute(builder: (_) => CarritoPantalla(productos: productos))),
                  child: const Text('Ver carrito'),
                ),
              ]),
            ),
          ),
        ]);
      },
    );
  }

  PopupMenuItem<String> _opcion(String id, String etiqueta) => PopupMenuItem(
        value: id,
        child: Row(children: [
          Expanded(child: Text(etiqueta)),
          if (_categoria == id) const Icon(Icons.check, size: 18, color: TantaColors.ink800),
        ]),
      );
}

/// PED-06: repetir carga los productos al carrito; el precio es siempre el vigente (lo pone el servidor).
void repetirPedido(Map<String, dynamic> pedido, List<Map<String, dynamic>> productos) {
  final activos = productos.map((p) => p['id']).toSet();
  carrito.value = {
    for (final i in ((pedido['items'] as List?) ?? const []).cast<Map>())
      if (activos.contains(i['productoId'])) '${i['productoId']}': ((i['cantidad'] as num?) ?? 0).round(),
  };
}

/// A06: carrito con cantidades editables, quitar, subtotal, IGV y total.
class CarritoPantalla extends StatelessWidget {
  const CarritoPantalla({super.key, required this.productos});
  final List<Map<String, dynamic>> productos;

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('Mi carrito')),
      body: ValueListenableBuilder<Map<String, int>>(
        valueListenable: carrito,
        builder: (context, c, _) {
          final lineas = c.entries.map((e) => (e, productos.where((p) => p['id'] == e.key).firstOrNull)).where((x) => x.$2 != null).toList();
          if (lineas.isEmpty) return const Center(child: Text('Tu carrito está vacío'));
          final t = totalesCarrito(productos);
          return Column(children: [
            Expanded(child: ListView.separated(
              padding: const EdgeInsets.all(16),
              itemCount: lineas.length,
              separatorBuilder: (_, __) => const Divider(height: 1),
              itemBuilder: (_, i) {
                final (e, p) = lineas[i];
                final precio = (p!['precioConIgv'] as num).toDouble();
                // Nombre y precio arriba; abajo la cantidad (− campo +) y quitar: entra en pantallas angostas.
                return Padding(
                  padding: const EdgeInsets.symmetric(vertical: 10),
                  child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                    Text('${p['nombre']}', style: const TextStyle(fontWeight: FontWeight.w600)),
                    Text('${dinero(precio)} c/u · ${dinero(precio * e.value)}', style: const TextStyle(fontSize: 12.5, color: TantaColors.textMuted)),
                    const SizedBox(height: 6),
                    Row(children: [
                      SelectorCantidad(compacto: true, valor: e.value, maximo: maximoDe(p), onCambio: (n) => ponerEnCarrito(e.key, n)),
                      const Spacer(),
                      IconButton(tooltip: 'Quitar del carrito', icon: const Icon(Icons.delete_outline), onPressed: () => ponerEnCarrito(e.key, 0)),
                    ]),
                  ]),
                );
              },
            )),
            SafeArea(child: Padding(
              padding: const EdgeInsets.fromLTRB(16, 8, 16, 16),
              child: Column(children: [
                _fila('Subtotal', dinero(t.base)),
                _fila('IGV', dinero(t.igv)),
                _fila('Total', dinero(t.total), fuerte: true),
                const SizedBox(height: 12),
                SizedBox(width: double.infinity, child: FilledButton(
                  onPressed: () => Navigator.push(context, MaterialPageRoute(builder: (_) => ConfirmarPedido(productos: productos))),
                  child: const Text('Continuar'),
                )),
              ]),
            )),
          ]);
        },
      ),
    );
  }
}

Widget _fila(String a, String b, {bool fuerte = false}) => Padding(
  padding: const EdgeInsets.symmetric(vertical: 2),
  child: Row(mainAxisAlignment: MainAxisAlignment.spaceBetween, children: [
    Text(a, style: TextStyle(fontWeight: fuerte ? FontWeight.w700 : FontWeight.w400)),
    Text(b, style: TextStyle(fontWeight: fuerte ? FontWeight.w700 : FontWeight.w400, fontSize: fuerte ? 17 : 14)),
  ]),
);

/// A07: dirección de la tienda, pago contra entrega y observaciones. La fecha y los precios los pone el servidor.
class ConfirmarPedido extends StatefulWidget {
  const ConfirmarPedido({super.key, required this.productos});
  final List<Map<String, dynamic>> productos;
  @override
  State<ConfirmarPedido> createState() => _ConfirmarPedidoState();
}

class _ConfirmarPedidoState extends State<ConfirmarPedido> {
  String? _estimada;
  // La dirección se elige de las registradas (no se escribe); sin ninguna, se agrega a Mi perfil y queda elegida (CLI-09).
  final _dir = TextEditingController();
  List<String> _dirs = const [];
  // Alias de cada dirección (Casa, Local…) para reconocerla al elegir.
  Map<String, String> _alias = const {};
  final _obs = TextEditingController();
  // Boleta, factura o nota de pedido (catálogo administrable; la factura exige RUC y lo valida el servidor).
  String? _comp = comprobantesVenta().firstOrNull?['codigo'] as String?;
  bool _enviando = false;
  // Informe QA/UX: el cliente elige entrega en la mañana o en la tarde (turnos del catálogo); define el turno que lo produce.
  List<Map<String, dynamic>> _turnos = const [];
  String? _turno;
  Map<String, dynamic>? get _franja => _turnos.where((t) => t['codigo'] == _turno).firstOrNull;

  @override
  void initState() {
    super.initState();
    Api.instancia.entregaEstimada().then((f) { if (mounted) setState(() => _estimada = f); }).catchError((_) {});
    Api.instancia.turnosEntrega().then((t) { if (mounted) setState(() => _turnos = t); }).catchError((_) {});
    _cargarDirecciones();
  }

  Future<void> _cargarDirecciones() async {
    try {
      final ds = (await Api.instancia.misDirecciones()).cast<Map>();
      final l = ds.map((d) => '${d['direccion']}').toList();
      if (!mounted) return;
      setState(() {
        _dirs = l;
        _alias = {for (final d in ds) '${d['direccion']}': '${d['alias'] ?? ''}'};
        if (l.isNotEmpty && !l.contains(_dir.text)) _dir.text = l.first;
      });
    } catch (_) {}
  }

  Future<void> _agregarDireccion() async {
    final c = TextEditingController();
    final nueva = await showDialog<String>(context: context, builder: (ctx) => AlertDialog(
      title: const Text('Nueva dirección'),
      content: TextField(controller: c, autofocus: true, maxLength: 200, decoration: const InputDecoration(labelText: 'Calle, número, distrito')),
      actions: [
        AccionesDialogo(
          secundaria: OutlinedButton(onPressed: () => Navigator.pop(ctx), child: const Text('Cancelar')),
          principal: FilledButton(onPressed: () { if (c.text.trim().length >= 5) Navigator.pop(ctx, c.text.trim()); }, child: const Text('Guardar')),
        ),
      ],
    ));
    if (nueva == null || !mounted) return;
    final aviso = ScaffoldMessenger.of(context);
    try {
      await Api.instancia.agregarDireccion({'direccion': nueva});
      _dir.text = nueva;
      await _cargarDirecciones();
    } on ApiException catch (e) {
      aviso.showSnackBar(SnackBar(content: Text(e.mensaje)));
    } catch (_) {
      aviso.showSnackBar(const SnackBar(content: Text('Sin conexión: intenta de nuevo')));
    }
  }

  Future<void> _confirmar() async {
    setState(() => _enviando = true);
    final aviso = ScaffoldMessenger.of(context);
    final nav = Navigator.of(context);
    try {
      final r = await Api.instancia.crearPedido(
        items: carrito.value.entries.map((e) {
          final promo = widget.productos.where((p) => p['id'] == e.key && p['promocionId'] != null).firstOrNull;
          return {'productoId': promo?['productoId'] ?? e.key, 'cantidad': e.value, if (promo != null) 'promocionId': promo['promocionId']};
        }).toList(),
        direccion: _dir.text.trim(),
        observaciones: _obs.text.trim(),
        comprobanteTipo: _comp,
        turno: _turno,
      );
      carrito.value = {};
      nav.popUntil((r) => r.isFirst);
      // Oferta y productos regulares salen en dos pedidos: la oferta no pasa por producción y se cobra aparte.
      final ps = ((r['pedidos'] as List?) ?? const []).cast<Map>();
      final oferta = ps.where((x) => x['esOferta'] == true).firstOrNull, regular = ps.where((x) => x['esOferta'] != true).firstOrNull;
      aviso.showSnackBar(SnackBar(content: Text(oferta != null && regular != null
          ? 'Pedido ${regular['codigo']} y oferta ${oferta['codigo']} registrados (la oferta se cobra aparte). Entrega: ${fechaCorta('${r['fechaEntrega']}')}.'
          : 'Pedido ${r['codigo'] ?? ''} registrado. Entrega: ${fechaCorta('${r['fechaEntrega']}')}.')));
    } on ApiException catch (e) {
      aviso.showSnackBar(SnackBar(content: Text(e.mensaje)));
    } catch (_) {
      aviso.showSnackBar(const SnackBar(content: Text('Sin conexión: intenta de nuevo')));
    } finally {
      if (mounted) setState(() => _enviando = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final t = totalesCarrito(widget.productos);
    final valido = carrito.value.isNotEmpty && _dir.text.trim().length >= 5 && (_turnos.isEmpty || _turno != null);
    final franja = _franja;
    return Scaffold(
      appBar: AppBar(title: const Text('Confirmar pedido')),
      body: ListView(padding: const EdgeInsets.all(16), children: [
        Text('Entrega', style: Theme.of(context).textTheme.titleMedium),
        const SizedBox(height: 8),
        if (_turnos.isNotEmpty) ...[
          const Text('¿Cuándo lo quieres?', style: TextStyle(fontSize: 13, color: TantaColors.textMuted)),
          const SizedBox(height: 6),
          Wrap(spacing: 8, runSpacing: 8, children: [
            for (final t in _turnos)
              ChoiceChip(label: Text('${t['entrega']} del ${fechaCorta('${t['fecha']}')}'), selected: _turno == t['codigo'], onSelected: (_) => setState(() => _turno = '${t['codigo']}')),
          ]),
          const SizedBox(height: 8),
        ],
        Text(franja != null ? 'Llega a tu tienda el ${fechaCorta('${franja['fecha']}')} en la ${'${franja['entrega']}'.toLowerCase()}.'
            : _turnos.isNotEmpty ? 'Elige si lo quieres en la mañana o en la tarde.'
            : _estimada == null ? 'Te llevamos tu pedido a tu tienda.' : 'Llega a tu tienda el ${fechaCorta(_estimada!)}.', style: const TextStyle(fontSize: 13.5)),
        const SizedBox(height: 12),
        if (_dirs.isEmpty) ...[
          const Text('Aún no tienes direcciones de entrega: agrega la de tu tienda (queda en Mi perfil).', style: TextStyle(fontSize: 13, color: TantaColors.textMuted)),
          Align(alignment: Alignment.centerLeft, child: TextButton.icon(onPressed: _agregarDireccion, icon: const Icon(Icons.add_location_alt_outlined), label: const Text('Agregar dirección'))),
        ] else ...[
          Text(_dirs.length > 1 ? '¿A cuál de tus direcciones lo enviamos?' : 'Dirección de entrega', style: const TextStyle(fontSize: 13, color: TantaColors.textMuted)),
          for (final d in _dirs)
            ListTile(
              contentPadding: EdgeInsets.zero, dense: true,
              leading: Icon(_dir.text == d ? Icons.radio_button_checked : Icons.radio_button_unchecked, color: _dir.text == d ? TantaColors.ink800 : TantaColors.textMuted),
              title: Text(d),
              subtitle: (_alias[d] ?? '').isEmpty ? null : Text(_alias[d]!),
              onTap: () => setState(() => _dir.text = d),
            ),
          Align(alignment: Alignment.centerLeft, child: TextButton.icon(onPressed: _agregarDireccion, icon: const Icon(Icons.add_location_alt_outlined), label: const Text('Otra dirección'))),
        ],
        if (comprobantesVenta().isNotEmpty) ...[
          const SizedBox(height: 12),
          Text('Comprobante', style: Theme.of(context).textTheme.titleMedium),
          const SizedBox(height: 8),
          Wrap(spacing: 8, runSpacing: 8, children: [
            for (final t in comprobantesVenta())
              ChoiceChip(label: Text('${t['nombre']}'), selected: _comp == t['codigo'], onSelected: (_) => setState(() => _comp = t['codigo'] as String)),
          ]),
          if (comprobantesVenta().where((t) => t['codigo'] == _comp).firstOrNull?['requiereRuc'] == true)
            const Padding(padding: EdgeInsets.only(top: 6), child: Text('La factura se emite a tu RUC registrado.', style: TextStyle(fontSize: 12.5, color: TantaColors.textMuted))),
        ],
        const SizedBox(height: 16),
        // No se paga al pedir: el vendedor registra el pago (efectivo, Yape, transferencia…) al entregar.
        const Text('No pagas ahora: pagas al recibir tu pedido.', style: TextStyle(color: TantaColors.textMuted, fontSize: 12.5)),
        const SizedBox(height: 16),
        TextField(controller: _obs, maxLength: 500, maxLines: 2, decoration: const InputDecoration(labelText: 'Observaciones (opcional)', hintText: 'Ej.: tocar el timbre, sin ajonjolí')),
        const Divider(height: 28),
        _fila('Subtotal', dinero(t.base)),
        _fila('IGV', dinero(t.igv)),
        _fila('Total', dinero(t.total), fuerte: true),
      ]),
      bottomNavigationBar: SafeArea(child: Padding(
        padding: const EdgeInsets.all(16),
        child: FilledButton(onPressed: !valido || _enviando ? null : _confirmar, child: Text(_enviando ? 'Enviando…' : 'Confirmar pedido')),
      )),
    );
  }
}

class _Producto extends StatelessWidget {
  const _Producto({required this.p, required this.cantidad, required this.onAgregar, required this.onAbrir});
  final Map<String, dynamic> p;
  final int cantidad;
  final VoidCallback onAgregar;
  final VoidCallback onAbrir;

  Widget _inicial() => Text('${p['nombre']}'.substring(0, 1),
      style: const TextStyle(fontFamily: 'Fraunces', fontSize: 44, fontWeight: FontWeight.w600, color: Color(0x552E1F18)));

  @override
  Widget build(BuildContext context) {
    return Pulsable(
      onTap: onAbrir,
      child: Ink(
        decoration: BoxDecoration(color: TantaColors.surfaceCard, borderRadius: BorderRadius.circular(8), border: Border.all(color: TantaColors.borderSubtle),
            boxShadow: [BoxShadow(color: TantaColors.ink900.withValues(alpha: 0.05), blurRadius: 10, offset: const Offset(0, 4))]),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Expanded(
            child: Container(
              clipBehavior: Clip.antiAlias,
              width: double.infinity,
              decoration: const BoxDecoration(
                  borderRadius: BorderRadius.vertical(top: Radius.circular(7)),
                  gradient: LinearGradient(begin: Alignment.topLeft, end: Alignment.bottomRight, colors: [Color(0xFFE8D9C3), Color(0xFFD8C0A0)])),
              alignment: Alignment.center,
              child: p['imagenUrl'] != null
                  ? Image.network('${Api.base}${p['imagenUrl']}', fit: BoxFit.cover, width: double.infinity, height: double.infinity,
                      errorBuilder: (_, __, ___) => _inicial())
                  : _inicial(),
            ),
          ),
          Padding(
            padding: const EdgeInsets.fromLTRB(12, 10, 12, 12),
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text('${p['nombre']}', maxLines: 2, overflow: TextOverflow.ellipsis, style: estiloDisplay.copyWith(fontSize: 14)),
              const SizedBox(height: 2),
              Text('por ${'${p['unidad']}'.toLowerCase()}', style: const TextStyle(fontSize: 11, color: TantaColors.textMuted)),
              const SizedBox(height: 8),
              Row(mainAxisAlignment: MainAxisAlignment.spaceBetween, children: [
                Text(dinero((p['precioConIgv'] as num?)?.toDouble() ?? 0), style: estiloDisplay.copyWith(fontSize: 15)),
                Semantics(
                  button: true, label: 'Agregar ${p['nombre']}',
                  child: InkWell(
                    onTap: onAgregar,
                    borderRadius: BorderRadius.circular(999),
                    child: AnimatedContainer(
                      duration: const Duration(milliseconds: 180),
                      width: 32, height: 32,
                      decoration: BoxDecoration(
                        color: cantidad > 0 ? TantaColors.ink800 : Colors.transparent,
                        border: Border.all(color: cantidad > 0 ? TantaColors.ink800 : TantaColors.borderDefault),
                        shape: BoxShape.circle,
                      ),
                      child: cantidad > 0
                          ? Center(child: Text('$cantidad', style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 12, color: TantaColors.cream50)))
                          : const Icon(Icons.add, size: 16),
                    ),
                  ),
                ),
              ]),
            ]),
          ),
        ]),
      ),
    );
  }
}

/// Informe QA/UX: aviso a los clientes para que hagan su pedido (turno noche desde las 20:00, día desde las 07:00, administrable).
/// Al cerrar Producción el turno, la fecha pasa al día siguiente y el aviso lo dice.
class AvisoTurnos extends StatefulWidget {
  const AvisoTurnos({super.key, this.alPedir});
  final VoidCallback? alPedir;
  @override
  State<AvisoTurnos> createState() => _AvisoTurnosState();
}

class _AvisoTurnosState extends State<AvisoTurnos> {
  List<Map<String, dynamic>> _turnos = const [];

  @override
  void initState() {
    super.initState();
    Api.instancia.turnosEntrega().then((t) { if (mounted) setState(() => _turnos = t.where((x) => x['aviso'] == true).toList()); }).catchError((_) {});
  }

  @override
  Widget build(BuildContext context) => Column(children: [
        for (final t in _turnos)
          Card(
            margin: const EdgeInsets.only(bottom: 10),
            color: TantaColors.stateWarnBg,
            child: ListTile(
              leading: const Icon(Icons.notifications_active_outlined, color: TantaColors.stateWarn),
              title: Text('Haz tu pedido para la ${'${t['entrega']}'.toLowerCase()} del ${fechaCorta('${t['fecha']}')}'),
              subtitle: Text('Se recibe hasta que Producción cierre el turno ${'${t['nombre']}'.toLowerCase()}; después pasa al día siguiente.'),
              trailing: widget.alPedir == null ? null : const Icon(Icons.chevron_right),
              onTap: widget.alPedir,
            ),
          ),
      ]);
}
