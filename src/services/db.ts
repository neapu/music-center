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

export interface CdTrackRecord {
    trackNumber: number
    title: string
    artist?: string
    duration: number
}

export interface CdDiscRecord {
    discId: string
    title?: string
    artist?: string
    trackCount: number
    metadataSource: string
    tracks: CdTrackRecord[]
}

interface CdDiscRow {
    disc_id: string
    title: string | null
    artist: string | null
    track_count: number
    metadata_source: string
}

interface CdTrackRow {
    track_number: number
    title: string
    artist: string | null
    duration: number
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
        this.db.exec("PRAGMA busy_timeout = 5000;")
        this.db.exec("PRAGMA journal_mode = WAL;")
        this.db.exec("PRAGMA foreign_keys = ON;")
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
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS cd_disc (
                disc_id TEXT PRIMARY KEY,
                title TEXT,
                artist TEXT,
                track_count INTEGER NOT NULL,
                metadata_source TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            )
        `)
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS cd_track (
                disc_id TEXT NOT NULL,
                track_number INTEGER NOT NULL,
                title TEXT NOT NULL,
                artist TEXT,
                duration REAL NOT NULL,
                PRIMARY KEY (disc_id, track_number),
                FOREIGN KEY (disc_id) REFERENCES cd_disc(disc_id) ON DELETE CASCADE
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

    getCdDisc(discId: string): CdDiscRecord | null {
        const discStmt = this.db.prepare(`
            SELECT disc_id, title, artist, track_count, metadata_source
            FROM cd_disc
            WHERE disc_id = ?
        `)
        const discRow = discStmt.get(discId) as unknown as CdDiscRow | undefined
        if (!discRow) return null

        const trackStmt = this.db.prepare(`
            SELECT track_number, title, artist, duration
            FROM cd_track
            WHERE disc_id = ?
            ORDER BY track_number ASC
        `)
        const trackRows = trackStmt.all(discId) as unknown as CdTrackRow[]

        const record: CdDiscRecord = {
            discId: discRow.disc_id,
            trackCount: discRow.track_count,
            metadataSource: discRow.metadata_source,
            tracks: trackRows.map((tr) => {
                const track: CdTrackRecord = {
                    trackNumber: tr.track_number,
                    title: tr.title,
                    duration: tr.duration,
                }
                if (tr.artist !== null) track.artist = tr.artist
                return track
            }),
        }
        if (discRow.title !== null) record.title = discRow.title
        if (discRow.artist !== null) record.artist = discRow.artist
        return record
    }

    saveCdDisc(disc: CdDiscRecord): void {
        const now = Date.now()
        this.db.exec("BEGIN")
        try {
            const upsertDisc = this.db.prepare(`
                INSERT INTO cd_disc (disc_id, title, artist, track_count, metadata_source, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(disc_id) DO UPDATE SET
                    title = excluded.title,
                    artist = excluded.artist,
                    track_count = excluded.track_count,
                    metadata_source = excluded.metadata_source,
                    updated_at = excluded.updated_at
            `)
            upsertDisc.run(
                disc.discId,
                disc.title ?? null,
                disc.artist ?? null,
                disc.trackCount,
                disc.metadataSource,
                now,
                now
            )

            this.db.prepare("DELETE FROM cd_track WHERE disc_id = ?").run(disc.discId)
            const insertTrack = this.db.prepare(`
                INSERT INTO cd_track (disc_id, track_number, title, artist, duration)
                VALUES (?, ?, ?, ?, ?)
            `)
            for (const tr of disc.tracks) {
                insertTrack.run(
                    disc.discId,
                    tr.trackNumber,
                    tr.title,
                    tr.artist ?? null,
                    tr.duration
                )
            }

            this.db.exec("COMMIT")
        } catch (err) {
            this.db.exec("ROLLBACK")
            throw err
        }
    }

    deleteCdDisc(discId: string): boolean {
        const result = this.db.prepare("DELETE FROM cd_disc WHERE disc_id = ?").run(discId)
        return Number(result.changes) > 0
    }

    close(): void {
        this.db.close()
    }
}

export const dbService = new DbService()
