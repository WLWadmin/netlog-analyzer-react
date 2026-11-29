import { createAntThemeConfig } from './theme';
import { theme as antdTheme } from 'antd';

describe('createAntThemeConfig', () => {
  it('uses the approved graphite dark theme tokens', () => {
    const config = createAntThemeConfig('dark');

    expect(config.token).toEqual(expect.objectContaining({
      colorBgBase: '#0C0E12',
      colorBgContainer: '#14171D',
      colorPrimary: '#4CC69A',
      colorText: '#F2F4F7',
      borderRadiusLG: 8,
    }));
    expect(config.algorithm).toBe(antdTheme.darkAlgorithm);
  });

  it('uses the approved light theme tokens', () => {
    const config = createAntThemeConfig('light');

    expect(config.token).toEqual(expect.objectContaining({
      colorBgBase: '#F5F5F7',
      colorBgContainer: '#FFFFFF',
      colorPrimary: '#176B52',
      colorText: '#171A1F',
      borderRadiusLG: 8,
    }));
    expect(config.algorithm).toBe(antdTheme.defaultAlgorithm);
  });
});
