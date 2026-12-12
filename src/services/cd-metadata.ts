import crypto from "node:crypto"

export interface CdToc {
    firstTrack: number
    lastTrack: number
    leadOutOffset: number
    trackOffsets: number[]
}

const CD_FRAMES_PER_SECOND = 75
const CD_PREGAP_FRAMES = 150

export function buildCdTocFromTrackStarts(trackStartTimes: number[], totalDuration: number): CdToc {
    const trackOffsets = trackStartTimes.map(
        (sec) => Math.max(0, Math.round(sec * CD_FRAMES_PER_SECOND)) + CD_PREGAP_FRAMES
    )
    const leadOutOffset =
        Math.max(0, Math.round(totalDuration * CD_FRAMES_PER_SECOND)) + CD_PREGAP_FRAMES

    return {
        firstTrack: 1,
        lastTrack: trackOffsets.length,
        leadOutOffset,
        trackOffsets,
    }
}

function hexPad(value: number, width: number): string {
    return (value >>> 0).toString(16).toUpperCase().padStart(width, "0")
}

export function computeMusicBrainzDiscId(toc: CdToc): string {
    let payload = hexPad(toc.firstTrack, 2) + hexPad(toc.lastTrack, 2) + hexPad(toc.leadOutOffset, 8)
    for (let i = 0; i < 99; i++) {
        payload += hexPad(toc.trackOffsets[i] ?? 0, 8)
    }

    const digest = crypto.createHash("sha1").update(payload, "ascii").digest("base64")
    return digest.replace(/\+/g, ".").replace(/\//g, "_").replace(/=/g, "-")
}
