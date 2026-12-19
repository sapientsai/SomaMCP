// The Durable Object behind `createDurableObjectStore`: one SQLite table of records.
//
// A Durable Object runs one call at a time, and its SQL calls are synchronous, so `take` (one
// DELETE ... RETURNING) is atomic across every isolate of every Worker bound to it. Expiry is
// checked on every read; an alarm deletes expired rows so they don't pile up.
import { DurableObject } from "cloudflare:workers"
import { List, Option, type Wire } from "functype"

/** A row as SQLite returns it; `expires` is milliseconds since the epoch, or null for never. */
type Row = Wire<{ value: string; expires: number | null }>

/** What crosses the RPC boundary: structured-cloned, so plain values, not Options. */
type Json = Wire<string | undefined>

const SCHEMA = List.of(
  "CREATE TABLE IF NOT EXISTS records (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires INTEGER)",
  "CREATE INDEX IF NOT EXISTS records_expires ON records (expires) WHERE expires IS NOT NULL",
)

const live = (rows: ReadonlyArray<Row>, now: number): Json =>
  Option(rows[0])
    .filter((row) => row.expires === null || row.expires > now)
    .map((row) => row.value)
    .orUndefined()

/**
 * Holds the OAuth server's records. Export it from your Worker and bind it, backed by SQLite:
 *
 * ```toml
 * [[durable_objects.bindings]]
 * name = "OAUTH_STORE"
 * class_name = "OAuthStoreObject"
 *
 * [[migrations]]
 * tag = "v1"
 * new_sqlite_classes = ["OAuthStoreObject"]
 * ```
 */
export class OAuthStoreObject extends DurableObject {
  #ready = false

  #sql<T = unknown>(query: string, ...bindings: ReadonlyArray<Wire<string | number | null>>): ReadonlyArray<T> {
    if (!this.#ready) {
      SCHEMA.forEach((statement) => this.ctx.storage.sql.exec(statement))
      this.#ready = true
    }
    return this.ctx.storage.sql.exec(query, ...bindings).toArray() as ReadonlyArray<T>
  }

  /** The record's JSON, or undefined when it is missing or expired. */
  get(key: string): Json {
    return live(this.#sql<Row>("SELECT value, expires FROM records WHERE key = ?", key), Date.now())
  }

  /** Removes the record and returns its JSON, in one statement. */
  take(key: string): Json {
    return live(this.#sql<Row>("DELETE FROM records WHERE key = ? RETURNING value, expires", key), Date.now())
  }

  /** Saves `json` under `key`, expiring at `expires` (milliseconds since the epoch), or never when null. */
  async save(key: string, json: string, expires: Wire<number | null>): Promise<void> {
    // First, so a caller told that this failed finds nothing saved. An alarm with nothing to sweep does no harm.
    if (expires !== null) await this.#sweepBy(expires)
    this.#sql(
      "INSERT INTO records (key, value, expires) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, expires = excluded.expires",
      key,
      json,
      expires,
    )
  }

  /** Saves `json` under `key` unless a live record is there, and says whether it did. One step, like `take`. */
  async add(key: string, json: string, expires: Wire<number | null>): Promise<boolean> {
    // First, as in `save`: a key taken by an add that failed would refuse its caller's next try.
    if (expires !== null) await this.#sweepBy(expires)
    this.#sql("DELETE FROM records WHERE key = ? AND expires <= ?", key, Date.now())
    const added = this.#sql(
      "INSERT INTO records (key, value, expires) VALUES (?, ?, ?) ON CONFLICT (key) DO NOTHING RETURNING key",
      key,
      json,
      expires,
    )
    return added.length > 0
  }

  delete(key: string): void {
    this.#sql("DELETE FROM records WHERE key = ?", key)
  }

  /** Deletes expired records now, and schedules the next sweep. */
  async sweep(): Promise<void> {
    this.#sql("DELETE FROM records WHERE expires IS NOT NULL AND expires <= ?", Date.now())
    const next = Option(
      this.#sql<Wire<{ next: number | null }>>("SELECT MIN(expires) AS next FROM records WHERE expires IS NOT NULL")[0],
    ).flatMap((row) => Option(row.next))
    await next.fold(
      () => this.ctx.storage.deleteAlarm(),
      (time) => this.ctx.storage.setAlarm(time),
    )
  }

  async alarm(): Promise<void> {
    await this.sweep()
  }

  /** Brings the alarm forward to `expires` when it is set later, or not at all. */
  async #sweepBy(expires: number): Promise<void> {
    const scheduled = Option(await this.ctx.storage.getAlarm())
    if (!scheduled.exists((time) => time <= expires)) await this.ctx.storage.setAlarm(expires)
  }
}
