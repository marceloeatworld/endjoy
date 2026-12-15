// Light or dark, chosen on each device and kept in its browser storage. The
// page's colours are written with light-dark(), so this only sets which one.
export const APPEARANCES = ['system', 'light', 'dark'] as const;
export type Appearance = (typeof APPEARANCES)[number];

const KEY = 'endjoy.appearance';
const NAMES: Record<Appearance, string> = { system: 'System', light: 'Light', dark: 'Dark' };

export function appearanceName(appearance: Appearance): string {
  return NAMES[appearance];
}

// Dark unless this device chose otherwise.
export function readAppearance(): Appearance {
  const stored = localStorage.getItem(KEY);
  return APPEARANCES.find((appearance) => appearance === stored) ?? 'dark';
}

export function applyAppearance(appearance: Appearance): void {
  document.documentElement.style.colorScheme = appearance === 'system' ? 'light dark' : appearance;
}

export function chooseAppearance(appearance: Appearance): void {
  localStorage.setItem(KEY, appearance);
  applyAppearance(appearance);
}
