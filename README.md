# pi-tok-speed

Lightweight live tokens/sec, TTFT (Time To First Token), and spend tracker for the [pi coding agent](https://github.com/badlogic/pi-mono) footer.

Zero runtime dependencies. Leaves pi's default footer untouched.

Made by **Gian Geralcus** · [GitHub](https://github.com/giangeralcus)

This repo covers just the simple basics — feel free to fork it and continue developing it however you like.

## What you get

```
While streaming:   ⚡ ~54 tok/s · avg 57 · ttft 1.2s · $0.0123 · ↓~1.2k tok
Message finalized: ⚡ 58 tok/s · avg 57 · ttft 1.2s · $0.0123 · ↓256 tok
Turn ended:        ⚡ avg 57 tok/s (glm-5.3 51 · deepseek-v4 69) · ttft 1.4s · $0.0123 · 12 msg
```

- **Live streaming speed**: `chars / 4` estimate across text, thinking, and toolcall deltas (throttled every 250ms).
- **Exact per-message tok/s**: real `usage.output` divided by exact decode duration (first delta → message end, TTFT excluded).
- **TTFT tracking**: measures request start (`before_provider_request` / `turn_start`) → first streamed delta, per message and session average.
- **Per-model breakdown**: tracks speed, TTFT, tokens, and spend separately when switching models mid-session.
- **Cross-session leaderboard**: appends session summaries to `~/.pi/agent/tok-speed-stats.jsonl` and shows your fastest/cheapest models via `/tokspeed stats`.
- **Cross-platform**: works on macOS, Linux, and Windows (`os.tmpdir()` debug log, automatic parent directory creation for stats log).

## Install

```bash
pi install git:github.com/giangeralcus/pi-tok-speed
```

Then run `/reload` or restart pi.

## Commands

| Command | Action |
|---|---|
| `/tokspeed` | Toggle the footer status line on/off |
| `/tokspeed on` / `off` | Explicitly enable or disable |
| `/tokspeed stats` | Show cross-session per-model speed, TTFT, and spend leaderboard |
| `/tokspeed reset` | Reset current session counters |

## Debug

Set `TOKSPEED_DEBUG=1` before launching pi to write timing logs to `<os.tmpdir()>/tok-speed.log`.

## Development

Requires Node.js 24+ (native TypeScript execution, no build step):

```bash
npm test
```

## License

[MIT](LICENSE) © 2026 Gian Geralcus.
