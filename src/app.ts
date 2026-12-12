import fs from "node:fs"
import path from "node:path"
import express from "express"
import type { NextFunction, Request, Response } from "express"
import { env } from "./config/env.js"
import { HttpError } from "./errors.js"
import { apiRouter, createApiRouter } from "./router/index.js"
import type { ApiRouterDeps } from "./router/index.js"
import type { MusicService } from "./services/music.js"

function resolveDeps(serviceOrDeps?: MusicService | ApiRouterDeps): ApiRouterDeps {
    if (!serviceOrDeps) return {}
    if ("allMusic" in serviceOrDeps) return { musicService: serviceOrDeps }
    return serviceOrDeps
}

export function createApp(serviceOrDeps?: MusicService | ApiRouterDeps) {
    const deps = resolveDeps(serviceOrDeps)
    const storagePath = deps.storagePath ?? env.storagePath
    const clientDistPath = deps.clientDistPath === undefined ? env.clientDistPath : deps.clientDistPath

    const app = express()
    app.use(express.json())
    app.use("/api/v1", serviceOrDeps ? createApiRouter(serviceOrDeps) : apiRouter)

    const staticOpts = { maxAge: "30d", immutable: true, fallthrough: false } as const
    app.use("/static/cover", express.static(path.join(storagePath, "cover"), staticOpts))
    app.use(
        "/static/lyrics",
        express.static(path.join(storagePath, "lyrics"), {
            ...staticOpts,
            setHeaders(res) {
                res.setHeader("Content-Type", "text/plain; charset=utf-8")
            },
        })
    )
    app.use("/static/background", express.static(path.join(storagePath, "background"), staticOpts))

    if (clientDistPath) {
        const indexHtmlPath = path.join(clientDistPath, "index.html")
        if (fs.existsSync(indexHtmlPath)) {
            const assetsDir = path.join(clientDistPath, "assets")
            if (fs.existsSync(assetsDir)) {
                app.use(
                    "/assets",
                    express.static(assetsDir, {
                        maxAge: "365d",
                        immutable: true,
                    })
                )
            }
            app.use(
                express.static(clientDistPath, {
                    setHeaders(res, filePath) {
                        if (path.basename(filePath) === "index.html") {
                            res.setHeader("Cache-Control", "no-cache")
                        }
                    },
                })
            )
            app.get(/^(?!\/(?:api|static|ws)(?:\/|$)).*/, (_req, res) => {
                res.setHeader("Cache-Control", "no-cache")
                res.sendFile(indexHtmlPath)
            })
        }
    }

    app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
        if (err instanceof HttpError) {
            res.status(err.statusCode).json({ error: err.message })
            return
        }
        if (err instanceof SyntaxError && "status" in err && (err as { status?: number }).status === 400) {
            res.status(400).json({ error: "Invalid JSON body" })
            return
        }
        if (typeof err === "object" && err !== null && "status" in err && (err as { status?: number }).status === 404) {
            res.status(404).json({ error: "Not found" })
            return
        }
        console.error(err)
        res.status(500).json({ error: "Internal server error" })
    })

    return app
}
