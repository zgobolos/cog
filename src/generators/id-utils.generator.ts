/**
 * Generates the helpers that give a primary key value one spelling
 */
export class IdUtilsGenerator {
  /**
   * Generate the id utilities file
   */
  generate(): string {
    return `import type { PgColumn } from 'drizzle-orm/pg-core';
import { InvalidIdException } from './exceptions.ts';

/**
 * An id as the database spells it, or null when it is no known spelling of the column's type. A UUID may
 * arrive in upper case, without hyphens, in braces or as a URN, an integer with leading zeros, and the
 * database reads each as the same row.
 */
const parseId = (id: unknown, column: PgColumn): string | null => {
  const text = String(id);
  const type = column.getSQLType();
  if (type === 'uuid') {
    const digits = text.replace(/^urn:uuid:/i, '').replace(/[{}-]/g, '').toLowerCase();
    return /^[0-9a-f]{32}$/.test(digits)
      ? digits.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5')
      : null;
  }
  if (type === 'integer' || type === 'bigint') {
    return /^-?[0-9]+$/.test(text) ? BigInt(text).toString() : null;
  }
  return text;
};

/**
 * An id as the database spells it. The visibility check, the hooks and the SQL all have to get one form: a
 * hook comparing ids would otherwise not recognize a row the database does. What is not a known spelling is
 * refused, not passed on for the database to interpret.
 */
export const canonicalId = (id: unknown, column: PgColumn): string => {
  const parsed = parseId(id, column);
  if (parsed === null) {
    throw new InvalidIdException(\`\${String(id)} is not \${column.getSQLType() === 'uuid' ? 'a UUID' : 'an integer'}\`);
  }
  return parsed;
};

/**
 * The same for a hook that may return another id: what is not a known spelling is handed over as it is, so
 * the hook can resolve it (an alias such as "me"). canonicalId has to follow before the id reaches SQL.
 */
export const canonicalIdOrAlias = (id: string, column: PgColumn): string => {
  return parseId(id, column) ?? id;
};

/**
 * The distinct ids as the database spells them
 */
export const canonicalIds = (ids: readonly unknown[], column: PgColumn): string[] => {
  return [...new Set(ids.map((id) => canonicalId(id, column)))];
};
`;
  }
}
