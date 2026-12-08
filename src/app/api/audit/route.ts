import { requireUser } from "@/lib/auth"
import { handle } from "@/lib/http"
import { listAudit } from "@/lib/meetings"

export const dynamic = "force-dynamic"

export async function GET() {
  return handle(async () => ({ events: await listAudit(await requireUser()) }))
}
