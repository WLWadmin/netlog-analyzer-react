import UploadZone from '../netlog/UploadZone';
import type { FileParserId } from '../../upload/fileFormatTypes';
import type { IntakeState } from '../../upload/useAnalysisIntake';
import AnalysisProgressPanel from './AnalysisProgressPanel';
import FormatRecommendation from './FormatRecommendation';
import ParserModeSelect, { type ParserMode } from './ParserModeSelect';
import './uploadEntry.css';
import FileQualityPanel from '../shared/FileQualityPanel';
import type { ReactNode } from 'react';

interface UploadEntryProps {
  taskPanel?: ReactNode;
  traceEnabled: boolean;
  state: IntakeState;
  parserMode: ParserMode;
  onParserModeChange(mode: ParserMode): void;
  onFilesSelected(files: File[]): void;
  onConfirm(parserId: FileParserId): void;
  onReset(): void;
  onCancel(): void;
  onContinue(): void;
}

const UploadEntry: React.FC<UploadEntryProps> = ({
  traceEnabled,
  state,
  parserMode,
  onParserModeChange,
  onFilesSelected,
  onConfirm,
  onReset,
  onCancel,
  onContinue,
  taskPanel,
}) => {
  const progress = state.status === 'ready'
    ? state.progress
    : state.status === 'probing'
      || state.status === 'validating'
      || state.status === 'parsing'
      ? state.progress
        : undefined;
  const canSelectFile = state.status === 'idle' || state.status === 'completed';

  return (
    <section className="upload-entry" aria-labelledby="upload-entry-title"
      onDragOver={event => event.preventDefault()}
      onDropCapture={event => {
        if (canSelectFile) return;
        event.preventDefault();
        event.stopPropagation();
        const files = Array.from(event.dataTransfer.files);
        if (files.length) onFilesSelected(files);
      }}>
      <div className="upload-console">
        <div className="upload-console-main">
      <header className="upload-entry-heading">
        <div>
          <h2 id="upload-entry-title">导入诊断文件</h2>
          <p>选择文件后，系统将在本地识别格式并开始分析。</p>
        </div>
      </header>

          <ParserModeSelect
            value={parserMode}
            traceEnabled={traceEnabled}
            onChange={onParserModeChange}
          />

          {canSelectFile || progress ? (
            <div className="upload-intake-stage">
              {canSelectFile ? <UploadZone onFilesSelected={onFilesSelected} multiple /> : null}
              {progress ? (
                <AnalysisProgressPanel
                  progress={progress}
                  autoContinueAt={state.status === 'ready' ? state.autoContinueAt : undefined}
                  onCancel={onCancel}
                  onContinue={onContinue}
                />
              ) : null}
            </div>
          ) : null}

          {state.status === 'awaiting-confirmation' ? (
            <FormatRecommendation
              resolution={state.resolution}
              onConfirm={onConfirm}
              onReset={onReset}
            />
          ) : null}

          {state.status === 'failed' && state.resolution ? (
            <FormatRecommendation
              resolution={state.resolution}
              requestedParserId={state.code === 'PARSER_MISMATCH'
                ? parserMode === 'recommend' ? undefined : parserMode
                : undefined}
              onConfirm={onConfirm}
              onReset={onReset}
            />
          ) : null}

          {state.status === 'failed' && !state.resolution ? (
            <div className="format-state format-error" role="alert">
              <strong>分析已停止</strong>
              <p>{state.message}</p>
              <FileQualityPanel report={state.qualityReport} />
              <button type="button" onClick={onReset}>重新选择文件</button>
            </div>
          ) : null}
          <p className="home-intake-note">独立分析是默认方式；同次复现关联和 A/B 对比保留明确入口。</p>
        </div>
        <div className="home-task-column">{taskPanel}</div>
      </div>
    </section>
  );
};

export default UploadEntry;
