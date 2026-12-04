/**
 * Import real people and give each new account a temporary password.
 *
 *   npm run users:import -- <people.json|people.csv> <credentials-out.csv> [--env <file>] [--reset-passwords]
 *
 * Input rows (JSON array or CSV with these headers, as in the Excel template):
 *   name, email, role (Ажилтан | Удирдлага | HR), department, title, manager (manager's email)
 *
 * - Existing users (same email) are updated (name, role, department, title, manager)
 *   but keep their password unless --reset-passwords is given.
 * - A manager email that is not in the database is ignored (the person gets no manager).
 * - The credentials file is the only place the temporary passwords are written.
 *   It contains personal data: keep it private and delete it after handing passwords out.
 */
import fs from "fs"
import path from "path"
import crypto from "crypto"
import dotenv from "dotenv"
import bcrypt from "bcryptjs"
import { Client } from "pg"

type Row = { name: string; email: string; role: string; department?: string; title?: string; manager?: string }

const args = process.argv.slice(2)
const flag = (name: string) => args.includes(name)
const envIdx = args.indexOf("--env")
const envFile = envIdx >= 0 ? args[envIdx + 1] : ".env"
const positional = args.filter((a, i) => !a.startsWith("--") && !(envIdx >= 0 && i === envIdx + 1))
const [inputPath, outputPath] = positional

if (!inputPath || !outputPath) {
  console.error("Хэрэглээ: npm run users:import -- <people.json|people.csv> <credentials-out.csv> [--env <file>] [--reset-passwords]")
  process.exit(1)
}
dotenv.config({ path: envFile, quiet: true })
if (!process.env.DATABASE_URL) {
  console.error(`DATABASE_URL олдсонгүй (${envFile}).`)
  process.exit(1)
}

const ROLE: Record<string, "employee" | "manager" | "hr"> = {
  ажилтан: "employee",
  удирдлага: "manager",
  hr: "hr",
  employee: "employee",
  manager: "manager",
}

function parseCsv(text: string): Row[] {
  const lines = text.replace(/^﻿/, "").split(/\r?\n/).filter((l) => l.trim())
  const split = (line: string) => {
    const out: string[] = []
    let cur = ""
    let q = false
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]
      if (q) {
        if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++ }
        else if (ch === '"') q = false
        else cur += ch
      } else if (ch === '"') q = true
      else if (ch === "," || ch === ";") { out.push(cur); cur = "" }
      else cur += ch
    }
    out.push(cur)
    return out.map((s) => s.trim())
  }
  const header = split(lines[0]).map((h) => h.toLowerCase())
  return lines.slice(1).map((line) => {
    const cells = split(line)
    const get = (key: string) => cells[header.indexOf(key)] ?? ""
    return { name: get("name"), email: get("email"), role: get("role"), department: get("department"), title: get("title"), manager: get("manager") }
  })
}

function readRows(file: string): Row[] {
  const text = fs.readFileSync(file, "utf8")
  if (file.toLowerCase().endsWith(".json")) {
    const data = JSON.parse(text.replace(/^﻿/, ""))
    return (Array.isArray(data) ? data : [data]) as Row[]
  }
  return parseCsv(text)
}

/** "Э.Хүслэн" → "Э. Хүслэн" so the app can greet by first name. */
function normalizeName(name: string) {
  return name.trim().replace(/\s+/g, " ").replace(/^([^\s.]{1,3})\.\s*/, "$1. ")
}

function initialsOf(name: string) {
  const parts = name.replace(/\./g, " ").split(" ").filter(Boolean)
  const letters = parts.length >= 2 ? parts[0][0] + parts[1][0] : parts[0].slice(0, 2)
  return letters.toUpperCase()
}

/** 10 characters, no look-alikes (0/O, 1/l/I), always letters + digits. */
function tempPassword() {
  const upper = "ABCDEFGHJKLMNPQRSTUVWXYZ"
  const lower = "abcdefghijkmnopqrstuvwxyz"
  const digit = "23456789"
  const all = upper + lower + digit
  const pick = (set: string) => set[crypto.randomInt(set.length)]
  const chars = [pick(upper), pick(lower), pick(digit), pick(digit)]
  while (chars.length < 10) chars.push(pick(all))
  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1)
    ;[chars[i], chars[j]] = [chars[j], chars[i]]
  }
  return chars.join("")
}

