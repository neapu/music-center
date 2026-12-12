import { createApp } from "./app.js"
import { env } from "./config/env.js"
import { CdTrackSource, cdService } from "./services/cd.js"
import { dbService } from "./services/db.js"
import { playerService } from "./services/player.js"
import { attachPlayerWebSocket } from "./ws/player.js"

playerService.registerSource(new CdTrackSource(cdService))

const onCdRemoved = (device: string) => {
    void playerService.resetCdSession(device).catch((err: unknown) => {
        console.error("Error resetting CD playback after drive removal:", err)
    })
}

const onCdChange = (status: {
    activeDevice: string | null
    hasDisc: boolean
    hasAudio: boolean
    discId: string | null
}) => {
    const currentCd = playerService.getCurrentCdInfo()
    if (!currentCd) return
    const sameDevice =
        !status.activeDevice || !currentCd.device || currentCd.device === status.activeDevice
    if (!sameDevice) return
    if (!status.hasDisc || !status.hasAudio || (status.discId && currentCd.discId && status.discId !== currentCd.discId)) {
        void playerService.resetCdSession(currentCd.device ?? undefined).catch((err: unknown) => {
            console.error("Error resetting CD playback after disc change:", err)
        })
    }
}

cdService.on("removed", onCdRemoved)
cdService.on("change", onCdChange)

if (env.cdWatch) {
    cdService.startWatching()
}

const app = createApp()

const server = app.listen(env.port, () => {
    console.log(`Server running on port ${env.port}`)
})

const playerWs = attachPlayerWebSocket(server, playerService, "/ws/player", cdService)

let shuttingDown = false
async function shutdown(signal: string) {
    if (shuttingDown) return
    shuttingDown = true
    console.log(`\nReceived ${signal}, shutting down...`)

    cdService.off("removed", onCdRemoved)
    cdService.off("change", onCdChange)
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
