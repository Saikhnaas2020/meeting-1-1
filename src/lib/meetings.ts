/**
 * Meeting service. Every exported function takes the authenticated actor and
 * enforces authorization here, on the server — never in the browser.
 */
import { z } from "zod"
import type { PoolClient } from "pg"
import { query, tx } from "./db"
import {
  AppError,
  HR_TEAM_NAME,
  HR_TOPICS,
  MANAGER_TOPICS,
  MIN_REPORTING,
  MODE_LABEL,
  TIMES,
  type Meeting,
  type SessionUser,
  type Initiator,
  type Status,
} from "./types"
import { ALL_TYPES, GUIDES, HR_TYPES, MANAGER_TYPES, typeFromTopics, type MeetingType } from "./guides"

// ---------- helpers ----------

const UB_OFFSET_MS = 8 * 60 * 60 * 1000 // Asia/Ulaanbaatar, no DST

export function todayKey(offsetDays = 0) {
  return new Date(Date.now() + UB_OFFSET_MS + offsetDays * 86_400_000)
    .toISOString()
    .slice(0, 10)
}

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input)
  if (!result.success) {
    throw new AppError(400, result.error.issues[0]?.message ?? "Буруу өгөгдөл илгээгдлээ.")
  }
  return result.data
}

const idSchema = z.uuid({ error: "Буруу ID байна." })
const dateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, { error: "Огноо буруу байна." })
  .refine((d) => d >= todayKey(0) && d <= todayKey(60), {
    error: "Өнөөдрөөс хойш 60 хоногийн доторх өдөр сонгоно уу.",
  })
const timeSchema = z.enum(TIMES as [string, ...string[]], {
  error: "Боломжит цагаас сонгоно уу.",
})

/** SQL condition: may this user see meeting m at all? */
const ACCESS_SQL = (userParam: string, roleParam: string) => `(
  m.employee_id = ${userParam}
  OR m.requester_id = ${userParam}
  OR (m.recipient_type = 'manager' AND m.recipient_id = ${userParam})
  OR (m.recipient_type = 'hr' AND ${roleParam} = 'hr')
)`

type MeetingRow = {
  id: string
  requester_id: string
  employee_id: string
  initiator: Initiator
  recipient_type: "manager" | "hr"
  recipient_id: string | null
  status: Status
  proposed_time: string | null
}

/** The employee the conversation is about. */
function isEmployeeSide(actor: SessionUser, m: Pick<MeetingRow, "employee_id">) {
  return m.employee_id === actor.id
}

/** The manager (manager channel) or any HR user (HR channel). */
function isStaffSide(
  actor: SessionUser,
  m: Pick<MeetingRow, "employee_id" | "recipient_type" | "recipient_id">,
) {
  if (m.employee_id === actor.id) return false
  if (m.recipient_type === "manager") return m.recipient_id === actor.id
  return actor.role === "hr"
}

/** Side that started the meeting; it accepts proposals. The other side confirms / proposes. */
function isInitiatorSide(actor: SessionUser, m: MeetingRow) {
  return m.initiator === "employee" ? isEmployeeSide(actor, m) : isStaffSide(actor, m)
}

function isInviteeSide(actor: SessionUser, m: MeetingRow) {
  return m.initiator === "employee" ? isStaffSide(actor, m) : isEmployeeSide(actor, m)
}

async function lockMeeting(c: PoolClient, actor: SessionUser, meetingId: string) {
  const { rows } = await c.query(
    `SELECT m.id, m.requester_id, m.employee_id, m.initiator, m.recipient_type, m.recipient_id,
            m.status, m.proposed_time
       FROM meetings m
      WHERE m.id = $1 AND ${ACCESS_SQL("$2", "$3")}
      FOR UPDATE`,
    [meetingId, actor.id, actor.role],
  )
  if (!rows[0]) throw new AppError(404, "Уулзалт олдсонгүй.")
  return rows[0] as MeetingRow
}

async function logActivity(
  c: PoolClient,
  actorId: string,
  entityType: string,
  entityId: string,
  action: string,
) {
  await c.query(
    "INSERT INTO activity_log (actor_id, entity_type, entity_id, action) VALUES ($1, $2, $3, $4)",
    [actorId, entityType, entityId, action],
  )
}

