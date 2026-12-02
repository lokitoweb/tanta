import 'package:intl/intl.dart';
import 'package:pdf/pdf.dart';
import 'package:pdf/widgets.dart' as pw;
import 'package:printing/printing.dart';
import 'api.dart';

/// Comprobante interno de venta/despacho/cobro en PDF, compartible por WhatsApp o correo
/// (PDF 3.2, Vendedor). No es comprobante electrónico SUNAT y así lo dice el documento.
Future<void> compartirComprobante({
  required String titulo,
  required String numero,
  required String cliente,
  required List<(String, String)> lineas,
  required String total,
  required String vendedor,
  DateTime? emitido,
  List<(String, String)> totales = const [],
}) async {
  final fecha = DateFormat('dd/MM/yyyy HH:mm').format((emitido ?? DateTime.now()).toLocal());
  // Datos de la empresa y leyenda: los administra la web (Configuración y Parámetros → comprobante_leyenda).
  final negocio = (Api.instancia.config['negocio'] as Map?) ?? const {};
  final empresa = '${negocio['nombre'] ?? ''}'.trim().isEmpty ? 'Panadería Tanta' : '${negocio['nombre']}';
  final ruc = '${negocio['ruc'] ?? ''}'.trim();
  final direccion = '${negocio['direccion'] ?? ''}'.trim();
  final leyenda = '${(Api.instancia.config['comprobantes'] as Map?)?['leyenda'] ?? ''}'.trim();
  final doc = pw.Document(title: '$titulo $numero', author: empresa);

  doc.addPage(pw.Page(
    // Ticket de 80 mm: se lee bien en el celular y en una impresora térmica.
    pageFormat: PdfPageFormat.roll80,
    margin: const pw.EdgeInsets.all(14),
    build: (_) => pw.Column(
      crossAxisAlignment: pw.CrossAxisAlignment.start,
      children: [
        pw.Center(child: pw.Text(empresa.toUpperCase(), textAlign: pw.TextAlign.center, style: pw.TextStyle(fontSize: 14, fontWeight: pw.FontWeight.bold))),
        if (ruc.isNotEmpty) pw.Center(child: pw.Text('RUC $ruc', style: const pw.TextStyle(fontSize: 8))),
        if (direccion.isNotEmpty) pw.Center(child: pw.Text(direccion, textAlign: pw.TextAlign.center, style: const pw.TextStyle(fontSize: 8))),
        pw.SizedBox(height: 10),
        pw.Text('$titulo · $numero', style: pw.TextStyle(fontSize: 10, fontWeight: pw.FontWeight.bold)),
        pw.Text('Fecha: $fecha', style: const pw.TextStyle(fontSize: 8)),
        pw.Text('Cliente: $cliente', style: const pw.TextStyle(fontSize: 8)),
        pw.Divider(),
        for (final (concepto, monto) in lineas)
          pw.Row(mainAxisAlignment: pw.MainAxisAlignment.spaceBetween, children: [
            pw.Expanded(child: pw.Text(concepto, style: const pw.TextStyle(fontSize: 9))),
            pw.Text(monto, style: const pw.TextStyle(fontSize: 9)),
          ]),
        pw.Divider(),
        for (final (concepto, monto) in totales)
          pw.Row(mainAxisAlignment: pw.MainAxisAlignment.spaceBetween, children: [
            pw.Text(concepto, style: const pw.TextStyle(fontSize: 9)),
            pw.Text(monto, style: const pw.TextStyle(fontSize: 9)),
          ]),
        pw.Row(mainAxisAlignment: pw.MainAxisAlignment.spaceBetween, children: [
          pw.Text('TOTAL', style: pw.TextStyle(fontSize: 11, fontWeight: pw.FontWeight.bold)),
          pw.Text(total, style: pw.TextStyle(fontSize: 11, fontWeight: pw.FontWeight.bold)),
        ]),
        pw.SizedBox(height: 10),
        pw.Text('Atendido por: $vendedor', style: const pw.TextStyle(fontSize: 8)),
        pw.SizedBox(height: 6),
        pw.Text(leyenda.isEmpty ? 'Documento interno. No es comprobante electrónico SUNAT.' : leyenda,
            style: pw.TextStyle(fontSize: 7, fontStyle: pw.FontStyle.italic)),
      ],
    ),
  ));

  await Printing.sharePdf(bytes: await doc.save(), filename: '${numero.replaceAll(RegExp(r'[^A-Za-z0-9-]'), '_')}.pdf');
}

