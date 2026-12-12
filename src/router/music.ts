import { Router } from "express"
import type { Request } from "express"
import { HttpError } from "../errors.js"
import { MusicService, musicService } from "../services/music.js"
import type { MusicMetaUpdateInput, MusicUploadInput } from "../services/music.js"

function readQueryString(req: Request, key: string): string | undefined {
    const value = req.query[key]
    return typeof value === "string" ? value : undefined
}

function parseRequiredNumber(raw: string | undefined, field: string): number {
    if (raw === undefined || raw.trim() === "") {
        throw new HttpError(400, `Query parameter '${field}' is required`)
    }
    const num = Number(raw)
    if (!Number.isFinite(num) || num < 0) {
        throw new HttpError(400, `Query parameter '${field}' must be a non-negative number`)
    }
    return num
}

function parseUploadMeta(req: Request): MusicUploadInput {
    const hash = readQueryString(req, "hash")
    if (!hash) {
        throw new HttpError(400, "Query parameter 'hash' is required")
    }

    const ext = readQueryString(req, "ext")
    if (!ext) {
        throw new HttpError(400, "Query parameter 'ext' is required")
    }

    const title = readQueryString(req, "title")
    if (!title || !title.trim()) {
        throw new HttpError(400, "Query parameter 'title' is required")
    }

    const duration = parseRequiredNumber(readQueryString(req, "duration"), "duration")
    const bitrate = parseRequiredNumber(readQueryString(req, "bitrate"), "bitrate")

    const info: MusicUploadInput = {
        hash,
        ext,
        title,
        duration,
        bitrate,
    }

    const artist = readQueryString(req, "artist")
    const album = readQueryString(req, "album")

    if (artist !== undefined) info.artist = artist
    if (album !== undefined) info.album = album

    return info
}

function parseUpdateBody(body: unknown): MusicMetaUpdateInput {
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
        throw new HttpError(400, "Request body must be a JSON object")
    }

    const record = body as Record<string, unknown>
    if ("hash" in record || "ext" in record) {
        throw new HttpError(400, "Fields 'hash' and 'ext' cannot be modified")
    }
    if ("cover" in record || "lrc" in record) {
        throw new HttpError(400, "Use dedicated cover/lyrics endpoints to update 'cover' and 'lrc'")
    }

    const patch: MusicMetaUpdateInput = {}
    if ("title" in record) patch.title = record.title as string
    if ("artist" in record) patch.artist = record.artist as string | null
    if ("album" in record) patch.album = record.album as string | null
    if ("duration" in record) patch.duration = record.duration as number
    if ("bitrate" in record) patch.bitrate = record.bitrate as number

    return patch
}

export function createMusicRouter(service: MusicService = musicService): Router {
    const router = Router()

    router.get("/", (_req, res) => {
        res.json(service.allMusic())
    })

    router.get("/:hash", (req, res) => {
        res.json(service.getMusic(req.params.hash))
    })

    router.post("/", async (req, res) => {
        const meta = parseUploadMeta(req)
        const created = await service.uploadMusic(req, meta)
        res.status(201).json(created)
    })

    router.patch("/:hash", (req, res) => {
        const patch = parseUpdateBody(req.body)
        const updated = service.updateMusic(req.params.hash, patch)
        res.json(updated)
    })

    router.put("/:hash/cover", async (req, res) => {
        const ext = readQueryString(req, "ext")
        if (!ext) {
            throw new HttpError(400, "Query parameter 'ext' is required")
        }
        const updated = await service.uploadCover(req.params.hash, req, ext)
        res.json(updated)
    })

    router.delete("/:hash/cover", async (req, res) => {
        const updated = await service.removeCover(req.params.hash)
        res.json(updated)
    })

    router.put("/:hash/lyrics", async (req, res) => {
        const ext = readQueryString(req, "ext") ?? "lrc"
        const updated = await service.uploadLyrics(req.params.hash, req, ext)
        res.json(updated)
    })

    router.delete("/:hash/lyrics", async (req, res) => {
        const updated = await service.removeLyrics(req.params.hash)
        res.json(updated)
    })

    router.delete("/:hash", async (req, res) => {
        const hash = await service.removeMusic(req.params.hash)
        res.json({ deleted: true, hash })
    })

    return router
}

export const musicRouter = createMusicRouter()
