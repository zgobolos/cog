import { FieldDefinition, ModelDefinition, RelationshipDefinition } from '../types/model.types.ts';
import { getPrimaryKeyName } from '../utils/field.utils.ts';
import { capitalize, toCamelCase, toSingularRelationName, toSnakeCase } from '../utils/string.utils.ts';

/**
 * Generates domain API layer with CRUD operations and hooks
 */
export class DomainAPIGenerator {
  private models: ModelDefinition[];
  private isCockroachDB: boolean;

  constructor(models: ModelDefinition[], options: { isCockroachDB?: boolean } = {}) {
    this.models = models;
    this.isCockroachDB = options.isCockroachDB === true;
  }

  /**
   * Generate domain API files
   */
  generateDomainAPIs(): Map<string, string> {
    const files = new Map<string, string>();

    // Generate hooks types
    files.set('domain/hooks.types.ts', this.generateHooksTypes());

    // Generate individual domain APIs
    for (const model of this.models) {
      const domainAPI = this.generateModelDomainAPI(model);
      files.set(`domain/${model.name.toLowerCase()}.domain.ts`, domainAPI);
    }

    // Generate index file
    files.set('domain/index.ts', this.generateDomainIndex());

    return files;
  }

  /**
   * Generate hooks types
   */
  private generateHooksTypes(): string {
    return `import { SQL } from 'drizzle-orm';
import { type DbTransaction } from '../db/database.ts';
import { type WhereFilter } from '../utils/filter.utils.ts';

/**
 * Domain hook context that receives all variables from the Hono context.
 * The generic DomainEnvVars type will contain all custom variables defined
 * in your application's Env type.
 *
 * Example:
 * If your Env type has Variables: { requestId?: string; userId?: string; tenantId?: string }
 * Then in hooks you can access: context.requestId, context.userId, context.tenantId
 */
export type DomainHookContext<DomainEnvVars extends Record<string, unknown> = Record<string, unknown>> = DomainEnvVars;

/**
 * Query options for domain operations
 * - where: Can be a WhereFilter object (from REST) or raw SQL (from hooks) - findMany only
 * - include: Array of relationship names to eagerly load - find* methods
 * - limit/offset/orderBy/orderDirection: Pagination - findMany only
 * - skipSanitization: Skip field exposure filtering (default: false) - all methods
 */
export interface QueryOptions {
  // Filtering (findMany only)
  where?: WhereFilter | SQL;

  // Pagination (findMany only)
  limit?: number;
  offset?: number;
  orderBy?: string;
  orderDirection?: 'asc' | 'desc';

  // Relationship loading (find* methods)
  include?: string[];

  // Sanitization control (all methods, default: false)
  skipSanitization?: boolean;

  // Soft-delete control (find* methods, default: false): include soft-deleted rows
  withSoftDeleted?: boolean;

  // Keep given timestamps (create/createMany, default: false; honored only with trusted): a createdAt or
  // updatedAt in the input is written instead of the default, a missing one still gets the default
  keepTimestamps?: boolean;

  // Trusted write (create/update/delete, default: false): server code writing its own values. Lifts
  // the model's accept rules (accept: "never", and "create" on update); the columns COG manages -
  // timestamps, the soft-delete column, the primary key on update - stay stripped. The write hooks see
  // it as meta.trusted (a delete only forwards it). Never set it from request input, nor while
  // forwarding a caller's input; the generated REST layer never does.
  trusted?: boolean;
}

/**
 * Options of update(): QueryOptions plus the conditional and atomic parts. Both are server-only by
 * construction - the generated REST layer passes neither - and both make the update run in a savepoint,
 * so a failure also undoes what its before* and pre* hooks wrote.
 */
export interface UpdateOptions<NumericField extends string = string> extends QueryOptions {
  // Update only if the row also matches this condition (a WhereFilter, validated like a findMany filter -
  // a hidden field needs the SQL form - or an SQL condition). A row that exists but does not match
  // throws ConditionFailedException; a missing row NotFoundException
  onlyIf?: WhereFilter | SQL;
  // Add to numeric fields in SQL (field = field + amount), atomic under concurrency. A field may not be
  // both set by the input and incremented. post* and after* see the computed value
  increment?: Partial<Record<NumericField, number>>;
}

/**
 * Options of upsert(): which unique key decides that a row already exists, and what happens then
 */
export interface UpsertOptions<UniqueTarget extends readonly string[] = readonly string[]> extends QueryOptions {
  // The fields of the primary key, a unique field or a unique index (not one with its own where)
  conflictTarget: UniqueTarget;
  // 'update': update the existing row (the update pipeline, accept rules as on update);
  // 'nothing': return it through findById, so the read hooks decide whether the caller sees it
  onConflict: 'update' | 'nothing';
}

/**
 * The outcome of upsert(): the row the caller gets, and which path produced it
 */
export interface UpsertResult<T> {
  row: T;
  outcome: 'created' | 'updated' | 'unchanged';
}


/**
 * Domain layer hooks with input validation.
 *
 * These hooks run at the domain layer within database transactions.
 *
 * Input Validation Flow:
 * 1. Input is validated with Zod schema BEFORE pre-hook is called
 * 2. Pre-hook receives validated input and can modify it
 * 3. Pre-hook output is validated with Zod schema BEFORE main operation
 * 4. This ensures pre-hooks cannot emit malformed data to operations
 *
 * All validation uses Zod schemas generated from Drizzle table definitions.
 * Validation errors will throw ZodError with detailed error information.
 *
 * The generic DomainEnvVars type allows you to specify your Env Variables type for type-safe
 * access to context variables in hooks.
 *
 * Hooks return the data directly (not wrapped in an object).
 * Context is passed as a parameter for read access.
 */
/**
 * What a write hook (create, update, delete) knows about the call it runs in.
 */
export interface WriteHookMeta {
  // options.trusted of this call: server code writing its own values. Never inherited - a hook's own
  // domain calls pass their own options - and never set by the generated REST layer
  trusted: boolean;
  // options.increment of an update (field -> amount added in SQL); undefined otherwise
  increment?: Readonly<Record<string, number>>;
}

/**
 * The meta of a before* write hook: also the caller's transaction, which is already open
 */
export interface BeforeWriteHookMeta extends WriteHookMeta {
  tx: DbTransaction;
}

export interface DomainHooks<T, CreateInput, UpdateInput, DomainEnvVars extends Record<string, unknown> = Record<string, unknown>> {
  // Before-operation hooks (inside the caller's transaction, before validation)
  // Note: These run BEFORE any validation, receive the input without the fields the model does not accept
  // Note: Can transform input, perform auth checks, or reject requests
  // Note: Throwing an exception aborts the operation before this call writes anything
  // Note: The write hooks get the caller's transaction as meta.tx - read through it, not through
  //       withoutTransaction(): it sees the rows this transaction wrote, and needs no second connection
  // Note: beforeCreate/beforeUpdate return the input to validate - a hook that only mutates
  //       rawInput and returns nothing is a type error, not an empty input at runtime
  // Note: A hook may declare fewer parameters than it is given; code that CALLS a hook (a composer)
  //       has to pass meta
  beforeCreate?: (rawInput: unknown, context: DomainHookContext<DomainEnvVars> | undefined, meta: BeforeWriteHookMeta) => Promise<Record<string, unknown>>;
  beforeUpdate?: (id: string, rawInput: unknown, context: DomainHookContext<DomainEnvVars> | undefined, meta: BeforeWriteHookMeta) => Promise<Record<string, unknown>>;
  beforeDelete?: (id: string, context: DomainHookContext<DomainEnvVars> | undefined, meta: BeforeWriteHookMeta) => Promise<void>;
  beforeFindById?: (id: string, context?: DomainHookContext<DomainEnvVars>) => Promise<string>;
  beforeFindMany?: (options: QueryOptions, context?: DomainHookContext<DomainEnvVars>) => Promise<QueryOptions>;

  // Pre-operation hooks (within transaction)
  // Note: Input is already validated before this hook is called
  // Note: Output will be validated before the main operation
  // Note: context contains all variables from your Env type
  // Note: rawInput contains the original unvalidated request body (use with caution)
  preCreate?: (input: CreateInput, rawInput: unknown, tx: DbTransaction, context: DomainHookContext<DomainEnvVars> | undefined, meta: WriteHookMeta) => Promise<CreateInput>;
  preUpdate?: (id: string, input: UpdateInput, rawInput: unknown, tx: DbTransaction, context: DomainHookContext<DomainEnvVars> | undefined, meta: WriteHookMeta) => Promise<UpdateInput>;
  preDelete?: (id: string, tx: DbTransaction, context: DomainHookContext<DomainEnvVars> | undefined, meta: WriteHookMeta) => Promise<{ id: string }>;
  preFindById?: (id: string, tx?: DbTransaction, context?: DomainHookContext<DomainEnvVars>) => Promise<{ id: string }>;
  preFindMany?: (tx?: DbTransaction, options?: QueryOptions, context?: DomainHookContext<DomainEnvVars>) => Promise<QueryOptions>;

  // Post-operation hooks (within transaction)
  postCreate?: (input: CreateInput, result: T, rawInput: unknown, tx: DbTransaction, context: DomainHookContext<DomainEnvVars> | undefined, meta: WriteHookMeta) => Promise<T>;
  postUpdate?: (id: string, input: UpdateInput, result: T, rawInput: unknown, tx: DbTransaction, context: DomainHookContext<DomainEnvVars> | undefined, meta: WriteHookMeta) => Promise<T>;
  postDelete?: (id: string, result: T, tx: DbTransaction, context: DomainHookContext<DomainEnvVars> | undefined, meta: WriteHookMeta) => Promise<T>;
  postFindById?: (id: string, result: T | null, tx?: DbTransaction, context?: DomainHookContext<DomainEnvVars>) => Promise<T | null>;
  postFindMany?: (options: QueryOptions, results: T[], tx?: DbTransaction, context?: DomainHookContext<DomainEnvVars>) => Promise<T[]>;

  // After-operation hooks (outside transaction, not awaited)
  // Note: Start once the transaction has committed - the outermost one, for a nested transaction
  // Note: A rollback drops them; a read without a transaction starts them right away
  // Note: Receive the same result the caller gets (sanitized unless skipSanitization is set)
  afterCreate?: (result: T, rawInput: unknown, context: DomainHookContext<DomainEnvVars> | undefined, meta: WriteHookMeta) => Promise<void>;
  afterUpdate?: (result: T, rawInput: unknown, context: DomainHookContext<DomainEnvVars> | undefined, meta: WriteHookMeta) => Promise<void>;
  afterDelete?: (result: T, context: DomainHookContext<DomainEnvVars> | undefined, meta: WriteHookMeta) => Promise<void>;
  afterFindById?: (result: T | null, context?: DomainHookContext<DomainEnvVars>) => Promise<void>;
  afterFindMany?: (results: T[], context?: DomainHookContext<DomainEnvVars>) => Promise<void>;
}

/**
 * The meta of a before* junction hook: the caller's transaction, which is already open
 */
export interface JunctionHookMeta {
  tx: DbTransaction;
}

/**
 * Junction table hooks for many-to-many relationship operations.
 * These hooks run at the domain layer within database transactions.
 * For batch operations the hooks are called for each link. A replace calls the remove hooks for the links
 * it removes and the add hooks for the ones it adds, none for a link that stays.
 *
 * Before any of them runs, the domain checks what the caller can see: the source row, through its find by
 * id hooks, and every target to add, through its find many hooks. Being visible is not a permission to
 * write - that is for these hooks to decide.
 *
 * The hook functions receive an object keyed by the junction table's foreign keys in camelCase.
 * For example, for a user_role table with user_id and role_id columns:
 * preAddJunction({ userId: '123', roleId: '456' }, rawInput, tx, context)
 *
 * The generic DomainEnvVars type allows you to specify your Env Variables type for type-safe
 * access to context variables in hooks.
 *
 * Hooks return the data directly (not wrapped in an object).
 * Context is passed as a parameter for read access.
 */
export interface JunctionTableHooks<DomainEnvVars extends Record<string, unknown> = Record<string, unknown>> {
  // Before-operation hooks (inside the caller's transaction)
  // Note: rawInput contains the original unvalidated request body
  // Note: Throwing an exception aborts the operation before this link is written
  // Note: They get the caller's transaction as meta.tx - read through it, not through
  //       withoutTransaction(): it sees the rows this transaction wrote, and needs no second connection
  // Note: A hook may declare fewer parameters than it is given; code that CALLS a hook (a composer)
  //       has to pass meta
  beforeAddJunction?: (ids: Record<string, string>, rawInput: unknown, context: DomainHookContext<DomainEnvVars> | undefined, meta: JunctionHookMeta) => Promise<Record<string, string>>;
  beforeRemoveJunction?: (ids: Record<string, string>, rawInput: unknown, context: DomainHookContext<DomainEnvVars> | undefined, meta: JunctionHookMeta) => Promise<Record<string, string>>;

  // Pre-operation hooks (within transaction)
  // Note: rawInput contains the original unvalidated request body (e.g., { ids: [...], metadata: {...} })
  preAddJunction?: (ids: Record<string, string>, rawInput: unknown, tx: DbTransaction, context?: DomainHookContext<DomainEnvVars>) => Promise<{ ids: Record<string, string> }>;
  preRemoveJunction?: (ids: Record<string, string>, rawInput: unknown, tx: DbTransaction, context?: DomainHookContext<DomainEnvVars>) => Promise<{ ids: Record<string, string> }>;

  // Post-operation hooks (within transaction)
  postAddJunction?: (ids: Record<string, string>, rawInput: unknown, tx: DbTransaction, context?: DomainHookContext<DomainEnvVars>) => Promise<void>;
  postRemoveJunction?: (ids: Record<string, string>, rawInput: unknown, tx: DbTransaction, context?: DomainHookContext<DomainEnvVars>) => Promise<void>;

  // After-operation hooks (outside transaction, not awaited)
  // Note: Start once the transaction has committed - the outermost one, for a nested transaction
  // Note: A rollback drops them
  afterAddJunction?: (ids: Record<string, string>, rawInput: unknown, context?: DomainHookContext<DomainEnvVars>) => Promise<void>;
  afterRemoveJunction?: (ids: Record<string, string>, rawInput: unknown, context?: DomainHookContext<DomainEnvVars>) => Promise<void>;
}
`;
  }

