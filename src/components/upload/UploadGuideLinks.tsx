const guides = [
  {
    code: 'NETLOG',
    question: '从 Chrome/Edge 开始记录网络栈事件',
    scope: '打开 chrome://net-export 或 edge://net-export，开始记录后复现问题',
    title: 'NetLog 获取指南',
    href: 'https://bytedance.larkoffice.com/docx/NfwtdMpCLoh04yx0xnec1PXCnnf',
  },
  {
    code: 'HAR',
    question: '从 DevTools Network 导出请求记录',
    scope: '打开 Network，复现问题后导出 HAR',
    title: 'HAR 获取指南',
    href: 'https://bytedance.larkoffice.com/wiki/NbIuwtlAKi0C1nk2SkdcLcjTnDb',
  },
  {
    code: 'TRACE',
    question: '从 DevTools Performance 录制页面表现',
    scope: '开始录制，复现卡顿后导出 Profile',
    title: 'Trace 获取指南',
    documentTitle: '【用户操作】获取Performance Profile',
    href: 'https://bytedance.larkoffice.com/docx/doxcnOUCJvHuGOVvdUbnXFQR4sd',
  },
  {
    code: 'LOG',
    question: '从应用侧收集同一时段的 Go 服务日志',
    scope: '用于补充服务端流程、结果与上下文',
    title: 'Go Log 获取指南',
    href: 'https://bytedance.larkoffice.com/wiki/O6UJwfl0UivPlBk7pCHcrzxfnJd',
  },
  {
    code: 'WIRESHARK',
    question: '仅采集参考 · 当前不支持导入',
    scope: '',
    title: 'Wireshark 获取指南',
    documentTitle: 'Wireshark 网络抓包；当前分析器不支持导入 .pcap / .pcapng',
    href: 'https://bytedance.larkoffice.com/docx/FOkgd68wLoJphWxUusecTEDTnFc',
  },
];

const UploadGuideLinks: React.FC = () => (
  <section className="upload-capability-map" aria-labelledby="upload-capability-title">
    <div className="upload-capability-heading">
      <h2 id="upload-capability-title">如何采集诊断文件？</h2>
      <span>按文件格式查看采集步骤和导出方法。</span>
    </div>
    <div className="upload-capability-grid">
      {guides.map(guide => (
        <article key={guide.code}>
          <code>{guide.code}</code>
          <strong>{guide.question}</strong>
          {guide.scope ? <span>{guide.scope}</span> : null}
          <a href={guide.href} title={guide.documentTitle} target="_blank" rel="noopener noreferrer">
            {guide.title} <span aria-hidden="true">↗</span>
          </a>
        </article>
      ))}
    </div>
  </section>
);

export default UploadGuideLinks;
