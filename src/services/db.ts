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
    cover?: string
    trackCount: number
    metadataSource: string
    tracks: CdTrackRecord[]
}

export interface PlaylistSummary {
    id: string
    name: string
    description?: string
    trackCount: number
    cover?: string
    trackHashes: string[]
    createdAt: number
    updatedAt: number
}

export interface PlaylistDetail extends PlaylistSummary {
    tracks: MusicInfo[]
}

export interface PlaylistUpdateInput {
    name?: string
    description?: string | null
}

interface PlaylistRow {
    id: string
    name: string
    description: string | null
    created_at: number
    updated_at: number
}

interface PlaylistTrackSummaryRow {
    playlist_id: string
    music_hash: string
    cover: string | null
}

interface CdDiscRow {
    disc_id: string
    title: string | null
    artist: string | null
    cover: string | null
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
                cover TEXT,
                track_count INTEGER NOT NULL,
                metadata_source TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            )
        `)
        const cdDiscCols = this.db
            .prepare("PRAGMA table_info(cd_disc)")
            .all() as unknown as Array<{ name: string }>
        if (!cdDiscCols.some((c) => c.name === "cover")) {
            this.db.exec("ALTER TABLE cd_disc ADD COLUMN cover TEXT")
        }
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
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS playlist (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                description TEXT,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            )
        `)
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS playlist_track (
                playlist_id TEXT NOT NULL,
                music_hash TEXT NOT NULL,
                position INTEGER NOT NULL,
                added_at INTEGER NOT NULL,
                PRIMARY KEY (playlist_id, music_hash),
                FOREIGN KEY (playlist_id) REFERENCES playlist(id) ON DELETE CASCADE,
                FOREIGN KEY (music_hash) REFERENCES music(hash) ON DELETE CASCADE
            )
        `)
        this.db.exec(`
            CREATE INDEX IF NOT EXISTS idx_playlist_track_order
            ON playlist_track (playlist_id, position ASC, added_at ASC)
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
        const musicRow = this.db
            .prepare("SELECT COUNT(*) AS cnt FROM music WHERE cover = ?")
            .get(cover) as unknown as { cnt: number } | undefined
        const cdRow = this.db
            .prepare("SELECT COUNT(*) AS cnt FROM cd_disc WHERE cover = ?")
            .get(cover) as unknown as { cnt: number } | undefined
        return Number(musicRow?.cnt ?? 0) + Number(cdRow?.cnt ?? 0)
    }

    countByLrc(lrc: string): number {
        const stmt = this.db.prepare("SELECT COUNT(*) AS cnt FROM music WHERE lrc = ?")
        const row = stmt.get(lrc) as unknown as { cnt: number } | undefined
        return Number(row?.cnt ?? 0)
    }

    getCdDisc(discId: string): CdDiscRecord | null {
        const discStmt = this.db.prepare(`
            SELECT disc_id, title, artist, cover, track_count, metadata_source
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
        if (discRow.cover !== null) record.cover = discRow.cover
        return record
    }

    saveCdDisc(disc: CdDiscRecord): void {
        const now = Date.now()
        this.db.exec("BEGIN")
        try {
            const upsertDisc = this.db.prepare(`
                INSERT INTO cd_disc (disc_id, title, artist, cover, track_count, metadata_source, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(disc_id) DO UPDATE SET
                    title = excluded.title,
                    artist = excluded.artist,
                    cover = excluded.cover,
                    track_count = excluded.track_count,
                    metadata_source = excluded.metadata_source,
                    updated_at = excluded.updated_at
            `)
            upsertDisc.run(
                disc.discId,
                disc.title ?? null,
                disc.artist ?? null,
                disc.cover ?? null,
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

    listPlaylists(): PlaylistSummary[] {
        const playlistRows = this.db
            .prepare(`
                SELECT id, name, description, created_at, updated_at
                FROM playlist
                ORDER BY updated_at DESC, created_at DESC, rowid DESC
            `)
            .all() as unknown as PlaylistRow[]

        if (playlistRows.length === 0) return []

        const trackRows = this.db
            .prepare(`
                SELECT pt.playlist_id, pt.music_hash, m.cover
                FROM playlist_track pt
                JOIN music m ON m.hash = pt.music_hash
                ORDER BY pt.playlist_id ASC, pt.position ASC, pt.added_at ASC
            `)
            .all() as unknown as PlaylistTrackSummaryRow[]

        const hashesByPlaylist = new Map<string, string[]>()
        const coverByPlaylist = new Map<string, string>()

        for (const row of trackRows) {
            let list = hashesByPlaylist.get(row.playlist_id)
            if (!list) {
                list = []
                hashesByPlaylist.set(row.playlist_id, list)
            }
            list.push(row.music_hash)
            if (row.cover && !coverByPlaylist.has(row.playlist_id)) {
                coverByPlaylist.set(row.playlist_id, row.cover)
            }
        }

        return playlistRows.map((row) => {
            const trackHashes = hashesByPlaylist.get(row.id) ?? []
            const summary: PlaylistSummary = {
                id: row.id,
                name: row.name,
                trackCount: trackHashes.length,
                trackHashes,
                createdAt: row.created_at,
                updatedAt: row.updated_at,
            }
            if (row.description !== null) summary.description = row.description
            const cover = coverByPlaylist.get(row.id)
            if (cover) summary.cover = cover
            return summary
        })
    }

    getPlaylist(id: string): PlaylistDetail | null {
        const row = this.db
            .prepare(`
                SELECT id, name, description, created_at, updated_at
                FROM playlist
                WHERE id = ?
            `)
            .get(id) as unknown as PlaylistRow | undefined

        if (!row) return null

        const trackRows = this.db
            .prepare(`
                SELECT m.hash, m.ext, m.title, m.artist, m.album, m.duration, m.bitrate, m.cover, m.lrc
                FROM playlist_track pt
                JOIN music m ON m.hash = pt.music_hash
                WHERE pt.playlist_id = ?
                ORDER BY pt.position ASC, pt.added_at ASC
            `)
            .all(id) as unknown as MusicRow[]

        const tracks = trackRows.map(rowToMusicInfo)
        const trackHashes = tracks.map((t) => t.hash)
        const firstCover = tracks.find((t) => t.cover)?.cover

        const detail: PlaylistDetail = {
            id: row.id,
            name: row.name,
            trackCount: tracks.length,
            trackHashes,
            tracks,
            createdAt: row.created_at,
            updatedAt: row.updated_at,
        }
        if (row.description !== null) detail.description = row.description
        if (firstCover) detail.cover = firstCover
        return detail
    }

    createPlaylist(id: string, name: string, description?: string): PlaylistDetail {
        const now = Date.now()
        this.db
            .prepare(`
                INSERT INTO playlist (id, name, description, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?)
            `)
            .run(id, name, description ?? null, now, now)

        return this.getPlaylist(id)!
    }

    updatePlaylist(id: string, patch: PlaylistUpdateInput): PlaylistDetail | null {
        const assignments: string[] = []
        const params: SQLInputValue[] = []

        if (patch.name !== undefined) {
            assignments.push("name = ?")
            params.push(patch.name)
        }
        if (patch.description !== undefined) {
            assignments.push("description = ?")
            params.push(patch.description)
        }

        if (assignments.length === 0) {
            return this.getPlaylist(id)
        }

        assignments.push("updated_at = ?")
        params.push(Date.now())
        params.push(id)

        const result = this.db
            .prepare(`UPDATE playlist SET ${assignments.join(", ")} WHERE id = ?`)
            .run(...params)
        if (Number(result.changes) === 0) return null
        return this.getPlaylist(id)
    }

    deletePlaylist(id: string): boolean {
        const result = this.db.prepare("DELETE FROM playlist WHERE id = ?").run(id)
        return Number(result.changes) > 0
    }

    addTracksToPlaylist(id: string, hashes: string[]): PlaylistDetail | null {
        const existing = this.db
            .prepare("SELECT id FROM playlist WHERE id = ?")
            .get(id) as unknown as { id: string } | undefined
        if (!existing) return null

        const now = Date.now()
        this.db.exec("BEGIN")
        try {
            const maxRow = this.db
                .prepare("SELECT COALESCE(MAX(position), -1) AS max_pos FROM playlist_track WHERE playlist_id = ?")
                .get(id) as unknown as { max_pos: number }
            let nextPos = Number(maxRow?.max_pos ?? -1) + 1

            const insertStmt = this.db.prepare(`
                INSERT OR IGNORE INTO playlist_track (playlist_id, music_hash, position, added_at)
                VALUES (?, ?, ?, ?)
            `)

            let addedAny = false
            for (const hash of hashes) {
                const res = insertStmt.run(id, hash, nextPos, now)
                if (Number(res.changes) > 0) {
                    nextPos++
                    addedAny = true
                }
            }

            if (addedAny) {
                this.db
                    .prepare("UPDATE playlist SET updated_at = ? WHERE id = ?")
                    .run(now, id)
            }

            this.db.exec("COMMIT")
        } catch (err) {
            this.db.exec("ROLLBACK")
            throw err
        }

        return this.getPlaylist(id)
    }

    removeTrackFromPlaylist(id: string, hash: string): PlaylistDetail | null {
        const existing = this.db
            .prepare("SELECT id FROM playlist WHERE id = ?")
            .get(id) as unknown as { id: string } | undefined
        if (!existing) return null

        const now = Date.now()
        this.db.exec("BEGIN")
        try {
            const res = this.db
                .prepare("DELETE FROM playlist_track WHERE playlist_id = ? AND music_hash = ?")
                .run(id, hash)
            if (Number(res.changes) > 0) {
                this.db
                    .prepare("UPDATE playlist SET updated_at = ? WHERE id = ?")
                    .run(now, id)
            }
            this.db.exec("COMMIT")
        } catch (err) {
            this.db.exec("ROLLBACK")
            throw err
        }

        return this.getPlaylist(id)
    }

    reorderPlaylistTracks(id: string, orderedHashes: string[]): PlaylistDetail | null {
        const existing = this.db
            .prepare("SELECT id FROM playlist WHERE id = ?")
            .get(id) as unknown as { id: string } | undefined
        if (!existing) return null

        const currentRows = this.db
            .prepare(`
                SELECT music_hash
                FROM playlist_track
                WHERE playlist_id = ?
                ORDER BY position ASC, added_at ASC
            `)
            .all(id) as unknown as Array<{ music_hash: string }>

        const currentSet = new Set(currentRows.map((r) => r.music_hash))
        const seen = new Set<string>()
        const finalOrder: string[] = []

        for (const h of orderedHashes) {
            if (currentSet.has(h) && !seen.has(h)) {
                seen.add(h)
                finalOrder.push(h)
            }
        }
        // Keep any remaining tracks not specified in orderedHashes at the end in their existing order
        for (const row of currentRows) {
            if (!seen.has(row.music_hash)) {
                seen.add(row.music_hash)
                finalOrder.push(row.music_hash)
            }
        }

        const now = Date.now()
        this.db.exec("BEGIN")
        try {
            const updatePos = this.db.prepare(`
                UPDATE playlist_track
                SET position = ?
                WHERE playlist_id = ? AND music_hash = ?
            `)
            finalOrder.forEach((hash, i) => {
                updatePos.run(i, id, hash)
            })
            this.db
                .prepare("UPDATE playlist SET updated_at = ? WHERE id = ?")
                .run(now, id)
            this.db.exec("COMMIT")
        } catch (err) {
            this.db.exec("ROLLBACK")
            throw err
        }

        return this.getPlaylist(id)
    }

    listPlaylistIdsByMusicHash(hash: string): string[] {
        const rows = this.db
            .prepare("SELECT DISTINCT playlist_id FROM playlist_track WHERE music_hash = ?")
            .all(hash) as unknown as Array<{ playlist_id: string }>
        return rows.map((r) => r.playlist_id)
    }

    close(): void {
        this.db.close()
    }
}

export const dbService = new DbService()
