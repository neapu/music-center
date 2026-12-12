import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import fs from "node:fs"
import type { Server } from "node:http"
import type { AddressInfo } from "node:net"
import os from "node:os"
import path from "node:path"
import { after, before, describe, it } from "node:test"
import { WebSocket } from "ws"
import { createApp } from "./app.js"
import {
    CdMetadataService,
    buildCdTocFromTrackStarts,
    computeCddbDiscId,
    computeMusicBrainzDiscId,
    formatMusicBrainzToc,
} from "./services/cd-metadata.js"
import type { FetchLike } from "./services/cd-metadata.js"
import { CdService, CdTrackSource, LinuxCdSystemBackend } from "./services/cd.js"
import type {
    CdDriveInfo,
    CdStatus,
    CdSystemBackend,
    CdWatchEvent,
    RawDiscProbe,
} from "./services/cd.js"
import { DbService } from "./services/db.js"
import type { MpvBackend, MpvBackendEvents, MpvLoadOptions } from "./services/mpv.js"
import { MusicService } from "./services/music.js"
import { PlayerService } from "./services/player.js"
import type { PlayerState } from "./services/player.js"
import { attachPlayerWebSocket } from "./ws/player.js"
import type { PlayerWebSocketHandle } from "./ws/player.js"

class FakeMpvBackend extends EventEmitter<MpvBackendEvents> implements MpvBackend {
    loadedFiles: Array<{ uri: string; options?: MpvLoadOptions }> = []
    seeks: number[] = []
    stopCount = 0

    async start(): Promise<void> {}
    async loadFile(uri: string, options?: MpvLoadOptions): Promise<void> {
        this.loadedFiles.push({ uri, options })
    }
    async setPause(_paused: boolean): Promise<void> {}
    async stop(): Promise<void> {
        this.stopCount++
    }
    async seek(position: number): Promise<void> {
        this.seeks.push(position)
    }
    async setVolume(_volume: number): Promise<void> {}
    async setMute(_muted: boolean): Promise<void> {}
    async dispose(): Promise<void> {}

    triggerEof(): void {
        this.emit("end-file", { reason: "eof" })
    }
    triggerTimePos(pos: number): void {
        this.emit("time-pos", pos)
    }
    triggerDuration(dur: number): void {
        this.emit("duration", dur)
    }
}

class FakeCdSystemBackend implements CdSystemBackend {
    drives: CdDriveInfo[] = []
    probeResult: RawDiscProbe | null = null
    ejectedDevices: string[] = []
    private watchCallback: ((ev: CdWatchEvent) => void) | null = null

    async listDrives(): Promise<CdDriveInfo[]> {
        return this.drives.map((d) => ({ ...d }))
    }

    async probeDisc(_device: string): Promise<RawDiscProbe | null> {
        return this.probeResult
    }

    async eject(device: string): Promise<void> {
        this.ejectedDevices.push(device)
        this.drives = this.drives.map((d) =>
            d.device === device ? { ...d, hasDisc: false, hasAudio: false, audioTrackCount: 0 } : d
        )
    }

    watch(onChange: (event: CdWatchEvent) => void): () => void {
        this.watchCallback = onChange
        return () => {
            this.watchCallback = null
        }
    }

    emitWatch(event: CdWatchEvent): void {
        this.watchCallback?.(event)
    }
}

