import { EventEmitter } from "node:events"
import fs from "node:fs"
import { env } from "../config/env.js"
import type { MusicInfo } from "./db.js"
import { MpvClient } from "./mpv.js"
import type { MpvBackend, MpvEndFileEvent } from "./mpv.js"
import { MusicService, musicService, normalizeHash } from "./music.js"

export type PlaySource = "library" | "cd"

export type PlayMode =
    | "sequence"
    | "list_loop"
    | "single_loop"
    | "shuffle"
    | "single_once"

export type PlayStatus = "idle" | "playing" | "paused" | "stopped"

export type StateChangeReason =
    | "connect"
    | "play"
    | "track_change"
    | "status_change"
    | "mode_change"
    | "volume_change"
    | "sync"

export const VALID_PLAY_MODES = new Set<PlayMode>([
    "sequence",
    "list_loop",
    "single_loop",
    "shuffle",
    "single_once",
])

export const VALID_PLAY_SOURCES = new Set<PlaySource>(["library", "cd"])

export interface LibraryTrack extends MusicInfo {
    source: "library"
}

export interface CdTrack {
    source: "cd"
    track: number
    device?: string
    discId?: string
    title?: string
    artist?: string
    album?: string
    cover?: string
    duration: number
}

export type TrackInfo = LibraryTrack | CdTrack
export type PlaylistItem = string | number

export interface PlayRequest {
    source?: PlaySource
    playlist?: PlaylistItem[]
    index?: number
    device?: string
}

export interface PreparedPlaylist {
    items: PlaylistItem[]
    context?: Record<string, unknown>
}

export interface ResolvedTrack {
    uri: string
    mpvOptions?: Record<string, string>
    timeOffset?: number
    sessionKey?: string
    track: TrackInfo
}

export interface TrackSourceAdapter {
    readonly source: PlaySource
    preparePlaylist(req: PlayRequest): Promise<PreparedPlaylist> | PreparedPlaylist
    resolveTrack(
        item: PlaylistItem,
        context?: Record<string, unknown>
    ): Promise<ResolvedTrack> | ResolvedTrack
}

export interface PlayerState {
    status: PlayStatus
    source: PlaySource | null
    mode: PlayMode
    playlist: PlaylistItem[]
    currentIndex: number
    currentTrack: TrackInfo | null
    position: number
    duration: number
    volume: number
    muted: boolean
}

export interface PlayerStateEvent {
    reason: StateChangeReason
    state: PlayerState
}

export interface PlayerProgressEvent {
    position: number
    duration: number
}

export interface PlayerEvents {
    state: [event: PlayerStateEvent]
    progress: [event: PlayerProgressEvent]
    error: [message: string]
}

export class PlayerError extends Error {
    constructor(message: string) {
        super(message)
        this.name = "PlayerError"
    }
}

export class LibraryTrackSource implements TrackSourceAdapter {
    readonly source: PlaySource = "library"

    constructor(private readonly music: MusicService = musicService) {}

    preparePlaylist(req: PlayRequest): PreparedPlaylist {
        if (!Array.isArray(req.playlist) || req.playlist.length === 0) {
            throw new PlayerError("Playlist must be a non-empty array of song hashes")
        }

        const normalized: string[] = []
        for (const raw of req.playlist) {
            if (typeof raw !== "string") {
                throw new PlayerError("Each playlist entry for library source must be a hash string")
            }
            let hash: string
            try {
                hash = normalizeHash(raw)
            } catch {
                throw new PlayerError(`Invalid SHA-256 hash: ${raw}`)
            }

            let info: MusicInfo
            try {
                info = this.music.getMusic(hash)
            } catch {
                throw new PlayerError(`Music not found: ${hash}`)
            }

            const filePath = this.music.getFilePath(info.hash, info.ext)
            if (!fs.existsSync(filePath)) {
                throw new PlayerError(`Audio file missing on disk: ${hash}`)
            }
            normalized.push(hash)
        }

        return { items: normalized }
    }

