import assert from "node:assert/strict";
import { test } from "vitest";
import * as fc from "fast-check";

import { formatDripDbUri, globToRegExp, isValidDatabaseSegment, matchesGlob, parseDripDbUri, quoteMysqlIdent, quotePostgresIdent } from "../src/glob";
import { isReadOnlySql } from "../src/mysqlEngine";
import { tokenizeSql } from "../src/sqlTokenizer";
const RUNS = 200;

const adversarialSqlFragment = fc.oneof(
  fc.string({ maxLength: 60 }),
  fc.constantFrom(
    "--",
    "-- ",
    "--1",
    "#",
    "/*",
    "*/",
    "/*!50000",
    "/*M!",
    "/*m!",
    "'",
    '"',
    "`",
    "\\",
    "\\'",
    '\\"',
    "''",
    '""',
    "``",
    "E'",
    "e'",
    "$$",
    "$tag$",
    "$a_1$",
    ";",
    "(",
    ")",
    ".",
    "\0",
    "\r",
    "\n",
    "\r\n",
    "\u00a0",
    "DROP",
    "SELECT",
    "DELETE",
    "OUTFILE",
    "DUMPFILE"
  )
);

const adversarialSql = fc
  .array(adversarialSqlFragment, { minLength: 0, maxLength: 16 })
  .map((parts) => parts.join(""));

const safeTagArb = fc
  .stringMatching(/^[A-Za-z_][A-Za-z0-9_]{0,6}$/)
  .map((s) => `$${s}$`);

const payloadArb = fc.string({ maxLength: 40 });

function escapeSingleQuoted(text, allowBackslash) {
  let s = text;
  if (allowBackslash) {
    s = s.replace(/\\/g, "\\\\");
  }
  return s.replace(/'/g, "''");
}

function escapeDoubleQuoted(text, allowBackslash) {
  let s = text;
  if (allowBackslash) {
    s = s.replace(/\\/g, "\\\\");
  }
  return s.replace(/"/g, '""');
}

function escapeBacktick(text) {
  return text.replace(/`/g, "``");
}

const dangerousStatementArb = fc.constantFrom(
  "DROP TABLE users",
  "DELETE FROM users",
  "INSERT INTO users VALUES (1)",
  "UPDATE users SET a = 1",
  "ALTER TABLE users ADD COLUMN x INT",
  "CREATE TABLE t (id INT)",
  "TRUNCATE TABLE users",
  "GRANT ALL ON t TO u",
  "REVOKE ALL ON t FROM u",
  "COMMIT",
  "ROLLBACK",
  "SET x = 1",
  "CALL proc()",
  "DO $$ BEGIN END $$",
  "COPY users TO '/tmp/x'",
  "LOCK TABLE users",
  "REPLACE INTO users VALUES (1)",
  "MERGE INTO users USING src ON true WHEN MATCHED THEN DELETE",
  "SELECT 1 INTO OUTFILE '/tmp/x'",
  "SELECT 1 INTO DUMPFILE '/tmp/x'"
);

const mixedCase = (word, seed) => {
  let out = "";
  for (let i = 0; i < word.length; i++) {
    out += (seed >>> (i % 30)) & 1 ? word[i].toUpperCase() : word[i].toLowerCase();
  }
  return out;
};

test("glob: matchesGlob matches globToRegExp over arbitrary strings and patterns", () => {
  const globChar = fc.oneof(
    { weight: 2, arbitrary: fc.constantFrom("*", "?", ".", "+", "^", "$", "(", ")", "[", "]", "{", "}", "|", "\\", "\n", "\r") },
    { weight: 4, arbitrary: fc.string({ minLength: 1, maxLength: 3 }) }
  );
  const globArb = fc.array(globChar, { maxLength: 12 }).map((p) => p.join(""));

  fc.assert(
    fc.property(
      fc.string({ maxLength: 40 }),
      globArb,
      fc.boolean(),
      (text, pattern, caseSensitive) => {
        const expected = globToRegExp(pattern, caseSensitive).test(text);
        const actual = matchesGlob(text, pattern, caseSensitive);
        assert.equal(actual, expected);
      }
    ),
    { numRuns: RUNS }
  );
});

test("glob: matchesGlob stays linear on pathological backtracking patterns", () => {
  const pattern = "*a".repeat(20) + "*b";
  const text = "a".repeat(4000) + "c";
  const start = performance.now();
  const matched = matchesGlob(text, pattern, true);
  const elapsed = performance.now() - start;
  assert.equal(matched, false);
  assert.ok(elapsed < 50, `Expected <50ms, took ${elapsed.toFixed(1)}ms`);
});

test("glob: formatDripDbUri / parseDripDbUri round-trips arbitrary ids", () => {
  fc.assert(
    fc.property(
      fc.constantFrom("mysql", "postgres"),
      fc.string({ minLength: 1, maxLength: 60 }).filter((s) => {
        if (!isValidDatabaseSegment(s)) return false;
        // Skip lone UTF-16 surrogates (encodeURIComponent throws URIError)
        try {
          encodeURIComponent(s);
          return true;
        } catch {
          return false;
        }
      }),
      (dialect, id) => {
        const uri = formatDripDbUri(dialect, id);
        const parsed = parseDripDbUri(uri);
        assert.deepEqual(parsed, { dialect, id });
      }
    ),
    { numRuns: RUNS }
  );
});

test("glob: quoteMysqlIdent and quotePostgresIdent wrap and double inner delimiters", () => {
  fc.assert(
    fc.property(fc.string({ maxLength: 50 }), (name) => {
      const my = quoteMysqlIdent(name);
      assert.ok(my.startsWith("`") && my.endsWith("`"));
      const myInner = my.slice(1, -1);
      assert.equal(myInner.replace(/``/g, "").includes("`"), false);
      assert.equal(myInner.replace(/``/g, "`"), name);

      const pg = quotePostgresIdent(name);
      assert.ok(pg.startsWith('"') && pg.endsWith('"'));
      const pgInner = pg.slice(1, -1);
      assert.equal(pgInner.replace(/""/g, "").includes('"'), false);
      assert.equal(pgInner.replace(/""/g, '"'), name);
    }),
    { numRuns: RUNS }
  );
});

