/** One brand input drives interactive, chart and semantic colors in both themes.
 * Tones are calculated in perceptual OKLCH; semantic hues stay identifiable.
 * WCAG contrast is measured against the actual encoded sRGB colors.
 */
type Color = { l: number; c: number; h: number };
type RGB = [number, number, number];
const clamp = (n: number, min = 0, max = 1): number => Math.max(min, Math.min(max, n));
const linear = (v: number): number => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const srgb = (v: number): number => (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);
function rgb(hex: string): RGB {
  if (!/^#[\da-f]{6}$/i.test(hex)) throw new Error('Brand color must be a six-digit sRGB hex value');
  return [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255) as RGB;
}
function fromHex(hex: string): Color {
  const [r, g, b] = rgb(hex).map(linear) as RGB;
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const axis = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  return { l: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, c: Math.hypot(a, axis), h: (Math.atan2(axis, a) * 180) / Math.PI };
}
function toRgb({ l, c, h }: Color): RGB {
  const rad = (h * Math.PI) / 180;
  const a = c * Math.cos(rad);
  const b = c * Math.sin(rad);
  const x = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const y = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const z = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * x - 3.3077115913 * y + 0.2309699292 * z,
    -1.2684380046 * x + 2.6097574011 * y - 0.3413193965 * z,
    -0.0041960863 * x - 0.7034186147 * y + 1.707614701 * z,
  ].map(srgb) as RGB;
}
function toHex(color: Color): string {
  // Reduce chroma, not individual RGB channels, to preserve hue in sRGB.
  const bounded = { ...color, l: clamp(color.l) };
  const inGamut = (values: RGB) => values.every((value) => value >= -0.000001 && value <= 1.000001);
  let values = toRgb(bounded);
  if (!inGamut(values)) {
    let low = 0,
      high = bounded.c;
    for (let i = 0; i < 22; i++) {
      const middle = (low + high) / 2;
      if (inGamut(toRgb({ ...bounded, c: middle }))) low = middle;
      else high = middle;
    }
    values = toRgb({ ...bounded, c: low });
  }
  return `#${values
    .map((value) =>
      Math.round(clamp(value) * 255)
        .toString(16)
        .padStart(2, '0'),
    )
    .join('')}`.toUpperCase();
}
export function relativeLuminance(color: string): number {
  const [r, g, b] = rgb(color).map(linear) as RGB;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
export function contrastRatio(a: string, b: string): number {
  const x = relativeLuminance(a),
    y = relativeLuminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}
function accessible(color: string, surfaces: string[], threshold: number, dark: boolean): string {
  const meets = (candidate: string) => surfaces.every((surface) => contrastRatio(candidate, surface) >= threshold);
  if (meets(color)) return color;
  const start = fromHex(color);
  for (let i = 1; i <= 100; i++) {
    const candidate = toHex({ ...start, l: clamp(start.l + (dark ? 1 : -1) * i * 0.01) });
    if (meets(candidate)) return candidate;
  }
  const fallback = dark ? '#FFFFFF' : '#000000';
  if (!meets(fallback)) throw new Error('No accessible foreground on theme surfaces');
  return fallback;
}
// WCAG AAA normal text is 7:1 (large text 4.5:1); non-text graphics keep the 1.4.11 3:1 floor.
export const DASHBOARD_CONTRAST = {
  normalText: 7,
  largeText: 4.5,
  nonText: 3,
} as const;

// Functional neutrals are stable; brand-linked hues and semantic states are derived.
export const DASHBOARD_NEUTRALS = {
  light: {
    paper: '#F4F6FB',
    surface: '#FFFFFF',
    surfaceSoft: '#F4F6FB',
    ink: '#131926',
    ink2: '#3E4A61',
    ink3: '#47536A',
    heat0: '#7B8695',
    future: '#949494',
    cardBorder: 'rgba(19,25,38,.08)',
    shadow: '0 1px 3px rgba(19,25,38,.04)',
  },
  dark: {
    paper: '#0F1420',
    surface: '#161C2C',
    surfaceSoft: '#202738',
    ink: '#E7ECF8',
    ink2: '#C3CDE0',
    ink3: '#A8B4CD',
    heat0: '#69798D',
    future: '#686868',
    cardBorder: 'rgba(223,230,245,.12)',
    shadow: 'none',
    code: '#0A0E17',
  },
} as const;
export function createDashboardPalette(brandColor: string) {
  const source = fromHex(brandColor);
  // Keep the tonal hierarchy recognizable even for extremely light/dark brands.
  const base = { l: clamp(source.l, 0.36, 0.6), c: source.c, h: source.c < 0.0001 ? 250 : source.h };
  const textFloor = DASHBOARD_CONTRAST.normalText + 0.05;
  // Keep soft surfaces within a luminance range where the brightest/darkest
  // text color can still reach the WCAG AAA normal-text contrast floor.
  function constrainLuminance(hex: string, dark: boolean): string {
    const color = fromHex(hex);
    const targetFloor = textFloor + 0.1;
    const minLum = dark ? 0 : targetFloor * 0.05 - 0.05;
    const maxLum = dark ? 1.05 / targetFloor - 0.05 : 1;
    const value = relativeLuminance(hex);
    if (value >= minLum && value <= maxLum) return hex;
    const target = value < minLum ? minLum : maxLum;
    let low = 0;
    let high = 1;
    let best = hex;
    for (let i = 0; i < 24; i++) {
      const l = (low + high) / 2;
      const candidate = toHex({ ...color, l });
      const candidateLum = relativeLuminance(candidate);
      if (Math.abs(candidateLum - target) < Math.abs(relativeLuminance(best) - target)) best = candidate;
      if (candidateLum < target) low = l;
      else high = l;
    }
    return best;
  }
  const tone = (factor: number, chroma: number, shift = 0, semanticHue?: number): string =>
    toHex({
      l: factor >= 0 ? base.l + (1 - base.l) * factor : base.l * (1 + factor),
      c: (semanticHue === undefined ? base.c : Math.max(base.c, 0.065)) * chroma,
      h: semanticHue ?? base.h + shift,
    });
  // Calibrated relative tones, not separately configured brand colors.
  const data2 = tone(0.40724742, 0.62637771, -12.74321294);
  const data4 = tone(0.74819622, 0.25785359, -11.45298865);
  const compositionInput = tone(0.59438838, 0.4166607, -9.89967606);
  const compositionOutput = tone(0.49769914, 1.157179, 0, 78.82743804);
  const data3 = tone(0.6980217, 1.27504319, 0, 84.428628);
  const lightSoft = constrainLuminance(tone(0.91213548, 0.13093546, -7.22178666), false);
  const darkSoft = constrainLuminance(tone(-0.26948494, 0.45992067, -6.5026558), true);
  // 10px calendar cells need their own perceptual luminance range. Both
  // neutral states are visibly distinct from the card; active levels retain
  // the brand hue/chroma and are strictly ordered beyond the zero level.
  function heatTone(target: number, chroma: number): string {
    let low = 0;
    let high = 1;
    let best = toHex({ ...base, c: base.c * chroma });
    for (let i = 0; i < 16; i++) {
      const l = (low + high) / 2;
      const candidate = toHex({ ...base, l, c: base.c * chroma });
      const value = relativeLuminance(candidate);
      if (Math.abs(value - target) < Math.abs(relativeLuminance(best) - target)) best = candidate;
      if (value < target) low = l;
      else high = l;
    }
    return best;
  }
  const lightZero = relativeLuminance(DASHBOARD_NEUTRALS.light.heat0);
  const darkZero = relativeLuminance(DASHBOARD_NEUTRALS.dark.heat0);
  const darkHeat = (factor: number, chroma: number) => heatTone(darkZero + (0.7 - darkZero) * factor, chroma);
  const nonTextFloor = DASHBOARD_CONTRAST.nonText + 0.05;
  const lightSurface = [DASHBOARD_NEUTRALS.light.paper, DASHBOARD_NEUTRALS.light.surface, DASHBOARD_NEUTRALS.light.surfaceSoft, lightSoft];
  const darkSurface = [DASHBOARD_NEUTRALS.dark.paper, DASHBOARD_NEUTRALS.dark.surface, DASHBOARD_NEUTRALS.dark.surfaceSoft, darkSoft];
  function state(dark: boolean, textTone: [number, number, number], softTone: [number, number, number]) {
    const soft = constrainLuminance(tone(softTone[0], softTone[1], 0, softTone[2]), dark);
    const surfaces = dark ? darkSurface : lightSurface;
    return { fg: accessible(tone(textTone[0], textTone[1], 0, textTone[2]), [...surfaces, soft], textFloor, dark), soft };
  }
  const lightOk = state(false, [0.09646712, 0.75271095, 167.2701898], [0.91259451, 0.16025311, 161.47333542]);
  const lightAmber = state(false, [0.20759501, 0.86725603, 81.44652241], [0.93467314, 0.36667826, 91.32136404]);
  const lightRed = state(false, [0.12814509, 1.17543708, 18.06973451], [0.89886463, 0.17898423, 10.96165206]);
  const darkOk = state(true, [0.65696939, 0.93909483, 163.09322461], [-0.30250626, 0.32326021, 175.67106498]);
  const darkAmber = state(true, [0.6980217, 1.27504319, 84.428628], [-0.2271375, 0.29832925, 88.96828925]);
  const darkRed = state(true, [0.62862948, 0.91242935, 10.82238904], [-0.30240204, 0.38424755, 355.51036563]);
  const lightBrand = accessible(brandColor.toUpperCase(), lightSurface, textFloor, false);
  const darkBrand = accessible(tone(0.53631594, 0.88093159, -2.24424068), darkSurface, textFloor, true);
  const lightChartSurfaces = [DASHBOARD_NEUTRALS.light.surface, DASHBOARD_NEUTRALS.light.surfaceSoft];
  const darkChartSurfaces = [DASHBOARD_NEUTRALS.dark.surface, DASHBOARD_NEUTRALS.dark.surfaceSoft];
  const lightData = accessible(brandColor.toUpperCase(), lightChartSurfaces, nonTextFloor, false);
  const darkData = accessible(tone(0.1, 0.95), darkChartSurfaces, nonTextFloor, true);
  return {
    light: {
      brand: lightBrand,
      brandHover: accessible(tone(-0.15504942, 0.80999681, -1.69848486), lightSurface, textFloor, false),
      brandSoft: lightSoft,
      data1: lightData,
      data2: accessible(data2, lightChartSurfaces, nonTextFloor, false),
      data3: accessible(data3, lightChartSurfaces, nonTextFloor, false),
      data4: accessible(data4, lightChartSurfaces, nonTextFloor, false),
      compositionInput: accessible(compositionInput, lightChartSurfaces, nonTextFloor, false),
      compositionOutput: accessible(compositionOutput, lightChartSurfaces, 4.05, false),
      heat1: heatTone(lightZero * 0.77, 0.85),
      heat2: heatTone(lightZero * 0.54, 1.05),
      heat3: heatTone(lightZero * 0.32, 1.15),
      heat4: heatTone(lightZero * 0.15, 0.9),
      ok: lightOk.fg,
      okSoft: lightOk.soft,
      amber: lightAmber.fg,
      amberSoft: lightAmber.soft,
      red: lightRed.fg,
      redSoft: lightRed.soft,
      controlBorder: accessible(tone(0.32, 0.13), lightSurface, nonTextFloor, false),
    },
    dark: {
      brand: darkBrand,
      brandHover: accessible(tone(0.7044663, 0.58752881, -2.680881), darkSurface, textFloor, true),
      brandSoft: darkSoft,
      data1: darkData,
      data2: accessible(data2, darkChartSurfaces, nonTextFloor, true),
      data3: accessible(data3, darkChartSurfaces, nonTextFloor, true),
      data4: accessible(data4, darkChartSurfaces, nonTextFloor, true),
      compositionInput: accessible(compositionInput, darkChartSurfaces, nonTextFloor, true),
      compositionOutput: accessible(compositionOutput, darkChartSurfaces, nonTextFloor, true),
      heat1: darkHeat(0.12, 0.85),
      heat2: darkHeat(0.33, 0.9),
      heat3: darkHeat(0.58, 0.95),
      heat4: darkHeat(0.88, 0.75),
      ok: darkOk.fg,
      okSoft: darkOk.soft,
      amber: darkAmber.fg,
      amberSoft: darkAmber.soft,
      red: darkRed.fg,
      redSoft: darkRed.soft,
      controlBorder: accessible(tone(0.22, 0.13), darkSurface, nonTextFloor, true),
    },
  };
}
