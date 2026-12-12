import { createApp } from "./app.js"
import { env } from "./config/env.js"
import { dbService } from "./services/db.js"
import { playerService } from "./services/player.js"
import { attachPlayerWebSocket } from "./ws/player.js"

const app = createApp()

const server = app.listen(env.port, () => {
    console.log(`Server running on port ${env.port}`)
})

const playerWs = attachPlayerWebSocket(server, playerService)

let shuttingDown = false
async function shutdown(signal: string) {
    if (shuttingDown) return
    shuttingDown = true
    console.log(`\nReceived ${signal}, shutting down...`)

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
