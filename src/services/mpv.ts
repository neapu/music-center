import { spawn } from "node:child_process"
import type { ChildProcess } from "node:child_process"
import crypto from "node:crypto"
import { EventEmitter } from "node:events"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { env } from "../config/env.js"

export type MpvEndFileReason = "eof" | "stop" | "quit" | "error" | "redirect" | "unknown"

export interface MpvEndFileEvent {
    reason: MpvEndFileReason
    fileError?: string
}

export interface MpvLoadOptions {
    mpvOptions?: Record<string, string>
}

export interface MpvBackendEvents {
    "time-pos": [position: number]
    duration: [duration: number]
    pause: [paused: boolean]
    volume: [volume: number]
    mute: [muted: boolean]
    "end-file": [event: MpvEndFileEvent]
    error: [error: Error]
    exit: [info: { code: number | null; signal: NodeJS.Signals | null }]
}

export interface MpvBackend extends EventEmitter<MpvBackendEvents> {
    start(): Promise<void>
    loadFile(uri: string, options?: MpvLoadOptions): Promise<void>
    setPause(paused: boolean): Promise<void>
    stop(): Promise<void>
    seek(position: number): Promise<void>
    setVolume(volume: number): Promise<void>
    setMute(muted: boolean): Promise<void>
    dispose(): Promise<void>
}

export interface MpvClientOptions {
    mpvPath?: string
    extraArgs?: string[]
    socketPath?: string
    connectTimeoutMs?: number
}

interface PendingRequest {
    resolve: (data: unknown) => void
    reject: (err: Error) => void
    timer: NodeJS.Timeout
}

interface MpvIpcMessage {
    request_id?: number
    error?: string
    data?: unknown
    event?: string
    name?: string
    reason?: string
    file_error?: string
}

const VALID_END_REASONS = new Set<MpvEndFileReason>([
    "eof",
    "stop",
    "quit",
    "error",
    "redirect",
    "unknown",
])

function normalizeEndReason(raw: unknown): MpvEndFileReason {
    if (typeof raw === "string" && VALID_END_REASONS.has(raw as MpvEndFileReason)) {
        return raw as MpvEndFileReason
    }
    return "unknown"
}

function unlinkSyncQuiet(filePath: string): void {
    try {
        fs.unlinkSync(filePath)
    } catch {
        // Ignore ENOENT or already removed socket
    }
}

export class MpvClient extends EventEmitter<MpvBackendEvents> implements MpvBackend {
    private readonly mpvPath: string
    private readonly extraArgs: string[]
    private readonly customSocketPath?: string
    private readonly connectTimeoutMs: number

    private proc: ChildProcess | null = null
    private socket: net.Socket | null = null
    private socketPath: string | null = null
    private startPromise: Promise<void> | null = null
    private readBuffer = ""
    private nextRequestId = 1
    private readonly pending = new Map<number, PendingRequest>()
    private disposing = false
    private stderrChunks: string[] = []

    constructor(options: MpvClientOptions = {}) {
        super()
        this.mpvPath = options.mpvPath ?? env.mpvPath
        this.extraArgs = options.extraArgs ?? []
        this.customSocketPath = options.socketPath
        this.connectTimeoutMs = options.connectTimeoutMs ?? 5000
    }

    get currentSocketPath(): string | null {
        return this.socketPath
    }

    async start(): Promise<void> {
        if (this.proc && this.socket && !this.socket.destroyed) {
            return
        }
        if (this.startPromise) {
            return this.startPromise
        }
        this.disposing = false
        this.startPromise = this.doStart().finally(() => {
            this.startPromise = null
        })
        return this.startPromise
    }

