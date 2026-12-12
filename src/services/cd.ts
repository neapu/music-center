import { execFile, spawn } from "node:child_process"
import type { ChildProcess } from "node:child_process"
import crypto from "node:crypto"
import { EventEmitter } from "node:events"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { env } from "../config/env.js"
import { HttpError } from "../errors.js"
import {
    CdMetadataService,
    buildCdTocFromTrackStarts,
    cdMetadataService,
    computeMusicBrainzDiscId,
} from "./cd-metadata.js"
import { DbService, dbService } from "./db.js"
import type { CdDiscRecord } from "./db.js"
import { PlayerError } from "./player.js"
import type {
    CdTrack,
    PlayRequest,
    PlaySource,
    PlaylistItem,
    PreparedPlaylist,
    ResolvedTrack,
    TrackSourceAdapter,
} from "./player.js"

const execFileAsync = promisify(execFile)

export interface CdDriveInfo {
    device: string
    vendor?: string
    model?: string
    transport?: string
    hasDisc: boolean
    hasAudio: boolean
    audioTrackCount: number
}

export interface RawCdTrackProbe {
    track: number
    startTime: number
    duration: number
    cdTextTitle?: string
    cdTextArtist?: string
}

export interface RawDiscProbe {
    totalDuration: number
    cdTextAlbum?: string
    cdTextArtist?: string
    tracks: RawCdTrackProbe[]
}

export interface CdTrackDetail extends CdTrack {
    startTime: number
}

export interface CdStatus {
    connected: boolean
    drives: CdDriveInfo[]
    activeDevice: string | null
    hasDisc: boolean
    hasAudio: boolean
    discId: string | null
    album?: string
    artist?: string
    metadataSource?: string
    tracks: CdTrackDetail[]
}

export interface CdWatchEvent {
    action: "add" | "remove" | "change"
    device?: string
}

export interface CdSystemBackend {
    listDrives(): Promise<CdDriveInfo[]>
    probeDisc(device: string): Promise<RawDiscProbe | null>
    eject(device: string): Promise<void>
    watch?(onChange: (event: CdWatchEvent) => void): () => void
}

interface LsblkDevice {
    path?: string
    type?: string
    model?: string | null
    vendor?: string | null
    tran?: string | null
}

interface LsblkOutput {
    blockdevices?: LsblkDevice[]
}

interface MpvChapter {
    title?: string
    time?: number
}

function unlinkSyncQuiet(filePath: string): void {
    try {
        fs.unlinkSync(filePath)
    } catch {
        // Ignore
    }
}

function parseUdevProperties(stdout: string): Record<string, string> {
    const props: Record<string, string> = {}
    for (const rawLine of stdout.split(/\r?\n/)) {
        const line = rawLine.trim()
        if (!line) continue
        const eq = line.indexOf("=")
        if (eq === -1) continue
        props[line.slice(0, eq)] = line.slice(eq + 1)
    }
    return props
}

function cleanMetadataString(value: unknown): string | undefined {
    if (typeof value !== "string") return undefined
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : undefined
}

export class LinuxCdSystemBackend implements CdSystemBackend {
    private readonly mpvPath: string

    constructor(mpvPath: string = env.mpvPath) {
        this.mpvPath = mpvPath
    }

    async listDrives(): Promise<CdDriveInfo[]> {
        let stdout = ""
        try {
            const res = await execFileAsync("lsblk", [
                "-J",
                "-d",
                "-o",
                "PATH,TYPE,MODEL,VENDOR,TRAN",
            ])
            stdout = res.stdout
        } catch {
            return []
        }

        let parsed: LsblkOutput
        try {
            parsed = JSON.parse(stdout) as LsblkOutput
        } catch {
            return []
        }

        const romDevices = (parsed.blockdevices ?? []).filter(
            (d) => d.type === "rom" && typeof d.path === "string" && d.path.length > 0
        )

        const drives: CdDriveInfo[] = []
        for (const dev of romDevices) {
            const devicePath = dev.path!
            let props: Record<string, string> = {}
            try {
                const udev = await execFileAsync("udevadm", [
                    "info",
                    "--query=property",
                    `--name=${devicePath}`,
                ])
                props = parseUdevProperties(udev.stdout)
            } catch {
                // Keep the drive detected by lsblk even if udevadm fails
                props = {}
            }

            const hasDisc = props.ID_CDROM_MEDIA === "1"
            const audioTrackCount = Number(props.ID_CDROM_MEDIA_TRACK_COUNT_AUDIO ?? 0)
            const hasAudio = hasDisc && Number.isFinite(audioTrackCount) && audioTrackCount > 0

            const info: CdDriveInfo = {
                device: devicePath,
                hasDisc,
                hasAudio,
                audioTrackCount: Number.isFinite(audioTrackCount) ? audioTrackCount : 0,
            }
            const vendor = cleanMetadataString(dev.vendor) ?? cleanMetadataString(props.ID_VENDOR)
            const model = cleanMetadataString(dev.model) ?? cleanMetadataString(props.ID_MODEL)
            const transport = cleanMetadataString(dev.tran) ?? cleanMetadataString(props.ID_BUS)
            if (vendor) info.vendor = vendor
            if (model) info.model = model
            if (transport) info.transport = transport
            drives.push(info)
        }

        return drives
    }

