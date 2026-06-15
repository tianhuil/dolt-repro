# Dolt 2.1.7 JSON Bug — Minimal Reproducible Example

Demonstrates three Dolt 2.1.7 bugs using `mysql2/promise` and `Promise.all`. A `json()` column and a `text()` column are populated with the same `JSON.stringify()` output; the `text()` column round-trips correctly at all sizes while the `json()` column corrupts or loses data above ~4KB.

## Quick Start

```bash
bun install
bun test
```

Requires `dolt >= 2.1.7` on `$PATH`.

## The Three Bugs

### Bug 1: Dolt corrupts JSON on wire protocol read

`CAST(data_json AS CHAR)` returns `NULL` for JSON values larger than ~4KB. This is the bug that crashed the pipeline — when drizzle-orm's mysql2 driver reads a `json()` column, Dolt sends garbled bytes and the driver throws.

Test: `CAST on json() returns NULL for large values`

```
┌───┬────────┬───────────┐
│   │ label  │ error     │
├───┼────────┼───────────┤
│ 0 │ small  │ is_null=0 │  ← 1,342 B — OK
│ 1 │ medium │ is_null=1 │  ← 224 KB — NULL (BUG!)
│ 2 │ large  │ is_null=1 │  ← 21 MB  — NULL (BUG!)
└───┴────────┴───────────┘
```

Sometimes CAST throws instead: `"invalid character 's' after top-level value"` — Dolt's internal JSON parser fails on its own stored representation.

### Bug 2: JSON_VALID false negative on LONGTEXT >2040B

`JSON_VALID(data_text)` returns `0` for valid JSON stored in `LONGTEXT` columns when the value exceeds ~2040 bytes. The data is perfectly parseable by `JSON.parse()` in JavaScript.

Test: `JSON_VALID says text() is invalid even though JSON.parse succeeds`

```
  [medium] len=224355  JSON_VALID=0 (FALSE NEGATIVE!) but parseable=true
  [large]  len=21323594 JSON_VALID=0 (FALSE NEGATIVE!) but parseable=true
```

This was the source of the original "208 corrupt JSON rows" false alarm in the import pipeline.

### Bug 3: json() loses data under concurrent load

With 8 concurrent connections reading 20 iterations each via `Promise.all`:

```
  text() unparseable: 0
  json() returned NULL: 40 / 60 attempts
  json() wrong format:  20 / 60 attempts
```

`text()` survives concurrent reads with zero corruption. `json()` returns `NULL` (CAST failure) or unparseable garbage on every single read for medium+large values.

## Test structure

| Describe block | What it proves |
|---|---|
| `BUG 1` | `CAST` and `JSON_VALID` on `json()` column fail for large values |
| `text() column` | `text()` round-trips all sizes correctly; `JSON.parse()` works |
| `BUG 2` | `JSON_VALID` on `LONGTEXT` is a false negative for valid JSON |
| `Concurrent reads` | Under `Promise.all` load, `text()` survives, `json()` fails |

## The Fix

Replace `json()` columns with `text()` + application-level `JSON.parse()`:

```typescript
// Before (broken on Dolt 2.1.7):
data: json("data").$type<Record<string, unknown>[] | null>()

// After (works):
data: text("data").$type<string | null>()
```

The application must call `JSON.parse()` on read and `JSON.stringify()` on write, but the data is never lost or corrupted.