    private async doStart(): Promise<void> {
        const sockPath =
            this.customSocketPath ??
            path.join(os.tmpdir(), `music-center-mpv-${process.pid}-${crypto.randomUUID().slice(0, 8)}.sock`)
        unlinkSyncQuiet(sockPath)
        this.socketPath = sockPath
        this.stderrChunks = []

        const args = [
            "--idle=yes",
            "--no-video",
            "--no-terminal",
            "--audio-display=no",
            `--input-ipc-server=${sockPath}`,
            ...this.extraArgs,
        ]

        const proc = spawn(this.mpvPath, args, {
            stdio: ["ignore", "ignore", "pipe"],
        })
        this.proc = proc

        let earlyExitError: Error | null = null
        proc.stderr?.on("data", (chunk: Buffer) => {
            if (this.stderrChunks.length < 20) {
                this.stderrChunks.push(chunk.toString("utf-8"))
            }
        })

        proc.on("error", (err) => {
            earlyExitError = err
            if (!this.disposing) {
                this.emit("error", err)
            }
        })

        proc.on("exit", (code, signal) => {
            const detail = this.stderrChunks.join("").trim()
            if (!earlyExitError) {
                earlyExitError = new Error(
                    `mpv exited unexpectedly (code=${code}, signal=${signal})${detail ? `: ${detail}` : ""}`
                )
            }
            const wasCurrent = this.proc === proc
            if (wasCurrent) {
                this.cleanupConnection(earlyExitError)
                this.proc = null
                if (this.socketPath) {
                    unlinkSyncQuiet(this.socketPath)
                }
                if (!this.disposing) {
                    this.emit("exit", { code, signal })
                }
            }
        })

        try {
            const socket = await this.connectSocketWithRetry(sockPath, () => earlyExitError)
            this.socket = socket
            this.readBuffer = ""

            socket.on("data", (chunk: Buffer) => {
                this.handleData(chunk)
            })
            socket.on("error", (err) => {
                if (!this.disposing) {
                    this.emit("error", err)
                }
            })
            socket.on("close", () => {
                this.rejectAllPending(new Error("mpv IPC socket closed"))
                if (this.socket === socket) {
                    this.socket = null
                }
            })

            await this.command(["observe_property", 1, "time-pos"])
            await this.command(["observe_property", 2, "duration"])
            await this.command(["observe_property", 3, "pause"])
            await this.command(["observe_property", 4, "volume"])
            await this.command(["observe_property", 5, "mute"])
        } catch (err) {
            await this.dispose()
            throw err
        }
    }

