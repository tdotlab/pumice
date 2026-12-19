/**
 * Pumice theme & typography controller.
 *
 * Manages Light ("Warm Tuff"), Dark ("Basalt"), and System theme resolution,
 * prose font stack, editor font size, line height, and reading measure.
 * All preferences serialize cleanly for `.pumice/settings.json` or localStorage.
 */

export type ThemeMode = 'light' | 'dark' | 'system';
export type ResolvedTheme = 'light' | 'dark';
export type ProseFontFamily = 'sans' | 'serif' | 'mono';

export interface AppearanceSettings {
  theme: ThemeMode;
  fontFamily: ProseFontFamily;
  fontSize: number;
  lineHeight: number;
  fullWidth: boolean;
  measureCh: number;
}

export const DEFAULT_APPEARANCE: AppearanceSettings = {
  theme: 'system',
  fontFamily: 'sans',
  fontSize: 15,
  lineHeight: 1.65,
  fullWidth: false,
  measureCh: 70,
};

export const FONT_STACKS: Record<ProseFontFamily, string> = {
  sans: 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif',
  serif: 'Georgia, "Iowan Old Style", "Palatino Linotype", Palatino, Cambria, serif',
  mono: 'ui-monospace, "Cascadia Code", "SF Mono", Menlo, Consolas, "Liberation Mono", monospace',
};

export const THEME_LABELS: Record<ThemeMode, string> = {
  light: 'Warm Tuff (Light)',
  dark: 'Basalt (Dark)',
  system: 'System',
};

const STORAGE_KEY = 'pumice.appearance.v1';

export function clampFontSize(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_APPEARANCE.fontSize;
  return Math.round(Math.min(22, Math.max(13, value)));
}

export function clampLineHeight(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_APPEARANCE.lineHeight;
  return Math.round(Math.min(2.0, Math.max(1.35, value)) * 100) / 100;
}

export function clampMeasure(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_APPEARANCE.measureCh;
  return Math.round(Math.min(110, Math.max(52, value)));
}

export function normalizeAppearance(input?: Partial<AppearanceSettings> | null): AppearanceSettings {
  const src = input ?? {};
  const theme: ThemeMode =
    src.theme === 'light' || src.theme === 'dark' || src.theme === 'system'
      ? src.theme
      : DEFAULT_APPEARANCE.theme;
  const fontFamily: ProseFontFamily =
    src.fontFamily === 'sans' || src.fontFamily === 'serif' || src.fontFamily === 'mono'
      ? src.fontFamily
      : DEFAULT_APPEARANCE.fontFamily;
  return {
    theme,
    fontFamily,
    fontSize: clampFontSize(src.fontSize ?? DEFAULT_APPEARANCE.fontSize),
    lineHeight: clampLineHeight(src.lineHeight ?? DEFAULT_APPEARANCE.lineHeight),
    fullWidth: Boolean(src.fullWidth),
    measureCh: clampMeasure(src.measureCh ?? DEFAULT_APPEARANCE.measureCh),
  };
}

export function resolveTheme(mode: ThemeMode, systemPrefersDark: boolean): ResolvedTheme {
  if (mode === 'light' || mode === 'dark') return mode;
  return systemPrefersDark ? 'dark' : 'light';
}

export function nextThemeMode(current: ThemeMode): ThemeMode {
  if (current === 'light') return 'dark';
  if (current === 'dark') return 'system';
  return 'light';
}

export function applyAppearanceToDocument(
  doc: Document,
  settings: AppearanceSettings,
  systemPrefersDark: boolean,
): ResolvedTheme {
  const normalized = normalizeAppearance(settings);
  const resolved = resolveTheme(normalized.theme, systemPrefersDark);
  const root = doc.documentElement;
  root.dataset.theme = resolved;
  root.dataset.themeMode = normalized.theme;
  root.style.colorScheme = resolved;
  root.style.setProperty('--font-editor', FONT_STACKS[normalized.fontFamily]);
  root.style.setProperty('--editor-font-size', `${normalized.fontSize}px`);
  root.style.setProperty('--editor-line-height', String(normalized.lineHeight));
  root.style.setProperty(
    '--editor-measure',
    normalized.fullWidth ? '100%' : `${normalized.measureCh}ch`,
  );
  return resolved;
}

export interface ThemeControllerOptions {
  document: Document;
  window?: Window & typeof globalThis;
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
  initial?: Partial<AppearanceSettings>;
  onChange?: (settings: AppearanceSettings, resolved: ResolvedTheme) => void;
}

export function createThemeController(options: ThemeControllerOptions) {
  const doc = options.document;
  const win = options.window ?? doc.defaultView ?? undefined;
  const storage = options.storage !== undefined ? options.storage : safeLocalStorage(win);

  let current = normalizeAppearance({
    ...loadStored(storage),
    ...(options.initial ?? {}),
  });

  const mediaQuery =
    win && typeof win.matchMedia === 'function'
      ? win.matchMedia('(prefers-color-scheme: dark)')
      : null;

  function prefersDark(): boolean {
    return Boolean(mediaQuery?.matches);
  }

  function apply(): ResolvedTheme {
    const resolved = applyAppearanceToDocument(doc, current, prefersDark());
    options.onChange?.({ ...current }, resolved);
    return resolved;
  }

  function persist() {
    if (!storage) return;
    try {
      storage.setItem(STORAGE_KEY, JSON.stringify(current));
    } catch {
      // Ignore quota / privacy mode failures.
    }
  }

  const handleMediaChange = () => {
    if (current.theme === 'system') apply();
  };

  if (mediaQuery) {
    if (typeof mediaQuery.addEventListener === 'function') {
      mediaQuery.addEventListener('change', handleMediaChange);
    } else if (typeof (mediaQuery as any).addListener === 'function') {
      (mediaQuery as any).addListener(handleMediaChange);
    }
  }

  let resolved = apply();

  return {
    getSettings(): AppearanceSettings {
      return { ...current };
    },
    getResolvedTheme(): ResolvedTheme {
      return resolved;
    },
    update(patch: Partial<AppearanceSettings>): AppearanceSettings {
      current = normalizeAppearance({ ...current, ...patch });
      resolved = apply();
      persist();
      return { ...current };
    },
    setTheme(mode: ThemeMode): ResolvedTheme {
      current = normalizeAppearance({ ...current, theme: mode });
      resolved = apply();
      persist();
      return resolved;
    },
    cycleTheme(): ThemeMode {
      const next = nextThemeMode(current.theme);
      this.setTheme(next);
      return next;
    },
    reset(): AppearanceSettings {
      current = { ...DEFAULT_APPEARANCE };
      resolved = apply();
      persist();
      return { ...current };
    },
    destroy() {
      if (!mediaQuery) return;
      if (typeof mediaQuery.removeEventListener === 'function') {
        mediaQuery.removeEventListener('change', handleMediaChange);
      } else if (typeof (mediaQuery as any).removeListener === 'function') {
        (mediaQuery as any).removeListener(handleMediaChange);
      }
    },
  };
}

function safeLocalStorage(win?: Window): Pick<Storage, 'getItem' | 'setItem'> | null {
  try {
    return win?.localStorage ?? null;
  } catch {
    return null;
  }
}

function loadStored(storage: Pick<Storage, 'getItem' | 'setItem'> | null): Partial<AppearanceSettings> {
  if (!storage) return {};
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null ? parsed : {};
  } catch {
    return {};
  }
}
