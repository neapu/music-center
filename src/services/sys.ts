import os from "node:os"
import fs from "node:fs"
import { env } from "../config/env.js"

interface PackageMeta {
    name: string
    version: string
}

interface OsInfo {
    platform: string
    arch: string
}

interface StorageInfo {
    total: number
    free: number
}

function loadPkgMeta(): PackageMeta {
    try {
        const pkgPath = new URL("../../package.json", import.meta.url)
        const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8"))
        return { name: pkg.name ?? "unknown", version: pkg.version ?? "0.0.0" }
    } catch {
        return { name: "unknown", version: "0.0.0" }
    }
}

function getOsInfo(): OsInfo {
    return {
        platform: os.platform(),
        arch: os.arch()
    }
}

function getStorageInfo(targetPath: string = env.storagePath): StorageInfo {
    fs.mkdirSync(targetPath, { recursive: true })
    const stats = fs.statfsSync(targetPath)
    return {
        total: stats.bsize * stats.blocks,
        free: stats.bsize * stats.bavail
    }
}

export function getSysInfo() {
    const pkg = loadPkgMeta()
    const osInfo = getOsInfo()
    const storage = getStorageInfo()

    return {
        package: pkg,
        os: osInfo,
        storage
    }
}