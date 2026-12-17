# ledger

[![CI](https://github.com/Lii/ledger/actions/workflows/ci.yml/badge.svg)](https://github.com/Lii/ledger/actions/workflows/ci.yml)

Double-entry bookkeeping for a small business: a chart of accounts, a journal that refuses to go out of balance, reversals instead of edits, period locks, the three reports an accountant asks for, and a bank CSV import that never counts a transaction twice. TypeScript on Node's built-in SQLite, with no runtime dependencies.

```sh
curl -X POST localhost:3300/entries -d '{
  "date": "2026-01-10", "memo": "Website build for Northwind",
  "lines": [{ "account": "1100", "debit": "4,800.00" }, { "account": "4000", "credit": "4,800.00" }]
}'

curl "localhost:3300/reports/income-statement?from=2026-01-01&to=2026-01-31"
# { "totalIncome": 480000, "totalExpenses": 189900, "netIncome": 290100, ... }
```

## What it does

- **Journal entries** with any number of lines. Debits must equal credits, every line is a debit or a credit but never both, and every account must exist and be open.
- **Reversals, not edits.** Posted entries are permanent. A mistake is fixed by posting its mirror image, which keeps both on record and links them.
- **Period locks.** Close the books through a date and nothing can be posted into that period again, including reversals, which go in the open period instead.
- **Reports.** Trial balance, income statement for any range, balance sheet as of any date, and a running-balance statement for any account.
- **Bank import.** Paste a bank's CSV export, give it a few rules ("stripe" goes to Sales, "adobe" to Software) and it posts one entry per transaction. Importing an overlapping export again only adds the new rows.
- **Idempotent posting.** Send an `idempotencyKey` and a retried request returns the first entry instead of creating a duplicate.

## How correctness is enforced

Bookkeeping software is only useful if its numbers can be trusted, so the rules are enforced in layers rather than in one place:

- **Money is integer cents.** Amounts arrive as decimal strings (`"4,800.00"`, `"(80.00)"`) and are parsed straight to integers; no float ever touches a balance.
- **Balance is checked before anything is written,** inside a `BEGIN IMMEDIATE` transaction, so a rejected entry leaves nothing behind.
- **The database refuses to rewrite history.** Triggers abort any `UPDATE` or `DELETE` on posted lines and entries, so even a bug, or someone with a SQL prompt, cannot quietly change the books.
- **The accounting equation is tested, not assumed.** A seeded property test posts 300 random balanced entries across every account type and checks that the trial balance balances and that assets equal liabilities plus equity at several dates.
- **Duplicate detection is exact.** Each imported row is fingerprinted from its account, date, amount and description, plus how many identical rows came before it in the file, so two genuine $4.50 coffees on the same day both count, and re-importing them does not.

## API

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` `POST` | `/accounts` | List or create accounts |
| `POST` | `/accounts/:code/archive` | Close an account to new entries, keeping its history |
| `GET` | `/accounts/:code/statement?from&to` | Opening balance, lines and running balance |
| `GET` `POST` | `/entries` | List (filter by `from`, `to`, `account`) or post an entry |
| `GET` | `/entries/:id` | One entry |
| `POST` | `/entries/:id/reverse` | Post its reversal, optionally on another `date` |
| `POST` | `/lock` | Lock the books through `date` |
| `GET` | `/reports/trial-balance?asOf` | Debit and credit totals by account |
| `GET` | `/reports/income-statement?from&to` | Income, expenses and net income |
| `GET` | `/reports/balance-sheet?asOf` | Assets, liabilities, equity and earnings to date |
| `POST` | `/import` | `{ csv, bankAccount, rules, fallbackAccount, dateFormat }` |

Amounts go in as decimal strings and come back as integer cents. The import reads `Date`, `Description` and `Amount` columns (common variants like `Posted Date` or `Payee` work too) in ISO, US or European date formats.

## Run it

```sh
npm install
npm start     # http://localhost:3300, a starter chart of accounts on first run
npm test
```

`DATABASE_PATH` sets where the SQLite file lives (default `ledger.db`).

## Layout

```
src/money.ts    parsing and formatting amounts and dates
src/csv.ts      an RFC 4180 CSV parser
src/ledger.ts   accounts, entries, reversals, locks, reports and import
src/server.ts   the HTTP API
test/           rules, reports, a property test of the books, import, and the API end to end
```

## Limits

One currency, one business per database, and no year-end close: earnings to date are shown on the balance sheet rather than moved into retained earnings. There is no login, so run it on your own machine or behind your own access control.
