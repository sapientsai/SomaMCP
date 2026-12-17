// What the resource-server test uses of `cloudflare:workers`, beside what src/cloudflare/workers.d.ts declares.
declare module "cloudflare:workers" {
  export abstract class WorkerEntrypoint<Env = unknown> {
    protected env: Env
    constructor(ctx: unknown, env: Env)
  }
}