  /**
   * Generate domain API for a model
   */
  private generateModelDomainAPI(model: ModelDefinition): string {
    const modelName = model.name;
    const modelNameLower = model.name.toLowerCase();
    const primaryKeyField = getPrimaryKeyName(model);

    const hasManyToMany = model.relationships?.some((rel) => rel.type === 'manyToMany');

    // inArray batches relationship includes and the row locks of deleteMany; AnyColumn types dynamic
    // column access (orderBy, increment, upsert targets); getTableColumns sizes the createMany chunks
    let drizzleImports = `import { eq, desc, asc, sql, and, inArray, ${
      this.isCockroachDB ? '' : 'getTableColumns, '
    }type AnyColumn`;
    if (model.softDelete) {
      drizzleImports += ', isNull';
    }
    drizzleImports += " } from 'drizzle-orm';";

    // Junction utility imports for many-to-many relationships
    const junctionUtilImports = hasManyToMany
      ? `import { addJunctionWithHooks, removeJunctionWithHooks, addManyJunctions, removeManyJunctions, diffJunctions, hasJunction } from './junction.utils.ts';`
      : '';

    return `${drizzleImports}
import { ConditionFailedException, DomainException, InvalidFilterException, NotFoundException } from './exceptions.ts';
import { canonicalId, canonicalIdOrAlias${hasManyToMany ? ', canonicalIds' : ''} } from './id.utils.ts';
import { withoutTransaction, withNestedTransaction, runAfterCommit, sqlStateOf, type DbTransaction } from '../db/database.ts';
import { ${modelNameLower}Table, type ${modelName}, type New${modelName}, ${modelNameLower}InsertSchema, ${modelNameLower}UpdateSchema, ${modelNameLower}FieldMeta } from '../schema/${modelNameLower}.schema.ts';
${this.generateRelationImports(model)}
${this.generateJunctionTableImports(model)}
import { DomainHooks, JunctionTableHooks, DomainHookContext, QueryOptions, type UpdateOptions, type UpsertOptions, type UpsertResult, type WriteHookMeta } from './hooks.types.ts';
import { buildWhereSQL, isWhereFilter, stripUnexposedFields, stripUnacceptedFields, validateFilter, type SQL, type WhereFilter } from '../utils/filter.utils.ts';
import { getExposedFields, getCreateUnexposedFields, getReadUnexposedFields, getCreateUnacceptedFields, getUpdateUnacceptedFields, getTrustedCreateUnacceptedFields, getTrustedUpdateUnacceptedFields } from '../utils/field-meta.utils.ts';
${junctionUtilImports}

// Derive field arrays from metadata at module load
const ${modelNameLower}ExposedFields = getExposedFields(${modelNameLower}FieldMeta);
const ${modelNameLower}CreateUnexposedFields = getCreateUnexposedFields(${modelNameLower}FieldMeta);
const ${modelNameLower}ReadUnexposedFields = getReadUnexposedFields(${modelNameLower}FieldMeta);
const ${modelNameLower}CreateUnacceptedFields = getCreateUnacceptedFields(${modelNameLower}FieldMeta);
const ${modelNameLower}UpdateUnacceptedFields = getUpdateUnacceptedFields(${modelNameLower}FieldMeta);
const ${modelNameLower}TrustedCreateUnacceptedFields = getTrustedCreateUnacceptedFields(${modelNameLower}FieldMeta);
const ${modelNameLower}TrustedUpdateUnacceptedFields = getTrustedUpdateUnacceptedFields(${modelNameLower}FieldMeta);
// A trusted create with keepTimestamps writes a given createdAt/updatedAt; the soft-delete column stays out
const ${modelNameLower}KeepTimestampsCreateUnacceptedFields = ${modelNameLower}TrustedCreateUnacceptedFields.filter(
  (field) => field !== 'createdAt' && field !== 'updatedAt',
);
// Rows per INSERT of createMany()
const ${modelNameLower}InsertChunkSize = ${
      this.isCockroachDB
        ? '1'
        : `Math.max(1, Math.floor(65_535 / Object.keys(getTableColumns(${modelNameLower}Table)).length))`
    };

/** The create pipeline of one input, up to the INSERT */
interface PreparedCreate<TNew> {
  input: TNew;
  values: TNew;
  meta: WriteHookMeta;
}

/** The fields update() may increment (options.increment) */
export type ${modelName}NumericField = ${this.generateNumericFieldUnion(model)};
const ${modelNameLower}NumericFields: ReadonlySet<string> = new Set<string>([${
      this.numericFields(model).map((name) => `'${name}'`).join(', ')
    }]);

/** The unique keys upsert() may use as its conflictTarget */
export type ${modelName}UniqueTarget = ${this.generateUniqueTargetUnion(model)};

export class ${modelName}Domain<DomainEnvVars extends Record<string, unknown> = Record<string, unknown>> {
  private hooks: DomainHooks<${modelName}, New${modelName}, Partial<New${modelName}>, DomainEnvVars>;
  ${this.generateJunctionHooksFields(model)}

  constructor(
    hooks?: DomainHooks<${modelName}, New${modelName}, Partial<New${modelName}>, DomainEnvVars>,
    ${this.generateJunctionHooksParams(model)}
  ) {
    this.hooks = hooks || {};
    ${this.generateJunctionHooksAssignments(model)}
  }

  /**
   * Create a new ${modelName}
   */
  async create(input: New${modelName}, tx: DbTransaction, options?: QueryOptions, context?: DomainHookContext<DomainEnvVars>): Promise<${modelName}> {
    const prepared = await this.prepareCreate(input, tx, options, context);
    const [created] = await tx
      .insert(${modelNameLower}Table)
      .values(prepared.values)
      .returning();
    return await this.finishCreate(prepared, created, tx, options, context);
  }

  /**
   * Create several ${modelName}s: the same as create() for each input in order, in a savepoint, but with
   * multi-row INSERTs. Every input goes through strip, before*, validation and pre* first - so these hooks
   * do not see the earlier rows of the batch in the database - then the rows are inserted, then post* runs
   * per row in order and after* is queued per row. The results come back in input order.
   */
  async createMany(inputs: New${modelName}[], tx: DbTransaction, options?: QueryOptions, context?: DomainHookContext<DomainEnvVars>): Promise<${modelName}[]> {
    if (inputs.length === 0) {
      return [];
    }
    return await withNestedTransaction(tx, async (savepoint) => {
      const prepared: Array<PreparedCreate<New${modelName}>> = [];
      for (const input of inputs) {
        prepared.push(await this.prepareCreate(input, savepoint, options, context));
      }

      // ${
      this.isCockroachDB
        ? 'CockroachDB does not promise RETURNING in VALUES order: one row per statement'
        : 'At most 65 535 parameters per statement'
    }
      const created: ${modelName}[] = [];
      for (let start = 0; start < prepared.length; start += ${modelNameLower}InsertChunkSize) {
        const chunk = prepared.slice(start, start + ${modelNameLower}InsertChunkSize).map((row) => row.values);
        created.push(...(await savepoint.insert(${modelNameLower}Table).values(chunk).returning()));
      }

      const results: ${modelName}[] = [];
      for (const [index, row] of prepared.entries()) {
        results.push(await this.finishCreate(row, created[index], savepoint, options, context));
      }
      return results;
    });
  }

  /**
   * The create pipeline up to the INSERT: strip, before*, validation, pre*, validation
   */
  private async prepareCreate(input: New${modelName}, tx: DbTransaction, options?: QueryOptions, context?: DomainHookContext<DomainEnvVars>): Promise<PreparedCreate<New${modelName}>> {
    // Strip unaccepted fields from input (before any hooks); a trusted write keeps all but COG's own columns,
    // and with keepTimestamps it keeps the timestamps too
    const strippedInput = stripUnacceptedFields(
      input as unknown as Record<string, unknown>,
      options?.trusted
        ? (options.keepTimestamps ? ${modelNameLower}KeepTimestampsCreateUnacceptedFields : ${modelNameLower}TrustedCreateUnacceptedFields)
        : ${modelNameLower}CreateUnacceptedFields,
    );

    const meta: WriteHookMeta = { trusted: options?.trusted === true };

    // Before-create hook (in the caller's transaction, before validation)
    // Hook can inject server-managed fields that were stripped
    let transformedInput: unknown = strippedInput;
    if (this.hooks.beforeCreate) {
      transformedInput = await this.hooks.beforeCreate(strippedInput, context, { ...meta, tx });
    }

    // Validate input before pre-hook
    const validatedInput = ${modelNameLower}InsertSchema.parse(transformedInput) as New${modelName};

    // Pre-create hook (within transaction)
    let processedInput = validatedInput;
    if (this.hooks.preCreate) {
      processedInput = await this.hooks.preCreate(validatedInput, input, tx, context, meta);
      // Validate pre-hook output to ensure it didn't emit malformed data
      processedInput = ${modelNameLower}InsertSchema.parse(processedInput) as New${modelName};
    }

    return { input, values: processedInput, meta };
  }

  /**
   * The create pipeline after the INSERT: post*, sanitization, after*
   */
  private async finishCreate(prepared: PreparedCreate<New${modelName}>, created: ${modelName}, tx: DbTransaction, options?: QueryOptions, context?: DomainHookContext<DomainEnvVars>): Promise<${modelName}> {
    const { input, values, meta } = prepared;

    // Post-create hook (within transaction)
    let result = created;
    if (this.hooks.postCreate) {
      result = await this.hooks.postCreate(values, created, input, tx, context, meta);
    }

    // Sanitize response (strip unexposed fields) unless skipped
    // For create, use CreateUnexposedFields (strips hidden only, keeps create-only visible)
    if (!options?.skipSanitization) {
      result = stripUnexposedFields(result, ${modelNameLower}CreateUnexposedFields) as ${modelName};
    }

    // After-create hook: starts once the transaction has committed, receives what the caller gets
    if (this.hooks.afterCreate) {
      const afterCreate = this.hooks.afterCreate;
      runAfterCommit(tx, () => afterCreate(result, input, context, meta));
    }

    return result;
  }

  /**
   * Find ${modelName} by ID
   */
  async findById(id: string, tx?: DbTransaction, options?: QueryOptions, context?: DomainHookContext<DomainEnvVars>): Promise<${modelName} | null> {
    // The hooks get the id as the database spells it; they may also resolve one it does not know
    id = canonicalIdOrAlias(id, ${modelNameLower}Table.${primaryKeyField});

    // Before-find-by-id hook (outside transaction)
    if (this.hooks.beforeFindById) {
      id = await this.hooks.beforeFindById(id, context);
    }

    // Use provided transaction or get database instance
    const db = tx || withoutTransaction();

    // Pre-find hook
    if (this.hooks.preFindById) {
      const preResult = await this.hooks.preFindById(id, tx, context);
      id = preResult.id;
    }
    id = canonicalId(id, ${modelNameLower}Table.${primaryKeyField});

    // Build query
    const query = db
      .select()
      .from(${modelNameLower}Table)
      .where(${
      model.softDelete
        ? `options?.withSoftDeleted ? eq(${modelNameLower}Table.${primaryKeyField}, id) : and(eq(${modelNameLower}Table.${primaryKeyField}, id), isNull(${modelNameLower}Table.deletedAt))`
        : `eq(${modelNameLower}Table.${primaryKeyField}, id)`
    });

    const result = await query;
    const found = result[0] || null;

    // Add relationships if requested
    ${this.generateRelationshipIncludes(model)}

    // Post-find hook
    let finalResult: ${modelName} | null = found;
    if (this.hooks.postFindById && found !== null) {
      finalResult = await this.hooks.postFindById(id, found, tx, context);
    }

    // Sanitize response (strip unexposed fields) unless skipped
    if (finalResult && !options?.skipSanitization) {
      finalResult = stripUnexposedFields(finalResult, ${modelNameLower}ReadUnexposedFields) as ${modelName};
    }

    // After-find hook: starts once the transaction has committed, right away without one
    if (this.hooks.afterFindById) {
      const afterFindById = this.hooks.afterFindById;
      runAfterCommit(tx, () => afterFindById(finalResult, context));
    }

    return finalResult;
  }

  /**
   * Find all ${modelName}s with pagination and filtering
   */
  async findMany(
    tx?: DbTransaction,
    options: QueryOptions = {},
    context?: DomainHookContext<DomainEnvVars>,
  ): Promise<{ data: ${modelName}[]; total: number }> {
    // Convert WhereFilter to SQL first (so hooks receive SQL, not raw filter objects). A condition that
    // cannot be applied is refused: dropping it would widen the result.
    if (options.where) {
      options = { ...options, where: this.toWhereSQL(options.where) };
    }

    // Before-find-many hook (outside transaction, receives SQL)
    if (this.hooks.beforeFindMany) {
      options = await this.hooks.beforeFindMany(options, context);
    }

    // Use provided transaction or get database instance
    const db = tx || withoutTransaction();

    // Pre-find hook
    if (this.hooks.preFindMany) {
      options = await this.hooks.preFindMany(tx, options, context);
    }

    // Extract whereSQL from options (already converted to SQL)
    ${
      model.softDelete
        ? `let whereSQL = options.where as SQL | undefined;
    if (!options?.withSoftDeleted) {
      whereSQL = whereSQL ? and(whereSQL, isNull(${modelNameLower}Table.deletedAt)) : isNull(${modelNameLower}Table.deletedAt);
    }`
        : `const whereSQL = options.where as SQL | undefined;`
    }

    // Build query with chaining to avoid type issues
    let baseQuery = db.select().from(${modelNameLower}Table);

    // Apply filters
    if (whereSQL) {
      baseQuery = baseQuery.where(whereSQL) as unknown as typeof baseQuery;
    }

    // Apply pagination from options
    if (options.orderBy) {
      const orderFn = options.orderDirection === 'desc' ? desc : asc;
      // Type-safe column access
      const column = ${modelNameLower}Table[options.orderBy as keyof typeof ${modelNameLower}Table] as AnyColumn;
      if (column) {
        baseQuery = baseQuery.orderBy(orderFn(column)) as unknown as typeof baseQuery;
      }
    }
    if (options.limit) {
      baseQuery = baseQuery.limit(options.limit) as unknown as typeof baseQuery;
    }
    if (options.offset) {
      baseQuery = baseQuery.offset(options.offset) as unknown as typeof baseQuery;
    }

    const query = baseQuery;

    // Execute query
    const results = await query;

    ${this.generateRelationshipIncludesForMany(model)}

    // Get total count (using the same whereSQL)
    const countQueryBase = db
      .select({ count: sql<number>\`count(*)\` })
      .from(${modelNameLower}Table);

    const countQuery = whereSQL
      ? countQueryBase.where(whereSQL)
      : countQueryBase;

    const [{ count }] = await countQuery;

    // Post-find hook
    let finalResults = this.hooks.postFindMany
      ? await this.hooks.postFindMany(options, results, tx, context)
      : results;

    // Sanitize response (strip unexposed fields) unless skipped
    if (!options.skipSanitization) {
      finalResults = stripUnexposedFields(finalResults, ${modelNameLower}ReadUnexposedFields) as ${modelName}[];
    }

    // After-find hook: starts once the transaction has committed, right away without one
    if (this.hooks.afterFindMany) {
      const afterFindMany = this.hooks.afterFindMany;
      runAfterCommit(tx, () => afterFindMany(finalResults, context));
    }

    return {
      data: finalResults,
      total: Number(count)
    };
  }

  /**
   * Update ${modelName}
   *
   * With options.onlyIf or options.increment the update runs in a savepoint: when it fails, what its own
   * before* and pre* hooks wrote is undone too, so a caller may catch the error and carry on.
   */
  async update(id: string, input: Partial<New${modelName}>, tx: DbTransaction, options?: UpdateOptions<${modelName}NumericField>, context?: DomainHookContext<DomainEnvVars>): Promise<${modelName}> {
    // The hooks get the id as the database spells it
    id = canonicalId(id, ${modelNameLower}Table.${primaryKeyField});
    if (options?.onlyIf !== undefined || options?.increment !== undefined) {
      return await withNestedTransaction(tx, (savepoint) => this.updateRow(id, input, savepoint, options, context));
    }
    return await this.updateRow(id, input, tx, options, context);
  }

  private async updateRow(id: string, input: Partial<New${modelName}>, tx: DbTransaction, options?: UpdateOptions<${modelName}NumericField>, context?: DomainHookContext<DomainEnvVars>): Promise<${modelName}> {
    // The condition is checked like a findMany filter, before any hook runs
    const onlyIf = options?.onlyIf === undefined ? undefined : this.toWhereSQL(options.onlyIf);
    const increment = options?.increment as Readonly<Record<string, number>> | undefined;
    if (increment) {
      this.assertIncrement(increment);
    }

    // Strip unaccepted fields from input (before any hooks); a trusted write keeps all but COG's own columns
    const strippedInput = stripUnacceptedFields(
      input as unknown as Record<string, unknown>,
      options?.trusted ? ${modelNameLower}TrustedUpdateUnacceptedFields : ${modelNameLower}UpdateUnacceptedFields,
    );

    const meta: WriteHookMeta = { trusted: options?.trusted === true, increment };

    // Before-update hook (in the caller's transaction, before validation)
    // Hook can inject server-managed fields that were stripped
    let transformedInput: unknown = strippedInput;
    if (this.hooks.beforeUpdate) {
      transformedInput = await this.hooks.beforeUpdate(id, strippedInput, context, { ...meta, tx });
    }

    // Validate input before pre-hook (partial update)
    const validatedInput = ${modelNameLower}UpdateSchema.parse(transformedInput) as Partial<New${modelName}>;

    // Pre-update hook
    let processedInput = validatedInput;
    if (this.hooks.preUpdate) {
      processedInput = await this.hooks.preUpdate(id, validatedInput, input, tx, context, meta);
      // Validate pre-hook output to ensure it didn't emit malformed data
      processedInput = ${modelNameLower}UpdateSchema.parse(processedInput) as Partial<New${modelName}>;
    }

    // Unaccepted fields (id, timestamps) already stripped via stripUnacceptedFields
    const values: Record<string, unknown> = { ...processedInput };
    for (const [field, amount] of Object.entries(increment ?? {})) {
      // Checked on the final input: a before* or pre* hook may have set the field too
      if (field in values) {
        throw new DomainException(\`${modelName}.\${field} is both set and incremented\`);
      }
      values[field] = sql\`\${${modelNameLower}Table[field as keyof typeof ${modelNameLower}Table] as AnyColumn} + \${amount}\`;
    }
    ${model.timestamps ? 'values.updatedAt = sql`(extract(epoch from now()) * 1000)::bigint`;' : ''}

    // Perform update
    const rowCondition = ${this.generateLiveRowCondition(model)};
    const [updated] = await tx
      .update(${modelNameLower}Table)
      .set(values as Partial<New${modelName}>)
      .where(onlyIf ? and(rowCondition, onlyIf) : rowCondition)
      .returning();

    if (!updated) {
      if (onlyIf && (await this.rowExists(id, tx))) {
        throw new ConditionFailedException(\`${modelName} with id \${id} does not match the update condition\`);
      }
      throw new NotFoundException(\`${modelName} with id \${id} not found\`);
    }

    // Post-update hook
    let result = updated;
    if (this.hooks.postUpdate) {
      result = await this.hooks.postUpdate(id, processedInput, updated, input, tx, context, meta);
    }

    // Sanitize response (strip unexposed fields) unless skipped
    if (!options?.skipSanitization) {
      result = stripUnexposedFields(result, ${modelNameLower}ReadUnexposedFields) as ${modelName};
    }

    // After-update hook: starts once the transaction has committed, receives what the caller gets
    if (this.hooks.afterUpdate) {
      const afterUpdate = this.hooks.afterUpdate;
      runAfterCommit(tx, () => afterUpdate(result, input, context, meta));
    }

    return result;
  }

  /**
   * A WhereFilter as SQL (undefined for an empty one), refused when it cannot be applied: dropping the
   * condition would widen it
   */
  private toWhereSQL(where: WhereFilter | SQL): SQL | undefined {
    if (!isWhereFilter(where)) {
      return where;
    }
    const validation = validateFilter(where, ${modelNameLower}FieldMeta);
    if (!validation.valid) {
      throw new InvalidFilterException(validation.error ?? 'Invalid filter');
    }
    return buildWhereSQL(where, ${modelNameLower}Table, ${modelNameLower}ExposedFields);
  }

  /**
   * Refuse an increment of anything but a numeric field, or by anything but a finite number
   */
  private assertIncrement(increment: Readonly<Record<string, number>>): void {
    for (const [field, amount] of Object.entries(increment)) {
      if (!${modelNameLower}NumericFields.has(field)) {
        throw new DomainException(\`${modelName}.\${field} is not a numeric field and cannot be incremented\`);
      }
      if (typeof amount !== 'number' || !Number.isFinite(amount)) {
        throw new DomainException(\`${modelName}.\${field} cannot be incremented by \${amount}\`);
      }
    }
  }

  /**
   * Whether the row exists (and is not soft-deleted), read in the given transaction; with lock it is
   * locked FOR UPDATE
   */
  private async rowExists(id: string, tx: DbTransaction, lock = false): Promise<boolean> {
    const query = tx
      .select({ id: ${modelNameLower}Table.${primaryKeyField} })
      .from(${modelNameLower}Table)
      .where(${this.generateLiveRowCondition(model)})
      .limit(1);
    // Awaited per branch: a union of the two query types doubles the memory the type checker needs
    const rows = lock ? await query.for('update') : await query;
    return rows.length > 0;
  }

  /**
   * Create the row, or - when a row with the same conflictTarget values exists - update it
   * (onConflict 'update') or return it ('nothing').
   *
   * It means "find by the key, then create or update", with every hook of the path taken, and runs in a
   * savepoint. A concurrent writer may create the row between the lookup and the create: the create's
   * unique violation then sends the upsert back to the lookup, once - a second violation propagates (a
   * soft-deleted row holding the key, which no lookup sees, would otherwise loop for ever).
   */
  async upsert(input: New${modelName}, tx: DbTransaction, options: UpsertOptions<${modelName}UniqueTarget>, context?: DomainHookContext<DomainEnvVars>): Promise<UpsertResult<${modelName}>> {
    return await withNestedTransaction(tx, async (savepoint) => {
      for (let attempt = 0;; attempt++) {
        const existing = await this.lockByTarget(input, options.conflictTarget, savepoint);
        if (existing) {
          return await this.resolveConflict(existing, input, savepoint, options, context);
        }
        try {
          const row = await withNestedTransaction(savepoint, (inner) => this.create(input, inner, options, context));
          return { row, outcome: 'created' };
        } catch (error) {
          if (attempt > 0 || sqlStateOf(error) !== '23505') {
            throw error;
          }
        }
      }
    });
  }

  /**
   * The live row whose target fields equal the input's, locked FOR UPDATE; null when there is none, or
   * when a target value is missing or NULL (NULLs never conflict in a unique index)
   */
  private async lockByTarget(input: New${modelName}, target: readonly string[], tx: DbTransaction): Promise<${modelName} | null> {
    const values = input as unknown as Record<string, unknown>;
    if (target.some((field) => values[field] === undefined || values[field] === null)) {
      return null;
    }
    const conditions = target.map((field) => eq(${modelNameLower}Table[field as keyof typeof ${modelNameLower}Table] as AnyColumn, values[field]));
    ${model.softDelete ? `conditions.push(isNull(${modelNameLower}Table.deletedAt));` : ''}
    const [row] = await tx
      .select()
      .from(${modelNameLower}Table)
      .where(and(...conditions))
      .limit(1)
      .for('update');
    return row ?? null;
  }

  /**
   * The conflict path of upsert(): update the existing row, or return it through findById
   */
  private async resolveConflict(existing: ${modelName}, input: New${modelName}, tx: DbTransaction, options: UpsertOptions<${modelName}UniqueTarget>, context?: DomainHookContext<DomainEnvVars>): Promise<UpsertResult<${modelName}>> {
    const id = String(existing.${primaryKeyField});
    if (options.onConflict === 'nothing') {
      // Through findById, so its read hooks - a tenant filter, say - decide whether the caller sees it
      const row = await this.findById(id, tx, options, context);
      if (!row) {
        throw new NotFoundException(\`${modelName} with id \${id} not found\`);
      }
      return { row, outcome: 'unchanged' };
    }
    const changes: Record<string, unknown> = { ...input };
    for (const field of [...options.conflictTarget, '${primaryKeyField}']) {
      delete changes[field];
    }
    const row = await this.update(id, changes as Partial<New${modelName}>, tx, options, context);
    return { row, outcome: 'updated' };
  }

  /**
   * Delete ${modelName}
   */
  async delete(id: string, tx: DbTransaction, options?: QueryOptions, context?: DomainHookContext<DomainEnvVars>): Promise<${modelName}> {
    // A delete has no accept rules: trusted is only forwarded to the hooks
    const meta: WriteHookMeta = { trusted: options?.trusted === true };

    // The hooks get the id as the database spells it; preDelete may also resolve one it does not know
    id = canonicalIdOrAlias(id, ${modelNameLower}Table.${primaryKeyField});

    // Before-delete hook (in the caller's transaction)
    if (this.hooks.beforeDelete) {
      await this.hooks.beforeDelete(id, context, { ...meta, tx });
    }

    // Pre-delete hook
    if (this.hooks.preDelete) {
      const preResult = await this.hooks.preDelete(id, tx, context, meta);
      id = preResult.id;
    }
    id = canonicalId(id, ${modelNameLower}Table.${primaryKeyField});

    // Perform delete
    ${this.generateDeleteStatement(model, 'tx')}

    if (!deleted) {
      throw new NotFoundException(\`${modelName} with id \${id} not found\`);
    }

    // Post-delete hook
    let result = deleted;
    if (this.hooks.postDelete) {
      result = await this.hooks.postDelete(id, deleted, tx, context, meta);
    }

    // Sanitize response (strip unexposed fields) unless skipped
    if (!options?.skipSanitization) {
      result = stripUnexposedFields(result, ${modelNameLower}ReadUnexposedFields) as ${modelName};
    }

    // After-delete hook: starts once the transaction has committed, receives what the caller gets
    if (this.hooks.afterDelete) {
      const afterDelete = this.hooks.afterDelete;
      runAfterCommit(tx, () => afterDelete(result, context, meta));
    }

    return result;
  }

  /**
   * Delete every ${modelName} matching where: the same as delete() for each row, with every hook per row,
   * in a savepoint - a before* or pre* throw aborts the call and restores the rows already deleted.
   *
   * The rows are selected through findMany, so its read hooks scope the selection (a tenant filter), with
   * no limit, offset or include: a find hook that paginates it is refused, so deleteMany never deletes
   * part of its match without saying so. The selected rows are then locked FOR UPDATE in primary key
   * order; a row deleted elsewhere in between is left out instead of failing the call halfway.
   */
  async deleteMany(where: WhereFilter | SQL, tx: DbTransaction, options?: QueryOptions, context?: DomainHookContext<DomainEnvVars>): Promise<${modelName}[]> {
    return await withNestedTransaction(tx, async (savepoint) => {
      const { data, total } = await this.findMany(savepoint, { where, orderBy: '${primaryKeyField}', skipSanitization: true }, context);
      if (data.length !== total) {
        throw new DomainException(\`${modelName}.deleteMany: a find hook limited the selection to \${data.length} of \${total} rows\`);
      }

      const ids = await this.lockLiveRows(data.map((row) => row.${primaryKeyField}), savepoint);
      const deleted: ${modelName}[] = [];
      for (const id of ids) {
        deleted.push(await this.delete(String(id), savepoint, options, context));
      }
      return deleted;
    });
  }

  /**
   * The given rows that are still live, locked FOR UPDATE, in the given order
   */
  private async lockLiveRows(ids: Array<${modelName}['${primaryKeyField}']>, tx: DbTransaction): Promise<Array<${modelName}['${primaryKeyField}']>> {
    const locked = new Set<${modelName}['${primaryKeyField}']>();
    // Chunked: a statement takes at most 65 535 parameters
    for (let start = 0; start < ids.length; start += 10_000) {
      const rows = await tx
        .select({ id: ${modelNameLower}Table.${primaryKeyField} })
        .from(${modelNameLower}Table)
        .where(${
      model.softDelete
        ? `and(inArray(${modelNameLower}Table.${primaryKeyField}, ids.slice(start, start + 10_000)), isNull(${modelNameLower}Table.deletedAt))`
        : `inArray(${modelNameLower}Table.${primaryKeyField}, ids.slice(start, start + 10_000))`
    })
        .orderBy(${modelNameLower}Table.${primaryKeyField})
        .for('update');
      for (const row of rows) {
        locked.add(row.id);
      }
    }
    return ids.filter((id) => locked.has(id));
  }

  ${this.generateRelationshipMethods(model)}
}

// Export singleton instance (uses default Record<string, unknown> for EnvVars)
export const ${modelNameLower}Domain = new ${modelName}Domain();
`;
  }

