import { randomUUID } from "node:crypto"
import { accessSync, constants, mkdirSync } from "node:fs"
import { link, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { List, Option, Try } from "functype"

import { CLEANUP_INTERVAL_MS, expiresAtFor, type TokenStore } from "../../../oauth/stores/types.js"
import type { Logger } from "../../../types/server.js"
import { background } from "../background.js"

/** `logger` reports files that cannot be read. Defaults to `console`. */
export type DiskStoreOptions = {
  cleanupIntervalMs?: number
  directory: string
  fileExtension?: string
  logger?: Pick<Logger, "error">
}

/** What each file holds: the value, and when it expires in epoch milliseconds. */
type FileEntry = { expiresAt: number; value: unknown }

const errorCode = (error: unknown): Option<unknown> =>
  typeof error === "object" && error !== null && "code" in error ? Option(error.code) : Option.none()

const isNotFound = (error: unknown): boolean => errorCode(error).exists((code) => code === "ENOENT")

const isTaken = (error: unknown): boolean => errorCode(error).exists((code) => code === "EEXIST")

const parseFileEntry = (text: string): Option<FileEntry> =>
  Try(() => JSON.parse(text) as unknown)
    .toOption()
    .filter(
      (entry) =>
        typeof entry === "object" && entry !== null && typeof (entry as { expiresAt?: unknown }).expiresAt === "number",
    )
    .map((entry) => entry as FileEntry)

const isCurrent = (entry: FileEntry): boolean => entry.expiresAt >= Date.now()

/**
 * A store with one JSON file per key in `directory`. The layout is FastMCP's DiskStore's, so
 * a directory either one wrote, the other reads:
 *
 * - The file name is the key with every character outside `[A-Za-z0-9_-]` replaced by `_`,
 *   so a key cannot reach outside the directory.
 * - The file holds `{ "expiresAt": <epoch ms>, "value": <value> }`, with
 *   `Number.MAX_SAFE_INTEGER` for no expiry.
 *
 * The directory is created owner-only (0700) when the store is, and an error is logged then if it
 * can't be written. Files are created owner-only (0600). A save writes a
 * temporary file and renames it into place, so a reader sees the old value or the new one,
 * never a partial file. `take` first moves the file to a private name; the rename either
 * happens or fails, so of several processes reading the same key, one gets the value. `add` hard-links
 * a finished file into place, which fails when the name is taken. A few network file systems have no
 * hard links; there `add` rejects.
 */
export const createDiskStore = (options: DiskStoreOptions): TokenStore => {
  const { directory } = options
  const extension = options.fileExtension ?? ".json"
  const logger = options.logger ?? console
  const fileFor = (key: string): string => join(directory, `${key.replace(/[^a-zA-Z0-9_-]/g, "_")}${extension}`)

  const ensureDirectory = async (): Promise<void> =>
    (await Try.fromPromise(stat(directory))).fold(
      async (error) => {
        if (!isNotFound(error)) return Promise.reject(error)
        await mkdir(directory, { mode: 0o700, recursive: true })
      },
      (found) =>
        found.isDirectory()
          ? Promise.resolve()
          : Promise.reject(new Error(`${directory} exists and is not a directory`)),
    )
  // Created up front so the first read does not race the first write; a failure resurfaces on save.
  const ready = ensureDirectory().catch(() => {})

  // Checked now, so a server whose store can't be written says so at startup, not on every registration.
  Try(() => {
    mkdirSync(directory, { mode: 0o700, recursive: true })
    accessSync(directory, constants.W_OK)
  }).fold(
    (error) =>
      logger.error(
        `[somamcp/oauth] the token store directory ${directory} is not writable: client registration and sign-in will fail.`,
        error,
      ),
    () => undefined,
  )

  /** A file's entry. A file that exists but does not parse reads as missing, and is reported. */
  const readEntry = async (key: string, file: string): Promise<Option<FileEntry>> => {
    const text = await Try.fromPromise(readFile(file, "utf-8"))
    return text.fold(
      (error) => {
        if (!isNotFound(error)) logger.error(`[somamcp/oauth] could not read ${key}:`, error)
        return Option.none<FileEntry>()
      },
      (content) => {
        const entry = parseFileEntry(content)
        if (entry.isNone()) logger.error(`[somamcp/oauth] ${key} is not a valid store entry`)
        return entry
      },
    )
  }

  /** Leaves an expired file to the sweep: by now the name may hold a newer one. */
  const get = async (key: string): Promise<unknown> => {
    await ready
    const file = fileFor(key)
    const entry = await readEntry(key, file)
    return entry
      .filter(isCurrent)
      .map((e) => e.value)
      .orUndefined()
  }

  const stage = (staging: string, value: unknown, ttl?: number): Promise<void> => {
    const entry: FileEntry = { expiresAt: expiresAtFor(ttl), value }
    return writeFile(staging, JSON.stringify(entry, null, 2), { encoding: "utf-8", mode: 0o600 })
  }

  const add = async (key: string, value: unknown, ttl?: number): Promise<boolean> => {
    await ensureDirectory()
    const file = fileFor(key)
    const staging = `${file}.${randomUUID()}.tmp`
    const linked = await Try.fromPromise(stage(staging, value, ttl).then(() => link(staging, file)))
    await rm(staging, { force: true })
    // An expired file still takes the name until the sweep: removing it here could remove a newer one.
    return linked.fold(
      (error) => (isTaken(error) ? Promise.resolve(false) : Promise.reject(error)),
      () => Promise.resolve(true),
    )
  }

  const save = async (key: string, value: unknown, ttl?: number): Promise<void> => {
    await ensureDirectory()
    const file = fileFor(key)
    const staging = `${file}.${randomUUID()}.tmp`
    const written = await Try.fromPromise(stage(staging, value, ttl).then(() => rename(staging, file)))
    await written.fold(
      async (error) => {
        await rm(staging, { force: true })
        return Promise.reject(error)
      },
      () => Promise.resolve(),
    )
  }

  const take = async (key: string): Promise<unknown> => {
    await ready
    const file = fileFor(key)
    const claim = `${file}.${randomUUID()}.claim${extension}`
    // Whoever renames the file first owns it; everyone else finds it gone.
    const claimed = await Try.fromPromise(rename(file, claim))
    if (claimed.isFailure()) return undefined
    const entry = await readEntry(key, claim)
    await rm(claim, { force: true })
    return entry
      .filter(isCurrent)
      .map((e) => e.value)
      .orUndefined()
  }

  /** Whether a file's entry has expired, or is not a valid entry at all. A file that can't be read is neither. */
  const isStale = async (file: string): Promise<boolean> =>
    (await Try.fromPromise(readFile(file, "utf-8")))
      .toOption()
      .exists((text) => !parseFileEntry(text).exists(isCurrent))

  /**
   * Removes a stale file. A save can put a new one under its name after the look, so it is moved to a private
   * name first, as `take` does, and looked at again. A new one goes back, unless a newer still has the name.
   */
  const sweep = async (name: string): Promise<void> => {
    const file = join(directory, name)
    if (!(await isStale(file))) return
    const claim = `${file}.${randomUUID()}.claim${extension}`
    if ((await Try.fromPromise(rename(file, claim))).isFailure()) return
    if (!(await isStale(claim))) {
      const returned = await Try.fromPromise(link(claim, file))
      // Without hard links, a rename is all there is.
      if (
        returned.fold(
          (error) => !isTaken(error),
          () => false,
        )
      )
        return rename(claim, file)
    }
    await rm(claim, { force: true })
  }

  const cleanup = async (): Promise<void> => {
    const names = await Try.fromPromise(ensureDirectory().then(() => readdir(directory)))
    await names.fold(
      (error) => {
        logger.error("[somamcp/oauth] store cleanup failed:", error)
        return Promise.resolve()
      },
      (all) =>
        List(all.filter((name) => name.endsWith(extension))).foldLeft(Promise.resolve())((previous, name) =>
          previous.then(() => inTurn(join(directory, name), () => sweep(name)).catch(() => {})),
        ),
    )
  }
  const stop = background(options.cleanupIntervalMs ?? CLEANUP_INTERVAL_MS, () => void cleanup())

  /**
   * This store's calls on one file, one after another: while the sweep has a file aside, a read would miss it and
   * a delete would leave it to come back. Other processes' calls can still meet that moment.
   */
  const turns = new Map<string, Promise<unknown>>()
  const inTurn = <R>(file: string, work: () => Promise<R>): Promise<R> => {
    const turn = (turns.get(file) ?? Promise.resolve()).then(work)
    const settled = turn
      .catch(() => {})
      .then(() => {
        if (turns.get(file) === settled) turns.delete(file)
      })
    turns.set(file, settled)
    return turn
  }

  return {
    add: (key, value, ttl) => inTurn(fileFor(key), () => add(key, value, ttl)),
    cleanup,
    close: stop,
    // A failed delete only leaves an entry behind until it expires.
    delete: (key) => inTurn(fileFor(key), () => rm(fileFor(key), { force: true })).catch(() => {}),
    get: (key) => inTurn(fileFor(key), () => get(key)),
    save: (key, value, ttl) => inTurn(fileFor(key), () => save(key, value, ttl)),
    take: (key) => inTurn(fileFor(key), () => take(key)),
  }
}
