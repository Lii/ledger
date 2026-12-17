// Double-entry bookkeeping on SQLite. Every entry moves money between at least
// two accounts and its debits equal its credits, so the books always balance.
// Posted entries are never edited or deleted: a mistake is corrected by posting
// its reversal, which keeps a complete audit trail.
//
// Lines store a signed amount in cents: positive is a debit, negative a credit.

import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { parseCsv } from "./csv";
import { isDate, parseAmount } from "./money";

export type AccountType = "asset" | "liability" | "equity" | "income" | "expense";
export const ACCOUNT_TYPES: readonly AccountType[] = ["asset", "liability", "equity", "income", "expense"];

// Assets and expenses grow with debits; the rest grow with credits.
export const debitNormal = (type: AccountType) => type === "asset" || type === "expense";

export interface Account {
  code: string;
  name: string;
  type: AccountType;
  active: boolean;
}

export interface LineInput {
  account: string;
  debit?: number;
  credit?: number;
}

export interface EntryInput {
  date: string;
  memo: string;
  lines: LineInput[];
  // Posting twice with the same key returns the first entry instead of a duplicate.
  idempotencyKey?: string;
}

export interface Line {
  account: string;
  debit: number;
  credit: number;
}

export interface Entry {
  id: number;
  date: string;
  memo: string;
  reverses: number | null;
  reversedBy: number | null;
  lines: Line[];
}

export class ValidationError extends Error {}
export class NotFoundError extends Error {}
export class ConflictError extends Error {}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS accounts (
    code TEXT PRIMARY KEY CHECK (length(code) BETWEEN 1 AND 20),
    name TEXT NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('asset', 'liability', 'equity', 'income', 'expense')),
    active INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE IF NOT EXISTS entries (
    id INTEGER PRIMARY KEY,
    date TEXT NOT NULL,
    memo TEXT NOT NULL,
    reverses INTEGER UNIQUE REFERENCES entries (id),
    idempotency_key TEXT UNIQUE,
    fingerprint TEXT NOT NULL,
    external_id TEXT UNIQUE
  );
  CREATE TABLE IF NOT EXISTS lines (
    entry_id INTEGER NOT NULL REFERENCES entries (id),
    position INTEGER NOT NULL,
    account TEXT NOT NULL REFERENCES accounts (code),
    amount INTEGER NOT NULL CHECK (amount <> 0),
    PRIMARY KEY (entry_id, position)
  );
  CREATE INDEX IF NOT EXISTS lines_by_account ON lines (account);
  CREATE INDEX IF NOT EXISTS entries_by_date ON entries (date);
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  -- The database itself refuses to change history.
  CREATE TRIGGER IF NOT EXISTS lines_are_final BEFORE UPDATE ON lines BEGIN SELECT RAISE(ABORT, 'posted lines cannot change'); END;
  CREATE TRIGGER IF NOT EXISTS lines_are_kept BEFORE DELETE ON lines BEGIN SELECT RAISE(ABORT, 'posted lines cannot be deleted'); END;
  CREATE TRIGGER IF NOT EXISTS entries_are_kept BEFORE DELETE ON entries BEGIN SELECT RAISE(ABORT, 'posted entries cannot be deleted'); END;