    async probeDisc(device: string): Promise<RawDiscProbe | null> {
        const sockPath = path.join(
            os.tmpdir(),
            `music-center-cdprobe-${process.pid}-${crypto.randomUUID().slice(0, 8)}.sock`
        )
        unlinkSyncQuiet(sockPath)

        const proc = spawn(
            this.mpvPath,
            [
                "--idle=yes",
                "--no-video",
                "--no-terminal",
                "--audio-display=no",
                "--ao=null",
                `--input-ipc-server=${sockPath}`,
            ],
            { stdio: ["ignore", "ignore", "pipe"] }
        )

        let socket: net.Socket | null = null
        let exited = false
        const stderrChunks: string[] = []
        proc.stderr?.on("data", (chunk: Buffer) => {
            if (stderrChunks.length < 30) {
                stderrChunks.push(chunk.toString("utf-8"))
            }
        })
        proc.once("exit", () => {
            exited = true
        })

        try {
            socket = await this.connectProbeSocket(sockPath, () => exited, 8000)

            // Probe without cdda-cdtext first so drives that stall on CD-TEXT SCSI
            // commands still return the TOC immediately.
            const first = await this.loadAndProbeOnSocket(
                socket,
                { "cdda-device": device },
                15000
            )
            if (first.probe) return first.probe

            // Retry once in case the first open cleared SCSI UNIT ATTENTION
            let secondReason = "skipped"
            if (!exited && !socket.destroyed) {
                const second = await this.loadAndProbeOnSocket(
                    socket,
                    { "cdda-device": device },
                    15000
                )
                if (second.probe) return second.probe
                secondReason = second.reason ?? "unknown"
            }

            const detail = stderrChunks.join("").trim()
            console.warn(
                `[CD] probeDisc returned null for ${device} (attempt1=${first.reason ?? "unknown"}, attempt2=${secondReason})${detail ? ` stderr=${detail}` : ""}`
            )
            return null
        } catch (err) {
            const detail = stderrChunks.join("").trim()
            const msg = err instanceof Error ? err.message : String(err)
            console.warn(
                `[CD] probeDisc failed for ${device}: ${msg}${detail ? ` (${detail})` : ""}`
            )
            return null
        } finally {
            if (socket && !socket.destroyed) {
                try {
                    socket.write(JSON.stringify({ command: ["quit"] }) + "\n")
                } catch {
                    // Ignore
                }
                socket.destroy()
            }
            if (!exited && proc.exitCode === null && proc.signalCode === null) {
                try {
                    proc.kill("SIGTERM")
                } catch {
                    // Ignore
                }
            }
            unlinkSyncQuiet(sockPath)
        }
    }

    private connectProbeSocket(
        sockPath: string,
        hasExited: () => boolean,
        timeoutMs: number
    ): Promise<net.Socket> {
        const deadline = Date.now() + timeoutMs
        return new Promise<net.Socket>((resolve, reject) => {
            const attempt = () => {
                if (hasExited()) {
                    reject(new Error("mpv probe exited before socket opened"))
                    return
                }
                if (Date.now() > deadline) {
                    reject(new Error("Timed out waiting for mpv probe socket"))
                    return
                }
                const sock = net.createConnection(sockPath)
                const onConnect = () => {
                    sock.removeListener("error", onError)
                    resolve(sock)
                }
                const onError = () => {
                    sock.destroy()
                    setTimeout(attempt, 30)
                }
                sock.once("connect", onConnect)
                sock.once("error", onError)
            }
            attempt()
        })
    }

