import 'dart:async';
import 'package:flutter/material.dart';
import 'package:pdf/pdf.dart';
import 'package:pdf/widgets.dart' as pw;
import 'package:printing/printing.dart';
import 'package:share_plus/share_plus.dart';
import '../core/api.dart';
import '../core/catalogos.dart';
import '../core/tokens.dart';
import '../ui/comunes.dart';

double _n(Object? v) => (v as num?)?.toDouble() ?? 0;
// Hasta 4 decimales sin ceros de sobra: 0.284 kg no se muestra como 0.28 ni como 0.
String _c(num v) => cantidad4(v);
String _dma(String x) => x.split('-').reversed.join('/');

/// Excel real (.xlsx), igual que en la web: una columna por cliente. Se comparte con la app que el usuario elija.
Future<void> compartirHoja(String nombre, List<Map<String, dynamic>> clientes, List<Map<String, dynamic>> filas) async {
  final bytes = await Api.instancia.excel(nombre, [
    for (final f in filas) {
      'Pedido': f['producto'],
      for (final c in clientes) '${c['nombre']}': (f['porCliente'] as Map)[c['id']] ?? '',
      'Pedido sistema': f['pedido'],
    },
  ]);
  await SharePlus.instance.share(ShareParams(
    files: [XFile.fromData(bytes, mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', name: '$nombre.xlsx')],
    fileNameOverrides: ['$nombre.xlsx'],
  ));
}

/// PDF de la hoja para imprimir: la misma tabla, una columna por cliente (con muchos clientes, la hoja va horizontal).
Future<void> compartirHojaPdf(String nombre, String titulo, List<Map<String, dynamic>> clientes, List<Map<String, dynamic>> filas) async {
  final doc = pw.Document(title: titulo);
  String celda(Object? v) => v == null ? '' : _c(v as num);
  doc.addPage(pw.MultiPage(
    pageFormat: clientes.length > 5 ? PdfPageFormat.a4.landscape : PdfPageFormat.a4,
    margin: const pw.EdgeInsets.all(28),
    build: (_) => [
      pw.Text(titulo, style: pw.TextStyle(fontSize: 14, fontWeight: pw.FontWeight.bold)),
      pw.SizedBox(height: 10),
      pw.TableHelper.fromTextArray(
        headers: ['Pedido', for (final c in clientes) '${c['nombre']}', 'Pedido sistema'],
        data: [
          for (final f in filas) ['${f['producto']}', for (final c in clientes) celda((f['porCliente'] as Map)[c['id']]), celda(f['pedido'])],
        ],
        headerStyle: pw.TextStyle(fontSize: 9, fontWeight: pw.FontWeight.bold),
        cellStyle: const pw.TextStyle(fontSize: 9),
        headerDecoration: const pw.BoxDecoration(color: PdfColors.grey200),
        cellAlignment: pw.Alignment.centerRight,
        cellAlignments: {0: pw.Alignment.centerLeft},
        headerAlignments: {0: pw.Alignment.centerLeft},
      ),
    ],
  ));
  await Printing.sharePdf(bytes: await doc.save(), filename: '$nombre.pdf');
}

class _Matriz extends StatelessWidget {
  const _Matriz({required this.clientes, required this.filas});
  final List<Map<String, dynamic>> clientes;
  final List<Map<String, dynamic>> filas;

  @override
  Widget build(BuildContext context) => SingleChildScrollView(
        scrollDirection: Axis.horizontal,
        child: DataTable(
          columnSpacing: 20,
          headingRowHeight: 40,
          dataRowMinHeight: 38,
          dataRowMaxHeight: 44,
          columns: [
            const DataColumn(label: Text('Pedido')),
            for (final c in clientes) DataColumn(numeric: true, label: Text('${c['nombre']}')),
            const DataColumn(numeric: true, label: Text('Pedido sistema')),
          ],
          rows: [
            for (final f in filas)
              DataRow(cells: [
                DataCell(Text('${f['producto']}', style: const TextStyle(fontWeight: FontWeight.w600))),
                for (final c in clientes) DataCell(Text((f['porCliente'] as Map)[c['id']] == null ? '' : _c((f['porCliente'] as Map)[c['id']] as num))),
                DataCell(Text(_c(f['pedido'] as num), style: const TextStyle(fontWeight: FontWeight.w700))),
              ]),
          ],
        ),
      );
}

/// Hoja de producción: el maestro ve llenarse los pedidos, el kárdex de insumos y cierra pedidos y producción.
class HojaProduccion extends StatefulWidget {
  const HojaProduccion({super.key});
  @override
  State<HojaProduccion> createState() => _HojaProduccionState();
}

class _HojaProduccionState extends State<HojaProduccion> {
  Map<String, dynamic>? _hoja;
  List<Map<String, dynamic>> _hojas = const [];
  String? _error, _fecha;
  // Turno elegido en la hoja (Maestros → Tablas auxiliares → Turnos de producción): sale en el PDF y se propone al cerrar pedidos.
  String? _turno;
  bool _ocupado = false;
  // Pedidos que no se pudieron producir en su turno: entran a la hoja actual salvo que se desmarquen.
  bool _conAtrasados = true;
  Timer? _reloj;

  @override
  void initState() {
    super.initState();
    _cargar();
    _reloj = Timer.periodic(const Duration(seconds: 20), (_) => _cargar());
  }

  @override
  void dispose() {
    _reloj?.cancel();
    super.dispose();
  }

  bool _cargando = false, _otraVez = false;

  /// Carga la hoja (al abrir y cada 20 s). Un corte de red momentáneo se reintenta solo; si ya había datos, se siguen
  /// mostrando y solo se avisa. «Sin conexión» solo cuando de verdad no llega al servidor: cualquier otro fallo muestra su causa.
  Future<void> _cargar({bool aMano = false}) async {
    // El reloj no encima una carga sobre otra; si se cambió turno o fecha mientras cargaba, se vuelve a cargar al terminar.
    if (_cargando) { _otraVez = true; return; }
    _cargando = true;
    try {
      late Map<String, dynamic> h;
      late List<dynamic> l;
      for (var intento = 1; ; intento++) {
        try {
          // Sin turno elegido lo propone el servidor (el que toca ahora).
          h = await Api.instancia.hojaProduccion(_fecha, turno: _turno, atrasados: _conAtrasados);
          l = await Api.instancia.hojasProduccion();
          break;
        } on SinConexion {
          if (intento >= 3) rethrow;
          await Future<void>.delayed(Duration(seconds: intento * 2));
        }
      }
      // Informe QA #02, caso 06: sin elegir, la hoja abre en el turno que toca (tras cerrar el día pasa a la noche).
      if (mounted) setState(() { _hoja = h; _hojas = l.cast<Map<String, dynamic>>(); _error = null; _turno ??= h['turno'] as String?; });
    } on ApiException catch (e) {
      _fallo(e.mensaje, aMano);
    } on SinConexion {
      _fallo('Sin conexión: intenta de nuevo', aMano);
    } catch (e) {
      _fallo('No se pudo cargar la hoja: $e', aMano);
    } finally {
      _cargando = false;
      if (_otraVez && mounted) { _otraVez = false; _cargar(aMano: aMano); }
    }
  }

  void _fallo(String mensaje, bool aMano) {
    if (!mounted) return;
    // Con la hoja ya en pantalla, una actualización automática fallida no la borra.
    if (_hoja != null && !aMano) return;
    if (_hoja != null) {
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(mensaje)));
      return;
    }
    setState(() => _error = mensaje);
  }

  Future<void> _cerrarPedidos() async {
    final h = _hoja!;
    // Turno (Maestros → Tablas auxiliares → Turnos de producción): mañana, noche…
    final turnos = turnosProduccion();
    String? turno = _turnoActual(turnos);
    final ok = await showDialog<bool>(context: context, builder: (ctx) => AlertDialog(
      title: const Text('¿Cerrar pedidos?'),
      content: StatefulBuilder(builder: (ctx, set) => Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
        Text('Los pedidos del ${_dma('${h['fecha']}')} pasan a producción y se crea el lote.'),
        if (turnos.isNotEmpty) ...[
          const SizedBox(height: 12),
          Wrap(spacing: 8, children: [for (final t in turnos) ChoiceChip(label: Text('Turno ${'${t['nombre']}'.toLowerCase()}'), selected: turno == t['codigo'], onSelected: (_) => set(() => turno = '${t['codigo']}'))]),
        ],
      ])),
      actions: [
        AccionesDialogo(
          secundaria: OutlinedButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('Volver')),
          principal: FilledButton(onPressed: () => Navigator.pop(ctx, true), child: const Text('Cerrar pedidos')),
        ),
      ],
    ));
    if (ok != true || !mounted) return;
    final aviso = ScaffoldMessenger.of(context);
    setState(() => _ocupado = true);
    try {
      final r = await Api.instancia.cerrarPedidosHoja('${h['fecha']}', turno: turno, atrasados: _conAtrasados);
      _turno = null;
      _fecha = null;
      _conAtrasados = true;
      await _cargar();
      aviso.showSnackBar(SnackBar(content: Text('${r['codigo']}: pedidos en producción'), backgroundColor: TantaColors.stateOk));
    } on ApiException catch (e) {
      aviso.showSnackBar(SnackBar(content: Text(e.mensaje), backgroundColor: TantaColors.stateDanger));
    } catch (_) {
      aviso.showSnackBar(const SnackBar(content: Text('Sin conexión: los pedidos no se cerraron')));
    } finally {
      if (mounted) setState(() => _ocupado = false);
    }
  }

  String? _turnoActual(List<Map<String, dynamic>> turnos) => turnos.isEmpty ? null : (turnos.any((t) => t['codigo'] == _turno) ? _turno : '${turnos.first['codigo']}');

  @override
  Widget build(BuildContext context) {
    final h = _hoja;
    // Informe QA/UX: el turno filtra la hoja (cada turno produce sus pedidos: noche → entrega en la mañana, día → en la tarde).
    final turnos = turnosProduccion();
    final turno = _turnoActual(turnos);
    final turnoNombre = turno == null ? null : '${turnos.firstWhere((t) => t['codigo'] == turno)['nombre']}'.toLowerCase();
    final archivo = 'hoja-produccion-${h?['fecha'] ?? ''}${turno == null ? '' : '-turno-${turno.toLowerCase()}'}';
    final clientes = (h?['clientes'] as List? ?? const []).cast<Map<String, dynamic>>();
    final filas = (h?['filas'] as List? ?? const []).cast<Map<String, dynamic>>();
    final insumos = (h?['insumos'] as List? ?? const []).cast<Map<String, dynamic>>();
    final sinReceta = (h?['sinReceta'] as List? ?? const []).cast<String>();
    final fechas = (h?['fechas'] as List? ?? const []).cast<String>();
    final enCurso = _hojas.where((x) => x['estado'] == 'EN_PRODUCCION').toList();
    final fecha = '${h?['fecha'] ?? ''}';
    final atrasados = (h?['atrasados'] as List? ?? const []).cast<Map<String, dynamic>>();
    return Scaffold(
      appBar: AppBar(title: const Text('Hoja de producción'), actions: [
        IconButton(tooltip: 'Exportar a Excel', icon: const Icon(Icons.grid_on_outlined), onPressed: filas.isEmpty ? null : () => compartirHoja(archivo, clientes, filas)),
        IconButton(tooltip: 'Exportar a PDF', icon: const Icon(Icons.picture_as_pdf_outlined), onPressed: filas.isEmpty ? null : () => compartirHojaPdf(archivo, 'Hoja de producción · entrega ${_dma(fecha)}${turnoNombre == null ? '' : ' · turno $turnoNombre'}', clientes, filas)),
      ]),
      body: _error != null
          ? ErrorReintentar(mensaje: _error!, onReintentar: () => _cargar(aMano: true))
          : h == null
              ? const Esqueleto()
              : RefreshIndicator(
                  onRefresh: () => _cargar(aMano: true),
                  child: ListView(padding: EdgeInsets.fromLTRB(16, 16, 16, 24 + MediaQuery.of(context).viewPadding.bottom), children: [
                    for (final x in enCurso)
                      Padding(
                        padding: const EdgeInsets.only(bottom: 10),
                        child: FilledButton.icon(
                          onPressed: () async {
                            await Navigator.push(context, MaterialPageRoute(builder: (_) => DetalleHoja(codigo: '${x['codigo']}')));
                            _turno = null;
                            _cargar();
                          },
                          icon: const Icon(Icons.local_fire_department_outlined, size: 18),
                          label: Text('${x['codigo']} · grabar producción'),
                        ),
                      ),
                    Panel(child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                      // Informe del ing (05/12/2026): qué día se produce (hoy) y cuándo se entrega.
                      Builder(builder: (_) {
                        final t = turnos.where((x) => x['codigo'] == (h['turno'] ?? turno)).firstOrNull;
                        final f = DateTime.tryParse(fecha);
                        final prod = f == null ? fecha : (t?['diaAnterior'] == true ? f.subtract(const Duration(days: 1)) : f).toIso8601String().substring(0, 10);
                        final hoy = DateTime.now().toIso8601String().substring(0, 10);
                        return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                          Text('Producción ${prod == hoy ? 'de hoy ' : 'del '}${_dma(prod)}${t == null ? '' : ' · turno ${'${t['nombre']}'.toLowerCase()}'}',
                              style: const TextStyle(fontSize: 14, fontWeight: FontWeight.w700)),
                          Text('Entrega ${_dma(fecha)}${t?['entrega'] == null ? '' : ' en la ${'${t!['entrega']}'.toLowerCase()}'}',
                              style: const TextStyle(fontSize: 12.5, color: TantaColors.textMuted)),
                        ]);
                      }),
                      const Text('El código de lote se asigna al cerrar los pedidos', style: TextStyle(fontSize: 11.5, color: TantaColors.textMuted)),
                      if (turnos.isNotEmpty) ...[
                        const SizedBox(height: 8),
                        Wrap(spacing: 6, children: [
                          for (final t in turnos) ChoiceChip(label: Text('Turno ${'${t['nombre']}'.toLowerCase()}${t['entrega'] == null ? '' : ' · entrega ${'${t['entrega']}'.toLowerCase()}'}'), selected: turno == t['codigo'],
                              onSelected: (_) { setState(() { _turno = '${t['codigo']}'; _fecha = null; }); _cargar(); }),
                        ]),
                      ],
                      if (fechas.length > 1) ...[
                        const SizedBox(height: 8),
                        Wrap(spacing: 6, children: [
                          for (final f in fechas) ChoiceChip(label: Text(_dma(f)), selected: f == fecha, onSelected: (_) { _fecha = f; _cargar(); }),
                        ]),
                      ],
                      if (atrasados.isNotEmpty) CheckboxListTile(
                        contentPadding: EdgeInsets.zero, dense: true, controlAffinity: ListTileControlAffinity.leading,
                        value: _conAtrasados,
                        onChanged: _ocupado ? null : (v) { setState(() => _conAtrasados = v ?? true); _cargar(); },
                        title: Text('Incluir pedidos atrasados (${atrasados.length})', style: const TextStyle(fontWeight: FontWeight.w700, color: TantaColors.stateDanger)),
                        subtitle: Text('No se produjeron en su turno: ${atrasados.map((a) => '${a['codigo']}${a['cliente'] == null ? '' : ' ${a['cliente']}'} (${_dma('${a['fecha']}')})').join(', ')}. Al cerrar, pasan a la entrega de esta hoja.'),
                      ),
                      const SizedBox(height: 8),
                      if (filas.isEmpty) const VacioMensaje('Sin pedidos confirmados para esta fecha', icono: Icons.assignment_outlined)
                      else _Matriz(clientes: clientes, filas: filas),
                      if (sinReceta.isNotEmpty) Padding(
                        padding: const EdgeInsets.only(top: 8),
                        child: Text('Sin receta vigente: ${sinReceta.join(', ')}', style: const TextStyle(fontSize: 12.5, color: TantaColors.stateDanger)),
                      ),
                      if (Api.instancia.puede('produccion.planificar')) ...[
                        const SizedBox(height: 10),
                        // Informe QA #02, caso 06: fuera de su horario el turno no se inicia (el servidor también lo valida).
                        if (h['disponible'] != null) Padding(padding: const EdgeInsets.only(bottom: 6),
                            child: Text('${h['disponible']}', style: const TextStyle(fontSize: 12.5, color: TantaColors.stateWarn, fontWeight: FontWeight.w600))),
                        FilledButton(onPressed: filas.isEmpty || sinReceta.isNotEmpty || _ocupado || h['disponible'] != null ? null : _cerrarPedidos, child: const Text('Cerrar pedidos')),
                      ],
                    ])),
                    if (insumos.isNotEmpty) ...[
                      const SizedBox(height: 14),
                      Panel(child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                        const Text('Kárdex de insumos', style: TextStyle(fontSize: 14, fontWeight: FontWeight.w700)),
                        const Text('Se descarga al cerrar la producción', style: TextStyle(fontSize: 11.5, color: TantaColors.textMuted)),
                        const SizedBox(height: 8),
                        for (final i in insumos) Padding(
                          padding: const EdgeInsets.symmetric(vertical: 5),
                          child: Row(children: [
                            Expanded(child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                              Text('${i['insumo']}', style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w600)),
                              Text('Consumo ${_c(i['cantidad'] as num)} ${'${i['unidad']}'.toLowerCase()} · stock ${_c(_n(i['stock']))} · saldo ${_c(i['restante'] as num)}', style: const TextStyle(fontSize: 11.5, color: TantaColors.textMuted)),
                              if (i['costoTotal'] != null)
                                Text('Costo unitario ${dinero(_n(i['costoUnitario']))} · total ${dinero(_n(i['costoTotal']))}', style: const TextStyle(fontSize: 11.5, color: TantaColors.textMuted)),
                            ])),
                            Insignia(i['estado'] == 'NORMAL' ? 'Normal' : i['estado'] == 'ALERTA' ? 'Alerta' : 'Falta',
                                tono: i['estado'] == 'NORMAL' ? Tono.ok : i['estado'] == 'ALERTA' ? Tono.warn : Tono.danger, punto: true),
                          ]),
                        ),
                        if (insumos.any((i) => i['costoTotal'] != null)) ...[
                          const Divider(height: 18),
                          Row(children: [
                            const Expanded(child: Text('Costo total de insumos', style: TextStyle(fontSize: 13, fontWeight: FontWeight.w700))),
                            Text(dinero(insumos.fold<double>(0, (a, i) => a + _n(i['costoTotal']))), style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w700)),
                          ]),
                        ],
                      ])),
                    ],
                    if (_hojas.any((x) => x['estado'] == 'CERRADA')) ...[
                      const SizedBox(height: 14),
                      const Text('Producciones anteriores', style: TextStyle(fontSize: 14, fontWeight: FontWeight.w700)),
                      for (final x in _hojas.where((x) => x['estado'] == 'CERRADA').take(10))
                        ListTile(
                          contentPadding: EdgeInsets.zero,
                          title: Text('${x['codigo']}'),
                          subtitle: Text('${_dma('${x['fecha']}')} · ${_c(x['unidades'] as num)} unidades'),
                          trailing: const Icon(Icons.chevron_right),
                          onTap: () => Navigator.push(context, MaterialPageRoute(builder: (_) => DetalleHoja(codigo: '${x['codigo']}'))),
                        ),
                    ],
                  ]),
                ),
    );
  }
}