    private connectSocketWithRetry(
        sockPath: string,
        getEarlyError: () => Error | null
    ): Promise<net.Socket> {
        const deadline = Date.now() + this.connectTimeoutMs

        return new Promise<net.Socket>((resolve, reject) => {
            const attempt = () => {
                const early = getEarlyError()
                if (early) {
                    reject(early)
                    return
                }
                if (Date.now() > deadline) {
                    reject(new Error(`Timed out waiting for mpv IPC socket at ${sockPath}`))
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

    private handleData(chunk: Buffer): void {
        this.readBuffer += chunk.toString("utf-8")
        let newlineIdx = this.readBuffer.indexOf("\n")
        while (newlineIdx !== -1) {
            const line = this.readBuffer.slice(0, newlineIdx).trim()
            this.readBuffer = this.readBuffer.slice(newlineIdx + 1)
            if (line.length > 0) {
                this.handleLine(line)
            }
            newlineIdx = this.readBuffer.indexOf("\n")
        }
    }

    private handleLine(line: string): void {
        let msg: MpvIpcMessage
        try {
            msg = JSON.parse(line) as MpvIpcMessage
        } catch {
            return
        }

        if (typeof msg.request_id === "number") {
            const req = this.pending.get(msg.request_id)
            if (req) {
                clearTimeout(req.timer)
                this.pending.delete(msg.request_id)
                if (msg.error && msg.error !== "success") {
                    req.reject(new Error(`mpv command error: ${msg.error}`))
                } else {
                    req.resolve(msg.data)
                }
            }
            return
        }

        if (msg.event === "property-change" && typeof msg.name === "string") {
            switch (msg.name) {
                case "time-pos":
                    if (typeof msg.data === "number" && Number.isFinite(msg.data)) {
                        this.emit("time-pos", msg.data)
                    }
                    break
                case "duration":
                    if (typeof msg.data === "number" && Number.isFinite(msg.data)) {
                        this.emit("duration", msg.data)
                    }
                    break
                case "pause":
                    if (typeof msg.data === "boolean") {
                        this.emit("pause", msg.data)
                    }
                    break
                case "volume":
                    if (typeof msg.data === "number" && Number.isFinite(msg.data)) {
                        this.emit("volume", msg.data)
                    }
                    break
                case "mute":
                    if (typeof msg.data === "boolean") {
                        this.emit("mute", msg.data)
                    }
                    break
            }
            return
        }

        if (msg.event === "end-file") {
            const ev: MpvEndFileEvent = {
                reason: normalizeEndReason(msg.reason),
            }
            if (typeof msg.file_error === "string" && msg.file_error.length > 0) {
                ev.fileError = msg.file_error
            }
            this.emit("end-file", ev)
        }
    }

    private command(args: unknown[], timeoutMs = 5000): Promise<unknown> {
        const socket = this.socket
        if (!socket || socket.destroyed) {
            return Promise.reject(new Error("mpv IPC socket is not connected"))
        }

        const requestId = this.nextRequestId++
        const payload = JSON.stringify({ command: args, request_id: requestId }) + "\n"

        return new Promise<unknown>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(requestId)
                reject(new Error(`mpv command timed out: ${String(args[0])}`))
            }, timeoutMs)

            this.pending.set(requestId, { resolve, reject, timer })
            socket.write(payload, (err) => {
                if (err) {
                    clearTimeout(timer)
                    this.pending.delete(requestId)
                    reject(err)
                }
            })
        })
    }

    private rejectAllPending(err: Error): void {
        for (const req of this.pending.values()) {
            clearTimeout(req.timer)
            req.reject(err)
        }
        this.pending.clear()
    }

    private cleanupConnection(err: Error): void {
        this.rejectAllPending(err)
        if (this.socket) {
            this.socket.destroy()
            this.socket = null
        }
        this.readBuffer = ""
    }

    async loadFile(uri: string, options?: MpvLoadOptions): Promise<void> {
        await this.start()
        const mpvOptions = options?.mpvOptions
        if (mpvOptions && Object.keys(mpvOptions).length > 0) {
            await this.command(["loadfile", uri, "replace", -1, mpvOptions])
        } else {
            await this.command(["loadfile", uri, "replace"])
        }
    }

    async setPause(paused: boolean): Promise<void> {
        await this.start()
        await this.command(["set_property", "pause", paused])
    }

    async stop(): Promise<void> {
        if (!this.socket || this.socket.destroyed) return
        await this.command(["stop"])
    }

    async seek(position: number): Promise<void> {
        await this.start()
        await this.command(["seek", position, "absolute"])
    }

    async setVolume(volume: number): Promise<void> {
        await this.start()
        await this.command(["set_property", "volume", volume])
    }

    async setMute(muted: boolean): Promise<void> {
        await this.start()
        await this.command(["set_property", "mute", muted])
    }

    async dispose(): Promise<void> {
        this.disposing = true
        const proc = this.proc
        const sockPath = this.socketPath

        if (this.socket && !this.socket.destroyed) {
            try {
                await this.command(["quit"], 500)
            } catch {
                // Fallback to killing the child process below
            }
        }

        this.cleanupConnection(new Error("mpv client disposed"))

        if (proc && proc.exitCode === null && proc.signalCode === null) {
            await new Promise<void>((resolve) => {
                const killTimer = setTimeout(() => {
                    try {
                        proc.kill("SIGKILL")
                    } catch {
                        // Ignore
                    }
                    resolve()
                }, 1000)

                proc.once("exit", () => {
                    clearTimeout(killTimer)
                    resolve()
                })

                try {
                    proc.kill("SIGTERM")
                } catch {
                    clearTimeout(killTimer)
                    resolve()
                }
            })
        }

        this.proc = null
        if (sockPath) {
            unlinkSyncQuiet(sockPath)
            this.socketPath = null
        }
    }
}
