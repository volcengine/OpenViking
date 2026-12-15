import { useLayoutEffect, type ReactNode } from 'react';

export interface OpenVikingThemeProviderProps {
  theme: 'light' | 'dark' | 'system';
  children: ReactNode;
}

/** Sets the shared UI theme for the document, including overlays mounted under body. */
export function OpenVikingThemeProvider({
  theme,
  children,
}: OpenVikingThemeProviderProps) {
  // Existing styles and body portals read html.dark. Apply the requested theme
  // before paint, then remove the media listener and restore the previous class.
  useLayoutEffect(() => {
    const { classList } = document.documentElement;
    const wasDark = classList.contains('dark');
    const systemTheme =
      theme === 'system'
        ? window.matchMedia?.('(prefers-color-scheme: dark)')
        : undefined;
    const applyTheme = () => {
      classList.toggle(
        'dark',
        theme === 'dark' || systemTheme?.matches === true,
      );
    };

    applyTheme();
    systemTheme?.addEventListener('change', applyTheme);
    return () => {
      systemTheme?.removeEventListener('change', applyTheme);
      classList.toggle('dark', wasDark);
    };
  }, [theme]);

  return children;
}
