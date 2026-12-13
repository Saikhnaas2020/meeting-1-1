import { requireUser } from "@/lib/auth"
import { handle } from "@/lib/http"
import { getMyBadges } from "@/lib/meetings"

export const dynamic = "force-dynamic"

export async function GET() {
  return handle(async () => getMyBadges(await requireUser()))
}