async function addHistory(
  c: PoolClient,
  meetingId: string,
  actorId: string,
  action: string,
  from: Status | null,
  to: Status | null,
  details?: Record<string, unknown>,
) {
  await c.query(
    `INSERT INTO meeting_history (meeting_id, actor_id, action, from_status, to_status, details)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [meetingId, actorId, action, from, to, details ? JSON.stringify(details) : null],
  )
}

/** Notify the other side of the meeting. HR-team meetings without an assignee notify every HR user. */
async function notifyOtherSide(
  c: PoolClient,
  actor: SessionUser,
  m: MeetingRow,
  message: string,
) {
  const targets: string[] = []
  if (!isEmployeeSide(actor, m)) targets.push(m.employee_id)
  else if (m.recipient_id) targets.push(m.recipient_id)
  else {
    const { rows } = await c.query("SELECT id FROM users WHERE role = 'hr' AND id <> $1", [actor.id])
    targets.push(...rows.map((r: { id: string }) => r.id))
  }
  for (const userId of targets) {
    await c.query(
      "INSERT INTO notifications (user_id, meeting_id, message) VALUES ($1, $2, $3)",
      [userId, m.id, message],
    )
  }
}

function formatDue(date: string | null) {
  if (!date) return null
  const [, month, day] = date.split("-").map(Number)
  return `${month} сарын ${day}`
}

// ---------- reads ----------

const MEETING_SELECT = `
  SELECT m.id, m.requester_id, m.employee_id, m.initiator, m.meeting_type, m.purpose, m.agenda,
         m.recipient_type, m.recipient_id, m.topics, m.note,
         m.shared_notes, m.summary, m.summary_employee_ok, m.summary_staff_ok, m.off_record,
         to_char(m.meeting_date, 'YYYY-MM-DD') AS date_key,
         m.meeting_time, m.backup_time, m.proposed_time, m.duration_minutes,
         m.mode, m.status, m.created_at,
         e.name AS requester_name, e.initials AS requester_initials,
         rc.name AS recipient_name, rc.initials AS recipient_initials,
         EXISTS (
           SELECT 1 FROM conversation_pulse p
            WHERE p.meeting_id = m.id AND p.respondent_id = $1
         ) AS pulse_submitted,
         COALESCE((
           SELECT json_agg(json_build_object(
                    'id', a.id, 'title', a.title, 'owner_id', a.owner_id,
                    'owner_name', o.name, 'due', to_char(a.due_date, 'YYYY-MM-DD'),
                    'status', a.status) ORDER BY a.created_at)
             FROM action_items a JOIN users o ON o.id = a.owner_id
            WHERE a.meeting_id = m.id
         ), '[]'::json) AS follow_ups
    FROM meetings m
    JOIN users e ON e.id = m.employee_id
    LEFT JOIN users rc ON rc.id = m.recipient_id
   WHERE ${ACCESS_SQL("$1", "$2")}`

type ListRow = MeetingRow & {
  shared_notes: string | null
  summary: string | null
  summary_employee_ok: boolean
  summary_staff_ok: boolean
  off_record: boolean
  meeting_type: MeetingType
  purpose: string | null
  agenda: string[]
  topics: string[]
  note: string | null
  date_key: string
  meeting_time: string
  backup_time: string | null
  duration_minutes: number
  mode: "in_person" | "teams"
  created_at: Date
  requester_name: string
  requester_initials: string
  recipient_name: string | null
  recipient_initials: string | null
  pulse_submitted: boolean
  follow_ups: {
    id: string
    title: string
    owner_id: string
    owner_name: string
    due: string | null
    status: "open" | "done"
  }[]
}

function toDto(row: ListRow, actor: SessionUser): Meeting {
  const isHr = row.recipient_type === "hr"
  const type: MeetingType = ALL_TYPES.includes(row.meeting_type) ? row.meeting_type : "general"
  return {
    id: row.id,
    isMine: isEmployeeSide(actor, row),
    initiator: row.initiator,
    canRespond: row.status === "pending" && isInviteeSide(actor, row),
    canAccept: row.status === "proposed" && isInitiatorSide(actor, row),
    type,
    typeLabel: GUIDES[type].label,
    purpose: row.purpose ?? undefined,
    agenda: row.agenda ?? [],
    recipientType: row.recipient_type,
    employee: row.requester_name,
    employeeInitials: row.requester_initials,
    employeeId: row.employee_id,
    manager: isHr ? HR_TEAM_NAME : (row.recipient_name ?? "—"),
    managerInitials: isHr ? "HR" : (row.recipient_initials ?? "—"),
    topics: row.topics,
    note: row.note ?? undefined,
    date: row.date_key,
    time: row.meeting_time,
    backupTime: row.backup_time ?? undefined,
    alternateTime: row.status === "proposed" ? (row.proposed_time ?? undefined) : undefined,
    duration: `${row.duration_minutes} минут`,
    mode: MODE_LABEL[row.mode],
    status: row.status,
    createdAt: new Date(row.created_at).getTime(),
    pulseSubmitted: row.pulse_submitted,
    sharedNotes: row.shared_notes ?? undefined,
    summary: row.summary ?? undefined,
    summaryConfirmed: { employee: row.summary_employee_ok, staff: row.summary_staff_ok },
    offRecord: row.off_record,
    followUps: row.follow_ups.map((f) => ({
      id: f.id,
      task: f.title,
      owner: f.owner_name,
      ownerIsMe: f.owner_id === actor.id,
      due: formatDue(f.due),
      done: f.status === "done",
    })),
  }
}

export async function listMeetings(actor: SessionUser): Promise<Meeting[]> {
  const rows = await query<ListRow>(
    `${MEETING_SELECT} ORDER BY m.meeting_date, m.meeting_time`,
    [actor.id, actor.role],
  )
  return rows.map((row) => toDto(row, actor))
}

export async function getMeeting(actor: SessionUser, meetingId: string): Promise<Meeting> {
  const id = parse(idSchema, meetingId)
  const rows = await query<ListRow>(`${MEETING_SELECT} AND m.id = $3`, [actor.id, actor.role, id])
  if (!rows[0]) throw new AppError(404, "Уулзалт олдсонгүй.")
  return toDto(rows[0], actor)
}

// ---------- create ----------

const createSchema = z
  .object({
    recipient: z.enum(["manager", "hr"], { error: "Уулзах хүнээ сонгоно уу." }),
    topics: z
      .array(z.string().max(60))
      .min(1, { error: "Ярилцах сэдвээс дор хаяж нэгийг сонгоорой." })
      .max(6),
    note: z.string().trim().max(240, { error: "Тайлбар 240 тэмдэгтээс хэтэрсэн байна." }).optional(),
    date: dateSchema,
    time: timeSchema,
    backupTime: z.union([timeSchema, z.literal("")]).optional(),
    mode: z.enum(["Биечлэн", "Microsoft Teams"]),
    requestKey: z.uuid({ error: "Хүсэлтийн түлхүүр буруу байна." }),
    offRecord: z.boolean().optional(),
  })
  .refine((v) => !v.backupTime || v.backupTime !== v.time, {
    error: "Өөр боломжит цаг үндсэн цагаас ялгаатай байх ёстой.",
  })
  .refine(
    (v) => v.topics.every((t) => (v.recipient === "hr" ? HR_TOPICS : MANAGER_TOPICS).includes(t)),
    { error: "Сэдэв буруу байна." },
  )

export async function createMeeting(actor: SessionUser, input: unknown): Promise<Meeting> {
  const data = parse(createSchema, input)
  if (data.recipient === "manager" && !actor.managerId) {
    throw new AppError(400, "Танд шууд удирдлага бүртгэгдээгүй байна. HR-тэй холбогдоно уу.")
  }
  if (data.recipient === "hr" && actor.role === "hr") {
    throw new AppError(403, "HR ажилтан өөрийн багт хүсэлт илгээх боломжгүй.")
  }

  const meetingId = await tx(async (c) => {
    const inserted = await c.query(
      `INSERT INTO meetings (requester_id, recipient_type, recipient_id, topics, note,
                             meeting_date, meeting_time, backup_time, mode, status, request_key,
                             employee_id, initiator, meeting_type, off_record)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'pending', $10, $1, 'employee', $11, $12)
       ON CONFLICT (request_key) DO NOTHING
       RETURNING id`,
      [
        actor.id,
        data.recipient,
        data.recipient === "manager" ? actor.managerId : null,
        [...new Set(data.topics)],
        data.note || null,
        data.date,
        data.time,
        data.backupTime || null,
        data.mode === "Биечлэн" ? "in_person" : "teams",
        data.requestKey,
        typeFromTopics(data.topics),
        data.offRecord ?? false,
      ],
    )
    if (!inserted.rows[0]) {
      // Same request submitted twice (double click / retry): return the original.
      const existing = await c.query(
        "SELECT id FROM meetings WHERE request_key = $1 AND requester_id = $2",
        [data.requestKey, actor.id],
      )
      if (!existing.rows[0]) throw new AppError(409, "Хүсэлтийг давхар илгээх боломжгүй.")
      return existing.rows[0].id as string
    }
    const id = inserted.rows[0].id as string
    const row: MeetingRow = {
      id,
      requester_id: actor.id,
      employee_id: actor.id,
      initiator: "employee",
      recipient_type: data.recipient,
      recipient_id: data.recipient === "manager" ? actor.managerId : null,
      status: "pending",
      proposed_time: null,
    }
    await addHistory(c, id, actor.id, "created", null, "pending")
    await logActivity(c, actor.id, "meeting", id, "create")
    await notifyOtherSide(c, actor, row, `${actor.name} танд уулзалтын хүсэлт илгээлээ.`)
    return id
  })
  return getMeeting(actor, meetingId)
}

// ---------- lifecycle ----------

const actionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("confirm") }),
  z.object({ action: z.literal("propose"), date: dateSchema, time: timeSchema }),
  z.object({ action: z.literal("accept") }),
  z.object({ action: z.literal("cancel") }),
  z.object({ action: z.literal("complete") }),
])

export async function updateMeetingStatus(
  actor: SessionUser,
  meetingId: string,
  input: unknown,
): Promise<Meeting> {
  const id = parse(idSchema, meetingId)
  const data = parse(actionSchema, input)

  await tx(async (c) => {
    const m = await lockMeeting(c, actor, id)
    const invitee = isInviteeSide(actor, m)
    const initiatorSide = isInitiatorSide(actor, m)
    const staff = isStaffSide(actor, m)
    const assignHr = m.recipient_type === "hr" && staff ? actor.id : m.recipient_id
    let next: Status
    let message: string

    switch (data.action) {
      case "confirm":
        if (!invitee) throw new AppError(403, "Энэ уулзалтыг батлах эрх танд байхгүй.")
        if (m.status !== "pending") throw new AppError(409, "Зөвхөн хүлээгдэж буй хүсэлтийг батална.")
        next = "confirmed"
        await c.query(
          "UPDATE meetings SET status = $2, recipient_id = $3, updated_at = now() WHERE id = $1",
          [id, next, assignHr],
        )
        message = `${actor.name} уулзалтын цагийг баталгаажууллаа.`
        break

      case "propose":
        if (!invitee) throw new AppError(403, "Шинэ цаг санал болгох эрх танд байхгүй.")
        if (!["pending", "proposed", "confirmed"].includes(m.status)) {
          throw new AppError(409, "Энэ уулзалтын цагийг өөрчлөх боломжгүй.")
        }
        next = "proposed"
        await c.query(
          `UPDATE meetings SET status = $2, meeting_date = $3, proposed_time = $4,
                  recipient_id = $5, updated_at = now() WHERE id = $1`,
          [id, next, data.date, data.time, assignHr],
        )
        message = `${actor.name} уулзалтад шинэ цаг санал болголоо.`
        break

      case "accept":
        if (!initiatorSide) throw new AppError(403, "Санал болгосон цагийг зөвхөн уулзалт санаачлагч хүлээн авна.")
        if (m.status !== "proposed") throw new AppError(409, "Хүлээн авах шинэ цаг алга.")
        next = "confirmed"
        await c.query(
          `UPDATE meetings SET status = $2, meeting_time = proposed_time, proposed_time = NULL,
                  updated_at = now() WHERE id = $1`,
          [id, next],
        )
        message = `${actor.name} санал болгосон цагийг зөвшөөрлөө.`
        break

      case "cancel":
        if (!invitee && !initiatorSide) throw new AppError(403, "Энэ уулзалтыг цуцлах эрх танд байхгүй.")
        if (!["pending", "proposed", "confirmed"].includes(m.status)) {
          throw new AppError(409, "Энэ уулзалтыг цуцлах боломжгүй.")
        }
        next = "cancelled"
        await c.query("UPDATE meetings SET status = $2, updated_at = now() WHERE id = $1", [id, next])
        message = `${actor.name} уулзалтыг цуцаллаа.`
        break

      case "complete":
        if (!staff) throw new AppError(403, "Уулзалтыг зөвхөн удирдлага эсвэл HR дуусгана.")
        if (m.status !== "confirmed") throw new AppError(409, "Зөвхөн баталгаажсан уулзалтыг дуусгана.")
        next = "completed"
        await c.query("UPDATE meetings SET status = $2, updated_at = now() WHERE id = $1", [id, next])
        message = "Уулзалт дууслаа. Уулзалт хэр үр дүнтэй байсныг 1 минутад үнэлнэ үү."
        break
    }

    await addHistory(c, id, actor.id, data.action, m.status, next,
      data.action === "propose" ? { date: data.date, time: data.time } : undefined)
    await logActivity(c, actor.id, "meeting", id, data.action)
    await notifyOtherSide(c, actor, m, message)
  })

  return getMeeting(actor, id)
}

// ---------- private notes (author only) ----------

async function assertAccess(actor: SessionUser, meetingId: string) {
  const rows = await query(
    `SELECT 1 FROM meetings m WHERE m.id = $1 AND ${ACCESS_SQL("$2", "$3")}`,
    [meetingId, actor.id, actor.role],
  )
  if (!rows[0]) throw new AppError(404, "Уулзалт олдсонгүй.")
}

export async function getPrivateNote(actor: SessionUser, meetingId: string) {
  const id = parse(idSchema, meetingId)
  await assertAccess(actor, id)
  const rows = await query<{ content: string; updated_at: Date }>(
    "SELECT content, updated_at FROM private_notes WHERE meeting_id = $1 AND author_id = $2",
    [id, actor.id],
  )
  return { content: rows[0]?.content ?? "", updatedAt: rows[0]?.updated_at ?? null }
}

const noteSchema = z.object({
  content: z.string().max(5000, { error: "Тэмдэглэл 5000 тэмдэгтээс хэтэрсэн байна." }),
})

export async function savePrivateNote(actor: SessionUser, meetingId: string, input: unknown) {
  const id = parse(idSchema, meetingId)
  const { content } = parse(noteSchema, input)
  await assertAccess(actor, id)
  await assertOnRecord(id)
  await tx(async (c) => {
    if (!content.trim()) {
      await c.query("DELETE FROM private_notes WHERE meeting_id = $1 AND author_id = $2", [id, actor.id])
    } else {
      await c.query(
        `INSERT INTO private_notes (meeting_id, author_id, content) VALUES ($1, $2, $3)
         ON CONFLICT (meeting_id, author_id)
         DO UPDATE SET content = EXCLUDED.content, updated_at = now()`,
        [id, actor.id, content],
      )
    }
    await logActivity(c, actor.id, "private_note", id, "save") // content is never logged
  })
  return getPrivateNote(actor, id)
}

// ---------- shared follow-up actions ----------

const followUpSchema = z.object({
  task: z.string().trim().min(2, { error: "Ажлын нэрийг бичнэ үү." }).max(200),
  ownerId: idSchema,
  due: z.union([z.string().regex(/^\d{4}-\d{2}-\d{2}$/), z.literal("")]).optional(),
})

export async function createFollowUp(actor: SessionUser, meetingId: string, input: unknown) {
  const id = parse(idSchema, meetingId)
  const data = parse(followUpSchema, input)
  await tx(async (c) => {
    const m = await lockMeeting(c, actor, id)
    const staff = isStaffSide(actor, m)
    if (!staff && !isEmployeeSide(actor, m)) {
      throw new AppError(403, "Зөвхөн оролцогчид ажил нэмнэ.")
    }
    if (!staff && data.ownerId !== actor.id) {
      throw new AppError(403, "Та зөвхөн өөртөө ажил нэмэх боломжтой.")
    }
    if (!["confirmed", "completed"].includes(m.status)) {
      throw new AppError(409, "Баталгаажсан эсвэл дууссан уулзалтад л ажил нэмнэ.")
    }
    await assertOnRecord(id)
    if (data.ownerId !== m.employee_id && data.ownerId !== actor.id) {
      throw new AppError(400, "Хариуцагч нь уулзалтын оролцогч байх ёстой.")
    }
    const { rows } = await c.query(
      `INSERT INTO action_items (meeting_id, title, owner_id, created_by, due_date)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [id, data.task, data.ownerId, actor.id, data.due || null],
    )
    await logActivity(c, actor.id, "action_item", rows[0].id, "create")
    if (data.ownerId !== actor.id) {
      await c.query(
        "INSERT INTO notifications (user_id, meeting_id, message) VALUES ($1, $2, $3)",
        [data.ownerId, id, `Танд шинэ ажил оноогдлоо: ${data.task}`],
      )
    }
  })
  return getMeeting(actor, id)
}