    private loadAndProbeOnSocket(
        socket: net.Socket,
        mpvOptions: Record<string, string>,
        timeoutMs: number
    ): Promise<{ probe: RawDiscProbe | null; reason?: string }> {
        return new Promise<{ probe: RawDiscProbe | null; reason?: string }>((resolve) => {
            let buffer = ""
            let nextId = 1
            let settled = false
            const pending = new Map<number, (msg: { data?: unknown; error?: string }) => void>()

            const cleanup = () => {
                clearTimeout(timer)
                socket.off("data", onData)
                socket.off("close", onClose)
                socket.off("error", onError)
            }

            const finish = (probe: RawDiscProbe | null, reason?: string) => {
                if (settled) return
                settled = true
                cleanup()
                resolve(reason ? { probe, reason } : { probe })
            }

            const timer = setTimeout(() => {
                finish(null, `timeout(${timeoutMs}ms)`)
            }, timeoutMs)

            const sendCommand = (command: unknown[]) =>
                new Promise<unknown>((res, rej) => {
                    const id = nextId++
                    pending.set(id, (msg) => {
                        if (msg.error && msg.error !== "success") {
                            rej(new Error(msg.error))
                        } else {
                            res(msg.data)
                        }
                    })
                    socket.write(JSON.stringify({ command, request_id: id }) + "\n")
                })

            const readProperties = async () => {
                try {
                    let chapters: MpvChapter[] = []
                    let totalDuration = 0

                    // Allow brief settling time for chapter-list / duration after file-loaded
                    for (let attempt = 0; attempt < 10; attempt++) {
                        const [chaptersRaw, durationRaw] = await Promise.all([
                            sendCommand(["get_property", "chapter-list"]).catch(() => []),
                            sendCommand(["get_property", "duration"]).catch(() => 0),
                        ])
                        chapters = Array.isArray(chaptersRaw) ? (chaptersRaw as MpvChapter[]) : []
                        totalDuration =
                            typeof durationRaw === "number" && Number.isFinite(durationRaw)
                                ? durationRaw
                                : 0
                        if (chapters.length > 0 && totalDuration > 0) break
                        await new Promise((r) => setTimeout(r, 150))
                    }

                    if (chapters.length === 0 || totalDuration <= 0) {
                        finish(
                            null,
                            `empty_toc(chapters=${chapters.length},duration=${totalDuration})`
                        )
                        return
                    }

                    const metadataRaw = await sendCommand(["get_property", "metadata"]).catch(
                        () => ({})
                    )
                    const meta =
                        typeof metadataRaw === "object" && metadataRaw !== null
                            ? (metadataRaw as Record<string, unknown>)
                            : {}

                    const cdTextAlbum =
                        cleanMetadataString(meta.album) ?? cleanMetadataString(meta.title)
                    const cdTextArtist =
                        cleanMetadataString(meta.artist) ??
                        cleanMetadataString(meta.album_artist) ??
                        cleanMetadataString(meta.performer)

                    const tracks: RawCdTrackProbe[] = chapters.map((ch, idx) => {
                        const startTime =
                            typeof ch.time === "number" && Number.isFinite(ch.time) ? ch.time : 0
                        const nextStart =
                            idx + 1 < chapters.length &&
                            typeof chapters[idx + 1]?.time === "number"
                                ? chapters[idx + 1]!.time!
                                : totalDuration
                        const duration = Math.max(0, nextStart - startTime)
                        const rawTitle = cleanMetadataString(ch.title)
                        const isGeneric =
                            rawTitle !== undefined && /^track\s*\d+$/i.test(rawTitle)

                        const item: RawCdTrackProbe = {
                            track: idx + 1,
                            startTime,
                            duration,
                        }
                        if (rawTitle && !isGeneric) {
                            item.cdTextTitle = rawTitle
                        }
                        if (cdTextArtist) {
                            item.cdTextArtist = cdTextArtist
                        }
                        return item
                    })

                    const probe: RawDiscProbe = {
                        totalDuration,
                        tracks,
                    }
                    if (cdTextAlbum) probe.cdTextAlbum = cdTextAlbum
                    if (cdTextArtist) probe.cdTextArtist = cdTextArtist
                    finish(probe)
                } catch (err) {
                    finish(null, `read_error(${err instanceof Error ? err.message : String(err)})`)
                }
            }

            const onData = (chunk: Buffer) => {
                buffer += chunk.toString("utf-8")
                let idx = buffer.indexOf("\n")
                while (idx !== -1) {
                    const line = buffer.slice(0, idx).trim()
                    buffer = buffer.slice(idx + 1)
                    if (line) {
                        try {
                            const msg = JSON.parse(line) as {
                                request_id?: number
                                data?: unknown
                                error?: string
                                event?: string
                                reason?: string
                                file_error?: string
                            }
                            if (typeof msg.request_id === "number") {
                                const cb = pending.get(msg.request_id)
                                if (cb) {
                                    pending.delete(msg.request_id)
                                    cb(msg)
                                }
                            } else if (msg.event === "file-loaded") {
                                void readProperties()
                            } else if (
                                msg.event === "end-file" &&
                                msg.reason !== "stop"
                            ) {
                                finish(
                                    null,
                                    `end-file(reason=${msg.reason ?? "unknown"},file_error=${msg.file_error ?? "none"})`
                                )
                            }
                        } catch {
                            // Ignore malformed line
                        }
                    }
                    idx = buffer.indexOf("\n")
                }
            }

            const onClose = () => finish(null, "socket_closed")
            const onError = (err: Error) => finish(null, `socket_error(${err.message})`)

            socket.on("data", onData)
            socket.on("close", onClose)
            socket.on("error", onError)

            void sendCommand(["loadfile", "cdda://", "replace", -1, mpvOptions]).catch((err) => {
                finish(null, `loadfile_rejected(${err instanceof Error ? err.message : String(err)})`)
            })
        })
    }

