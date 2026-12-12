import { createApp } from "./app.js"
import { env } from "./config/env.js"

const app = createApp()

const server = app.listen(env.port, ()=>{
    console.log(`Server running on port ${env.port}`);
});

let shuttingDown = false;
function shutdown(signal: string) {
    if(shuttingDown) return;
    shuttingDown = true;
    console.log(`\nReceived ${signal}, shutting down...`);
    server.close();
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);