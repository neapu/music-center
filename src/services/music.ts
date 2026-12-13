import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { Transform } from "node:stream"
import type { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { env } from "../config/env.js"
import { HttpError } from "../errors.js"
import { DbService, dbService } from "./db.js"
import type { MusicInfo, MusicUpdateInput } from "./db.js"
import { SyncEventBus, syncEventBus } from "./sync-events.js"

const SHA256_RE = /^[a-f0-9]{64}$/i
const EXT_RE = /^[a-z0-9]{1,16}$/i

export type MusicUploadInput = Omit<MusicInfo, "cover" | "lrc">
export type MusicMetaUpdateInput = Omit<MusicUpdateInput, "cover" | "lrc">

export function normalizeHash(raw: string): string {
    const hash = raw.trim().toLowerCase()
    if (!SHA256_RE.test(hash)) {
        throw new HttpError(400, "Invalid SHA-256 hash")
    }
    return hash
}

export function normalizeExt(raw: string): string {
    const ext = raw.trim().replace(/^\.+/, "").toLowerCase()
    if (!EXT_RE.test(ext)) {
        throw new HttpError(400, "Invalid file extension")
    }
    return ext
}

async function unlinkIfExists(filePath: string): Promise<void> {
    try {
        await fs.promises.unlink(filePath)
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
            throw err
        }
    }
}

export class MusicService {
    private readonly musicDir: string
    private readonly coverDir: string
    private readonly lyricsDir: string
    private readonly db: DbService
    private readonly syncEvents: SyncEventBus

    constructor(
        storagePath: string = env.storagePath,
        db: DbService = dbService,
        syncEvents: SyncEventBus = syncEventBus
    ) {
        this.musicDir = path.join(storagePath, "music")
        this.coverDir = path.join(storagePath, "cover")
        this.lyricsDir = path.join(storagePath, "lyrics")
        this.db = db
        this.syncEvents = syncEvents
        fs.mkdirSync(this.musicDir, { recursive: true })
        fs.mkdirSync(this.coverDir, { recursive: true })
        fs.mkdirSync(this.lyricsDir, { recursive: true })
    }

    private notifyAffectedPlaylists(playlistIds: string[]): void {
        for (const id of playlistIds) {
            const detail = this.db.getPlaylist(id)
            if (detail) {
                this.syncEvents.emitPlaylistUpdated(detail)
            }
        }
    }

    getFilePath(hash: string, ext: string): string {
        return path.join(this.musicDir, `${hash}.${ext}`)
    }

    getCoverPath(fileName: string): string {
        return path.join(this.coverDir, fileName)
    }

    getLyricsPath(fileName: string): string {
        return path.join(this.lyricsDir, fileName)
    }

    allMusic(): MusicInfo[] {
        return this.db.allMusic()
    }

    getMusic(rawHash: string): MusicInfo {
        const hash = normalizeHash(rawHash)
        const music = this.db.getMusic(hash)
        if (!music) {
            throw new HttpError(404, "Music not found")
        }
        return music
    }

