// Reading the small .sql files in scripts/sql. No dependencies, so scripts and tests can load it.

/**
 * Splits the text of a .sql file into its statements: a line that starts with "--" is a comment
 * and is dropped, and a statement ends at ";". That is enough for the plain CREATE INDEX and
 * DROP INDEX files of this project. It is not a SQL parser: a ";" inside a string would break it,
 * and these files have none.
 *
 * @param {string} text
 * @returns {string[]}
 */
export function readSqlStatements(text) {
  return text
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement !== '')
}

/**
 * The index a CREATE INDEX or DROP INDEX statement is about, or null for any other statement.
 *
 * @param {string} statement
 * @returns {{ action: 'CREATE' | 'DROP', name: string, table: string } | null}
 */
export function parseIndexStatement(statement) {
  const match = /^(CREATE|DROP)\s+INDEX\s+(\w+)\s+ON\s+(\w+)/i.exec(statement.trim())
  if (!match) return null
  return {
    action: /** @type {'CREATE' | 'DROP'} */ (match[1]?.toUpperCase()),
    name: match[2] ?? '',
    table: match[3] ?? '',
  }
}
