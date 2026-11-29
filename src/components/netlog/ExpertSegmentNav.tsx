import React from 'react';
import {
  ApartmentOutlined,
  BarChartOutlined,
  ClockCircleOutlined,
  CodeOutlined,
  DatabaseOutlined,
  DeploymentUnitOutlined,
  FileTextOutlined,
  PartitionOutlined,
  SafetyOutlined,
} from '@ant-design/icons';

export interface ExpertSegmentItem {
  key: string;
  label: string;
  icon: React.ReactNode;
}

export const EXPERT_SEGMENT_ITEMS: ExpertSegmentItem[] = [
  { key: 'data-loaded', label: 'Data Loaded', icon: <DatabaseOutlined /> },
  { key: 'events', label: '事件列表', icon: <CodeOutlined /> },
  { key: 'source-chain', label: '源链路', icon: <ApartmentOutlined /> },
  { key: 'timeline', label: 'Timeline', icon: <ClockCircleOutlined /> },
  { key: 'security', label: '安全与协议', icon: <SafetyOutlined /> },
  { key: 'network-state', label: '网络状态', icon: <DeploymentUnitOutlined /> },
  { key: 'performance', label: '性能分析', icon: <BarChartOutlined /> },
  { key: 'baseline', label: 'A-B 对比', icon: <PartitionOutlined /> },
  { key: 'report', label: '完整诊断报告', icon: <FileTextOutlined /> },
];