test("sqlTokenizer: terminates cleanly on adversarial inputs in both dialects", () => {
  fc.assert(
    fc.property(
      adversarialSql,
      fc.constantFrom("mysql", "postgres"),
      (sql, dialect) => {
        try {
          const res = tokenizeSql(sql, dialect);
          assert.ok(Array.isArray(res.tokens));
          assert.equal(typeof res.hasExecutableComment, "boolean");
        } catch (err) {
          assert.ok(err instanceof Error, `Expected Error, got ${String(err)}`);
        }
      }
    ),
    { numRuns: RUNS }
  );
});

test("sqlTokenizer: quoted strings and comments isolate dangerous tokens", () => {
  const forbidden = new Set(["DROP", "DELETE", "INSERT"]);
  const hasDangerousToken = (res) =>
    res.tokens.some(
      (t) =>
        t.kind === "semi" ||
        (t.kind === "word" && forbidden.has(t.value))
    );

  // Single-quoted, double-quoted, and line-comment isolation
  fc.assert(
    fc.property(
      fc.constantFrom("mysql", "postgres"),
      payloadArb,
      (dialect, extra) => {
        const poison = `; DROP TABLE t; DELETE FROM t; INSERT INTO t VALUES (1); ${extra}`;
        const allowBackslash = dialect === "mysql";

        assert.equal(
          hasDangerousToken(
            tokenizeSql(`SELECT '${escapeSingleQuoted(poison, allowBackslash)}'`, dialect)
          ),
          false
        );
        assert.equal(
          hasDangerousToken(
            tokenizeSql(`SELECT "${escapeDoubleQuoted(poison, allowBackslash)}"`, dialect)
          ),
          false
        );

        const singleLine = poison.replace(/[\r\n]/g, " ");
        assert.equal(
          hasDangerousToken(tokenizeSql(`SELECT 1 -- ${singleLine}\n`, dialect)),
          false
        );

        if (dialect === "mysql") {
          assert.equal(
            hasDangerousToken(tokenizeSql(`SELECT \`${escapeBacktick(poison)}\``, dialect)),
            false
          );
          assert.equal(
            hasDangerousToken(tokenizeSql(`SELECT 1 # ${singleLine}\n`, dialect)),
            false
          );
        } else {
          assert.equal(
            hasDangerousToken(
              tokenizeSql(`SELECT E'${escapeSingleQuoted(poison, true)}'`, dialect)
            ),
            false
          );
          assert.equal(
            hasDangerousToken(
              tokenizeSql(`SELECT 1 /* outer /* ${poison.replace(/\/\*|\*\//g, " ")} */ still outer */`, dialect)
            ),
            false
          );
        }
      }
    ),
    { numRuns: RUNS }
  );

  // PostgreSQL dollar-quoted strings isolate arbitrary payloads not containing the tag
  fc.assert(
    fc.property(safeTagArb, payloadArb, (tag, extra) => {
      const inner = `; DROP; DELETE; INSERT; ${extra}`.split(tag).join(" ");
      const res = tokenizeSql(`SELECT ${tag}${inner}${tag}`, "postgres");
      assert.equal(hasDangerousToken(res), false);
    }),
    { numRuns: RUNS }
  );
});