/// Un lote: producción real por pan y cierre (entran los panes y se descargan los insumos).
class DetalleHoja extends StatefulWidget {
  const DetalleHoja({super.key, required this.codigo});
  final String codigo;
  @override
  State<DetalleHoja> createState() => _DetalleHojaState();
}

class _DetalleHojaState extends State<DetalleHoja> {
  Map<String, dynamic>? _d;
  String? _error;
  bool _ocupado = false;
  final _real = <String, TextEditingController>{};
  double _num(TextEditingController? c) => double.tryParse((c?.text ?? '').replaceAll(',', '.')) ?? 0;

  @override
  void initState() {
    super.initState();
    _cargar();
  }

  @override
  void dispose() {
    for (final c in _real.values) { c.dispose(); }
    super.dispose();
  }

  Future<void> _cargar() async {
    try {
      final d = await Api.instancia.detalleHoja(widget.codigo);
      for (final r in (d['resumen'] as List).cast<Map<String, dynamic>>()) {
        _real.putIfAbsent('${r['productoId']}', () => TextEditingController(text: _c((r['real'] ?? r['pedido']) as num)));
      }
      if (mounted) setState(() { _d = d; _error = null; });
    } on ApiException catch (e) {
      if (mounted) setState(() => _error = e.mensaje);
    } catch (_) {
      if (mounted) setState(() => _error = 'Sin conexión: intenta de nuevo');
    }
  }

