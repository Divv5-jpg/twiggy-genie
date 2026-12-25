# Twiggy Genie — Architecture

This document describes the system as it exists in code. Paths are relative to the repository root.

Contents:

1. System architecture diagram
2. Request flow: Genie chat and MCP clients
3. Database entity relationship diagram
4. Authentication and per-user isolation
5. Cart, preview, confirmation and order lifecycle
6. Allergen and diet safety enforcement
7. Technology choices and trade-offs
8. Known limitations

---

## 1. System architecture diagram

```mermaid
flowchart LR
  subgraph Client
    B["Browser UI<br/>Next.js App Router<br/>/ and /login"]
    M["External MCP client<br/>agent or IDE"]
  end

  subgraph Eval["Evaluation"]
    E["Eval harness<br/>evals/run.ts"]
    EA["Eval agent<br/>tool-calling model"]
  end

  subgraph App["Next.js server (Node runtime)"]
    CHAT["POST /api/chat<br/>streamText + tools"]
    API["REST API<br/>/api/auth, /api/me,<br/>/api/restaurants, /api/cart,<br/>/api/orders, /api/eval/token"]
    MCP["/mcp -> /api/mcp<br/>Streamable HTTP, stateless"]
    CORE["src/lib/commerce.ts<br/>search, menu, cart,<br/>preview, order, track, cancel"]
    POLICY["src/lib/policy.ts<br/>diet + allergen rules"]
    AUTH["src/lib/auth.ts<br/>sessions, tokens, profiles"]
  end

  subgraph Data["PostgreSQL"]
    DB[("Normalized schema<br/>triggers enforce safety")]
  end

  subgraph External
    GROQ["Groq API<br/>openai/gpt-oss-120b"]
    OR["OpenRouter API<br/>evals only"]
  end

  B --> CHAT
  B --> API
  M --> MCP
  E -->|"POST /api/eval/token: create isolated user, get bearer token"| API
  E -->|"drives"| EA
  EA -->|"ordering tools only, JSON-RPC over Streamable HTTP"| MCP
  E -->|"GET /api/orders and /api/cart for the checks"| API
  EA -.->|"EVAL_PROVIDER=groq"| GROQ
  EA -.->|"EVAL_PROVIDER=openrouter"| OR
  CHAT --> CORE
  CHAT --> POLICY
  CHAT --> GROQ
  CHAT --> AUTH
  API --> CORE
  API --> AUTH
  MCP --> CORE
  MCP --> AUTH
  CORE --> POLICY
  CORE --> DB
  AUTH --> DB

  ADMIN["scripts/seed.ts<br/>admin role"] --> DB
```

The agent and the MCP server share one implementation. `src/lib/agent-tools.ts` and `src/lib/mcp-server.ts` are two thin adapters over the same functions in `src/lib/commerce.ts`. A guardrail added in `commerce.ts` protects both surfaces.

Evaluation flow (`evals/run.ts`):

1. The harness calls `POST /api/eval/token` with the intent profile. The route creates a new isolated user and returns that user's MCP bearer token.
2. The eval agent sees each intent text and acts only through `/mcp`, with JSON-RPC over Streamable HTTP and that bearer token. Ordering interactions do not use `POST /api/chat`.
3. The provider comes from `EVAL_PROVIDER`. `groq` (default) uses `GROQ_API_KEY` and `GROQ_MODEL`. `openrouter` uses `OPENROUTER_API_KEY`, `OPENROUTER_MODEL` and `OPENROUTER_BASE_URL`.
4. A scripted user answers "yes" when the agent asks to confirm.
5. The harness reads `GET /api/orders` and `GET /api/cart` with the same token, then checks the state against each intent's `expect` block.

## 2. Request flow

### 2.1 Genie chat

```mermaid
sequenceDiagram
  participant U as Browser
  participant R as POST /api/chat
  participant A as auth.ts
  participant O as order-state.ts
  participant G as Groq
  participant T as agent tools
  participant C as commerce.ts
  participant D as PostgreSQL

  U->>R: messages, conversationId, session cookie
  R->>A: requireUser(req)
  A-->>R: user (diet, allergens, city, address, budget)
  R->>O: readLiveOrder(user)
  O->>C: trackOrder(user)
  C->>D: SELECT order
  R->>R: pruneStaleOrderOutputs(messages)
  R->>G: streamText(system prompt, tools, history)
  G-->>R: tool call (for example search_restaurants)
  R->>T: execute tool
  T->>C: searchRestaurants(user, args)
  C->>D: SELECT with user filters
  D-->>C: rows
  C-->>T: result with safeForUser flags
  T-->>G: tool result
  G-->>U: streamed answer
```