  /**
   * The name of the primary key field of the model a relationship points to
   */
  private targetPrimaryKeyName(rel: RelationshipDefinition): string {
    return getPrimaryKeyName(this.models.find((model) => model.name === rel.target));
  }

  /**
   * The numeric fields of a model (integer, bigint, decimal; not arrays): the ones update() may increment
   */
  private numericFields(model: ModelDefinition): string[] {
    return model.fields
      .filter((field) => ['integer', 'bigint', 'decimal'].includes(field.type) && !field.array)
      .map((field) => field.name);
  }

  /**
   * The numeric fields as a TypeScript union of string literals, never without any
   */
  private generateNumericFieldUnion(model: ModelDefinition): string {
    const fields = this.numericFields(model);
    return fields.length > 0 ? fields.map((name) => `'${name}'`).join(' | ') : 'never';
  }

  /**
   * The unique keys of a model as a TypeScript union of readonly tuples: the primary key, every unique
   * field and every unique index without a where of its own
   */
  private generateUniqueTargetUnion(model: ModelDefinition): string {
    const primaryKey = getPrimaryKeyName(model);
    const targets = [
      [primaryKey],
      ...model.fields.filter((field) => field.unique && !field.primaryKey).map((field) => [field.name]),
      ...(model.indexes ?? []).filter((index) => index.unique && !index.where).map((index) => index.fields),
    ];
    const unique = new Map(targets.map((fields) => [fields.join(','), fields]));
    return Array.from(unique.values())
      .map((fields) => `readonly [${fields.map((name) => `'${name}'`).join(', ')}]`)
      .join(' | ');
  }

