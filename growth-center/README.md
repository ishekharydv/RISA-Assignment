# CampusFest Growth Command Center

The CampusFest 2025 Growth Command Center is a web app with three parts:

- **Analytics dashboard:** shows how each campaign is performing.
- **Execution board:** turns findings into tasks with owners, priorities and checklists.
- **Growth analyst chatbot:** answers questions using the same numbers as the dashboard.

Every number comes from a local SQLite database built from `data/source/Attendee Dataset.xlsx`.

## Requirements

- **Node.js 22.5 or newer.** The app uses Node's built-in `node:sqlite`, so it needs no separate database server.
- npm, which comes with Node.js.

## Quick start

```bash
cd growth-center
npm install
npm start
```

Open <http://localhost:3000>.

On first run, the server imports the Excel workbook into `data/app.db` automatically.

## Configuration (optional)

Copy `.env.example` to `.env` and fill in the values you need:

| Variable | Purpose | Default |
|---|---|---|
| `GEMINI_API_KEY` | Turns on Gemini for open-ended chat questions. Without it, the built-in analyst still works. | *(empty)* |
| `GEMINI_MODEL` | Main Gemini model | `gemini-3.8-flash` |
| `GEMINI_FALLBACK_MODELS` | Models to try, in order, when the main model is overloaded | `gemini-3.5-flash-lite,gemini-flash-lite-latest` |
| `PORT` | HTTP port | `3000` |
| `HOST` | Address the server binds to | `127.0.0.1` |
| `ALLOWED_HOSTS` | Extra `Host` header values to accept, comma-separated. Set this when deploying. | *(none)* |
| `DB_PATH` | Location of the SQLite file | `data/app.db` |
| `SOURCE_XLSX` | Source workbook to import | `data/source/Attendee Dataset.xlsx` |

> Never commit or share `.env`. It holds your API key.

## npm scripts

| Command | What it does |
|---|---|
| `npm start` | Starts the server |
| `npm run import` | Imports the workbook again and keeps your tasks, owners and campaign edits |
| `npm run reset` | Factory reset: imports again and wipes workspace data |
| `npm test` | End-to-end smoke test on a throwaway copy of the database |

## App sections

- **Overview:** headline KPIs and trends, as of any date you choose.
- **Campaigns:** campaign performance, spend, budgets and manual marketing entries.
- **Diagnose:** where each campaign is losing people in the funnel.
- **Recommendations:** ranked strategies, each with:
  - evidence
  - the calculation behind it
  - expected impact, budget and timeline
  - a SCALE, FIX or CUT verdict
  - one-click draft tasks
- **What-if simulator:** move budget between campaigns and see the projected effect, with diminishing returns.
- **Execution board:** tasks with owners, priorities, statuses and checklist items.
- **Activity & data:** audit log and data re-import.
- **Growth analyst (chat):** questions in plain language, such as "Which campaign has the best cost per visitor?" or "Create a task to fix referrals". Before any change is written, the analyst proposes it and waits for you to confirm.

## How the numbers are computed

All counting rules live in `src/metrics.js` and follow the dataset's "Read me" sheet:

- A selected date means the **end of that day in IST**. Nothing after it is used.
- Registration status is the **latest version** at or before that cutoff.
- Only **external** people count toward targets. Internal, staff and test records are excluded.
- A **visitor** is a distinct external person who was **admitted** and **verified**.
- **Spend** is net posted INR, with credits counted as negative.
- **Attribution** goes to the first-touch campaign. Walk-ins have no campaign.

## How the chatbot answers

The chatbot is built in `src/analyst.js`, `src/nlu.js` and `src/llm.js`.

1. **Language understanding** (`nlu.js`) picks out campaigns, owners, metrics, dates and amounts from the question, then scores the likely intent.
2. **Deterministic tools** answer from `metrics.compute()`, `windowStats()`, `whatIf()` and `recommendations()`. This makes every number reproducible.
3. **Gemini fallback (optional)** is used only when no intent matches and `GEMINI_API_KEY` is set. It receives a compact JSON summary of the data and must answer only from that summary.
4. **Writes need confirmation.** Creating or updating a task is first shown as a proposal and runs only after you confirm.

## Project structure

```text
growth-center/
├── server.js              HTTP server, REST API, security guards, static files
├── package.json
├── .env.example           Template for .env
├── data/
│   ├── app.db             SQLite database (generated)
│   └── source/            Source Excel workbook
├── public/                Front end (index.html, app.js, styles.css)
├── scripts/
│   └── smoke-test.js      End-to-end test
└── src/
    ├── db.js              SQLite connection and schema
    ├── etl.js             Workbook import (ETL)
    ├── metrics.js         Metrics engine (single source of truth)
    ├── recommend.js       Recommendation engine
    ├── workspace.js       Campaigns, owners, tasks, entries
    ├── analyst.js         Chatbot orchestration
    ├── nlu.js             Intent and entity extraction
    └── llm.js             Optional Gemini integration
```

## Main API endpoints

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/health` | Server status |
| GET | `/api/metrics?asOf=YYYY-MM-DD` | All metrics as of a date |
| GET | `/api/recommendations` | Ranked strategies |
| POST | `/api/whatif` | Budget reallocation simulation |
| GET/POST/PATCH/DELETE | `/api/campaigns[/:id]` | Campaign management |
| GET/POST/PATCH/DELETE | `/api/tasks[/:id]` | Task management |
| POST | `/api/chat` | Ask the growth analyst |
| POST | `/api/admin/reimport` | Re-import the workbook |

## Security

- **Security headers:** strict Content Security Policy, plus `nosniff` and `DENY` framing.
- **Cross-site protection:** guards against CSRF and DNS rebinding with Host, Origin and Fetch-Metadata checks, and write requests must be JSON.
- **Request limits:** request bodies are capped at 256 KB, and the chat endpoint is rate-limited per IP.
- **Input checks:** inputs are validated, and paths are checked so files outside `public/` can't be read.

## Troubleshooting

- **`node:sqlite` not found:** upgrade Node.js to 22.5 or newer.
- **Port already in use:** set a different `PORT` in `.env`.
- **Zipping the project fails:** stop the server first with Ctrl + C. While it runs, it keeps `data/app.db*` locked. Leave `node_modules` and `.env` out of the zip.

## Author

Chandra Shekhar Yadav
