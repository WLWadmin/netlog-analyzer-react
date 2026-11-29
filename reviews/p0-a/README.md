# P0-A 导出决策与验收

2026-11-11 确认恢复默认导出真实诊断数据。NetLog 和 Go JSON 沿用兼容字段结构，Go TXT 导出原始日志行，CSV 保留编码和公式保护。复制和下载使用同一份数据快照。HAR、Trace、证据包和交接摘要沿用各自原有字段边界。变更细节、测试迁移和实际验证见 [导出纠偏记录](diagnostic-export-restoration.md)。

## 验收与复验

- [纠偏候选的验证结果与剩余边界](diagnostic-export-restoration.md#实际检查)和 [PR 说明](pr-description.md)记录最终方案。真实样本、大文件、实际消费者和 Edge / Excel 的现场验收状态以同一候选的执行证据为准。
- [离线兼容性探针](verify-runtime-acceptance.cjs)的固定 [合成样本](runtime-fixtures/)针对原候选。当前工作树的 Go JSON 带有 `lineNumber`，与探针的历史快照存在字段差异。独立的 [CSV 验证脚本](verify-csv-artifact.py)仍可验证 CSV 样本。
- [早期运行验收](runtime-acceptance.md)、[检查矩阵](runtime-checks.json)和[性能观测](runtime-performance.json)保留当时的记录，适用于当时的生产基线。其匿名分享样本与结论供历史复核。

## 历史资料

旧匿名分享方案、兼容性讨论、REVIEW-C 实现与测试设计、合成 JSON 对照、早期验证和性能记录已集中索引到 [PR #3 合并提交的资料快照](https://github.com/WLWadmin/netlog-analyzer-react/tree/b7e51c7eb79f8fb36811b247778916389953094d/reviews/p0-a)。离线可通过 `git show b7e51c7:reviews/p0-a/<文件名>` 读取该版本。

已撤销的匿名 Schema 与专用验证脚本见 [撤销前的固定快照](https://github.com/WLWadmin/netlog-analyzer-react/tree/f4dd91380da343d97faa02a6f0ecae49dad2fe19/reviews/p0-a)。早期技术复核、CI 和验收结论绑定各自的候选版本。
