import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCsv } from "../src/csv";
import { ConflictError, Ledger, ValidationError } from "../src/ledger";
import { formatAmount, parseAmount } from "../src/money";

function books(): Ledger {
  const ledger = new Ledger();
  ledger.seedStarterAccounts();
  return ledger;
}

const sale = (date: string, amount: number) => ({
  date, memo: "Website build", lines: [{ account: "1100", debit: amount }, { account: "4000", credit: amount }],
});

test("amounts parse the ways banks write them", () => {
  assert.equal(parseAmount("1,234.56"), 123456);
  assert.equal(parseAmount("-12.5"), -1250);
  assert.equal(parseAmount("(80.00)"), -8000);
  assert.equal(parseAmount("$ 7"), 700);
  assert.throws(() => parseAmount("12.345"), RangeError);
  assert.equal(formatAmount(-123456), "-1,234.56");
});

test("CSV handles quotes, commas and newlines inside fields", () => {
  const rows = parseCsv('\ufeffDate,Description,Amount\r\n2026-01-02,"Coffee, ""large""",-4.50\n2026-01-03,"Two\nlines",10\n\n');
  assert.deepEqual(rows, [["Date", "Description", "Amount"], ["2026-01-02", 'Coffee, "large"', "-4.50"], ["2026-01-03", "Two\nlines", "10"]]);
  assert.throws(() => parseCsv('a,"open'), /quoted field/);
});

test("an entry must balance, and every line must be one-sided and real", () => {
  const ledger = books();
  const bad: [object, RegExp][] = [
    [{ ...sale("2026-01-05", 100), lines: [{ account: "1100", debit: 100 }, { account: "4000", credit: 90 }] }, /must be equal/],
    [{ ...sale("2026-01-05", 100), lines: [{ account: "1100", debit: 100 }] }, /between 2 and 200 lines/],
    [{ ...sale("2026-01-05", 100), lines: [{ account: "1100", debit: 100, credit: 100 }, { account: "4000", credit: 0 }] }, /exactly one/],
    [{ ...sale("2026-01-05", 100), lines: [{ account: "9999", debit: 100 }, { account: "4000", credit: 100 }] }, /no account 9999/],
    [{ ...sale("2026-01-05", 100), lines: [{ account: "1100", debit: 1.5 }, { account: "4000", credit: 1.5 }] }, /whole number of cents/],
    [{ ...sale("2026-02-30", 100) }, /date/],
    [{ ...sale("2026-01-05", 100), memo: " " }, /memo/],
  ];
  for (const [input, message] of bad) assert.throws(() => ledger.post(input as never), message);
  assert.equal(ledger.entries().length, 0, "nothing half-written");
});

test("posting, then reversing, leaves an audit trail and zero balances", () => {
  const ledger = books();
  const entry = ledger.post(sale("2026-01-05", 120000));
  assert.deepEqual(entry.lines, [{ account: "1100", debit: 120000, credit: 0 }, { account: "4000", debit: 0, credit: 120000 }]);
  const reversal = ledger.reverse(entry.id, "2026-01-06");
  assert.equal(reversal.reverses, entry.id);
  assert.equal(ledger.entry(entry.id).reversedBy, reversal.id);
  assert.throws(() => ledger.reverse(entry.id), /already reversed/);
  assert.throws(() => ledger.reverse(reversal.id), /itself a reversal/);
  assert.equal(ledger.balances("2026-12-31").find((b) => b.code === "4000")?.balance, 0);
  assert.equal(ledger.entries().length, 2, "both entries stay on the books");
});

test("history cannot be edited, even directly in the database", () => {
  const ledger = books();
  ledger.post(sale("2026-01-05", 100));
  assert.throws(() => ledger.db.exec("UPDATE lines SET amount = 5"), /cannot change/);
  assert.throws(() => ledger.db.exec("DELETE FROM lines"), /cannot be deleted/);
  assert.throws(() => ledger.db.exec("DELETE FROM entries"), /cannot be deleted/);
});

test("an idempotency key makes retries safe", () => {
  const ledger = books();
  const first = ledger.post({ ...sale("2026-01-05", 500), idempotencyKey: "req-1" });
  const retry = ledger.post({ ...sale("2026-01-05", 500), idempotencyKey: "req-1" });
  assert.equal(retry.id, first.id);
  assert.equal(ledger.entries().length, 1);
  assert.throws(() => ledger.post({ ...sale("2026-01-05", 999), idempotencyKey: "req-1" }), ConflictError);
});

test("locking a period rejects entries dated inside it", () => {
  const ledger = books();
  const early = ledger.post(sale("2026-01-05", 100));
  ledger.lock("2026-01-31");
  assert.throws(() => ledger.post(sale("2026-01-20", 100)), /locked to 2026-01-31/);
  assert.throws(() => ledger.reverse(early.id), /locked/);
  assert.equal(ledger.reverse(early.id, "2026-02-01").date, "2026-02-01", "corrections go in the open period");
  assert.throws(() => ledger.lock("2025-12-31"), /already locked/);
});

