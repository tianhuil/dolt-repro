import { expect, test, beforeAll, afterAll } from "bun:test"
import pMap from "p-map"
import mysql from "mysql2/promise"
import { createDoltRepo, type DoltRepo } from "./dolt-server"

let repo: DoltRepo

// A complex TS object similar to what brightdata_ingest stores.
// - Deeply nested structure
// - Unicode escape sequences (\u000b = vertical tab)
// - Large string values
function buildLargeObject(size: "small" | "medium" | "large") {
  const multiplier = size === "small" ? 1 : size === "medium" ? 10 : 100
  const vt = "\u000b"
  const longStr = (size === "small" ? "hello world" : "x".repeat(500 * multiplier))
  const longVt = vt.repeat(7 * multiplier)

  return {
    id: `obj-${size}`,
    description: longStr,
    nested: {
      items: Array.from({ length: 5 * multiplier }, (_, i) => ({
        index: i,
        label: `item-${i}`,
        details: longVt,
        metadata: {
          tags: [`tag-${i}`, `vt=${vt}`],
        },
      })),
    },
  }
}

beforeAll(async () => {
  repo = await createDoltRepo()
  await repo.conn.query("DROP TABLE IF EXISTS repro_test")
  await repo.conn.query(`
    CREATE TABLE repro_test (
      id INT AUTO_INCREMENT PRIMARY KEY,
      label TEXT NOT NULL,
      data_json JSON,
      data_text LONGTEXT
    )
  `)

  // Insert rows with different sizes
  const rows = [
    { label: "small", obj: buildLargeObject("small") },
    { label: "medium", obj: buildLargeObject("medium") },
    { label: "large", obj: buildLargeObject("large") },
  ]

  for (const { label, obj } of rows) {
    const jsonStr = JSON.stringify(obj)
    await repo.conn.query(
      "INSERT INTO repro_test (label, data_json, data_text) VALUES (?, ?, ?)",
      [label, jsonStr, jsonStr],
    )
  }
})

afterAll(async () => {
  await repo.cleanup()
})

test("sequential read: json() and text() are both valid JSON", async () => {
  const [rows] = await repo.conn.query<any[]>(
    `SELECT id, label,
       JSON_VALID(data_json) AS json_valid,
       JSON_VALID(data_text) AS text_valid,
       CAST(data_json AS CHAR) IS NULL AS json_null
     FROM repro_test ORDER BY id`,
  )

  expect(rows.length).toBe(3)
  for (const row of rows) {
    // text() should always be valid
    expect(Number(row.text_valid)).toBe(1)

    // json() might be null (CAST bug) but if not null should be valid JSON
    if (Number(row.json_null) === 0) {
      expect(Number(row.json_valid)).toBe(1)
    }
  }

  console.table(
    rows.map((r: any) => ({
      id: r.id,
      label: r.label,
      json_valid: Number(r.json_valid),
      text_valid: Number(r.text_valid),
      json_null: Number(r.json_null),
    })),
  )
})

test("concurrent read with p-map: text() always valid, json() may fail", async () => {
  const CONCURRENCY = 10
  const ITERATIONS = 30

  // Pool of connections for parallel reads
  const pool = await Promise.all(
    Array.from({ length: CONCURRENCY }, () =>
      mysql.createConnection({ host: "127.0.0.1", port: repo.port, user: "root", database: "dolt_repro" }),
    ),
  )

  let jsonFailures = 0
  let textFailures = 0
  let totalReads = 0

  try {
    await pMap(
      Array.from({ length: ITERATIONS }),
      async (_, iteration) => {
        const connIdx = iteration % CONCURRENCY
        const conn = pool[connIdx]!

        try {
          const [rows] = await conn.query<any[]>(
            `SELECT id, label,
               JSON_VALID(data_json) AS json_valid,
               JSON_VALID(data_text) AS text_valid,
               LENGTH(data_text) AS text_len
             FROM repro_test ORDER BY id`,
          )

          for (const row of rows) {
            const textOk = Number(row.text_valid) === 1
            const jsonOk = Number(row.json_valid) === 1

            if (!textOk) textFailures++
            if (!jsonOk) jsonFailures++
            totalReads++
          }
        } catch (err) {
          // Connection-level failures count as json failures (the query itself failed)
          jsonFailures += 3
          totalReads += 3
        }
      },
      { concurrency: CONCURRENCY },
    )

    console.log(`\nResults: ${totalReads} reads (${ITERATIONS} iterations × ${CONCURRENCY} connections × up to 3 rows)`)
    console.log(`  text()  failures: ${textFailures} / ${totalReads} (${((textFailures / totalReads) * 100).toFixed(1)}%)`)
    console.log(`  json()  failures: ${jsonFailures} / ${totalReads} (${((jsonFailures / totalReads) * 100).toFixed(1)}%)`)

    // text() should never fail
    expect(textFailures).toBe(0)
  } finally {
    await Promise.all(pool.map((c) => c.end().catch(() => {})))
  }
})

test("read raw values: json() returns NULL or garbled, text() returns intact", async () => {
  const [rows] = await repo.conn.query<any[]>(
    `SELECT id, label,
       CAST(data_json AS CHAR) AS raw_json,
       CAST(data_text AS CHAR) AS raw_text,
       CAST(data_json AS CHAR) IS NULL AS json_is_null
     FROM repro_test ORDER BY id`,
  )

  for (const row of rows) {
    const jsonIsNull = Number(row.json_is_null) === 1
    const textStr = row.raw_text as string
    const textIsParseable = tryParse(textStr)

    if (jsonIsNull) {
      console.log(`  [${row.label}] json() → NULL (BUG!), text() → parseable=${textIsParseable}`)
    } else {
      const jsonStr = row.raw_json as string
      const jsonIsParseable = tryParse(jsonStr)
      console.log(`  [${row.label}] json() → parseable=${jsonIsParseable}, text() → parseable=${textIsParseable}`)
    }

    // text() should ALWAYS be valid JSON
    expect(textIsParseable).toBe(true)
  }
})

function tryParse(s: string): boolean {
  try {
    JSON.parse(s)
    return true
  } catch {
    return false
  }
}
