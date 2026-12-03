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
  petroleo: { nombre: 'Azul petróleo y ámbar', primario: '#0E6A80', acento: '#F2A93B', menu: '#0F2A3A', menuTexto: '#D3E3EC', menuSuave: '#8FB0C2', menuIcono: '#A9C6D6', fondo: '#F5F7F9' },
  oliva: { nombre: 'Verde oliva y dorado', primario: '#3D6B4F', acento: '#D9A441', menu: '#1E2B22', menuTexto: '#D5E1D8', menuSuave: '#93AB9A', menuIcono: '#A9C2B0', fondo: '#F4F6F3' },
  marino: { nombre: 'Azul marino corporativo', primario: '#1F4E8C', acento: '#F5B700', menu: '#14213D', menuTexto: '#D5DCEA', menuSuave: '#8E9BB5', menuIcono: '#A7B4CC', fondo: '#F5F6F8' },
  grafito: { nombre: 'Grafito y naranja', primario: '#C2410C', acento: '#F08C00', menu: '#1F2328', menuTexto: '#D7DADF', menuSuave: '#959BA4', menuIcono: '#B7BCC4', fondo: '#F6F6F7' },
  nube: { nombre: 'Claro azul (fondo nube)', primario: '#2563EB', acento: '#F59E0B', menu: '#1E293B', menuTexto: '#DCE3EC', menuSuave: '#94A3B8', menuIcono: '#B4C0CF', fondo: '#EEF2F7' },
  noche: { nombre: 'Modo oscuro azul noche', primario: '#2E9CC4', acento: '#F2A93B', menu: '#0A1016', menuTexto: '#C9D6E2', menuSuave: '#7F93A6', menuIcono: '#9FB3C6', fondo: '#0F161D', modo: 'oscuro' },
  carbon: { nombre: 'Modo oscuro carbón y ámbar', primario: '#E0892F', acento: '#F2C14E', menu: '#0C0C0E', menuTexto: '#D8D6D2', menuSuave: '#8E8B86', menuIcono: '#B0ADA8', fondo: '#131316', modo: 'oscuro', neutro: true },
};

export function aplicarMarca(marca: { colorPrimario?: string; colorAcento?: string; colorTarjeta?: string; tema?: string } | undefined): void {
  const raiz = document.documentElement.style;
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
