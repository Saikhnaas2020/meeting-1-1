import { requireUser } from "@/lib/auth"
import { handle } from "@/lib/http"
import { getDepartmentInsights, logView } from "@/lib/meetings"

export const dynamic = "force-dynamic"

export async function GET() {
  return handle(async () => {
    const user = await requireUser()
    const insights = await getDepartmentInsights(user)
    await logView(user, "department_insights", null)
    return { insights }
  })
}
