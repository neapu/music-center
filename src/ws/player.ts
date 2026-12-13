import type { IncomingMessage as HttpIncomingMessage, Server } from "node:http"
import type { Duplex } from "node:stream"
import { WebSocket, WebSocketServer } from "ws"
import type { RawData } from "ws"
import type { CdService, CdStatus } from "../services/cd.js"
import { PlayerError, playerService } from "../services/player.js"
import type {
    PlayMode,
    PlayRequest,
    PlaySource,
    PlayerProgressEvent,
    PlayerService,
    PlayerStateEvent,
    PlaylistItem,
} from "../services/player.js"
import { SyncEventBus, syncEventBus } from "../services/sync-events.js"
import type { SyncEventMessage } from "../services/sync-events.js"

export interface PlayerWebSocketHandle {
    wss: WebSocketServer
    close(): Promise<void>
}

interface IncomingMessage {
    action?: unknown
    requestId?: unknown
    source?: unknown
    playlist?: unknown
    index?: unknown
    device?: unknown
    position?: unknown
    mode?: unknown
    volume?: unknown
    muted?: unknown
}

function sendJson(ws: WebSocket, payload: unknown): void {
    if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(payload))
    }
}

function rawDataToString(data: RawData): string {
    if (typeof data === "string") return data
    if (Buffer.isBuffer(data)) return data.toString("utf-8")
    if (Array.isArray(data)) return Buffer.concat(data).toString("utf-8")
    return Buffer.from(data).toString("utf-8")
}

export function attachPlayerWebSocket(
    server: Server,
    service: PlayerService = playerService,
    paths: string | string[] = ["/ws", "/ws/player"],
    cd?: CdService,
    syncEvents: SyncEventBus = syncEventBus
): PlayerWebSocketHandle {
    const allowedPaths = new Set(Array.isArray(paths) ? paths : [paths])
    const wss = new WebSocketServer({ noServer: true })

    const onUpgrade = (req: HttpIncomingMessage, socket: Duplex, head: Buffer) => {
        let pathname = "/"
        try {
            pathname = new URL(req.url ?? "/", "http://localhost").pathname
        } catch {
            socket.destroy()
            return
        }

        if (!allowedPaths.has(pathname)) {
            socket.destroy()
            return
        }

        wss.handleUpgrade(req, socket, head, (ws) => {
            wss.emit("connection", ws, req)
        })
    }

    server.on("upgrade", onUpgrade)

    const broadcast = (payload: unknown) => {
        const serialized = JSON.stringify(payload)
        for (const client of wss.clients) {
            if (client.readyState === WebSocket.OPEN) {
                client.send(serialized)
            }
        }
    }

    const onState = (event: PlayerStateEvent) => {
        broadcast({
            type: "state",
            reason: event.reason,
            data: event.state,
        })
    }

    const onProgress = (event: PlayerProgressEvent) => {
        broadcast({
            type: "progress",
            data: event,
        })
    }

    const onError = (message: string) => {
        broadcast({
            type: "error",
            message,
        })
    }

    const onCdChange = (status: CdStatus) => {
        broadcast({
            type: "cd_status",
            data: status,
        })
    }

    const onSyncEvent = (event: SyncEventMessage) => {
        broadcast(event)
    }

    service.on("state", onState)
    service.on("progress", onProgress)
    service.on("error", onError)
    cd?.on("change", onCdChange)
    syncEvents.on("event", onSyncEvent)

    wss.on("connection", (ws) => {
        sendJson(ws, {
            type: "state",
            reason: "connect",
            data: service.getState(),
        })
        sendJson(ws, {
            type: "sync_meta",
            data: {
                revision: syncEvents.getRevision(),
            },
        })

        ws.on("message", (raw) => {
            void handleMessage(ws, raw, service, cd)
        })
    })

    return {
        wss,
        async close(): Promise<void> {
            server.off("upgrade", onUpgrade)
            service.off("state", onState)
            service.off("progress", onProgress)
            service.off("error", onError)
            cd?.off("change", onCdChange)
            syncEvents.off("event", onSyncEvent)

            for (const client of wss.clients) {
                client.close(1001, "Server shutting down")
            }

            await new Promise<void>((resolve, reject) => {
                wss.close((err) => (err ? reject(err) : resolve()))
            })
        },
    }
}

async function handleMessage(
    ws: WebSocket,
    raw: RawData,
    service: PlayerService,
    cd?: CdService
): Promise<void> {
    let parsed: unknown
    try {
        parsed = JSON.parse(rawDataToString(raw))
    } catch {
        sendJson(ws, { type: "error", message: "Invalid JSON message" })
        return
    }

    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        sendJson(ws, { type: "error", message: "Message must be a JSON object" })
        return
    }

    const msg = parsed as IncomingMessage
    const requestId = typeof msg.requestId === "string" ? msg.requestId : undefined
    const action = msg.action

    if (typeof action !== "string" || action.trim().length === 0) {
        sendJson(ws, {
            type: "error",
            ...(requestId ? { requestId } : {}),
            message: "Missing or invalid action",
        })
        return
    }

    try {
        switch (action) {
            case "play": {
                const req: PlayRequest = {}
                if (msg.source !== undefined) req.source = msg.source as PlaySource
                if (msg.playlist !== undefined) req.playlist = msg.playlist as PlaylistItem[]
                if (msg.index !== undefined) req.index = msg.index as number
                if (msg.device !== undefined) {
                    if (typeof msg.device !== "string") {
                        throw new PlayerError("Device must be a string")
                    }
                    req.device = msg.device
                }
                await service.play(req)
                break
            }
            case "pause":
                await service.pause()
                break
            case "resume":
                await service.resume()
                break
            case "toggle":
                await service.toggle()
                break
            case "stop":
                await service.stop()
                break
            case "next":
                await service.next()
                break
            case "prev":
                await service.prev()
                break
            case "jump":
                await service.jump(msg.index as number)
                break
            case "seek":
                await service.seek(msg.position as number)
                break
            case "setMode":
                await service.setMode(msg.mode as PlayMode)
                break
            case "setVolume":
                await service.setVolume(msg.volume as number)
                break
            case "setMute":
                await service.setMute(msg.muted as boolean)
                break
            case "getState":
                sendJson(ws, {
                    type: "state",
                    reason: "sync",
                    data: service.getState(),
                })
                break
            case "getCdStatus": {
                if (!cd) {
                    throw new PlayerError("CD service is not available")
                }
                const device = typeof msg.device === "string" ? msg.device : undefined
                const status = await cd.getStatus(device)
                sendJson(ws, {
                    type: "cd_status",
                    data: status,
                })
                break
            }
            default:
                throw new PlayerError(`Unknown action: ${action}`)
        }

        if (requestId) {
            sendJson(ws, {
                type: "ack",
                requestId,
                action,
            })
        }
    } catch (err) {
        const message = err instanceof Error ? err.message : "Internal player error"
        if (!(err instanceof PlayerError)) {
            console.error(err)
        }
        sendJson(ws, {
            type: "error",
            ...(requestId ? { requestId } : {}),
            message,
        })
    }
}
