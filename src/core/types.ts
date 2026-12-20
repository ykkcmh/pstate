export type ModuleSource = 'llm' | 'harvest' | 'skeleton' | 'placeholder';

export interface Baseline {
  commit: string | null;
  workspaceHash: string | null;
  capturedAt: string;
}

export interface FileRecord {
  size: number;
  mtime: number;
  contentHash: string;
  ifaceHash: string | null;
  module: string;
}

export interface ModuleRecord {
  summaryFile: string;
  inputHash: string;
  symbols: string[];
  source: ModuleSource;
  stale: boolean;
  explored: boolean;
  updatedAt: string;
}

export interface TaskState {
  current: string | null;
  next: string | null;
}

export interface Stats {
  syncs: number;
  llmCalls: number;
  tokensUsed: number;
  tokensSavedEstimate: number;
}

export interface Manifest {
  version: 1;
  baseline: Baseline;
  files: Record<string, FileRecord>;
  modules: Record<string, ModuleRecord>;
  task: TaskState;
  stats: Stats;
}

export interface ResolvedLlmConfig {
  baseUrl: string | null;
  apiKey: string | null;
  model: string | null;
  maxInputTokens: number;
  includeHarvest: boolean;
}

export interface PstateConfig {
  dir: string;
  moduleDepth: number;
  ignore: string[];
  llm: ResolvedLlmConfig;
  init: { budget: number; hotModules: number };
  resume: { briefMaxLines: number };
}

export interface ExtractedSkeleton {
  /** False means "treat as plain text": unsupported language or parse failure. */
  ok: boolean;
  symbols: string[];
  interfaceItems: string[];
  skeleton: string;
  docs: string[];
  imports: string[];
}

export interface HarvestText {
  source: string;
  text: string;
}

export interface HarvestResult {
  texts: HarvestText[];
  imports: string[];
  coverage: number;
  sufficient: boolean;
  hitSymbols: string[];
  missingSymbols: string[];
}

export interface SummaryFields {
  responsibility: string;
  interface: string;
  dependencies: string;
  notes: string;
  symbols: string[];
}

export type ChangeKind = 'added' | 'modified' | 'deleted';

export type DirtyReasonKind =
  | 'new-module'
  | 'new-file'
  | 'deleted-file'
  | 'interface-changed'
  | 'plain-changed'
  | 'summary-missing';

export interface DirtyReason {
  file: string;
  kind: DirtyReasonKind;
}

export interface SemanticChange {
  relPath: string;
  module: string;
  kind: ChangeKind;
  oldRecord: FileRecord | null;
  /** Present for added/modified non-deleted files. */
  file?: ScannedFile;
  /** Present when the new file was parsed as code. */
  extracted?: ExtractedSkeleton;
  reason?: DirtyReasonKind;
}

export interface NonsemanticChange {
  relPath: string;
  module: string;
  kind: ChangeKind;
  reason: 'content-identical' | 'interface-unchanged' | 'sensitive-file' | 'ignored-now';
}

export interface ScannedFile {
  relPath: string;
  absPath: string;
  size: number;
  mtime: number;
  content: string;
  contentHash: string;
}

export interface ModuleFileInput {
  relPath: string;
  contentHash: string;
  ifaceHash: string | null;
  extracted: ExtractedSkeleton;
}

export interface ModuleMaterial {
  module: string;
  files: ModuleFileInput[];
  fileCount: number;
  symbols: string[];
  skeleton: string;
  harvest: HarvestResult;
  inputHash: string;
}

export interface ChangeSet {
  semantic: SemanticChange[];
  nonsemantic: NonsemanticChange[];
  changedPaths: string[];
  deletedPaths: string[];
  /** Modules whose interface/content needs summary work. */
  dirtyModules: string[];
  dirtyReasons: Record<string, DirtyReason[]>;
  /** Manifest file records to write: new record, or null when removed. */
  fileUpdates: Record<string, FileRecord | null>;
  /** Unchanged-content files whose stat metadata should be refreshed. */
  touched: Array<{ relPath: string; size: number; mtime: number }>;
  /** True when git history was used (candidate list from git diff + untracked). */
  usedGit: boolean;
}
