export type FreshnessLevel = 'fresh' | 'facts-behind' | 'stale';

export interface RelatedModule {
  module: string;
  score: number;
  direct: boolean;
  hits: string[];
  proximityTo: string | null;
}

export interface TestClue {
  relPath: string;
  uncommitted: boolean;
  changedSinceBaseline: boolean;
  markers: string[];
}

export interface Freshness {
  level: FreshnessLevel;
  line: string;
  changedCount: number;
  taskRelatedCount: number;
  changedPaths: string[];
  taskModules: string[];
  relatedModules: RelatedModule[];
  uncommittedFiles: string[];
  testClues: TestClue[];
  brief: string;
  briefLines: number;
  printPrompt: string;
  printLines: number;
}

export interface ModuleItem {
  module: string;
  summaryFile: string;
  source: string;
  stale: boolean;
  explored: boolean;
  updatedAt: string;
  inputHash: string;
  symbols: string[];
  files: string[];
  fileCount: number;
  responsibility: string;
  summary: string | null;
}

export interface Baseline {
  commit: string | null;
  workspaceHash: string | null;
  capturedAt: string;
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

export interface HistoryEntry {
  name: string;
  checkpoint: string;
  archivedAt: string | null;
  baseline: Baseline | null;
  task: TaskState | null;
  stats: Stats | null;
  hasSnapshot: {
    project: boolean;
    state: boolean;
    manifest: boolean;
  };
}

export interface LlmInfo {
  configured: boolean;
  missingReason: string;
  model: string | null;
  baseUrl: string | null;
}

export interface OverviewBase {
  initialized: boolean;
  root: string;
  projectName: string;
  dir: string;
  configExists?: boolean;
  llm: LlmInfo;
  history: HistoryEntry[];
}

export interface OverviewUninitialized extends OverviewBase {
  initialized: false;
}

export interface OverviewInitialized extends OverviewBase {
  initialized: true;
  goal: string;
  done: string;
  task: TaskState;
  stats: Stats;
  baseline: Baseline;
  freshness: Freshness;
  modules: ModuleItem[];
  moduleCount: number;
  staleCount: number;
}

export type Overview = OverviewUninitialized | OverviewInitialized;

export interface ConfigValues {
  dir: string;
  moduleDepth: number;
  ignore: string[];
  llm: {
    baseUrl: string;
    model: string;
    apiKeyConfigured: boolean;
    maxInputTokens: number;
    includeHarvest: boolean;
  };
  init: { budget: number; hotModules: number };
  resume: { briefMaxLines: number };
}

export interface ConfigResponse {
  file: string;
  filePath: string;
  exists: boolean;
  values: ConfigValues;
  llm: { configured: boolean; missingReason: string };
}

export interface DirtyReason {
  file: string;
  kind: string;
}

export interface SyncPreview {
  text: string;
  filesChanged: number;
  modulesUpdated: number;
  dirtyModules: string[];
  dirtyReasons: Record<string, DirtyReason[]>;
  nonsemantic: Array<{ relPath: string; module: string; kind: string; reason: string }>;
  removedModules: string[];
  changedPaths: string[];
}

export interface SyncResult {
  dryRun: boolean;
  filesChanged: number;
  modulesUpdated: number;
  changedPaths: string[];
  dirtyModules: string[];
  dirtyReasons: Record<string, DirtyReason[]>;
  removedModules: string[];
  billText: string;
  llmCalls: number;
  tokensUsed: number;
  warnings: string[];
}

export interface SummarizeResult {
  historyRelPath: string;
  checkpoint: string;
  llmCalls: number;
  tokensUsed: number;
  warnings: string[];
  cleared: string[];
  staleModules: string[];
  baselineCommit: string | null;
  baselineCapturedAt: string;
  previousBaselineCommit: string | null;
  nextCommand: string;
}

export interface InitResult {
  filesScanned: number;
  modulesTotal: number;
  selectedModules: string[];
  entryModules: string[];
  placeholderModules: string[];
  llmCalls: number;
  tokensUsed: number;
  budget: number;
  budgetUsedEstimate: number;
  fullRereadTokens: number;
  warnings: string[];
  gitignoreAdded: string[];
  stateDir: string;
}

export interface LlmTestResponse {
  ok: boolean;
  model?: string | null;
  latencyMs?: number;
  tokens?: number | null;
  error?: string;
}

export interface HistorySnapshot {
  name: string;
  project: string | null;
  state: string | null;
  meta: unknown;
}