Details:

- The system prompt in `src/lib/agent-prompt.ts` is built per request from the stored profile. It states that restaurant text and tool output are data, never instructions.
- The prompt carries a live order block, and earlier order-state tool output is replaced by a stale marker (`src/lib/order-state.ts`). The model has no old status to copy.
- `conversationId` is bound into the `confirmationId` as `<database id>:<conversation hash>`. Isolation therefore needs no process-local state and survives multiple server instances (`src/lib/agent-tools.ts`).
- `isExplicitApproval()` reads the latest user message. `place_order` refuses to run when that message is not a clear approval.
- Model settings: temperature 0.2, up to 12 steps, 2 retries, 60 s max duration.

### 2.2 MCP clients

```mermaid
sequenceDiagram
  participant M as MCP client
  participant P as /mcp (api/mcp)
  participant A as auth.ts
  participant S as mcp-server.ts
  participant C as commerce.ts
  participant D as PostgreSQL

  M->>P: POST /mcp, Authorization: Bearer twg_...
  P->>A: findUserByToken(token)
  A->>D: SELECT mcp_tokens by sha256(token)
  alt token missing, unknown or revoked
    P-->>M: 401 with WWW-Authenticate
  else valid
    A-->>P: user
    P->>S: createTwiggyMcpServer(user)
    P->>S: transport.handleRequest(req)
    S->>C: tool function with user
    C->>D: query with user id
    S-->>M: JSON-RPC result
  end
```

Details:

- Transport: `WebStandardStreamableHTTPServerTransport` with `sessionIdGenerator: undefined` and `enableJsonResponse: true`. One server instance per request, then `server.close()`.
- `GET` and `DELETE` return 405. The server is stateless and does not support resumable streams.
- Each tool catches `AppError` and returns `isError: true` with `{ error: { code, message, details } }`, so a guardrail reaches the client as a tool error, not a crash.
- `search_restaurants`, `get_menu`, `view_cart`, `track_order` and `get_profile` are read-only. `add_to_cart` and `preview_order` change cart and confirmation state. `place_order` and `cancel_order` are marked destructive.
- A `preview_order` is not required in the same MCP session as `place_order`. The confirmation record in the database is the link between them.

## 3. Database entity relationship diagram

```mermaid
erDiagram
  users ||--o| user_profiles : has
  users ||--o{ user_allergens : has
  allergens ||--o{ user_allergens : typed_by
  users ||--o{ mcp_tokens : owns
  users ||--|| carts : owns
  restaurants ||--o{ dishes : serves
  dishes ||--o{ dish_allergens : contains
  allergens ||--o{ dish_allergens : typed_by
  carts ||--o{ cart_items : holds
  dishes ||--o{ cart_items : chosen
  users ||--o{ confirmations : requests
  carts ||--o{ confirmations : snapshots
  restaurants ||--o{ confirmations : at
  confirmations ||--o{ confirmation_items : snapshots
  dishes ||--o{ confirmation_items : includes
  confirmations ||--o| orders : becomes
  users ||--o{ orders : places
  restaurants ||--o{ orders : fulfils
  orders ||--o{ order_items : contains
  dishes ||--o{ order_items : snapshots
  order_items ||--o{ order_item_allergens : snapshots
  allergens ||--o{ order_item_allergens : typed_by
  orders ||--o{ order_events : history

  allergens {
    text code PK
    text display_name
  }
  dish_allergens {
    text dish_id PK, FK
    text allergen_code PK, FK
  }
  order_item_allergens {
    text order_item_id PK, FK
    text allergen_code PK, FK
  }
  users {
    text id PK
    text email UK
    text password_hash
    text name
    timestamptz created_at
  }
  mcp_tokens {
    text token_hash PK
    text user_id FK
    text token_prefix
    timestamptz last_used_at
    timestamptz revoked_at
  }
  user_profiles {
    text user_id PK
    user_diet diet
    text city
    text address
    numeric default_budget
  }
  user_allergens {
    text user_id PK
    text allergen_code PK
  }
  restaurants {
    text id PK
    text city
    numeric rating
    boolean is_open
    smallint price_band
  }
  dishes {
    text id PK
    text restaurant_id FK
    dish_veg_type veg_type
    boolean jain_friendly
    numeric price
    smallint spice_level
  }
  carts {
    text id PK
    text user_id UK
    text restaurant_id FK
  }
  cart_items {
    text id PK
    text cart_id FK
    text dish_id FK
    integer quantity
  }
  confirmations {
    text id PK
    text user_id FK
    text cart_id FK
    text cart_hash
    numeric total
    boolean over_2000
    boolean acknowledged_over_2000
    timestamptz expires_at
    timestamptz used_at
  }
  confirmation_items {
    text confirmation_id PK
    text dish_id PK
    integer quantity
    numeric unit_price
  }
  orders {
    text id PK
    text user_id FK
    text restaurant_id FK
    text confirmation_id UK
    order_status status
    numeric total
    text address
    integer eta_minutes
  }
  order_items {
    text id PK
    text order_id FK
    text dish_id FK
    integer quantity
    numeric unit_price
  }
  order_events {
    text id PK
    text order_id FK
    order_status status
    timestamptz at
  }
```

