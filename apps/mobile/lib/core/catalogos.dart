import 'package:flutter/foundation.dart';
import 'api.dart';

/// Catálogos administrables (Maestros → Tablas auxiliares en la web): medios de pago, tipos de documento,
/// tipos de insumo y unidades. Se cargan una vez al entrar; las reglas salen de sus atributos.
final catalogos = ValueNotifier<Map<String, dynamic>>({});

Future<void> cargarCatalogos() async {
  try { catalogos.value = await Api.instancia.catalogos(); } catch (_) {}
}

/// Sin conexión todavía se puede cobrar en efectivo.
const _efectivo = {'codigo': 'EFECTIVO', 'nombre': 'Efectivo', 'requiereOperacion': false, 'enVentas': true, 'enCobranza': true,
  'enCompras': true, 'cajaChica': true, 'esCredito': false};

List<Map<String, dynamic>> _lista(String clave) => ((catalogos.value[clave] as List?) ?? const []).cast<Map<String, dynamic>>();

/// Medios habilitados para un proceso: 'enVentas', 'enCobranza' o 'enCompras'.
List<Map<String, dynamic>> mediosPago(String uso) {
  final l = _lista('mediosPago').where((m) => m[uso] == true).toList();
  return l.isEmpty ? [_efectivo] : l;
}

Map<String, dynamic>? medioPago(String codigo) => _lista('mediosPago').where((m) => m['codigo'] == codigo).firstOrNull;
bool requiereOperacion(String codigo) => medioPago(codigo)?['requiereOperacion'] == true;
bool esCredito(String codigo) => medioPago(codigo)?['esCredito'] == true;
String nombreMedio(String codigo) => '${medioPago(codigo)?['nombre'] ?? codigo}';

/// Informe QA #02, caso 03: el medio con la cuenta a la que llega («Yape · Panadería Tanta · N.° …»), salvo el efectivo.
String etiquetaMedio(Map<String, dynamic> m) {
  final k = _lista('cuentasCaja').where((x) => x['codigo'] == m['cuentaCaja']).firstOrNull;
  if (k == null || k['tipo'] == 'EFECTIVO') return '${m['nombre']}';
  return '${m['nombre']} · ${k['nombre']}${'${k['numero'] ?? ''}'.isEmpty ? '' : ' · N.° ${k['numero']}'}';
}

List<Map<String, dynamic>> tiposGasto() => _lista('tiposGasto');

/// Boleta, factura, nota de pedido… lo que el cliente elige al cerrar su pedido (la factura exige RUC).
List<Map<String, dynamic>> comprobantesVenta() => _lista('comprobantesVenta');

List<Map<String, dynamic>> tiposDocumento() {
  final l = _lista('tiposDocumento');
  return l.isEmpty ? [{'codigo': 'FACTURA', 'nombre': 'Factura', 'creditoFiscal': true}] : l;
}

/// Turnos de la hoja de producción (mañana, noche…) y motivos de reclamo: catálogos administrables.
List<Map<String, dynamic>> turnosProduccion() => _lista('turnosProduccion');
List<Map<String, dynamic>> tiposReclamo() => _lista('tiposReclamo');
