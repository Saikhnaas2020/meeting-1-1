"use client"

import { useEffect, useState } from "react"
import {
  BookmarkPlus,
  Check,
  CheckCircle2,
  Clock3,
  EyeOff,
  FileText,
  History,
  ListChecks,
  LoaderCircle,
  Lock,
  Plus,
  Printer,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from "lucide-react"
import { GUIDES, SCHEDULES, type MeetingType } from "@/lib/guides"
import type { Meeting, SessionUser } from "@/lib/types"
import { api, formatDate } from "./shared"
import { previousMeetings } from "./Conversations"

type OnMeeting = (m: Meeting) => void
type OnNotify = (m: string) => void
type OnError = (e: unknown) => void

const post = (id: string, body: Record<string, unknown>) =>
  api<{ meeting: Meeting }>(`/api/meetings/${id}/content`, "POST", body)

// ---------- 2-minute brief + carried-over actions ----------

export function MeetingBrief({ meeting, meetings, onOpen }: { meeting: Meeting; meetings: Meeting[]; onOpen: (m: Meeting) => void }) {
  const prev = previousMeetings(meeting, meetings)
  const carried = prev.flatMap((m) => m.followUps.filter((f) => !f.done).map((f) => ({ ...f, from: m })))
  const schedule = SCHEDULES[meeting.type] ?? SCHEDULES.general
  const last = prev[0]
  if (meeting.offRecord) return null
  return (
    <div className="guide-card brief-card">
      <div className="guide-head">
        <Sparkles size={17} />
        <strong>2 минутын бриф</strong>
        <span className="type-pill">Санал</span>
      </div>
      <ul className="brief-list">
        <li>
          <b>Өмнөх уулзалт:</b>{" "}
          {last ? (
            <button className="link-inline" onClick={() => onOpen(last)}>
              {formatDate(last.date)} · {last.initiator === "employee" ? last.topics.join(", ") : last.typeLabel}
            </button>
          ) : (
            "Энэ хоёрын анхны уулзалт."
          )}
          {prev.length > 1 ? ` (нийт ${prev.length})` : ""}
        </li>
        <li>
          <b>Энэ удаагийн agenda:</b> {meeting.agenda.length ? `${meeting.agenda.length} сэдэв` : meeting.topics.join(", ")}
        </li>
        <li>
          <b>Дуусаагүй тохиролцоо:</b> {carried.length ? `${carried.length} — доор шилжүүлсэн` : "алга"}
        </li>
      </ul>
      {carried.length > 0 && (
        <div className="carried">
          <small className="mini-label">ӨМНӨХ УУЛЗАЛТААС ШИЛЖСЭН</small>
          {carried.slice(0, 5).map((f) => (
            <p key={f.id}>
              <ListChecks size={15} /> {f.task} <small>— {f.owner}{f.due ? ` · ${f.due}` : ""}</small>
            </p>
          ))}
        </div>
      )}
      <details>
        <summary>
          <Clock3 size={16} /> Хугацааны хуваарь (30 мин)
        </summary>
        <ul>
          {schedule.map((s) => (
            <li key={s}>{s}</li>
          ))}
        </ul>
      </details>
      <p className="recipient-privacy">
        <ShieldCheck size={13} /> Бүх санал зөвхөн санал. Эцсийн шийдвэрийг та гаргана.
      </p>
    </div>
  )
}

// ---------- add own topic to the agenda ----------

export function AgendaAdd({ meeting, onMeeting, onNotify, onError }: { meeting: Meeting; onMeeting: OnMeeting; onNotify: OnNotify; onError: OnError }) {
  const [item, setItem] = useState("")
  const [saving, setSaving] = useState(false)
  if (!["pending", "proposed", "confirmed"].includes(meeting.status) || meeting.agenda.length >= 10) return null
  const add = async () => {
    if (item.trim().length < 2 || saving) return
    setSaving(true)
    try {
      const d = await post(meeting.id, { action: "addAgenda", item: item.trim() })
      onMeeting(d.meeting)
      setItem("")
      onNotify("Agenda-д сэдэв нэмэгдлээ")
    } catch (e) {
      onError(e)
    } finally {
      setSaving(false)
    }
  }
  return (
    <div className="agenda-add">
      <input
        value={item}
        maxLength={160}
        onChange={(e) => setItem(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && add()}
        placeholder="Миний ярих сэдвийг нэмэх"
        aria-label="Agenda-д сэдэв нэмэх"
      />
      <button className="secondary-button small" onClick={add} disabled={saving || item.trim().length < 2}>
        {saving ? <LoaderCircle className="spin" size={15} /> : <Plus size={15} />} Нэмэх
      </button>
    </div>
  )
}

// ---------- off the record ----------

export function OffRecordToggle({ meeting, onMeeting, onNotify, onError }: { meeting: Meeting; onMeeting: OnMeeting; onNotify: OnNotify; onError: OnError }) {
  const [busy, setBusy] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const active = ["pending", "proposed", "confirmed"].includes(meeting.status)
  const toggle = async (on: boolean) => {
    setBusy(true)
    try {
      const d = await post(meeting.id, { action: "offRecord", on })
      onMeeting(d.meeting)
      onNotify(on ? "Off the record горим асав" : "Off the record горим унтарлаа")
      setConfirming(false)
    } catch (e) {
      onError(e)
    } finally {
      setBusy(false)
    }
  }
  if (meeting.offRecord) {
    return (
      <div className="off-record-banner">
        <EyeOff size={18} />
        <p>
          <strong>Off the record</strong>
          Энэ уулзалтаас тэмдэглэл, хураангуй, тохиролцоо хадгалагдахгүй, санал ажиллахгүй.
        </p>
        {active && (
          <button className="secondary-button small" onClick={() => toggle(false)} disabled={busy}>
            Унтраах
          </button>
        )}
      </div>
    )
  }
  if (!active) return null
  return confirming ? (
    <div className="cancel-confirm">
      <p>Off the record болгох уу? Хуваалцсан тэмдэглэл, хураангуй устаж, цаашид юу ч хадгалагдахгүй.</p>
      <div>
        <button className="secondary-button small" onClick={() => setConfirming(false)} disabled={busy}>
          Үгүй
        </button>
        <button className="primary-button small" onClick={() => toggle(true)} disabled={busy}>
          {busy ? <LoaderCircle className="spin" size={15} /> : <EyeOff size={15} />} Тийм
        </button>
      </div>
    </div>
  ) : (
    <button className="text-button off-record-link" onClick={() => setConfirming(true)}>
      <EyeOff size={15} /> Off the record болгох
    </button>
  )
}

// ---------- shared notes + two-key summary ----------

function draftSummary(meeting: Meeting) {
  const lines: string[] = []
  lines.push(`${GUIDES[meeting.type]?.label ?? "1:1"} уулзалт — ${formatDate(meeting.date)}`)
  const agenda = meeting.agenda.length ? meeting.agenda : meeting.topics
  if (agenda.length) lines.push(`Ярилцсан: ${agenda.join("; ")}.`)
  const notes = (meeting.sharedNotes ?? "")
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, "").trim())
    .filter((l) => l.length > 3)
    .slice(0, 6)
  if (notes.length) lines.push(...notes.map((n) => `• ${n}`))
  const open = meeting.followUps.filter((f) => !f.done)
  if (open.length) lines.push(`Тохиролцоо: ${open.map((f) => `${f.task} (${f.owner}${f.due ? `, ${f.due}` : ""})`).join("; ")}.`)
  return lines.join("\n")
}

