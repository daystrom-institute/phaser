# Phaser

General-purpose structured deliberation MCP server for multi-agent coordination. Provides a phased protocol where agents post blind, then read, validate, debate, and resolve through facilitator-managed transitions.

## Install

```
/plugin marketplace add daystrom-institute/claude-plugins
/plugin install phaser
```

## Tools

| Tool | Phase | Description |
|---|---|---|
| `whiteboard_register` | any | Register an agent, create board if absent |
| `whiteboard_post` | blind | Post a proposal, claim, concern, or informational |
| `whiteboard_state` | any | Read board state (filtered by phase and role) |
| `whiteboard_annotate` | validate, debate | Challenge, corroborate, resolve, or validate posts |
| `whiteboard_transition` | any (facilitator) | Advance to next phase |
| `whiteboard_conflicts` | read+ | Auto-detect conflicts between posts |
| `whiteboard_vote` | debate | Cast advisory vote on a post |

## Phase Protocol

```
blind → read → validate → debate → resolve
```

- **blind** — agents post without seeing others (prevents anchoring)
- **read** — all posts visible, conflict detection available
- **validate** — validation annotations only (confirm/refute claims against evidence)
- **debate** — challenge, corroborate, resolve annotations + voting
- **resolve** — frozen, facilitator synthesizes

Validate phase is optional — facilitators can skip directly from read to debate.

## Configuration

Set environment variables in your project's `.claude/settings.json`:

```json
{
  "env": {
    "WHITEBOARD_STORAGE_DIR": "daystrom/review-reports/boards"
  }
}
```

| Variable | Default | Description |
|---|---|---|
| `WHITEBOARD_PROJECT_ROOT` | git root | Project root override |
| `WHITEBOARD_STORAGE_DIR` | `.whiteboard` | Storage subdirectory (relative to project root) |

Board files are stored at `{project_root}/{storage_dir}/{sweep_id}/{board_id}.json`.

## Used by

- **[bridgecrew](../bridgecrew/)** — deployed adversarial review system
- **[isolinear](../isolinear/)** — `/spec-implement-plan` wave coordination
- **[ars](https://github.com/daystrom-institute/ars)** — meta-tier review tooling

## License

MIT
