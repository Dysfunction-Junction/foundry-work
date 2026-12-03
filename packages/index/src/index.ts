export { IndexError, openSqlDriver, SQLCIPHER_PARAMETERS } from './driver.ts';
export type { IndexPolicy, OpenOptions, SqlDriver, SqlStatement, SqlValue } from './driver.ts';
export { applyIncremental, blobTombstone, initializeSchema } from './projection.ts';
export type { DeriveItem, ProjectionOptions, ProjectionResult } from './projection.ts';
export { search } from './search.ts';
export type { SearchHit, SearchOptions } from './search.ts';
export {
  loadTombstones, openItemKeyLookup, readIndexGeneration, rebuildIndex, rebuildIndexUnlessCurrent, searchIndex, updateIndex,
} from './store.ts';
export type { IndexGeneration, IndexItemKeyLookup, IndexStoreOptions, TombstoneSet } from './store.ts';
