import crypto from "node:crypto"
import { env } from "../config/env.js"

export interface CdToc {
    firstTrack: number
    lastTrack: number
    leadOutOffset: number
    trackOffsets: number[]
}

export interface OnlineCdTrackMetadata {
    trackNumber: number
    title: string
    artist?: string
    duration?: number
}

export interface OnlineCdMetadata {
    discId: string
    source: string
    album?: string
    artist?: string
    tracks: OnlineCdTrackMetadata[]
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

export interface CdMetadataProvider {
    readonly name: string
    lookup(toc: CdToc, discId: string, signal: AbortSignal): Promise<OnlineCdMetadata | null>
}

const CD_FRAMES_PER_SECOND = 75
const CD_PREGAP_FRAMES = 150

export function buildCdTocFromTrackStarts(trackStartTimes: number[], totalDuration: number): CdToc {
    const trackOffsets = trackStartTimes.map(
        (sec) => Math.max(0, Math.round(sec * CD_FRAMES_PER_SECOND)) + CD_PREGAP_FRAMES
    )
    const leadOutOffset =
        Math.max(0, Math.round(totalDuration * CD_FRAMES_PER_SECOND)) + CD_PREGAP_FRAMES

    return {
        firstTrack: 1,
        lastTrack: trackOffsets.length,
        leadOutOffset,
        trackOffsets,
    }
}

function hexPad(value: number, width: number): string {
    return (value >>> 0).toString(16).toUpperCase().padStart(width, "0")
}

export function computeMusicBrainzDiscId(toc: CdToc): string {
    let payload = hexPad(toc.firstTrack, 2) + hexPad(toc.lastTrack, 2) + hexPad(toc.leadOutOffset, 8)
    for (let i = 0; i < 99; i++) {
        payload += hexPad(toc.trackOffsets[i] ?? 0, 8)
    }

    const digest = crypto.createHash("sha1").update(payload, "ascii").digest("base64")
    return digest.replace(/\+/g, ".").replace(/\//g, "_").replace(/=/g, "-")
}

export function formatMusicBrainzToc(toc: CdToc): string {
    return [toc.firstTrack, toc.lastTrack, toc.leadOutOffset, ...toc.trackOffsets].join(" ")
}

function sumDigits(n: number): number {
    let sum = 0
    let val = Math.max(0, Math.floor(n))
    while (val > 0) {
        sum += val % 10
        val = Math.floor(val / 10)
    }
    return sum
}

export function computeCddbDiscId(toc: CdToc): string {
    let checksum = 0
    for (const offset of toc.trackOffsets) {
        checksum += sumDigits(Math.floor(offset / CD_FRAMES_PER_SECOND))
    }
    const firstSec = Math.floor((toc.trackOffsets[0] ?? CD_PREGAP_FRAMES) / CD_FRAMES_PER_SECOND)
    const leadOutSec = Math.floor(toc.leadOutOffset / CD_FRAMES_PER_SECOND)
    const totalSec = Math.max(0, leadOutSec - firstSec)
    const trackCount = toc.trackOffsets.length

    const id = (((checksum % 0xff) << 24) | ((totalSec & 0xffff) << 8) | (trackCount & 0xff)) >>> 0
    return id.toString(16).padStart(8, "0")
}

interface MbArtistCredit {
    name?: string
    joinphrase?: string
    artist?: { name?: string }
}

interface MbTrack {
    position?: number
    number?: string
    title?: string
    length?: number | null
    "artist-credit"?: MbArtistCredit[]
    recording?: {
        title?: string
        length?: number | null
        "artist-credit"?: MbArtistCredit[]
    }
}

interface MbMedium {
    "track-count"?: number
    discs?: Array<{ id?: string }>
    tracks?: MbTrack[]
}

interface MbRelease {
    title?: string
    "artist-credit"?: MbArtistCredit[]
    media?: MbMedium[]
}

interface MbDiscResponse {
    releases?: MbRelease[]
}

function formatArtistCredit(credits?: MbArtistCredit[]): string | undefined {
    if (!Array.isArray(credits) || credits.length === 0) return undefined
    const joined = credits
        .map((c) => `${c.name ?? c.artist?.name ?? ""}${c.joinphrase ?? ""}`)
        .join("")
        .trim()
    return joined.length > 0 ? joined : undefined
}

export class MusicBrainzProvider implements CdMetadataProvider {
    readonly name = "musicbrainz"
    private readonly baseUrl: string
    private readonly userAgent: string
    private readonly fetchFn: FetchLike

    constructor(options: { baseUrl?: string; userAgent?: string; fetchFn?: FetchLike } = {}) {
        this.baseUrl = (options.baseUrl ?? "https://musicbrainz.org/ws/2").replace(/\/+$/, "")
        this.userAgent = options.userAgent ?? env.cdMetadataUserAgent
        this.fetchFn = options.fetchFn ?? fetch
    }

    async lookup(toc: CdToc, discId: string, signal: AbortSignal): Promise<OnlineCdMetadata | null> {
        const params = new URLSearchParams({
            toc: formatMusicBrainzToc(toc),
            inc: "recordings+artists",
            fmt: "json",
        })
        const url = `${this.baseUrl}/discid/${encodeURIComponent(discId)}?${params.toString()}`
        const res = await this.fetchFn(url, {
            headers: {
                Accept: "application/json",
                "User-Agent": this.userAgent,
            },
            signal,
        })

        if (res.status === 404) return null
        if (!res.ok) {
            throw new Error(`MusicBrainz HTTP ${res.status}`)
        }

        const body = (await res.json()) as MbDiscResponse
        const releases = body.releases
        if (!Array.isArray(releases) || releases.length === 0) return null

        const expectedCount = toc.trackOffsets.length
        let chosenRelease: MbRelease | undefined
        let chosenMedium: MbMedium | undefined

        for (const rel of releases) {
            const media = rel.media ?? []
            const byDiscId = media.find((m) => m.discs?.some((d) => d.id === discId))
            if (byDiscId) {
                chosenRelease = rel
                chosenMedium = byDiscId
                break
            }
            const byCount = media.find((m) => (m.tracks?.length ?? m["track-count"]) === expectedCount)
            if (byCount && !chosenRelease) {
                chosenRelease = rel
                chosenMedium = byCount
            }
        }

        if (!chosenRelease) {
            chosenRelease = releases[0]
            chosenMedium = chosenRelease?.media?.[0]
        }
        if (!chosenRelease || !chosenMedium?.tracks || chosenMedium.tracks.length === 0) {
            return null
        }

        const album = chosenRelease.title?.trim() || undefined
        const albumArtist = formatArtistCredit(chosenRelease["artist-credit"])
        const tracks: OnlineCdTrackMetadata[] = chosenMedium.tracks.map((t, idx) => {
            const trackNumber = typeof t.position === "number" ? t.position : idx + 1
            const title = (t.title ?? t.recording?.title ?? `Track ${trackNumber}`).trim()
            const artist =
                formatArtistCredit(t["artist-credit"]) ??
                formatArtistCredit(t.recording?.["artist-credit"]) ??
                albumArtist
            const lengthMs = t.length ?? t.recording?.length
            const item: OnlineCdTrackMetadata = { trackNumber, title }
            if (artist) item.artist = artist
            if (typeof lengthMs === "number" && Number.isFinite(lengthMs) && lengthMs > 0) {
                item.duration = lengthMs / 1000
            }
            return item
        })

        const result: OnlineCdMetadata = {
            discId,
            source: this.name,
            tracks,
        }
        if (album) result.album = album
        if (albumArtist) result.artist = albumArtist
        return result
    }
}

export class GnudbProvider implements CdMetadataProvider {
    readonly name = "gnudb"
    private readonly baseUrl: string
    private readonly userAgent: string
    private readonly fetchFn: FetchLike

    constructor(options: { baseUrl?: string; userAgent?: string; fetchFn?: FetchLike } = {}) {
        this.baseUrl = options.baseUrl ?? "https://gnudb.gnudb.org/~cddb/cddb.cgi"
        this.userAgent = options.userAgent ?? env.cdMetadataUserAgent
        this.fetchFn = options.fetchFn ?? fetch
    }

    async lookup(toc: CdToc, discId: string, signal: AbortSignal): Promise<OnlineCdMetadata | null> {
        const cddbId = computeCddbDiscId(toc)
        const totalSeconds = Math.floor(toc.leadOutOffset / CD_FRAMES_PER_SECOND)
        const queryCmd = [
            "cddb",
            "query",
            cddbId,
            String(toc.trackOffsets.length),
            ...toc.trackOffsets.map(String),
            String(totalSeconds),
        ].join("+")

        const queryUrl = `${this.baseUrl}?cmd=${queryCmd}&hello=user+localhost+music-center+1.0&proto=6`
        const queryRes = await this.fetchFn(queryUrl, {
            headers: { "User-Agent": this.userAgent },
            signal,
        })
        if (!queryRes.ok) {
            throw new Error(`GnuDB query HTTP ${queryRes.status}`)
        }

        const queryText = await queryRes.text()
        const lines = queryText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
        const firstLine = lines[0] ?? ""
        const code = firstLine.slice(0, 3)

        let category: string | undefined
        let matchedId: string | undefined

        if (code === "200") {
            const parts = firstLine.split(/\s+/)
            category = parts[1]
            matchedId = parts[2]
        } else if (code === "210" || code === "211") {
            const candidate = lines[1]
            if (candidate && candidate !== ".") {
                const parts = candidate.split(/\s+/)
                category = parts[0]
                matchedId = parts[1]
            }
        } else {
            return null
        }

        if (!category || !matchedId) return null

        const readUrl = `${this.baseUrl}?cmd=cddb+read+${encodeURIComponent(category)}+${encodeURIComponent(matchedId)}&hello=user+localhost+music-center+1.0&proto=6`
        const readRes = await this.fetchFn(readUrl, {
            headers: { "User-Agent": this.userAgent },
            signal,
        })
        if (!readRes.ok) {
            throw new Error(`GnuDB read HTTP ${readRes.status}`)
        }

        const readText = await readRes.text()
        const readLines = readText.split(/\r?\n/)
        if (!readLines[0]?.startsWith("210")) return null

        let dtitle = ""
        const ttitles = new Map<number, string>()

        for (const rawLine of readLines.slice(1)) {
            const line = rawLine.trimEnd()
            if (line === ".") break
            if (line.startsWith("#")) continue
            const eq = line.indexOf("=")
            if (eq === -1) continue
            const key = line.slice(0, eq)
            const value = line.slice(eq + 1)

            if (key === "DTITLE") {
                dtitle += value
            } else if (key.startsWith("TTITLE")) {
                const idx = Number(key.slice("TTITLE".length))
                if (Number.isInteger(idx) && idx >= 0) {
                    ttitles.set(idx, (ttitles.get(idx) ?? "") + value)
                }
            }
        }

        let artist: string | undefined
        let album: string | undefined
        const splitIdx = dtitle.indexOf(" / ")
        if (splitIdx !== -1) {
            artist = dtitle.slice(0, splitIdx).trim() || undefined
            album = dtitle.slice(splitIdx + 3).trim() || undefined
        } else if (dtitle.trim()) {
            album = dtitle.trim()
        }

        const tracks: OnlineCdTrackMetadata[] = []
        for (let i = 0; i < toc.trackOffsets.length; i++) {
            const rawTitle = (ttitles.get(i) ?? "").trim()
            let trackTitle = rawTitle || `Track ${i + 1}`
            let trackArtist = artist
            const trackSplit = rawTitle.indexOf(" / ")
            if (trackSplit !== -1) {
                trackArtist = rawTitle.slice(0, trackSplit).trim() || artist
                trackTitle = rawTitle.slice(trackSplit + 3).trim() || trackTitle
            }
            const item: OnlineCdTrackMetadata = {
                trackNumber: i + 1,
                title: trackTitle,
            }
            if (trackArtist) item.artist = trackArtist
            tracks.push(item)
        }

        const result: OnlineCdMetadata = {
            discId,
            source: this.name,
            tracks,
        }
        if (album) result.album = album
        if (artist) result.artist = artist
        return result
    }
}

export interface CdMetadataServiceOptions {
    sourceConfig?: string
    baseUrl?: string
    timeoutMs?: number
    userAgent?: string
    fetchFn?: FetchLike
    providers?: CdMetadataProvider[]
}

export class CdMetadataService {
    private readonly providers: CdMetadataProvider[]
    private readonly timeoutMs: number

    constructor(options: CdMetadataServiceOptions = {}) {
        this.timeoutMs = options.timeoutMs ?? env.cdMetadataTimeoutMs

        if (options.providers) {
            this.providers = options.providers
            return
        }

        const rawConfig = (options.sourceConfig ?? env.cdMetadataSource).trim().toLowerCase()
        if (!rawConfig || rawConfig === "none" || rawConfig === "off" || rawConfig === "false") {
            this.providers = []
            return
        }

        const names = rawConfig
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)

        const baseUrl = options.baseUrl ?? env.cdMetadataBaseUrl
        const providers: CdMetadataProvider[] = []
        for (const name of names) {
            if (name === "musicbrainz") {
                providers.push(
                    new MusicBrainzProvider({
                        baseUrl: names.length === 1 ? baseUrl : undefined,
                        userAgent: options.userAgent,
                        fetchFn: options.fetchFn,
                    })
                )
            } else if (name === "gnudb" || name === "cddb") {
                providers.push(
                    new GnudbProvider({
                        baseUrl: names.length === 1 ? baseUrl : undefined,
                        userAgent: options.userAgent,
                        fetchFn: options.fetchFn,
                    })
                )
            }
        }
        this.providers = providers
    }

    async lookup(toc: CdToc, discId: string): Promise<OnlineCdMetadata | null> {
        for (const provider of this.providers) {
            const controller = new AbortController()
            const timer = setTimeout(() => controller.abort(), this.timeoutMs)
            try {
                const result = await provider.lookup(toc, discId, controller.signal)
                if (result && result.tracks.length > 0) {
                    return result
                }
            } catch {
                // Network error or timeout: fall through to next provider or CD-TEXT fallback
            } finally {
                clearTimeout(timer)
            }
        }
        return null
    }
}

export const cdMetadataService = new CdMetadataService()
