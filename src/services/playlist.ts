import crypto from "node:crypto"
import { HttpError } from "../errors.js"
import { DbService, dbService } from "./db.js"
import type {
    PlaylistDetail,
    PlaylistSummary,
    PlaylistUpdateInput,
} from "./db.js"
import { normalizeHash } from "./music.js"
import { SyncEventBus, syncEventBus } from "./sync-events.js"

function validatePlaylistId(raw: string): string {
    const id = raw.trim()
    if (!id || id.length > 128) {
        throw new HttpError(400, "Invalid playlist id")
    }
    return id
}

function validatePlaylistName(raw: unknown): string {
    if (typeof raw !== "string") {
        throw new HttpError(400, "Field 'name' must be a non-empty string")
    }
    const name = raw.trim()
    if (!name || name.length > 100) {
        throw new HttpError(400, "Field 'name' must be 1 to 100 characters")
    }
    return name
}

function normalizeDescription(raw: unknown): string | null | undefined {
    if (raw === undefined) return undefined
    if (raw === null) return null
    if (typeof raw !== "string") {
        throw new HttpError(400, "Field 'description' must be a string or null")
    }
    const trimmed = raw.trim()
    if (trimmed.length > 500) {
        throw new HttpError(400, "Field 'description' must be at most 500 characters")
    }
    return trimmed.length > 0 ? trimmed : null
}

export class PlaylistService {
    private readonly db: DbService
    private readonly syncEvents: SyncEventBus

    constructor(db: DbService = dbService, syncEvents: SyncEventBus = syncEventBus) {
        this.db = db
        this.syncEvents = syncEvents
    }

    listPlaylists(): PlaylistSummary[] {
        return this.db.listPlaylists()
    }

    getPlaylist(rawId: string): PlaylistDetail {
        const id = validatePlaylistId(rawId)
        const playlist = this.db.getPlaylist(id)
        if (!playlist) {
            throw new HttpError(404, `Playlist not found: ${id}`)
        }
        return playlist
    }

    createPlaylist(nameRaw: unknown, descriptionRaw?: unknown): PlaylistDetail {
        const name = validatePlaylistName(nameRaw)
        const description = normalizeDescription(descriptionRaw)
        const id = crypto.randomUUID()
        const created = this.db.createPlaylist(id, name, description ?? undefined)
        this.syncEvents.emitPlaylistCreated(created)
        return created
    }

    updatePlaylist(
        rawId: string,
        input: { name?: unknown; description?: unknown }
    ): PlaylistDetail {
        const id = validatePlaylistId(rawId)
        const patch: PlaylistUpdateInput = {}
        if (input.name !== undefined) {
            patch.name = validatePlaylistName(input.name)
        }
        if (input.description !== undefined) {
            patch.description = normalizeDescription(input.description)
        }

        const updated = this.db.updatePlaylist(id, patch)
        if (!updated) {
            throw new HttpError(404, `Playlist not found: ${id}`)
        }
        this.syncEvents.emitPlaylistUpdated(updated)
        return updated
    }

    deletePlaylist(rawId: string): string {
        const id = validatePlaylistId(rawId)
        const deleted = this.db.deletePlaylist(id)
        if (!deleted) {
            throw new HttpError(404, `Playlist not found: ${id}`)
        }
        this.syncEvents.emitPlaylistDeleted(id)
        return id
    }

    addTracks(rawId: string, rawHashes: unknown): PlaylistDetail {
        const id = validatePlaylistId(rawId)
        if (!Array.isArray(rawHashes) || rawHashes.length === 0) {
            throw new HttpError(400, "Field 'hashes' must be a non-empty array")
        }

        const normalized: string[] = []
        const seen = new Set<string>()
        for (const item of rawHashes) {
            if (typeof item !== "string") {
                throw new HttpError(400, "Each hash must be a string")
            }
            const hash = normalizeHash(item)
            if (!seen.has(hash)) {
                seen.add(hash)
                normalized.push(hash)
            }
        }

        const playlist = this.db.getPlaylist(id)
        if (!playlist) {
            throw new HttpError(404, `Playlist not found: ${id}`)
        }

        for (const hash of normalized) {
            if (!this.db.getMusic(hash)) {
                throw new HttpError(404, `Music not found: ${hash}`)
            }
        }

        const updated = this.db.addTracksToPlaylist(id, normalized)
        if (!updated) {
            throw new HttpError(404, `Playlist not found: ${id}`)
        }
        this.syncEvents.emitPlaylistUpdated(updated)
        return updated
    }

    removeTrack(rawId: string, rawHash: string): PlaylistDetail {
        const id = validatePlaylistId(rawId)
        const hash = normalizeHash(rawHash)
        const updated = this.db.removeTrackFromPlaylist(id, hash)
        if (!updated) {
            throw new HttpError(404, `Playlist not found: ${id}`)
        }
        this.syncEvents.emitPlaylistUpdated(updated)
        return updated
    }

    reorderTracks(rawId: string, rawHashes: unknown): PlaylistDetail {
        const id = validatePlaylistId(rawId)
        if (!Array.isArray(rawHashes)) {
            throw new HttpError(400, "Field 'hashes' must be an array")
        }

        const normalized: string[] = []
        for (const item of rawHashes) {
            if (typeof item !== "string") {
                throw new HttpError(400, "Each hash must be a string")
            }
            normalized.push(normalizeHash(item))
        }

        const updated = this.db.reorderPlaylistTracks(id, normalized)
        if (!updated) {
            throw new HttpError(404, `Playlist not found: ${id}`)
        }
        this.syncEvents.emitPlaylistUpdated(updated)
        return updated
    }
}

export const playlistService = new PlaylistService()
