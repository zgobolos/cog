# Changelog

Releases are git tags (`2.4.0`, no `v` prefix). Versions before 2.3.0 are described in their commit messages.

## 2.8.0

### Added

- The field type `day`: a calendar day as the UTC midnight in epoch milliseconds. Create and update refuse any other
  moment with a `ZodError` (REST: **400**), in an array every element. The check runs after the `before*` hooks, so a
  hook can turn a moment into the day of the application's time zone. Column, TypeScript type and filter operators are
  those of `date`, so a `date` field becomes a `day` without a migration; the README has a query that finds rows holding
  no day. The OpenAPI document describes it as an integer with `multipleOf`.

## 2.7.0

### Added

- `--maxPageSize <n>` (`maxPageSize` in the options of `generateFromModels`) sets the largest `limit` a REST list
  request may ask for. The handlers and the OpenAPI document use it.

### Changed

- That maximum is 1000 unless the project sets one. 2.6.0 introduced a fixed 100, which refused requests of clients
  already released.

### Fixed

- Type checking the generated code needs about half the memory: 2.5 GB instead of 4.7 GB for a project of 103 models,
  which ran into Node's default limit of 4 GB. Since 2.6.0 `rowExists` awaited a union of two query types.

## 2.6.1

### Security

- **The hooks of `findById`, `update` and `delete` got the id as the caller spelled it.** The database reads a UUID in
  upper case, without hyphens or in braces, or an integer with leading zeros, as the same row, so a hook that refuses
  certain ids by comparing them could be bypassed. They now get the form the database returns, like the junction hooks
  since 2.6.0. Ids in a request body - a foreign key, a primary key given on create - still reach the hooks as sent.

### Changed

- An id that is no UUID or integer, as the key requires, throws `InvalidIdException` from `findById`, `update`, `delete`
  and `get<Relation>` instead of the driver's error. REST answered **400** before and still does. Integer spellings such
  as `+5` or `0x5` are refused as well.
- Hooks that return an id (`beforeFindById`, `preFindById`, `preDelete`) can still resolve one the database does not
  know, an alias such as `me`: the check for it comes after them.
- The id helpers moved from the generated `domain/junction.utils.ts` to `domain/id.utils.ts`, which every project has.

## 2.6.0

### Security

The generated many-to-many writes let a caller change the relations of a row they cannot see. Every earlier version with
these endpoints is affected; regenerate with 2.6.0.

- **Replace ran no remove hook.** `PUT /<model>/:id/<relation>List` and `set<Relation>` deleted every link with one
  statement, so with `{ "ids": [] }` no junction hook ran at all.
- **Writes did not check row visibility.** `add…`, `remove…` and `set…` skipped the read hooks that `get<Relation>`
  runs, so an application that scopes rows with them (tenants, row-level visibility) had no protection on these
  endpoints.
- **Junction hooks got the ids as the caller spelled them.** A UUID in upper case, without hyphens or in braces is the
  same row to the database, so a hook that refuses certain ids by comparing them could be bypassed. The hooks now get
  the form the database returns, and an id that is no UUID or integer, as the key requires, throws the new
  `InvalidIdException` (REST: **400**).

- **A list could be ordered by a hidden field** (`?orderBy=`), which gives the order of its values away. Filtering on it
  was already refused.
- **`limit=0`, or a limit that is no number, returned every row** of a list instead of a page, and a large limit had no
  bound.
- **The dependency contract allowed versions with known vulnerabilities.** It asks for `@hono/hono` 4.13.28 - before
  4.13.16 wildcard middleware is skipped for some route sets - and `zod` 4.6.7. Update an existing project as well, and
  regenerate its code with it: from Hono 4.13.19 on, `deno check` runs out of memory on the `rest/crud.factory.ts` of
  earlier COG versions as soon as it has cached results. The generated CRUD handlers now name their return type
  (`Promise<Response>`), which avoids it.

### Changed (breaking)

- A list request answers **400** for an `orderBy` that is unknown, hidden or create-only (an unknown one used to be
  ignored), for a `limit` that is no whole number from 1 to 100, and for an `offset` that is none from 0. The OpenAPI
  document named the maximum of 100 before, but nothing enforced it: a client that asks for more has to page with
  `offset`, or the application adds an endpoint of its own. Domain calls are not affected.
- A relation write on a source row that is missing or hidden by its find-by-id hooks throws `NotFoundException` (REST:
  **404**), also with an empty id list. So does adding a target that is missing or hidden by its find-many hooks. A
  missing row used to be a foreign key violation (**400**), a hidden one succeeded.
- A replace is a difference: the remove hooks run for every link it removes, and no hook runs for a link that stays -
  those used to be deleted and inserted again, with add hooks. Duplicate ids count once; they used to answer **409**.
- `PUT /<model>/:id/<relation>List` without an `ids` array answers **400**. A missing or misspelled field used to remove
  every link. On every relation write, ids that are not strings answer **400**.
- Relation writes run the read hooks of the source, and of the target when adding, after-hooks included. Server code
  that calls these methods without a `context` meets what those hooks require.
- `beforeAddJunction` and `beforeRemoveJunction` get a trailing `meta` with the open transaction, `meta.tx`. Code that
  calls these hooks itself has to pass it, and `context` is no longer an optional parameter in their types; hook
  implementations are not affected.
- The generated `domain/junction.utils.ts` has `diffJunctions` instead of `setJunctions`.

### Fixed

