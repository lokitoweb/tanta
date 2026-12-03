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
export interface Tema { nombre: string; primario: string; acento: string; menu: string; menuTexto: string; menuSuave: string; menuIcono: string; fondo: string; modo?: 'oscuro'; /** Grises neutros (sin tinte azul) en modo oscuro. */ neutro?: boolean }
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
  // Paletas propias de los estilos (también se pueden elegir solas).
  corporativo: { nombre: 'Corporativo azul y amarillo', primario: '#0B3D91', acento: '#F5B700', menu: '#0B3D91', menuTexto: '#E3ECFB', menuSuave: '#A9C1EC', menuIcono: '#C7D7F4', fondo: '#F1F4F8' },
  vibrante: { nombre: 'Vibrante naranja y morado', primario: '#E8501A', acento: '#FFD23F', menu: '#3D0A52', menuTexto: '#F6EDFF', menuSuave: '#C9AEDD', menuIcono: '#E4D2F2', fondo: '#FFF8F0' },
  neobrutal: { nombre: 'Neo brutal pastel', primario: '#FF5C8A', acento: '#FFD23F', menu: '#FFFFFF', menuTexto: '#111111', menuSuave: '#555555', menuIcono: '#222222', fondo: '#FFF4D6' },
  neon: { nombre: 'Neón nocturno', primario: '#7B2FF7', acento: '#00F0FF', menu: '#120B24', menuTexto: '#EDE9FF', menuSuave: '#8C7FB5', menuIcono: '#B5A9E0', fondo: '#0B0716', modo: 'oscuro' },
  vino: { nombre: 'Ejecutivo vino y oro', primario: '#5B0E2D', acento: '#C9A227', menu: '#5B0E2D', menuTexto: '#F7E7C1', menuSuave: '#D9B98F', menuIcono: '#E6C7A1', fondo: '#F7F3EE' },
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
  if (t && HEX.test(t) && !oscuro) raiz.setProperty('--tanta-tarjeta', t);
  else raiz.removeProperty('--tanta-tarjeta');
}
