import assert from "node:assert/strict"
import crypto from "node:crypto"
import fs from "node:fs"
import type { Server } from "node:http"
import type { AddressInfo } from "node:net"
import os from "node:os"
import path from "node:path"
import { after, before, describe, it } from "node:test"
import { createApp } from "./app.js"
import { DbService } from "./services/db.js"
import type { MusicInfo } from "./services/db.js"
import { MusicService } from "./services/music.js"

function sha256(buf: Buffer): string {
    return crypto.createHash("sha256").update(buf).digest("hex")
}

describe("Music API", () => {
    let tmpDir: string
    let db: DbService
    let service: MusicService
    let server: Server
    let baseUrl: string

    const song1Bytes = Buffer.from("fake-mp3-binary-content-001")
    const song1Hash = sha256(song1Bytes)
    const song2Bytes = Buffer.from("fake-flac-binary-content-002")
    const song2Hash = sha256(song2Bytes)

    before(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "music-center-test-"))
        db = new DbService(path.join(tmpDir, "music.db"))
        service = new MusicService(tmpDir, db)
        const app = createApp(service)

        await new Promise<void>((resolve) => {
            server = app.listen(0, "127.0.0.1", () => resolve())
        })
        const addr = server.address() as AddressInfo
        baseUrl = `http://127.0.0.1:${addr.port}/api/v1/music`
    })

    after(async () => {
        await new Promise<void>((resolve, reject) => {
            server.close((err) => (err ? reject(err) : resolve()))
        })
        db.close()
        fs.rmSync(tmpDir, { recursive: true, force: true })
    })

    it("uploads a music binary stream without cover/lrc and stores at music/<hash>.<ext>", async () => {
        const query = new URLSearchParams({
            hash: song1Hash,
            ext: "mp3",
            title: "Hello World",
            artist: "Tester",
            album: "Demo Album",
            duration: "180.5",
            bitrate: "320",
        })

        const res = await fetch(`${baseUrl}?${query.toString()}`, {
            method: "POST",
            headers: { "Content-Type": "application/octet-stream" },
            body: song1Bytes,
        })

        assert.equal(res.status, 201)
        const body = (await res.json()) as MusicInfo
        assert.deepEqual(body, {
            hash: song1Hash,
            ext: "mp3",
            title: "Hello World",
            artist: "Tester",
            album: "Demo Album",
            duration: 180.5,
            bitrate: 320,
        })

        const storedPath = path.join(tmpDir, "music", `${song1Hash}.mp3`)
        assert.equal(fs.existsSync(storedPath), true)
        assert.deepEqual(fs.readFileSync(storedPath), song1Bytes)
    })

    it("normalizes uppercase ext and stores file as <hash>.<ext>", async () => {
        const query = new URLSearchParams({
            hash: song2Hash,
            ext: ".FLAC",
            title: "My Song",
            duration: "240",
            bitrate: "1411",
        })

        const res = await fetch(`${baseUrl}?${query.toString()}`, {
            method: "POST",
            headers: { "Content-Type": "application/octet-stream" },
            body: song2Bytes,
        })

        assert.equal(res.status, 201)
        const body = (await res.json()) as MusicInfo
        assert.equal(body.ext, "flac")
        assert.equal(body.title, "My Song")
        assert.equal(fs.existsSync(path.join(tmpDir, "music", `${song2Hash}.flac`)), true)
    })

    it("rejects upload with mismatched SHA-256 hash and cleans up temp file", async () => {
        const audioBytes = Buffer.from("corrupted-audio-stream")
        const wrongHash = "a".repeat(64)
        const query = new URLSearchParams({
            hash: wrongHash,
            ext: "mp3",
            title: "Bad Hash",
            duration: "100",
            bitrate: "128",
        })

        const res = await fetch(`${baseUrl}?${query.toString()}`, {
            method: "POST",
            headers: { "Content-Type": "application/octet-stream" },
            body: audioBytes,
        })

        assert.equal(res.status, 400)
        const files = fs.readdirSync(path.join(tmpDir, "music"))
        assert.equal(files.some((f) => f.startsWith(".tmp-")), false)
        assert.equal(files.includes(`${wrongHash}.mp3`), false)
    })

    it("rejects empty binary stream upload", async () => {
        const emptyHash = sha256(Buffer.alloc(0))
        const query = new URLSearchParams({
            hash: emptyHash,
            ext: "mp3",
            title: "Empty",
            duration: "0",
            bitrate: "128",
        })

        const res = await fetch(`${baseUrl}?${query.toString()}`, {
            method: "POST",
            headers: { "Content-Type": "application/octet-stream" },
            body: Buffer.alloc(0),
        })

        assert.equal(res.status, 400)
    })

    it("returns 409 Conflict when uploading a duplicate hash", async () => {
        const query = new URLSearchParams({
            hash: song1Hash,
            ext: "mp3",
            title: "Duplicate",
            duration: "180",
            bitrate: "320",
        })

        const res = await fetch(`${baseUrl}?${query.toString()}`, {
            method: "POST",
            headers: { "Content-Type": "application/octet-stream" },
            body: song1Bytes,
        })

        assert.equal(res.status, 409)
    })

    it("uploads cover image to cover/<fileHash>.<ext>, deduplicates shared covers, and cleans up unreferenced files", async () => {
        const sharedCoverBytes = Buffer.from("fake-jpeg-cover-bytes")
        const sharedCoverFile = `${sha256(sharedCoverBytes)}.jpg`

        const res1 = await fetch(`${baseUrl}/${song1Hash}/cover?ext=JPG`, {
            method: "PUT",
            headers: { "Content-Type": "application/octet-stream" },
            body: sharedCoverBytes,
        })
        assert.equal(res1.status, 200)
        const updated1 = (await res1.json()) as MusicInfo
        assert.equal(updated1.cover, sharedCoverFile)
        assert.deepEqual(fs.readFileSync(path.join(tmpDir, "cover", sharedCoverFile)), sharedCoverBytes)

        const res2 = await fetch(`${baseUrl}/${song2Hash}/cover?ext=jpg`, {
            method: "PUT",
            headers: { "Content-Type": "application/octet-stream" },
            body: sharedCoverBytes,
        })
        assert.equal(res2.status, 200)
        const updated2 = (await res2.json()) as MusicInfo
        assert.equal(updated2.cover, sharedCoverFile)

        // Replacing cover on song1 must keep sharedCoverFile because song2 still references it
        const newCoverBytes = Buffer.from("fake-png-cover-bytes-v2")
        const newCoverFile = `${sha256(newCoverBytes)}.png`
        const replaceRes = await fetch(`${baseUrl}/${song1Hash}/cover?ext=png`, {
            method: "PUT",
            headers: { "Content-Type": "application/octet-stream" },
            body: newCoverBytes,
        })
        assert.equal(replaceRes.status, 200)
        const replaced = (await replaceRes.json()) as MusicInfo
        assert.equal(replaced.cover, newCoverFile)
        assert.equal(fs.existsSync(path.join(tmpDir, "cover", newCoverFile)), true)
        assert.equal(fs.existsSync(path.join(tmpDir, "cover", sharedCoverFile)), true)

        // Removing cover on song1 deletes newCoverFile (unreferenced)
        const delCoverRes = await fetch(`${baseUrl}/${song1Hash}/cover`, { method: "DELETE" })
        assert.equal(delCoverRes.status, 200)
        const cleared = (await delCoverRes.json()) as MusicInfo
        assert.equal(cleared.cover, undefined)
        assert.equal(fs.existsSync(path.join(tmpDir, "cover", newCoverFile)), false)

        // Empty cover stream returns 400
        const emptyRes = await fetch(`${baseUrl}/${song1Hash}/cover?ext=jpg`, {
            method: "PUT",
            headers: { "Content-Type": "application/octet-stream" },
            body: Buffer.alloc(0),
        })
        assert.equal(emptyRes.status, 400)
    })

    it("uploads lyrics to lyrics/<fileHash>.lrc and supports removal", async () => {
        const lrcBytes = Buffer.from("[00:00.00]Hello World\n[00:10.00]Line 2\n", "utf-8")
        const lrcFile = `${sha256(lrcBytes)}.lrc`

        const uploadRes = await fetch(`${baseUrl}/${song1Hash}/lyrics`, {
            method: "PUT",
            headers: { "Content-Type": "application/octet-stream" },
            body: lrcBytes,
        })
        assert.equal(uploadRes.status, 200)
        const updated = (await uploadRes.json()) as MusicInfo
        assert.equal(updated.lrc, lrcFile)
        assert.deepEqual(fs.readFileSync(path.join(tmpDir, "lyrics", lrcFile)), lrcBytes)

        const delRes = await fetch(`${baseUrl}/${song1Hash}/lyrics`, { method: "DELETE" })
        assert.equal(delRes.status, 200)
        const cleared = (await delRes.json()) as MusicInfo
        assert.equal(cleared.lrc, undefined)
        assert.equal(fs.existsSync(path.join(tmpDir, "lyrics", lrcFile)), false)
    })

    it("lists all music and gets single music by hash", async () => {
        const listRes = await fetch(baseUrl)
        assert.equal(listRes.status, 200)
        const list = (await listRes.json()) as MusicInfo[]
        assert.equal(list.length, 2)

        const singleRes = await fetch(`${baseUrl}/${song1Hash}`)
        assert.equal(singleRes.status, 200)
        const single = (await singleRes.json()) as MusicInfo
        assert.equal(single.title, "Hello World")

        const missingRes = await fetch(`${baseUrl}/${"f".repeat(64)}`)
        assert.equal(missingRes.status, 404)
    })

    it("updates metadata via PATCH and rejects immutable or asset fields", async () => {
        const patchRes = await fetch(`${baseUrl}/${song1Hash}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                title: "Updated Title",
                artist: null,
                bitrate: 256,
            }),
        })
        assert.equal(patchRes.status, 200)
        const updated = (await patchRes.json()) as MusicInfo
        assert.equal(updated.title, "Updated Title")
        assert.equal(updated.artist, undefined)
        assert.equal(updated.bitrate, 256)
        assert.equal(updated.album, "Demo Album")

        const immutableRes = await fetch(`${baseUrl}/${song1Hash}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ext: "wav" }),
        })
        assert.equal(immutableRes.status, 400)

        const assetFieldRes = await fetch(`${baseUrl}/${song1Hash}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ cover: "abc.jpg" }),
        })
        assert.equal(assetFieldRes.status, 400)

        const notFoundRes = await fetch(`${baseUrl}/${"e".repeat(64)}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ title: "Nope" }),
        })
        assert.equal(notFoundRes.status, 404)
    })

    it("deletes music record, audio file, and unreferenced cover/lyrics files", async () => {
        const sharedCoverFile = `${sha256(Buffer.from("fake-jpeg-cover-bytes"))}.jpg`
        const song2File = path.join(tmpDir, "music", `${song2Hash}.flac`)
        assert.equal(fs.existsSync(song2File), true)
        assert.equal(fs.existsSync(path.join(tmpDir, "cover", sharedCoverFile)), true)

        const delRes = await fetch(`${baseUrl}/${song2Hash}`, { method: "DELETE" })
        assert.equal(delRes.status, 200)
        const body = (await delRes.json()) as { deleted: boolean; hash: string }
        assert.deepEqual(body, { deleted: true, hash: song2Hash })
        assert.equal(fs.existsSync(song2File), false)
        assert.equal(fs.existsSync(path.join(tmpDir, "cover", sharedCoverFile)), false)

        const secondDelRes = await fetch(`${baseUrl}/${song2Hash}`, { method: "DELETE" })
        assert.equal(secondDelRes.status, 404)
    })
})
