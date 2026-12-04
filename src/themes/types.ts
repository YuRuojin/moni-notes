export type ThemeMode = 'light' | 'dark';
export type ThemeTokenName = `--animal-${string}` | `--moni-${string}`;
export type ThemeTokens = Partial<Record<ThemeTokenName, string>>;

export interface ThemePlugin {
  apiVersion: 1;
  id: string;
  label: string;
  tokens: Record<ThemeMode, ThemeTokens>;
}
