/**
 * Generates shared junction table utilities for many-to-many relationships
 */
export class JunctionUtilsGenerator {
  /**
   * Generate junction utilities file
   */
  generate(): string {
    return `import { eq, and, sql } from 'drizzle-orm';
import type { PgColumn, PgTable, TableConfig } from 'drizzle-orm/pg-core';
import { withoutTransaction, runAfterCommit, type DbTransaction } from '../db/database.ts';
import { InvalidIdException } from './exceptions.ts';
import type { JunctionTableHooks, DomainHookContext } from './hooks.types.ts';

/**
 * Configuration for junction table operations
 */
export interface JunctionConfig<
  TJunctionTable extends PgTable<TableConfig>,
  TTargetTable extends PgTable<TableConfig>,
  TTarget,
> {
  /** The junction table */
  junctionTable: TJunctionTable;
  /** The target entity table */
  targetTable: TTargetTable;
  /** Column name for source entity FK in junction table */
  sourceColumn: keyof TJunctionTable['_']['columns'];
  /** Column name for target entity FK in junction table */
  targetColumn: keyof TJunctionTable['_']['columns'];
  /** Key name for source ID in hook ids object (camelCase) */
  sourceIdKey: string;
  /** Key name for target ID in hook ids object (camelCase) */
  targetIdKey: string;
}

/**
 * Execute add junction operation with full hook lifecycle
 */
export const addJunctionWithHooks = async <
  TJunctionTable extends PgTable<TableConfig>,
  DomainEnvVars extends Record<string, unknown> = Record<string, unknown>,
>(
  config: {
    junctionTable: TJunctionTable;
    sourceColumn: keyof TJunctionTable['_']['columns'];
    targetColumn: keyof TJunctionTable['_']['columns'];
    sourceIdKey: string;
    targetIdKey: string;
  },
  sourceId: string,
  targetId: string,
  rawInput: unknown,
  tx: DbTransaction,
  hooks: JunctionTableHooks<DomainEnvVars>,
  context?: DomainHookContext<DomainEnvVars>,
): Promise<void> => {
  // Before-add hook (in the caller's transaction)
  let ids: Record<string, string> = {
    [config.sourceIdKey]: sourceId,
    [config.targetIdKey]: targetId,
  };

  if (hooks.beforeAddJunction) {
    ids = await hooks.beforeAddJunction(ids, rawInput, context, { tx });
  }

  // Pre-add hook
  if (hooks.preAddJunction) {
    const preResult = await hooks.preAddJunction(ids, rawInput, tx, context);
    ids = preResult.ids as typeof ids;
  }

  // Perform add operation
  const insertValues = {
    [config.sourceColumn as string]: ids[config.sourceIdKey],
    [config.targetColumn as string]: ids[config.targetIdKey],
  };
  await tx.insert(config.junctionTable).values(insertValues as never);

  // Post-add hook
  if (hooks.postAddJunction) {
    await hooks.postAddJunction(ids, rawInput, tx, context);
  }

  // After-add hook: starts once the transaction has committed
  if (hooks.afterAddJunction) {
    const afterAddJunction = hooks.afterAddJunction;
    runAfterCommit(tx, () => afterAddJunction(ids, rawInput, context));
  }
};

/**
 * Execute remove junction operation with full hook lifecycle
 */
export const removeJunctionWithHooks = async <
  TJunctionTable extends PgTable<TableConfig>,
  DomainEnvVars extends Record<string, unknown> = Record<string, unknown>,
>(
  config: {
    junctionTable: TJunctionTable;
    sourceColumn: keyof TJunctionTable['_']['columns'];
    targetColumn: keyof TJunctionTable['_']['columns'];
    sourceIdKey: string;
    targetIdKey: string;
  },
  sourceId: string,
  targetId: string,
  rawInput: unknown,
  tx: DbTransaction,
  hooks: JunctionTableHooks<DomainEnvVars>,
  context?: DomainHookContext<DomainEnvVars>,
): Promise<void> => {
  // Before-remove hook (in the caller's transaction)
  let ids: Record<string, string> = {
    [config.sourceIdKey]: sourceId,
    [config.targetIdKey]: targetId,
  };

  if (hooks.beforeRemoveJunction) {
    ids = await hooks.beforeRemoveJunction(ids, rawInput, context, { tx });
  }

  // Pre-remove hook
  if (hooks.preRemoveJunction) {
    const preResult = await hooks.preRemoveJunction(ids, rawInput, tx, context);
    ids = preResult.ids as typeof ids;
  }

  // Perform remove operation
  const sourceCol = config.junctionTable[config.sourceColumn as keyof typeof config.junctionTable] as unknown;
  const targetCol = config.junctionTable[config.targetColumn as keyof typeof config.junctionTable] as unknown;

  await tx.delete(config.junctionTable).where(
    and(
      eq(sourceCol as never, ids[config.sourceIdKey]),
      eq(targetCol as never, ids[config.targetIdKey]),
    ),
  );

  // Post-remove hook
  if (hooks.postRemoveJunction) {
    await hooks.postRemoveJunction(ids, rawInput, tx, context);
  }

  // After-remove hook: starts once the transaction has committed
  if (hooks.afterRemoveJunction) {
    const afterRemoveJunction = hooks.afterRemoveJunction;
    runAfterCommit(tx, () => afterRemoveJunction(ids, rawInput, context));
  }
};

/**
 * Add multiple junction records (calls singular add for each to trigger hooks)
 */
export const addManyJunctions = async <
  TJunctionTable extends PgTable<TableConfig>,
  DomainEnvVars extends Record<string, unknown> = Record<string, unknown>,
>(
  config: {
    junctionTable: TJunctionTable;
    sourceColumn: keyof TJunctionTable['_']['columns'];
    targetColumn: keyof TJunctionTable['_']['columns'];
    sourceIdKey: string;
    targetIdKey: string;
  },
  sourceId: string,
  targetIds: string[],
  rawInput: unknown,
  tx: DbTransaction,
  hooks: JunctionTableHooks<DomainEnvVars>,
  context?: DomainHookContext<DomainEnvVars>,
): Promise<void> => {
  if (targetIds.length === 0) return;

  for (const targetId of targetIds) {
    await addJunctionWithHooks(config, sourceId, targetId, rawInput, tx, hooks, context);
  }
};

/**
 * Remove multiple junction records (calls singular remove for each to trigger hooks)
 */
export const removeManyJunctions = async <
  TJunctionTable extends PgTable<TableConfig>,
  DomainEnvVars extends Record<string, unknown> = Record<string, unknown>,
>(
  config: {
    junctionTable: TJunctionTable;
    sourceColumn: keyof TJunctionTable['_']['columns'];
    targetColumn: keyof TJunctionTable['_']['columns'];
    sourceIdKey: string;
    targetIdKey: string;
  },
  sourceId: string,
  targetIds: string[],
  rawInput: unknown,
  tx: DbTransaction,
  hooks: JunctionTableHooks<DomainEnvVars>,
  context?: DomainHookContext<DomainEnvVars>,
): Promise<void> => {
  if (targetIds.length === 0) return;

  for (const targetId of targetIds) {
    await removeJunctionWithHooks(config, sourceId, targetId, rawInput, tx, hooks, context);
  }
};

/**
 * An id as the database spells it. A UUID may arrive in upper case, without hyphens, in braces or as a URN,
 * an integer with leading zeros, and the database reads each as the same row. The visibility check, the
 * hooks and the SQL all have to get one form: a hook comparing ids would otherwise not recognize a row the
 * database does. What is not a known spelling is refused, not passed on for the database to interpret.
 */
export const canonicalId = (id: unknown, column: PgColumn): string => {
  const text = String(id);
  const type = column.getSQLType();
  if (type === 'uuid') {
    const digits = text.replace(/^urn:uuid:/i, '').replace(/[{}-]/g, '').toLowerCase();
    if (!/^[0-9a-f]{32}$/.test(digits)) {
      throw new InvalidIdException(\`\${text} is not a UUID\`);
    }
    return digits.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
  }
  if (type === 'integer' || type === 'bigint') {
    if (!/^-?[0-9]+$/.test(text)) {
      throw new InvalidIdException(\`\${text} is not an integer\`);
    }
    return BigInt(text).toString();
  }
  return text;
};

/**
 * The distinct ids as the database spells them
 */
export const canonicalIds = (ids: readonly unknown[], column: PgColumn): string[] => {
  return [...new Set(ids.map((id) => canonicalId(id, column)))];
};

/**
 * What replacing the targets of a source entity with the given ones changes: the links to remove and the
 * links to add. A link in both sets is in neither result - it stays, and no hook runs for it.
 *
 * The current links are locked, which does not keep others from adding new ones: the caller has to hold a
 * lock on the source row, or two concurrent replaces could both survive.
 */
export const diffJunctions = async <TJunctionTable extends PgTable<TableConfig>>(
  config: {
    junctionTable: TJunctionTable;
    sourceColumn: keyof TJunctionTable['_']['columns'];
    targetColumn: keyof TJunctionTable['_']['columns'];
  },
  sourceId: string,
  targetIds: string[],
  tx: DbTransaction,
): Promise<{ removed: string[]; added: string[] }> => {
  const sourceCol = config.junctionTable[config.sourceColumn as keyof typeof config.junctionTable] as PgColumn;
  const targetCol = config.junctionTable[config.targetColumn as keyof typeof config.junctionTable] as PgColumn;

  const rows = await tx
    .select({ targetId: targetCol })
    .from(config.junctionTable as never)
    .where(eq(sourceCol, sourceId))
    .for('update') as { targetId: unknown }[];

  const current = new Set(canonicalIds(rows.map((row) => row.targetId), targetCol));
  const requested = new Set(canonicalIds(targetIds, targetCol));
  return {
    removed: [...current].filter((id) => !requested.has(id)),
    added: [...requested].filter((id) => !current.has(id)),
  };
};

/**
 * Check if a junction record exists
 */
export const hasJunction = async <TJunctionTable extends PgTable<TableConfig>>(
  config: {
    junctionTable: TJunctionTable;
    sourceColumn: keyof TJunctionTable['_']['columns'];
    targetColumn: keyof TJunctionTable['_']['columns'];
  },
  sourceId: string,
  targetId: string,
  tx?: DbTransaction,
): Promise<boolean> => {
  const db = tx || withoutTransaction();

  const sourceCol = config.junctionTable[config.sourceColumn as keyof typeof config.junctionTable] as unknown;
  const targetCol = config.junctionTable[config.targetColumn as keyof typeof config.junctionTable] as unknown;

  const result = await db
    .select({ count: sql<number>\`count(*)\` })
    .from(config.junctionTable as never)
    .where(and(eq(sourceCol as never, sourceId), eq(targetCol as never, targetId))) as { count: number }[];

  return result[0].count > 0;
};
`;
  }
}
