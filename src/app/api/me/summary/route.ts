import { requireUser } from "@/lib/auth"
import { handle, readJson } from "@/lib/http"
import { getMySummary, saveMyReview } from "@/lib/meetings"

export const dynamic = "force-dynamic"

/** The employee previews their own summary (observations + sources) before HR. */
export async function GET() {
  return handle(async () => ({ summary: await getMySummary(await requireUser()) }))
}

export async function POST(request: Request) {
  return handle(async () => {
    const user = await requireUser()
    return { summary: await saveMyReview(user, await readJson(request)) }
  })
}
