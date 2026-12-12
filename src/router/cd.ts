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

            await player.resetCdSession(device)

            const ejectedDevice = await cd.eject(device)
            res.json({ ejected: true, device: ejectedDevice })
        } catch (err) {
            next(err)
        }
    })

    router.put("/metadata", async (req, res, next) => {
        try {
            if (typeof req.body !== "object" || req.body === null || Array.isArray(req.body)) {
                throw new HttpError(400, "Request body must be a JSON object")
            }
            const body = req.body as Record<string, unknown>
            let device: string | undefined
            if (body.device !== undefined) {
                if (typeof body.device !== "string" || !body.device.trim()) {
                    throw new HttpError(400, "device must be a non-empty string")
                }
                device = body.device.trim()
            }

            if (body.album !== undefined && body.album !== null && typeof body.album !== "string") {
                throw new HttpError(400, "album must be a string or null")
            }
            if (body.artist !== undefined && body.artist !== null && typeof body.artist !== "string") {
                throw new HttpError(400, "artist must be a string or null")
            }
            if (body.metadataSource !== undefined && typeof body.metadataSource !== "string") {
                throw new HttpError(400, "metadataSource must be a string")
            }
            if (!Array.isArray(body.tracks)) {
                throw new HttpError(400, "tracks must be an array")
            }

            const tracks = body.tracks.map((item) => {
                if (typeof item !== "object" || item === null || Array.isArray(item)) {
                    throw new HttpError(400, "Each track must be an object")
                }
                const rec = item as Record<string, unknown>
                if (typeof rec.track !== "number" || !Number.isInteger(rec.track) || rec.track < 1) {
                    throw new HttpError(400, "Each track must have a positive integer 'track'")
                }
                if (typeof rec.title !== "string" || !rec.title.trim()) {
                    throw new HttpError(400, "Each track must have a non-empty string 'title'")
                }
                if (rec.artist !== undefined && rec.artist !== null && typeof rec.artist !== "string") {
                    throw new HttpError(400, "Track 'artist' must be a string or null")
                }
                return {
                    track: rec.track,
                    title: rec.title,
                    artist: rec.artist as string | null | undefined,
                }
            })

            const status = await cd.saveDiscMetadata({
                device,
                album: body.album as string | null | undefined,
                artist: body.artist as string | null | undefined,
                metadataSource: body.metadataSource as string | undefined,
                tracks,
            })
            res.json(status)
        } catch (err) {
            next(err)
        }
    })

    router.put("/cover", async (req, res, next) => {
        try {
            const ext = typeof req.query.ext === "string" ? req.query.ext : undefined
            if (!ext) {
                throw new HttpError(400, "Query parameter 'ext' is required")
            }
            const device =
                typeof req.query.device === "string" && req.query.device.trim()
                    ? req.query.device.trim()
                    : undefined
            const status = await cd.uploadDiscCover(req, ext, device)
            res.json(status)
        } catch (err) {
            next(err)
        }
    })

    router.delete("/cover", async (req, res, next) => {
        try {
            const device =
                typeof req.query.device === "string" && req.query.device.trim()
                    ? req.query.device.trim()
                    : undefined
            const status = await cd.removeDiscCover(device)
            res.json(status)
        } catch (err) {
            next(err)
        }
    })

    return router
}

export const cdRouter = createCdRouter()
