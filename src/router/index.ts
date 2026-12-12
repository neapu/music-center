import { Router } from "express"
import { healthRouter } from "./health.js"
import { router as sysRouter } from "./sys.js"

export const apiRouter = Router();

apiRouter.use("/health", healthRouter);
apiRouter.use("/sys", sysRouter);