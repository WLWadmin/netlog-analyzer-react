import { render, screen, within } from '@testing-library/react';
import UploadGuideLinks from './UploadGuideLinks';

it('shows practical collection starting points with five acquisition guides in one grid', () => {
  render(<UploadGuideLinks />);
  expect(screen.getByRole('heading', { name: '如何采集诊断文件？' })).not.toBeNull();
  expect(screen.getByText('打开 chrome://net-export 或 edge://net-export，开始记录后复现问题')).not.toBeNull();
  expect(screen.getByText('打开 Network，复现问题后导出 HAR')).not.toBeNull();
  expect(screen.getByText('开始录制，复现卡顿后导出 Profile')).not.toBeNull();
  expect(screen.getByText('用于补充服务端流程、结果与上下文')).not.toBeNull();
  expect(screen.getAllByRole('article')).toHaveLength(5);
  expect(screen.getAllByRole('link')).toHaveLength(5);
  expect(screen.getByRole('link', { name: 'Trace 获取指南' }).getAttribute('href'))
    .toBe('https://bytedance.larkoffice.com/docx/doxcnOUCJvHuGOVvdUbnXFQR4sd');
  const wireshark = screen.getByRole('link', { name: 'Wireshark 获取指南' });
  expect(wireshark.getAttribute('href'))
    .toBe('https://bytedance.larkoffice.com/docx/FOkgd68wLoJphWxUusecTEDTnFc');
  const wiresharkArticle = screen.getAllByRole('article').find(article => article.contains(wireshark));
  if (!wiresharkArticle) throw new Error('Wireshark guide article missing');
  expect(within(wiresharkArticle).getByText('仅采集参考 · 当前不支持导入')).not.toBeNull();
  screen.getAllByRole('link').forEach(link => {
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
  });
});
