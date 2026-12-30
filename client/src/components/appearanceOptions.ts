export const optionValues = {
  brandTheme: ['klic', 'royal-blue', 'navy', 'emerald', 'violet', 'ocean'],
  surface: ['solid-glass', 'flat', 'glass', 'liquid-glass'],
  fontSans: ['pretendard', 'spoqa', 'wanted', 'suit', 'paperlogy', 'noto'],
  fontMono: ['jetbrains', 'geist', 'system'],
  fontSize: ['md', 'sm', 'lg'],
  radius: ['default', 'sharp', 'rounded'],
} as const;

export type AppearanceOptions = {
  [K in keyof typeof optionValues]: (typeof optionValues)[K][number];
};

export const defaultOptions: AppearanceOptions = {
  brandTheme: optionValues.brandTheme[0],
  surface: optionValues.surface[0],
  fontSans: optionValues.fontSans[0],
  fontMono: optionValues.fontMono[0],
  fontSize: optionValues.fontSize[0],
  radius: optionValues.radius[0],
};

function pickOption<T extends string>(allowed: readonly T[], fallback: T, value: unknown): T {
  if (typeof value !== 'string') {
    return fallback;
  }
  for (const item of allowed) {
    if (item === value) {
      return item;
    }
  }
  return fallback;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function normalizeOptions(value: unknown): AppearanceOptions {
  const source = asRecord(value);
  return {
    brandTheme: pickOption(optionValues.brandTheme, defaultOptions.brandTheme, source.brandTheme),
    surface: pickOption(optionValues.surface, defaultOptions.surface, source.surface),
    fontSans: pickOption(optionValues.fontSans, defaultOptions.fontSans, source.fontSans),
    fontMono: pickOption(optionValues.fontMono, defaultOptions.fontMono, source.fontMono),
    fontSize: pickOption(optionValues.fontSize, defaultOptions.fontSize, source.fontSize),
    radius: pickOption(optionValues.radius, defaultOptions.radius, source.radius),
  };
}

export function applyOptions(options: AppearanceOptions): void {
  if (typeof document === 'undefined') {
    return;
  }
  const root = document.documentElement;
  if (!root) {
    return;
  }
  const normalized = normalizeOptions(options);
  root.dataset.brandTheme = normalized.brandTheme;
  root.dataset.surface = normalized.surface;
  root.dataset.fontSans = normalized.fontSans;
  root.dataset.fontMono = normalized.fontMono;
  root.dataset.fontSize = normalized.fontSize;
  root.dataset.radius = normalized.radius;
}