`;

// A small business's starting chart of accounts.
export const STARTER_ACCOUNTS: readonly Omit<Account, "active">[] = [
  { code: "1000", name: "Bank", type: "asset" },
  { code: "1100", name: "Accounts receivable", type: "asset" },
  { code: "1500", name: "Equipment", type: "asset" },
  { code: "2000", name: "Accounts payable", type: "liability" },
  { code: "2100", name: "Sales tax payable", type: "liability" },
  { code: "2500", name: "Loan", type: "liability" },
  { code: "3000", name: "Owner's equity", type: "equity" },
  { code: "3100", name: "Owner's drawings", type: "equity" },
  { code: "4000", name: "Sales", type: "income" },
  { code: "4100", name: "Interest income", type: "income" },
  { code: "5000", name: "Cost of goods sold", type: "expense" },
  { code: "6000", name: "Rent", type: "expense" },
  { code: "6100", name: "Software and subscriptions", type: "expense" },
  { code: "6200", name: "Bank fees", type: "expense" },
  { code: "6300", name: "Payroll", type: "expense" },
  { code: "6900", name: "Uncategorised expenses", type: "expense" },
];

export interface ImportRule {
  // Case-insensitive text to look for in the bank's description.
  contains: string;
  account: string;
}

export interface ImportOptions {
  csv: string;
  bankAccount: string;
  rules: ImportRule[];
  // Where anything no rule matches goes, to be recategorised later.
  fallbackAccount: string;
  dateFormat?: "iso" | "us" | "eu";
}

export class Ledger {
  readonly db: DatabaseSync;

  constructor(path = ":memory:") {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  // Runs fn in one transaction. BEGIN IMMEDIATE takes the write lock up front,
  // so the checks inside see the same data the writes will.
  private transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  // ---- Accounts ----

  createAccount(input: { code: string; name: string; type: AccountType }): Account {
    if (typeof input.code !== "string" || !/^[A-Za-z0-9.-]{1,20}$/.test(input.code)) {
      throw new ValidationError("code must be 1 to 20 letters, digits, dots or dashes");
    }
    if (typeof input.name !== "string" || input.name.trim() === "" || input.name.length > 100) {
      throw new ValidationError("name must be 1 to 100 characters");
    }
    if (!ACCOUNT_TYPES.includes(input.type)) throw new ValidationError(`type must be one of ${ACCOUNT_TYPES.join(", ")}`);
    if (this.findAccount(input.code)) throw new ConflictError(`account ${input.code} already exists`);
    this.db.prepare("INSERT INTO accounts (code, name, type) VALUES (?, ?, ?)").run(input.code, input.name.trim(), input.type);
    return this.account(input.code);
  }

  seedStarterAccounts(): void {
    for (const a of STARTER_ACCOUNTS) if (!this.findAccount(a.code)) this.createAccount(a);
  }

  private findAccount(code: string): Account | null {
    const row = this.db.prepare("SELECT code, name, type, active FROM accounts WHERE code = ?").get(code) as
      | { code: string; name: string; type: AccountType; active: number }
      | undefined;
    return row ? { ...row, active: row.active === 1 } : null;
  }

  account(code: string): Account {
    const account = this.findAccount(code);
    if (!account) throw new NotFoundError(`no account ${code}`);
    return account;
  }

  accounts(): Account[] {
    return (this.db.prepare("SELECT code, name, type, active FROM accounts ORDER BY code").all() as unknown as
      { code: string; name: string; type: AccountType; active: number }[]).map((a) => ({ ...a, active: a.active === 1 }));
  }

  // Accounts with history are archived rather than deleted, so old reports still add up.
  archiveAccount(code: string): Account {
    this.account(code);
    this.db.prepare("UPDATE accounts SET active = 0 WHERE code = ?").run(code);
    return this.account(code);
  }

  // ---- Locking ----

  get lockDate(): string | null {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = 'lock_date'").get() as { value: string } | undefined;
    return row?.value ?? null;
  }

  // Closes the books up to and including a date. The lock only moves forward.
  lock(date: string): string {
    if (!isDate(date)) throw new ValidationError("date must look like 2026-03-31");
    const current = this.lockDate;
    if (current && date < current) throw new ConflictError(`the books are already locked to ${current}`);
    this.db.prepare("INSERT INTO settings (key, value) VALUES ('lock_date', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(date);
    return date;
  }

  private assertOpen(date: string): void {
    const lock = this.lockDate;
    if (lock && date <= lock) throw new ConflictError(`the books are locked to ${lock}; date the entry after it`);
  }

  // ---- Entries ----

  private normalise(input: EntryInput): { date: string; memo: string; amounts: { account: string; amount: number }[] } {
    if (!isDate(input.date)) throw new ValidationError("date must look like 2026-03-31");
    const memo = typeof input.memo === "string" ? input.memo.trim() : "";
    if (memo === "" || memo.length > 500) throw new ValidationError("memo must be 1 to 500 characters");
    if (!Array.isArray(input.lines) || input.lines.length < 2 || input.lines.length > 200) {
      throw new ValidationError("an entry needs between 2 and 200 lines");
    }
    const amounts = input.lines.map((line, i) => {
      const debit = line.debit ?? 0;
      const credit = line.credit ?? 0;
      for (const [label, value] of [["debit", debit], ["credit", credit]] as const) {
        if (!Number.isSafeInteger(value) || value < 0) throw new ValidationError(`lines[${i}].${label} must be a whole number of cents`);
      }
      if ((debit === 0) === (credit === 0)) throw new ValidationError(`lines[${i}] needs exactly one of debit or credit`);
      const account = this.findAccount(String(line.account));
      if (!account) throw new ValidationError(`lines[${i}]: no account ${line.account}`);
      if (!account.active) throw new ValidationError(`lines[${i}]: account ${account.code} is archived`);
      return { account: account.code, amount: debit - credit };
    });
    const total = amounts.reduce((sum, line) => sum + line.amount, 0);
    if (total !== 0) {
      const debits = amounts.filter((l) => l.amount > 0).reduce((s, l) => s + l.amount, 0);
      throw new ValidationError(`debits (${debits}) and credits (${debits - total}) must be equal`);
    }
    return { date: input.date, memo, amounts };
  }

  private insert(date: string, memo: string, amounts: { account: string; amount: number }[], extra: {
    reverses?: number; idempotencyKey?: string; externalId?: string; fingerprint: string;
  }): number {
    const { id } = this.db
      .prepare("INSERT INTO entries (date, memo, reverses, idempotency_key, external_id, fingerprint) VALUES (?, ?, ?, ?, ?, ?) RETURNING id")
      .get(date, memo, extra.reverses ?? null, extra.idempotencyKey ?? null, extra.externalId ?? null, extra.fingerprint) as { id: number };
    const insertLine = this.db.prepare("INSERT INTO lines (entry_id, position, account, amount) VALUES (?, ?, ?, ?)");
    amounts.forEach((line, position) => insertLine.run(id, position, line.account, line.amount));
    return id;
  }

  post(input: EntryInput): Entry {
    const { date, memo, amounts } = this.normalise(input);
    const fingerprint = createHash("sha256").update(JSON.stringify([date, memo, amounts])).digest("hex");
    const id = this.transaction(() => {
      if (input.idempotencyKey !== undefined) {
        const existing = this.db.prepare("SELECT id, fingerprint FROM entries WHERE idempotency_key = ?").get(input.idempotencyKey) as
          | { id: number; fingerprint: string }
          | undefined;
        if (existing) {
          // A retry of the same request is fine; reusing a key for different content is a bug.
          if (existing.fingerprint !== fingerprint) throw new ConflictError("idempotency key was already used for a different entry");
          return existing.id;
        }
      }
      this.assertOpen(date);
      return this.insert(date, memo, amounts, { idempotencyKey: input.idempotencyKey, fingerprint });
    });
    return this.entry(id);
  }

  // Posts the mirror image of an entry, cancelling it while keeping both on record.
  reverse(id: number, date?: string): Entry {
    const original = this.entry(id);
    if (original.reverses !== null) throw new ConflictError(`entry ${id} is itself a reversal`);
    if (original.reversedBy !== null) throw new ConflictError(`entry ${id} was already reversed by entry ${original.reversedBy}`);
    const on = date ?? original.date;
    if (!isDate(on)) throw new ValidationError("date must look like 2026-03-31");
    const amounts = original.lines.map((l) => ({ account: l.account, amount: l.credit - l.debit }));
    const newId = this.transaction(() => {
      this.assertOpen(on);
      return this.insert(on, `Reversal of entry ${id}: ${original.memo}`.slice(0, 500), amounts, { reverses: id, fingerprint: `reversal:${id}` });
    });
    return this.entry(newId);
  }

  entry(id: number): Entry {
    const row = this.db.prepare(
      "SELECT e.id, e.date, e.memo, e.reverses, r.id AS reversedBy FROM entries e LEFT JOIN entries r ON r.reverses = e.id WHERE e.id = ?",
    ).get(id) as Omit<Entry, "lines"> | undefined;
    if (!row) throw new NotFoundError(`no entry ${id}`);
    const lines = this.db.prepare("SELECT account, amount FROM lines WHERE entry_id = ? ORDER BY position").all(id) as { account: string; amount: number }[];
    return { ...row, lines: lines.map((l) => ({ account: l.account, debit: Math.max(l.amount, 0), credit: Math.max(-l.amount, 0) })) };
  }

  entries(filter: { from?: string; to?: string; account?: string } = {}): Entry[] {
    const rows = this.db.prepare(`
      SELECT DISTINCT e.id FROM entries e JOIN lines l ON l.entry_id = e.id
      WHERE (?1 IS NULL OR e.date >= ?1) AND (?2 IS NULL OR e.date <= ?2) AND (?3 IS NULL OR l.account = ?3)
      ORDER BY e.date, e.id
    `).all(filter.from ?? null, filter.to ?? null, filter.account ?? null) as { id: number }[];
    return rows.map((r) => this.entry(r.id));
  }

  // ---- Reports ----

  // Each account's net movement (debits minus credits) over a date range.
  private sums(from: string | null, to: string | null): Map<string, number> {
    const rows = this.db.prepare(`
      SELECT l.account, SUM(l.amount) AS total FROM lines l JOIN entries e ON e.id = l.entry_id
      WHERE (?1 IS NULL OR e.date >= ?1) AND (?2 IS NULL OR e.date <= ?2) GROUP BY l.account
    `).all(from, to) as { account: string; total: number }[];
    return new Map(rows.map((r) => [r.account, r.total]));
  }

  // Balances shown the way accountants read them: positive in each account's normal direction.
  balances(asOf: string): { code: string; name: string; type: AccountType; balance: number }[] {
    const sums = this.sums(null, asOf);
    return this.accounts().map((a) => {
      const raw = sums.get(a.code) ?? 0;
      return { code: a.code, name: a.name, type: a.type, balance: debitNormal(a.type) ? raw : 0 - raw };
    });
  }

  trialBalance(asOf: string) {
    const sums = this.sums(null, asOf);
    const rows = this.accounts()
      .map((a) => ({ code: a.code, name: a.name, debit: Math.max(sums.get(a.code) ?? 0, 0), credit: Math.max(-(sums.get(a.code) ?? 0), 0) }))
      .filter((r) => r.debit !== 0 || r.credit !== 0);
    const debits = rows.reduce((s, r) => s + r.debit, 0);
    const credits = rows.reduce((s, r) => s + r.credit, 0);
    return { asOf, rows, debits, credits, balanced: debits === credits };
  }

  incomeStatement(from: string, to: string) {
    const sums = this.sums(from, to);
    const section = (type: AccountType) =>
      this.accounts()
        .filter((a) => a.type === type)
        .map((a) => ({ code: a.code, name: a.name, amount: debitNormal(type) ? sums.get(a.code) ?? 0 : 0 - (sums.get(a.code) ?? 0) }))
        .filter((r) => r.amount !== 0);
    const income = section("income");
    const expenses = section("expense");
    const totalIncome = income.reduce((s, r) => s + r.amount, 0);
    const totalExpenses = expenses.reduce((s, r) => s + r.amount, 0);
    return { from, to, income, expenses, totalIncome, totalExpenses, netIncome: totalIncome - totalExpenses };
  }

  // Assets = liabilities + equity, where equity includes everything earned to date
  // that has not yet been closed into an equity account.
  balanceSheet(asOf: string) {
    const balances = this.balances(asOf);
    const pick = (type: AccountType) => balances.filter((b) => b.type === type && b.balance !== 0).map(({ type: _t, ...rest }) => rest);
    const total = (rows: { balance: number }[]) => rows.reduce((s, r) => s + r.balance, 0);
    const earnings =
      total(balances.filter((b) => b.type === "income")) - total(balances.filter((b) => b.type === "expense"));
    const assets = pick("asset");
    const liabilities = pick("liability");
    const equity = pick("equity");
    const totalAssets = total(assets);
    const totalLiabilities = total(liabilities);
    const totalEquity = total(equity) + earnings;
    return {
      asOf, assets, liabilities, equity, retainedEarnings: earnings,
      totalAssets, totalLiabilities, totalEquity, balanced: totalAssets === totalLiabilities + totalEquity,
    };
  }

  // One account's history with a running balance, like a bank statement.
  accountStatement(code: string, from: string, to: string) {
    const account = this.account(code);
    const sign = debitNormal(account.type) ? 1 : -1;
    const opening = 0 + sign * (this.db.prepare(
      "SELECT COALESCE(SUM(l.amount), 0) AS total FROM lines l JOIN entries e ON e.id = l.entry_id WHERE l.account = ? AND e.date < ?",
    ).get(code, from) as { total: number }).total;
    const rows = this.db.prepare(`
      SELECT e.id, e.date, e.memo, l.amount FROM lines l JOIN entries e ON e.id = l.entry_id
      WHERE l.account = ? AND e.date >= ? AND e.date <= ? ORDER BY e.date, e.id, l.position
    `).all(code, from, to) as { id: number; date: string; memo: string; amount: number }[];
    let balance = opening;
    const lines = rows.map((r) => {
      balance += sign * r.amount;
      return { entry: r.id, date: r.date, memo: r.memo, debit: Math.max(r.amount, 0), credit: Math.max(-r.amount, 0), balance };
    });
    return { account, from, to, opening, closing: balance, lines };
  }

  // ---- Bank import ----

  // Turns a bank's CSV export into entries against the bank account. Each row
  // gets a stable fingerprint, so importing an overlapping export twice never
  // double-counts: rows already imported are skipped.
  importBankCsv(options: ImportOptions): { imported: number; skipped: number; uncategorised: number; entries: number[] } {
    const bank = this.account(options.bankAccount);
    if (bank.type !== "asset" && bank.type !== "liability") throw new ValidationError("the bank account must be an asset or liability");
    for (const rule of options.rules) {
      if (typeof rule.contains !== "string" || rule.contains.trim() === "") throw new ValidationError("every rule needs contains text");
      this.account(rule.account);
    }
    this.account(options.fallbackAccount);

    const [header, ...rows] = parseCsv(options.csv);
    if (!header) throw new ValidationError("the CSV is empty");
    const column = (...names: string[]) => header.findIndex((h) => names.includes(h.trim().toLowerCase()));
    const dateCol = column("date", "transaction date", "posted date");
    const descCol = column("description", "details", "memo", "payee");
    const amountCol = column("amount", "value");
    if (dateCol < 0 || descCol < 0 || amountCol < 0) {
      throw new ValidationError("the CSV needs Date, Description and Amount columns");
    }

    const parsed = rows.map((row, i) => {
      const date = toIsoDate(row[dateCol] ?? "", options.dateFormat ?? "iso");
      if (!date) throw new ValidationError(`row ${i + 2}: unreadable date ${JSON.stringify(row[dateCol])}`);
      const description = (row[descCol] ?? "").trim();
      let amount: number;
      try {
        amount = parseAmount(row[amountCol] ?? "");
      } catch {
        throw new ValidationError(`row ${i + 2}: unreadable amount ${JSON.stringify(row[amountCol])}`);
      }
      return { date, description, amount };
    });

    // Two identical rows on one day (two coffees) are both real, so the
    // fingerprint includes how many times the same row has been seen before.
    const seen = new Map<string, number>();
    return this.transaction(() => {
      const result = { imported: 0, skipped: 0, uncategorised: 0, entries: [] as number[] };
      for (const row of parsed) {
        if (row.amount === 0) continue;
        const key = `${options.bankAccount}|${row.date}|${row.amount}|${row.description.toLowerCase()}`;
        const occurrence = (seen.get(key) ?? 0) + 1;
        seen.set(key, occurrence);
        const externalId = createHash("sha256").update(`${key}|${occurrence}`).digest("hex");
        if (this.db.prepare("SELECT 1 FROM entries WHERE external_id = ?").get(externalId)) {
          result.skipped++;
          continue;
        }
        this.assertOpen(row.date);
        const rule = options.rules.find((r) => row.description.toLowerCase().includes(r.contains.toLowerCase()));
        if (!rule) result.uncategorised++;
        const other = rule?.account ?? options.fallbackAccount;
        const memo = row.description.slice(0, 500) || "Bank transaction";
        const id = this.insert(row.date, memo, [
          { account: bank.code, amount: row.amount },
          { account: other, amount: -row.amount },
        ], { externalId, fingerprint: externalId });
        result.entries.push(id);
        result.imported++;
      }
      return result;
    });
  }
}

function toIsoDate(text: string, format: "iso" | "us" | "eu"): string | null {
  const t = text.trim();
  let iso: string | null = null;
  if (format === "iso") iso = t;
  else {
    const m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(t);
    if (m) {
      const [month, day] = format === "us" ? [m[1], m[2]] : [m[2], m[1]];
      iso = `${m[3]}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
    }
  }
  return iso && isDate(iso) ? iso : null;
}
