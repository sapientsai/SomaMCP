// The part of `cloudflare:workers` somamcp uses, so its build needs no Workers type package.
// A Worker project has the full types, from `wrangler types` or @cloudflare/workers-types.
// Nothing public names these types: the emitted declarations only import `DurableObject`.
declare module "cloudflare:workers" {
  type SqlValue = ArrayBuffer | string | number | null

  type SqlCursor<T> = { toArray(): ReadonlyArray<T> }

  type DurableObjectState = {
    readonly storage: {
      readonly sql: { exec<T extends Record<string, SqlValue>>(query: string, ...bindings: SqlValue[]): SqlCursor<T> }
      // eslint-disable-next-line functype/prefer-option -- Cloudflare's own signature, declared as it is
      getAlarm(): Promise<number | null>
      setAlarm(scheduledTime: number): Promise<void>
      deleteAlarm(): Promise<void>
    }
  }

  /** The Worker's bindings, readable at module scope. */
  export const env: Record<string, unknown>

  export abstract class DurableObject<Env = unknown> {
    protected ctx: DurableObjectState
    protected env: Env
    constructor(ctx: DurableObjectState, env: Env)
  }
}
