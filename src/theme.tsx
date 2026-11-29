import { createContext, useContext, useState, useCallback, useEffect, useMemo } from 'react';
import { ConfigProvider, theme as antdTheme } from 'antd';
import type { ThemeConfig } from 'antd';

export type ThemeMode = 'dark' | 'light';

interface ThemeContextType {
  mode: ThemeMode;
  toggleTheme: () => void;
  setMode: (mode: ThemeMode) => void;
}

const ThemeContext = createContext<ThemeContextType>({
  mode: 'dark',
  toggleTheme: () => {},
  setMode: () => {},
});

export const useTheme = () => useContext(ThemeContext);

const THEME_TOKENS = {
  dark: {
    colorBgBase: '#0C0E12',
    colorBgContainer: '#14171D',
    colorBgElevated: '#181C22',
    colorBorder: '#303640',
    colorBorderSecondary: '#242A33',
    colorText: '#F2F4F7',
    colorTextSecondary: '#AAB2BF',
    colorPrimary: '#4CC69A',
    colorError: '#FF7A70',
    colorWarning: '#E9B949',
    colorInfo: '#78A9FF',
    colorSuccess: '#4CC69A',
    colorTextLightSolid: '#07110D',
  },
  light: {
    colorBgBase: '#F5F5F7',
    colorBgContainer: '#FFFFFF',
    colorBgElevated: '#FAFAFB',
    colorBorder: '#D9DCE3',
    colorBorderSecondary: '#E8E9ED',
    colorText: '#171A1F',
    colorTextSecondary: '#5B6472',
    colorPrimary: '#176B52',
    colorError: '#B42318',
    colorWarning: '#9A6700',
    colorInfo: '#175CD3',
    colorSuccess: '#176B52',
    colorTextLightSolid: '#FFFFFF',
  },
} as const;

export function createAntThemeConfig(mode: ThemeMode): ThemeConfig {
  return {
    algorithm: mode === 'dark' ? antdTheme.darkAlgorithm : antdTheme.defaultAlgorithm,
    token: {
      ...THEME_TOKENS[mode],
      borderRadius: 6,
      borderRadiusLG: 8,
      controlHeight: 32,
      fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif',
      fontFamilyCode: 'ui-monospace, "SFMono-Regular", Consolas, monospace',
      fontSize: 14,
      lineHeight: 1.55,
      wireframe: false,
    },
  };
}

export const ThemeProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [mode, setModeState] = useState<ThemeMode>(() => {
    const raw = localStorage.getItem('netlog-theme');
    const saved: ThemeMode = raw === 'dark' || raw === 'light' ? raw : 'dark';
    return saved;
  });

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', mode);
    localStorage.setItem('netlog-theme', mode);
  }, [mode]);

  const toggleTheme = useCallback(() => {
    setModeState(prev => (prev === 'dark' ? 'light' : 'dark'));
  }, []);

  const setMode = useCallback((m: ThemeMode) => {
    setModeState(m);
  }, []);

  const themeConfig = useMemo(() => createAntThemeConfig(mode), [mode]);

  return (
    <ConfigProvider theme={themeConfig}>
      <ThemeContext.Provider value={{ mode, toggleTheme, setMode }}>
        {children}
      </ThemeContext.Provider>
    </ConfigProvider>
  );
};
