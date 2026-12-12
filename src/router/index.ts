import { Router } from "express"
import { healthRouter } from "./health.js"
import { createMusicRouter, musicRouter } from "./music.js"
import { router as sysRouter } from "./sys.js"
import type { MusicService } from "../services/music.js"

export function createApiRouter(service?: MusicService): Router {
    const router = Router()
    router.use("/health", healthRouter)
    router.use("/sys", sysRouter)
    router.use("/music", service ? createMusicRouter(service) : musicRouter)
    return router
}

export const apiRouter = createApiRouter()