const toggleSchema = z.object({ done: z.boolean() })

export async function setFollowUpDone(actor: SessionUser, itemId: string, input: unknown) {
  const id = parse(idSchema, itemId)
  const { done } = parse(toggleSchema, input)
  const meetingId = await tx(async (c) => {
    const { rows } = await c.query(
      `SELECT a.id, a.meeting_id, a.owner_id, a.created_by
         FROM action_items a JOIN meetings m ON m.id = a.meeting_id
        WHERE a.id = $1 AND ${ACCESS_SQL("$2", "$3")}
        FOR UPDATE OF a`,
      [id, actor.id, actor.role],
    )
    const item = rows[0]
    if (!item) throw new AppError(404, "Ажил олдсонгүй.")
    if (item.owner_id !== actor.id && item.created_by !== actor.id) {
      throw new AppError(403, "Зөвхөн хариуцагч эсвэл үүсгэгч төлөвийг өөрчилнө.")
    }
    await c.query(
      `UPDATE action_items SET status = $2,
              completed_at = CASE WHEN $2 = 'done' THEN now() ELSE NULL END
        WHERE id = $1`,
      [id, done ? "done" : "open"],
    )
    await logActivity(c, actor.id, "action_item", id, done ? "complete" : "reopen")
    return item.meeting_id as string
  })
  return getMeeting(actor, meetingId)
}

// ---------- conversation pulse ----------

const pulseSchema = z.object({
  rating: z.number().int().min(1, { error: "1–5 оноогоор үнэлнэ үү." }).max(5),
  heard: z.number().int().min(1, { error: "Сонсогдсон эсэхийг 1–5 оноогоор үнэлнэ үү." }).max(5).optional(),
  nextStep: z.enum(["yes", "partly", "no"]).optional(),
  feedback: z.string().trim().max(500).optional(),
})

