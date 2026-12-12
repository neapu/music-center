import assert from "node:assert/strict"
import crypto from "node:crypto"
import { EventEmitter } from "node:events"
import fs from "node:fs"
import type { Server } from "node:http"
import type { AddressInfo } from "node:net"
import os from "node:os"
import path from "node:path"
import { Readable } from "node:stream"
import { after, before, describe, it } from "node:test"
import { WebSocket } from "ws"
import { createApp } from "./app.js"
import { DbService } from "./services/db.js"
import { MpvClient } from "./services/mpv.js"
import type { MpvBackend, MpvBackendEvents, MpvLoadOptions } from "./services/mpv.js"
import { MusicService } from "./services/music.js"
import { PlayerService } from "./services/player.js"
import type {
    CdTrack,
    PlayRequest,
    PlayerState,
    TrackSourceAdapter,
} from "./services/player.js"
import { attachPlayerWebSocket } from "./ws/player.js"
import type { PlayerWebSocketHandle } from "./ws/player.js"

function sha256(buf: Buffer): string {
    return crypto.createHash("sha256").update(buf).digest("hex")
}

function createSilentWav(durationSeconds = 2, sampleRate = 8000): Buffer {
    const numChannels = 1
    const bitsPerSample = 16
    const bytesPerSample = bitsPerSample / 8
    const numSamples = Math.floor(durationSeconds * sampleRate)
    const dataSize = numSamples * numChannels * bytesPerSample
    const buf = Buffer.alloc(44 + dataSize)

    buf.write("RIFF", 0)
    buf.writeUInt32LE(36 + dataSize, 4)
    buf.write("WAVE", 8)
    buf.write("fmt ", 12)
    buf.writeUInt32LE(16, 16)
    buf.writeUInt16LE(1, 20) // PCM
    buf.writeUInt16LE(numChannels, 22)
    buf.writeUInt32LE(sampleRate, 24)
    buf.writeUInt32LE(sampleRate * numChannels * bytesPerSample, 28)
    buf.writeUInt16LE(numChannels * bytesPerSample, 32)
    buf.writeUInt16LE(bitsPerSample, 34)
    buf.write("data", 36)
    buf.writeUInt32LE(dataSize, 40)
    return buf
}

class FakeMpvBackend extends EventEmitter<MpvBackendEvents> implements MpvBackend {
    started = false
    paused = false
    volume = 100
    muted = false
    loadedFiles: Array<{ uri: string; options?: MpvLoadOptions }> = []
    seeks: number[] = []
    stopCount = 0
    disposed = false

    async start(): Promise<void> {
        this.started = true
    }

    async loadFile(uri: string, options?: MpvLoadOptions): Promise<void> {
        this.loadedFiles.push({ uri, options })
    }

    async setPause(paused: boolean): Promise<void> {
        this.paused = paused
    }

    async stop(): Promise<void> {
        this.stopCount++
    }

    async seek(position: number): Promise<void> {
        this.seeks.push(position)
    }

    async setVolume(volume: number): Promise<void> {
        this.volume = volume
    }

    async setMute(muted: boolean): Promise<void> {
        this.muted = muted
    }

    async dispose(): Promise<void> {
        this.disposed = true
        this.started = false
    }

    triggerEof(): void {
        this.emit("end-file", { reason: "eof" })
    }

    triggerTimePos(pos: number): void {
        this.emit("time-pos", pos)
    }
}

interface WsMsg {
    type: string
    reason?: string
    requestId?: string
    action?: string
    message?: string
    data?: unknown
}

class TestWsClient {
    readonly ws: WebSocket
    private readonly queue: WsMsg[] = []
    private readonly waiters: Array<(msg: WsMsg) => void> = []

    private constructor(ws: WebSocket) {
        this.ws = ws
        ws.on("message", (raw) => {
            const msg = JSON.parse(raw.toString()) as WsMsg
            const waiter = this.waiters.shift()
            if (waiter) {
                waiter(msg)
            } else {
                this.queue.push(msg)
            }
        })
    }