  Future<void> _cerrar() async {
    // Lo producido lejos de lo solicitado (200 pedidos, 2,080 producidos) se confirma antes de mover el almacén.
    final tol = _n(_d?['tolerancia']);
    final fuera = [
      for (final r in (_d!['resumen'] as List).cast<Map<String, dynamic>>())
        if (tol > 0 && _n(r['pedido']) > 0 && ((_num(_real['${r['productoId']}']) - _n(r['pedido'])).abs() / _n(r['pedido'])) > tol)
          '${r['producto']}: solicitado ${_c(r['pedido'] as num)}, producido ${_c(_num(_real['${r['productoId']}']))}',
    ];
    if (fuera.isNotEmpty) {
      final ok = await showDialog<bool>(context: context, builder: (ctx) => AlertDialog(
        title: const Text('Revisa lo producido'),
        content: Text('${fuera.join('\n')}\n\nSi la cantidad es correcta, graba así.'),
        actions: [
          AccionesDialogo(
            secundaria: OutlinedButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('Corregir')),
            principal: FilledButton(onPressed: () => Navigator.pop(ctx, true), child: const Text('Grabar así')),
          ),
        ],
      ));
      if (ok != true || !mounted) return;
    }
    final aviso = ScaffoldMessenger.of(context);
    setState(() => _ocupado = true);
    try {
      final r = await Api.instancia.cerrarProduccionHoja(widget.codigo, [
        for (final e in _real.entries) {'productoId': e.key, 'real': _num(e.value)},
      ], confirmar: fuera.isNotEmpty);
      await _cargar();
      final falta = (r['sinStock'] as List? ?? const []);
      aviso.showSnackBar(SnackBar(content: Text('Grabado: los panes entraron al almacén · ${r['listos']} pedido(s) listo(s)${falta.isEmpty ? '' : ' · no alcanzó para ${falta.join(', ')}: vuelve a pendientes y entra en la siguiente hoja'}'), backgroundColor: falta.isEmpty ? TantaColors.stateOk : TantaColors.stateWarn));
    } on ApiException catch (e) {
      aviso.showSnackBar(SnackBar(content: Text(e.mensaje), backgroundColor: TantaColors.stateDanger));
    } catch (_) {
      aviso.showSnackBar(const SnackBar(content: Text('Sin conexión: la producción no se grabó')));
    } finally {
      if (mounted) setState(() => _ocupado = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final d = _d;
    final clientes = (d?['clientes'] as List? ?? const []).cast<Map<String, dynamic>>();
    final filas = (d?['filas'] as List? ?? const []).cast<Map<String, dynamic>>();
    final resumen = (d?['resumen'] as List? ?? const []).cast<Map<String, dynamic>>();
    final abierta = d?['estado'] == 'EN_PRODUCCION';
    return Scaffold(
      appBar: AppBar(title: Text('${widget.codigo} - Tanta'), actions: [
        IconButton(tooltip: 'Exportar a Excel', icon: const Icon(Icons.grid_on_outlined), onPressed: filas.isEmpty ? null : () => compartirHoja('hoja-${widget.codigo.replaceAll(' ', '-')}', clientes, filas)),
        IconButton(tooltip: 'Exportar a PDF', icon: const Icon(Icons.picture_as_pdf_outlined), onPressed: filas.isEmpty ? null : () => compartirHojaPdf('hoja-${widget.codigo.replaceAll(' ', '-')}', 'Hoja ${widget.codigo} · entrega ${_dma('${d?['fecha'] ?? ''}')}', clientes, filas)),
      ]),
      body: _error != null
          ? ErrorReintentar(mensaje: _error!, onReintentar: _cargar)
          : d == null
              ? const Esqueleto()
              : ListView(padding: EdgeInsets.fromLTRB(16, 16, 16, 24 + MediaQuery.of(context).viewPadding.bottom), children: [
                  Panel(child: _Matriz(clientes: clientes, filas: filas)),
                  const SizedBox(height: 14),
                  Panel(child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                    const Text('Resumen de lo producido', style: TextStyle(fontSize: 14, fontWeight: FontWeight.w700)),
                    if (abierta) const Text('Lo producido es lo que entra al almacén (si se hizo más de lo solicitado, entra todo)', style: TextStyle(fontSize: 11.5, color: TantaColors.textMuted)),
                    const SizedBox(height: 8),
                    const Row(children: [
                      Expanded(flex: 3, child: Text('Producto', style: TextStyle(fontSize: 12, fontWeight: FontWeight.w700, color: TantaColors.textMuted))),
                      Expanded(flex: 2, child: Text('Solicitado', textAlign: TextAlign.right, style: TextStyle(fontSize: 12, fontWeight: FontWeight.w700, color: TantaColors.textMuted))),
                      SizedBox(width: 12),
                      Expanded(flex: 2, child: Text('Producido', textAlign: TextAlign.right, style: TextStyle(fontSize: 12, fontWeight: FontWeight.w700, color: TantaColors.textMuted))),
                    ]),
                    const Divider(height: 14),
                    for (final r in resumen) Padding(
                      padding: const EdgeInsets.only(bottom: 8),
                      child: Row(children: [
                        Expanded(flex: 3, child: Text('${r['producto']}', style: const TextStyle(fontWeight: FontWeight.w600))),
                        Expanded(flex: 2, child: Text(_c(r['pedido'] as num), textAlign: TextAlign.right)),
                        const SizedBox(width: 12),
                        Expanded(flex: 2, child: abierta
                            ? TextField(controller: _real['${r['productoId']}'], textAlign: TextAlign.right, keyboardType: const TextInputType.numberWithOptions(decimal: true),
                                decoration: const InputDecoration(isDense: true, hintText: 'Producido'))
                            : Text(_c((r['real'] ?? 0) as num), textAlign: TextAlign.right, style: const TextStyle(fontWeight: FontWeight.w700))),
                      ]),
                    ),
                    if (abierta && Api.instancia.puede('produccion.ejecutar'))
                      FilledButton(onPressed: _ocupado ? null : _cerrar, child: Text(_ocupado ? 'Grabando…' : 'Grabar producción')),
                    if (!abierta && ((d['insumosPorComprar'] as List?) ?? const []).isNotEmpty) ...[
                      const Divider(height: 22),
                      const Text('Insumos por comprar', style: TextStyle(fontSize: 13, fontWeight: FontWeight.w700)),
                      for (final i in (d['insumosPorComprar'] as List).cast<Map<String, dynamic>>())
                        Text('${i['insumo']}: faltan ${_c(_n(i['falta']))} ${'${i['unidad']}'.toLowerCase()}', style: const TextStyle(fontSize: 12.5, color: TantaColors.stateWarn)),
                    ],
                  ])),
                ]),
    );
  }
}