export async function submitPulse(actor: SessionUser, meetingId: string, input: unknown) {
  const id = parse(idSchema, meetingId)
  const data = parse(pulseSchema, input)
  await tx(async (c) => {
    const m = await lockMeeting(c, actor, id)
    if (!isEmployeeSide(actor, m) && !isStaffSide(actor, m)) {
      throw new AppError(403, "Зөвхөн оролцогчид үнэлгээ өгнө.")
    }
    if (m.status !== "completed") throw new AppError(409, "Уулзалт дууссаны дараа үнэлнэ.")
    try {
      await c.query("SAVEPOINT pulse")
      await c.query(
        `INSERT INTO conversation_pulse (meeting_id, respondent_id, rating, next_step, feedback, heard)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [id, actor.id, data.rating, data.nextStep ?? null, data.feedback || null, data.heard ?? null],
      )
    } catch (error) {
      if ((error as { code?: string }).code === "23505") {
        await c.query("ROLLBACK TO SAVEPOINT pulse")
        throw new AppError(409, "Та энэ уулзалтад аль хэдийн үнэлгээ өгсөн байна.")
      }
      throw error
    }
    await logActivity(c, actor.id, "pulse", id, "submit")
  })
  return getMeeting(actor, id)
}

// ---------- HR aggregate metrics (no conversation content) ----------

export async function getHrMetrics(actor: SessionUser) {
  if (actor.role !== "hr") throw new AppError(403, "Нэгтгэсэн үзүүлэлтийг зөвхөн HR харна.")
  const [counts] = await query<{
    total: string
    completed: string
    completed_30: string
    manager_total: string
    hr_total: string
  }>(
    `SELECT count(*) AS total,
            count(*) FILTER (WHERE status = 'completed') AS completed,
            count(*) FILTER (WHERE status = 'completed' AND updated_at > now() - interval '30 days') AS completed_30,
            count(*) FILTER (WHERE recipient_type = 'manager') AS manager_total,
            count(*) FILTER (WHERE recipient_type = 'hr') AS hr_total
       FROM meetings`,
  )
  const [pulse] = await query<{ responses: string; avg: string | null; yes: string }>(
    `SELECT count(*) AS responses, avg(rating) AS avg,
            count(*) FILTER (WHERE next_step = 'yes') AS yes
       FROM conversation_pulse`,
  )
  const responses = Number(pulse.responses)
  const hidden = responses < MIN_REPORTING
  return {
    total: Number(counts.total),
    completed: Number(counts.completed),
    completedLast30: Number(counts.completed_30),
    managerMeetings: Number(counts.manager_total),
    hrMeetings: Number(counts.hr_total),
    pulse: {
      responses,
      hidden,
      minReporting: MIN_REPORTING,
      avgRating: hidden || pulse.avg === null ? null : Math.round(Number(pulse.avg) * 10) / 10,
      clearNextStepPct: hidden ? null : Math.round((Number(pulse.yes) / responses) * 100),
    },
  }
}

// ---------- notifications ----------

export async function listNotifications(actor: SessionUser) {
  return query<{ id: string; message: string; meeting_id: string | null; read_at: Date | null; created_at: Date }>(
    `SELECT id, message, meeting_id, read_at, created_at
       FROM notifications WHERE user_id = $1
      ORDER BY created_at DESC LIMIT 20`,
    [actor.id],
  )
}

export async function markNotificationsRead(actor: SessionUser) {
  await query("UPDATE notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL", [actor.id])
}

// ---------- manager / HR initiated conversations ----------

const inviteSchema = z.object({
  employeeId: idSchema,
  type: z.enum(ALL_TYPES as [MeetingType, ...MeetingType[]], { error: "Уулзалтын төрлөө сонгоно уу." }),
  purpose: z
    .string()
    .trim()
    .min(5, { error: "Уулзалтын зорилгыг товч бичнэ үү." })
    .max(300, { error: "Зорилго 300 тэмдэгтээс хэтэрсэн байна." }),
  agenda: z
    .array(z.string().trim().min(2, { error: "Agenda-ийн зүйл хэт богино байна." }).max(160, { error: "Agenda-ийн зүйл 160 тэмдэгтээс хэтэрсэн байна." }))
    .min(1, { error: "Agenda-д дор хаяж нэг зүйл нэмнэ үү." })
    .max(10, { error: "Agenda 10-аас олон зүйлтэй байж болохгүй." }),
  date: dateSchema,
  time: timeSchema,
  mode: z.enum(["Биечлэн", "Microsoft Teams"]),
  requestKey: z.uuid({ error: "Хүсэлтийн түлхүүр буруу байна." }),
  offRecord: z.boolean().optional(),
})

/** A manager invites a direct report, or HR invites any non-HR colleague. */
export async function inviteMeeting(actor: SessionUser, input: unknown): Promise<Meeting> {
  if (actor.role === "employee") throw new AppError(403, "Уулзалтыг зөвхөн удирдлага эсвэл HR санаачилна.")
  const data = parse(inviteSchema, input)
  const allowed = actor.role === "hr" ? HR_TYPES : MANAGER_TYPES
  if (!allowed.includes(data.type)) throw new AppError(400, "Энэ төрлийн уулзалтыг санаачлах боломжгүй.")
  if (data.employeeId === actor.id) throw new AppError(400, "Өөртэйгөө уулзалт товлох боломжгүй.")

  const [employee] = await query<{ id: string; manager_id: string | null; role: string; name: string }>(
    "SELECT id, manager_id, role, name FROM users WHERE id = $1",
    [data.employeeId],
  )
  if (!employee) throw new AppError(404, "Ажилтан олдсонгүй.")
  if (actor.role === "manager" && employee.manager_id !== actor.id) {
    throw new AppError(403, "Зөвхөн өөрийн багийн ажилтантай уулзалт товлоно.")
  }
  if (actor.role === "hr" && employee.role === "hr") {
    throw new AppError(400, "HR багийн гишүүнтэй энэ хэсгээс уулзалт товлох боломжгүй.")
  }
  const channel = actor.role === "hr" ? "hr" : "manager"

  const meetingId = await tx(async (c) => {
    const inserted = await c.query(
      `INSERT INTO meetings (requester_id, recipient_type, recipient_id, topics, meeting_date, meeting_time,
                             mode, status, request_key, employee_id, initiator, meeting_type, purpose, agenda, off_record)
       VALUES ($1, $2, $1, $3, $4, $5, $6, 'pending', $7, $8, $9, $10, $11, $12, $13)
       ON CONFLICT (request_key) DO NOTHING
       RETURNING id`,
      [
        actor.id,
        channel,
        [GUIDES[data.type].label],
        data.date,
        data.time,
        data.mode === "Биечлэн" ? "in_person" : "teams",
        data.requestKey,
        employee.id,
        actor.role,
        data.type,
        data.purpose,
        [...new Set(data.agenda)],
        data.offRecord ?? false,
      ],
    )
    if (!inserted.rows[0]) {
      const existing = await c.query("SELECT id FROM meetings WHERE request_key = $1 AND requester_id = $2", [
        data.requestKey,
        actor.id,
      ])
      if (!existing.rows[0]) throw new AppError(409, "Хүсэлтийг давхар илгээх боломжгүй.")
      return existing.rows[0].id as string
    }
    const id = inserted.rows[0].id as string
    await addHistory(c, id, actor.id, "invited", null, "pending", { type: data.type })
    await logActivity(c, actor.id, "meeting", id, "invite")
    await c.query("INSERT INTO notifications (user_id, meeting_id, message) VALUES ($1, $2, $3)", [
      employee.id,
      id,
      `${actor.name} тантай "${GUIDES[data.type].label}" уулзалт хийхийг санал болголоо.`,
    ])
    return id
  })
  return getMeeting(actor, meetingId)
}

// ---------- people the actor can start a conversation with ----------

export type Person = {
  id: string
  name: string
  initials: string
  role: "employee" | "manager" | "hr"
  department: string | null
  jobTitle: string | null
  managerName: string | null
  lastMeeting: string | null
  daysSinceLast: number | null
  upcoming: number
  openActions: number
}

export async function listPeople(actor: SessionUser): Promise<Person[]> {
  if (actor.role === "employee") throw new AppError(403, "Энэ жагсаалтыг зөвхөн удирдлага, HR харна.")
  // Manager: only meetings on the manager channel with themselves. HR: every meeting (counts only).
  const scope = actor.role === "manager" ? "AND m.recipient_type = 'manager' AND m.recipient_id = $1" : ""
  const filter = actor.role === "manager" ? "u.manager_id = $1" : "u.role <> 'hr' AND u.id <> $1"
  const rows = await query<{
    id: string
    name: string
    initials: string
    role: Person["role"]
    department: string | null
    job_title: string | null
    manager_name: string | null
    last_meeting: string | null
    days_since: number | null
    upcoming: string
    open_actions: string
  }>(
    `SELECT u.id, u.name, u.initials, u.role, u.department, u.job_title, mg.name AS manager_name,
            to_char(max(m.meeting_date) FILTER (WHERE m.status = 'completed'), 'YYYY-MM-DD') AS last_meeting,
            (current_date - max(m.meeting_date) FILTER (WHERE m.status = 'completed'))::int AS days_since,
            count(m.id) FILTER (WHERE m.status IN ('pending', 'proposed', 'confirmed')) AS upcoming,
            (SELECT count(*) FROM action_items a JOIN meetings am ON am.id = a.meeting_id
              WHERE a.owner_id = u.id AND a.status = 'open'
                ${actor.role === "manager" ? "AND am.recipient_type = 'manager' AND am.recipient_id = $1" : ""}) AS open_actions
       FROM users u
       LEFT JOIN users mg ON mg.id = u.manager_id
       LEFT JOIN meetings m ON m.employee_id = u.id ${scope}
      WHERE ${filter}
      GROUP BY u.id, mg.name
      ORDER BY u.name`,
    [actor.id],
  )
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    initials: r.initials,
    role: r.role,
    department: r.department,
    jobTitle: r.job_title,
    managerName: r.manager_name,
    lastMeeting: r.last_meeting,
    daysSinceLast: r.days_since,
    upcoming: Number(r.upcoming),
    openActions: Number(r.open_actions),
  }))
}

// ---------- off the record ----------

async function assertOnRecord(meetingId: string) {
  const [row] = await query<{ off_record: boolean }>("SELECT off_record FROM meetings WHERE id = $1", [meetingId])
  if (row?.off_record) throw new AppError(409, "Off the record уулзалтад юу ч хадгалагдахгүй.")
}

// ---------- shared notes, agenda, two-key summary ----------

const contentSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("addAgenda"), item: z.string().trim().min(2, { error: "Сэдвээ бичнэ үү." }).max(160) }),
  z.object({ action: z.literal("offRecord"), on: z.boolean() }),
  z.object({ action: z.literal("sharedNotes"), content: z.string().max(5000, { error: "Тэмдэглэл 5000 тэмдэгтээс хэтэрсэн байна." }) }),
  z.object({ action: z.literal("summary"), content: z.string().trim().min(5, { error: "Хураангуйг бичнэ үү." }).max(3000) }),
  z.object({ action: z.literal("confirmSummary") }),
])

export async function updateMeetingContent(actor: SessionUser, meetingId: string, input: unknown): Promise<Meeting> {
  const id = parse(idSchema, meetingId)
  const data = parse(contentSchema, input)
  await tx(async (c) => {
    const m = await lockMeeting(c, actor, id)
    const employeeSide = isEmployeeSide(actor, m)
    const staffSide = isStaffSide(actor, m)
    if (!employeeSide && !staffSide) throw new AppError(403, "Зөвхөн оролцогчид өөрчилнө.")
    const { rows } = await c.query(
      "SELECT off_record, agenda, summary, summary_employee_ok, summary_staff_ok FROM meetings WHERE id = $1",
      [id],
    )
    const cur = rows[0] as { off_record: boolean; agenda: string[]; summary: string | null; summary_employee_ok: boolean; summary_staff_ok: boolean }
    const active = ["pending", "proposed", "confirmed"].includes(m.status)
    let message: string | null = null

    switch (data.action) {
      case "addAgenda": {
        if (!active) throw new AppError(409, "Дууссан уулзалтын agenda-г өөрчлөхгүй.")
        if (cur.agenda.length >= 10) throw new AppError(409, "Agenda 10 хүртэл зүйлтэй байна.")
        if (cur.agenda.includes(data.item)) throw new AppError(409, "Энэ сэдэв аль хэдийн байна.")
        await c.query("UPDATE meetings SET agenda = array_append(agenda, $2), updated_at = now() WHERE id = $1", [id, data.item])
        message = `${actor.name} agenda-д сэдэв нэмлээ: ${data.item}`
        break
      }
      case "offRecord":
        if (!active) throw new AppError(409, "Дууссан уулзалтын горимыг өөрчлөхгүй.")
        await c.query(
          `UPDATE meetings SET off_record = $2,
                  shared_notes = CASE WHEN $2 THEN NULL ELSE shared_notes END,
                  summary = CASE WHEN $2 THEN NULL ELSE summary END,
                  summary_employee_ok = CASE WHEN $2 THEN false ELSE summary_employee_ok END,
                  summary_staff_ok = CASE WHEN $2 THEN false ELSE summary_staff_ok END,
                  updated_at = now()
            WHERE id = $1`,
          [id, data.on],
        )
        message = data.on ? `${actor.name} уулзалтыг Off the record горимд шилжүүллээ.` : `${actor.name} Off the record горимыг унтраалаа.`
        break
      case "sharedNotes":
        if (cur.off_record) throw new AppError(409, "Off the record уулзалтад юу ч хадгалагдахгүй.")
        if (m.status === "cancelled") throw new AppError(409, "Цуцлагдсан уулзалт.")
        await c.query("UPDATE meetings SET shared_notes = NULLIF($2, ''), updated_at = now() WHERE id = $1", [id, data.content.trim()])
        break
      case "summary":
        if (cur.off_record) throw new AppError(409, "Off the record уулзалтад хураангуй хадгалагдахгүй.")
        if (!["confirmed", "completed"].includes(m.status)) throw new AppError(409, "Уулзалт болсны дараа хураангуй бичнэ.")
        // Any edit needs both approvals again; the author approves their own version.
        await c.query(
          "UPDATE meetings SET summary = $2, summary_employee_ok = $3, summary_staff_ok = $4, updated_at = now() WHERE id = $1",
          [id, data.content, employeeSide, staffSide],
        )
        message = `${actor.name} уулзалтын хураангуйг илгээлээ. Та баталгаажуулна уу.`
        break
      case "confirmSummary":
        if (!cur.summary) throw new AppError(409, "Баталгаажуулах хураангуй алга.")
        await c.query(
          `UPDATE meetings SET ${employeeSide ? "summary_employee_ok" : "summary_staff_ok"} = true, updated_at = now() WHERE id = $1`,
          [id],
        )
        message = `${actor.name} уулзалтын хураангуйг баталгаажууллаа.`
        break
    }
    await logActivity(c, actor.id, "meeting", id, data.action)
    if (message) await notifyOtherSide(c, actor, m, message)
  })
  return getMeeting(actor, id)
}

// ---------- personal growth history (employee-owned, private) ----------

const GROWTH_KINDS = ["tip", "feedback", "recognition", "goal"] as const
const growthSchema = z.object({
  kind: z.enum(GROWTH_KINDS, { error: "Төрлөө сонгоно уу." }),
  content: z.string().trim().min(2, { error: "Агуулгаа бичнэ үү." }).max(600),
  meetingId: z.union([idSchema, z.literal("")]).optional(),
})

export async function listGrowth(actor: SessionUser) {
  return query<{ id: string; kind: string; content: string; meeting_id: string | null; created_at: Date; meeting_date: string | null; meeting_type: MeetingType | null }>(
    `SELECT g.id, g.kind, g.content, g.meeting_id, g.created_at,
            to_char(m.meeting_date, 'YYYY-MM-DD') AS meeting_date, m.meeting_type
       FROM growth_entries g LEFT JOIN meetings m ON m.id = g.meeting_id
      WHERE g.user_id = $1 ORDER BY g.created_at DESC`,
    [actor.id],
  )
}

export async function addGrowth(actor: SessionUser, input: unknown) {
  const data = parse(growthSchema, input)
  if (data.meetingId) {
    const [m] = await query<{ employee_id: string; off_record: boolean }>("SELECT employee_id, off_record FROM meetings WHERE id = $1", [data.meetingId])
    if (!m || m.employee_id !== actor.id) throw new AppError(404, "Уулзалт олдсонгүй.")
    if (m.off_record) throw new AppError(409, "Off the record уулзалтаас юу ч хадгалагдахгүй.")
  }
  await query("INSERT INTO growth_entries (user_id, meeting_id, kind, content) VALUES ($1, $2, $3, $4)", [
    actor.id,
    data.meetingId || null,
    data.kind,
    data.content,
  ])
  return listGrowth(actor)
}

export async function deleteGrowth(actor: SessionUser, entryId: string) {
  const id = parse(idSchema, entryId)
  await query("DELETE FROM growth_entries WHERE id = $1 AND user_id = $2", [id, actor.id])
  return listGrowth(actor)
}

// ---------- audit log (who viewed what) ----------

export async function logView(actor: SessionUser, entityType: string, entityId: string | null) {
  await query("INSERT INTO activity_log (actor_id, entity_type, entity_id, action) VALUES ($1, $2, $3, 'view')", [
    actor.id,
    entityType,
    entityId,
  ]).catch(() => undefined)
}

export async function listAudit(actor: SessionUser) {
  if (actor.role !== "hr") throw new AppError(403, "Audit log-ийг зөвхөн HR харна.")
  return query<{ created_at: Date; actor: string | null; entity_type: string; action: string; subject: string | null }>(
    `SELECT a.created_at, u.name AS actor, a.entity_type, a.action,
            CASE a.entity_type
              WHEN 'person_insight' THEN (SELECT name FROM users WHERE id = a.entity_id)
              WHEN 'meeting' THEN (SELECT e.name FROM meetings m JOIN users e ON e.id = m.employee_id WHERE m.id = a.entity_id)
              ELSE NULL END AS subject
       FROM activity_log a LEFT JOIN users u ON u.id = a.actor_id
      ORDER BY a.created_at DESC LIMIT 100`,
  )
}

// ---------- HR insights: department + individual summaries ----------
// Built only from metadata: meeting types/status, topics, action-item counts and
// pulse aggregates. Never private notes, shared notes or pulse comments.
// Groups below MIN_REPORTING people/responses are not shown.

type DeptRow = {
  department: string
  people: string
  meetings: string
  completed_90: string
  covered_90: string
  actions_open: string
  actions_done: string
  actions_overdue: string
  pulse_n: string
  pulse_avg: string | null
  heard_avg: string | null
}

export async function getDepartmentInsights(actor: SessionUser) {
  if (actor.role === "employee") throw new AppError(403, "Дүгнэлтийг удирдлага, HR харна.")
  // HR: every department (demo users excluded). Manager: their own team as one group, and only
  // the 1:1s they held themselves (HR conversations of their people stay invisible to them).
  const isHr = actor.role === "hr"
  const params = isHr ? [] : [actor.id]
  const sc = (a: string) => (isHr ? "TRUE" : `(${a}.recipient_type = 'manager' AND ${a}.recipient_id = $1)`)
  const actScope = isHr ? "" : `AND EXISTS (SELECT 1 FROM meetings am WHERE am.id = a.meeting_id AND ${sc("am")})`
  const emp = isHr
    ? `SELECT id, COALESCE(NULLIF(department, ''), 'Тодорхойгүй') AS department FROM users WHERE role <> 'hr' AND email NOT LIKE '%@my11.demo'`
    : `SELECT id, 'Миний баг'::text AS department FROM users WHERE manager_id = $1`
  const rows = await query<DeptRow>(
    `WITH emp AS (${emp})
     SELECT e.department,
            count(DISTINCT e.id) AS people,
            count(DISTINCT m.id) AS meetings,
            count(DISTINCT m.id) FILTER (WHERE m.status = 'completed' AND m.meeting_date > current_date - 90) AS completed_90,
            count(DISTINCT m.employee_id) FILTER (WHERE m.status = 'completed' AND m.meeting_date > current_date - 90) AS covered_90,
            (SELECT count(*) FROM action_items a JOIN emp e2 ON e2.id = a.owner_id WHERE e2.department = e.department AND a.status = 'open' ${actScope}) AS actions_open,
            (SELECT count(*) FROM action_items a JOIN emp e2 ON e2.id = a.owner_id WHERE e2.department = e.department AND a.status = 'done' ${actScope}) AS actions_done,
            (SELECT count(*) FROM action_items a JOIN emp e2 ON e2.id = a.owner_id WHERE e2.department = e.department AND a.status = 'open' AND a.due_date < current_date ${actScope}) AS actions_overdue,
            (SELECT count(*) FROM conversation_pulse p JOIN meetings pm ON pm.id = p.meeting_id JOIN emp e3 ON e3.id = pm.employee_id WHERE e3.department = e.department AND ${sc("pm")}) AS pulse_n,
            (SELECT avg(p.rating) FROM conversation_pulse p JOIN meetings pm ON pm.id = p.meeting_id JOIN emp e3 ON e3.id = pm.employee_id WHERE e3.department = e.department AND ${sc("pm")}) AS pulse_avg,
            (SELECT avg(p.heard) FROM conversation_pulse p JOIN meetings pm ON pm.id = p.meeting_id JOIN emp e3 ON e3.id = pm.employee_id WHERE e3.department = e.department AND p.respondent_id = pm.employee_id AND ${sc("pm")}) AS heard_avg
       FROM emp e LEFT JOIN meetings m ON m.employee_id = e.id AND NOT m.off_record AND ${sc("m")}
      GROUP BY e.department ORDER BY e.department`,
    params,
  )
  // Manager vs employee rating gap, per meeting where both sides answered.
  const gaps = await query<{ department: string; pairs: string; gap: string | null }>(
    `WITH emp AS (${emp})
     SELECT e.department, count(*) AS pairs, avg(s.rating - w.rating) AS gap
       FROM meetings m JOIN emp e ON e.id = m.employee_id
       JOIN conversation_pulse w ON w.meeting_id = m.id AND w.respondent_id = m.employee_id
       JOIN conversation_pulse s ON s.meeting_id = m.id AND s.respondent_id <> m.employee_id
      WHERE ${sc("m")}
      GROUP BY e.department`,
    params,
  )
  const types = await query<{ department: string; meeting_type: MeetingType; n: string }>(
    `WITH emp AS (${emp})
     SELECT e.department, m.meeting_type, count(*) AS n FROM meetings m JOIN emp e ON e.id = m.employee_id WHERE ${sc("m")} GROUP BY 1, 2`,
    params,
  )
  const topics = await query<{ department: string; topic: string; n: string }>(
    `WITH emp AS (${emp})
     SELECT e.department, t.topic, count(*) AS n
       FROM meetings m JOIN emp e ON e.id = m.employee_id, unnest(m.topics || m.agenda) AS t(topic)
      WHERE NOT m.off_record AND ${sc("m")} GROUP BY 1, 2 ORDER BY n DESC`,
    params,
  )
  const trend = await query<{ month: string; n: string; avg: string }>(
    `SELECT to_char(date_trunc('month', p.submitted_at), 'YYYY-MM') AS month, count(*) AS n, avg(p.rating) AS avg
       FROM conversation_pulse p JOIN users u ON u.id = p.respondent_id
      WHERE p.submitted_at > now() - interval '6 months' AND ${
        isHr
          ? "u.email NOT LIKE '%@my11.demo'"
          : "EXISTS (SELECT 1 FROM meetings pm WHERE pm.id = p.meeting_id AND pm.employee_id = p.respondent_id AND pm.recipient_type = 'manager' AND pm.recipient_id = $1)"
      }
      GROUP BY 1 ORDER BY 1`,
    params,
  )

  const departments = rows.map((r) => {
    const people = Number(r.people)
    // A manager already knows their own team, so only HR's cross-team view hides small groups.
    if (isHr && people < MIN_REPORTING) return { department: r.department, people, hidden: true as const }
    const pulseN = Number(r.pulse_n)
    const pulseHidden = pulseN < MIN_REPORTING
    const gapRow = gaps.find((g) => g.department === r.department)
    const pairs = Number(gapRow?.pairs ?? 0)
    const byType = types
      .filter((t) => t.department === r.department)
      .map((t) => ({ type: t.meeting_type, label: GUIDES[t.meeting_type]?.label ?? t.meeting_type, count: Number(t.n) }))
      .sort((a, b) => b.count - a.count)
    const topTopics = topics.filter((t) => t.department === r.department).slice(0, 3).map((t) => t.topic)
    const d = {
      department: r.department,
      people,
      hidden: false as const,
      meetings: Number(r.meetings),
      completed90: Number(r.completed_90),
      coverage90: people ? Math.round((Number(r.covered_90) / people) * 100) : 0,
      actionsOpen: Number(r.actions_open),
      actionsDone: Number(r.actions_done),
      actionsOverdue: Number(r.actions_overdue),
      pulse: {
        responses: pulseN,
        hidden: pulseHidden,
        avgRating: pulseHidden || r.pulse_avg === null ? null : Math.round(Number(r.pulse_avg) * 10) / 10,
        heardAvg: pulseHidden || r.heard_avg === null ? null : Math.round(Number(r.heard_avg) * 10) / 10,
        gap: pairs < MIN_REPORTING || gapRow?.gap == null ? null : Math.round(Number(gapRow.gap) * 10) / 10,
        gapPairs: pairs,
      },
      byType,
      topTopics,
    }
    return { ...d, summary: summarizeDepartment(d, isHr) }
  })
  return {
    departments,
    minReporting: MIN_REPORTING,
    trend: trend.filter((t) => Number(t.n) >= MIN_REPORTING).map((t) => ({ month: t.month, avg: Math.round(Number(t.avg) * 10) / 10, n: Number(t.n) })),
  }
}

function summarizeDepartment(d: {
  department: string
  people: number
  completed90: number
  coverage90: number
  actionsOpen: number
  actionsDone: number
  actionsOverdue: number
  pulse: { hidden: boolean; avgRating: number | null; gap: number | null }
  byType: { label: string; count: number }[]
  topTopics: string[]
}, forHr = true) {
  const lines: string[] = []
  lines.push(`${d.department}: ${d.people} ажилтнаас сүүлийн 90 хоногт ${d.coverage90}% нь дор хаяж нэг 1:1 уулзалт хийсэн (${d.completed90} уулзалт).`)
  if (d.topTopics.length) lines.push(`Хамгийн олон дурдагдсан сэдэв: ${d.topTopics.join(", ")}.`)
  if (d.byType.length) lines.push(`Гол төрөл: ${d.byType.slice(0, 3).map((t) => `${t.label} (${t.count})`).join(", ")}.`)
  const total = d.actionsOpen + d.actionsDone
  if (total) lines.push(`Тохиролцсон ${total} ажлаас ${d.actionsDone} нь дууссан${d.actionsOverdue ? `, ${d.actionsOverdue} нь хугацаа хэтэрсэн` : ""}.`)
  if (!d.pulse.hidden && d.pulse.avgRating !== null) lines.push(`Уулзалтын үр өгөөжийн дундаж: ${d.pulse.avgRating}/5.`)
  if (d.pulse.gap !== null && Math.abs(d.pulse.gap) >= 0.5) {
    lines.push(`${forHr ? "Менежерүүд" : "Та"} уулзалтыг ажилтнуудаас дунджаар ${Math.abs(d.pulse.gap)} оноогоор ${d.pulse.gap > 0 ? "өндөр" : "бага"} үнэлсэн.`)
  }
  const recs: string[] = []
  if (d.coverage90 < 70)
    recs.push(forHr ? "1:1 хамрагдалт бага байна. Удирдлагуудад тогтмол уулзалт товлохыг сануулаарай." : "1:1 хамрагдалт бага байна. Багийн гишүүн бүртэй сард нэгээс доошгүй уулзаарай.")
  if (d.actionsOverdue > 0) recs.push("Хугацаа хэтэрсэн тохиролцоог дараагийн уулзалтаар эргэн харах хэрэгтэй.")
  if (d.pulse.gap !== null && d.pulse.gap >= 1)
    recs.push(forHr ? "Менежер, ажилтны үнэлгээний зөрүү их байна. Идэвхтэй сонсох дадлыг дэмжээрэй." : "Таны болон ажилтны үнэлгээний зөрүү их байна. Илүү их асууж, сонсоорой.")
  if (d.pulse.avgRating !== null && d.pulse.avgRating < 3.5) recs.push("Үр өгөөж доогуур. Ярилцлагын хөтчийг ашиглахыг зөвлөөрэй.")
  return { lines, recommendations: recs }
}

/** Observations (never decisions) about one person, each traceable to its source meetings. */
/** managerId: limit everything to that manager's direct report and the 1:1s they held together. */
async function buildPersonInsight(personId: string, managerId?: string) {
  const [person] = await query<{ id: string; name: string; initials: string; department: string | null; job_title: string | null; manager_name: string | null; created_at: Date }>(
    `SELECT u.id, u.name, u.initials, u.department, u.job_title, mg.name AS manager_name, u.created_at
       FROM users u LEFT JOIN users mg ON mg.id = u.manager_id
      WHERE u.id = $1 AND u.role <> 'hr' ${managerId ? "AND u.manager_id = $2" : ""}`,
    managerId ? [personId, managerId] : [personId],
  )
  if (!person) throw new AppError(404, "Ажилтан олдсонгүй.")
  const own = managerId ? "AND recipient_type = 'manager' AND recipient_id = $2" : ""
  const meetings = await query<{ id: string; meeting_type: MeetingType; status: Status; recipient_type: "manager" | "hr"; initiator: Initiator; date_key: string; topics: string[]; agenda: string[]; off_record: boolean }>(
    `SELECT id, meeting_type, status, recipient_type, initiator, to_char(meeting_date, 'YYYY-MM-DD') AS date_key, topics, agenda, off_record
       FROM meetings WHERE employee_id = $1 ${own} ORDER BY meeting_date DESC`,
    managerId ? [personId, managerId] : [personId],
  )
  const [actions] = await query<{ open: string; done: string; overdue: string }>(
    `SELECT count(*) FILTER (WHERE status = 'open') AS open,
            count(*) FILTER (WHERE status = 'done') AS done,
            count(*) FILTER (WHERE status = 'open' AND due_date < current_date) AS overdue
       FROM action_items a WHERE owner_id = $1
        ${managerId ? "AND EXISTS (SELECT 1 FROM meetings am WHERE am.id = a.meeting_id AND am.recipient_type = 'manager' AND am.recipient_id = $2)" : ""}`,
    managerId ? [personId, managerId] : [personId],
  )
  // The employee's comment on their summary is addressed to HR only.
  const [review] = managerId
    ? []
    : await query<{ reviewed_at: Date; comment: string | null }>("SELECT reviewed_at, comment FROM summary_reviews WHERE user_id = $1", [personId])

  const completed = meetings.filter((m) => m.status === "completed")
  const today = todayKey(0)
  const daysBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000)
  const last = completed[0]?.date_key ?? null
  const daysSinceLast = last ? daysBetween(last, today) : null
  const lastOf = (type: MeetingType) => completed.find((m) => m.meeting_type === type)?.date_key ?? null
  const lastCareer = lastOf("career")
  const lastStay = lastOf("stay_interview")
  const byType = ALL_TYPES.map((t) => ({ type: t, label: GUIDES[t].label, count: completed.filter((m) => m.meeting_type === t).length })).filter((t) => t.count > 0)
  const topicCounts = new Map<string, number>()
  for (const m of meetings.filter((x) => x.initiator === "employee" && !x.off_record)) for (const t of m.topics) topicCounts.set(t, (topicCounts.get(t) ?? 0) + 1)
  const topTopics = [...topicCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([t]) => t)
  const tenureDays = daysBetween(new Date(person.created_at).toISOString().slice(0, 10), today)
  const label = (m: { meeting_type: MeetingType }) => GUIDES[m.meeting_type]?.label ?? m.meeting_type
  const source = (m: (typeof meetings)[number]) => ({ date: m.date_key, label: label(m), channel: m.recipient_type })

  // Observations: what was mentioned repeatedly in the last 3 meetings (topics/agenda only).
  const recent = meetings.filter((m) => !m.off_record && m.status !== "cancelled").slice(0, 3)
  const mentions = new Map<string, typeof recent>()
  for (const m of recent) for (const t of new Set([...m.topics, ...m.agenda])) mentions.set(t, [...(mentions.get(t) ?? []), m])
  const observations = [...mentions.entries()]
    .filter(([, ms]) => ms.length >= 2)
    .map(([topic, ms]) => ({ text: `Сүүлийн ${recent.length} уулзалтын ${ms.length}-д нь "${topic}" дурдагдсан.`, sources: ms.map(source) }))

  const signals: { level: "ok" | "warn"; text: string; sources: ReturnType<typeof source>[] }[] = []
  if (daysSinceLast === null) signals.push({ level: "warn", text: "Одоогоор дууссан 1:1 уулзалт алга.", sources: [] })
  else if (daysSinceLast > 45) signals.push({ level: "warn", text: `Сүүлийн 1:1 уулзалтаас хойш ${daysSinceLast} хоног өнгөрсөн.`, sources: [source(completed[0])] })
  else signals.push({ level: "ok", text: `Сүүлийн 1:1 уулзалт ${daysSinceLast} хоногийн өмнө болсон.`, sources: [source(completed[0])] })
  if (!lastCareer || daysBetween(lastCareer, today) > 180) signals.push({ level: "warn", text: "Сүүлийн 6 сард карьерын яриа хийгээгүй.", sources: [] })
  if (!lastStay && tenureDays > 180) signals.push({ level: "warn", text: "Stay interview хийгдээгүй.", sources: [] })
  if (Number(actions.overdue) > 0) signals.push({ level: "warn", text: `${actions.overdue} тохиролцсон ажлын хугацаа хэтэрсэн.`, sources: [] })

  const suggested: MeetingType[] = []
  if (tenureDays < 100 && !lastOf("onboarding")) suggested.push("onboarding")
  if (!lastCareer || daysBetween(lastCareer, today) > 180) suggested.push("career")
  if (!lastStay && tenureDays > 180) suggested.push("stay_interview")
  if (managerId) {
    // A manager may only start manager-channel conversations.
    for (let i = suggested.length - 1; i >= 0; i--) if (!MANAGER_TYPES.includes(suggested[i])) suggested.splice(i, 1)
    if (tenureDays < 100 && !suggested.length) suggested.push("general")
  }
  if (!suggested.length) suggested.push("wellbeing")

  return {
    person: { id: person.id, name: person.name, initials: person.initials, department: person.department, jobTitle: person.job_title, managerName: person.manager_name },
    totals: {
      meetings: meetings.length,
      completed: completed.length,
      withManager: completed.filter((m) => m.recipient_type === "manager").length,
      withHr: completed.filter((m) => m.recipient_type === "hr").length,
      upcoming: meetings.filter((m) => ["pending", "proposed", "confirmed"].includes(m.status)).length,
    },
    lastMeeting: last,
    daysSinceLast,
    lastCareer,
    lastStay,
    byType,
    topTopics,
    observations,
    actions: { open: Number(actions.open), done: Number(actions.done), overdue: Number(actions.overdue) },
    signals,
    suggested: suggested.map((t) => ({ type: t, label: GUIDES[t].label })),
    sources: completed.slice(0, 12).map(source),
    review: review ? { reviewedAt: review.reviewed_at, comment: review.comment } : null,
  }
}

export async function getPersonInsight(actor: SessionUser, personId: string) {
  if (actor.role === "employee") throw new AppError(403, "Хувь хүний дүгнэлтийг удирдлага, HR харна.")
  const id = parse(idSchema, personId)
  return buildPersonInsight(id, actor.role === "manager" ? actor.id : undefined)
}

/** The employee sees their own summary first and may add a comment HR will see. */
export async function getMySummary(actor: SessionUser) {
  return buildPersonInsight(actor.id)
}

const reviewSchema = z.object({ comment: z.string().trim().max(1000, { error: "Тайлбар 1000 тэмдэгтээс хэтэрсэн байна." }).optional() })

export async function saveMyReview(actor: SessionUser, input: unknown) {
  const { comment } = parse(reviewSchema, input)
  await query(
    `INSERT INTO summary_reviews (user_id, comment) VALUES ($1, $2)
     ON CONFLICT (user_id) DO UPDATE SET comment = EXCLUDED.comment, reviewed_at = now()`,
    [actor.id, comment || null],
  )
  return getMySummary(actor)
}

// ---------- badges: three collectable badges, five stars each ----------

const STAR_STEPS = [1, 3, 5, 10, 20]

export type Badge = {
  key: "hello" | "rhythm" | "care"
  title: string
  description: string
  unit: string
  count: number
  stars: number
  next: number | null
}

export async function getMyBadges(actor: SessionUser): Promise<{ badges: Badge[]; totalStars: number; owner: boolean }> {
  const [row] = await query<{ meetings: string; actions: string; pulses: string }>(
    `SELECT
       (SELECT count(*) FROM meetings
         WHERE status = 'completed' AND (employee_id = $1 OR recipient_id = $1)) AS meetings,
       (SELECT count(*) FROM action_items WHERE owner_id = $1 AND status = 'done') AS actions,
       (SELECT count(*) FROM conversation_pulse WHERE respondent_id = $1) AS pulses`,
    [actor.id],
  )
  const make = (key: Badge["key"], title: string, description: string, unit: string, count: number): Badge => {
    const stars = STAR_STEPS.filter((s) => count >= s).length
    return { key, title, description, unit, count, stars, next: STAR_STEPS.find((s) => count < s) ?? null }
  }
  const badges = [
    make("hello", "Нээлттэй яриа", "Дууссан 1:1 уулзалт бүр од ойртуулна.", "уулзалт", Number(row.meetings)),
    make("rhythm", "Тогтмол хэмнэл", "Тохиролцсон ажлаа биелүүлэх тусам од нэмэгдэнэ.", "тохиролцоо", Number(row.actions)),
    make("care", "Халамж", "Уулзалтын дараа үнэлгээ өгч, санал хуваалцсанд.", "үнэлгээ", Number(row.pulses)),
  ]
  if (actor.role === "hr") {
    // HR owns the 1:1 programme: its badges are always shown complete.
    for (const b of badges) {
      b.stars = 5
      b.next = null
    }
    return { badges, totalStars: 15, owner: true }
  }
  return { badges, totalStars: badges.reduce((n, b) => n + b.stars, 0), owner: false }
}

// ---------- recommendations: who is overdue for a conversation ----------
// Manager: own direct reports, manager channel only. HR: every non-HR colleague, any channel.
// Built from dates and counts only. Never from notes or ratings.

export type Recommendation = {
  personId: string
  name: string
  initials: string
  department: string | null
  priority: "high" | "medium" | "low"
  reason: string
  daysSinceLast: number | null
  suggestedType: MeetingType
  suggestedLabel: string
  /** start: manager/HR invites; request: employee asks manager or HR; open: open an existing meeting. */
  action: "start" | "request" | "open"
  recipient?: "manager" | "hr"
  meetingId?: string
}

type RecRow = {
  id: string
  name: string
  initials: string
  department: string | null
  role: string
  manager_id: string | null
  tenure: number
  last_met: string | null
  days_since: number | null
  upcoming: string
  last_career: number | null
  last_onboarding: number | null
  last_stay: number | null
  last_perf: number | null
  days_mgr: number | null
  overdue: string
}

/** Probation: the first 90 days after joining. */
const PROBATION_DAYS = 90

const PRIORITY_ORDER = { high: 0, medium: 1, low: 2 } as const

export async function getRecommendations(actor: SessionUser): Promise<Recommendation[]> {
  if (actor.role === "employee") {
    const mine = await getEmployeeRecommendations(actor)
    await notifyRecommendations(actor, mine)
    return mine
  }
  const isHr = actor.role === "hr"
  // For a manager only their own 1:1s count; HR looks at every conversation.
  const scope = isHr ? "TRUE" : "m.recipient_type = 'manager' AND m.recipient_id = $1"
  const who = isHr ? "u.role <> 'hr' AND u.id <> $1 AND u.email NOT LIKE '%@my11.demo'" : "u.manager_id = $1"
  const rows = await query<RecRow>(
    `SELECT u.id, u.name, u.initials, u.department, u.role, u.manager_id,
            (current_date - u.created_at::date) AS tenure,
            to_char(max(m.meeting_date) FILTER (WHERE m.status = 'completed'), 'YYYY-MM-DD') AS last_met,
            (current_date - max(m.meeting_date) FILTER (WHERE m.status = 'completed')) AS days_since,
            count(m.id) FILTER (WHERE m.status IN ('pending', 'proposed', 'confirmed')) AS upcoming,
            (current_date - max(m.meeting_date) FILTER (WHERE m.status = 'completed' AND m.meeting_type = 'career')) AS last_career,
            (current_date - max(m.meeting_date) FILTER (WHERE m.status = 'completed' AND m.meeting_type = 'onboarding')) AS last_onboarding,
            (current_date - max(m.meeting_date) FILTER (WHERE m.status = 'completed' AND m.meeting_type = 'stay_interview')) AS last_stay,
            (current_date - max(m.meeting_date) FILTER (WHERE m.status = 'completed' AND m.meeting_type = 'performance')) AS last_perf,
            (current_date - max(m.meeting_date) FILTER (WHERE m.status = 'completed' AND m.recipient_type = 'manager')) AS days_mgr,
            (SELECT count(*) FROM action_items a WHERE a.owner_id = u.id AND a.status = 'open' AND a.due_date < current_date) AS overdue
       FROM users u
       LEFT JOIN meetings m ON m.employee_id = u.id AND (${scope})
      WHERE ${who}
      GROUP BY u.id`,
    [actor.id],
  )

  const recs: Recommendation[] = []
  const push = (r: RecRow, priority: Recommendation["priority"], reason: string, type: MeetingType) =>
    recs.push({
      personId: r.id,
      name: r.name,
      initials: r.initials,
      department: r.department,
      priority,
      reason,
      daysSinceLast: r.days_since,
      suggestedType: type,
      suggestedLabel: GUIDES[type].label,
      action: "start",
    })

  for (const r of rows) {
    if (Number(r.upcoming) > 0) continue // already scheduled
    const days = r.days_since
    const careerDue = r.last_career === null || r.last_career > 180
    if (isHr) {
      if (r.tenure <= 100 && (r.last_onboarding === null || r.last_onboarding > 30)) {
        const step = r.tenure >= 85 ? 90 : r.tenure >= 55 ? 60 : 30
        if (r.tenure >= step - 5) {
          push(r, "high", `Ажилд орсны ${step} хоногийн onboarding шалгах цэг болжээ.`, "onboarding")
          continue
        }
      }
      const inProbation = r.role === "employee" && r.manager_id && r.tenure <= PROBATION_DAYS + 10
      if (inProbation && (r.days_mgr === null || r.days_mgr >= 30) && r.tenure >= 21) {
        push(r, "medium", `Туршилтын хугацааны уулзалтаа хийгээгүй байна (ажилд орсны ${r.tenure} дэх хоног, менежертэйгээ ${r.days_mgr === null ? "уулзаагүй" : `${r.days_mgr} хоног уулзаагүй`}).`, "onboarding")
        continue
      }
      if (days === null && r.tenure >= 30) push(r, "high", "Нэг ч 1:1 ярилцлага хийгээгүй байна.", careerDue ? "career" : "wellbeing")
      else if (days !== null && days >= 90) push(r, "high", `${days} хоног ямар ч 1:1 хийгээгүй.`, careerDue ? "career" : "wellbeing")
      else if (days !== null && days >= 60) push(r, "medium", `${days} хоног 1:1 хийгээгүй.`, careerDue ? "career" : "wellbeing")
      else if (r.role === "employee" && !r.manager_id) push(r, "medium", "Шууд удирдлага бүртгэгдээгүй ажилтан.", "support")
      else if (r.role === "employee" && r.tenure > PROBATION_DAYS && (r.last_perf === null || r.last_perf > 180))
        push(r, "low", "Feedback үнэлгээний уулзалтаа хийгээгүй байна (сүүлийн 6 сард).", "performance")
      else if (r.tenure > 365 && r.last_stay === null) push(r, "low", "Жил гаруй ажилласан ч stay interview хийгээгүй.", "stay_interview")
    } else {
      if (r.tenure <= PROBATION_DAYS + 10 && r.tenure >= 7 && (days === null || days >= 21)) {
        if (r.tenure >= 80) push(r, "high", `Туршилтын хугацааны дүгнэлтийн уулзалтаа хийгээгүй байна (ажилд орсны ${r.tenure} дэх хоног).`, "performance")
        else push(r, "high", `Туршилтын хугацааны уулзалтаа хийгээгүй байна (ажилд орсны ${r.tenure} дэх хоног${days === null ? "" : `, сүүлд ${days} хоногийн өмнө`}).`, "general")
        continue
      }
      if (days === null && r.tenure >= 14) push(r, "high", "Тантай нэг ч 1:1 хийгээгүй байна.", "general")
      else if (days !== null && days >= 60) push(r, "high", `Тантай ${days} хоног 1:1 хийгээгүй.`, careerDue ? "career" : "general")
      else if (days !== null && days >= 30) push(r, "medium", `Тантай ${days} хоног 1:1 хийгээгүй.`, careerDue ? "career" : "general")
      else if (r.tenure > PROBATION_DAYS && (r.last_perf === null || r.last_perf > 90))
        push(r, "medium", `Feedback үнэлгээний уулзалтаа хийгээгүй байна (${r.last_perf === null ? "одоогоор хийгээгүй" : `сүүлд ${r.last_perf} хоногийн өмнө`}).`, "performance")
      else if (Number(r.overdue) > 0) push(r, "low", `${r.overdue} тохиролцсон ажлын хугацаа хэтэрсэн.`, "general")
    }
  }
  recs.sort((a, b) => PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority] || (b.daysSinceLast ?? 9999) - (a.daysSinceLast ?? 9999))
  await notifyRecommendations(actor, recs)
  return recs
}

/** One notification per person per recipient per 7 days, for high and medium items only. */
async function notifyRecommendations(actor: SessionUser, recs: Recommendation[]) {
  const due = recs.filter((x) => x.priority !== "low")
  if (!due.length) return
  // A per-user lock makes concurrent page loads wait, so the 7-day check cannot race.
  await tx(async (c) => {
    await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`rec-notify:${actor.id}`])
    for (const r of due) {
      const prefix = `Санал: ${r.name} —`
      const { rows } = await c.query(
        "SELECT 1 FROM notifications WHERE user_id = $1 AND message LIKE $2 AND created_at > now() - interval '7 days' LIMIT 1",
        [actor.id, `${prefix}%`],
      )
      if (rows[0]) continue
      await c.query("INSERT INTO notifications (user_id, message) VALUES ($1, $2)", [
        actor.id,
        `${prefix} ${r.reason} ${r.suggestedLabel} уулзалт товлохыг санал болгож байна.`,
      ])
    }
  })
}

/** Employee: nudges about their own conversations (self only, nothing about others). */
async function getEmployeeRecommendations(actor: SessionUser): Promise<Recommendation[]> {
  const [me] = await query<{ last_perf: number | null; tenure: number; days_mgr: number | null; upcoming_mgr: string; last_career: number | null; overdue: string; unrated: string; unrated_id: string | null; overdue_meeting: string | null; invite_id: string | null; invite_label: MeetingType | null }>(
    `SELECT (current_date - u.created_at::date) AS tenure,
            (current_date - (SELECT max(meeting_date) FROM meetings WHERE employee_id = u.id AND recipient_type = 'manager' AND status = 'completed')) AS days_mgr,
            (SELECT count(*) FROM meetings WHERE employee_id = u.id AND recipient_type = 'manager' AND status IN ('pending','proposed','confirmed')) AS upcoming_mgr,
            (current_date - (SELECT max(meeting_date) FROM meetings WHERE employee_id = u.id AND status = 'completed' AND meeting_type = 'career')) AS last_career,
            (current_date - (SELECT max(meeting_date) FROM meetings WHERE employee_id = u.id AND recipient_type = 'manager' AND status = 'completed' AND meeting_type = 'performance')) AS last_perf,
            (SELECT count(*) FROM action_items WHERE owner_id = u.id AND status = 'open' AND due_date < current_date) AS overdue,
            (SELECT a.meeting_id FROM action_items a WHERE a.owner_id = u.id AND a.status = 'open' AND a.due_date < current_date ORDER BY a.due_date LIMIT 1) AS overdue_meeting,
            (SELECT count(*) FROM meetings m WHERE m.employee_id = u.id AND m.status = 'completed' AND NOT m.off_record
               AND NOT EXISTS (SELECT 1 FROM conversation_pulse p WHERE p.meeting_id = m.id AND p.respondent_id = u.id)) AS unrated,
            (SELECT m.id FROM meetings m WHERE m.employee_id = u.id AND m.status = 'completed' AND NOT m.off_record
               AND NOT EXISTS (SELECT 1 FROM conversation_pulse p WHERE p.meeting_id = m.id AND p.respondent_id = u.id)
             ORDER BY m.meeting_date DESC LIMIT 1) AS unrated_id,
            (SELECT m.id FROM meetings m WHERE m.employee_id = u.id AND m.status = 'pending' AND m.initiator <> 'employee' ORDER BY m.meeting_date LIMIT 1) AS invite_id,
            (SELECT m.meeting_type FROM meetings m WHERE m.employee_id = u.id AND m.status = 'pending' AND m.initiator <> 'employee' ORDER BY m.meeting_date LIMIT 1) AS invite_label
       FROM users u WHERE u.id = $1`,
    [actor.id],
  )
  const recs: Recommendation[] = []
  const base = { personId: actor.id, name: actor.name, initials: actor.initials, department: null, daysSinceLast: me.days_mgr }
  const add = (priority: Recommendation["priority"], reason: string, type: MeetingType, extra: Partial<Recommendation>) =>
    recs.push({ ...base, priority, reason, suggestedType: type, suggestedLabel: GUIDES[type].label, action: "request", ...extra })

  if (me.invite_id) {
    add("high", `Танд "${GUIDES[me.invite_label ?? "general"].label}" уулзалтын урилга ирсэн. Хариу өгнө үү.`, me.invite_label ?? "general", { action: "open", meetingId: me.invite_id })
  }
  if (actor.managerId && Number(me.upcoming_mgr) === 0) {
    const careerDue = me.tenure > 180 && (me.last_career === null || me.last_career > 180)
    if (me.tenure <= PROBATION_DAYS + 10 && me.tenure >= 7 && (me.days_mgr === null || me.days_mgr >= 21))
      add("high", `Туршилтын хугацааны уулзалтаа хийгээгүй байна (ажилд орсны ${me.tenure} дэх хоног). Удирдлагатайгаа уулзаарай.`, me.tenure >= 80 ? "performance" : "general", { recipient: "manager" })
    else if (me.days_mgr === null && me.tenure >= 14) add("high", "Удирдлагатайгаа нэг ч 1:1 хийгээгүй байна. Ярилцах цаг товлоорой.", "general", { recipient: "manager" })
    else if (me.days_mgr !== null && me.days_mgr >= 45) add("high", `Удирдлагатайгаа ${me.days_mgr} хоног 1:1 хийгээгүй байна.`, careerDue ? "career" : "general", { recipient: "manager" })
    else if (me.days_mgr !== null && me.days_mgr >= 30) add("medium", `Удирдлагатайгаа ${me.days_mgr} хоног 1:1 хийгээгүй байна.`, careerDue ? "career" : "general", { recipient: "manager" })
    else if (me.tenure > PROBATION_DAYS && (me.last_perf === null || me.last_perf > 90))
      add("medium", "Feedback үнэлгээний уулзалтаа хийгээгүй байна. Ажлын явцаа удирдлагатайгаа ярилцаарай.", "performance", { recipient: "manager" })
    else if (careerDue) add("low", "Сүүлийн 6 сард карьерын яриа хийгээгүй. Хөгжлийн зорилгоо ярилцаарай.", "career", { recipient: "manager" })
  }
  if (!actor.managerId) add("medium", "Танд шууд удирдлага бүртгэгдээгүй. Асуух зүйл байвал HR-тай ярилцаарай.", "support", { recipient: "hr" })
  if (Number(me.overdue) > 0 && me.overdue_meeting) {
    add("medium", `${me.overdue} тохиролцсон ажлын хугацаа хэтэрсэн.`, "general", { action: "open", meetingId: me.overdue_meeting })
  }
  if (Number(me.unrated) > 0 && me.unrated_id) {
    add("low", `${me.unrated} уулзалтад үнэлгээ өгөөгүй байна. "Халамж" badge-д од цуглуулаарай.`, "general", { action: "open", meetingId: me.unrated_id })
  }
  recs.sort((a, b) => PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority])
  return recs
}
