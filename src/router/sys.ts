import { Router } from "express"
import { getSysInfo } from "../services/sys.js"

export const router = Router()

router.get("/info", (req, res) => {
    res.json(getSysInfo())
})