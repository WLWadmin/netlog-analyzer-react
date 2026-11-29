import {
  BranchesOutlined,
  CodeOutlined,
  FileSearchOutlined,
  LineChartOutlined,
  SwapOutlined,
} from '@ant-design/icons';
import type { FileType } from '../../utils/hashRouting';
import './FileFormatIcon.css';

export default function FileFormatIcon({ type }: { type?: FileType }) {
  let icon;
  switch (type) {
    case 'netlog': icon = <BranchesOutlined />; break;
    case 'har': icon = <SwapOutlined />; break;
    case 'trace': icon = <LineChartOutlined />; break;
    case 'log': icon = <CodeOutlined />; break;
    default: icon = <FileSearchOutlined />;
  }
  return <span className="file-format-icon" data-file-format={type} aria-hidden="true">{icon}</span>;
}