    async eject(device: string): Promise<void> {
        await execFileAsync("eject", [device])
    }

    watch(onChange: (event: CdWatchEvent) => void): () => void {
        let proc: ChildProcess | null = null
        try {
            proc = spawn("udevadm", ["monitor", "--udev", "--subsystem-match=block"], {
                stdio: ["ignore", "pipe", "ignore"],
            })
        } catch {
            return () => {}
        }

        let buf = ""
        proc.stdout?.on("data", (chunk: Buffer) => {
            buf += chunk.toString("utf-8")
            let idx = buf.indexOf("\n")
            while (idx !== -1) {
                const line = buf.slice(0, idx).trim()
                buf = buf.slice(idx + 1)
                // Example: UDEV  [1234.567] change   /devices/.../block/sr0 (block)
                const match = /^UDEV\s+\[[^\]]+\]\s+(add|remove|change)\s+(\S+)/.exec(line)
                if (match) {
                    const action = match[1] as "add" | "remove" | "change"
                    const devPath = match[2] ?? ""
                    const srMatch = /\/(sr\d+)$/.exec(devPath)
                    if (srMatch) {
                        onChange({ action, device: `/dev/${srMatch[1]}` })
                    }
                }
                idx = buf.indexOf("\n")
            }
        })

        proc.on("error", () => {
            // Ignore monitor errors on unsupported environments
        })

        return () => {
            if (proc && proc.exitCode === null && proc.signalCode === null) {
                try {
                    proc.kill("SIGTERM")
                } catch {
                    // Ignore
                }
            }
            proc = null
        }
    }
}

interface CachedDisc {
    discId: string
    album?: string
    artist?: string
    metadataSource: string
    tracks: CdTrackDetail[]
}

export interface CdServiceEvents {
    change: [status: CdStatus]
    removed: [device: string]
}

export interface CdServiceOptions {
    backend?: CdSystemBackend
    db?: DbService
    metadataService?: CdMetadataService
    defaultDevice?: string
    watchDebounceMs?: number
    watchRetryDelayMs?: number
    watchMaxRetries?: number
}

export class CdService extends EventEmitter<CdServiceEvents> {
    private readonly backend: CdSystemBackend
    private readonly db: DbService
    private readonly metadata: CdMetadataService
    private readonly defaultDevice?: string
    private readonly watchDebounceMs: number
    private readonly watchRetryDelayMs: number
    private readonly watchMaxRetries: number