/// Historial de producción (pestaña del perfil Producción): todos los lotes, en producción y cerrados, con su turno.
class HistorialProduccion extends StatefulWidget {
  const HistorialProduccion({super.key});
  @override
  State<HistorialProduccion> createState() => _HistorialProduccionState();
}

class _HistorialProduccionState extends State<HistorialProduccion> {
  List<Map<String, dynamic>>? _hojas;
  String? _error;
  Future<void> _cargar() async {
    try {
      final l = (await Api.instancia.hojasProduccion()).cast<Map<String, dynamic>>();
      if (mounted) setState(() { _hojas = l; _error = null; });
    } on ApiException catch (e) {
      if (mounted) setState(() => _error = e.mensaje);
    } catch (_) {
      if (mounted) setState(() => _error = 'Sin conexión: intenta de nuevo');
    }
  }

  @override
  void initState() { super.initState(); _cargar(); }

  @override
  Widget build(BuildContext context) {
    final l = _hojas;
    return Scaffold(
      appBar: AppBar(title: const Text('Historial de producción')),
      body: _error != null
          ? ErrorReintentar(mensaje: _error!, onReintentar: _cargar)
          : l == null
              ? const Esqueleto()
              : RefreshIndicator(
                  onRefresh: _cargar,
                  child: l.isEmpty
                      ? ListView(children: const [VacioMensaje('Aún no hay producciones', icono: Icons.history)])
                      : ListView.separated(
                          padding: EdgeInsets.only(bottom: 24 + MediaQuery.of(context).viewPadding.bottom),
                          itemCount: l.length,
                          separatorBuilder: (_, __) => const Divider(height: 1),
                          itemBuilder: (_, i) {
                            final x = l[i];
                            final abierta = x['estado'] == 'EN_PRODUCCION';
                            return ListTile(
                              title: Text('${x['codigo']}', style: const TextStyle(fontWeight: FontWeight.w700)),
                              subtitle: Text('${_dma('${x['fecha']}')}${x['turnoNombre'] == null ? '' : ' · turno ${'${x['turnoNombre']}'.toLowerCase()}'} · ${_c((x['unidades'] as num?) ?? 0)} unidades'
                                  '${((x['detalle'] as List?) ?? const []).isEmpty ? '' : '\n${((x['detalle'] as List?) ?? const []).cast<Map>().map((d) => '${d['producto']} ${_c((d['cantidad'] as num?) ?? 0)}').join(' · ')}'}'),
                              trailing: Insignia(abierta ? 'En producción' : 'Cerrada', tono: abierta ? Tono.warn : Tono.ok, punto: true),
                              onTap: () async {
                                await Navigator.push(context, MaterialPageRoute(builder: (_) => DetalleHoja(codigo: '${x['codigo']}')));
                                _cargar();
                              },
                            );
                          },
                        ),
                ),
    );
  }
}

