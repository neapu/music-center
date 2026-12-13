import { EventEmitter } from "node:events"
import type { BackgroundInfo } from "./background.js"
import type { MusicInfo, PlaylistDetail } from "./db.js"

export type SyncEventMessage =
    | { type: "music_created"; revision: number; data: MusicInfo }
    | { type: "music_updated"; revision: number; data: MusicInfo }
    | { type: "music_deleted"; revision: number; data: { hash: string } }
    | { type: "playlist_created"; revision: number; data: PlaylistDetail }
    | { type: "playlist_updated"; revision: number; data: PlaylistDetail }
    | { type: "playlist_deleted"; revision: number; data: { id: string } }
    | { type: "background_created"; revision: number; data: BackgroundInfo }

export interface SyncEventMap {
    event: [msg: SyncEventMessage]
    music_updated: [music: MusicInfo]
    music_deleted: [hash: string]
}

export class SyncEventBus extends EventEmitter<SyncEventMap> {
    private revision = 1

    getRevision(): number {
        return this.revision
    }

    private nextRevision(): number {
        this.revision += 1
        return this.revision
    }

    emitMusicCreated(music: MusicInfo): void {
        this.emit("event", {
            type: "music_created",
            revision: this.nextRevision(),
            data: music,
        })
    }

    emitMusicUpdated(music: MusicInfo): void {
        this.emit("music_updated", music)
        this.emit("event", {
            type: "music_updated",
            revision: this.nextRevision(),
            data: music,
        })
    }

    emitMusicDeleted(hash: string): void {
        this.emit("music_deleted", hash)
        this.emit("event", {
            type: "music_deleted",
            revision: this.nextRevision(),
            data: { hash },
        })
    }

    emitPlaylistCreated(playlist: PlaylistDetail): void {
        this.emit("event", {
            type: "playlist_created",
            revision: this.nextRevision(),
            data: playlist,
        })
    }

    emitPlaylistUpdated(playlist: PlaylistDetail): void {
        this.emit("event", {
            type: "playlist_updated",
            revision: this.nextRevision(),
            data: playlist,
        })
    }

    emitPlaylistDeleted(id: string): void {
        this.emit("event", {
            type: "playlist_deleted",
            revision: this.nextRevision(),
            data: { id },
        })
    }

    emitBackgroundCreated(info: BackgroundInfo): void {
        this.emit("event", {
            type: "background_created",
            revision: this.nextRevision(),
            data: info,
        })
    }
}

export const syncEventBus = new SyncEventBus()