    private readonly discCache = new Map<string, CachedDisc>()
    private readonly inFlightProbes = new Map<string, Promise<CachedDisc | null>>()
    private stopWatchFn: (() => void) | null = null
    private watchTimer: NodeJS.Timeout | null = null
    private watchGeneration = 0

    constructor(options: CdServiceOptions = {}) {
        super()
        this.backend = options.backend ?? new LinuxCdSystemBackend()
        this.db = options.db ?? dbService
        this.metadata = options.metadataService ?? cdMetadataService
        this.defaultDevice = options.defaultDevice ?? env.cdDevice
        this.watchDebounceMs = options.watchDebounceMs ?? 800
        this.watchRetryDelayMs = options.watchRetryDelayMs ?? 1500
        this.watchMaxRetries = options.watchMaxRetries ?? 4
    }

    async listDrives(): Promise<CdDriveInfo[]> {
        return this.backend.listDrives()
    }

    invalidateCache(device?: string): void {
        if (device) {
            this.discCache.delete(device)
        } else {
            this.discCache.clear()
        }
    }

    async getStatus(requestedDevice?: string, refresh = false): Promise<CdStatus> {
        const drives = await this.listDrives()
        if (drives.length === 0) {
            this.discCache.clear()
            return {
                connected: false,
                drives: [],
                activeDevice: null,
                hasDisc: false,
                hasAudio: false,
                discId: null,
                tracks: [],
            }
        }

        const preferred = requestedDevice ?? this.defaultDevice
        const drive = preferred
            ? drives.find((d) => d.device === preferred)
            : drives[0]

        if (!drive) {
            return {
                connected: false,
                drives,
                activeDevice: null,
                hasDisc: false,
                hasAudio: false,
                discId: null,
                tracks: [],
            }
        }

        // Always attempt to probe the connected drive directly rather than relying
        // solely on udev ID_CDROM_MEDIA flags, which may lag or be absent on USB drives.
        const disc = await this.resolveDisc(drive.device, refresh)
        if (!disc) {
            this.discCache.delete(drive.device)
            return {
                connected: true,
                drives,
                activeDevice: drive.device,
                hasDisc: drive.hasDisc,
                hasAudio: false,
                discId: null,
                tracks: [],
            }
        }

        // Sync probed disc state back onto the drive entry
        drive.hasDisc = true
        drive.hasAudio = true
        drive.audioTrackCount = disc.tracks.length

        const status: CdStatus = {
            connected: true,
            drives,
            activeDevice: drive.device,
            hasDisc: true,
            hasAudio: true,
            discId: disc.discId,
            metadataSource: disc.metadataSource,
            tracks: disc.tracks.map((t) => ({ ...t })),
        }
        if (disc.album) status.album = disc.album
        if (disc.artist) status.artist = disc.artist
        return status
    }

    async resolveDisc(device: string, refresh = false): Promise<CachedDisc | null> {
        if (!refresh) {
            const cached = this.discCache.get(device)
            if (cached) return cached
        }

        const existing = this.inFlightProbes.get(device)
        if (existing && !refresh) {
            return existing
        }

        const promise = this.doResolveDisc(device, refresh).finally(() => {
            if (this.inFlightProbes.get(device) === promise) {
                this.inFlightProbes.delete(device)
            }
        })
        this.inFlightProbes.set(device, promise)
        return promise
    }

