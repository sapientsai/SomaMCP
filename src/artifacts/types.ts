import type { Context as HonoContext } from "hono"

import type { PageGuard } from "../pages/access.js"

type ArtifactCommon = {
  /**
   * `true` runs the server's `authenticate`, which reads a bearer token, as on `/mcp`.
   * A `PageGuard` from `createPageAccess` lets a browser in with a page link's cookie instead;
   * the artifact's path must sit under the guard's.
   */
  protected?: boolean | PageGuard
}

export type StaticArtifact = ArtifactCommon & {
  contentType: string
  content: string
  path: string
  type: "static"
}

export type DynamicArtifact = ArtifactCommon & {
  handler: (c: HonoContext) => Response | Promise<Response>
  path: string
  type: "dynamic"
}

export type DirectoryArtifact = ArtifactCommon & {
  directory: string
  path: string
  type: "directory"
}

export type ArtifactConfig = DirectoryArtifact | DynamicArtifact | StaticArtifact

export type ArtifactAuthenticate = (request: Request) => Promise<unknown>