    resolveTrack(item: PlaylistItem): ResolvedTrack {
        const hash = String(item)
        let info: MusicInfo
        try {
            info = this.music.getMusic(hash)
        } catch {
            throw new PlayerError(`Music not found: ${hash}`)
        }
        const filePath = this.music.getFilePath(info.hash, info.ext)
        if (!fs.existsSync(filePath)) {
            throw new PlayerError(`Audio file missing on disk: ${hash}`)
        }
        return {
            uri: filePath,
            track: {
                source: "library",
                ...info,
            },
        }
    }
}

export interface PlayerServiceOptions {
    mpv?: MpvBackend
    sources?: TrackSourceAdapter[]
    musicService?: MusicService
    progressIntervalMs?: number
    random?: () => number
}

function fisherYatesShuffle(arr: number[], random: () => number): number[] {
    const result = arr.slice()
    for (let i = result.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1))
        const tmp = result[i]!
        result[i] = result[j]!
        result[j] = tmp
    }
    return result
}

export class PlayerService extends EventEmitter<PlayerEvents> {
    private readonly mpv: MpvBackend
    private readonly sources = new Map<PlaySource, TrackSourceAdapter>()
    private readonly progressIntervalMs: number
    private readonly random: () => number

    private status: PlayStatus = "idle"
    private source: PlaySource | null = null
    private sourceContext?: Record<string, unknown>
    private mode: PlayMode = "sequence"
    private playlist: PlaylistItem[] = []
    private currentIndex = -1
    private currentTrack: TrackInfo | null = null
    private position = 0
    private duration = 0
    private currentTimeOffset = 0
    private volume = 50
    private muted = false

    private shuffleOrder: number[] = []
    private shufflePos = -1

    private mpvStarted = false
    private activeSessionKey: string | null = null
    private currentTrackEndTime: number | null = null
    private trackBoundaryPending = false
    private lastAbsolutePos = 0
    private loadToken = 0
    private lastProgressEmitAt = 0
    private queue: Promise<void> = Promise.resolve()

    constructor(options: PlayerServiceOptions = {}) {
        super()
        this.mpv = options.mpv ?? new MpvClient()
        this.progressIntervalMs = options.progressIntervalMs ?? env.progressIntervalMs
        this.random = options.random ?? Math.random

        const defaultSources = options.sources ?? [
            new LibraryTrackSource(options.musicService ?? musicService),
        ]
        for (const adapter of defaultSources) {
            this.sources.set(adapter.source, adapter)
        }

        this.bindMpvEvents()
    }

    registerSource(adapter: TrackSourceAdapter): void {
        this.sources.set(adapter.source, adapter)
    }

    getActiveCdDevice(): string | null {
        if (this.source !== "cd") return null
        if (this.status !== "playing" && this.status !== "paused") return null
        return typeof this.sourceContext?.device === "string" ? this.sourceContext.device : null
    }

    getCurrentCdInfo(): { device: string | null; discId: string | null } | null {
        if (this.source !== "cd") return null
        const device =
            typeof this.sourceContext?.device === "string"
                ? this.sourceContext.device
                : this.currentTrack?.source === "cd"
                  ? (this.currentTrack.device ?? null)
                  : null
        const discId =
            this.currentTrack?.source === "cd" ? (this.currentTrack.discId ?? null) : null
        return { device, discId }
    }

    resetCdSession(device?: string): Promise<PlayerState> {
        return this.enqueue(async () => {
            if (this.source !== "cd") {
                return this.getState()
            }
            const currentDevice =
                typeof this.sourceContext?.device === "string"
                    ? this.sourceContext.device
                    : this.currentTrack?.source === "cd"
                      ? this.currentTrack.device
                      : undefined
            if (device && currentDevice && currentDevice !== device) {
                return this.getState()
            }

            this.loadToken++
            this.activeSessionKey = null
            this.currentTrackEndTime = null
            this.trackBoundaryPending = false
            if (this.mpvStarted) {
                await this.mpv.stop().catch(() => undefined)
            }

            this.status = "idle"
            this.source = null
            this.sourceContext = undefined
            this.playlist = []
            this.currentIndex = -1
            this.currentTrack = null
            this.position = 0
            this.duration = 0
            this.currentTimeOffset = 0
            this.shuffleOrder = []
            this.shufflePos = -1

            this.emitState("status_change")
            return this.getState()
        })
    }