describe("CD Disc ID & Online Metadata Lookup", () => {
    it("computes deterministic MusicBrainz & CDDB disc IDs from TOC", () => {
        const toc = buildCdTocFromTrackStarts([0, 200, 420], 600)
        assert.equal(toc.firstTrack, 1)
        assert.equal(toc.lastTrack, 3)
        assert.deepEqual(toc.trackOffsets, [150, 15150, 31650])
        assert.equal(toc.leadOutOffset, 45150)
        assert.equal(formatMusicBrainzToc(toc), "1 3 45150 150 15150 31650")

        const mbId = computeMusicBrainzDiscId(toc)
        assert.equal(mbId.length, 28)
        assert.match(mbId, /^[A-Za-z0-9._-]+$/)

        const cddbId = computeCddbDiscId(toc)
        assert.equal(cddbId.length, 8)
        assert.match(cddbId, /^[0-9a-f]{8}$/)
    })

    it("queries MusicBrainz, persists to SQLite, and reuses DB cache on next read", async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "music-center-cd-meta-"))
        const db = new DbService(path.join(tmpDir, "music.db"))
        const fakeSys = new FakeCdSystemBackend()
        fakeSys.drives = [
            {
                device: "/dev/sr0",
                vendor: "ASUS",
                model: "USB-CD",
                transport: "usb",
                hasDisc: true,
                hasAudio: true,
                audioTrackCount: 2,
            },
        ]
        fakeSys.probeResult = {
            totalDuration: 300,
            cdTextAlbum: "CDText Album",
            cdTextArtist: "CDText Artist",
            tracks: [
                { track: 1, startTime: 0, duration: 140, cdTextTitle: "CDText Track 1" },
                { track: 2, startTime: 140, duration: 160, cdTextTitle: "CDText Track 2" },
            ],
        }

        let fetchCount = 0
        const mockFetch: FetchLike = async () => {
            fetchCount++
            return new Response(
                JSON.stringify({
                    releases: [
                        {
                            title: "Online Album",
                            "artist-credit": [{ name: "Online Artist" }],
                            media: [
                                {
                                    "track-count": 2,
                                    tracks: [
                                        { position: 1, title: "Online Song 1", length: 140000 },
                                        { position: 2, title: "Online Song 2", length: 160000 },
                                    ],
                                },
                            ],
                        },
                    ],
                }),
                { status: 200, headers: { "Content-Type": "application/json" } }
            )
        }

        const metaSvc = new CdMetadataService({
            sourceConfig: "musicbrainz",
            fetchFn: mockFetch,
            timeoutMs: 2000,
        })
        const cd = new CdService({ backend: fakeSys, db, metadataService: metaSvc })

        const status1 = await cd.getStatus()
        assert.equal(fetchCount, 1)
        assert.equal(status1.metadataSource, "musicbrainz")
        assert.equal(status1.album, "Online Album")
        assert.equal(status1.artist, "Online Artist")
        assert.equal(status1.tracks[0]?.title, "Online Song 1")
        assert.equal(status1.tracks[1]?.title, "Online Song 2")

        // Verify persisted in SQLite
        assert.ok(status1.discId)
        const saved = db.getCdDisc(status1.discId)
        assert.ok(saved)
        assert.equal(saved.title, "Online Album")
        assert.equal(saved.tracks.length, 2)

        // Clear memory cache -> should load from SQLite without another HTTP call
        cd.invalidateCache()
        const status2 = await cd.getStatus()
        assert.equal(fetchCount, 1)
        assert.equal(status2.album, "Online Album")
        assert.equal(status2.tracks[0]?.title, "Online Song 1")

        db.close()
        fs.rmSync(tmpDir, { recursive: true, force: true })
    })

    it("falls back to CD-TEXT when online lookup misses and does not pollute DB", async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "music-center-cd-fallback-"))
        const db = new DbService(path.join(tmpDir, "music.db"))
        const fakeSys = new FakeCdSystemBackend()
        fakeSys.drives = [
            {
                device: "/dev/sr0",
                transport: "usb",
                hasDisc: true,
                hasAudio: true,
                audioTrackCount: 2,
            },
        ]
        fakeSys.probeResult = {
            totalDuration: 300,
            cdTextAlbum: "My CD-TEXT Album",
            cdTextArtist: "My CD-TEXT Artist",
            tracks: [
                { track: 1, startTime: 0, duration: 150, cdTextTitle: "CD-TEXT First" },
                { track: 2, startTime: 150, duration: 150 },
            ],
        }

        const mockFetch: FetchLike = async () => new Response("Not Found", { status: 404 })
        const metaSvc = new CdMetadataService({
            sourceConfig: "musicbrainz",
            fetchFn: mockFetch,
            timeoutMs: 2000,
        })
        const cd = new CdService({ backend: fakeSys, db, metadataService: metaSvc })

        const status = await cd.getStatus()
        assert.equal(status.metadataSource, "cdtext")
        assert.equal(status.album, "My CD-TEXT Album")
        assert.equal(status.artist, "My CD-TEXT Artist")
        assert.equal(status.tracks[0]?.title, "CD-TEXT First")
        assert.equal(status.tracks[1]?.title, "Track 2")

        // Fallback must NOT be written into SQLite
        assert.ok(status.discId)
        assert.equal(db.getCdDisc(status.discId), null)

        db.close()
        fs.rmSync(tmpDir, { recursive: true, force: true })
    })

    it("supports multi-source fallback (musicbrainz -> gnudb) and writes GnuDB hit to DB", async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "music-center-cd-gnudb-"))
        const db = new DbService(path.join(tmpDir, "music.db"))
        const fakeSys = new FakeCdSystemBackend()
        fakeSys.drives = [
            {
                device: "/dev/sr0",
                transport: "usb",
                hasDisc: true,
                hasAudio: true,
                audioTrackCount: 2,
            },
        ]
        fakeSys.probeResult = {
            totalDuration: 240,
            tracks: [
                { track: 1, startTime: 0, duration: 120 },
                { track: 2, startTime: 120, duration: 120 },
            ],
        }

        const mockFetch: FetchLike = async (url) => {
            if (url.includes("musicbrainz.org")) {
                return new Response("Not Found", { status: 404 })
            }
            if (url.includes("cddb+query")) {
                return new Response("200 rock 12345678 GnuDB Artist / GnuDB Album\r\n", {
                    status: 200,
                })
            }
            if (url.includes("cddb+read")) {
                return new Response(
                    [
                        "210 rock 12345678 CD database entry follows",
                        "DTITLE=GnuDB Artist / GnuDB Album",
                        "TTITLE0=Opening",
                        "TTITLE1=Finale",
                        ".",
                    ].join("\r\n"),
                    { status: 200 }
                )
            }
            return new Response("Unexpected", { status: 500 })
        }

        const metaSvc = new CdMetadataService({
            sourceConfig: "musicbrainz,gnudb",
            fetchFn: mockFetch,
            timeoutMs: 2000,
        })
        const cd = new CdService({ backend: fakeSys, db, metadataService: metaSvc })

        const status = await cd.getStatus()
        assert.equal(status.metadataSource, "gnudb")
        assert.equal(status.album, "GnuDB Album")
        assert.equal(status.artist, "GnuDB Artist")
        assert.equal(status.tracks[0]?.title, "Opening")
        assert.equal(status.tracks[1]?.title, "Finale")
        assert.ok(status.discId)
        assert.equal(db.getCdDisc(status.discId)?.metadataSource, "gnudb")

        db.close()
        fs.rmSync(tmpDir, { recursive: true, force: true })
    })
})

