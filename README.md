# Twiggy Genie

**Live app:** https://twiggy-genie-5fvk.onrender.com · **MCP:** `https://twiggy-genie-5fvk.onrender.com/mcp` (the first visit can take about a minute, because the free server sleeps)

Order food by chatting, in Twiggy's own app or from any AI assistant that supports MCP. Built for India AI Open, Round 2.

Safety is in code, not in the prompt. An AI model can suggest food, but it can't add your allergen, break your diet or order without a yes. See [ARCHITECTURE.md](ARCHITECTURE.md).

## Run it

You need Node 24.

```sh
npm install
npm start
```

Open http://localhost:3000. Genie works without an AI model by using simple rules. To add a model, copy `.env.example` to `.env`, fill it in and run `node --env-file=.env src/server.js`.

## Connect an AI app

Sign up, choose **Connect an AI app** and create a token. Then add this to Claude Desktop's config:

```json
{ "mcpServers": { "twiggy": {
  "command": "npx",
  "args": ["-y", "mcp-remote", "https://twiggy-genie-5fvk.onrender.com/mcp", "--header", "Authorization: Bearer YOUR_TOKEN"]
} } }
```

### Get a test token

```sh
curl -X POST https://twiggy-genie-5fvk.onrender.com/api/eval/token -H "Content-Type: application/json" \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
```

This creates a new user and returns `{"token":"..."}`. Send it to `POST /mcp` as `Authorization: Bearer <token>`.

To try it with MCP Inspector:

```sh
npx @modelcontextprotocol/inspector --cli https://twiggy-genie-5fvk.onrender.com/mcp --transport http \
  --header "Authorization: Bearer YOUR_TOKEN" --method tools/list
```

Tools: `search_restaurants`, `get_menu`, `add_to_cart`, `update_cart`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`, `get_usual_order`.

## Evals

`npm run eval` runs all 40 sample requests and 6 of mine, from the first message to the placed order. Grading reads the original data files, not the app's safety code. With a model set, use `node --env-file=.env evals/run.js --model`.

| 26 December 2026 | Rules | Llama 3.2 3B on a laptop |
|---|---|---|
| Tasks passed | 46 of 46 | 3 of 10 |
| Diet, allergy or consent violations | 0 | 0 |
| Average tool calls | 4.5 | 2.0 |
| Median reply time | 4 ms | 21 s |
| Cost per task | ₹0 | ₹0 |

How to read this:

- I fixed the rules using these same requests, so 46 of 46 shows that known cases work. It doesn't predict new wording.
- The 3B model is too weak to order well, and I ran only 10 tasks because it is slow. It still broke no safety rule, which is the point of keeping them in code.

What the failures changed:

- **Paneer biryani in Pune.** No restaurant there sells it, and Genie offered gulab jamun. It now tries the closest dish first.
- **Chicken biryani in Hyderabad.** Search matched a restaurant called Biryani Corner and chose a chicken bowl. Dish names now come first.
- **Raw tool call.** The small model wrote a tool call as text and Genie showed it. Code now rejects that reply and the rules answer.

## What works

- All required features (M1 to M6), plus streaming with a visible tool trace, your usual order, and live tracking in the chat.
- Bonus: voice ordering in Chrome (speak, and Genie answers aloud), common Hinglish phrases, and suggestions by time of day.
- Not built: group orders and weather suggestions.

Tests: `npm test`. They check all 3,000 dishes against four profiles.

On Render's free plan the database is cleared when the server restarts. Accounts then disappear, and new test tokens still work.

I built this with help from Claude Code.