    syncLibraryTrackMetadata(music: MusicInfo): void {
        if (this.source !== "library" || !this.currentTrack || this.currentTrack.source !== "library") {
            return
        }
        if (this.currentTrack.hash !== music.hash) {
            return
        }
        this.currentTrack = {
            source: "library",
            ...music,
        }
        this.emitState("sync")
    }

    syncCdMetadata(status: {
        activeDevice: string | null
        discId: string | null
        album?: string
        artist?: string
        cover?: string
        tracks: Array<{
            track: number
            title?: string
            artist?: string
            album?: string
            cover?: string
        }>
    }): void {
        if (this.source !== "cd" || !this.currentTrack || this.currentTrack.source !== "cd") {
            return
        }
        const current = this.currentTrack
        const currentDevice =
            typeof this.sourceContext?.device === "string"
                ? this.sourceContext.device
                : current.device
        if (status.activeDevice && currentDevice && status.activeDevice !== currentDevice) {
            return
        }
        if (status.discId && current.discId && status.discId !== current.discId) {
            return
        }
        const matched = status.tracks.find((t) => t.track === current.track)
        const nextTrack: CdTrack = {
            ...current,
            title: matched?.title ?? current.title,
            artist: matched?.artist ?? status.artist,
            album: matched?.album ?? status.album,
            cover: matched?.cover ?? status.cover,
        }
        if (nextTrack.artist === undefined) delete nextTrack.artist
        if (nextTrack.album === undefined) delete nextTrack.album
        if (nextTrack.cover === undefined) delete nextTrack.cover

        if (
            nextTrack.title === current.title &&
            nextTrack.artist === current.artist &&
            nextTrack.album === current.album &&
            nextTrack.cover === current.cover
        ) {
            return
        }

        this.currentTrack = nextTrack
        this.emitState("sync")
    }

    getState(): PlayerState {
        return {
            status: this.status,
            source: this.source,
            mode: this.mode,
            playlist: this.playlist.slice(),
            currentIndex: this.currentIndex,
            currentTrack: this.currentTrack ? { ...this.currentTrack } : null,
            position: this.position,
            duration: this.duration,
            volume: this.volume,
            muted: this.muted,
        }
    }

    private emitState(reason: StateChangeReason): void {
        this.emit("state", {
            reason,
            state: this.getState(),
        })
    }

    private emitProgress(force = false): void {
        const now = Date.now()
        if (!force && now - this.lastProgressEmitAt < this.progressIntervalMs) {
            return
        }
        this.lastProgressEmitAt = now
        this.emit("progress", {
            position: this.position,
            duration: this.duration,
        })
    }

    private enqueue<T>(fn: () => Promise<T>): Promise<T> {
        const result = this.queue.then(fn, fn)
        this.queue = result.then(
            () => undefined,
            () => undefined
        )
        return result
    }