  /**
   * The SQL condition selecting the row whose primary key is id, skipping it when soft-deleted
   */
  private generateLiveRowCondition(model: ModelDefinition): string {
    const table = `${model.name.toLowerCase()}Table`;
    const pk = getPrimaryKeyName(model);
    return model.softDelete ? `and(eq(${table}.${pk}, id), isNull(${table}.deletedAt))` : `eq(${table}.${pk}, id)`;
  }

  /**
   * Generate junction table imports for many-to-many relationships
   */
  private generateJunctionTableImports(model: ModelDefinition): string {
    if (!model.relationships || model.relationships.length === 0) {
      return '';
    }

    const imports: string[] = [];
    const addedImports = new Set<string>();

    for (const rel of model.relationships) {
      // Add junction table insert type imports for manyToMany relationships
      if (rel.type === 'manyToMany' && rel.through && !addedImports.has(rel.through)) {
        const junctionTableName = rel.through.toLowerCase();
        // Type name matches schema export: User_spaces (capitalize first part only)
        const parts = rel.through.split('_');
        const junctionTypeName = parts[0].charAt(0).toUpperCase() + parts[0].slice(1) + '_' + parts.slice(1).join('_');
        imports.push(
          `import { type New${junctionTypeName} } from '../schema/${junctionTableName}.schema.ts';`,
        );
        addedImports.add(rel.through);
      }
    }

    return imports.length > 0 ? imports.join('\n') : '';
  }

