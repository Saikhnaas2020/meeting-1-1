import { requireUser } from "@/lib/auth"
import { handle } from "@/lib/http"
import { getRecommendations } from "@/lib/meetings"

export const dynamic = "force-dynamic"

/** Who is overdue for a conversation. Also creates (deduplicated) notifications. */
export async function GET() {
  return handle(async () => ({ recommendations: await getRecommendations(await requireUser()) }))
}
