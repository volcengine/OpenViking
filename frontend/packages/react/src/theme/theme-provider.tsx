import { useLayoutEffect, type ReactNode } from 'react';

export interface OpenVikingThemeProviderProps {
  /** 指定亮色、暗色或跟随系统。Use light, dark or system preference. */
  theme: 'light' | 'dark' | 'system';
  /** 主题作用范围内的应用内容。Application content. */
  children: ReactNode;
}

/**
 * 设置文档与浮层主题，无需提供请求配置。
 * Sets the document theme, including overlays.
 *
 * @example
 * ```tsx
 * import { OpenVikingThemeProvider } from '@openviking/react/theme'
 * import { UserAvatar } from '@openviking/react'
 * import '@openviking/react/components/user-avatar/style.css'
 *
 * function Demo() {
 *   return <OpenVikingThemeProvider theme="system"><UserAvatar name="Ada" /></OpenVikingThemeProvider>
 * }
 * ```
 */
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