  /**
   * Generate relation imports (schema tables and domain instances)
   */
  private generateRelationImports(model: ModelDefinition): string {
    if (!model.relationships || model.relationships.length === 0) {
      return '';
    }

    const schemaImports: string[] = [];
    const domainImports: string[] = [];
    const addedSchemaImports = new Set<string>();
    const addedDomainImports = new Set<string>();

    for (const rel of model.relationships) {
      // Junction tables of many-to-many relationships
      if (rel.type === 'manyToMany' && rel.through && !addedSchemaImports.has(rel.through)) {
        schemaImports.push(
          `import { ${rel.through.toLowerCase()}Table } from '../schema/${rel.through.toLowerCase()}.schema.ts';`,
        );
        addedSchemaImports.add(rel.through);
      }

      // Target table for the SQL conditions of relation includes, and target type for the many-to-many
      // get* methods; a self-reference uses this model's own table and type
      if (rel.target !== model.name && !addedSchemaImports.has(rel.target)) {
        schemaImports.push(
          `import { ${rel.target.toLowerCase()}Table, type ${rel.target} } from '../schema/${rel.target.toLowerCase()}.schema.ts';`,
        );
        addedSchemaImports.add(rel.target);
      }

      // Domain imports for related entities (skip self-referential - will use this.findById/findMany)
      if (rel.target !== model.name && !addedDomainImports.has(rel.target)) {
        domainImports.push(
          `import { ${rel.target.toLowerCase()}Domain } from './${rel.target.toLowerCase()}.domain.ts';`,
        );
        addedDomainImports.add(rel.target);
      }
    }

    return [...schemaImports, ...domainImports].join('\n');
  }

