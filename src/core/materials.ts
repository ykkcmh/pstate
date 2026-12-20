import { extractSkeleton, interfaceHashOf } from '../extractors/index.js';
import { buildIgnoreContext, isSensitivePath, readScannableFile, type IgnoreContext } from './files.js';
import { harvestModule } from './harvest.js';
import { sha256 } from './hash.js';
import type { ExtractedSkeleton, ModuleFileInput, ModuleMaterial, PstateConfig, ScannedFile } from './types.js';

export const PLAIN_EXTRACTED: ExtractedSkeleton = {
  ok: false,
  symbols: [],
  interfaceItems: [],
  skeleton: '',
  docs: [],
  imports: [],
};

/** Build the aggregate material + cache key for one module. Zero tokens. */
export function buildModuleMaterial(
  root: string,
  config: PstateConfig,
  moduleKey: string,
  inputs: ModuleFileInput[],
): ModuleMaterial {
  const sorted = [...inputs].sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  const symbols = [...new Set(sorted.flatMap((input) => (input.extracted.ok ? input.extracted.symbols : [])))].sort();

  const skeletonParts: string[] = [];
  for (const input of sorted) {
    if (input.extracted.ok) {
      skeletonParts.push(input.extracted.skeleton);
    }
  }
  const plainFiles = sorted.filter((input) => !input.extracted.ok).map((input) => input.relPath);
  if (!skeletonParts.length) {
    skeletonParts.push(
      plainFiles.length
        ? `// module ${moduleKey}\n// plain-text/config files (contents not sent to LLM): ${plainFiles.join(', ')}`
        : `// module ${moduleKey}\n// (empty)`,
    );
  } else if (plainFiles.length) {
    skeletonParts.push(`// other files in module: ${plainFiles.join(', ')}`);
  }
  const skeleton = skeletonParts.join('\n\n');

  const harvest = harvestModule(
    root,
    moduleKey,
    symbols,
    sorted.map((input) => ({ relPath: input.relPath, extracted: input.extracted })),
    config,
  );

  const fileParts = sorted.map((input) =>
    `${input.relPath}\0${input.ifaceHash ?? `content:${input.contentHash}`}`,
  );
  const harvestParts = [...harvest.texts]
    .sort((a, b) => (a.source < b.source ? -1 : a.source > b.source ? 1 : 0))
    .map((item) => `${item.source}\0${item.text}`);
  const inputHash = sha256(
    JSON.stringify({ files: fileParts, harvest: harvestParts, imports: harvest.imports }),
  );

  return {
    module: moduleKey,
    files: sorted,
    fileCount: sorted.length,
    symbols,
    skeleton,
    harvest,
    inputHash,
  };
}

export function inputsFromScanned(files: ScannedFile[]): ModuleFileInput[] {
  return files.map((file) => {
    const extracted = isSensitivePath(file.relPath) ? PLAIN_EXTRACTED : extractSkeleton(file.relPath, file.content);
    return {
      relPath: file.relPath,
      contentHash: file.contentHash,
      ifaceHash: interfaceHashOf(extracted),
      extracted,
    };
  });
}

/**
 * Re-read the current files of one module from disk, skipping sensitive
 * contents before skeleton extraction. Used for dirty modules only.
 */
export function loadModuleInputs(
  root: string,
  config: PstateConfig,
  moduleKey: string,
  relPaths: string[],
  ctx?: IgnoreContext,
): ModuleFileInput[] {
  const context = ctx ?? buildIgnoreContext(root, config);
  const inputs: ModuleFileInput[] = [];
  for (const relPath of [...relPaths].sort()) {
    const scanned = readScannableFile(root, relPath, context);
    if (!scanned) continue;
    const extracted = isSensitivePath(relPath) ? PLAIN_EXTRACTED : extractSkeleton(relPath, scanned.content);
    inputs.push({
      relPath,
      contentHash: scanned.contentHash,
      ifaceHash: interfaceHashOf(extracted),
      extracted,
    });
  }
  return inputs;
}

/** Module key -> current relative file paths, from a file-record map. */
export function groupFilesByModule(files: Record<string, { module: string }>): Record<string, string[]> {
  const groups: Record<string, string[]> = {};
  for (const relPath of Object.keys(files).sort()) {
    const moduleKey = files[relPath]!.module;
    (groups[moduleKey] ??= []).push(relPath);
  }
  return groups;
}

/** Build material for a module from a full scan map. */
export function materialForModuleFromScan(
  root: string,
  config: PstateConfig,
  moduleKey: string,
  scanned: ScannedFile[],
): ModuleMaterial {
  return buildModuleMaterial(root, config, moduleKey, inputsFromScanned(scanned));
}
