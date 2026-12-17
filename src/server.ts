// The HTTP API. Amounts go in as decimal strings ("120.00") and come back as
// integer cents (12000), so nothing in between ever handles a float.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { ConflictError, Ledger, NotFoundError, ValidationError, type AccountType, type EntryInput, type ImportRule } from "./ledger";
import { isDate, parseAmount } from "./money";

const MAX_BODY = 5 * 1024 * 1024;

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, "request body is too large");
    chunks.push(chunk as Buffer);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    if (isObject(body)) return body;
  } catch {
    // Fall through to the error below.
  }
  throw new HttpError(400, "body must be a JSON object");
}

function cents(value: unknown, where: string): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw new ValidationError(`${where} must be a decimal string like "120.00"`);
  const amount = parseAmount(value);
  if (amount <= 0) throw new ValidationError(`${where} must be more than zero`);
  return amount;
}

function parseEntry(body: Record<string, unknown>): EntryInput {
  if (!Array.isArray(body.lines)) throw new ValidationError("lines must be an array");
  return {
    date: String(body.date ?? ""),
    memo: String(body.memo ?? ""),
    idempotencyKey: typeof body.idempotencyKey === "string" ? body.idempotencyKey : undefined,
    lines: body.lines.map((line, i) => {
      if (!isObject(line)) throw new ValidationError(`lines[${i}] must be an object`);
      return { account: String(line.account ?? ""), debit: cents(line.debit, `lines[${i}].debit`), credit: cents(line.credit, `lines[${i}].credit`) };
    }),
  };
}

function date(params: URLSearchParams, name: string, fallback?: string): string {
  const value = params.get(name) ?? fallback;
  if (!isDate(value)) throw new ValidationError(`${name} must be a date like 2026-03-31`);
  return value;
}

export function createApp(ledger: Ledger, options: { today?: () => string } = {}): Server {
  const today = options.today ?? (() => new Date().toISOString().slice(0, 10));

  async function route(req: IncomingMessage): Promise<[number, unknown]> {
    const url = new URL(req.url ?? "/", "http://localhost");
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    const q = url.searchParams;
    const method = req.method ?? "GET";
    const is = (m: string, ...path: (string | null)[]) =>
      method === m && parts.length === path.length && path.every((p, i) => p === null || p === parts[i]);

    if (is("GET", "accounts")) return [200, { accounts: ledger.accounts() }];
    if (is("POST", "accounts")) {
      const body = await readJson(req);
      return [201, ledger.createAccount({ code: String(body.code ?? ""), name: String(body.name ?? ""), type: body.type as AccountType })];
    }
    if (is("POST", "accounts", null, "archive")) return [200, ledger.archiveAccount(parts[1])];
    if (is("GET", "accounts", null, "statement")) {
      return [200, ledger.accountStatement(parts[1], date(q, "from"), date(q, "to", today()))];
    }
    if (is("GET", "entries")) {
      return [200, { entries: ledger.entries({ from: q.get("from") ?? undefined, to: q.get("to") ?? undefined, account: q.get("account") ?? undefined }) }];
    }
    if (is("POST", "entries")) return [201, ledger.post(parseEntry(await readJson(req)))];
    if (is("GET", "entries", null)) return [200, ledger.entry(Number(parts[1]))];
    if (is("POST", "entries", null, "reverse")) {
      const body = await readJson(req);
      return [201, ledger.reverse(Number(parts[1]), typeof body.date === "string" ? body.date : undefined)];
    }
    if (is("POST", "lock")) return [200, { lockedThrough: ledger.lock(String((await readJson(req)).date ?? "")) }];
    if (is("GET", "reports", "trial-balance")) return [200, ledger.trialBalance(date(q, "asOf", today()))];
    if (is("GET", "reports", "balance-sheet")) return [200, ledger.balanceSheet(date(q, "asOf", today()))];
    if (is("GET", "reports", "income-statement")) return [200, ledger.incomeStatement(date(q, "from"), date(q, "to", today()))];
    if (is("POST", "import")) {
      const body = await readJson(req);
      if (typeof body.csv !== "string") throw new ValidationError("csv must be the file's text");
      const rules = Array.isArray(body.rules) ? body.rules : [];
      return [200, ledger.importBankCsv({
        csv: body.csv,
        bankAccount: String(body.bankAccount ?? ""),
        fallbackAccount: String(body.fallbackAccount ?? ""),
        rules: rules.map((r) => (isObject(r) ? { contains: String(r.contains ?? ""), account: String(r.account ?? "") } : r) as ImportRule),
        dateFormat: body.dateFormat === "us" || body.dateFormat === "eu" ? body.dateFormat : "iso",
      })];
    }
    throw new HttpError(404, "not found");
  }

  return createServer((req, res) => {
    route(req)
      .then(([status, body]) => send(res, status, body))
      .catch((error: unknown) => {
        if (error instanceof HttpError) return send(res, error.status, { error: error.message });
        if (error instanceof ValidationError || error instanceof RangeError || error instanceof SyntaxError) {
          return send(res, 400, { error: error.message });
        }
        if (error instanceof NotFoundError) return send(res, 404, { error: error.message });
        if (error instanceof ConflictError) return send(res, 409, { error: error.message });
        console.error(error);
        send(res, 500, { error: "internal error" });
      });
  });
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}
