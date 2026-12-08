import { requireUser } from "@/lib/auth"
import { handle } from "@/lib/http"
import { getPersonInsight, logView } from "@/lib/meetings"

export const dynamic = "force-dynamic"

type Ctx = { params: Promise<{ id: string }> }

export async function GET(_request: Request, { params }: Ctx) {
  return handle(async () => {
    const { id } = await params
    const user = await requireUser()
    const insight = await getPersonInsight(user, id)
    await logView(user, "person_insight", insight.person.id)
    return { insight }
  })
}