    private async doResolveDisc(device: string, refresh: boolean): Promise<CachedDisc | null> {

        const probe = await this.backend.probeDisc(device)
        if (!probe || probe.tracks.length === 0) {
            this.discCache.delete(device)
            return null
        }

        const toc = buildCdTocFromTrackStarts(
            probe.tracks.map((t) => t.startTime),
            probe.totalDuration
        )
        const discId = computeMusicBrainzDiscId(toc)

        // 1. Check SQLite DB cache first (unless refresh=true)
        let dbRecord: CdDiscRecord | null = refresh ? null : this.db.getCdDisc(discId)

        // 2. If not in DB, query online metadata source and persist to DB on hit
        if (!dbRecord) {
            const online = await this.metadata.lookup(toc, discId)
            if (online) {
                const toSave: CdDiscRecord = {
                    discId,
                    trackCount: probe.tracks.length,
                    metadataSource: online.source,
                    tracks: probe.tracks.map((pt) => {
                        const match = online.tracks.find((ot) => ot.trackNumber === pt.track)
                        const tr = {
                            trackNumber: pt.track,
                            title: match?.title ?? `Track ${pt.track}`,
                            duration: pt.duration,
                        } as { trackNumber: number; title: string; artist?: string; duration: number }
                        const artist = match?.artist ?? online.artist
                        if (artist) tr.artist = artist
                        return tr
                    }),
                }
                if (online.album) toSave.title = online.album
                if (online.artist) toSave.artist = online.artist

                this.db.saveCdDisc(toSave)
                dbRecord = toSave
            }
        }

        let resolved: CachedDisc
        if (dbRecord) {
            resolved = {
                discId,
                metadataSource: dbRecord.metadataSource,
                tracks: probe.tracks.map((pt) => {
                    const saved = dbRecord.tracks.find((t) => t.trackNumber === pt.track)
                    const detail: CdTrackDetail = {
                        source: "cd",
                        track: pt.track,
                        device,
                        discId,
                        title: saved?.title ?? `Track ${pt.track}`,
                        startTime: pt.startTime,
                        duration: pt.duration,
                    }
                    const artist = saved?.artist ?? dbRecord.artist
                    if (artist) detail.artist = artist
                    if (dbRecord.title) detail.album = dbRecord.title
                    return detail
                }),
            }
            if (dbRecord.title) resolved.album = dbRecord.title
            if (dbRecord.artist) resolved.artist = dbRecord.artist
        } else {
            // 3. Fallback to CD-TEXT (or generic Track N), do not pollute DB
            const hasCdText = Boolean(
                probe.cdTextAlbum ||
                    probe.cdTextArtist ||
                    probe.tracks.some((t) => t.cdTextTitle || t.cdTextArtist)
            )
            resolved = {
                discId,
                metadataSource: hasCdText ? "cdtext" : "none",
                tracks: probe.tracks.map((pt) => {
                    const detail: CdTrackDetail = {
                        source: "cd",
                        track: pt.track,
                        device,
                        discId,
                        title: pt.cdTextTitle ?? `Track ${pt.track}`,
                        startTime: pt.startTime,
                        duration: pt.duration,
                    }
                    const artist = pt.cdTextArtist ?? probe.cdTextArtist
                    if (artist) detail.artist = artist
                    if (probe.cdTextAlbum) detail.album = probe.cdTextAlbum
                    return detail
                }),
            }
            if (probe.cdTextAlbum) resolved.album = probe.cdTextAlbum
            if (probe.cdTextArtist) resolved.artist = probe.cdTextArtist
        }

        this.discCache.set(device, resolved)
        return resolved
    }

    async eject(requestedDevice?: string): Promise<string> {
        const drives = await this.listDrives()
        if (drives.length === 0) {
            throw new HttpError(404, "No optical drive detected")
        }

        const preferred = requestedDevice ?? this.defaultDevice
        const drive = preferred
            ? drives.find((d) => d.device === preferred)
            : drives[0]

        if (!drive) {
            throw new HttpError(404, `Optical drive not found: ${preferred}`)
        }

        this.discCache.delete(drive.device)
        await this.backend.eject(drive.device)
        this.emit("removed", drive.device)
        const status = await this.getStatus(drive.device)
        this.emit("change", status)
        return drive.device
    }

    startWatching(): void {
        if (this.stopWatchFn || !this.backend.watch) return
        this.stopWatchFn = this.backend.watch((event) => {
            if (event.device) {
                this.discCache.delete(event.device)
            } else {
                this.discCache.clear()
            }

            if (event.action === "remove" && event.device) {
                this.emit("removed", event.device)
            }

            if (this.watchTimer) {
                clearTimeout(this.watchTimer)
            }
            const gen = ++this.watchGeneration
            this.watchTimer = setTimeout(() => {
                this.watchTimer = null
                void this.handleWatchRefresh(event, gen)
            }, this.watchDebounceMs)
        })
    }

