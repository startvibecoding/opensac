# acme.todo — a per-session task list

Pilot plugin: a pure tool contributor (no database, no provider, no loop
change), which is the shape the plugin proposal asks a pilot to prove.

```sh
opensac plugin install ./examples/plugins/agent-todo
```

The `todo` tool takes `action` (`add` / `list` / `done`) plus `text` or `id`:

```json
{ "action": "add", "text": "write the migration" }
{ "action": "done", "id": 1 }
{ "action": "list" }
```

The list lives in the host process, so it is scoped to that process and
disappears with it. That is deliberate for a pilot: the point is the
multi-repository chain (package → trust → discover → contribute), not
durable state.
