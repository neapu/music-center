import fs from "node:fs"
import path from "node:path"
import { createApp } from "./app.js"
import { env } from "./config/env.js"
import { CdTrackSource, cdService } from "./services/cd.js"
import type { CdStatus } from "./services/cd.js"
import { dbService } from "./services/db.js"
import type { MusicInfo } from "./services/db.js"
import { playerService } from "./services/player.js"
import { syncEventBus } from "./services/sync-events.js"
import { attachPlayerWebSocket } from "./ws/player.js"

playerService.registerSource(new CdTrackSource(cdService))

const onCdRemoved = (device: string) => {
    void playerService.resetCdSession(device).catch((err: unknown) => {
        console.error("Error resetting CD playback after drive removal:", err)
    })
}

const onCdChange = (status: CdStatus) => {
    const currentCd = playerService.getCurrentCdInfo()
    if (!currentCd) return
    const sameDevice =
        !status.activeDevice || !currentCd.device || currentCd.device === status.activeDevice
    if (!sameDevice) return
    if (!status.hasDisc || !status.hasAudio || (status.discId && currentCd.discId && status.discId !== currentCd.discId)) {
        void playerService.resetCdSession(currentCd.device ?? undefined).catch((err: unknown) => {
            console.error("Error resetting CD playback after disc change:", err)
        })
        return
    }
    playerService.syncCdMetadata(status)
}

const onMusicUpdated = (music: MusicInfo) => {
    playerService.syncLibraryTrackMetadata(music)
}

cdService.on("removed", onCdRemoved)
cdService.on("change", onCdChange)
syncEventBus.on("music_updated", onMusicUpdated)

if (env.cdWatch) {
    cdService.startWatching()
}

const app = createApp()

const server = app.listen(env.port, () => {
    console.log(`Server running on port ${env.port}`)
    console.log(`Storage path: ${env.storagePath}`)
    const indexHtmlPath = path.join(env.clientDistPath, "index.html")
    if (fs.existsSync(indexHtmlPath)) {
        console.log(`Web UI static hosting enabled: ${env.clientDistPath}`)
    } else {
        console.log(`Web UI static hosting disabled (not found: ${indexHtmlPath})`)
    }
})

const playerWs = attachPlayerWebSocket(server, playerService, ["/ws", "/ws/player"], cdService, syncEventBus)

let shuttingDown = false
async function shutdown(signal: string) {
    if (shuttingDown) return
    shuttingDown = true
    console.log(`\nReceived ${signal}, shutting down...`)

    cdService.off("removed", onCdRemoved)
    cdService.off("change", onCdChange)
    syncEventBus.off("music_updated", onMusicUpdated)
    cdService.stopWatching()

    try {
        await playerWs.close()
    } catch (err) {
        console.error("Error closing WebSocket server:", err)
    }

    try {
        await playerService.dispose()
    } catch (err) {
        console.error("Error disposing player service:", err)
    }

    server.close(() => {
        dbService.close()
    })
}

process.on("SIGINT", () => {
    void shutdown("SIGINT")
})
process.on("SIGTERM", () => {
    void shutdown("SIGTERM")
})