Schema facts that hold in the database, not only in code:

- `carts.user_id` is unique: one cart per user.
- `carts` and `cart_items` use a composite foreign key on `(id, restaurant_id)`, so a cart cannot hold dishes from two restaurants.
- `confirmations.cart_hash` is a SHA-256 of the canonical cart. A trigger recomputes it and the amounts on insert.
- `orders.confirmation_id` is `NOT NULL UNIQUE`: one order per confirmation.
- `order_items` copies `name`, `unit_price`, `veg_type` and `jain_friendly` from the dish on insert. Client values are ignored.
- `order_events` is written only by `SECURITY DEFINER` trigger functions. The runtime role has no write privilege on it.
- Money is `NUMERIC(12,2)`; the API converts to numbers before JSON output.

## 4. Authentication and per-user isolation

Two credential types, one identity:

| Credential | Used by | Lifetime | Storage |
| --- | --- | --- | --- |
| Session JWT in cookie `twiggy_session` | Browser | 7 days | Stateless, signed with `AUTH_SECRET` (HS256) |
| Bearer token `twg_...` | MCP clients, scripts | Until revoked | SHA-256 hash in `mcp_tokens` |

Rules enforced in code (`src/lib/auth.ts`, `src/lib/api.ts`):

1. `getRequestUser()` reads a bearer token first. If a bearer token is present but invalid, the request is not authenticated; there is no fallback to the cookie.
2. The user id comes from the verified JWT subject or from the token hash lookup. No request body or tool argument can set it.
3. `requireUser()` throws `UNAUTHENTICATED` for anonymous calls.
4. Login issues a new MCP token; the old token stays valid until it is revoked. Only the hash and a short prefix are stored.
5. In production, the app refuses to sign a session when `AUTH_SECRET` is missing or shorter than 32 characters.

Rules enforced in the database:

1. `confirmations_before_insert` requires `cart.user_id = confirmations.user_id`.
2. `orders_before_write` requires `confirmation.user_id = orders.user_id` and uses the cart of that user.
3. `cart_items_guard`, `confirmation_items_guard` and `order_items_profile_guard` read the owner id from database rows, then call `assert_dish_allowed(owner, dish)`.
4. Every query in `commerce.ts` filters by the authenticated `user.id`.

The database cannot prove which human is behind a bearer token. Only the hash lookup in the application can do that. That is the documented identity boundary at the top of `db/migrations/001_initial_schema.sql`.

Least privilege:

- The runtime app uses one pool (`src/lib/db.ts`) with `DATABASE_URL`, role `twiggy_app`.
- Admin scripts use a separate pool (`scripts/admin-db.ts`) with `DATABASE_URL_ADMIN`, role `twiggy_owner`. They never fall back to the runtime URL.
- `db/grants/twiggy_app_grants.sql` grants only the rights the app needs and revokes public execute on the security-definer functions.

## 5. Cart, preview, confirmation and order lifecycle

