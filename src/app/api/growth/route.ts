import { requireUser } from "@/lib/auth"
import { handle, readJson } from "@/lib/http"
import { addGrowth, listGrowth } from "@/lib/meetings"

export const dynamic = "force-dynamic"

/** Personal growth history: only the owner can read or change it. */
export async function GET() {
  return handle(async () => ({ entries: await listGrowth(await requireUser()) }))
}

export async function POST(request: Request) {
  return handle(async () => {
    const user = await requireUser()
    return { entries: await addGrowth(user, await readJson(request)) }
  }, 201)
}
