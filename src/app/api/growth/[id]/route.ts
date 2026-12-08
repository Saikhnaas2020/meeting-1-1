import { requireUser } from "@/lib/auth"
import { handle } from "@/lib/http"
import { deleteGrowth } from "@/lib/meetings"

type Ctx = { params: Promise<{ id: string }> }

export async function DELETE(_request: Request, { params }: Ctx) {
  return handle(async () => ({ entries: await deleteGrowth(await requireUser(), (await params).id) }))
}