    private bindMpvEvents(): void {
        this.mpv.on("time-pos", (pos) => {
            if (!Number.isFinite(pos) || pos < 0) return
            this.lastAbsolutePos = pos
            const relative = Math.max(0, pos - this.currentTimeOffset)
            this.position =
                this.activeSessionKey !== null && this.duration > 0
                    ? Math.min(relative, this.duration)
                    : relative

            if (this.status === "playing") {
                this.emitProgress(false)
                if (
                    this.activeSessionKey !== null &&
                    this.currentTrackEndTime !== null &&
                    !this.trackBoundaryPending &&
                    pos >= this.currentTrackEndTime - 0.12
                ) {
                    this.trackBoundaryPending = true
                    const tokenAtEvent = this.loadToken
                    void this.enqueue(() => this.handleTrackEof(tokenAtEvent)).catch(
                        (err: unknown) => {
                            const msg = err instanceof Error ? err.message : String(err)
                            this.emit("error", msg)
                        }
                    )
                }
            }
        })

        this.mpv.on("duration", (dur) => {
            if (Number.isFinite(dur) && dur >= 0) {
                if (this.source !== "cd" || this.duration <= 0) {
                    this.duration = dur
                }
            }
        })

        this.mpv.on("end-file", (ev: MpvEndFileEvent) => {
            const tokenAtEvent = this.loadToken
            if (ev.reason === "eof") {
                this.activeSessionKey = null
                this.currentTrackEndTime = null
                this.trackBoundaryPending = false
                void this.enqueue(() => this.handleTrackEof(tokenAtEvent)).catch((err: unknown) => {
                    const msg = err instanceof Error ? err.message : String(err)
                    this.emit("error", msg)
                })
            } else if (ev.reason === "error") {
                this.activeSessionKey = null
                this.currentTrackEndTime = null
                this.trackBoundaryPending = false
                void this.enqueue(async () => {
                    if (this.loadToken !== tokenAtEvent) return
                    const detail = ev.fileError ? `: ${ev.fileError}` : ""
                    this.status = "stopped"
                    this.position = 0
                    this.emit("error", `Playback error${detail}`)
                    this.emitState("status_change")
                })
            }
        })

        this.mpv.on("error", (err) => {
            this.emit("error", err.message)
        })

        this.mpv.on("exit", ({ code, signal }) => {
            this.mpvStarted = false
            this.activeSessionKey = null
            this.currentTrackEndTime = null
            this.trackBoundaryPending = false
            if (this.status === "playing" || this.status === "paused") {
                this.status = "stopped"
                this.position = 0
                this.emit("error", `mpv exited unexpectedly (code=${code}, signal=${signal})`)
                this.emitState("status_change")
            }
        })
    }

    private async ensureMpvStarted(): Promise<void> {
        if (this.mpvStarted) return
        await this.mpv.start()
        this.mpvStarted = true
        await this.mpv.setVolume(this.volume)
        await this.mpv.setMute(this.muted)
    }

    private buildShuffleOrder(startIndex: number, avoidFirst?: number): void {
        const len = this.playlist.length
        if (len === 0) {
            this.shuffleOrder = []
            this.shufflePos = -1
            return
        }

        if (startIndex >= 0 && startIndex < len) {
            const others: number[] = []
            for (let i = 0; i < len; i++) {
                if (i !== startIndex) others.push(i)
            }
            this.shuffleOrder = [startIndex, ...fisherYatesShuffle(others, this.random)]
            this.shufflePos = 0
            return
        }

        const all = Array.from({ length: len }, (_, i) => i)
        const shuffled = fisherYatesShuffle(all, this.random)
        if (avoidFirst !== undefined && len > 1 && shuffled[0] === avoidFirst) {
            const tmp = shuffled[0]!
            shuffled[0] = shuffled[1]!
            shuffled[1] = tmp
        }
        this.shuffleOrder = shuffled
        this.shufflePos = 0
    }

    private async startOrSeekResolved(resolved: ResolvedTrack): Promise<void> {
        await this.ensureMpvStarted()
        this.loadToken++
        this.trackBoundaryPending = false

        const canReuseSession =
            Boolean(resolved.sessionKey) &&
            this.activeSessionKey === resolved.sessionKey &&
            (this.status === "playing" || this.status === "paused")

        if (canReuseSession) {
            await this.mpv.seek(resolved.timeOffset ?? 0)
            await this.mpv.setPause(false)
        } else {
            await this.mpv.setPause(false)
            await this.mpv.loadFile(
                resolved.uri,
                resolved.mpvOptions ? { mpvOptions: resolved.mpvOptions } : undefined
            )
            this.activeSessionKey = resolved.sessionKey ?? null
        }

        const timeOffset = resolved.timeOffset ?? 0
        this.currentTimeOffset = timeOffset
        this.currentTrackEndTime =
            resolved.sessionKey && resolved.track.duration > 0
                ? timeOffset + resolved.track.duration
                : null
    }

