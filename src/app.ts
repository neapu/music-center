import express from "express"
import type { NextFunction, Request, Response } from "express"
import { HttpError } from "./errors.js"
import { apiRouter, createApiRouter } from "./router/index.js"
import type { ApiRouterDeps } from "./router/index.js"
import type { MusicService } from "./services/music.js"

export function createApp(serviceOrDeps?: MusicService | ApiRouterDeps) {
    const app = express()
    app.use(express.json())
    app.use("/api/v1", serviceOrDeps ? createApiRouter(serviceOrDeps) : apiRouter)

    app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
        if (err instanceof HttpError) {
            res.status(err.statusCode).json({ error: err.message })
            return
        }
        if (err instanceof SyntaxError && "status" in err && (err as { status?: number }).status === 400) {
            res.status(400).json({ error: "Invalid JSON body" })
            return
        }
        console.error(err)
        res.status(500).json({ error: "Internal server error" })
    })

    return app
}
