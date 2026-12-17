import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { Ledger } from "../src/ledger";
import { createApp } from "../src/server";

const ledger = new Ledger();
ledger.seedStarterAccounts();
const server = createApp(ledger, { today: () => "2026-01-31" });
let base = "";

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, resolve));
  base = `http://localhost:${(server.address() as AddressInfo).port}`;
});
after(() => {
  server.close();
  ledger.close();
});

async function call(method: string, path: string, body?: unknown) {
  const response = await fetch(base + path, { method, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, data: (await response.json()) as Record<string, any> };
}

test("post an entry in decimal strings, read it back in cents, and report on it", async () => {
  const posted = await call("POST", "/entries", {
    date: "2026-01-10", memo: "Consulting", lines: [{ account: "1000", debit: "1,250.00" }, { account: "4000", credit: "1250" }],
  });
  assert.equal(posted.status, 201);
  assert.equal(posted.data.lines[0].debit, 125000);
  assert.equal((await call("GET", `/entries/${posted.data.id}`)).data.memo, "Consulting");

  const pnl = await call("GET", "/reports/income-statement?from=2026-01-01");
  assert.equal(pnl.data.netIncome, 125000);
  const sheet = await call("GET", "/reports/balance-sheet");
  assert.equal(sheet.data.asOf, "2026-01-31");
  assert.equal(sheet.data.balanced, true);

  const reversed = await call("POST", `/entries/${posted.data.id}/reverse`, {});
  assert.equal(reversed.status, 201);
  assert.equal((await call("GET", "/reports/trial-balance")).data.rows.length, 0);
});

test("imports a bank export through the API", async () => {
  const csv = "Date,Description,Amount\n2026-01-15,Shopify payout,300.00\n2026-01-16,AWS,-42.10";
  const result = await call("POST", "/import", {
    csv, bankAccount: "1000", fallbackAccount: "6900", rules: [{ contains: "shopify", account: "4000" }],
  });
  assert.deepEqual([result.data.imported, result.data.uncategorised], [2, 1]);
  const statement = await call("GET", "/accounts/1000/statement?from=2026-01-15");
  assert.equal(statement.data.closing, 30000 - 4210);
});

test("mistakes get clear 4xx answers", async () => {
  const cases: [string, string, unknown, number, RegExp][] = [
    ["POST", "/entries", { date: "2026-01-10", memo: "x", lines: [{ account: "1000", debit: "5" }, { account: "4000", credit: "4" }] }, 400, /must be equal/],
    ["POST", "/entries", { date: "2026-01-10", memo: "x", lines: [{ account: "1000", debit: 5 }, { account: "4000", credit: "5" }] }, 400, /decimal string/],
    ["POST", "/entries", { date: "2026-01-10", memo: "x", lines: [{ account: "1000", debit: "-5" }, { account: "4000", credit: "-5" }] }, 400, /more than zero/],
    ["GET", "/entries/9999", undefined, 404, /no entry/],
    ["POST", "/accounts", { code: "1000", name: "Again", type: "asset" }, 409, /already exists/],
    ["POST", "/accounts", { code: "7000", name: "Odd", type: "spaceship" }, 400, /type must be/],
    ["GET", "/reports/income-statement", undefined, 400, /from must be a date/],
    ["GET", "/nowhere", undefined, 404, /not found/],
  ];
  for (const [method, path, body, status, message] of cases) {
    const reply = await call(method, path, body);
    assert.equal(reply.status, status, `${method} ${path}`);
    assert.match(reply.data.error, message);
  }
});