describe("CD Playback, HTTP API, No-Drive Handling & Hot-Unplug", () => {
    let tmpDir: string
    let db: DbService
    let music: MusicService
    let fakeMpv: FakeMpvBackend
    let fakeSys: FakeCdSystemBackend
    let cd: CdService
    let player: PlayerService
    let server: Server
    let wsHandle: PlayerWebSocketHandle
    let baseUrl: string
    let wsUrl: string

    before(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "music-center-cd-e2e-"))
        db = new DbService(path.join(tmpDir, "music.db"))
        music = new MusicService(tmpDir, db)
        fakeMpv = new FakeMpvBackend()
        fakeSys = new FakeCdSystemBackend()

        const metaSvc = new CdMetadataService({ sourceConfig: "none" })
        cd = new CdService({
            backend: fakeSys,
            db,
            metadataService: metaSvc,
            watchDebounceMs: 20,
            watchRetryDelayMs: 30,
            watchMaxRetries: 3,
        })
        player = new PlayerService({
            mpv: fakeMpv,
            musicService: music,
            progressIntervalMs: 50,
        })
        player.registerSource(new CdTrackSource(cd))

        cd.on("removed", (device) => {
            if (player.getActiveCdDevice() === device) {
                void player.stop()
            }
        })
        cd.startWatching()

        const app = createApp({ musicService: music, cdService: cd, playerService: player })
        await new Promise<void>((resolve) => {
            server = app.listen(0, "127.0.0.1", () => resolve())
        })
        wsHandle = attachPlayerWebSocket(server, player, "/ws/player", cd)
        const addr = server.address() as AddressInfo
        baseUrl = `http://127.0.0.1:${addr.port}/api/v1/cd`
        wsUrl = `ws://127.0.0.1:${addr.port}/ws/player`
    })

    after(async () => {
        cd.stopWatching()
        await wsHandle.close()
        await player.dispose()
        await new Promise<void>((resolve, reject) => {
            server.close((err) => (err ? reject(err) : resolve()))
        })
        db.close()
        fs.rmSync(tmpDir, { recursive: true, force: true })
    })

    it("gracefully handles missing USB optical drive on HTTP and WebSocket", async () => {
        fakeSys.drives = []

        const res = await fetch(baseUrl)
        assert.equal(res.status, 200)
        const status = (await res.json()) as CdStatus
        assert.equal(status.connected, false)
        assert.deepEqual(status.drives, [])
        assert.equal(status.activeDevice, null)
        assert.deepEqual(status.tracks, [])

        const ejectRes = await fetch(`${baseUrl}/eject`, { method: "POST" })
        assert.equal(ejectRes.status, 404)

        await assert.rejects(
            () => player.play({ source: "cd", index: 0 }),
            /No optical drive detected/
        )
    })

    it("plays CD tracks with relative progress/seek, auto-advances on EOF, and stops on eject", async () => {
        fakeSys.drives = [
            {
                device: "/dev/sr0",
                vendor: "ASUS",
                model: "SDRW-08D2S-U",
                transport: "usb",
                hasDisc: true,
                hasAudio: true,
                audioTrackCount: 3,
            },
        ]
        fakeSys.probeResult = {
            totalDuration: 360,
            cdTextAlbum: "Test CD",
            cdTextArtist: "Test Band",
            tracks: [
                { track: 1, startTime: 0, duration: 100, cdTextTitle: "Intro" },
                { track: 2, startTime: 100, duration: 120, cdTextTitle: "Middle" },
                { track: 3, startTime: 220, duration: 140, cdTextTitle: "Outro" },
            ],
        }

        // Omitting device and playlist auto-populates all tracks [1, 2, 3]
        const state = await player.play({ source: "cd", index: 1 })
        assert.equal(state.source, "cd")
        assert.equal(state.status, "playing")
        assert.deepEqual(state.playlist, [1, 2, 3])
        assert.equal(state.currentIndex, 1)
        assert.equal(state.currentTrack?.title, "Middle")
        assert.equal(state.duration, 120)

        const lastLoad = fakeMpv.loadedFiles.at(-1)
        assert.equal(lastLoad?.uri, "cdda://")
        assert.deepEqual(lastLoad?.options?.mpvOptions, {
            "cdda-device": "/dev/sr0",
            start: "#2",
            end: "#3",
        })

        // Disc-level time-pos (100 + 25.5) maps to track-relative 25.5; whole-disc duration does not overwrite track duration
        fakeMpv.triggerDuration(360)
        fakeMpv.triggerTimePos(125.5)
        assert.equal(player.getState().position, 25.5)
        assert.equal(player.getState().duration, 120)

        // Seeking to track-relative 30s sends disc-level 130s to mpv
        await player.seek(30)
        assert.equal(fakeMpv.seeks.at(-1), 130)
        assert.equal(player.getState().position, 30)

        // EOF advances to last track (#3) which should NOT set end option
        fakeMpv.triggerEof()
        await new Promise((r) => setTimeout(r, 20))
        assert.equal(player.getState().currentIndex, 2)
        const track3Load = fakeMpv.loadedFiles.at(-1)
        assert.deepEqual(track3Load?.options?.mpvOptions, {
            "cdda-device": "/dev/sr0",
            start: "#3",
        })

        // Eject stops active playback before ejecting
        const ejectRes = await fetch(`${baseUrl}/eject`, { method: "POST" })
        assert.equal(ejectRes.status, 200)
        assert.equal(player.getState().status, "stopped")
        assert.equal(fakeSys.ejectedDevices.at(-1), "/dev/sr0")
    })

    it("stops playback and broadcasts cd_status over WebSocket when USB drive is unplugged", async () => {
        fakeSys.drives = [
            {
                device: "/dev/sr0",
                transport: "usb",
                hasDisc: true,
                hasAudio: true,
                audioTrackCount: 3,
            },
        ]
        await player.play({ source: "cd", index: 0 })
        assert.equal(player.getState().status, "playing")

        const ws = new WebSocket(wsUrl)
        const received: Array<{ type: string; data?: unknown }> = []
        await new Promise<void>((resolve, reject) => {
            ws.once("open", () => resolve())
            ws.once("error", reject)
        })
        ws.on("message", (raw) => {
            received.push(JSON.parse(raw.toString()) as { type: string; data?: unknown })
        })

        // Simulate USB optical drive unplug
        fakeSys.drives = []
        fakeSys.emitWatch({ action: "remove", device: "/dev/sr0" })

        await new Promise((r) => setTimeout(r, 100))

        assert.equal(player.getState().status, "stopped")
        const cdMsg = received.find((m) => m.type === "cd_status")
        assert.ok(cdMsg, "should broadcast cd_status on USB drive removal")
        assert.equal((cdMsg.data as CdStatus).connected, false)

        await new Promise<void>((resolve) => {
            ws.once("close", () => resolve())
            ws.close()
        })
    })

    it("probes disc and plays even when udev reports hasDisc/hasAudio false right after insertion", async () => {
        fakeSys.drives = [
            {
                device: "/dev/sr0",
                transport: "usb",
                hasDisc: false,
                hasAudio: false,
                audioTrackCount: 0,
            },
        ]
        fakeSys.probeResult = {
            totalDuration: 200,
            cdTextAlbum: "Fresh Disc",
            tracks: [
                { track: 1, startTime: 0, duration: 100, cdTextTitle: "Track A" },
                { track: 2, startTime: 100, duration: 100, cdTextTitle: "Track B" },
            ],
        }
        cd.invalidateCache()

        const res = await fetch(baseUrl)
        assert.equal(res.status, 200)
        const status = (await res.json()) as CdStatus
        assert.equal(status.connected, true)
        assert.equal(status.hasDisc, true)
        assert.equal(status.hasAudio, true)
        assert.equal(status.tracks.length, 2)
        assert.equal(status.tracks[0]?.title, "Track A")

        // Also test spin-up retry on watch change event
        cd.invalidateCache()
        fakeSys.probeResult = null
        const receivedStatuses: CdStatus[] = []
        const onChange = (st: CdStatus) => receivedStatuses.push(st)
        cd.on("change", onChange)

        fakeSys.emitWatch({ action: "change", device: "/dev/sr0" })
        // Simulate drive finishing spin-up after first failed probe
        setTimeout(() => {
            fakeSys.probeResult = {
                totalDuration: 200,
                tracks: [{ track: 1, startTime: 0, duration: 200, cdTextTitle: "Ready Track" }],
            }
        }, 35)

        await new Promise((r) => setTimeout(r, 150))
        cd.off("change", onChange)

        const readyStatus = receivedStatuses.find((s) => s.hasAudio && s.tracks.length === 1)
        assert.ok(readyStatus, "should retry probing during disc spin-up and emit tracks")
        assert.equal(readyStatus.tracks[0]?.title, "Ready Track")
    })

    it("runs LinuxCdSystemBackend.listDrives safely when no optical drive is attached", async () => {
        const linuxBackend = new LinuxCdSystemBackend()
        const drives = await linuxBackend.listDrives()
        assert.ok(Array.isArray(drives))
    })
})