  /**
   * Generate relationship includes using domain methods
   */
  private generateRelationshipIncludes(model: ModelDefinition): string {
    if (!model.relationships || model.relationships.length === 0) {
      return '// No relationships to include';
    }

    // const modelNameLower = model.name.toLowerCase();

    // Generate the include logic for relationships
    let code = '\n    // Handle relationship includes\n';
    code += '    if (options?.include && options.include.length > 0 && found) {\n';

    for (const rel of model.relationships) {
      const targetDomain = rel.target === model.name
        ? 'this' // Self-referential
        : `${rel.target.toLowerCase()}Domain`;
      // Relation includes filter the target with SQL, which does not depend on field exposure
      const targetTable = `${(rel.target === model.name ? model.name : rel.target).toLowerCase()}Table`;
      const targetPk = this.targetPrimaryKeyName(rel);

      code += `        if (options.include.includes('${rel.name}')) {\n`;

      if (rel.type === 'manyToOne') {
        // For manyToOne, fetch the single related entity via domain
        const foreignKey = rel.foreignKey || rel.target.toLowerCase() + 'Id';
        code += `          // Load ${rel.name} (manyToOne) via domain\n`;
        code += `          if (found.${foreignKey}) {\n`;
        code +=
          `            const ${rel.name} = await ${targetDomain}.findById(found.${foreignKey}, tx, { skipSanitization: options.skipSanitization }, context);\n`;
        code += `            (found as unknown as Record<string, unknown>).${rel.name} = ${rel.name};\n`;
        code += `          } else {\n`;
        code += `            (found as unknown as Record<string, unknown>).${rel.name} = null;\n`;
        code += `          }\n`;
      } else if (rel.type === 'oneToMany') {
        // For oneToMany, fetch the array of related entities via domain
        const foreignKey = rel.foreignKey || model.name.toLowerCase() + 'Id';
        code += `          // Load ${rel.name} (oneToMany) via domain\n`;
        code += `          const { data: ${rel.name} } = await ${targetDomain}.findMany(tx, {\n`;
        code += `            where: eq(${targetTable}.${foreignKey}, id),\n`;
        code += `            skipSanitization: options.skipSanitization\n`;
        code += `          }, context);\n`;
        code += `          (found as unknown as Record<string, unknown>).${rel.name} = ${rel.name};\n`;
      } else if (rel.type === 'manyToMany' && rel.through) {
        // For manyToMany, get IDs from junction table then fetch via domain
        const junctionTable = rel.through.toLowerCase();
        const sourceFK = rel.foreignKey || toSnakeCase(model.name) + '_id';
        const targetFK = rel.targetForeignKey || toSnakeCase(rel.target) + '_id';
        code += `          // Load ${rel.name} (manyToMany) via domain\n`;
        code += `          const ${rel.name}JunctionData = await db\n`;
        code += `            .select({ targetId: ${junctionTable}Table.${targetFK} })\n`;
        code += `            .from(${junctionTable}Table)\n`;
        code += `            .where(eq(${junctionTable}Table.${sourceFK}, id));\n`;
        code += `          const ${rel.name}TargetIds = ${rel.name}JunctionData.map(j => j.targetId);\n`;
        code += `          if (${rel.name}TargetIds.length > 0) {\n`;
        code += `            const { data: ${rel.name} } = await ${targetDomain}.findMany(tx, {\n`;
        code += `              where: inArray(${targetTable}.${targetPk}, ${rel.name}TargetIds),\n`;
        code += `              skipSanitization: options.skipSanitization\n`;
        code += `            }, context);\n`;
        code += `            (found as unknown as Record<string, unknown>).${rel.name} = ${rel.name};\n`;
        code += `          } else {\n`;
        code += `            (found as unknown as Record<string, unknown>).${rel.name} = [];\n`;
        code += `          }\n`;
      } else if (rel.type === 'oneToOne') {
        // For oneToOne, check if foreign key is on this model
        const hasFK = model.fields.some((f) => f.name === rel.foreignKey);
        if (hasFK) {
          // Foreign key is on this model, fetch the related entity via domain
          const foreignKey = rel.foreignKey!;
          code += `          // Load ${rel.name} (oneToOne - owned) via domain\n`;
          code += `          if (found.${foreignKey}) {\n`;
          code +=
            `            const ${rel.name} = await ${targetDomain}.findById(found.${foreignKey}, tx, { skipSanitization: options.skipSanitization }, context);\n`;
          code += `            (found as unknown as Record<string, unknown>).${rel.name} = ${rel.name};\n`;
          code += `          } else {\n`;
          code += `            (found as unknown as Record<string, unknown>).${rel.name} = null;\n`;
          code += `          }\n`;
        } else {
          // Foreign key is on the target model, fetch the related entity via domain
          const foreignKey = rel.foreignKey || model.name.toLowerCase() + 'Id';
          code += `          // Load ${rel.name} (oneToOne - inverse) via domain\n`;
          code += `          const { data: ${rel.name}List } = await ${targetDomain}.findMany(tx, {\n`;
          code += `            where: eq(${targetTable}.${foreignKey}, id),\n`;
          code += `            limit: 1,\n`;
          code += `            skipSanitization: options.skipSanitization\n`;
          code += `          }, context);\n`;
          code += `          (found as unknown as Record<string, unknown>).${rel.name} = ${rel.name}List[0] || null;\n`;
        }
      }

      code += `        }\n`;
    }

    code += '    }';

    return code;
  }

