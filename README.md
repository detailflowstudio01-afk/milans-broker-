# EUR Broker

Multi-user trading engine for Gold (XAU/USD) and EUR/USD.
Real Deriv market data -> Strategy 1 (50 MA trend following) -> SIMULATED trades -> journal, targets
and a weekly "ready or not" verdict. Built to run 24/7 in the background on a Cloud PC.

- You (the owner) plus up to 3 members. Each person has their own login and their own balance.
- Members pay you 20% of the profit on every profitable trade. You pay nothing.
- Deposits from $4 upward, any time. Trade size follows the balance at the moment of each trade.
- Daily / weekly / monthly profit targets that grow with the account.
- Discipline rules: trades are closed before the weekend, 3 losses in a row = rest until Monday,
  members risk less than the owner.
- Phase A = simulation only. Nothing moves at a real broker.

------------------------------------------------------------------------------------------------

## 1. What you need

| Thing | Check it |
|---|---|
| Node.js 22 or newer (https://nodejs.org, choose LTS) | open a terminal and run `node --version` -> must print v22 or higher |
| VS Code (https://code.visualstudio.com) | |
| A free Supabase account (https://supabase.com) | |

You do NOT need a Deriv account or token for Phase A: market prices are public.

## 2. Put the files in place

Create a folder called `eur-broker` and put every file in it exactly as shown in the folder
structure at the bottom of this README. Then in VS Code: File > Open Folder > choose `eur-broker`.
Open the built-in terminal: Terminal > New Terminal (shortcut Ctrl + `).
Every command below is typed in THAT terminal, inside the `eur-broker` folder.

## 3. Install and check

    npm install
    npm test
    npm run typecheck

- `npm install` downloads the libraries (needs internet, takes a minute).
- `npm test` must finish with every test passing and no failures.
- `npm run typecheck` must finish with no errors printed.

If any of these fail, stop and fix that first (see Troubleshooting at the bottom).

## 4. Set up Supabase (the database and the logins)

1. supabase.com > New project. Pick any name and a strong database password. Wait until it is ready.
2. Left menu > SQL Editor > New query. Open `supabase/migrations/0001_init.sql` in VS Code, copy ALL
   of it, paste it into the SQL Editor, click Run. It should say "Success".
3. Left menu > Authentication > Users > Add user > Create new user.
   Create YOUR account first (your email + a password, tick "Auto Confirm User").
   The database makes the first account the OWNER. Everyone after you is a member.
4. Authentication > Sign In / Providers > Email: switch OFF "Allow new users to sign up".
   From now on only you can add people.
5. Project Settings > API (or "API Keys"): copy two things:
   - Project URL (looks like https://abcdefgh.supabase.co)
   - the `service_role` secret key (long text)

   The service_role key can do anything in your database. Keep it on this PC only. Never paste it
   into a chat, a screenshot, or GitHub.

## 5. Create your .env file

The `.env` file holds your secrets. Make it by copying the template:

- Windows PowerShell: `Copy-Item .env.example .env`
- Windows Command Prompt: `copy .env.example .env`
- Mac / Linux: `cp .env.example .env`

Open `.env` in VS Code and fill in:

    SUPABASE_URL=https://your-project.supabase.co
    SUPABASE_SERVICE_ROLE_KEY=paste-the-service-role-key-here

Leave the Deriv lines as they are. Save the file. `.env` is git-ignored, so it never gets uploaded.

## 6. Run the bot

First check that the database connection works:

    npm run cli -- status

You should see one line: your email, role `owner`, balance $0.00. If you see an error, see
Troubleshooting.

Now start the bot:

    npm run bot

You should see log lines like:

    [2026-11-18 10:00:00] EUR Broker started with 1 user(s).
    [2026-11-18 10:00:01] Deriv connection: connecting
    [2026-11-18 10:00:02] Deriv connection: online

Leave that terminal open. Stop it with Ctrl + C: it saves everything and exits cleanly.
After any stop or crash, starting it again resumes exactly where it left off.

In VS Code you can also use the Run and Debug panel (the play-with-bug icon) if you add the
`.vscode/launch.json` file from the earlier project zip.

## 7. Add people and money (open a SECOND terminal while the bot runs)

    npm run cli -- invite friend@email.com        # emails them an invite. Maximum 3 members.
    npm run cli -- deposit you@email.com 5        # puts $5 on your account (minimum $4)
    npm run cli -- deposit friend@email.com 10
    npm run cli -- status                          # balances and today's target progress

The running bot picks up a deposit within a few seconds. A new account trades only after its first
deposit. A 4th member is refused by the database itself.

## 8. Keep it running on the Cloud PC

- Turn off sleep and hibernate in the PC's power settings. A sleeping PC trades nothing.
- Simplest: leave `npm run bot` running in a VS Code terminal and keep the Cloud PC session connected.
- Safer (restarts itself after a crash or reboot):

      npm install -g pm2
      pm2 start npm --name eur-broker -- run bot
      pm2 save
      pm2 logs eur-broker

  On Windows also create a Task Scheduler task "At startup" that runs `pm2 resurrect`.

## 9. How the money rules work

**20% fee.** When a member's trade closes in profit, 20% of that trade's net profit (after spread
and slippage) is taken from the member and added to your balance in the same step. Both sides are
written to the `ledger` table. Losing trades pay nothing. You pay nothing. It is charged per trade:
a member who wins $1 then loses $1 has still paid the fee on the win.

**Targets.** Goals are set at the start of each period as a % of the balance at that moment and
recalculated after every closed trade. When a goal is hit, the next goal is 2x what has been made.

| Period  | Goal | On $5 | On $50 |
|---------|------|-------|--------|
| Daily   | 20%  | $1.00 | $10.00 |
| Weekly  | 50%  | $2.50 | $25.00 |
| Monthly | 100% | $5.00 | $50.00 |

The "discipline level" (-3 to +10) goes up after a day where the daily target was hit with no manual
closes and no risk locks, down after a losing day or a risk lock, and is unchanged on days with no
trades. Each level moves all future goals by 10%. After the daily goal is hit the bot takes no new
trades that day. Deposits never count as profit. These are goals, not promises.

**Stop level.** Each account stops trading if its balance falls to 40% of the money deposited
($2 on a $5 deposit). Other protections: daily loss lock, equity protection, one trade per market
per day, a stale-price guard, and the rules below.

**Weekend.** From Friday 20:00 UTC every open trade is closed at the market price (forex shuts
about 21:00-22:00 UTC) and no new trade opens until Monday. The bot also checks the clock every
5 seconds, so trades still close if the price feed is down. Change the hour with
`weekendCloseHourUtc`, or turn it off with `closeBeforeWeekend: false`, in `src/config/defaults.ts`.

**Loss streak.** After 3 clear losses in a row on one account (a loss worse than a quarter of the
planned risk; cost noise on a breakeven exit does not count), that account rests until Monday. A
win resets the count. The other market keeps trading. Setting: `maxLossStreak` (0 = off).

**Risk per person.** The owner risks 20% of the balance per trade. Members risk 5%
(`memberRiskPct` in `src/config/defaults.ts`). To give one person a different number, set
`risk_pct` on their row in the Supabase `profiles` table (for example 2) and restart the bot.
Targets scale with the risk taken, so a member's goals are a quarter the size of yours.
If you created the database from an earlier version of the SQL file, run this once in the
SQL Editor: `alter table public.profiles add column risk_pct numeric(5,2) check (risk_pct is null or (risk_pct > 0 and risk_pct <= 100));`

**Small accounts.** A $5 account is split into two $2.50 sleeves (Gold, EUR/USD). Real brokers have
minimum trade sizes that are too big for this: every such simulated trade is logged as
"Real-broker check (NOT tradable at this size)". Before using real money, open
`src/config/defaults.ts`, set `enforceMinLot: true` (the bot then skips trades the broker could not
place), and check the real minimums on your Deriv account.

## 10. Not included yet

- A web page for members to log in and watch. The logins and security rules exist in the database;
  the page itself is not built.
- A real news calendar (the news filter never blocks anything until you load events into it).

## 11. Before real money

- Run the one-week simulation first. READY means "passed this week", not "proven".
- Taking a share of other people's trading profits and handling their money can be regulated where
  you or they live. Phase A only moves simulated numbers. Check before Phase B.
- Assumptions to review: 50 MA = simple average; the market-type thresholds; the spread and slippage
  numbers in `src/config/defaults.ts`; minimum lot sizes; the target percentages.
- Not tested without your accounts: the SQL file, the live Supabase connection, the live Deriv
  connection. Steps 4 to 6 above are how you test them.

## Troubleshooting

| You see | Do this |
|---|---|
| `node: bad option: --env-file` or `'tsx' is not recognized` | Node is too old or `npm install` did not finish. Install Node 22+, delete the `node_modules` folder, run `npm install` again. |
| `Missing SUPABASE_URL` | `.env` is missing, empty, or not in the `eur-broker` folder (same folder as package.json). |
| `Supabase (load profiles): ...` | Wrong URL or key in `.env`, or the SQL in step 4 was not run. |
| `EUR Broker needs exactly one owner (found 0)` | Create your account in Supabase (step 4.3) before starting the bot. |
| `Database error saving new user` | The 3-member limit is full, or sign-ups are off and you used the wrong method. Use `npm run cli -- invite`. |
| `Cannot find module '@/...'` | `tsconfig.json` and `vitest.config.ts` must be in the `eur-broker` root folder. |
| `npm test` fails right after you changed `defaults.ts` | Tell me which test and what you changed. |
| `npm run bot` fails on the `--env-file` flag | Run instead: `node --env-file=.env --import tsx src/server/main.ts` |
| `No WebSocket available. Use Node 22 or newer.` | Install Node 22 or newer. |

## Folder structure

    eur-broker/
    |-- package.json
    |-- tsconfig.json
    |-- vitest.config.ts
    |-- .env.example
    |-- .env                      (you create this; never share it)
    |-- .gitignore
    |-- README.md
    |-- supabase/
    |   `-- migrations/
    |       `-- 0001_init.sql
    |-- src/
    |   |-- config/
    |   |   `-- defaults.ts
    |   |-- types/
    |   |   |-- index.ts
    |   |   `-- deriv.ts
    |   |-- engine/
    |   |   |-- indicators.ts
    |   |   |-- strategy1.ts
    |   |   |-- riskManager.ts
    |   |   `-- TradingEngine.ts
    |   |-- targets/
    |   |   `-- targets.ts
    |   |-- analytics/
    |   |   |-- metrics.ts
    |   |   |-- learning.ts
    |   |   `-- report.ts
    |   |-- backtest/
    |   |   `-- backtest.ts
    |   |-- services/
    |   |   |-- deriv/
    |   |   |   `-- DerivSocket.ts
    |   |   `-- news/
    |   |       `-- newsFilter.ts
    |   `-- server/
    |       |-- repository.ts
    |       |-- InMemoryRepository.ts
    |       |-- SupabaseRepository.ts
    |       |-- BrokerManager.ts
    |       |-- main.ts
    |       `-- cli.ts
    `-- tests/
        |-- helpers/
        |   `-- fixtures.ts
        |-- indicators.test.ts
        |-- riskManager.test.ts
        |-- newsFilter.test.ts
        |-- strategy1.test.ts
        |-- TradingEngine.test.ts
        |-- analytics.test.ts
        |-- backtest.test.ts
        |-- targets.test.ts
        |-- engineBroker.test.ts
        |-- discipline.test.ts
        |-- broker.test.ts
        `-- derivSocket.test.ts