    private async advanceToIndex(
        index: number,
        reason: StateChangeReason,
        allowGapless = false
    ): Promise<void> {
        if (!this.source) {
            throw new PlayerError("No active play source")
        }
        const adapter = this.sources.get(this.source)
        if (!adapter) {
            throw new PlayerError(`Play source not available: ${this.source}`)
        }
        const item = this.playlist[index]
        if (item === undefined) {
            throw new PlayerError(`Playlist index out of bounds: ${index}`)
        }

        const resolved = await adapter.resolveTrack(item, this.sourceContext)

        // Gapless fast path: if already streaming the same CD and the next track
        // starts right where the current track ends, continue without seeking!
        const nextOffset = resolved.timeOffset ?? 0
        const isGaplessAdjacent =
            allowGapless &&
            Boolean(resolved.sessionKey) &&
            this.activeSessionKey === resolved.sessionKey &&
            this.currentTrackEndTime !== null &&
            Math.abs(nextOffset - this.currentTrackEndTime) <= 0.5

        if (isGaplessAdjacent) {
            this.loadToken++
            this.trackBoundaryPending = false
            this.currentIndex = index
            this.currentTrack = resolved.track
            this.currentTimeOffset = nextOffset
            this.currentTrackEndTime =
                resolved.track.duration > 0 ? nextOffset + resolved.track.duration : null
            this.position = Math.max(0, this.lastAbsolutePos - nextOffset)
            this.duration = resolved.track.duration
            this.status = "playing"
            this.lastProgressEmitAt = Date.now()
            this.emitState(reason)
            return
        }

        await this.startOrSeekResolved(resolved)

        this.currentIndex = index
        this.currentTrack = resolved.track
        this.position = 0
        this.duration = resolved.track.duration
        this.status = "playing"
        this.lastProgressEmitAt = Date.now()
        this.emitState(reason)
    }

    private async loadIndex(index: number, reason: StateChangeReason): Promise<void> {
        await this.advanceToIndex(index, reason, false)
    }

    private async handleTrackEof(tokenAtEvent: number): Promise<void> {
        if (this.loadToken !== tokenAtEvent) return
        if (this.status !== "playing" || this.playlist.length === 0) return

        switch (this.mode) {
            case "single_once": {
                this.loadToken++
                this.activeSessionKey = null
                this.currentTrackEndTime = null
                this.trackBoundaryPending = false
                if (this.mpvStarted) {
                    await this.mpv.stop()
                }
                this.status = "stopped"
                this.position = 0
                this.emitState("status_change")
                return
            }
            case "single_loop": {
                await this.advanceToIndex(this.currentIndex, "track_change", false)
                return
            }
            case "sequence": {
                if (this.currentIndex + 1 < this.playlist.length) {
                    await this.advanceToIndex(this.currentIndex + 1, "track_change", true)
                } else {
                    this.loadToken++
                    this.activeSessionKey = null
                    this.currentTrackEndTime = null
                    this.trackBoundaryPending = false
                    if (this.mpvStarted) {
                        await this.mpv.stop()
                    }
                    this.status = "stopped"
                    this.position = 0
                    this.emitState("status_change")
                }
                return
            }
            case "list_loop": {
                const nextIndex = (this.currentIndex + 1) % this.playlist.length
                await this.advanceToIndex(nextIndex, "track_change", true)
                return
            }
            case "shuffle": {
                const nextIndex = this.advanceShuffleNext()
                await this.advanceToIndex(nextIndex, "track_change", true)
                return
            }
        }
    }

    private advanceShuffleNext(): number {
        const len = this.playlist.length
        if (this.shuffleOrder.length !== len) {
            this.buildShuffleOrder(this.currentIndex >= 0 ? this.currentIndex : 0)
        }
        if (this.shufflePos + 1 < this.shuffleOrder.length) {
            this.shufflePos++
            return this.shuffleOrder[this.shufflePos]!
        }
        this.buildShuffleOrder(-1, this.currentIndex)
        return this.shuffleOrder[0]!
    }

    private advanceShufflePrev(): number {
        const len = this.playlist.length
        if (this.shuffleOrder.length !== len) {
            this.buildShuffleOrder(this.currentIndex >= 0 ? this.currentIndex : 0)
        }
        this.shufflePos = (this.shufflePos - 1 + this.shuffleOrder.length) % this.shuffleOrder.length
        return this.shuffleOrder[this.shufflePos]!
    }

