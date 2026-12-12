import os from "os"
import fs from "fs"

interface PackageMeta {
    name: string
    version: string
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

export function getSysInfo() {
    const pkg = loadPkgMeta()

    return {
        name: pkg.name ?? "unknown",
        version: pkg.version ?? "0.0.0"
    }
}