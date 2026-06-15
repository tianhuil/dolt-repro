import { spawn, type ChildProcess } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import os from "node:os"
import mysql from "mysql2/promise"

export interface DoltRepo {
  dir: string
  host: string
  port: number
  conn: mysql.Connection
  process: ChildProcess
  cleanup: () => Promise<void>
}

export const DOLT_ROOT = "dolt-repro"

export async function createDoltRepo(): Promise<DoltRepo> {
  const dir = await mkdtemp(join(os.tmpdir(), "dolt-repro-"))
  await exec("dolt init --name test-user --email test@example.com", { cwd: dir })

  const port = 3306 + Math.floor(Math.random() * 10000)
  const proc = spawn("dolt", ["sql-server", "--port", String(port), "--host", "127.0.0.1", "--data-dir", dir], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, DOLT_ROOT: dir },
  })

  // Wait for server to be ready
  const conn = await waitForMysql(port, 30_000)

  return {
    dir,
    host: "127.0.0.1",
    port,
    conn,
    process: proc,
    cleanup: async () => {
      try { await conn.end() } catch { /* ignore */ }
      try { proc.kill("SIGTERM") } catch { /* ignore */ }
      try { await rm(dir, { recursive: true, force: true }) } catch { /* ignore */ }
    },
  }
}

async function waitForMysql(port: number, timeoutMs: number): Promise<mysql.Connection> {
  const deadline = Date.now() + timeoutMs
  for (let attempt = 1; ; attempt++) {
    try {
      const conn = await mysql.createConnection({
        host: "127.0.0.1",
        port,
        user: "root",
      })
      // Create database if needed
      await conn.query("CREATE DATABASE IF NOT EXISTS dolt_repro")
      await conn.query("USE dolt_repro")
      return conn
    } catch {
      if (Date.now() >= deadline) {
        throw new Error(`Dolt sql-server not ready after ${timeoutMs}ms`)
      }
      await sleep(Math.min(100 * attempt, 1000))
    }
  }
}

function exec(cmd: string, opts: { cwd: string }): Promise<string> {
  return new Promise((resolve, reject) => {
    const parts = cmd.split(" ")
    const child = spawn(parts[0]!, parts.slice(1), {
      cwd: opts.cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env },
    })
    let stdout = ""
    let stderr = ""
    child.stdout?.on("data", (d: Buffer) => { stdout += d.toString() })
    child.stderr?.on("data", (d: Buffer) => { stderr += d.toString() })
    child.on("close", (code) => {
      if (code === 0) resolve(stdout)
      else reject(new Error(`dolt exited ${code}: ${stderr}`))
    })
    child.on("error", reject)
  })
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}
