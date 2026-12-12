import assert from "node:assert/strict"
import type { Server } from "node:http"
import type { AddressInfo } from "node:net"
import { after, before, describe, it } from "node:test"
import { createApp } from "./app.js"

describe("Sys API", () => {
    let server: Server
    let baseUrl: string

    before(async () => {
        const app = createApp()
        await new Promise<void>((resolve) => {
            server = app.listen(0, "127.0.0.1", () => resolve())
        })
        const addr = server.address() as AddressInfo
        baseUrl = `http://127.0.0.1:${addr.port}/api/v1/sys`
    })

    after(async () => {
        await new Promise<void>((resolve, reject) => {
            server.close((err) => (err ? reject(err) : resolve()))
        })
    })

    it("returns package, os, and storage total/free bytes", async () => {
        const res = await fetch(`${baseUrl}/info`)
        assert.equal(res.status, 200)

        const body = (await res.json()) as {
            package: { name: string; version: string }
            os: { platform: string; arch: string }
            storage: { total: number; free: number }
        }

        assert.equal(typeof body.package.name, "string")
        assert.equal(typeof body.package.version, "string")
        assert.equal(typeof body.os.platform, "string")
        assert.equal(typeof body.os.arch, "string")
        assert.equal(typeof body.storage.total, "number")
        assert.equal(typeof body.storage.free, "number")
        assert.ok(body.storage.total > 0)
        assert.ok(body.storage.free >= 0)
        assert.ok(body.storage.free <= body.storage.total)
    })
})