/// Informe QA/UX (pestaña del perfil Producción): pedidos confirmados que aún no entran a la hoja de hoy por su turno
/// (p. ej. «mañana en la tarde» lo produce el turno día de mañana). Se ven agrupados por el día en que se producen.
class PedidosPendientesProduccion extends StatefulWidget {
  const PedidosPendientesProduccion({super.key});
  @override
  State<PedidosPendientesProduccion> createState() => _PedidosPendientesProduccionState();
}

class _PedidosPendientesProduccionState extends State<PedidosPendientesProduccion> {
  List<Map<String, dynamic>>? _lista;
  String? _error;

  Future<void> _cargar() async {
    try {
      final l = (await Api.instancia.pedidosPendientesProduccion()).cast<Map<String, dynamic>>();
      if (mounted) setState(() { _lista = l; _error = null; });
    } on ApiException catch (e) {
      if (mounted) setState(() => _error = e.mensaje);
    } catch (_) {
      if (mounted) setState(() => _error = 'Sin conexión: intenta de nuevo');
    }
  }

  @override
  void initState() { super.initState(); _cargar(); }

  @override
  Widget build(BuildContext context) {
    final l = _lista ?? const <Map<String, dynamic>>[];
    final grupos = <String, List<Map<String, dynamic>>>{};
    for (final p in l) {
      grupos.putIfAbsent(p['atrasado'] == true ? 'Atrasados · entran en la hoja actual' : 'Se produce el ${_dma('${p['produce']}')}${p['turnoNombre'] == null ? '' : ' · turno ${'${p['turnoNombre']}'.toLowerCase()}'}', () => []).add(p);
    }
    return Scaffold(
      appBar: AppBar(title: const Text('Pedidos pendientes')),
      body: _error != null
          ? ErrorReintentar(mensaje: _error!, onReintentar: _cargar)
          : _lista == null
              ? const Esqueleto()
              : RefreshIndicator(
                  onRefresh: _cargar,
                  child: l.isEmpty
                      ? ListView(children: const [VacioMensaje('No hay pedidos pendientes', icono: Icons.event_available_outlined)])
                      : ListView(padding: const EdgeInsets.all(16), children: [
                          const Text('Pedidos confirmados que aún no están en un lote.', style: TextStyle(fontSize: 12.5, color: TantaColors.textMuted)),
                          for (final g in grupos.entries) ...[
                            const SizedBox(height: 14),
                            Text(g.key, style: TextStyle(fontSize: 14, fontWeight: FontWeight.w700, color: g.key.startsWith('Atrasados') ? TantaColors.stateDanger : null)),
                            for (final p in g.value)
                              ListTile(
                                contentPadding: EdgeInsets.zero, dense: true,
                                title: Text('${p['codigo']}${p['cliente'] == null ? '' : ' · ${p['cliente']}'}'),
                                subtitle: Text('${p['faltoLote'] == null ? '' : 'Faltó producción en ${p['faltoLote']} · '}Entrega ${_dma('${p['fecha']}')}${p['entrega'] == null ? '' : ' en la ${'${p['entrega']}'.toLowerCase()}'} · '
                                    '${((p['items'] as List?) ?? const []).cast<Map>().map((i) => '${_c((i['cantidad'] as num?) ?? 0)} ${i['producto']}').join(', ')}'),
                              ),
                          ],
                        ]),
                ),
    );
  }
}