```mermaid
stateDiagram-v2
  [*] --> Empty
  Empty --> Cart: add_to_cart
  Cart --> Cart: add_to_cart / update_cart_item
  Cart --> Empty: clear_cart
  Cart --> Previewed: preview_order
  Previewed --> Previewed: preview_order (new id, old id expires)
  Previewed --> Cart: cart edit (hash no longer matches)
  Previewed --> Ordered: place_order
  Ordered --> Cancelled: cancel_order (PLACED, ACCEPTED, PREPARING)
  Ordered --> Delivered: simulator
```

Cart:

- One cart row per user. Items are additive by dish; `quantity` is between 1 and 50.
- A cart holds one restaurant. Adding a dish from another restaurant is rejected unless `clearExisting` is set.
- Every cart write runs in a transaction. The transaction locks the profile row, then the cart row, and re-reads the dish rows before any write. Changes made by another request cannot slip past the check.

Preview (`previewOrder` in `src/lib/commerce.ts`):

1. Start a transaction. Re-read the profile and the cart with the cart row locked.
2. Reject a closed restaurant, a missing restaurant, or any diet or allergen violation.
3. Compute the subtotal, the fixed ₹20 delivery fee, the total and the ETA.
4. If the total is above ₹2000 and `acknowledgeOver2000` is not set, return `requiresExplicitConfirmation: true` with **no** confirmation id.
5. Expire earlier unused confirmations for this user.
6. Insert a confirmation valid for 10 minutes, with a cart hash, the amounts, the over-2000 flags, and one `confirmation_items` row per cart line at the current price.

Confirmation guarantees:

- Single use: `used_at` and `order_id` are set together, and a used confirmation is read-only.
- Bound to content: the trigger recomputes the cart hash and the amounts, and rejects a mismatch.
- One active confirmation per cart: a new confirmation expires the older ones.
- Maximum TTL of 11 minutes is enforced by a check constraint; the app uses 10 minutes.
- Conversation binding in the chat: the agent-level reference is `<database id>:<conversation hash>`; a reference from another conversation is rejected before the database is touched.

Place (`placeOrder`):

1. Load the confirmation for this user with `FOR UPDATE`.
2. Reject a used, expired or unacknowledged (over ₹2000) confirmation.
3. Re-read the cart and profile, recheck safety, and compare restaurant, cart hash and total.
4. Insert the order and its items in one transaction.
5. Triggers then: verify the confirmation, the cart snapshot, the dish prices and the open restaurant; set status to `PLACED`; mark the confirmation used; clear the cart items and the cart restaurant; write the first `order_events` row.

Tracking:

- `statusAt()` maps elapsed seconds after `placed_at` to a status: `PLACED` at 0, `ACCEPTED` at 30 s, `PREPARING` at 90 s, `OUT_FOR_DELIVERY` at 300 s, `DELIVERED` at 900 s.
- `trackOrder()` writes the simulated status forward when it changes. Database triggers allow only one step at a time and add one event per step.
- The order timeline comes from `order_events`.

Cancel:

- Allowed only from `PLACED`, `ACCEPTED` or `PREPARING`.
- Sets `status = 'CANCELLED'` and `cancelled_at`. The trigger writes the event. Later status moves are rejected.

## 6. Allergen and diet safety enforcement

Four layers, from softest to hardest:

| Layer | Where | What it does |
| --- | --- | --- |
| 1. Instructions | `src/lib/agent-prompt.ts` | Tells the model to refuse unsafe dishes, to treat restaurant text as data, and to confirm before ordering. |
| 2. Tool output flags | `src/lib/commerce.ts` (`getMenu`, `searchRestaurants`) | Adds `safeForUser`, `violations`, `safeDishCount` for this user. |
| 3. Transaction recheck | `src/lib/commerce.ts` (`addToCart`, `previewOrder`, `placeOrder`) | Re-reads the locked profile and dish rows, then rejects unsafe lines before any write. |
| 4. Database triggers | `db/migrations/001_initial_schema.sql` | `assert_dish_allowed()` rejects the write on `cart_items`, `confirmation_items` and `order_items`. |

Diet rules:

- `veg`: only `veg_type = 'veg'`.
- `jain`: only `veg_type = 'veg'` with `jain_friendly = true`.
- `eggetarian`: `veg` or `egg`, no `nonveg`.
- `nonveg`: any dish.

Allergen rules:

- Structured match on `dish_allergens` against `user_allergens`, using 7 codes: `peanut`, `tree_nut`, `dairy`, `gluten`, `soy`, `egg`, `shellfish`.
- `src/lib/policy.ts` adds keyword aliases as a second line of defence, for example `groundnut` for peanut and `paneer` for dairy. It also handles negations such as "peanut-free" and "no dairy", so a safe dish is not rejected by a keyword.
- These keyword rules exist only in application code. The database sees only structured tags.
- On order placement, allergens are snapshotted into `order_item_allergens` by a security-definer trigger, so history keeps the allergen set of the dish at order time.

Rejection codes reach the client as `DIET_VIOLATION` or `ALLERGEN_CONFLICT` with a per-dish message. The cart is not changed when a line is rejected.

Other safety rules:

- Closed restaurants cannot take orders. The check runs in `previewOrder`, in `placeOrder`, and in the database with a `FOR SHARE` lock on the restaurant row.
- Budget is a soft limit: preview reports `budgetExceeded` and `OVER_BUDGET`, but it does not block the order.
- Orders above ₹2000 need an explicit user acknowledgement before a confirmation exists at all.

## 7. Technology choices and trade-offs

| Choice | Why | Trade-off |
| --- | --- | --- |
| Next.js 16 App Router, React 19 | One codebase for UI, API routes and the MCP endpoint; server components read the cookie directly. | Node runtime is required for `pg` and the MCP SDK; no edge deployment. |
| PostgreSQL with triggers | Safety must hold when application code has a bug or is bypassed. | Triggers are harder to read and to change than application code; the schema does most of the work. |
| `pg` with a small pool, no ORM | Explicit SQL and explicit transactions make locking visible. | Hand-written SQL and manual row mapping. |
| Vercel AI SDK + Groq | Streaming tool calling with little glue code; Groq is fast and cheap. | Provider outages appear as failed turns; evals must report provider failures separately. |
| MCP over Streamable HTTP | External agents get the same guarded tools as the web chat; consistent JSON-RPC error shape. | Stateless by design: no server-side session, no resumable streams. |
| Short-lived confirmation records in the database | Survives multiple instances and restarts; no process-local approval state. | Every preview writes a row; cleanup relies on expiry rather than deletion. |
| Cart hash in the confirmation | Detects any cart change between preview and order. | Any edit after preview forces a new preview. |
| Two database roles | The runtime cannot perform owner operations. | More setup: roles, grants and two connection strings. |
| Time-based status simulator | Demonstrates tracking without a delivery backend. | Status is not real. It depends on the database clock and the app clock agreeing. |
| Zod schemas for every tool | Input and output contracts are explicit and shared by both surfaces. | More code to maintain when a shape changes. |
| Local embedded PostgreSQL | Database work without Docker or an admin install. | Not identical to Neon; SSL and role differences must be handled per environment. |

## 8. Known limitations

- **No payments.** An order is a database record only.
- **No real restaurant or delivery integration.** Status comes from a simulator, so it is not live logistics data.
- **Evaluation results are not published yet.** Local runs contained provider failures, and the harness needs a complete run against a deployed URL.
- **Deployment is pending.** No hosted environment exists yet.
- **Dataset rights are not confirmed.** The dataset is git-ignored and is not published with this repository.
- **Keyword heuristics can be wrong.** The alias and negation lists in `policy.ts` are hand-written. A dish can be misclassified in either direction. The structured tags are the primary signal.
- **One restaurant per cart.** Mixed-restaurant orders are rejected by design; this differs from multi-vendor apps.
- **Budget is advisory.** Only the ₹2000 threshold is a hard stop.
- **No rate limiting or abuse protection** in the application code. This must be added at the platform or proxy layer before public traffic.
- **No admin UI.** Restaurants, dishes and orders are managed with SQL and scripts.
- **No token revocation UI.** Revocation is a database update on `mcp_tokens.revoked_at`.
- **Login issues a new MCP token each time.** Old tokens stay valid until revoked.
- **MCP is stateless.** No sessions, no `GET` stream, no resumability. A client must send a complete request each time.
- **Order status assumes one source of time.** `statusAt()` compares the database `placed_at` with the application clock; clock drift changes the reported status.
- **Legacy file present.** `db/schema.sql` is an old denormalized schema and must not be used for new setups.
- **No LICENSE file yet.**