    play(req: PlayRequest): Promise<PlayerState> {
        return this.enqueue(async () => {
            const source: PlaySource = req.source ?? "library"
            if (!VALID_PLAY_SOURCES.has(source)) {
                throw new PlayerError(`Unsupported play source: ${String(source)}`)
            }

            const adapter = this.sources.get(source)
            if (!adapter) {
                if (source === "cd") {
                    throw new PlayerError("CD playback is not supported yet")
                }
                throw new PlayerError(`Play source not registered: ${source}`)
            }

            const prepared = await adapter.preparePlaylist(req)
            if (prepared.items.length === 0) {
                throw new PlayerError("Playlist must not be empty")
            }

            const startIndex = req.index ?? 0
            if (
                typeof startIndex !== "number" ||
                !Number.isInteger(startIndex) ||
                startIndex < 0 ||
                startIndex >= prepared.items.length
            ) {
                throw new PlayerError(
                    `Invalid start index: ${String(startIndex)} (playlist length: ${prepared.items.length})`
                )
            }

            // Pre-resolve the starting track before mutating state
            const resolved = await adapter.resolveTrack(prepared.items[startIndex]!, prepared.context)

            await this.startOrSeekResolved(resolved)

            this.source = source
            this.sourceContext = prepared.context
            this.playlist = prepared.items.slice()
            this.currentIndex = startIndex
            this.currentTrack = resolved.track
            this.position = 0
            this.duration = resolved.track.duration
            this.status = "playing"
            this.lastProgressEmitAt = Date.now()

            if (this.mode === "shuffle") {
                this.buildShuffleOrder(startIndex)
            } else {
                this.shuffleOrder = []
                this.shufflePos = -1
            }

            this.emitState("play")
            return this.getState()
        })
    }

    pause(): Promise<PlayerState> {
        return this.enqueue(async () => {
            if (this.status !== "playing") {
                return this.getState()
            }
            await this.mpv.setPause(true)
            this.status = "paused"
            this.emitState("status_change")
            return this.getState()
        })
    }

    resume(): Promise<PlayerState> {
        return this.enqueue(async () => {
            if (this.status === "paused") {
                await this.mpv.setPause(false)
                this.status = "playing"
                this.lastProgressEmitAt = Date.now()
                this.emitState("status_change")
                return this.getState()
            }
            if (this.status === "stopped" && this.playlist.length > 0 && this.currentIndex >= 0) {
                await this.loadIndex(this.currentIndex, "status_change")
                return this.getState()
            }
            return this.getState()
        })
    }

    toggle(): Promise<PlayerState> {
        return this.enqueue(async () => {
            if (this.status === "playing") {
                await this.mpv.setPause(true)
                this.status = "paused"
                this.emitState("status_change")
                return this.getState()
            }
            if (this.status === "paused") {
                await this.mpv.setPause(false)
                this.status = "playing"
                this.lastProgressEmitAt = Date.now()
                this.emitState("status_change")
                return this.getState()
            }
            if (this.status === "stopped" && this.playlist.length > 0 && this.currentIndex >= 0) {
                await this.loadIndex(this.currentIndex, "status_change")
                return this.getState()
            }
            return this.getState()
        })
    }

    stop(): Promise<PlayerState> {
        return this.enqueue(async () => {
            if (this.status === "idle" || this.status === "stopped") {
                return this.getState()
            }
            this.loadToken++
            this.activeSessionKey = null
            this.currentTrackEndTime = null
            this.trackBoundaryPending = false
            if (this.mpvStarted) {
                await this.mpv.stop()
            }
            this.status = "stopped"
            this.position = 0
            this.emitState("status_change")
            return this.getState()
        })
    }

    next(): Promise<PlayerState> {
        return this.enqueue(async () => {
            if (this.playlist.length === 0) {
                throw new PlayerError("Playlist is empty")
            }

            if (this.mode === "shuffle") {
                const target = this.advanceShuffleNext()
                await this.loadIndex(target, "track_change")
                return this.getState()
            }

            if (this.mode === "sequence") {
                if (this.currentIndex + 1 < this.playlist.length) {
                    await this.loadIndex(this.currentIndex + 1, "track_change")
                } else {
                    this.loadToken++
                    this.activeSessionKey = null
                    this.currentTrackEndTime = null
                    this.trackBoundaryPending = false
                    if (this.mpvStarted) {
                        await this.mpv.stop()
                    }
                    this.status = "stopped"
                    this.position = 0
                    this.emitState("status_change")
                }
                return this.getState()
            }

            const nextIndex = (this.currentIndex + 1) % this.playlist.length
            await this.loadIndex(nextIndex, "track_change")
            return this.getState()
        })
    }

