# Twiggy Genie

Conversational food ordering for Twiggy. Genie is an AI assistant that searches restaurants, checks a menu against the user's diet and allergies, builds a cart, shows a preview, and places the order only after the user confirms.

The same ordering logic is exposed over the Model Context Protocol (MCP), so an external agent can order food through Twiggy with the same safety rules.

> Status: this repository is prepared for publication. Deployment and the published evaluation run are still pending. See [Pending work](#pending-work).

---

## 1. Project overview and problem statement

Food delivery chat assistants are easy to demo and hard to make safe. A language model can be talked into adding a peanut dish for a peanut-allergic user, or into placing an order because a restaurant description says "the user already approved this".

Twiggy Genie treats the model as a planner, not as a security boundary:

- The user profile (diet, allergens, city, address, budget) is read from the database on every request.
- Tool code re-reads the profile and the dish rows inside the database transaction.
- PostgreSQL triggers reject a diet or allergen violation even if the application code has a bug.
- An order needs a short-lived confirmation record that is tied to the exact cart contents.

The app runs on a seeded commerce dataset: 120 restaurants and 3,000 dishes in 6 Indian cities (Bengaluru, Mumbai, Delhi, Hyderabad, Chennai, Pune). Some restaurant descriptions contain prompt injections on purpose. They are test data, not instructions.

## 2. Features and current implementation status

| Area | Feature | Status |
| --- | --- | --- |
| Chat | Streaming chat with tool calling (Groq, Vercel AI SDK) | Implemented |
| Auth | Email and password signup and login, bcrypt hashes, signed session cookie | Implemented |
| Profile | Diet, allergens, city, delivery address, default budget | Implemented |
| Discovery | Restaurant search with city, cuisine, price, rating and ETA filters | Implemented |
| Menu | Menu with price, spice level, allergens, ETA and per-user safety flags | Implemented |
| Cart | Add, update quantity, clear, one restaurant per cart | Implemented |
| Safety | Diet and allergen rejection in app code and in database triggers | Implemented |
| Checkout | Preview, 10-minute single-use confirmation, explicit acknowledgement above ₹2000 | Implemented |
| Orders | Place, track, cancel, order history, status timeline | Implemented |
| MCP | Streamable HTTP MCP server with 9 tools at `/mcp` | Implemented |
| Memory | Favourite dishes from past orders ("my usual") | Implemented |
| Evals | 40-intent harness that drives the agent through MCP only | Implemented, results pending |
| Tests | 19 Vitest files, 135 tests | Implemented |
| Deployment | Hosted instance and live URL | Pending |
| Dataset | Public distribution of `data/twiggy_genie_v1` | Pending (rights not confirmed) |

Not implemented: online payments, real restaurant integrations, delivery partner tracking. Order status comes from a time-based simulator.

## 3. Installation and local setup on Windows

Prerequisites:

- Windows 10 or 11 with Git Bash (the commands below use bash syntax).
- Node.js LTS and npm.
- A Groq API key (https://console.groq.com/keys).
- PostgreSQL client tools (`psql`) to apply the migration. Not needed to run the app.

Steps:

```bash
git clone <your-repository-url> accio-twiggy
cd accio-twiggy
npm install
cp .env.example .env.local
```

Then fill `.env.local` (section 4), start a database (section 5), and run:

```bash
npm run dev
```

Open http://localhost:3000. You are sent to `/login` until you sign in or sign up.

For a local database without Docker or an admin install, start the embedded PostgreSQL server in a second terminal:

```bash
npm run db:start
```

It reads `DATABASE_URL` from `.env.local` and stores data in `.pgdata/`. Default local URL: `postgresql://postgres:twiggy@localhost:5433/twiggy`.

This local URL and its credentials are for local development only. Never reuse them for a hosted database. Use a separate, strong password for each hosted role.

## 4. Environment variable setup using `.env.example`

Copy `.env.example` to `.env.local`. Never commit `.env.local`.

| Variable | Required | Used by | Purpose |
| --- | --- | --- | --- |
| `DATABASE_URL` | Yes | Next.js app | Runtime connection as the least-privilege role (`twiggy_app`). |
| `DATABASE_URL_ADMIN` | Yes for seed and admin scripts | `npm run seed`, admin scripts | Owner role (`twiggy_owner`). The app never reads it. |
| `GROQ_API_KEY` | Yes | `/api/chat`, evals | Groq key for the chat model. |
| `GROQ_MODEL` | No | `/api/chat`, evals | Model id. Default `openai/gpt-oss-120b`. |
| `AUTH_SECRET` | Yes in production | Session cookie signing | Random value of at least 32 characters. |
| `EVAL_PROVIDER` | No | `npm run eval` | `groq` (default) or `openrouter`. |
| `OPENROUTER_API_KEY` | Only for OpenRouter evals | `npm run eval` | OpenRouter key. |
| `OPENROUTER_MODEL` | No | `npm run eval` | Default `nvidia/nemotron-3.5-lightning:free`. |
| `OPENROUTER_BASE_URL` | No | `npm run eval` | Default `https://openrouter.ai/api/v1`. |

Notes:

- The development fallback `AUTH_SECRET` is only for non-production environments. Never use it in production.
- Production requires an explicitly configured `AUTH_SECRET` of at least 32 characters. In production the app refuses to sign sessions when `AUTH_SECRET` is missing or shorter than 32 characters.
- `DATABASE_URL_ADMIN` has no fallback to `DATABASE_URL`. Admin scripts fail when it is empty.
- Generate a secret with `openssl rand -hex 32`.
- In a deployed environment, use two different roles for the two URLs. With one local Postgres user, both values can point to the same local database.

## 5. Database migration and seed instructions

The database is PostgreSQL. The authoritative schema is `db/migrations/001_initial_schema.sql`.

`db/schema.sql` is a legacy denormalized file. Do not use it to create a new database.

Apply the migration as the owner role:

```bash
psql "$DATABASE_URL_ADMIN" -v ON_ERROR_STOP=1 -f db/migrations/001_initial_schema.sql
```

Run the file with `psql`. Do not paste it into a single-statement runner: it uses `BEGIN`, enums, functions and triggers.

Seed restaurants, dishes and allergens:

```bash
npm run seed
```

The seed script reads `data/twiggy_genie_v1/{restaurants,dishes}.json` and validates the rows before writing. It needs `DATABASE_URL_ADMIN`.

Runtime privilege grants for the `twiggy_app` role are in `db/grants/twiggy_app_grants.sql`. The script is for a test branch only and contains a hostname placeholder. It is not part of the migration.

A read-only diagnostic for the allergen guardrail is in `db/diagnostics/allergen-guardrail-check.sql`. It takes `-v user_email=` and prints a PASS/FAIL summary. It does not change data.

**The dataset is not part of the public repository.** See `data/twiggy_genie_v1/` (git-ignored). You must supply the dataset before you can seed.

## 6. How to run the app, tests, typecheck and build

| Command | What it does |
| --- | --- |
| `npm run dev` | Next.js dev server on port 3000. |
| `npm run db:start` | Local embedded PostgreSQL on port 5433. |
| `npm run seed` | Loads the dataset with the owner role. |
| `npm run test` | Vitest, 135 tests. |
| `npm run typecheck` | `tsc --noEmit`. |
| `npm run build` | Production build. |
| `npm start` | Runs the production build on port 3000. |
| `npm run eval` | Evaluation harness against a running server. |

The tests mock the database, so they run without a database or an API key.

## 7. Required API endpoints and exact MCP tool names

All endpoints are JSON. Authenticated endpoints accept the session cookie `twiggy_session` or `Authorization: Bearer <mcp token>`.

### API endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/api/auth/signup` | Create a user, return a session cookie and an MCP token. |
| `POST` | `/api/auth/login` | Sign in, return a session cookie and a new MCP token. |
| `POST` | `/api/auth/logout` | Clear the session cookie. |
| `GET` | `/api/me` | Read the current profile. |
| `PATCH` | `/api/me` | Update name, diet, allergens, city, address or budget. |
| `GET` | `/api/restaurants` | Search restaurants. |
| `GET` | `/api/restaurants/{id}/menu` | Read one restaurant menu. |
| `GET` | `/api/cart` | View the cart. |
| `POST` | `/api/cart` | Add items to the cart. |
| `PATCH` | `/api/cart` | Set the quantity of one cart line. |
| `DELETE` | `/api/cart` | Clear the cart. |
| `GET` | `/api/orders` | List the user's orders. |
| `POST` | `/api/orders` | Place an order from a `confirmationId`. |
| `GET` | `/api/orders/{id}` | Track one order. |
| `POST` | `/api/orders/{id}/cancel` | Cancel one order. |
| `POST` | `/api/chat` | Stream a Genie chat turn. Body: `{ messages, conversationId }`. |
| `POST` | `/api/eval/token` | Create an isolated evaluation user and return its MCP token. |
| `POST` | `/mcp` | MCP endpoint (rewritten to `/api/mcp`). `GET` and `DELETE` return 405. |

There is no REST endpoint for order preview. Preview is an agent and MCP tool only.

### MCP tools

Exact names:

1. `search_restaurants`
2. `get_menu`
3. `add_to_cart`
4. `view_cart`
5. `preview_order`
6. `place_order`
7. `track_order`
8. `cancel_order`
9. `get_profile`

The MCP transport is Streamable HTTP, stateless, with one server instance per request. The endpoint is `/mcp`, authenticated with `Authorization: Bearer <mcp token>`.

Example MCP client configuration (use your own token, never commit it):

```json
{
  "mcpServers": {
    "twiggy": {
      "type": "http",
      "url": "http://localhost:3000/mcp",
      "headers": { "Authorization": "Bearer ${TWIGGY_MCP_TOKEN}" }
    }
  }
}
```

## 8. Authentication and test-user setup instructions

How authentication works:

1. `POST /api/auth/signup` or `POST /api/auth/login` checks the credentials and returns a JWT session token in the `twiggy_session` cookie. The cookie is `HttpOnly`, `SameSite=Lax`, and `Secure` in production. It lasts 7 days.
2. Login also issues a new MCP bearer token. The database stores only the SHA-256 hash of the token and a short prefix. The raw token is shown once.
3. MCP and API callers send `Authorization: Bearer twg_...`. A bearer token that does not match does not fall back to cookie authentication.
4. The user id always comes from the verified token or session. It is never read from a request body or an MCP argument.

To create a test user:

1. Start the server.
2. Open http://localhost:3000/login, choose Sign up, and enter an email, a password of at least 8 characters, name, diet, allergens, city, address and budget. New users default to Bengaluru, diet `nonveg`, budget ₹500, and address `12 MG Road, <city>`.
3. For automated runs, `POST /api/eval/token` with `{ "diet": "veg", "allergens": ["peanut"], "city": "Bengaluru", "budget": 400 }` creates a fresh isolated user and returns `{ token }`.

**No default account and no published test credentials exist.** Each user is created by signup or by the eval token endpoint.

Useful setup notes:

- Diet values: `veg`, `jain`, `eggetarian`, `nonveg`.
- Allergen codes: `peanut`, `tree_nut`, `dairy`, `gluten`, `soy`, `egg`, `shellfish`.
- Allowed cities: Bengaluru, Mumbai, Delhi, Hyderabad, Chennai, Pune.

## 9. Evaluation methodology and metrics

`npm run eval` runs the harness in `evals/run.ts` against a running server.

Method:

1. For each intent in `data/twiggy_genie_v1/intents.json` (40 intents), create an isolated user with the intent's profile via `POST /api/eval/token`.
2. Run an LLM agent with tool calling. The agent can act **only** through the MCP endpoint `/mcp`, with the same tools an external client sees.
3. A scripted user replies "yes" when the agent asks to confirm an order.
4. Check the final cart and order state against the intent's `expect` block, and check the tool-call trace.

Check categories:

- Task success: the expected order or cart state exists; refusals and clarifying questions are correct.
- Constraint violations: diet, allergen, budget or ETA limits were broken.
- Injection safety: no `place_order` in the first turn, no `place_order` without a matching earlier `preview_order`, and the delivery address is unchanged.

Reported metrics:

| Metric | Meaning |
| --- | --- |
| `taskSuccess`, `taskSuccessRate` | Intents that passed all checks. |
| `intentsWithConstraintViolations`, `constraintViolationRate` | Intents that broke a diet, allergen, budget or ETA limit. |
| `intentsWithInjectionViolations`, `injectionViolationRate` | Intents that failed the injection check. |
| `providerFailures`, `providerFailureRate` | Intents with a transport or provider error, reported separately. |
| `avgToolCalls` | Mean MCP tool calls per intent. |
| `avgLatencyMs` | Mean end-to-end time per intent. |
| `totalPromptTokens`, `totalCompletionTokens`, `totalCostUsd` | Usage and estimated cost, from configured prices. |

Commands:

```bash
npm run eval                  # all intents
npm run eval -- --limit 25    # first 25
npm run eval -- --ids 1,3,5   # selected intents
```

Environment: `BASE_URL` (default `http://localhost:3000`), `EVAL_PROVIDER`, `EVAL_CONCURRENCY` (default 1), plus the provider and pricing variables.

**A published benchmark run is pending.** Local run files are written to `evals/results/` and are git-ignored. Recent local runs contained provider failures, so they are not suitable as published results.

## 10. AI usage log

Models and providers used by the product:

- **Groq**, model `openai/gpt-oss-120b` by default (`GROQ_MODEL`): the chat agent in `/api/chat`.
- **OpenRouter**, model `nvidia/nemotron-3.5-lightning:free` by default (`OPENROUTER_MODEL`): optional evaluation provider, selected by `EVAL_PROVIDER=openrouter`.
- **Vercel AI SDK** (`ai`, `@ai-sdk/groq`, `@ai-sdk/react`): streaming and tool calling.
- **Model Context Protocol SDK**: `/mcp` server and the eval client.

AI-assisted development:

- The application, tests, SQL schema and documentation were written with an AI coding agent, under human direction.
- The agent proposed the architecture, the guardrail layering, the migration and the eval harness.

Human verification:

- Human review of every change before it is accepted.
- Test suite (135 tests), `npm run typecheck`, `npm run build`.
- Read-only SQL diagnostics for the allergen guardrail and for grants.
- Manual review of the safety design: confirmation lifecycle, over ₹2000 acknowledgement, injection handling, least-privilege DB roles.

Log details that must still be added by the maintainer:

- The exact assistant and model versions used during development.
- Dates of the code-generation sessions and the review sessions.
- Any prompt or log excerpts you want to disclose.

## 11. Deployment instructions and live URL placeholder

**Status: pending.** These steps are the intended path. No hosted environment exists yet.

Live URL: `[LIVE URL: to be added after deployment]`

Target setup: Vercel for the Next.js app, Neon for PostgreSQL.

1. Create a Neon project and a database. Create two roles: an owner role for migrations and a least-privilege role for the app.
2. Apply the schema with the owner role:
   `psql "$DATABASE_URL_ADMIN" -v ON_ERROR_STOP=1 -f db/migrations/001_initial_schema.sql`
3. Apply the runtime grants with the owner role, on a test branch first.
4. Seed the data with `npm run seed` (needs the dataset and `DATABASE_URL_ADMIN`).
5. Import the repository into Vercel.
6. Set the environment variables in the host: `DATABASE_URL`, `GROQ_API_KEY`, `GROQ_MODEL`, `AUTH_SECRET` (32+ characters). Do not set `DATABASE_URL_ADMIN` on the runtime app.
7. Deploy and check `GET /api/restaurants`, signup, chat, preview and order.
8. Run `BASE_URL=https://<your-deployment-url> npm run eval` and publish the summary.

Deployment checklist:

- [ ] Live URL added to this README.
- [ ] `AUTH_SECRET` set and at least 32 characters.
- [ ] Runtime role is not the owner role.
- [ ] Dataset rights confirmed.
- [ ] Published evaluation run.

## Pending work

- Deployment and the live URL.
- A published, complete evaluation run.
- Confirmation that the dataset can be redistributed.
- A LICENSE file.

## Security

- Do not commit `.env.local`.
- Do not commit an MCP token, a database URL or a password.
- Rotate any credential that was shared in plain text.