  /**
   * Generate relationship includes for findMany using domain methods
   */
  private generateRelationshipIncludesForMany(model: ModelDefinition): string {
    if (!model.relationships || model.relationships.length === 0) {
      return '// No relationships to include';
    }

    const sourcePk = getPrimaryKeyName(model);

    // Generate the include logic for relationships in findMany
    let code = '// Handle relationship includes for multiple results\n';
    code += '    if (options?.include && options.include.length > 0 && results.length > 0) {\n';

    for (const rel of model.relationships) {
      const targetDomain = rel.target === model.name
        ? 'this' // Self-referential
        : `${rel.target.toLowerCase()}Domain`;
      // Relation includes filter the target with SQL, which does not depend on field exposure
      const targetTable = `${(rel.target === model.name ? model.name : rel.target).toLowerCase()}Table`;
      const targetPk = this.targetPrimaryKeyName(rel);

      code += `      if (options.include.includes('${rel.name}')) {\n`;

      if (rel.type === 'manyToOne') {
        // For manyToOne, batch fetch related entities via domain
        const foreignKey = rel.foreignKey || rel.target.toLowerCase() + 'Id';
        code += `        // Load ${rel.name} (manyToOne) for all results via domain\n`;
        code +=
          `        const ${rel.name}Ids = [...new Set(results.map(r => r.${foreignKey}).filter(id => id !== null && id !== undefined))] as string[];\n`;
        code += `        if (${rel.name}Ids.length > 0) {\n`;
        code += `          const { data: ${rel.name}Data } = await ${targetDomain}.findMany(tx, {\n`;
        code += `            where: inArray(${targetTable}.${targetPk}, ${rel.name}Ids),\n`;
        code += `            skipSanitization: options.skipSanitization\n`;
        code += `          }, context);\n`;
        code += `          const ${rel.name}Map = new Map(${rel.name}Data.map(item => [item.${targetPk}, item]));\n`;
        code += `          results.forEach(result => {\n`;
        code +=
          `            (result as unknown as Record<string, unknown>).${rel.name} = result.${foreignKey} ? ${rel.name}Map.get(result.${foreignKey}) || null : null;\n`;
        code += `          });\n`;
        code += `        } else {\n`;
        code += `          results.forEach(result => {\n`;
        code += `            (result as unknown as Record<string, unknown>).${rel.name} = null;\n`;
        code += `          });\n`;
        code += `        }\n`;
      } else if (rel.type === 'oneToMany') {
        // For oneToMany, batch fetch all related entities via domain
        const foreignKey = rel.foreignKey || model.name.toLowerCase() + 'Id';
        code += `        // Load ${rel.name} (oneToMany) for all results via domain\n`;
        code += `        const resultIds = results.map(r => r.${sourcePk});\n`;
        code += `        const { data: ${rel.name}Data } = await ${targetDomain}.findMany(tx, {\n`;
        code += `          where: inArray(${targetTable}.${foreignKey}, resultIds),\n`;
        code += `          skipSanitization: options.skipSanitization\n`;
        code += `        }, context);\n`;
        code += `        const ${rel.name}Map = new Map<string, unknown[]>();\n`;
        code += `        resultIds.forEach(id => ${rel.name}Map.set(id, []));\n`;
        code += `        ${rel.name}Data.forEach(item => {\n`;
        code += `          const fkValue = (item as unknown as Record<string, unknown>).${foreignKey} as string;\n`;
        code += `          if (fkValue) {\n`;
        code += `            const list = ${rel.name}Map.get(fkValue);\n`;
        code += `            if (list) list.push(item);\n`;
        code += `          }\n`;
        code += `        });\n`;
        code += `        results.forEach(result => {\n`;
        code +=
          `          (result as unknown as Record<string, unknown>).${rel.name} = ${rel.name}Map.get(result.${sourcePk}) || [];\n`;
        code += `        });\n`;
      } else if (rel.type === 'manyToMany' && rel.through) {
        // For manyToMany, get IDs from junction table then batch fetch via domain
        const junctionTable = rel.through.toLowerCase();
        const sourceFK = rel.foreignKey || toSnakeCase(model.name) + '_id';
        const targetFK = rel.targetForeignKey || toSnakeCase(rel.target) + '_id';
        code += `        // Load ${rel.name} (manyToMany) for all results via domain\n`;
        code += `        const resultIds = results.map(r => r.${sourcePk});\n`;
        code += `        const ${rel.name}JunctionData = await db\n`;
        code +=
          `          .select({ sourceId: ${junctionTable}Table.${sourceFK}, targetId: ${junctionTable}Table.${targetFK} })\n`;
        code += `          .from(${junctionTable}Table)\n`;
        code += `          .where(inArray(${junctionTable}Table.${sourceFK}, resultIds));\n`;
        code += `        const ${rel.name}TargetIds = [...new Set(${rel.name}JunctionData.map(j => j.targetId))];\n`;
        code += `        if (${rel.name}TargetIds.length > 0) {\n`;
        code += `          const { data: ${rel.name}Data } = await ${targetDomain}.findMany(tx, {\n`;
        code += `            where: inArray(${targetTable}.${targetPk}, ${rel.name}TargetIds),\n`;
        code += `            skipSanitization: options.skipSanitization\n`;
        code += `          }, context);\n`;
        code +=
          `          const ${rel.name}EntityMap = new Map(${rel.name}Data.map(item => [item.${targetPk}, item]));\n`;
        code += `          const ${rel.name}Map = new Map<string, unknown[]>();\n`;
        code += `          resultIds.forEach(id => ${rel.name}Map.set(id, []));\n`;
        code += `          ${rel.name}JunctionData.forEach(j => {\n`;
        code += `            const entity = ${rel.name}EntityMap.get(j.targetId);\n`;
        code += `            if (entity) {\n`;
        code += `              const list = ${rel.name}Map.get(j.sourceId);\n`;
        code += `              if (list) list.push(entity);\n`;
        code += `            }\n`;
        code += `          });\n`;
        code += `          results.forEach(result => {\n`;
        code +=
          `            (result as unknown as Record<string, unknown>).${rel.name} = ${rel.name}Map.get(result.${sourcePk}) || [];\n`;
        code += `          });\n`;
        code += `        } else {\n`;
        code += `          results.forEach(result => {\n`;
        code += `            (result as unknown as Record<string, unknown>).${rel.name} = [];\n`;
        code += `          });\n`;
        code += `        }\n`;
      } else if (rel.type === 'oneToOne') {
        // For oneToOne, batch fetch related entities via domain
        const hasFK = model.fields.some((f) => f.name === rel.foreignKey);
        if (hasFK) {
          // Foreign key is on this model
          const foreignKey = rel.foreignKey!;
          code += `        // Load ${rel.name} (oneToOne - owned) for all results via domain\n`;
          code +=
            `        const ${rel.name}Ids = [...new Set(results.map(r => r.${foreignKey}).filter(id => id !== null && id !== undefined))] as string[];\n`;
          code += `        if (${rel.name}Ids.length > 0) {\n`;
          code += `          const { data: ${rel.name}Data } = await ${targetDomain}.findMany(tx, {\n`;
          code += `            where: inArray(${targetTable}.${targetPk}, ${rel.name}Ids),\n`;
          code += `            skipSanitization: options.skipSanitization\n`;
          code += `          }, context);\n`;
          code += `          const ${rel.name}Map = new Map(${rel.name}Data.map(item => [item.${targetPk}, item]));\n`;
          code += `          results.forEach(result => {\n`;
          code +=
            `            (result as unknown as Record<string, unknown>).${rel.name} = result.${foreignKey} ? ${rel.name}Map.get(result.${foreignKey}) || null : null;\n`;
          code += `          });\n`;
          code += `        } else {\n`;
          code += `          results.forEach(result => {\n`;
          code += `            (result as unknown as Record<string, unknown>).${rel.name} = null;\n`;
          code += `          });\n`;
          code += `        }\n`;
        } else {
          // Foreign key is on the target model
          const foreignKey = rel.foreignKey || model.name.toLowerCase() + 'Id';
          code += `        // Load ${rel.name} (oneToOne - inverse) for all results via domain\n`;
          code += `        const resultIds = results.map(r => r.${sourcePk});\n`;
          code += `        const { data: ${rel.name}Data } = await ${targetDomain}.findMany(tx, {\n`;
          code += `          where: inArray(${targetTable}.${foreignKey}, resultIds),\n`;
          code += `          skipSanitization: options.skipSanitization\n`;
          code += `        }, context);\n`;
          code += `        const ${rel.name}Map = new Map<string, unknown>();\n`;
          code += `        ${rel.name}Data.forEach(item => {\n`;
          code += `          const fkValue = (item as unknown as Record<string, unknown>).${foreignKey} as string;\n`;
          code += `          ${rel.name}Map.set(fkValue, item);\n`;
          code += `        });\n`;
          code += `        results.forEach(result => {\n`;
          code +=
            `          (result as unknown as Record<string, unknown>).${rel.name} = ${rel.name}Map.get(result.${sourcePk}) || null;\n`;
          code += `        });\n`;
        }
      }

      code += `      }\n`;
    }

    code += '    }\n';

    return code;
  }

  /**
   * Generate the delete statement: a soft-delete UPDATE when enabled,
   * otherwise a hard DELETE. Both bind `const [deleted]`.
   */
  private generateDeleteStatement(
    model: ModelDefinition,
    txVar: string = 'tx',
  ): string {
    const table = `${model.name.toLowerCase()}Table`;
    const pk = getPrimaryKeyName(model);
    if (model.softDelete) {
      return `const [deleted] = await ${txVar}
      .update(${table})
      .set({ deletedAt: sql\`(extract(epoch from now()) * 1000)::bigint\` })
      .where(and(eq(${table}.${pk}, id), isNull(${table}.deletedAt)))
      .returning();`;
    }
    return `const [deleted] = await ${txVar}
      .delete(${table})
      .where(eq(${table}.${pk}, id))
      .returning();`;
  }