    async uploadMusic(stream: Readable, info: MusicUploadInput): Promise<MusicInfo> {
        const hash = normalizeHash(info.hash)
        const ext = normalizeExt(info.ext)
        const title = info.title.trim()
        if (!title) {
            throw new HttpError(400, "Title is required")
        }
        if (!Number.isFinite(info.duration) || info.duration < 0) {
            throw new HttpError(400, "Duration must be a non-negative finite number")
        }
        if (!Number.isFinite(info.bitrate) || info.bitrate < 0) {
            throw new HttpError(400, "Bitrate must be a non-negative finite number")
        }

        const normalized: MusicInfo = {
            hash,
            ext,
            title,
            duration: info.duration,
            bitrate: info.bitrate,
        }
        if (info.artist !== undefined) normalized.artist = info.artist
        if (info.album !== undefined) normalized.album = info.album

        if (this.db.getMusic(hash)) {
            throw new HttpError(409, "Music already exists")
        }

        const tmpPath = path.join(this.musicDir, `.tmp-${hash}-${crypto.randomUUID()}`)
        const finalPath = this.getFilePath(hash, ext)
        const hasher = crypto.createHash("sha256")
        let bytesWritten = 0
        let renamed = false

        const hashTransform = new Transform({
            transform(chunk: Buffer, _encoding, callback) {
                hasher.update(chunk)
                bytesWritten += chunk.length
                callback(null, chunk)
            },
        })

        try {
            await pipeline(stream, hashTransform, fs.createWriteStream(tmpPath))

            if (bytesWritten === 0) {
                throw new HttpError(400, "Empty upload stream")
            }

            const actualHash = hasher.digest("hex")
            if (actualHash !== hash) {
                throw new HttpError(400, `SHA-256 hash mismatch: expected ${hash}, got ${actualHash}`)
            }

            await fs.promises.rename(tmpPath, finalPath)
            renamed = true

            const inserted = this.db.addMusic(normalized)
            if (!inserted) {
                throw new HttpError(409, "Music already exists")
            }

            this.syncEvents.emitMusicCreated(normalized)
            return normalized
        } catch (err) {
            if (!renamed) {
                await unlinkIfExists(tmpPath)
            } else if (!(err instanceof HttpError && err.statusCode === 409)) {
                await unlinkIfExists(finalPath)
            }
            throw err
        }
    }

    private async saveHashedAsset(stream: Readable, targetDir: string, ext: string): Promise<string> {
        const tmpPath = path.join(targetDir, `.tmp-${crypto.randomUUID()}`)
        const hasher = crypto.createHash("sha256")
        let bytesWritten = 0

        const hashTransform = new Transform({
            transform(chunk: Buffer, _encoding, callback) {
                hasher.update(chunk)
                bytesWritten += chunk.length
                callback(null, chunk)
            },
        })

        try {
            await pipeline(stream, hashTransform, fs.createWriteStream(tmpPath))

            if (bytesWritten === 0) {
                throw new HttpError(400, "Empty upload stream")
            }

            const fileName = `${hasher.digest("hex")}.${ext}`
            const finalPath = path.join(targetDir, fileName)

            if (fs.existsSync(finalPath)) {
                await unlinkIfExists(tmpPath)
            } else {
                await fs.promises.rename(tmpPath, finalPath)
            }

            return fileName
        } catch (err) {
            await unlinkIfExists(tmpPath)
            throw err
        }
    }

    async uploadCover(rawHash: string, stream: Readable, rawExt: string): Promise<MusicInfo> {
        const hash = normalizeHash(rawHash)
        const ext = normalizeExt(rawExt)
        const existing = this.db.getMusic(hash)
        if (!existing) {
            throw new HttpError(404, "Music not found")
        }

        const fileName = await this.saveHashedAsset(stream, this.coverDir, ext)
        const updated = this.db.updateMusic(hash, { cover: fileName })
        if (!updated) {
            if (this.db.countByCover(fileName) === 0) {
                await unlinkIfExists(this.getCoverPath(fileName))
            }
            throw new HttpError(404, "Music not found")
        }

        if (existing.cover && existing.cover !== fileName && this.db.countByCover(existing.cover) === 0) {
            await unlinkIfExists(this.getCoverPath(existing.cover))
        }

        this.syncEvents.emitMusicUpdated(updated)
        this.notifyAffectedPlaylists(this.db.listPlaylistIdsByMusicHash(hash))
        return updated
    }

    async removeCover(rawHash: string): Promise<MusicInfo> {
        const hash = normalizeHash(rawHash)
        const existing = this.db.getMusic(hash)
        if (!existing) {
            throw new HttpError(404, "Music not found")
        }

        const updated = this.db.updateMusic(hash, { cover: null })
        if (!updated) {
            throw new HttpError(404, "Music not found")
        }

        if (existing.cover && this.db.countByCover(existing.cover) === 0) {
            await unlinkIfExists(this.getCoverPath(existing.cover))
        }

        this.syncEvents.emitMusicUpdated(updated)
        this.notifyAffectedPlaylists(this.db.listPlaylistIdsByMusicHash(hash))
        return updated
    }