    static connect(url: string): Promise<TestWsClient> {
        return new Promise((resolve, reject) => {
            const ws = new WebSocket(url)
            const client = new TestWsClient(ws)
            ws.once("open", () => resolve(client))
            ws.once("error", reject)
        })
    }

    send(payload: unknown): void {
        this.ws.send(JSON.stringify(payload))
    }

    nextMessage(timeoutMs = 3000): Promise<WsMsg> {
        const queued = this.queue.shift()
        if (queued) return Promise.resolve(queued)

        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                const idx = this.waiters.indexOf(onMsg)
                if (idx !== -1) this.waiters.splice(idx, 1)
                reject(new Error("Timed out waiting for WebSocket message"))
            }, timeoutMs)

            const onMsg = (msg: WsMsg) => {
                clearTimeout(timer)
                resolve(msg)
            }
            this.waiters.push(onMsg)
        })
    }

    async waitFor(predicate: (msg: WsMsg) => boolean, timeoutMs = 3000): Promise<WsMsg> {
        const deadline = Date.now() + timeoutMs
        while (true) {
            const remaining = deadline - Date.now()
            if (remaining <= 0) {
                throw new Error("Timed out waiting for matching WebSocket message")
            }
            const msg = await this.nextMessage(remaining)
            if (predicate(msg)) return msg
        }
    }

    close(): Promise<void> {
        if (this.ws.readyState === WebSocket.CLOSED) return Promise.resolve()
        return new Promise((resolve) => {
            this.ws.once("close", () => resolve())
            this.ws.close()
        })
    }
}

