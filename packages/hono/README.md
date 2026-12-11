# @task-mandate/hono

Hono verification middleware (`taskMandate`) and types for `task-mandate`. `store` is required. The middleware refunds the consumed action count if the route handler throws or returns a 4xx or 5xx status code. A 3xx counts as a completed action.

Experimental research implementation (0.4). Not for production.

[Test with an AI agent](https://github.com/repairer5812/task-mandate/tree/main/examples/agent-sandbox) using the public mock API.

## Install

```bash
npm i --ignore-scripts @task-mandate/hono @task-mandate/core hono
```

## Example

```ts
import { Hono } from "hono";
import { memoryStore } from "@task-mandate/core";
import { taskMandate, type MandateEnv } from "@task-mandate/hono";

const app = new Hono<MandateEnv>();
const guard = taskMandate({
  origin: "https://court.example",
  store: memoryStore(),
});

app.post("/reserve", guard({ requireTask: { type: "reserve", resource: "court-3" } }), (c) => {
  const mandate = c.get("mandate");
  return c.json({ ok: true, principal: mandate.principal, task: mandate.task });
});
```

## License

Apache-2.0
