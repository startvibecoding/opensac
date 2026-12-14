# acme.clock — a clock tool

Pilot plugin: the built-in tool set ships no time tool, so an agent that needs
"now" has to shell out through `bash`. This is a pure tool contributor with an
injectable clock, which keeps its own contract test deterministic.

```sh
opensac plugin install ./examples/plugins/clock
```

* `{ "action": "now" }` — `{ "iso", "unixSeconds", "timezone": "UTC" }`
* `{ "action": "duration", "from": "…", "to": "…" }` — whole seconds between two
  ISO-8601 instants
