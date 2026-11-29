import type { TraceAnalysisResult } from '../diagnosis/trace';
import type {
  TracePublicError,
  TraceTaskProgress,
} from '../parsers/trace/types';
import type { TraceWorkbenchClient } from '../workbench/client';
import type {
  WorkbenchRequest,
  WorkbenchResponse,
  WorkbenchSourceRef,
} from '../workbench/protocol';

export type TraceUploadHint = 'trace' | 'json-auto';

/** Internal control identity; the public Workbench DTO and revision remain unchanged. */
export interface TraceSourceOperation {
  requestId: string;
  sourceToken: string;
  sessionId: string;
  sessionRevision: number;
}

export type TraceWorkerRequest =
  | {
      type: 'commit-workbench-source' | 'cancel-workbench-source';
      taskId: string;
      operation: TraceSourceOperation;
    }
  | {
      type: 'inspect-trace-upload';
      taskId: string;
      file: File;
      stream?: ReadableStream<Uint8Array>;
      container?: 'plain' | 'gzip';
      hint: TraceUploadHint;
      keepWorkbenchAlive: boolean;
    }
  | {
      type: 'cancel-trace-task';
      taskId: string;
    }
  | {
      type: 'workbench-request';
      taskId: string;
      request: WorkbenchRequest;
    }
  | {
      type: 'workbench-source-file';
      taskId: string;
      request: Extract<
        WorkbenchRequest,
        { type: 'add-source' | 'replace-source' | 'add-comparison-baseline' }
      >;
      file: File;
    };

export type TraceWorkerResponse =
  | {
      type: 'workbench-source-ready' | 'workbench-source-settled';
      taskId: string;
      operation: TraceSourceOperation;
    }
  | {
      type: 'trace-progress';
      taskId: string;
      progress: TraceTaskProgress;
    }
  | {
      type: 'trace-analysis-result';
      taskId: string;
      result: TraceAnalysisResult;
      workbenchSource?: WorkbenchSourceRef;
    }
  | {
      type: 'detected-source';
      taskId: string;
      source: 'har' | 'netlog';
      encoding: 'plain-json' | 'gzip-json';
    }
  | {
      type: 'source-unresolved';
      taskId: string;
    }
  | {
      type: 'trace-error';
      taskId: string;
      error: TracePublicError;
    }
  | {
      type: 'workbench-response';
      taskId: string;
      response: WorkbenchResponse;
    };

export type TraceWorkerOutcome =
  | {
      kind: 'trace';
      result: TraceAnalysisResult;
      workbench?: TraceWorkbenchClient;
    }
  | { kind: 'detected-source'; source: 'har' | 'netlog'; encoding: 'plain-json' | 'gzip-json' }
  | { kind: 'source-unresolved' };