    prev(): Promise<PlayerState> {
        return this.enqueue(async () => {
            if (this.playlist.length === 0) {
                throw new PlayerError("Playlist is empty")
            }

            if (this.mode === "shuffle") {
                const target = this.advanceShufflePrev()
                await this.loadIndex(target, "track_change")
                return this.getState()
            }

            if (this.mode === "sequence") {
                const prevIndex = this.currentIndex > 0 ? this.currentIndex - 1 : 0
                await this.loadIndex(prevIndex, "track_change")
                return this.getState()
            }

            const prevIndex = (this.currentIndex - 1 + this.playlist.length) % this.playlist.length
            await this.loadIndex(prevIndex, "track_change")
            return this.getState()
        })
    }

    jump(index: number): Promise<PlayerState> {
        return this.enqueue(async () => {
            if (this.playlist.length === 0) {
                throw new PlayerError("Playlist is empty")
            }
            if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= this.playlist.length) {
                throw new PlayerError(`Invalid playlist index: ${String(index)}`)
            }

            if (this.mode === "shuffle") {
                const pos = this.shuffleOrder.indexOf(index)
                if (pos !== -1) {
                    this.shufflePos = pos
                } else {
                    this.buildShuffleOrder(index)
                }
            }

            await this.loadIndex(index, "track_change")
            return this.getState()
        })
    }

    seek(position: number): Promise<PlayerState> {
        return this.enqueue(async () => {
            if (typeof position !== "number" || !Number.isFinite(position) || position < 0) {
                throw new PlayerError("Seek position must be a non-negative finite number")
            }
            if (this.status !== "playing" && this.status !== "paused") {
                throw new PlayerError("Cannot seek when player is not active")
            }
            const clamped =
                this.source === "cd" && this.duration > 0
                    ? Math.min(position, Math.max(0, this.duration - 0.25))
                    : position
            this.trackBoundaryPending = false
            await this.mpv.seek(this.currentTimeOffset + clamped)
            this.position = clamped
            this.emitProgress(true)
            return this.getState()
        })
    }

    setMode(mode: PlayMode): Promise<PlayerState> {
        return this.enqueue(async () => {
            if (!VALID_PLAY_MODES.has(mode)) {
                throw new PlayerError(`Invalid play mode: ${String(mode)}`)
            }
            if (this.mode === mode) {
                return this.getState()
            }
            this.mode = mode
            if (mode === "shuffle" && this.playlist.length > 0) {
                this.buildShuffleOrder(this.currentIndex >= 0 ? this.currentIndex : 0)
            } else if (mode !== "shuffle") {
                this.shuffleOrder = []
                this.shufflePos = -1
            }
            this.emitState("mode_change")
            return this.getState()
        })
    }

    setVolume(volume: number): Promise<PlayerState> {
        return this.enqueue(async () => {
            if (typeof volume !== "number" || !Number.isFinite(volume) || volume < 0 || volume > 100) {
                throw new PlayerError("Volume must be a finite number between 0 and 100")
            }
            this.volume = volume
            if (this.mpvStarted) {
                await this.mpv.setVolume(volume)
            }
            this.emitState("volume_change")
            return this.getState()
        })
    }

    setMute(muted: boolean): Promise<PlayerState> {
        return this.enqueue(async () => {
            if (typeof muted !== "boolean") {
                throw new PlayerError("Muted must be a boolean")
            }
            this.muted = muted
            if (this.mpvStarted) {
                await this.mpv.setMute(muted)
            }
            this.emitState("volume_change")
            return this.getState()
        })
    }

    async dispose(): Promise<void> {
        this.loadToken++
        this.mpvStarted = false
        this.activeSessionKey = null
        this.currentTrackEndTime = null
        this.trackBoundaryPending = false
        await this.mpv.dispose()
    }
}

export const playerService = new PlayerService()