describe("PlayerService & WebSocket protocol", () => {
    let tmpDir: string
    let db: DbService
    let music: MusicService
    let fakeMpv: FakeMpvBackend
    let player: PlayerService
    let server: Server
    let wsHandle: PlayerWebSocketHandle
    let wsUrl: string

    const songs = [
        { bytes: Buffer.from("song-content-0"), title: "Song 0", duration: 100 },
        { bytes: Buffer.from("song-content-1"), title: "Song 1", duration: 120 },
        { bytes: Buffer.from("song-content-2"), title: "Song 2", duration: 140 },
    ]
    const hashes = songs.map((s) => sha256(s.bytes))

    before(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "music-center-player-test-"))
        db = new DbService(path.join(tmpDir, "music.db"))
        music = new MusicService(tmpDir, db)

        for (let i = 0; i < songs.length; i++) {
            const s = songs[i]!
            await music.uploadMusic(Readable.from([s.bytes]), {
                hash: hashes[i]!,
                ext: "mp3",
                title: s.title,
                duration: s.duration,
                bitrate: 320,
            })
        }

        // Deterministic RNG for predictable shuffle tests
        let seed = 42
        const seededRandom = () => {
            seed = (seed * 1664525 + 1013904223) % 0x100000000
            return seed / 0x100000000
        }

        fakeMpv = new FakeMpvBackend()
        player = new PlayerService({
            mpv: fakeMpv,
            musicService: music,
            progressIntervalMs: 100,
            random: seededRandom,
        })

        const app = createApp(music)
        await new Promise<void>((resolve) => {
            server = app.listen(0, "127.0.0.1", () => resolve())
        })
        wsHandle = attachPlayerWebSocket(server, player)
        const addr = server.address() as AddressInfo
        wsUrl = `ws://127.0.0.1:${addr.port}/ws/player`
    })

    after(async () => {
        await wsHandle.close()
        await player.dispose()
        await new Promise<void>((resolve, reject) => {
            server.close((err) => (err ? reject(err) : resolve()))
        })
        db.close()
        fs.rmSync(tmpDir, { recursive: true, force: true })
    })

    it("pushes initial idle state on connect and broadcasts play to multiple clients", async () => {
        const c1 = await TestWsClient.connect(wsUrl)
        const c2 = await TestWsClient.connect(wsUrl)

        const init1 = await c1.nextMessage()
        const init2 = await c2.nextMessage()
        assert.equal(init1.type, "state")
        assert.equal(init1.reason, "connect")
        assert.equal((init1.data as PlayerState).status, "idle")
        assert.equal((init1.data as PlayerState).source, null)
        assert.equal((init2.data as PlayerState).status, "idle")

        c1.send({
            action: "play",
            requestId: "r-play-1",
            playlist: hashes,
            index: 1,
        })

        const state1 = await c1.waitFor((m) => m.type === "state" && m.reason === "play")
        const ack1 = await c1.waitFor((m) => m.type === "ack" && m.requestId === "r-play-1")
        const state2 = await c2.waitFor((m) => m.type === "state" && m.reason === "play")

        assert.equal(ack1.action, "play")
        const s1 = state1.data as PlayerState
        assert.equal(s1.status, "playing")
        assert.equal(s1.source, "library")
        assert.equal(s1.currentIndex, 1)
        assert.equal(s1.currentTrack?.source, "library")
        assert.equal(s1.currentTrack?.title, "Song 1")
        assert.deepEqual(s1.playlist, hashes)
        assert.deepEqual(state2.data, s1)

        await c1.close()
        await c2.close()
    })

    it("rejects invalid play requests without disrupting current playback", async () => {
        const client = await TestWsClient.connect(wsUrl)
        await client.nextMessage() // connect state

        client.send({ action: "play", requestId: "bad-1", playlist: [] })
        const err1 = await client.waitFor((m) => m.type === "error" && m.requestId === "bad-1")
        assert.match(err1.message ?? "", /non-empty/)

        client.send({ action: "play", requestId: "bad-2", playlist: ["not-a-hash"] })
        const err2 = await client.waitFor((m) => m.type === "error" && m.requestId === "bad-2")
        assert.match(err2.message ?? "", /Invalid SHA-256/)

        client.send({ action: "play", requestId: "bad-3", playlist: hashes, index: 99 })
        const err3 = await client.waitFor((m) => m.type === "error" && m.requestId === "bad-3")
        assert.match(err3.message ?? "", /Invalid start index/)

        // CD source not yet registered should return clear error
        client.send({ action: "play", requestId: "bad-cd", source: "cd", playlist: [1, 2], index: 0 })
        const errCd = await client.waitFor((m) => m.type === "error" && m.requestId === "bad-cd")
        assert.match(errCd.message ?? "", /CD playback is not supported yet/)

        // Current playback remains unaffected
        assert.equal(player.getState().status, "playing")
        assert.equal(player.getState().currentIndex, 1)

        await client.close()
    })

    it("handles all 5 playback modes on EOF and manual next/prev", async () => {
        // 1. sequence: 0 -> 1 -> 2 -> stopped
        await player.setMode("sequence")
        await player.play({ playlist: hashes, index: 0 })
        assert.equal(player.getState().currentIndex, 0)

        fakeMpv.triggerEof()
        await new Promise((r) => setTimeout(r, 20))
        assert.equal(player.getState().currentIndex, 1)

        fakeMpv.triggerEof()
        await new Promise((r) => setTimeout(r, 20))
        assert.equal(player.getState().currentIndex, 2)

        fakeMpv.triggerEof()
        await new Promise((r) => setTimeout(r, 20))
        assert.equal(player.getState().status, "stopped")

        // 2. list_loop: wraps 2 -> 0 on EOF and 0 -> 2 on prev
        await player.setMode("list_loop")
        await player.play({ playlist: hashes, index: 2 })
        fakeMpv.triggerEof()
        await new Promise((r) => setTimeout(r, 20))
        assert.equal(player.getState().currentIndex, 0)
        assert.equal(player.getState().status, "playing")

        await player.prev()
        assert.equal(player.getState().currentIndex, 2)

        // 3. single_loop: repeats current track on EOF, manual next still advances
        await player.setMode("single_loop")
        await player.play({ playlist: hashes, index: 1 })
        const loadsBefore = fakeMpv.loadedFiles.length
        fakeMpv.triggerEof()
        await new Promise((r) => setTimeout(r, 20))
        assert.equal(player.getState().currentIndex, 1)
        assert.equal(player.getState().status, "playing")
        assert.equal(fakeMpv.loadedFiles.length, loadsBefore + 1)

        await player.next()
        assert.equal(player.getState().currentIndex, 2)

        // 4. single_once: stops immediately after current track EOF
        await player.setMode("single_once")
        await player.play({ playlist: hashes, index: 0 })
        fakeMpv.triggerEof()
        await new Promise((r) => setTimeout(r, 20))
        assert.equal(player.getState().status, "stopped")
        assert.equal(player.getState().currentIndex, 0)

        // Manual next still works in single_once
        await player.next()
        assert.equal(player.getState().status, "playing")
        assert.equal(player.getState().currentIndex, 1)

        // 5. shuffle: covers all 3 tracks in a round and supports prev + non-repeating wraparound
        await player.setMode("shuffle")
        await player.play({ playlist: hashes, index: 0 })
        const firstRound = [player.getState().currentIndex]
        for (let i = 0; i < 2; i++) {
            fakeMpv.triggerEof()
            await new Promise((r) => setTimeout(r, 20))
            firstRound.push(player.getState().currentIndex)
        }
        assert.deepEqual([...firstRound].sort(), [0, 1, 2])

        // prev goes back to previous track in shuffle history
        await player.prev()
        assert.equal(player.getState().currentIndex, firstRound[1])
        await player.next()
        assert.equal(player.getState().currentIndex, firstRound[2])

        // Next round should not immediately repeat the last track of firstRound
        fakeMpv.triggerEof()
        await new Promise((r) => setTimeout(r, 20))
        assert.notEqual(player.getState().currentIndex, firstRound[2])
    })

    it("supports pause, resume, toggle, jump, seek, volume, mute, and progress throttling", async () => {
        const client = await TestWsClient.connect(wsUrl)
        await client.nextMessage() // connect state

        await player.setMode("sequence")
        await player.play({ playlist: hashes, index: 0 })
        await client.waitFor((m) => m.type === "state" && m.reason === "play")

        // Seek immediately emits progress
        client.send({ action: "seek", requestId: "r-seek", position: 42.5 })
        const prog = await client.waitFor((m) => m.type === "progress")
        assert.equal((prog.data as { position: number }).position, 42.5)

        // Rapid time-pos updates within throttle window are coalesced
        const receivedProgress: number[] = []
        const onProgress = (ev: { position: number }) => receivedProgress.push(ev.position)
        player.on("progress", onProgress)
        fakeMpv.triggerTimePos(43.0)
        fakeMpv.triggerTimePos(43.2)
        await new Promise((r) => setTimeout(r, 120))
        fakeMpv.triggerTimePos(43.5)
        player.off("progress", onProgress)
        assert.deepEqual(receivedProgress, [43.5])

        // Pause / toggle / stop / resume from stopped
        await player.pause()
        assert.equal(player.getState().status, "paused")
        await player.toggle()
        assert.equal(player.getState().status, "playing")
        await player.stop()
        assert.equal(player.getState().status, "stopped")
        await player.resume()
        assert.equal(player.getState().status, "playing")

        // Jump, volume, mute
        await player.jump(2)
        assert.equal(player.getState().currentIndex, 2)
        await player.setVolume(65)
        assert.equal(player.getState().volume, 65)
        assert.equal(fakeMpv.volume, 65)
        await player.setMute(true)
        assert.equal(player.getState().muted, true)
        assert.equal(fakeMpv.muted, true)

        await client.close()
    })

    it("supports future CD source via TrackSourceAdapter without protocol changes", async () => {
        const mockCdAdapter: TrackSourceAdapter = {
            source: "cd",
            preparePlaylist(req: PlayRequest) {
                const tracks = req.playlist ?? [1, 2, 3]
                return {
                    items: tracks,
                    context: { device: req.device ?? "/dev/sr0" },
                }
            },
            resolveTrack(item, context) {
                const trackNum = Number(item)
                const device = typeof context?.device === "string" ? context.device : "/dev/sr0"
                const track: CdTrack = {
                    source: "cd",
                    track: trackNum,
                    device,
                    title: `CD Track ${trackNum}`,
                    duration: 180,
                }
                return {
                    uri: `cdda://${trackNum}`,
                    mpvOptions: { "cdrom-device": device },
                    track,
                }
            },
        }

        const cdPlayer = new PlayerService({
            mpv: new FakeMpvBackend(),
            sources: [mockCdAdapter],
        })
        const cdMpv = (cdPlayer as unknown as { mpv: FakeMpvBackend }).mpv

        const state = await cdPlayer.play({
            source: "cd",
            device: "/dev/sr0",
            playlist: [1, 2],
            index: 0,
        })

        assert.equal(state.source, "cd")
        assert.equal(state.status, "playing")
        assert.deepEqual(state.playlist, [1, 2])
        assert.equal(state.currentTrack?.source, "cd")
        assert.equal(state.currentTrack?.title, "CD Track 1")
        assert.equal(cdMpv.loadedFiles[0]?.uri, "cdda://1")
        assert.deepEqual(cdMpv.loadedFiles[0]?.options?.mpvOptions, { "cdrom-device": "/dev/sr0" })

        cdMpv.triggerEof()
        await new Promise((r) => setTimeout(r, 20))
        assert.equal(cdPlayer.getState().currentIndex, 1)
        assert.equal(cdMpv.loadedFiles[1]?.uri, "cdda://2")

        await cdPlayer.dispose()
    })
})