    private async handleWatchRefresh(event: CdWatchEvent, gen: number): Promise<void> {
        try {
            const maxAttempts =
                event.action === "remove" ? 1 : Math.max(1, this.watchMaxRetries)

            let status = await this.getStatus(undefined, true)
            if (gen !== this.watchGeneration) return

            if (
                event.action === "change" &&
                event.device &&
                (!status.connected || !status.hasDisc || !status.hasAudio)
            ) {
                this.emit("removed", event.device)
            }
            this.emit("change", status)

            // Newly inserted CDs can take several seconds for the USB drive to spin up
            // and expose the TOC. Retry probing until tracks appear or retries exhaust.
            for (let attempt = 1; attempt < maxAttempts; attempt++) {
                if (gen !== this.watchGeneration) return
                if (!status.connected || status.hasAudio) return

                await new Promise((r) => setTimeout(r, this.watchRetryDelayMs))
                if (gen !== this.watchGeneration) return

                status = await this.getStatus(undefined, true)
                if (gen !== this.watchGeneration) return

                if (status.hasAudio) {
                    this.emit("change", status)
                    return
                }
            }
        } catch {
            // Ignore transient errors while device is settling
        }
    }

    stopWatching(): void {
        this.watchGeneration++
        if (this.watchTimer) {
            clearTimeout(this.watchTimer)
            this.watchTimer = null
        }
        if (this.stopWatchFn) {
            this.stopWatchFn()
            this.stopWatchFn = null
        }
    }
}

export class CdTrackSource implements TrackSourceAdapter {
    readonly source: PlaySource = "cd"

    constructor(private readonly cd: CdService = cdService) {}

    async preparePlaylist(req: PlayRequest): Promise<PreparedPlaylist> {
        const drives = await this.cd.listDrives()
        if (drives.length === 0) {
            throw new PlayerError("No optical drive detected")
        }

        const drive = req.device
            ? drives.find((d) => d.device === req.device)
            : drives[0]

        if (!drive) {
            throw new PlayerError(`Optical drive not found: ${req.device}`)
        }

        const disc = await this.cd.resolveDisc(drive.device)
        if (!disc || disc.tracks.length === 0) {
            if (!drive.hasDisc) {
                throw new PlayerError(`No disc inserted in ${drive.device}`)
            }
            throw new PlayerError(`No audio tracks found on disc in ${drive.device}`)
        }

        const totalTracks = disc.tracks.length
        let items: number[]

        if (req.playlist === undefined) {
            items = disc.tracks.map((t) => t.track)
        } else {
            if (!Array.isArray(req.playlist) || req.playlist.length === 0) {
                throw new PlayerError("CD playlist must be a non-empty array of track numbers")
            }
            items = []
            for (const raw of req.playlist) {
                const trackNum = typeof raw === "number" ? raw : Number(raw)
                if (!Number.isInteger(trackNum) || trackNum < 1 || trackNum > totalTracks) {
                    throw new PlayerError(
                        `Invalid CD track number: ${String(raw)} (disc has ${totalTracks} tracks)`
                    )
                }
                items.push(trackNum)
            }
        }

        return {
            items,
            context: {
                device: drive.device,
                totalTracks,
            },
        }
    }

    async resolveTrack(
        item: PlaylistItem,
        context?: Record<string, unknown>
    ): Promise<ResolvedTrack> {
        const device = typeof context?.device === "string" ? context.device : undefined
        if (!device) {
            throw new PlayerError("Missing optical drive device in CD context")
        }

        const disc = await this.cd.resolveDisc(device)
        if (!disc || disc.tracks.length === 0) {
            throw new PlayerError(`CD disc is no longer available on ${device}`)
        }

        const trackNum = Number(item)
        const trackDetail = disc.tracks.find((t) => t.track === trackNum)
        if (!trackDetail) {
            throw new PlayerError(`CD track ${trackNum} not found on ${device}`)
        }

        const mpvOptions: Record<string, string> = {
            "cdda-device": device,
            start: `#${trackNum}`,
        }
        if (trackNum < disc.tracks.length) {
            mpvOptions.end = `#${trackNum + 1}`
        }

        const track: CdTrack = {
            source: "cd",
            track: trackDetail.track,
            device,
            duration: trackDetail.duration,
        }
        if (trackDetail.discId) track.discId = trackDetail.discId
        if (trackDetail.title) track.title = trackDetail.title
        if (trackDetail.artist) track.artist = trackDetail.artist
        if (trackDetail.album) track.album = trackDetail.album

        return {
            uri: "cdda://",
            mpvOptions,
            timeOffset: trackDetail.startTime,
            track,
        }
    }
}

export const cdService = new CdService()
