import { Router } from "express"
import { backgroundRouter, createBackgroundRouter } from "./background.js"
import { cdRouter, createCdRouter } from "./cd.js"
import { healthRouter } from "./health.js"
import { createMusicRouter, musicRouter } from "./music.js"
import { router as sysRouter } from "./sys.js"
import type { BackgroundService } from "../services/background.js"
import type { CdService } from "../services/cd.js"
import type { MusicService } from "../services/music.js"
import type { PlayerService } from "../services/player.js"

export interface ApiRouterDeps {
    musicService?: MusicService
    cdService?: CdService
    playerService?: PlayerService
    backgroundService?: BackgroundService
}

export function createApiRouter(serviceOrDeps?: MusicService | ApiRouterDeps): Router {
    const deps: ApiRouterDeps =
        serviceOrDeps && "allMusic" in serviceOrDeps
            ? { musicService: serviceOrDeps }
            : (serviceOrDeps ?? {})

    const router = Router()
    router.use("/health", healthRouter)
    router.use("/sys", sysRouter)
    router.use("/music", deps.musicService ? createMusicRouter(deps.musicService) : musicRouter)
    router.use(
        "/background",
        deps.backgroundService ? createBackgroundRouter(deps.backgroundService) : backgroundRouter
    )
    router.use(
        "/cd",
        deps.cdService || deps.playerService
            ? createCdRouter(deps.cdService, deps.playerService)
            : cdRouter
    )
    return router
}

export const apiRouter = createApiRouter()
