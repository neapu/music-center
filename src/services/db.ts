import fs from "node:fs"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import type { SQLInputValue } from "node:sqlite"
import { env } from "../config/env.js"

export interface MusicInfo {
    hash: string
    ext: string
    title: string
    artist?: string
    album?: string
    duration: number
    bitrate: number
    cover?: string
    lrc?: string
}

export interface MusicUpdateInput {
    title?: string
    artist?: string | null
    album?: string | null
    duration?: number
    bitrate?: number
    cover?: string | null
    lrc?: string | null
}

interface MusicRow {
    hash: string
    ext: string
    title: string
    artist: string | null
    album: string | null
    duration: number
    bitrate: number
    cover: string | null
    lrc: string | null
}

function rowToMusicInfo(row: MusicRow): MusicInfo {
    const info: MusicInfo = {
        hash: row.hash,
        ext: row.ext,
        title: row.title,
        duration: row.duration,
        bitrate: row.bitrate,
    }
    if (row.artist !== null) info.artist = row.artist
    if (row.album !== null) info.album = row.album
    if (row.cover !== null) info.cover = row.cover
    if (row.lrc !== null) info.lrc = row.lrc
    return info
}

export class DbService {
    private readonly db: DatabaseSync

    constructor(dbPath: string = path.join(env.storagePath, "music.db")) {
        fs.mkdirSync(path.dirname(dbPath), { recursive: true })
        this.db = new DatabaseSync(dbPath)
        this.db.exec("PRAGMA journal_mode = WAL;")
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS music (
                hash TEXT PRIMARY KEY,
                ext TEXT NOT NULL,
                title TEXT NOT NULL,
                artist TEXT,
                album TEXT,
                duration REAL NOT NULL,
                bitrate INTEGER NOT NULL,
                cover TEXT,
                lrc TEXT,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            )
        `)
    }

    allMusic(): MusicInfo[] {
        const stmt = this.db.prepare(`
            SELECT hash, ext, title, artist, album, duration, bitrate, cover, lrc
            FROM music
            ORDER BY created_at DESC, rowid DESC
        `)
        const rows = stmt.all() as unknown as MusicRow[]
        return rows.map(rowToMusicInfo)
    }

    addMusic(info: MusicInfo): boolean {
        const now = Date.now()
        const stmt = this.db.prepare(`
            INSERT INTO music (
                hash, ext, title, artist, album, duration, bitrate, cover, lrc, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        try {
            stmt.run(
                info.hash,
                info.ext,
                info.title,
                info.artist ?? null,
                info.album ?? null,
                info.duration,
                info.bitrate,
                info.cover ?? null,
                info.lrc ?? null,
                now,
                now
            )
            return true
        } catch (err) {
            if (err instanceof Error && err.message.includes("UNIQUE constraint failed")) {
                return false
            }
            throw err
        }
    }

    removeMusic(hash: string): boolean {
        const stmt = this.db.prepare("DELETE FROM music WHERE hash = ?")
        const result = stmt.run(hash)
        return Number(result.changes) > 0
    }

    updateMusic(hash: string, patch: MusicUpdateInput): MusicInfo | null {
        const assignments: string[] = []
        const params: SQLInputValue[] = []

        const setField = (column: string, value: SQLInputValue) => {
            assignments.push(`${column} = ?`)
            params.push(value)
        }

        if (patch.title !== undefined) setField("title", patch.title)
        if (patch.artist !== undefined) setField("artist", patch.artist)
        if (patch.album !== undefined) setField("album", patch.album)
        if (patch.duration !== undefined) setField("duration", patch.duration)
        if (patch.bitrate !== undefined) setField("bitrate", patch.bitrate)
        if (patch.cover !== undefined) setField("cover", patch.cover)
        if (patch.lrc !== undefined) setField("lrc", patch.lrc)

        if (assignments.length === 0) {
            return this.getMusic(hash)
        }

        setField("updated_at", Date.now())
        params.push(hash)

        const stmt = this.db.prepare(`
            UPDATE music
            SET ${assignments.join(", ")}
            WHERE hash = ?
        `)
        const result = stmt.run(...params)
        if (Number(result.changes) === 0) {
            return null
        }
        return this.getMusic(hash)
    }

    getMusic(hash: string): MusicInfo | null {
        const stmt = this.db.prepare(`
            SELECT hash, ext, title, artist, album, duration, bitrate, cover, lrc
            FROM music
            WHERE hash = ?
        `)
        const row = stmt.get(hash) as unknown as MusicRow | undefined
        return row ? rowToMusicInfo(row) : null
    }

    countByCover(cover: string): number {
        const stmt = this.db.prepare("SELECT COUNT(*) AS cnt FROM music WHERE cover = ?")
        const row = stmt.get(cover) as unknown as { cnt: number } | undefined
        return Number(row?.cnt ?? 0)
    }

    countByLrc(lrc: string): number {
        const stmt = this.db.prepare("SELECT COUNT(*) AS cnt FROM music WHERE lrc = ?")
        const row = stmt.get(lrc) as unknown as { cnt: number } | undefined
        return Number(row?.cnt ?? 0)
    }

    close(): void {
        this.db.close()
    }
}

export const dbService = new DbService()
