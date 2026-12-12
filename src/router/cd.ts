import { Router } from "express"
import { HttpError } from "../errors.js"
import { cdService } from "../services/cd.js"
import type { CdService } from "../services/cd.js"
import { playerService } from "../services/player.js"
import type { PlayerService } from "../services/player.js"

export function createCdRouter(
    cd: CdService = cdService,
    player: PlayerService = playerService
): Router {
    const router = Router()

    router.get("/", async (req, res, next) => {
        try {
            const device = typeof req.query.device === "string" && req.query.device.trim()
                ? req.query.device.trim()
                : undefined
            const refresh = req.query.refresh === "true" || req.query.refresh === "1"
            const status = await cd.getStatus(device, refresh)
            res.json(status)
        } catch (err) {
            next(err)
        }
    })

    router.post("/eject", async (req, res, next) => {
        try {
            const body = req.body as { device?: unknown } | undefined
            let device: string | undefined
            if (body && body.device !== undefined) {
                if (typeof body.device !== "string" || body.device.trim().length === 0) {
                    throw new HttpError(400, "device must be a non-empty string")
                }
                device = body.device.trim()
            } else if (typeof req.query.device === "string" && req.query.device.trim().length > 0) {
                device = req.query.device.trim()
            }

            const activeCdDevice = player.getActiveCdDevice()
            if (activeCdDevice && (!device || activeCdDevice === device)) {
                await player.stop()
            }

            const ejectedDevice = await cd.eject(device)
            res.json({ ejected: true, device: ejectedDevice })
        } catch (err) {
            next(err)
        }
    })

    return router
}

export const cdRouter = createCdRouter()
