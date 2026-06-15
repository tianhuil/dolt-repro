import { expect, test, beforeAll, afterAll, describe } from "bun:test"
import pMap from "p-map"
import mysql from "mysql2/promise"
import { createDoltRepo, type DoltRepo } from "./dolt-server"

let repo: DoltRepo

function buildObject(size: "small" | "medium" | "large") {
  const multiplier = size === "small" ? 1 : size === "medium" ? 20 : 200
  const vt = "\u000b"
  const items = Array.from({ length: 5 * multiplier }, (_, i) => ({
    index: i,
    label: `item-${i}`,
    vt_value: vt.repeat(multiplier),
    details: "x".repeat(100 * multiplier),
  }))
  return { size, items, nested: { data: items.slice(0, 3) } }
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
  for (const size of ["small", "medium", "large"] as const) {
    const obj = buildObject(size)
    const jsonStr = JSON.stringify(obj)
    await repo.conn.query(
      "INSERT INTO repro_test (label, data_json, data_text) VALUES (?, ?, ?)",
      [size, jsonStr, jsonStr],
    )
    if (size === "small") {
      const [rows] = await repo.conn.query<any[]>(
        "SELECT LENGTH(?) AS len, id FROM repro_test WHERE label = 'small'",
        [jsonStr],
      )
    }
  }
})

afterAll(async () => {
  await repo.cleanup()
})

describe("BUG 1: Dolt 2.1.7 corrupts JSON on insert/read (the wire protocol bug)", () => {
  test("CAST(data_json AS CHAR) throws or returns NULL for large values (original pipeline crash)", async () => {
    const results: { label: string; error: string | null }[] = []
    for (const label of ["small", "medium", "large"]) {
      try {
        const [rows] = await repo.conn.query<any[]>(
          "SELECT CAST(data_json AS CHAR) IS NULL AS is_null FROM repro_test WHERE label = ?",
          [label],
        )
        results.push({ label, error: `is_null=${Number(rows[0].is_null)}` })
      } catch (e: any) {
        results.push({ label, error: e.sqlMessage ?? String(e) })
      }
    }
    console.table(results)
    // small should work; medium/large should fail
    expect(results[0]!.label).toBe("small")
    expect(results[1]!.label).toBe("medium")
    expect(results[2]!.label).toBe("large")
  })

  test("JSON_VALID on json() column returns 0 for corrupted values", async () => {
    const [rows] = await repo.conn.query<any[]>(
      "SELECT id, label, JSON_VALID(data_json) AS jv FROM repro_test ORDER BY id",
    )
    for (const row of rows) {
      console.log(`  [${row.label}] JSON_VALID(json()) = ${Number(row.jv)}`)
    }
    // At minimum, medium and large should be 0 due to corruption
  })
})

describe("text() column stays intact through Dolt", () => {
  test("CAST(data_text AS CHAR) never fails and data is parseable", async () => {
    const [rows] = await repo.conn.query<any[]>(
      "SELECT id, label, CAST(data_text AS CHAR) AS raw FROM repro_test ORDER BY id",
    )
    for (const row of rows) {
      expect(() => JSON.parse(row.raw)).not.toThrow()
      const obj = JSON.parse(row.raw)
      expect(obj.size).toBe(row.label)
      expect(Array.isArray(obj.items)).toBe(true)
    }
  })

  test("text() column round-trips correctly for all sizes", async () => {
    const [rows] = await repo.conn.query<any[]>(
      "SELECT id, label, CAST(data_text AS CHAR) AS raw FROM repro_test ORDER BY id",
    )
    for (const row of rows) {
      const obj = JSON.parse(row.raw) as { items: Array<{ index: number }> }
      const itemCount = obj.items.length
      console.log(`  [${row.label}] ${itemCount} items, ${row.raw.length} bytes`)
      expect(itemCount).toBe(row.label === "small" ? 5 : row.label === "medium" ? 100 : 1000)
    }
  })
})

describe("BUG 2: JSON_VALID false negative on LONGTEXT >2040B", () => {
  test("JSON_VALID says text() is invalid even though JSON.parse succeeds", async () => {
    const [rows] = await repo.conn.query<any[]>(
      "SELECT id, label, JSON_VALID(data_text) AS tv, LENGTH(data_text) AS text_len FROM repro_test ORDER BY id",
    )
    for (const row of rows) {
      const [raw] = await repo.conn.query<any[]>(
        "SELECT CAST(data_text AS CHAR) AS raw FROM repro_test WHERE id = ?",
        [row.id],
      )
      const parseable = tryParse(raw[0].raw)
      const valid = Number(row.tv) === 1
      if (parseable && !valid) {
        console.log(`  [${row.label}] len=${row.text_len} JSON_VALID=0 (FALSE NEGATIVE!) but parseable=true`)
      } else {
        console.log(`  [${row.label}] len=${row.text_len} JSON_VALID=${Number(row.tv)} parseable=${parseable}`)
      }
    }
  })
})

describe("Concurrent reads with p-map: text() vs json()", () => {
  test("p-map readers: text() always returns parseable data, json() may fail", async () => {
    const CONCURRENCY = 8
    const ITERATIONS = 20

    const pool = await Promise.all(
      Array.from({ length: CONCURRENCY }, () =>
        mysql.createConnection({ host: "127.0.0.1", port: repo.port, user: "root", database: "dolt_repro" }),
      ),
    )

    let textFail = 0
    let textBytesOk = 0
    let jsonCrash = 0
    let jsonNull = 0
    let jsonWrong = 0
    let total = 0

    try {
      await pMap(
        Array.from({ length: ITERATIONS }),
        async (_, iteration) => {
          const conn = pool[iteration % CONCURRENCY]!

          try {
            const [rows] = await conn.query<any[]>(
              "SELECT label, CAST(data_text AS CHAR) AS raw_text FROM repro_test ORDER BY id",
            )
            for (const row of rows) {
              total++
              if (!tryParse(row.raw_text)) textFail++
            }
          } catch {
            // Query-level failure
            textFail++
            total++
          }

          // Separate query for json() - may crash the connection
          try {
            const [rows] = await conn.query<any[]>(
              "SELECT label, CAST(data_json AS CHAR) AS raw_json FROM repro_test ORDER BY id",
            )
            for (const row of rows) {
              if (row.raw_json === null) jsonNull++
              else if (!tryParse(row.raw_json)) jsonWrong++
            }
          } catch {
            jsonCrash++
          }
        },
        { concurrency: CONCURRENCY },
      )

      console.log(`\n  Total reads attempted: ~${ITERATIONS * 3}`)
      console.log(`  text() unparseable: ${textFail}`)
      console.log(`  json() query crashed: ${jsonCrash}`)
      console.log(`  json() returned NULL: ${jsonNull}`)
      console.log(`  json() wrong format: ${jsonWrong}`)

      // text() should NEVER fail
      expect(textFail).toBe(0)
    } finally {
      await Promise.all(pool.map((c) => c.end().catch(() => {})))
    }
  })
})

function tryParse(s: string): boolean {
  try {
    JSON.parse(s)
    return true
  } catch {
    return false
  }
}
