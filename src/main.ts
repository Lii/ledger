import { Ledger } from "./ledger";
import { createApp } from "./server";

const port = Number(process.env.PORT ?? 3300);
const ledger = new Ledger(process.env.DATABASE_PATH ?? "ledger.db");
if (ledger.accounts().length === 0) ledger.seedStarterAccounts();

createApp(ledger).listen(port, () => {
  console.log(`ledger is running at http://localhost:${port}`);
});