const csvCell = (v: string) => (/[",;\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v)

async function main() {
  const raw = readRows(inputPath)
  const problems: string[] = []
  const people = raw
    .filter((r) => r.name?.trim() && r.email?.trim())
    .map((r, i) => {
      const role = ROLE[(r.role ?? "").trim().toLowerCase()]
      const email = r.email.trim().toLowerCase()
      if (!role) problems.push(`${i + 1}-р мөр (${r.name}): үүрэг буруу "${r.role}"`)
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) problems.push(`${i + 1}-р мөр (${r.name}): и-мэйл буруу "${r.email}"`)
      const name = normalizeName(r.name)
      return {
        name,
        initials: initialsOf(name),
        email,
        role: role ?? "employee",
        department: r.department?.trim() || null,
        title: r.title?.trim() || null,
        manager: r.manager?.trim().toLowerCase() || null,
      }
    })
  const dup = people.map((p) => p.email).filter((e, i, a) => a.indexOf(e) !== i)
  for (const e of new Set(dup)) problems.push(`Давхардсан и-мэйл: ${e}`)
  if (problems.length) {
    console.error("Импорт зогслоо:\n  " + problems.join("\n  "))
    process.exit(1)
  }

  const db = new Client({ connectionString: process.env.DATABASE_URL })
  await db.connect()
  const credentials: string[][] = []
  const notes: string[] = []
  try {
    await db.query("BEGIN")
    const ids = new Map<string, string>()
    for (const p of people) {
      const existing = await db.query("SELECT id FROM users WHERE email = $1", [p.email])
      if (existing.rows[0]) {
        const id = existing.rows[0].id as string
        ids.set(p.email, id)
        await db.query(
          "UPDATE users SET name = $2, initials = $3, role = $4, department = $5, job_title = $6 WHERE id = $1",
          [id, p.name, p.initials, p.role, p.department, p.title],
        )
        if (flag("--reset-passwords")) {
          const pw = tempPassword()
          await db.query("UPDATE users SET password_hash = $2 WHERE id = $1", [id, await bcrypt.hash(pw, 10)])
          await db.query("DELETE FROM sessions WHERE user_id = $1", [id])
          credentials.push([p.name, p.role, p.email, pw, "Нууц үг шинэчлэгдсэн"])
        } else {
          credentials.push([p.name, p.role, p.email, "(өмнөх нууц үг хэвээр)", "Бүртгэл аль хэдийн байсан"])
        }
      } else {
        const pw = tempPassword()
        const res = await db.query(
          `INSERT INTO users (name, initials, email, password_hash, role, department, job_title)
           VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
          [p.name, p.initials, p.email, await bcrypt.hash(pw, 10), p.role, p.department, p.title],
        )
        ids.set(p.email, res.rows[0].id)
        credentials.push([p.name, p.role, p.email, pw, "Шинэ бүртгэл"])
      }
    }
    for (const p of people) {
      let managerId: string | null = null
      if (p.manager) {
        managerId = ids.get(p.manager) ?? (await db.query("SELECT id FROM users WHERE email = $1", [p.manager])).rows[0]?.id ?? null
        if (!managerId) notes.push(`${p.name}: удирдлага ${p.manager} бүртгэлгүй тул удирдлагагүй бүртгэв.`)
        if (managerId === ids.get(p.email)) managerId = null
      }
      if (!managerId && p.role === "employee") notes.push(`${p.name}: ажилтан боловч удирдлагагүй (зөвхөн HR-тай уулзах боломжтой).`)
      await db.query("UPDATE users SET manager_id = $2 WHERE id = $1", [ids.get(p.email), managerId])
    }
    await db.query("COMMIT")
  } catch (error) {
    await db.query("ROLLBACK")
    throw error
  } finally {
    await db.end()
  }

  const roleLabel: Record<string, string> = { employee: "Ажилтан", manager: "Удирдлага", hr: "HR" }
  const site = process.env.APP_URL ?? ""
  const header = ["Нэр", "Үүрэг", "Нэвтрэх нэр (и-мэйл)", "Түр нууц үг", "Төлөв", "Сайт"]
  const lines = [header, ...credentials.map(([n, r, e, pw, s]) => [n, roleLabel[r] ?? r, e, pw, s, site])]
  fs.mkdirSync(path.dirname(path.resolve(outputPath)), { recursive: true })
  fs.writeFileSync(outputPath, "﻿" + lines.map((l) => l.map(csvCell).join(",")).join("\r\n") + "\r\n", "utf8")

  const created = credentials.filter((c) => c[4] === "Шинэ бүртгэл").length
  console.log(`Нийт ${people.length}: шинэ ${created}, өмнө байсан ${people.length - created}.`)
  for (const n of notes) console.log("  • " + n)
  console.log(`Нэвтрэх мэдээлэл: ${path.resolve(outputPath)} (нууц үгтэй — бусдад бүү дамжуул)`)
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
})