describe("MpvClient real mpv IPC integration (--ao=null)", () => {
    let tmpDir: string
    let db: DbService
    let music: MusicService
    let mpvClient: MpvClient
    let player: PlayerService
    let wavHash: string

    before(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "music-center-mpv-int-"))
        db = new DbService(path.join(tmpDir, "music.db"))
        music = new MusicService(tmpDir, db)

        const wavBuf = createSilentWav(2, 8000)
        wavHash = sha256(wavBuf)
        await music.uploadMusic(Readable.from([wavBuf]), {
            hash: wavHash,
            ext: "wav",
            title: "Silence Test",
            duration: 2,
            bitrate: 128,
        })

        mpvClient = new MpvClient({
            extraArgs: ["--ao=null"],
        })
        player = new PlayerService({
            mpv: mpvClient,
            musicService: music,
            progressIntervalMs: 50,
        })
    })

    after(async () => {
        await player.dispose()
        db.close()
        fs.rmSync(tmpDir, { recursive: true, force: true })
    })

    it("plays real audio via mpv IPC, receives progress, supports pause/seek/stop, and cleans up socket", async () => {
        const progressEvents: number[] = []
        player.on("progress", (ev) => {
            progressEvents.push(ev.position)
        })

        await player.play({ playlist: [wavHash], index: 0 })
        const sockPath = mpvClient.currentSocketPath
        assert.ok(sockPath && fs.existsSync(sockPath), "mpv IPC socket should exist while running")

        // Wait briefly for mpv to advance time-pos
        await new Promise((r) => setTimeout(r, 350))
        assert.ok(progressEvents.length > 0, "should receive progress events from real mpv")
        assert.ok(player.getState().position > 0, "position should advance")

        await player.pause()
        assert.equal(player.getState().status, "paused")

        await player.seek(1.0)
        assert.equal(player.getState().position, 1.0)

        await player.resume()
        assert.equal(player.getState().status, "playing")

        await player.stop()
        assert.equal(player.getState().status, "stopped")

        await player.dispose()
        assert.ok(sockPath && !fs.existsSync(sockPath), "mpv IPC socket should be cleaned up after dispose")
    })
})