  /**
   * Generate relationship methods
   */
  private generateRelationshipMethods(model: ModelDefinition): string {
    if (!model.relationships || model.relationships.length === 0) {
      return '';
    }

    const methods: string[] = [];

    if (model.relationships.some((rel) => rel.type === 'manyToMany' && rel.through)) {
      methods.push(`
  /**
   * Refuse a relation operation on a ${model.name} the caller cannot see: it is read through its own find
   * hooks, and one they hide is as missing as one that does not exist
   */
  private async assertVisible(id: string, tx?: DbTransaction, context?: DomainHookContext<DomainEnvVars>): Promise<void> {
    if (!(await this.findById(id, tx, {}, context))) {
      throw new NotFoundException(\`${model.name} with id \${id} not found\`);
    }
  }`);
    }

    for (const rel of model.relationships) {
      if (rel.type === 'manyToMany' && rel.through) {
        // Generate manyToMany methods using junction utilities
        const targetName = rel.target;
        const targetNameLower = targetName.toLowerCase();
        const relName = rel.name;
        const RelName = capitalize(relName);
        const junctionTable = rel.through.toLowerCase();
        const sourceFK = rel.foreignKey || toSnakeCase(model.name) + '_id';
        const targetFK = rel.targetForeignKey || toSnakeCase(targetName) + '_id';

        // Derive singular form by removing "List" suffix if present
        const singularRelName = toSingularRelationName(relName);
        const SingularRelName = capitalize(singularRelName);

        // Junction config object for this relationship
        const junctionConfigVar = `${relName}JunctionConfig`;
        // The targets are read through their own domain; a self-reference uses this one
        const targetDomain = rel.target === model.name ? 'this' : `${targetNameLower}Domain`;
        const targetTable = `${(rel.target === model.name ? model.name : rel.target).toLowerCase()}Table`;
        const targetPk = this.targetPrimaryKeyName(rel);
        const sourceTable = `${model.name.toLowerCase()}Table`;
        const sourcePk = getPrimaryKeyName(model);

        methods.push(`
  // Junction config for ${relName}
  private ${junctionConfigVar} = {
    junctionTable: ${junctionTable}Table,
    sourceColumn: '${sourceFK}' as const,
    targetColumn: '${targetFK}' as const,
    sourceIdKey: '${toCamelCase(sourceFK)}',
    targetIdKey: '${toCamelCase(targetFK)}',
  };

  /**
   * Get ${relName} for ${model.name}
   *
   * The ${model.name} is read through its own find hooks first and must be visible (NotFoundException
   * otherwise). The ${targetName} rows come through the ${targetName} domain, so its hooks run with the
   * same context, and its exposure and soft-delete rules apply.
   */
  async get${RelName}(
    id: string,
    tx?: DbTransaction,
    options?: QueryOptions,
    context?: DomainHookContext<DomainEnvVars>,
  ): Promise<Array<${targetName}>> {
    const sourceId = canonicalId(id, ${sourceTable}.${sourcePk});
    await this.assertVisible(sourceId, tx, context);

    const junctionRows = await (tx || withoutTransaction())
      .select({ targetId: ${junctionTable}Table.${targetFK} })
      .from(${junctionTable}Table)
      .where(eq(${junctionTable}Table.${sourceFK}, sourceId));
    const targetIds = junctionRows.map((row) => row.targetId);
    if (targetIds.length === 0) {
      return [];
    }

    const { data } = await ${targetDomain}.findMany(tx, {
      where: inArray(${targetTable}.${targetPk}, targetIds),
      skipSanitization: options?.skipSanitization,
    }, context);
    return data;
  }

  /**
   * Refuse to add ${relName} the caller cannot see. They are read through the ${targetName} domain, so
   * its find many hooks decide; the message does not tell a hidden id from a missing one
   */
  private async assert${RelName}Visible(${targetNameLower}Ids: string[], tx: DbTransaction, context?: DomainHookContext<DomainEnvVars>): Promise<void> {
    const ids = canonicalIds(${targetNameLower}Ids, ${targetTable}.${targetPk});
    if (ids.length === 0) {
      return;
    }
    const { data } = await ${targetDomain}.findMany(tx, {
      where: inArray(${targetTable}.${targetPk}, ids),
      skipSanitization: true,
    }, context);
    if (data.length !== ids.length) {
      throw new NotFoundException('${targetName} not found: at least one of the ids to add');
    }
  }

  /**
   * Add ${singularRelName} to ${model.name}. Both sides have to be visible to the caller (NotFoundException)
   */
  async add${SingularRelName}(id: string, ${targetNameLower}Id: string, rawInput: unknown, tx: DbTransaction, context?: DomainHookContext<DomainEnvVars>): Promise<void> {
    const sourceId = canonicalId(id, ${sourceTable}.${sourcePk});
    const targetId = canonicalId(${targetNameLower}Id, ${targetTable}.${targetPk});
    await this.assertVisible(sourceId, tx, context);
    await this.assert${RelName}Visible([targetId], tx, context);
    return await addJunctionWithHooks(
      this.${junctionConfigVar},
      sourceId,
      targetId,
      rawInput,
      tx,
      this.${relName}JunctionHooks,
      context,
    );
  }

  /**
   * Add multiple ${relName} to ${model.name}. Both sides have to be visible to the caller (NotFoundException)
   */
  async add${RelName}(id: string, ${targetNameLower}Ids: string[], rawInput: unknown, tx: DbTransaction, context?: DomainHookContext<DomainEnvVars>): Promise<void> {
    const sourceId = canonicalId(id, ${sourceTable}.${sourcePk});
    const targetIds = ${targetNameLower}Ids.map((targetId) => canonicalId(targetId, ${targetTable}.${targetPk}));
    await this.assertVisible(sourceId, tx, context);
    await this.assert${RelName}Visible(targetIds, tx, context);
    return await addManyJunctions(
      this.${junctionConfigVar},
      sourceId,
      targetIds,
      rawInput,
      tx,
      this.${relName}JunctionHooks,
      context,
    );
  }

  /**
   * Remove ${singularRelName} from ${model.name}. The ${model.name} has to be visible to the caller
   * (NotFoundException), the ${targetName} need not be
   */
  async remove${SingularRelName}(id: string, ${targetNameLower}Id: string, rawInput: unknown, tx: DbTransaction, context?: DomainHookContext<DomainEnvVars>): Promise<void> {
    const sourceId = canonicalId(id, ${sourceTable}.${sourcePk});
    const targetId = canonicalId(${targetNameLower}Id, ${targetTable}.${targetPk});
    await this.assertVisible(sourceId, tx, context);
    return await removeJunctionWithHooks(
      this.${junctionConfigVar},
      sourceId,
      targetId,
      rawInput,
      tx,
      this.${relName}JunctionHooks,
      context,
    );
  }

  /**
   * Remove multiple ${relName} from ${model.name}. The ${model.name} has to be visible to the caller
   * (NotFoundException), the ${targetName} need not be
   */
  async remove${RelName}(id: string, ${targetNameLower}Ids: string[], rawInput: unknown, tx: DbTransaction, context?: DomainHookContext<DomainEnvVars>): Promise<void> {
    const sourceId = canonicalId(id, ${sourceTable}.${sourcePk});
    const targetIds = ${targetNameLower}Ids.map((targetId) => canonicalId(targetId, ${targetTable}.${targetPk}));
    await this.assertVisible(sourceId, tx, context);
    return await removeManyJunctions(
      this.${junctionConfigVar},
      sourceId,
      targetIds,
      rawInput,
      tx,
      this.${relName}JunctionHooks,
      context,
    );
  }

  /**
   * Set ${relName} for ${model.name}: removes the links that are not in the list, then adds the missing
   * ones, each through its hooks. A link that stays is not touched - its ${targetName} need not be visible
   */
  async set${RelName}(id: string, ${targetNameLower}Ids: string[], rawInput: unknown, tx: DbTransaction, context?: DomainHookContext<DomainEnvVars>): Promise<void> {
    const sourceId = canonicalId(id, ${sourceTable}.${sourcePk});
    // Lock first, check second: a replace that had to wait decides on the row as it is now, not as it was
    // before. The lock also makes concurrent replaces of the same ${model.name} take turns, so the links
    // read below are final until COMMIT
    if (!(await this.rowExists(sourceId, tx, true))) {
      throw new NotFoundException(\`${model.name} with id \${sourceId} not found\`);
    }
    await this.assertVisible(sourceId, tx, context);

    const { removed, added } = await diffJunctions(this.${junctionConfigVar}, sourceId, ${targetNameLower}Ids, tx);
    await this.assert${RelName}Visible(added, tx, context);
    await removeManyJunctions(this.${junctionConfigVar}, sourceId, removed, rawInput, tx, this.${relName}JunctionHooks, context);
    await addManyJunctions(this.${junctionConfigVar}, sourceId, added, rawInput, tx, this.${relName}JunctionHooks, context);
  }

  /**
   * Check if ${model.name} has a specific ${singularRelName}
   */
  async has${SingularRelName}(id: string, ${targetNameLower}Id: string, tx?: DbTransaction): Promise<boolean> {
    return await hasJunction(
      this.${junctionConfigVar},
      id,
      ${targetNameLower}Id,
      tx,
    );
  }`);
      }
    }

    return methods.join('\n');
  }

  /**
   * Generate domain index file
   */
  private generateDomainIndex(): string {
    let code = '// Export all domain APIs\n';

    for (const model of this.models) {
      code += `export * from './${model.name.toLowerCase()}.domain.ts';\n`;
    }

    code += `export * from './hooks.types.ts';\n`;
    code += `export * from './exceptions.ts';\n`;

    return code;
  }

  /**
   * Get TypeScript type for a field
   */
  private getTypeScriptType(fieldType: string, field?: FieldDefinition): string {
    // If it's an enum field with values, generate union type
    if (fieldType === 'enum' && field) {
      if (field.enumValues && field.enumValues.length > 0) {
        return field.enumValues.map((v) => `"${v}"`).join(' | ');
      }
    }

    const typeMap: Record<string, string> = {
      'text': 'string',
      'string': 'string',
      'integer': 'number',
      'bigint': 'number',
      'decimal': 'number',
      'boolean': 'boolean',
      'date': 'number',
      'day': 'number',
      'uuid': 'string',
      'json': 'unknown',
      'jsonb': 'unknown',
      'enum': 'string',
      // PostGIS types
      'point': 'unknown',
      'linestring': 'unknown',
      'polygon': 'unknown',
      'multipoint': 'unknown',
      'multilinestring': 'unknown',
      'multipolygon': 'unknown',
      'geometry': 'unknown',
      'geography': 'unknown',
    };
    return typeMap[fieldType] || 'unknown';
  }

  /**
   * Generate junction hooks fields for domain class
   */
  private generateJunctionHooksFields(model: ModelDefinition): string {
    const manyToManyRels = model.relationships?.filter((rel) => rel.type === 'manyToMany') || [];
    if (manyToManyRels.length === 0) return '';

    const fields = manyToManyRels.map((rel) => {
      const relName = rel.name;
      return `private ${relName}JunctionHooks: JunctionTableHooks<DomainEnvVars>;`;
    });

    return fields.join('\n  ');
  }

  /**
   * Generate junction hooks constructor parameters
   */
  private generateJunctionHooksParams(model: ModelDefinition): string {
    const manyToManyRels = model.relationships?.filter((rel) => rel.type === 'manyToMany') || [];
    if (manyToManyRels.length === 0) return '';

    const params = manyToManyRels.map((rel) => {
      const relName = rel.name;
      return `${relName}JunctionHooks?: JunctionTableHooks<DomainEnvVars>`;
    });

    return params.join(',\n    ');
  }

  /**
   * Generate junction hooks assignments in constructor
   */
  private generateJunctionHooksAssignments(model: ModelDefinition): string {
    const manyToManyRels = model.relationships?.filter((rel) => rel.type === 'manyToMany') || [];
    if (manyToManyRels.length === 0) return '';

    const assignments = manyToManyRels.map((rel) => {
      const relName = rel.name;
      return `this.${relName}JunctionHooks = ${relName}JunctionHooks || {};`;
    });

    return assignments.join('\n    ');
  }
}