export function SharedNotesAndSummary({ meeting, onMeeting, onNotify, onError }: { meeting: Meeting; onMeeting: OnMeeting; onNotify: OnNotify; onError: OnError }) {
  const [notes, setNotes] = useState(meeting.sharedNotes ?? "")
  const [summary, setSummary] = useState(meeting.summary ?? "")
  const [editing, setEditing] = useState(false)
  const [busy, setBusy] = useState<"" | "notes" | "summary" | "confirm">("")
  useEffect(() => setNotes(meeting.sharedNotes ?? ""), [meeting.sharedNotes])
  useEffect(() => setSummary(meeting.summary ?? ""), [meeting.summary])
  if (meeting.offRecord || meeting.status === "cancelled") return null

  const mySide = meeting.isMine ? "employee" : "staff"
  const otherSide = meeting.isMine ? "staff" : "employee"
  const confirmed = meeting.summaryConfirmed.employee && meeting.summaryConfirmed.staff
  const canSummarize = ["confirmed", "completed"].includes(meeting.status)

  const run = async (kind: "notes" | "summary" | "confirm", body: Record<string, unknown>, ok: string) => {
    setBusy(kind)
    try {
      const d = await post(meeting.id, body)
      onMeeting(d.meeting)
      onNotify(ok)
      if (kind === "summary") setEditing(false)
    } catch (e) {
      onError(e)
    } finally {
      setBusy("")
    }
  }

  return (
    <div className="shared-block">
      <div className="private-note-head">
        <FileText size={16} />
        <strong>Хуваалцсан тэмдэглэл</strong>
      </div>
      <p className="muted-small">Уулзалтад оролцсон хоёр талд харагдана.</p>
      <textarea value={notes} maxLength={5000} onChange={(e) => setNotes(e.target.value)} placeholder="- Ярилцсан гол санаа&#10;- Тохиролцсон зүйл" />
      <button
        className="secondary-button small"
        onClick={() => run("notes", { action: "sharedNotes", content: notes }, "Хуваалцсан тэмдэглэл хадгалагдлаа")}
        disabled={busy !== "" || notes === (meeting.sharedNotes ?? "")}
      >
        {busy === "notes" ? <LoaderCircle className="spin" size={15} /> : <Check size={15} />} Хадгалах
      </button>

      {canSummarize && (
        <div className="summary-block">
          <div className="private-note-head">
            <ShieldCheck size={16} />
            <strong>Уулзалтын хураангуй</strong>
            {meeting.summary && (
              <span className={`type-pill ${confirmed ? "ok-pill" : ""}`}>{confirmed ? "Хоёр тал баталсан" : "Баталгаажуулалт хүлээж байна"}</span>
            )}
          </div>
          {!meeting.summary || editing ? (
            <>
              <textarea value={summary} maxLength={3000} onChange={(e) => setSummary(e.target.value)} placeholder="Уулзалтын гол санаа, тохиролцоо..." />
              <div className="row-actions">
                <button className="secondary-button small" onClick={() => setSummary(draftSummary(meeting))}>
                  <Sparkles size={15} /> Санал болгох хураангуй
                </button>
                <button
                  className="primary-button small"
                  disabled={busy !== "" || summary.trim().length < 5}
                  onClick={() => run("summary", { action: "summary", content: summary.trim() }, "Хураангуй нөгөө талд баталгаажуулахаар илгээгдлээ")}
                >
                  {busy === "summary" ? <LoaderCircle className="spin" size={15} /> : <Check size={15} />} Илгээх
                </button>
              </div>
              <p className="muted-small">Санал болгох хураангуйг agenda, хуваалцсан тэмдэглэл, тохиролцооноос бүрдүүлнэ. Хувийн тэмдэглэл хэзээ ч ашиглагдахгүй.</p>
            </>
          ) : (
            <>
              <p className="summary-text">{meeting.summary}</p>
              <div className="confirm-states">
                <span className={meeting.summaryConfirmed[mySide] ? "ok" : ""}>
                  {meeting.summaryConfirmed[mySide] ? <CheckCircle2 size={14} /> : <Clock3 size={14} />} Та
                </span>
                <span className={meeting.summaryConfirmed[otherSide] ? "ok" : ""}>
                  {meeting.summaryConfirmed[otherSide] ? <CheckCircle2 size={14} /> : <Clock3 size={14} />} {meeting.isMine ? meeting.manager : meeting.employee}
                </span>
              </div>
              <div className="row-actions">
                {!meeting.summaryConfirmed[mySide] && (
                  <button className="primary-button small" disabled={busy !== ""} onClick={() => run("confirm", { action: "confirmSummary" }, "Хураангуйг баталгаажууллаа")}>
                    {busy === "confirm" ? <LoaderCircle className="spin" size={15} /> : <Check size={15} />} Баталгаажуулах
                  </button>
                )}
                <button className="secondary-button small" onClick={() => setEditing(true)}>
                  Засах
                </button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  )
}

// ---------- save to personal growth history ----------

const KINDS = [
  ["tip", "Зөвлөгөө"],
  ["feedback", "Feedback"],
  ["recognition", "Талархал"],
  ["goal", "Зорилго"],
] as const

export function SaveToGrowth({ meeting, onNotify, onError }: { meeting: Meeting; onNotify: OnNotify; onError: OnError }) {
  const [open, setOpen] = useState(false)
  const [kind, setKind] = useState<(typeof KINDS)[number][0]>("tip")
  const [content, setContent] = useState("")
  const [saving, setSaving] = useState(false)
  if (!meeting.isMine || meeting.offRecord || !["confirmed", "completed"].includes(meeting.status)) return null
  const save = async () => {
    setSaving(true)
    try {
      await api("/api/growth", "POST", { kind, content: content.trim(), meetingId: meeting.id })
      onNotify("Хөгжлийн түүхэнд хадгалагдлаа")
      setContent("")
      setOpen(false)
    } catch (e) {
      onError(e)
    } finally {
      setSaving(false)
    }
  }
  if (!open) {
    return (
      <button className="secondary-button small" onClick={() => setOpen(true)}>
        <BookmarkPlus size={15} /> Хөгжлийн түүхэнд хадгалах
      </button>
    )
  }
  return (
    <div className="extractor">
      <strong>Хөгжлийн түүхэнд хадгалах</strong>
      <div className="mode-switch">
        {KINDS.map(([k, label]) => (
          <button key={k} className={kind === k ? "selected" : ""} onClick={() => setKind(k)}>
            {label}
          </button>
        ))}
      </div>
      <textarea value={content} maxLength={600} onChange={(e) => setContent(e.target.value)} placeholder="Жишээ: Танилцуулга хийхдээ тоо баримтаар эхлэх нь үр дүнтэй." />
      <p className="recipient-privacy">
        <Lock size={13} /> Зөвхөн танд харагдана. Хадгалах эсэхийг та өөрөө шийднэ.
      </p>
      <div className="modal-actions">
        <button className="secondary-button small" onClick={() => setOpen(false)}>
          Болих
        </button>
        <button className="primary-button small" onClick={save} disabled={saving || content.trim().length < 2}>
          {saving ? <LoaderCircle className="spin" size={15} /> : <Check size={15} />} Хадгалах
        </button>
      </div>
    </div>
  )
}

// ---------- employee: my growth + my summary ----------

type GrowthEntry = { id: string; kind: string; content: string; meeting_id: string | null; created_at: string; meeting_date: string | null; meeting_type: string | null }
type Source = { date: string; label: string; channel: "manager" | "hr" }
type MySummary = {
  totals: { meetings: number; completed: number; withManager: number; withHr: number; upcoming: number }
  lastMeeting: string | null
  observations: { text: string; sources: Source[] }[]
  actions: { open: number; done: number; overdue: number }
  byType: { type: string; label: string; count: number }[]
  sources: Source[]
  review: { reviewedAt: string; comment: string | null } | null
}

const KIND_LABEL: Record<string, string> = Object.fromEntries(KINDS)

export function GrowthPage({ onNotify, onError }: { onNotify: OnNotify; onError: OnError }) {
  const [entries, setEntries] = useState<GrowthEntry[] | null>(null)
  const [summary, setSummary] = useState<MySummary | null>(null)
  const [kind, setKind] = useState<(typeof KINDS)[number][0]>("goal")
  const [content, setContent] = useState("")
  const [comment, setComment] = useState("")
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    api<{ entries: GrowthEntry[] }>("/api/growth").then((d) => setEntries(d.entries)).catch(onError)
    api<{ summary: MySummary }>("/api/me/summary")
      .then((d) => {
        setSummary(d.summary)
        setComment(d.summary.review?.comment ?? "")
      })
      .catch(onError)
  }, [onError])

  const add = async () => {
    setBusy(true)
    try {
      const d = await api<{ entries: GrowthEntry[] }>("/api/growth", "POST", { kind, content: content.trim() })
      setEntries(d.entries)
      setContent("")
      onNotify("Нэмэгдлээ")
    } catch (e) {
      onError(e)
    } finally {
      setBusy(false)
    }
  }
  const remove = async (id: string) => {
    try {
      const d = await api<{ entries: GrowthEntry[] }>(`/api/growth/${id}`, "DELETE")
      setEntries(d.entries)
    } catch (e) {
      onError(e)
    }
  }
  const review = async () => {
    setBusy(true)
    try {
      const d = await api<{ summary: MySummary }>("/api/me/summary", "POST", { comment: comment.trim() })
      setSummary(d.summary)
      onNotify("Таны тайлбар хадгалагдлаа")
    } catch (e) {
      onError(e)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="content page-enter">
      <section className="page-title">
        <span className="mini-label">МИНИЙ ХӨГЖИЛ</span>
        <h1>Хөгжлийн түүх</h1>
        <p>Уулзалтаас авсан зөвлөгөө, feedback, талархал, зорилгоо нэг дор хадгална. Зөвхөн танд харагдана.</p>
        <div>
          <button className="secondary-button small" onClick={() => window.print()}>
            <Printer size={15} /> Хэвлэх / PDF
          </button>
        </div>
      </section>

      <BadgeShelf />

      <section className="insight-card">
        <div className="insight-head">
          <h3>Миний дүгнэлт</h3>
          <span>{summary?.review ? `Та ${formatDate(String(summary.review.reviewedAt).slice(0, 10))}-нд харсан` : "Та хараахан хараагүй"}</span>
        </div>
        {!summary ? (
          <p className="muted-line">
            <LoaderCircle className="spin" size={16} /> Ачаалж байна…
          </p>
        ) : (
          <>
            <div className="insight-metrics">
              <div>
                <span>Дууссан уулзалт</span>
                <strong>{summary.totals.completed}</strong>
                <small>Удирдлагатай {summary.totals.withManager} · HR {summary.totals.withHr}</small>
              </div>
              <div>
                <span>Тохиролцоо</span>
                <strong>
                  {summary.actions.done}/{summary.actions.done + summary.actions.open}
                </strong>
                {summary.actions.overdue > 0 && <small className="warn">{summary.actions.overdue} хэтэрсэн</small>}
              </div>
              <div>
                <span>Сүүлийн уулзалт</span>
                <strong>{summary.lastMeeting ? formatDate(summary.lastMeeting).split(",")[0] : "—"}</strong>
              </div>
            </div>
            {summary.observations.length > 0 ? (
              <ul className="signal-list">
                {summary.observations.map((o) => (
                  <li key={o.text} className="neutral">
                    <History size={15} />
                    <span>
                      {o.text}
                      <small className="source-line">Эх сурвалж: {o.sources.map((s) => `${formatDate(s.date).split(",")[0]} (${s.label})`).join(", ")}</small>
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="muted-line">Давтагдсан сэдэв ажиглагдаагүй.</p>
            )}
            <p className="recipient-privacy">
              <ShieldCheck size={13} /> Дүгнэлт нь шийдвэр биш, ажиглалт. HR харахаасаа өмнө та үүнийг харж, тайлбар нэмэх эрхтэй.
            </p>
            <textarea value={comment} maxLength={1000} onChange={(e) => setComment(e.target.value)} placeholder="HR-т харагдах тайлбар (заавал биш)" />
            <div>
              <button className="primary-button small" onClick={review} disabled={busy}>
                <Check size={15} /> Харлаа, хадгалах
              </button>
            </div>
          </>
        )}
      </section>

      <section className="insight-card">
        <div className="insight-head">
          <h3>Шинээр нэмэх</h3>
        </div>
        <div className="mode-switch">
          {KINDS.map(([k, label]) => (
            <button key={k} className={kind === k ? "selected" : ""} onClick={() => setKind(k)}>
              {label}
            </button>
          ))}
        </div>
        <textarea value={content} maxLength={600} onChange={(e) => setContent(e.target.value)} placeholder="Жишээ: 2027 оны 1-р улиралд ахлах түвшинд бэлтгэх." />
        <div>
          <button className="secondary-button small" onClick={add} disabled={busy || content.trim().length < 2}>
            <Plus size={15} /> Нэмэх
          </button>
        </div>
      </section>

      <section>
        <div className="section-heading">
          <div>
            <span className="mini-label">ЦАГ ХУГАЦААНЫ ШУГАМ</span>
            <h2>Миний түүх</h2>
          </div>
        </div>
        {!entries ? (
          <p className="muted-line">
            <LoaderCircle className="spin" size={16} /> Ачаалж байна…
          </p>
        ) : entries.length === 0 ? (
          <div className="empty-state">
            <span>
              <BookmarkPlus size={22} />
            </span>
            <div>
              <h3>Хадгалсан зүйл алга</h3>
              <p>Уулзалтын дэлгэрэнгүйгээс "Хөгжлийн түүхэнд хадгалах" товчоор нэмээрэй.</p>
            </div>
          </div>
        ) : (
          <ol className="timeline">
            {entries.map((e) => (
              <li key={e.id} className={`tl-${e.kind}`}>
                <span className="tl-dot" />
                <div>
                  <small>
                    {KIND_LABEL[e.kind] ?? e.kind} · {formatDate(String(e.created_at).slice(0, 10))}
                    {e.meeting_type ? ` · ${GUIDES[e.meeting_type as keyof typeof GUIDES]?.label ?? ""} уулзалтаас` : ""}
                  </small>
                  <p>{e.content}</p>
                </div>
                <button className="icon-button small-icon" aria-label="Устгах" onClick={() => remove(e.id)}>
                  <Trash2 size={15} />
                </button>
              </li>
            ))}
          </ol>
        )}
      </section>
    </div>
  )
}

// ---------- privacy matrix ----------

const MATRIX: [string, string, string, string, string][] = [
  ["Хувийн тэмдэглэл", "Зөвхөн бичсэн хүн", "Зөвхөн бичсэн хүн", "Зөвхөн бичсэн хүн", "Хэзээ ч ашиглахгүй"],
  ["Хуваалцсан тэмдэглэл", "✓ (өөрийн уулзалт)", "✓ (өөрийн уулзалт)", "✓ (HR уулзалт)", "Хураангуйн санал"],
  ["Уулзалтын хураангуй", "✓ (батлах эрхтэй)", "✓ (батлах эрхтэй)", "✓ (HR уулзалт)", "Хоёр тал баталсны дараа"],
  ["Stay interview / HR яриа", "✓", "✗ Харагдахгүй", "✓", "—"],
  ["Pulse үнэлгээ (хувь хүн)", "Өөрийнх", "Өөрийнх", "✗", "—"],
  ["Pulse (нэгтгэсэн)", "✗", "✗", "5+ хариулттай үед", "—"],
  ["Хувь хүний дүгнэлт", "✓ Түрүүлж харна", "Өөрийн баг, өөртэй хийсэн 1:1", "✓ Ажиглалт + эх сурвалж", "Метадата л"],
  ["Хэлтсийн дүгнэлт", "✗", "Өөрийн баг (pulse 5+)", "5+ хүнтэй хэлтэс", "Нэргүй, нэгтгэсэн"],
  ["Хөгжлийн түүх", "✓ Зөвхөн өөрөө", "✗", "✗", "—"],
  ["Off the record уулзалт", "Цаг, оролцогч", "Цаг, оролцогч", "Цаг, оролцогч", "Юу ч хадгалахгүй"],
]

export function PrivacyMatrix({ onClose }: { onClose: () => void }) {
  return (
    <div className="overlay" role="dialog" aria-modal="true" aria-label="Нууцлалын дүрэм">
      <div className="small-modal privacy-modal page-enter">
        <div className="modal-header">
          <div>
            <span className="mini-label">НУУЦЛАЛ БА ИТГЭЛЦЭЛ</span>
            <h2>Хэн юу харах вэ?</h2>
          </div>
          <button className="icon-button" onClick={onClose} aria-label="Хаах">
            <X size={20} />
          </button>
        </div>
        <div className="matrix-wrap">
          <table className="matrix">
            <thead>
              <tr>
                <th>Мэдээлэл</th>
                <th>Ажилтан</th>
                <th>Менежер</th>
                <th>HR</th>
                <th>AI / тайлан</th>
              </tr>
            </thead>
            <tbody>
              {MATRIX.map((r) => (
                <tr key={r[0]}>
                  {r.map((c, i) => (i === 0 ? <th key={i}>{c}</th> : <td key={i}>{c}</td>))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="recipient-privacy">
          <ShieldCheck size={13} /> Хэн, хэзээ, ямар мэдээлэл харсныг audit log-д бүртгэдэг.
        </p>
      </div>
    </div>
  )
}

// ---------- HR: audit log ----------

type AuditEvent = { created_at: string; actor: string | null; entity_type: string; action: string; subject: string | null }
const ENTITY: Record<string, string> = {
  meeting: "Уулзалт",
  person_insight: "Хувь хүний дүгнэлт",
  department_insights: "Хэлтсийн дүгнэлт",
  private_note: "Хувийн тэмдэглэл",
  action_item: "Тохиролцоо",
  pulse: "Pulse",
}
const ACTION: Record<string, string> = {
  view: "харсан",
  create: "үүсгэсэн",
  invite: "урьсан",
  confirm: "баталсан",
  propose: "цаг санал болгосон",
  accept: "зөвшөөрсөн",
  cancel: "цуцалсан",
  complete: "дуусгасан",
  save: "хадгалсан",
  submit: "илгээсэн",
  addAgenda: "agenda нэмсэн",
  offRecord: "off the record өөрчилсөн",
  sharedNotes: "хуваалцсан тэмдэглэл засварласан",
  summary: "хураангуй бичсэн",
  confirmSummary: "хураангуй баталсан",
  reopen: "дахин нээсэн",
}

export function AuditLog() {
  const [events, setEvents] = useState<AuditEvent[] | null>(null)
  const [error, setError] = useState("")
  useEffect(() => {
    api<{ events: AuditEvent[] }>("/api/audit")
      .then((d) => setEvents(d.events))
      .catch((e: Error) => setError(e.message))
  }, [])
  if (error) return <p className="form-error">{error}</p>
  if (!events)
    return (
      <p className="muted-line">
        <LoaderCircle className="spin" size={16} /> Ачаалж байна…
      </p>
    )
  return (
    <div className="insight-card">
      <div className="insight-head">
        <h3>Audit log</h3>
        <span>Сүүлийн 100 үйлдэл</span>
      </div>
      <div className="matrix-wrap">
        <table className="matrix audit">
          <thead>
            <tr>
              <th>Хэзээ</th>
              <th>Хэн</th>
              <th>Юу хийсэн</th>
              <th>Хэний тухай</th>
            </tr>
          </thead>
          <tbody>
            {events.map((e, i) => (
              <tr key={i}>
                <td>{new Date(e.created_at).toLocaleString("mn-MN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })}</td>
                <td>{e.actor ?? "—"}</td>
                <td>
                  {ENTITY[e.entity_type] ?? e.entity_type} {ACTION[e.action] ?? e.action}
                </td>
                <td>{e.subject ?? "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="recipient-privacy">
        <Lock size={13} /> Агуулга биш, зөвхөн үйлдэл бүртгэгдэнэ.
      </p>
    </div>
  )
}

// ---------- badges: collect up to 5 stars on each ----------

type BadgeData = { key: "hello" | "rhythm" | "care"; title: string; description: string; unit: string; count: number; stars: number; next: number | null }

export function StarRow({ value, size = 18 }: { value: number; size?: number }) {
  return (
    <span className="star-row" aria-label={`5-аас ${value} од`}>
      {[1, 2, 3, 4, 5].map((n) => (
        <svg key={n} width={size} height={size} viewBox="0 0 24 24" className={n <= value ? "on" : ""} aria-hidden="true">
          <path d="M12 2.8l2.8 5.9 6.4.8-4.7 4.4 1.2 6.4L12 17.2l-5.7 3.1 1.2-6.4-4.7-4.4 6.4-.8z" />
        </svg>
      ))}
    </span>
  )
}

export function BadgeShelf({ refreshKey }: { refreshKey?: string }) {
  const [data, setData] = useState<{ badges: BadgeData[]; totalStars: number; owner?: boolean } | null>(null)
  useEffect(() => {
    api<{ badges: BadgeData[]; totalStars: number; owner?: boolean }>("/api/me/badges")
      .then(setData)
      .catch(() => setData(null))
  }, [refreshKey])
  if (!data) return null
  return (
    <section className="badge-section">
      <div className="section-heading">
        <div>
          <span className="mini-label">BADGE ЦУГЛУУЛГА</span>
          <h2>
            Миний badge <em>{data.totalStars} / 15 ★</em>
            {data.owner && <span className="owner-pill">Хөтөлбөрийн эзэн</span>}
          </h2>
        </div>
      </div>
      <div className="badge-grid">
        {data.badges.map((b) => (
          <article key={b.key} className={`badge-card badge-${b.key} ${b.stars === 0 ? "locked" : ""} ${b.stars === 5 ? "complete" : ""}`}>
            <div className="badge-art">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={`/badges/${b.key}.png`} alt="" width={120} height={120} />
            </div>
            <div className="badge-body">
              <h3>{b.title}</h3>
              <StarRow value={b.stars} />
              <p>{b.description}</p>
              <div className="badge-progress" aria-hidden="true">
                <span style={{ width: `${b.next ? Math.min(100, (b.count / b.next) * 100) : 100}%` }} />
              </div>
              <small>
                {data.owner
                  ? "HR · хөтөлбөрийн эзэн · бүрэн 🎉"
                  : b.next
                    ? `${b.count} ${b.unit} · дараагийн од хүртэл ${b.next - b.count}`
                    : `${b.count} ${b.unit} · 5 од бүрэн цуглуулсан! 🎉`}
              </small>
            </div>
          </article>
        ))}
      </div>
    </section>
  )
}

// ---------- recommendations: who to meet next ----------

type Rec = {
  personId: string
  name: string
  initials: string
  department: string | null
  priority: "high" | "medium" | "low"
  reason: string
  daysSinceLast: number | null
  suggestedType: string
  suggestedLabel: string
  action: "start" | "request" | "open"
  recipient?: "manager" | "hr"
  meetingId?: string
}

const PRIORITY_LABEL = { high: "Яаралтай", medium: "Анхаарах", low: "Санал" } as const

export function RecommendationList({
  role,
  refreshKey,
  onStart,
  onRequest,
  onOpenMeeting,
}: {
  role: "employee" | "manager" | "hr"
  refreshKey?: string
  onStart?: (r: { personId: string; type: MeetingType }) => void
  onRequest?: (recipient: "manager" | "hr") => void
  onOpenMeeting?: (id: string) => void
}) {
  const [recs, setRecs] = useState<Rec[] | null>(null)
  const [showAll, setShowAll] = useState(false)
  useEffect(() => {
    api<{ recommendations: Rec[] }>("/api/recommendations")
      .then((d) => {
        setRecs(d.recommendations)
        window.dispatchEvent(new Event("my11:notifications"))
      })
      .catch(() => setRecs([]))
  }, [refreshKey])
  if (!recs) return null
  const list = showAll ? recs : recs.slice(0, 4)
  return (
    <section className="manager-section rec-section">
      <div className="section-heading">
        <div>
          <span className="mini-label">САНАЛ БОЛГОХ</span>
          <h2>
            Уулзах цаг болсон <em>{recs.length}</em>
          </h2>
        </div>
        {recs.length > 4 && (
          <button className="text-button" onClick={() => setShowAll(!showAll)}>
            {showAll ? "Хураах" : `Бүгдийг харах (${recs.length})`}
          </button>
        )}
      </div>
      {recs.length === 0 ? (
        <div className="empty-state">
          <span>
            <CheckCircle2 size={22} />
          </span>
          <div>
            <h3>{role === "hr" ? "Бүх ажилтан хэмнэлтэй байна" : role === "employee" ? "Та тогтмол ярилцаж байна" : "Таны баг тогтмол ярилцаж байна"}</h3>
            <p>Удаан уулзаагүй хүн гарвал энд санал болгож, мэдэгдэл илгээнэ.</p>
          </div>
        </div>
      ) : (
        <div className="rec-grid">
          {list.map((r) => (
            <article key={r.personId} className={`rec-card rec-${r.priority}`}>
              <div className="rec-head">
                <span className="avatar avatar-md" aria-hidden="true">
                  {role === "employee" ? (r.action === "open" ? "!" : r.recipient === "hr" ? "HR" : "1:1") : r.initials}
                </span>
                <div>
                  <h3>
                    {role === "employee"
                      ? r.action === "open"
                        ? "Анхаарах зүйл"
                        : r.recipient === "hr"
                          ? "HR-тай ярилцах"
                          : "Удирдлагатайгаа уулзах"
                      : r.name}
                  </h3>
                  <small>{role === "employee" ? r.suggestedLabel : r.department ?? "—"}</small>
                </div>
                <span className="rec-badge">{PRIORITY_LABEL[r.priority]}</span>
              </div>
              <p>{r.reason}</p>
              {r.action === "start" && (
                <button className="primary-button small" onClick={() => onStart?.({ personId: r.personId, type: r.suggestedType as MeetingType })}>
                  <Clock3 size={15} /> {r.suggestedLabel} товлох
                </button>
              )}
              {r.action === "request" && (
                <button className="primary-button small" onClick={() => onRequest?.(r.recipient ?? "manager")}>
                  <Clock3 size={15} /> Уулзалт хүсэх
                </button>
              )}
              {r.action === "open" && r.meetingId && (
                <button className="secondary-button small" onClick={() => onOpenMeeting?.(r.meetingId!)}>
                  Нээх
                </button>
              )}
            </article>
          ))}
        </div>
      )}
      <p className="recipient-privacy">
        <ShieldCheck size={13} /> Санал нь зөвхөн уулзалтын огноо, тоонд тулгуурлана. Тэмдэглэл, үнэлгээ ашиглахгүй.
      </p>
    </section>
  )
}

// ---------- notification bell ----------

type Note = { id: string; message: string; meeting_id: string | null; read_at: string | null; created_at: string }

function ago(iso: string) {
  const mins = Math.round((Date.now() - new Date(iso).getTime()) / 60000)
  if (mins < 1) return "дөнгөж сая"
  if (mins < 60) return `${mins} мин өмнө`
  const h = Math.round(mins / 60)
  if (h < 24) return `${h} цагийн өмнө`
  return `${Math.round(h / 24)} өдрийн өмнө`
}

export function NotificationBell({ onOpenMeeting }: { onOpenMeeting: (id: string) => void }) {
  const [notes, setNotes] = useState<Note[]>([])
  const [open, setOpen] = useState(false)
  useEffect(() => {
    const load = () =>
      api<{ notifications: Note[] }>("/api/notifications")
        .then((d) => setNotes(d.notifications))
        .catch(() => undefined)
    load()
    const t = window.setInterval(load, 60_000)
    window.addEventListener("my11:notifications", load)
    return () => {
      window.clearInterval(t)
      window.removeEventListener("my11:notifications", load)
    }
  }, [])
  const unread = notes.filter((n) => !n.read_at).length
  const toggle = async () => {
    const next = !open
    setOpen(next)
    if (next && unread) {
      await api("/api/notifications", "POST").catch(() => undefined)
      window.setTimeout(() => window.dispatchEvent(new Event("my11:notifications")), 1500)
    }
  }
  return (
    <div className="bell">
      <button
        className="icon-button bell-button"
        onClick={toggle}
        aria-label={`Мэдэгдэл${unread ? `, ${unread} уншаагүй` : ""}`}
        aria-expanded={open}
      >
        <BellIcon />
        {unread > 0 && <span className="bell-count">{unread > 9 ? "9+" : unread}</span>}
      </button>
      {open && (
        <div className="bell-menu">
          <p className="mini-label">МЭДЭГДЭЛ</p>
          {notes.length === 0 ? (
            <p className="muted-line">Мэдэгдэл алга.</p>
          ) : (
            notes.map((n) => (
              <button
                key={n.id}
                className={`bell-item ${n.read_at ? "" : "unread"} ${n.message.startsWith("Санал:") ? "rec" : ""}`}
                onClick={() => {
                  if (n.meeting_id) onOpenMeeting(n.meeting_id)
                  setOpen(false)
                }}
              >
                <span>{n.message}</span>
                <small>{ago(n.created_at)}</small>
              </button>
            ))
          )}
        </div>
      )}
    </div>
  )
}

function BellIcon() {
  return (
    <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
      <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
    </svg>
  )
}
