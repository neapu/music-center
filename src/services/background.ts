import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { Transform } from "node:stream"
import type { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { env } from "../config/env.js"
import { HttpError } from "../errors.js"
import { normalizeExt } from "./music.js"
import { SyncEventBus, syncEventBus } from "./sync-events.js"

export interface BackgroundInfo {
    fileName: string
    hash: string
    ext: string
    size: number
    createdAt: number
}

export interface BackgroundUploadResult {
    info: BackgroundInfo
    created: boolean
}

async function unlinkIfExists(filePath: string): Promise<void> {
    try {
        await fs.promises.unlink(filePath)
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
            throw err
        }
    }
}

function parseFileName(fileName: string): { hash: string; ext: string } {
    const dotIdx = fileName.lastIndexOf(".")
    if (dotIdx <= 0 || dotIdx === fileName.length - 1) {
        return { hash: fileName, ext: "" }
    }
    return {
        hash: fileName.slice(0, dotIdx),
        ext: fileName.slice(dotIdx + 1).toLowerCase(),
    }
}

export class BackgroundService {
    private readonly backgroundDir: string
    private readonly syncEvents: SyncEventBus

    constructor(
        storagePath: string = env.storagePath,
        syncEvents: SyncEventBus = syncEventBus
    ) {
        this.backgroundDir = path.join(storagePath, "background")
        this.syncEvents = syncEvents
        fs.mkdirSync(this.backgroundDir, { recursive: true })
    }

    getFilePath(fileName: string): string {
        return path.join(this.backgroundDir, fileName)
    }

    async listBackgrounds(): Promise<BackgroundInfo[]> {
        const entries = await fs.promises.readdir(this.backgroundDir, { withFileTypes: true })
        const items: BackgroundInfo[] = []

        for (const entry of entries) {
            if (!entry.isFile() || entry.name.startsWith(".")) {
                continue
            }
            const filePath = this.getFilePath(entry.name)
            try {
                const stat = await fs.promises.stat(filePath)
                const { hash, ext } = parseFileName(entry.name)
                items.push({
                    fileName: entry.name,
                    hash,
                    ext,
                    size: stat.size,
                    createdAt: Math.trunc(stat.mtimeMs),
                })
            } catch (err) {
                if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
                    throw err
                }
            }
        }

        items.sort((a, b) => b.createdAt - a.createdAt || a.fileName.localeCompare(b.fileName))
        return items
    }

    async uploadBackground(stream: Readable, rawExt: string): Promise<BackgroundUploadResult> {
        const ext = normalizeExt(rawExt)
        const tmpPath = path.join(this.backgroundDir, `.tmp-${crypto.randomUUID()}`)
        const hasher = crypto.createHash("sha256")
        let bytesWritten = 0

        const hashTransform = new Transform({
            transform(chunk: Buffer, _encoding, callback) {
                hasher.update(chunk)
                bytesWritten += chunk.length
                callback(null, chunk)
            },
        })

        try {
            await pipeline(stream, hashTransform, fs.createWriteStream(tmpPath))

            if (bytesWritten === 0) {
                throw new HttpError(400, "Empty upload stream")
            }

            const hash = hasher.digest("hex")
            const fileName = `${hash}.${ext}`
            const finalPath = this.getFilePath(fileName)

            let created = false
            if (fs.existsSync(finalPath)) {
                await unlinkIfExists(tmpPath)
            } else {
                await fs.promises.rename(tmpPath, finalPath)
                created = true
            }

            const stat = await fs.promises.stat(finalPath)
            const info: BackgroundInfo = {
                fileName,
                hash,
                ext,
                size: stat.size,
                createdAt: Math.trunc(stat.mtimeMs),
            }
            if (created) {
                this.syncEvents.emitBackgroundCreated(info)
            }
            return {
                info,
                created,
            }
        } catch (err) {
            await unlinkIfExists(tmpPath)
            throw err
        }
    }
}

export const backgroundService = new BackgroundService()
