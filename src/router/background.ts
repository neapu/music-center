import { Router } from "express"
import type { Request } from "express"
import { HttpError } from "../errors.js"
import { BackgroundService, backgroundService } from "../services/background.js"

function readQueryString(req: Request, key: string): string | undefined {
    const value = req.query[key]
    return typeof value === "string" ? value : undefined
}

export function createBackgroundRouter(service: BackgroundService = backgroundService): Router {
    const router = Router()

    router.get("/", async (_req, res) => {
        const list = await service.listBackgrounds()
        res.json(list)
    })

    router.post("/", async (req, res) => {
        const ext = readQueryString(req, "ext")
        if (!ext) {
            throw new HttpError(400, "Query parameter 'ext' is required")
        }
        const { info, created } = await service.uploadBackground(req, ext)
        res.status(created ? 201 : 200).json(info)
    })

    return router
}

export const backgroundRouter = createBackgroundRouter()
