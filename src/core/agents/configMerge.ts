import type { PlannedFile } from './configFiles.js';

/** Only parser/shape errors from explicitly supported configuration files can be retried. */
export class ConfigFormatError extends Error {}
export class RebuildableConfigError extends Error {}

type Snapshot = Pick<PlannedFile, 'path' | 'before' | 'existed'>;

export function mergeConfigFile(snapshot: Snapshot, allowRebuild: boolean | undefined, build: (input: Snapshot) => PlannedFile): PlannedFile {
  try { return build(snapshot); }
  catch (error) {
    if (!snapshot.existed || !(error instanceof ConfigFormatError)) throw error;
    if (!allowRebuild) throw new RebuildableConfigError(error.message);
    // A blank input is used only to generate the new contents. The original
    // snapshot remains the source for revision checks, backups and restore.
    const fresh = build({ path: snapshot.path, before: '', existed: false });
    return { ...fresh, ...snapshot, rebuilt: true };
  }
}
