import { execFile, spawn } from "node:child_process"
import type { ChildProcess } from "node:child_process"
import crypto from "node:crypto"
import { EventEmitter } from "node:events"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { Transform } from "node:stream"
import type { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { promisify } from "node:util"
import { env } from "../config/env.js"
import { HttpError } from "../errors.js"
import {
    buildCdTocFromTrackStarts,
    computeMusicBrainzDiscId,
} from "./cd-metadata.js"
import type { CdToc } from "./cd-metadata.js"
import { DbService, dbService } from "./db.js"
import type { CdDiscRecord } from "./db.js"
import { normalizeExt } from "./music.js"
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
    toc?: CdToc
    cdTextAlbum?: string
    cdTextArtist?: string
    tracks: RawCdTrackProbe[]
}

export interface CdTrackDetail extends CdTrack {
    startTime: number
}

export interface CdMetadataTrackInput {
    track: number
    title: string
    artist?: string | null
}

export interface CdMetadataSaveInput {
    device?: string
    album?: string | null
    artist?: string | null
    metadataSource?: string
    tracks: CdMetadataTrackInput[]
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
    cover?: string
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
        const ioctlProbe = await this.probeDiscWithIoctl(device)
        if (ioctlProbe) {
            return ioctlProbe
        }

        const sockPath = path.join(
            os.tmpdir(),
            `music-center-cdprobe-${process.pid}-${crypto.randomUUID().slice(0, 8)}.sock`
        )
        unlinkSyncQuiet(sockPath)

