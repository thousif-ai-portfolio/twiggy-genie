# Architecture

```mermaid
flowchart LR
  Web[Genie web app] -->|chat, SSE| Genie
  Genie -->|MCP, in memory| MCP[MCP server]
  Other[Claude Desktop, Cursor, tests] -->|MCP over HTTP, bearer token| MCP
  Web -->|cart and orders| API[REST API]
  MCP --> Shop[Commerce core and safety rules]
  API --> Shop
  Shop --> DB[(SQLite)]
  Sim[Order simulator] --> Shop
  Genie -->|optional| LLM[Any OpenAI-compatible model]
```

Everything runs in one Node process.

| File | Job |
|---|---|
| `src/commerce.js` | Search, carts, orders, the simulator and every safety rule |
| `src/tools.js` | The one list of tools, with input and output schemas |
| `src/mcp.js` | Offers those tools over MCP |
| `src/genie.js` | The agent: checks, tool trace, confirmation |
| `src/model.js`, `src/rules.js` | Two ways to plan: an AI model, or rules |
| `src/understand.js` | Reads allergies, limits and "yes" from a message |
| `src/users.js`, `src/profile.js` | Accounts, tokens and profile checks |
| `src/server.js` | Web server and REST API |

## Why the rules are in code

A model can be persuaded or make a mistake, so it never makes a safety decision.

- **Diet and allergies.** `whyBlocked` checks a dish when it is searched, added, previewed and ordered. The checks repeat because a profile can change in between.
- **Confirmation.** `preview_order` creates a random id. It belongs to one user, one exact cart and one address, lasts 5 minutes and works once. Changing the cart makes it useless.
- **Genie's extra check.** The model never sees a way to choose the id. Genie uses the id it saved, and only if the user's message is a clear yes.
- **Large orders.** Above ₹2,000 the first `place_order` returns a second id instead of an order. Going over the user's budget must also be accepted.
- **Hidden instructions.** Eight restaurant descriptions contain text aimed at AI agents. We don't store descriptions, so no model ever reads them.
- **Accounts.** The user comes from the token. No tool accepts a user id.

An outside MCP client could call `preview_order` and `place_order` without asking its user. The server can't see that conversation. The tool descriptions tell the client to ask, and `place_order` is marked as destructive so clients can show their own approval.

## Ask or act

Genie acts when the message gives at least one thing to search for: a dish, cuisine, restaurant, price, time, spice level or allergy. Otherwise it asks one question. "Make it two" with an empty cart also gets a question. This check is code, so it costs nothing and behaves the same every time. The model may still ask about other unclear requests.

## When something fails

If the model is slow, over its limit or returns an error, the rules planner answers. If the model had already changed the cart, Genie says so and shows the cart instead of starting again.

## Limits

- SQLite and in-memory chat history mean one server. For more, move to Postgres and keep chats in the database.
- Genie calls its MCP server in memory. The tools, schemas and checks are the same as over HTTP, without a network trip.
- Delivery time is preparation time plus road distance at 25 km/h. Addresses use the city centre because we don't look up locations.
