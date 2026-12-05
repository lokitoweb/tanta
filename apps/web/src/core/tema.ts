/**
 * Colores de la marca en vivo: Configuración → Marca (color principal y de acento) pintan toda la web.
 * app.css deriva de ellos los tonos suaves, el hover y el texto; aquí solo se fija el par base
 * y el color del texto sobre el principal (blanco u oscuro, el que tenga más contraste).
 */
const HEX = /^#[0-9A-Fa-f]{6}$/;

function luminancia(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** Contraste WCAG entre dos colores (1 a 21). */
export function contraste(a: string, b: string): number {
  const [x, y] = [luminancia(a), luminancia(b)].sort((m, n) => n - m);
  return (x + 0.05) / (y + 0.05);
}

/** Texto legible sobre un fondo: blanco si alcanza AA (4.5), si no el oscuro de la interfaz. */
export function textoSobre(fondo: string): string {
  return contraste(fondo, '#FFFFFF') >= 4.5 ? '#FFFFFF' : '#2A2320';
}

/**
 * Temas de la web (Configuración → Marca): color principal, acento, menú lateral y fondo de página.
 * Solo la web: la app móvil no lee estos colores. El principal y el acento se pueden ajustar después a mano.
 */
/** modo 'oscuro': transforma toda la web (fondo, tarjetas, textos, tablas, campos); ver html[data-modo="oscuro"] en app.css. */
export interface Tema { nombre: string; primario: string; acento: string; menu: string; menuTexto: string; menuSuave: string; menuIcono: string; fondo: string; modo?: 'oscuro'; /** Grises neutros (sin tinte azul) en modo oscuro. */ neutro?: boolean;
  /** Paletas de marca (propuesta de interfaz, 03/12/2026): color de tarjetas, estados Vencido / Vence hoy / Vigente y menú claro. */
  tarjeta?: string; vencido?: string; hoy?: string; vigente?: string; menuClaro?: boolean }
export const TEMAS: Record<string, Tema> = {
  terracota: { nombre: 'Terracota y miel (actual)', primario: '#B84A26', acento: '#E9A23B', menu: '#2B211C', menuTexto: '#D9CFC6', menuSuave: '#A8998C', menuIcono: '#BFB1A4', fondo: '#F9FAFB' },
  petroleo: { nombre: 'Azul petróleo y ámbar', primario: '#0B7285', acento: '#FFB020', menu: '#0F2A3A', menuTexto: '#D3E3EC', menuSuave: '#8FB0C2', menuIcono: '#A9C6D6', fondo: '#F5F7F9' },
  oliva: { nombre: 'Verde oliva y dorado', primario: '#2F7D4F', acento: '#F2B705', menu: '#1E2B22', menuTexto: '#D5E1D8', menuSuave: '#93AB9A', menuIcono: '#A9C2B0', fondo: '#F4F6F3' },
  marino: { nombre: 'Azul marino corporativo', primario: '#1D4ED8', acento: '#FFC300', menu: '#14213D', menuTexto: '#D5DCEA', menuSuave: '#8E9BB5', menuIcono: '#A7B4CC', fondo: '#F5F6F8' },
  grafito: { nombre: 'Grafito y naranja', primario: '#C2410C', acento: '#FF9F1C', menu: '#1F2328', menuTexto: '#D7DADF', menuSuave: '#959BA4', menuIcono: '#B7BCC4', fondo: '#F6F6F7' },
  nube: { nombre: 'Claro azul (fondo nube)', primario: '#2563EB', acento: '#FFB300', menu: '#1E293B', menuTexto: '#DCE3EC', menuSuave: '#94A3B8', menuIcono: '#B4C0CF', fondo: '#EEF2F7' },
  noche: { nombre: 'Modo oscuro azul noche', primario: '#1FB6E8', acento: '#FFC53D', menu: '#0A1016', menuTexto: '#E6EEF5', menuSuave: '#8FA6BA', menuIcono: '#B9CCDC', fondo: '#0F161D', modo: 'oscuro' },
  carbon: { nombre: 'Modo oscuro carbón y ámbar', primario: '#FF9F1C', acento: '#FFD166', menu: '#0C0C0E', menuTexto: '#EDEBE7', menuSuave: '#9A968F', menuIcono: '#C2BEB7', fondo: '#131316', modo: 'oscuro', neutro: true },
  dorado: { nombre: 'Modo oscuro negro y dorado', primario: '#E8B923', acento: '#FFD966', menu: '#08080A', menuTexto: '#F2EEE3', menuSuave: '#A39C88', menuIcono: '#D9C98F', fondo: '#0D0D0F', modo: 'oscuro', neutro: true },
  // Propuesta de interfaz de esolutionsnet (03/12/2026): el acento pinta el botón principal, el menú activo, el foco y los
  // títulos de sección; Vencido (coral), Vence hoy (ámbar) y Vigente (verde) siempre se distinguen.
  masa: { nombre: '1. Masa madre (trigo dorado)', primario: '#E3A857', acento: '#E3A857', menu: '#120D0A', menuTexto: '#EADCC8', menuSuave: '#A8927A', menuIcono: '#C9B49A', fondo: '#17110D', tarjeta: '#221913', vencido: '#FF8A7A', hoy: '#F2C66D', vigente: '#9BC27A', modo: 'oscuro', neutro: true },
  olivo: { nombre: '2. Olivo y centeno (menta)', primario: '#7FC8A0', acento: '#7FC8A0', menu: '#0A120E', menuTexto: '#DCEDE3', menuSuave: '#8FB5A0', menuIcono: '#B0D2BF', fondo: '#0E1713', tarjeta: '#16231D', vencido: '#FF8F73', hoy: '#F2C66D', vigente: '#7FC8A0', modo: 'oscuro', neutro: true },
  harina: { nombre: '3. Harina y terracota (claro)', primario: '#B5532E', acento: '#B5532E', menu: '#F3EBDD', menuTexto: '#3B2A20', menuSuave: '#8A7563', menuIcono: '#6B5545', fondo: '#FBF7F0', vencido: '#B42318', hoy: '#8A5A0B', vigente: '#3F6B2A', menuClaro: true },
  medianoche: { nombre: '4. Medianoche y cobre', primario: '#E08A5A', acento: '#E08A5A', menu: '#0A0F1A', menuTexto: '#DCE4F0', menuSuave: '#8E9BB5', menuIcono: '#AFBBD2', fondo: '#0D1320', tarjeta: '#151D2E', vencido: '#FF7B8A', hoy: '#F2C66D', vigente: '#6FD0A8', modo: 'oscuro' },
  ciruela: { nombre: '5. Ciruela y durazno', primario: '#F4A68A', acento: '#F4A68A', menu: '#110B16', menuTexto: '#EADFF2', menuSuave: '#A592B5', menuIcono: '#C5B4D3', fondo: '#160F1C', tarjeta: '#21172B', vencido: '#FF6B81', hoy: '#F2C66D', vigente: '#8FD3A4', modo: 'oscuro', neutro: true },
  cafe: { nombre: '6. Café y miel', primario: '#F0C24B', acento: '#F0C24B', menu: '#0F0C08', menuTexto: '#F0E4D2', menuSuave: '#B8A27F', menuIcono: '#D6C29F', fondo: '#14100B', tarjeta: '#1F1912', vencido: '#FF8A7A', hoy: '#FFB454', vigente: '#A8D08D', modo: 'oscuro', neutro: true },
  campo: { nombre: '7. Pan de campo (claro)', primario: '#8C5A2B', acento: '#F0C24B', menu: '#3B2A20', menuTexto: '#FBF3E8', menuSuave: '#D8C2A8', menuIcono: '#E8D5BD', fondo: '#F6F1EA', vencido: '#B42318', hoy: '#B26A00', vigente: '#2E7D32' },
  pizarra: { nombre: '8. Pizarra y turquesa', primario: '#4FD1C5', acento: '#4FD1C5', menu: '#0B0F11', menuTexto: '#DDE8EA', menuSuave: '#8FA3A8', menuIcono: '#B2C4C8', fondo: '#0F1416', tarjeta: '#172024', vencido: '#FF7B8A', hoy: '#F2C66D', vigente: '#8FD3A4', modo: 'oscuro', neutro: true },
  // Paletas propias de los estilos (también se pueden elegir solas).
  corporativo: { nombre: 'Corporativo azul y amarillo', primario: '#0B3D91', acento: '#F5B700', menu: '#0B3D91', menuTexto: '#E3ECFB', menuSuave: '#A9C1EC', menuIcono: '#C7D7F4', fondo: '#F1F4F8' },
  vibrante: { nombre: 'Vibrante naranja y morado', primario: '#E8501A', acento: '#FFD23F', menu: '#3D0A52', menuTexto: '#F6EDFF', menuSuave: '#C9AEDD', menuIcono: '#E4D2F2', fondo: '#FFF8F0' },
  neobrutal: { nombre: 'Neo brutal pastel', primario: '#FF5C8A', acento: '#FFD23F', menu: '#FFFFFF', menuTexto: '#111111', menuSuave: '#555555', menuIcono: '#222222', fondo: '#FFF4D6' },
  neon: { nombre: 'Neón nocturno', primario: '#7B2FF7', acento: '#00F0FF', menu: '#120B24', menuTexto: '#EDE9FF', menuSuave: '#8C7FB5', menuIcono: '#B5A9E0', fondo: '#0B0716', modo: 'oscuro' },
  vino: { nombre: 'Ejecutivo vino y oro', primario: '#5B0E2D', acento: '#C9A227', menu: '#5B0E2D', menuTexto: '#F7E7C1', menuSuave: '#D9B98F', menuIcono: '#E6C7A1', fondo: '#F7F3EE' },
  // Identidad azul de informe (pedido del ing, 05/12/2026): menú azul, encabezados de tabla azul marino, filas intercaladas y totales celeste.
  informe: { nombre: 'Azul informe (marino y celeste)', primario: '#1F3864', acento: '#2E75B6', menu: '#1F3864', menuTexto: '#DCE6F1', menuSuave: '#9DB3D3', menuIcono: '#BFD0E8', fondo: '#F4F7FB' },
  banco: { nombre: 'Azul banco (estilo BBVA)', primario: '#004481', acento: '#1973B8', menu: '#072146', menuTexto: '#D4E3F4', menuSuave: '#8FA9C8', menuIcono: '#B3C9E2', fondo: '#F4F6F9' },
  word: { nombre: 'Azul Word (tablas énfasis 1)', primario: '#2F5496', acento: '#4472C4', menu: '#203864', menuTexto: '#DDE6F5', menuSuave: '#9EB1D6', menuIcono: '#C0CEEA', fondo: '#F5F7FB' },
  tropical: { nombre: 'Tropical esmeralda y coral', primario: '#0F5132', acento: '#FF7A59', menu: '#0F5132', menuTexto: '#E6FFF4', menuSuave: '#9FE2C1', menuIcono: '#C2F0D9', fondo: '#F2FBF7' },
};

/**
 * Estilos de la web (Configuración → Marca → Estilo): cambian la forma, no solo el color —letra de títulos, esquinas,
 * tarjetas, botones y menú (html[data-estilo] en app.css)— y traen su paleta, que luego se puede cambiar en «Colores».
 */
export const ESTILOS: Record<string, { nombre: string; descripcion: string; tema: string }> = {
  clasico: { nombre: 'Clásico (actual)', descripcion: 'El diseño de siempre', tema: 'terracota' },
  corporativo: { nombre: 'Corporativo', descripcion: 'Esquinas rectas, compacto, títulos en mayúscula', tema: 'corporativo' },
  premium: { nombre: 'Premium', descripcion: 'Negro y dorado, títulos con serifa, botones redondos', tema: 'dorado' },
  vibrante: { nombre: 'Vibrante', descripcion: 'Bloques de color fuerte, muy redondo, alegre', tema: 'vibrante' },
  neobrutal: { nombre: 'Neo brutal', descripcion: 'Bordes negros gruesos, sombra sólida, pastel fuerte', tema: 'neobrutal' },
  neon: { nombre: 'Neón nocturno', descripcion: 'Oscuro morado con bordes y cifras neón', tema: 'neon' },
  ejecutivo: { nombre: 'Ejecutivo vino y oro', descripcion: 'Sobrio, ordenado, detalles dorados', tema: 'vino' },
  tropical: { nombre: 'Tropical', descripcion: 'Tarjetas de color llenas, fresco y redondo', tema: 'tropical' },
  informe: { nombre: 'Informe azul', descripcion: 'Menú azul, títulos y encabezados de tabla en azul, filas intercaladas y totales resaltados', tema: 'informe' },
};

export function aplicarMarca(marca: { colorPrimario?: string; colorAcento?: string; colorTarjeta?: string; tema?: string; estilo?: string } | undefined): void {
  const raiz = document.documentElement.style;
  const e = marca?.estilo && marca.estilo !== 'clasico' && ESTILOS[marca.estilo] ? marca.estilo : null;
  if (e) document.documentElement.dataset.estilo = e; else delete document.documentElement.dataset.estilo;
  // Menú lateral y fondo del tema elegido; sin tema, los de la paleta por defecto (tokens).
  const t0 = marca?.tema ? TEMAS[marca.tema] : undefined;
  const vars: Array<[string, keyof Tema]> = [['--tanta-surface-menu', 'menu'], ['--tanta-text-menu', 'menuTexto'], ['--tanta-text-menu-muted', 'menuSuave'], ['--tanta-text-menu-icono', 'menuIcono'], ['--tanta-surface-page', 'fondo']];
  for (const [v, k] of vars) { if (t0) raiz.setProperty(v, t0[k] as string); else raiz.removeProperty(v); }
  // Modo oscuro: el resto de colores (tarjetas, textos, bordes, campos) los cambia app.css con este atributo.
  const oscuro = t0?.modo === 'oscuro';
  if (oscuro) document.documentElement.dataset.modo = 'oscuro'; else delete document.documentElement.dataset.modo;
  if (oscuro && t0?.neutro) document.documentElement.dataset.tono = 'neutro'; else delete document.documentElement.dataset.tono;
  // Paletas de marca: tarjetas con su color y bordes que salen de él; estados propios; menú claro; títulos con el acento.
  const mezcla = (c: string, p: number) => `color-mix(in srgb, ${c} ${p}%, #FFFFFF)`;
  const T = t0?.tarjeta;
  const sup: Array<[string, string | undefined]> = [
    ['--tanta-surface-card', T], ['--tanta-surface-tarjeta', T], ['--tanta-tarjeta', T],
    ['--tanta-surface-raised', T && mezcla(T, 93)], ['--tanta-cream-50', T && mezcla(T, 93)], ['--tanta-neutral-50', T && mezcla(T, 93)],
    ['--tanta-cream-100', T && mezcla(T, 89)], ['--tanta-neutral-100', T && mezcla(T, 89)],
    ['--tanta-cream-200', T && mezcla(T, 85)], ['--tanta-neutral-200', T && mezcla(T, 85)], ['--tanta-border-subtle', T && mezcla(T, 86)],
    ['--tanta-border-tarjeta', T && mezcla(T, 86)], ['--tanta-tarjeta-borde', T && mezcla(T, 86)],
    ['--tanta-border-default', T && mezcla(T, 80)], ['--tanta-cream-300', T && mezcla(T, 80)], ['--tanta-neutral-300', T && mezcla(T, 80)],
    ['--tanta-border-strong', T && mezcla(T, 70)],
  ];
  const fondoEstado = (c: string) => oscuro ? `color-mix(in srgb, ${c} 18%, transparent)` : `color-mix(in srgb, ${c} 12%, #FFFFFF)`;
  const est: Array<[string, string | undefined]> = [
    ['--tanta-state-danger', t0?.vencido], ['--tanta-state-danger-bg', t0?.vencido && fondoEstado(t0.vencido)],
    ['--tanta-state-warn', t0?.hoy], ['--tanta-state-warn-bg', t0?.hoy && fondoEstado(t0.hoy)],
    ['--tanta-state-ok', t0?.vigente], ['--tanta-state-ok-bg', t0?.vigente && fondoEstado(t0.vigente)],
  ];
  for (const [v, val] of [...sup, ...est]) { if (val) raiz.setProperty(v, val); else raiz.removeProperty(v); }
  if (t0?.menuClaro) document.documentElement.dataset.menu = 'claro'; else delete document.documentElement.dataset.menu;
  if (t0?.vencido) document.documentElement.dataset.marca = 'propuesta'; else delete document.documentElement.dataset.marca;
  const p = marca?.colorPrimario;
  const a = marca?.colorAcento;
  // Un valor inválido no rompe la pantalla: se queda la paleta por defecto (tokens).
  if (p && HEX.test(p)) {
    raiz.setProperty('--tanta-primario', p);
    raiz.setProperty('--tanta-sobre-primario', textoSobre(p));
  } else {
    raiz.removeProperty('--tanta-primario');
    raiz.removeProperty('--tanta-sobre-primario');
  }
  if (a && HEX.test(a)) raiz.setProperty('--tanta-acento', a);
  else raiz.removeProperty('--tanta-acento');
  const t = marca?.colorTarjeta;
  // En modo oscuro el color de tarjetas lo pone el tema (un blanco guardado taparía el modo oscuro).
  if (t && HEX.test(t) && !oscuro && !T) raiz.setProperty('--tanta-tarjeta', t);
  else raiz.removeProperty('--tanta-tarjeta');
}
