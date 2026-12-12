import { Router } from "express"
import { HttpError } from "../errors.js"
import { PlaylistService, playlistService } from "../services/playlist.js"

function expectObjectBody(body: unknown): Record<string, unknown> {
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
        throw new HttpError(400, "Request body must be a JSON object")
    }
    return body as Record<string, unknown>
}

export function createPlaylistRouter(service: PlaylistService = playlistService): Router {
    const router = Router()

    router.get("/", (_req, res) => {
        res.json(service.listPlaylists())
    })

    router.get("/:id", (req, res) => {
        res.json(service.getPlaylist(req.params.id))
    })

    router.post("/", (req, res) => {
        const body = expectObjectBody(req.body)
        const created = service.createPlaylist(body.name, body.description)
        res.status(201).json(created)
    })

    router.patch("/:id", (req, res) => {
        const body = expectObjectBody(req.body)
        const updated = service.updatePlaylist(req.params.id, {
            name: body.name,
            description: body.description,
        })
        res.json(updated)
    })

    router.delete("/:id", (req, res) => {
        const id = service.deletePlaylist(req.params.id)
        res.json({ deleted: true, id })
    })

    router.post("/:id/tracks", (req, res) => {
        const body = expectObjectBody(req.body)
        const updated = service.addTracks(req.params.id, body.hashes)
        res.json(updated)
    })

    router.delete("/:id/tracks/:hash", (req, res) => {
        const updated = service.removeTrack(req.params.id, req.params.hash)
        res.json(updated)
    })

    router.put("/:id/tracks/order", (req, res) => {
        const body = expectObjectBody(req.body)
        const updated = service.reorderTracks(req.params.id, body.hashes)
        res.json(updated)
    })

    return router
}

export const playlistRouter = createPlaylistRouter()
