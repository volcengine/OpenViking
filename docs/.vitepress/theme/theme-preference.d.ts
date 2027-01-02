export type Theme = 'light' | 'dark'
export type ThemePreference = 'auto' | Theme
export function createThemePreference(browser?: any): {
  key: string
  read(): ThemePreference
  resolve(): Theme
  toggle(): Theme
  subscribe(listener: () => void): () => void
}
