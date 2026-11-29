import React, { useId } from 'react';
import { Radio } from 'antd';
import { COMPARISON_CONDITIONS, type ComparisonConditions } from '../../diagnosis/shared/comparisonConditions';

const ComparisonConditionsForm: React.FC<{
  value: ComparisonConditions;
  onChange: (value: ComparisonConditions) => void;
}> = ({ value, onChange }) => {
  const id = useId();
  return (
  <fieldset className="comparison-conditions">
    <legend>采集条件（人工声明）</legend>
    {COMPARISON_CONDITIONS.map(([key, label]) => (
      <div key={key}>
        <span id={`${id}-${key}`}>{label}</span>
        <Radio.Group aria-labelledby={`${id}-${key}`} value={value[key] ?? 'unknown'}
          onChange={event => onChange({ ...value, [key]: event.target.value })}
          options={[{ label: '未知', value: 'unknown' }, { label: '一致', value: 'same' }, { label: '不同', value: 'different' }]} />
      </div>
    ))}
  </fieldset>
  );
};

export default ComparisonConditionsForm;