- Concurrent replaces of the same row take turns. Both lists could survive.
- Relations to a model whose primary key is not called `id` compile.
- The OpenAPI document describes the relation endpoints that exist. Their paths were built from the target model instead
  of the relation, the bodies did not match the API, disabled endpoints were listed, and one-to-many relations had a
  path although they have no endpoint.

## 2.5.0

### Added

- **Write-hook meta.** Every write hook (`before*`, `pre*`, `post*`, `after*` of create, update and delete) gets a
  trailing `meta`: `WriteHookMeta { trusted, increment? }`, and for `before*` `BeforeWriteHookMeta`, which adds the
  caller's `tx`. `meta.trusted` lets a guard written for client input let server code through; it is never inherited,
  and REST never sets it. `delete()` forwards `options.trusted`.
- **`before*` hooks get the open transaction** as `meta.tx`. They always ran inside it, but without it a `before*` that
  read the database used a second pool connection: it missed the rows of its own transaction and, with the pool
  exhausted, deadlocked.
- **Conditional updates and increments:** `update(…, { onlyIf, increment })`. A row that exists but fails `onlyIf`
  throws the new `ConditionFailedException` (REST: **409**); `increment` adds to integer, bigint and decimal fields in
  SQL.
- **`upsert(input, tx, { conflictTarget, onConflict })`**: find by a unique key, then create or update (or, with
  `'nothing'`, return the row through `findById`), with every hook of the path. `conflictTarget` is typed per model.
- **`createMany(inputs, tx)`**: `create` per input with multi-row inserts, results in input order. **`keepTimestamps`**,
  with `trusted`, writes a given `createdAt`/`updatedAt`.
- **`deleteMany(where, tx)`**: `delete` per matching row, the selection scoped by the read hooks and locked
  `FOR UPDATE`, never partial.
- Every new operation runs in a savepoint: on a failure it leaves no trace, its hooks' writes and after-hooks included.
- `sqlStateOf(error)` in the generated `db/database.ts`.

### Changed (breaking)

- **Code that calls hooks** - a function composing several hook sets, a test invoking a hook - has to pass `meta`, and
  `context` is no longer an optional parameter in the hook types. Hook implementations are not affected: one declaring
  fewer parameters still compiles.
- **`domain/base.domain.ts` is no longer generated.** No domain extended `BaseDomain`, `domain/index.ts` did not export
  it, and it had no soft delete. The generator does not remove files of an earlier run: delete the one left behind, it
  no longer type-checks.
- The new operations need a transaction COG opened (`withTransaction`, `withNestedTransaction`), like after-hooks do.

## 2.4.1

### Fixed

- Integration section 26 failed at random: the `afterUpdate` of an earlier update, started after its commit and not
  awaited, could land among the hooks of the next one. The test waits for it now. The generated code is the same as in
  2.4.0.

## 2.4.0

### Added

- **Trusted writes.** `QueryOptions.trusted` on the generated `create()` and `update()`. `accept` guards outside input;
  server code that writes its own value into an `accept: "never"` field — or into an `accept: "create"` field on update
  — passes `{ trusted: true }` and writes through the domain API, so every hook runs, instead of a direct Drizzle write
  that skips them. The columns COG manages stay stripped even then: `createdAt`, `updatedAt`, the soft-delete column
  and, on update, the primary key. Validation and the hook order are unchanged. The generated REST layer never sets the
  option; never build it from request input, and never pass it while forwarding a caller's input.
- `FieldMeta.acceptTrustedCreate` / `acceptTrustedUpdate`, with `getTrustedCreateUnacceptedFields` /
  `getTrustedUpdateUnacceptedFields` in the generated `utils/field-meta.utils.ts`.

Without `trusted`, behavior is exactly as in 2.3.0.

## 2.3.0

### Fixed

- **Filters** (`where`) are decoded as UTF-8, from standard base64 or base64url (padding optional); invalid UTF-8 is a
  400. `atob()` returned latin-1, so every non-ASCII value was garbled and silently matched nothing. `encodeFilter`
  emits unpadded base64url; `btoa()` threw on characters outside latin-1 (`ő`, `ű`).
- **Array columns** keep their modifiers: `.array()` comes right after the base type. It used to follow `.notNull()`,
  `.default()` and `.references()`, which drizzle's array builder drops — a required array column was nullable.
- **Shared enums**: every enum is declared once in the generated `schema/enums.ts`. Two models declaring the same enum
  exported the same name twice and the schema index did not compile. A field may use an enum declared on any model;
  conflicting declarations or an unknown `enumName` stop generation.
- String defaults are escaped in the generated code.

### Added

- `defaultValue` takes JSON values: `[]` for an array field, any JSON value for `json`/`jsonb` (written as
  `'[]'::jsonb`). `defaultSql` holds SQL expression defaults; a `defaultValue` string with `()` is still read as SQL.
- A warning for a function-call default on a `json`/`jsonb` field, which breaks every later `drizzle-kit push`. Parser
  warnings are printed now.

### Changed (breaking)

- `beforeCreate` / `beforeUpdate` return `Promise<Record<string, unknown>>` (was `Promise<unknown>`): a hook that
  forgets to return no longer compiles.
- A client that encodes filters with latin-1 `btoa()` gets no match for `á`/`é` any more; encode the UTF-8 bytes.
- pgEnums are exported from `schema/enums.ts` (and the schema index), not from the model's schema file.
- An array field's `defaultValue` must be an array (`[]`), not `'{}'`.
- The next `drizzle-kit push` sets `NOT NULL` on required array columns; clean up their `NULL` rows first.
