import express from "express"
import { apiRouter } from "./router/index.js"

export function createApp() {
    const app = express()
    app.use("/api/v1", apiRouter)
    return app;
}