        const proc = spawn(
            this.mpvPath,
            [
                "--idle=yes",
                "--pause=yes",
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

    private async probeDiscWithIoctl(device: string): Promise<RawDiscProbe | null> {
        const script = `
import fcntl, json, os, struct, sys

CDROMREADTOCHDR = 0x5305
CDROMREADTOCENTRY = 0x5306
CDROM_LBA = 0x01
CDROM_LEADOUT = 0xAA

dev = sys.argv[1]
fd = os.open(dev, os.O_RDONLY | os.O_NONBLOCK)
try:
    hdr = bytearray(2)
    fcntl.ioctl(fd, CDROMREADTOCHDR, hdr, True)
    first_track, last_track = struct.unpack("BB", hdr)

    def read_entry(track_no):
        buf = bytearray(struct.pack("BBBxiB3x", track_no, 0, CDROM_LBA, 0, 0))
        fcntl.ioctl(fd, CDROMREADTOCENTRY, buf, True)
        _, adr_ctrl, _, lba, _ = struct.unpack("BBBxiB3x", buf)
        ctrl = (adr_ctrl >> 4) & 0x0F if sys.byteorder == "little" else adr_ctrl & 0x0F
        return lba, bool(ctrl & 0x04)

    entries = []
    for t in range(first_track, last_track + 1):
        lba, is_data = read_entry(t)
        entries.append({"track": t, "lba": lba, "isData": is_data})

    leadout_lba, _ = read_entry(CDROM_LEADOUT)
    print(json.dumps({"firstTrack": first_track, "lastTrack": last_track, "leadOutLba": leadout_lba, "entries": entries}))
finally:
    os.close(fd)
`
        let stdout = ""
        try {
            const res = await execFileAsync("python3", ["-c", script, device], {
                timeout: 5000,
            })
            stdout = res.stdout
        } catch {
            return null
        }

        let parsed: {
            firstTrack: number
            lastTrack: number
            leadOutLba: number
            entries: Array<{ track: number; lba: number; isData: boolean }>
        }
        try {
            parsed = JSON.parse(stdout) as typeof parsed
        } catch {
            return null
        }

        if (!Array.isArray(parsed.entries) || parsed.entries.length === 0) {
            return null
        }

        const audioEntries: Array<{ track: number; lba: number }> = []
        let firstTrailingDataLba: number | null = null

        for (const entry of parsed.entries) {
            if (!entry.isData) {
                audioEntries.push({ track: entry.track, lba: entry.lba })
            } else if (audioEntries.length > 0 && firstTrailingDataLba === null) {
                firstTrailingDataLba = entry.lba
            }
        }

        if (audioEntries.length === 0) {
            return null
        }

        const PREGAP = 150
        const FPS = 75
        const trackOffsets = audioEntries.map((e) => e.lba + PREGAP)
        // MusicBrainz specification: for Enhanced CDs (CD-Extra) with trailing data session,
        // lead-out is 11400 frames (152s) before the first data track.
        const leadOutOffset =
            firstTrailingDataLba !== null
                ? firstTrailingDataLba + PREGAP - 11400
                : parsed.leadOutLba + PREGAP

        const firstOffset = trackOffsets[0]!
        const toc: CdToc = {
            firstTrack: audioEntries[0]!.track,
            lastTrack: audioEntries[audioEntries.length - 1]!.track,
            leadOutOffset,
            trackOffsets,
        }

        const tracks: RawCdTrackProbe[] = audioEntries.map((entry, idx) => {
            const offset = trackOffsets[idx]!
            const nextOffset =
                idx + 1 < trackOffsets.length ? trackOffsets[idx + 1]! : leadOutOffset
            return {
                track: entry.track,
                startTime: Math.max(0, (offset - firstOffset) / FPS),
                duration: Math.max(0, (nextOffset - offset) / FPS),
            }
        })

        const totalDuration = Math.max(0, (leadOutOffset - firstOffset) / FPS)
        return {
            totalDuration,
            toc,
            tracks,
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
    cover?: string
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
    storagePath?: string
    defaultDevice?: string
    watchDebounceMs?: number
    watchRetryDelayMs?: number
    watchMaxRetries?: number
}

export class CdService extends EventEmitter<CdServiceEvents> {
    private readonly backend: CdSystemBackend
    private readonly db: DbService
    private readonly coverDir: string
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
        this.coverDir = path.join(options.storagePath ?? env.storagePath, "cover")
        fs.mkdirSync(this.coverDir, { recursive: true })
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
        if (disc.cover) status.cover = disc.cover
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

        const promise = this.doResolveDisc(device).finally(() => {
            if (this.inFlightProbes.get(device) === promise) {
                this.inFlightProbes.delete(device)
            }
        })
        this.inFlightProbes.set(device, promise)
        return promise
    }

    private async doResolveDisc(device: string): Promise<CachedDisc | null> {

        const probe = await this.backend.probeDisc(device)
        if (!probe || probe.tracks.length === 0) {
            this.discCache.delete(device)
            return null
        }

        const toc =
            probe.toc ??
            buildCdTocFromTrackStarts(
                probe.tracks.map((t) => t.startTime),
                probe.totalDuration
            )
        const discId = computeMusicBrainzDiscId(toc)

        // 1. Check SQLite DB cache first
        const dbRecord: CdDiscRecord | null = this.db.getCdDisc(discId)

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
                    if (dbRecord.cover) detail.cover = dbRecord.cover
                    return detail
                }),
            }
            if (dbRecord.title) resolved.album = dbRecord.title
            if (dbRecord.artist) resolved.artist = dbRecord.artist
            if (dbRecord.cover) resolved.cover = dbRecord.cover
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

    async saveDiscMetadata(input: CdMetadataSaveInput): Promise<CdStatus> {
        const drives = await this.listDrives()
        if (drives.length === 0) {
            throw new HttpError(404, "No optical drive detected")
        }

        const preferred = input.device ?? this.defaultDevice
        const drive = preferred
            ? drives.find((d) => d.device === preferred)
            : drives[0]

        if (!drive) {
            throw new HttpError(404, `Optical drive not found: ${preferred}`)
        }

        const current = await this.resolveDisc(drive.device, false)
        if (!current || current.tracks.length === 0) {
            throw new HttpError(404, "No audio CD detected in drive")
        }

        const album = cleanMetadataString(input.album)
        const artist = cleanMetadataString(input.artist)
        const source = cleanMetadataString(input.metadataSource) ?? "manual"

        const trackMap = new Map<number, CdMetadataTrackInput>()
        for (const tr of input.tracks) {
            trackMap.set(tr.track, tr)
        }

        const existingDb = this.db.getCdDisc(current.discId)
        const preservedCover = existingDb?.cover ?? current.cover

        const toSave: CdDiscRecord = {
            discId: current.discId,
            trackCount: current.tracks.length,
            metadataSource: source,
            tracks: current.tracks.map((existing) => {
                const patch = trackMap.get(existing.track)
                const title =
                    cleanMetadataString(patch?.title) ??
                    existing.title ??
                    `Track ${existing.track}`
                const trackArtist =
                    patch && patch.artist !== undefined
                        ? cleanMetadataString(patch.artist)
                        : artist ?? existing.artist
                const record: {
                    trackNumber: number
                    title: string
                    artist?: string
                    duration: number
                } = {
                    trackNumber: existing.track,
                    title,
                    duration: existing.duration,
                }
                if (trackArtist) record.artist = trackArtist
                return record
            }),
        }
        if (album) toSave.title = album
        if (artist) toSave.artist = artist
        if (preservedCover) toSave.cover = preservedCover

        this.db.saveCdDisc(toSave)

        const updatedCached: CachedDisc = {
            discId: current.discId,
            metadataSource: source,
            tracks: current.tracks.map((existing) => {
                const saved = toSave.tracks.find((t) => t.trackNumber === existing.track)
                const detail: CdTrackDetail = {
                    source: "cd",
                    track: existing.track,
                    device: drive.device,
                    discId: current.discId,
                    title: saved?.title ?? `Track ${existing.track}`,
                    startTime: existing.startTime,
                    duration: existing.duration,
                }
                const trackArtist = saved?.artist ?? artist
                if (trackArtist) detail.artist = trackArtist
                if (album) detail.album = album
                if (preservedCover) detail.cover = preservedCover
                return detail
            }),
        }
        if (album) updatedCached.album = album
        if (artist) updatedCached.artist = artist
        if (preservedCover) updatedCached.cover = preservedCover

        this.discCache.set(drive.device, updatedCached)
        const status = await this.getStatus(drive.device, false)
        this.emit("change", status)
        return status
    }

    async uploadDiscCover(
        stream: Readable,
        rawExt: string,
        requestedDevice?: string
    ): Promise<CdStatus> {
        const ext = normalizeExt(rawExt)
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

        const current = await this.resolveDisc(drive.device, false)
        if (!current || current.tracks.length === 0) {
            throw new HttpError(404, "No audio CD detected in drive")
        }

        fs.mkdirSync(this.coverDir, { recursive: true })
        const tempPath = path.join(this.coverDir, `.upload-${crypto.randomUUID()}.tmp`)
        const hasher = crypto.createHash("sha256")
        let bytesWritten = 0

        const meter = new Transform({
            transform(chunk: Buffer, _enc, cb) {
                bytesWritten += chunk.length
                hasher.update(chunk)
                cb(null, chunk)
            },
        })

        try {
            await pipeline(stream, meter, fs.createWriteStream(tempPath))
            if (bytesWritten === 0) {
                throw new HttpError(400, "Empty upload body")
            }
            const fileName = `${hasher.digest("hex")}.${ext}`
            const finalPath = path.join(this.coverDir, fileName)
            if (fs.existsSync(finalPath)) {
                unlinkSyncQuiet(tempPath)
            } else {
                await fs.promises.rename(tempPath, finalPath)
            }

            const existingDb = this.db.getCdDisc(current.discId)
            const oldCover = existingDb?.cover ?? current.cover
            const toSave: CdDiscRecord = {
                discId: current.discId,
                trackCount: current.tracks.length,
                metadataSource: existingDb?.metadataSource ?? (current.metadataSource === "none" ? "manual" : current.metadataSource),
                cover: fileName,
                tracks: current.tracks.map((tr) => {
                    const rec: { trackNumber: number; title: string; artist?: string; duration: number } = {
                        trackNumber: tr.track,
                        title: tr.title ?? `Track ${tr.track}`,
                        duration: tr.duration,
                    }
                    if (tr.artist) rec.artist = tr.artist
                    return rec
                }),
            }
            if (existingDb?.title ?? current.album) toSave.title = existingDb?.title ?? current.album
            if (existingDb?.artist ?? current.artist) toSave.artist = existingDb?.artist ?? current.artist

            this.db.saveCdDisc(toSave)

            if (oldCover && oldCover !== fileName && this.db.countByCover(oldCover) === 0) {
                unlinkSyncQuiet(path.join(this.coverDir, oldCover))
            }

            const updatedCached: CachedDisc = {
                ...current,
                metadataSource: toSave.metadataSource,
                cover: fileName,
                tracks: current.tracks.map((tr) => ({ ...tr, cover: fileName })),
            }
            this.discCache.set(drive.device, updatedCached)
            const status = await this.getStatus(drive.device, false)
            this.emit("change", status)
            return status
        } catch (err) {
            unlinkSyncQuiet(tempPath)
            throw err
        }
    }

    async removeDiscCover(requestedDevice?: string): Promise<CdStatus> {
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

        const current = await this.resolveDisc(drive.device, false)
        if (!current || current.tracks.length === 0) {
            throw new HttpError(404, "No audio CD detected in drive")
        }

        const existingDb = this.db.getCdDisc(current.discId)
        const oldCover = existingDb?.cover ?? current.cover
        if (existingDb && existingDb.cover) {
            const { cover: _removed, ...rest } = existingDb
            this.db.saveCdDisc(rest)
        }

        if (oldCover && this.db.countByCover(oldCover) === 0) {
            unlinkSyncQuiet(path.join(this.coverDir, oldCover))
        }

        const { cover: _c, ...cachedWithoutCover } = current
        const updatedCached: CachedDisc = {
            ...cachedWithoutCover,
            tracks: current.tracks.map((tr) => {
                const { cover: _tc, ...restTr } = tr
                return restTr
            }),
        }
        this.discCache.set(drive.device, updatedCached)
        const status = await this.getStatus(drive.device, false)
        this.emit("change", status)
        return status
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
            "cdda-paranoia": String(env.cdParanoia),
            "cdda-skip": "yes",
            "demuxer-readahead-secs": "2",
            start: String(trackDetail.startTime),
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
        if (trackDetail.cover) track.cover = trackDetail.cover

        return {
            uri: "cdda://",
            mpvOptions,
            timeOffset: trackDetail.startTime,
            sessionKey: `cd:${device}:${disc.discId}`,
            track,
        }
    }
}

export const cdService = new CdService()