test("reports agree with each other for a month of real-looking business", () => {
  const ledger = books();
  ledger.post({ date: "2026-01-01", memo: "Owner invests", lines: [{ account: "1000", debit: 1000000 }, { account: "3000", credit: 1000000 }] });
  ledger.post({ date: "2026-01-02", memo: "Laptop", lines: [{ account: "1500", debit: 250000 }, { account: "1000", credit: 250000 }] });
  ledger.post(sale("2026-01-10", 480000));
  ledger.post({ date: "2026-01-20", memo: "Client pays", lines: [{ account: "1000", debit: 300000 }, { account: "1100", credit: 300000 }] });
  ledger.post({ date: "2026-01-25", memo: "Rent", lines: [{ account: "6000", debit: 180000 }, { account: "2000", credit: 180000 }] });
  ledger.post({ date: "2026-01-28", memo: "Software", lines: [{ account: "6100", debit: 9900 }, { account: "1000", credit: 9900 }] });

  const pnl = ledger.incomeStatement("2026-01-01", "2026-01-31");
  assert.equal(pnl.totalIncome, 480000);
  assert.equal(pnl.totalExpenses, 189900);
  assert.equal(pnl.netIncome, 290100);

  const sheet = ledger.balanceSheet("2026-01-31");
  assert.equal(sheet.totalAssets, 1000000 - 250000 + 300000 - 9900 + 250000 + 180000);
  assert.equal(sheet.retainedEarnings, pnl.netIncome);
  assert.equal(sheet.balanced, true);
  assert.equal(ledger.trialBalance("2026-01-31").balanced, true);

  const bank = ledger.accountStatement("1000", "2026-01-02", "2026-01-31");
  assert.equal(bank.opening, 1000000);
  assert.deepEqual(bank.lines.map((l) => l.balance), [750000, 1050000, 1040100]);
});

test("whatever valid entries are posted, the books always balance", () => {
  // A seeded property test: 300 random balanced entries across every account type.
  let s = 7;
  const rand = (n: number) => ((s = (s * 1103515245 + 12345) % 2147483648) % n);
  const ledger = books();
  const codes = ledger.accounts().map((a) => a.code);
  for (let i = 0; i < 300; i++) {
    const legs = 2 + rand(3);
    const amounts = Array.from({ length: legs - 1 }, () => 1 + rand(100000));
    const total = amounts.reduce((a, b) => a + b, 0);
    const lines = [
      ...amounts.map((a) => ({ account: codes[rand(codes.length)], debit: a })),
      { account: codes[rand(codes.length)], credit: total },
    ];
    const day = String(1 + rand(28)).padStart(2, "0");
    ledger.post({ date: `2026-0${1 + rand(9)}-${day}`, memo: `Random ${i}`, lines });
  }
  for (const asOf of ["2026-03-31", "2026-06-30", "2026-12-31"]) {
    assert.equal(ledger.balanceSheet(asOf).balanced, true, asOf);
    assert.equal(ledger.trialBalance(asOf).balanced, true, asOf);
  }
});

test("bank CSV import categorises by rules and never double counts", () => {
  const ledger = books();
  const csv = [
    "Date,Description,Amount",
    "01/03/2026,STRIPE PAYOUT,1500.00",
    "01/04/2026,Adobe Creative Cloud,-54.99",
    "01/04/2026,Coffee Shop,-4.50",
    "01/04/2026,Coffee Shop,-4.50",
    "01/05/2026,Mystery charge,-20.00",
  ].join("\n");
  const options = {
    csv, bankAccount: "1000", fallbackAccount: "6900", dateFormat: "us" as const,
    rules: [{ contains: "stripe", account: "4000" }, { contains: "adobe", account: "6100" }, { contains: "coffee", account: "6900" }],
  };
  const first = ledger.importBankCsv(options);
  assert.deepEqual([first.imported, first.skipped, first.uncategorised], [5, 0, 1]);
  assert.equal(ledger.balances("2026-01-31").find((b) => b.code === "1000")?.balance, 150000 - 5499 - 450 - 450 - 2000);

  // The next export overlaps the last one: only the new row is added.
  const second = ledger.importBankCsv({ ...options, csv: `${csv}\n01/06/2026,STRIPE PAYOUT,200.00` });
  assert.deepEqual([second.imported, second.skipped], [1, 5]);
  assert.equal(ledger.incomeStatement("2026-01-01", "2026-01-31").totalIncome, 170000);

  assert.throws(() => ledger.importBankCsv({ ...options, csv: "Date,Description,Amount\nyesterday,x,1" }), ValidationError);
  assert.throws(() => ledger.importBankCsv({ ...options, csv: "When,What\n1,2" }), /needs Date, Description and Amount/);
});

test("archived accounts keep their history but take no new entries", () => {
  const ledger = books();
  ledger.post({ date: "2026-01-05", memo: "Fee", lines: [{ account: "6200", debit: 300 }, { account: "1000", credit: 300 }] });
  ledger.archiveAccount("6200");
  assert.throws(() => ledger.post({ date: "2026-01-06", memo: "Fee", lines: [{ account: "6200", debit: 300 }, { account: "1000", credit: 300 }] }), /archived/);
  assert.equal(ledger.balances("2026-01-31").find((b) => b.code === "6200")?.balance, 300);
});