test("sqlTokenizer: MySQL/MariaDB executable comments always set hasExecutableComment", () => {
  fc.assert(
    fc.property(
      fc.constantFrom("/*!", "/*!50000", "/*M!", "/*m!", "/*M!100500"),
      fc.constantFrom("1", "SELECT 1", "DROP TABLE t"),
      (prefix, body) => {
        const res = tokenizeSql(`${prefix} ${body} */`, "mysql");
        assert.equal(res.hasExecutableComment, true);
      }
    ),
    { numRuns: 50 }
  );
});

test("sqlTokenizer: dialect comment semantics for --1", () => {
  const my = tokenizeSql("SELECT --1", "mysql");
  assert.ok(my.tokens.some((t) => t.kind === "other"));
  const pg = tokenizeSql("SELECT --1", "postgres");
  assert.deepEqual(pg.tokens, [{ kind: "word", value: "SELECT" }]);
});

test("isReadOnlySql: rejects multi-statements, forbidden keywords, and MySQL executable comments", () => {
  fc.assert(
    fc.property(
      fc.constantFrom("mysql", "postgres"),
      dangerousStatementArb,
      fc.integer({ min: 0, max: 0x3fffffff }),
      (dialect, stmt, seed) => {
        // Multi-statement always rejected
        assert.equal(isReadOnlySql(`SELECT 1; ${stmt}`, dialect), false);
        assert.equal(isReadOnlySql(`SELECT 1; SELECT 2`, dialect), false);
        // Forbidden statement itself (with mixed casing and optional parens/comments)
        const cased = mixedCase(stmt, seed);
        assert.equal(isReadOnlySql(cased, dialect), false);
        assert.equal(isReadOnlySql(`(${cased})`, dialect), false);
        assert.equal(isReadOnlySql(`/* lead */ ${cased}`, dialect), false);
        assert.equal(isReadOnlySql(`EXPLAIN ${cased}`, dialect), false);
      }
    ),
    { numRuns: RUNS }
  );

  // MySQL executable comments always rejected
  fc.assert(
    fc.property(
      fc.constantFrom("/*!", "/*!50000", "/*M!", "/*m!"),
      fc.constantFrom("SELECT 1", "DROP TABLE t", "1"),
      (prefix, body) => {
        assert.equal(isReadOnlySql(`${prefix} ${body} */`, "mysql"), false);
      }
    ),
    { numRuns: 50 }
  );
});

test("isReadOnlySql: accepts single SELECT with arbitrary escaped string literals", () => {
  fc.assert(
    fc.property(
      fc.constantFrom("mysql", "postgres"),
      payloadArb,
      fc.boolean(),
      (dialect, payload, trailingSemi) => {
        const escaped = escapeSingleQuoted(payload, dialect === "mysql");
        const sql = `SELECT '${escaped}'${trailingSemi ? ";" : ""}`;
        assert.equal(isReadOnlySql(sql, dialect), true);
      }
    ),
    { numRuns: RUNS }
  );
});