    async uploadLyrics(rawHash: string, stream: Readable, rawExt: string = "lrc"): Promise<MusicInfo> {
        const hash = normalizeHash(rawHash)
        const ext = normalizeExt(rawExt)
        const existing = this.db.getMusic(hash)
        if (!existing) {
            throw new HttpError(404, "Music not found")
        }

        const fileName = await this.saveHashedAsset(stream, this.lyricsDir, ext)
        const updated = this.db.updateMusic(hash, { lrc: fileName })
        if (!updated) {
            if (this.db.countByLrc(fileName) === 0) {
                await unlinkIfExists(this.getLyricsPath(fileName))
            }
            throw new HttpError(404, "Music not found")
        }

        if (existing.lrc && existing.lrc !== fileName && this.db.countByLrc(existing.lrc) === 0) {
            await unlinkIfExists(this.getLyricsPath(existing.lrc))
        }

        this.syncEvents.emitMusicUpdated(updated)
        return updated
    }

    async removeLyrics(rawHash: string): Promise<MusicInfo> {
        const hash = normalizeHash(rawHash)
        const existing = this.db.getMusic(hash)
        if (!existing) {
            throw new HttpError(404, "Music not found")
        }

        const updated = this.db.updateMusic(hash, { lrc: null })
        if (!updated) {
            throw new HttpError(404, "Music not found")
        }

        if (existing.lrc && this.db.countByLrc(existing.lrc) === 0) {
            await unlinkIfExists(this.getLyricsPath(existing.lrc))
        }

        this.syncEvents.emitMusicUpdated(updated)
        return updated
    }

    updateMusic(rawHash: string, patch: MusicMetaUpdateInput): MusicInfo {
        const hash = normalizeHash(rawHash)
        const cleaned: MusicUpdateInput = {}

        if (patch.title !== undefined) {
            if (typeof patch.title !== "string" || patch.title.trim().length === 0) {
                throw new HttpError(400, "Title must be a non-empty string")
            }
            cleaned.title = patch.title.trim()
        }
        if (patch.artist !== undefined) {
            if (patch.artist !== null && typeof patch.artist !== "string") {
                throw new HttpError(400, "Artist must be a string or null")
            }
            cleaned.artist = patch.artist
        }
        if (patch.album !== undefined) {
            if (patch.album !== null && typeof patch.album !== "string") {
                throw new HttpError(400, "Album must be a string or null")
            }
            cleaned.album = patch.album
        }
        if (patch.duration !== undefined) {
            if (typeof patch.duration !== "number" || !Number.isFinite(patch.duration) || patch.duration < 0) {
                throw new HttpError(400, "Duration must be a non-negative finite number")
            }
            cleaned.duration = patch.duration
        }
        if (patch.bitrate !== undefined) {
            if (typeof patch.bitrate !== "number" || !Number.isFinite(patch.bitrate) || patch.bitrate < 0) {
                throw new HttpError(400, "Bitrate must be a non-negative finite number")
            }
            cleaned.bitrate = patch.bitrate
        }

        const updated = this.db.updateMusic(hash, cleaned)
        if (!updated) {
            throw new HttpError(404, "Music not found")
        }
        this.syncEvents.emitMusicUpdated(updated)
        return updated
    }

    async removeMusic(rawHash: string): Promise<string> {
        const hash = normalizeHash(rawHash)
        const existing = this.db.getMusic(hash)
        if (!existing) {
            throw new HttpError(404, "Music not found")
        }

        const affectedPlaylistIds = this.db.listPlaylistIdsByMusicHash(hash)

        this.db.removeMusic(hash)
        await unlinkIfExists(this.getFilePath(existing.hash, existing.ext))

        if (existing.cover && this.db.countByCover(existing.cover) === 0) {
            await unlinkIfExists(this.getCoverPath(existing.cover))
        }
        if (existing.lrc && this.db.countByLrc(existing.lrc) === 0) {
            await unlinkIfExists(this.getLyricsPath(existing.lrc))
        }

        this.syncEvents.emitMusicDeleted(hash)
        this.notifyAffectedPlaylists(affectedPlaylistIds)
        return hash
    }
}

export const musicService = new MusicService()