/// Liquidación con firma en A4 (informe del ing, 01/12/2026): aval de la rendición del vendedor y cierre de caja chica.
/// [secciones]: título, líneas (concepto, monto) y etiqueta del total; [resumen]: (concepto, monto, destacado).
Future<void> compartirLiquidacion({
  required String titulo,
  required String archivo,
  required List<(String, String)> datos,
  required List<(String, List<(String, double)>, String)> secciones,
  required List<(String, double, bool)> resumen,
  String? nota,
  required List<String> firmas,
}) async {
  final negocio = (Api.instancia.config['negocio'] as Map?) ?? const {};
  final empresa = '${negocio['nombre'] ?? ''}'.trim().isEmpty ? 'Panadería Tanta' : '${negocio['nombre']}';
  final ruc = '${negocio['ruc'] ?? ''}'.trim();
  String s(double v) => 'S/ ${v.toStringAsFixed(2)}';
  final doc = pw.Document(title: titulo, author: empresa);
  pw.Widget fila(String a, String b, {bool fuerte = false}) => pw.Padding(
        padding: const pw.EdgeInsets.symmetric(vertical: 2.5),
        child: pw.Row(children: [
          pw.Expanded(child: pw.Text(a, style: pw.TextStyle(fontSize: 9.5, fontWeight: fuerte ? pw.FontWeight.bold : null))),
          pw.Text(b, style: pw.TextStyle(fontSize: 9.5, fontWeight: fuerte ? pw.FontWeight.bold : null)),
        ]),
      );
  doc.addPage(pw.MultiPage(
    pageFormat: PdfPageFormat.a4,
    margin: const pw.EdgeInsets.all(36),
    build: (_) => [
      pw.Row(crossAxisAlignment: pw.CrossAxisAlignment.start, children: [
        pw.Expanded(child: pw.Column(crossAxisAlignment: pw.CrossAxisAlignment.start, children: [
          pw.Text(empresa, style: pw.TextStyle(fontSize: 15, fontWeight: pw.FontWeight.bold)),
          if (ruc.isNotEmpty) pw.Text('RUC $ruc', style: const pw.TextStyle(fontSize: 9)),
        ])),
        pw.Column(crossAxisAlignment: pw.CrossAxisAlignment.end, children: [
          pw.Text(titulo.toUpperCase(), style: pw.TextStyle(fontSize: 11, fontWeight: pw.FontWeight.bold)),
          pw.Text('Impreso el ${DateFormat('dd/MM/yyyy HH:mm').format(DateTime.now())}', style: const pw.TextStyle(fontSize: 8.5)),
        ]),
      ]),
      pw.SizedBox(height: 14),
      for (final (k, v) in datos) fila(k, v),
      for (final (t, lineas, total) in secciones) ...[
        pw.SizedBox(height: 12),
        pw.Text(t, style: pw.TextStyle(fontSize: 10.5, fontWeight: pw.FontWeight.bold)),
        pw.Divider(height: 8),
        if (lineas.isEmpty) pw.Text('Sin movimientos', style: const pw.TextStyle(fontSize: 9)),
        for (final (c, m) in lineas) fila(c, s(m)),
        if (total.isNotEmpty) fila(total, s(lineas.fold<double>(0, (a, l) => a + l.$2)), fuerte: true),
      ],
      pw.SizedBox(height: 14),
      pw.Divider(height: 8),
      for (final (c, m, f) in resumen) fila(c, s(m), fuerte: f),
      if (nota != null && nota.isNotEmpty) ...[pw.SizedBox(height: 8), pw.Text(nota, style: const pw.TextStyle(fontSize: 9))],
      pw.SizedBox(height: 60),
      pw.Row(children: [
        for (final f in firmas) pw.Expanded(child: pw.Padding(
          padding: const pw.EdgeInsets.symmetric(horizontal: 18),
          child: pw.Column(children: [pw.Divider(height: 4), pw.Text(f, textAlign: pw.TextAlign.center, style: const pw.TextStyle(fontSize: 9))]),
        )),
      ]),
    ],
  ));
  await Printing.sharePdf(bytes: await doc.save(), filename: '${archivo.replaceAll(RegExp(r'[^A-Za-z0-9-]'), '_')}.pdf');
}
