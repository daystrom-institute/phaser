# CLAUDE.md

## What This Is

Phaser is a general-purpose structured deliberation MCP server. Provides a phased protocol (blind, read, validate, debate, resolve) for multi-agent coordination. Agents post claims blind, then read, validate, debate, and resolve through facilitator-managed phase transitions. Includes conflict detection and advisory voting.

**No dependencies.** Used by other plugins as shared coordination infrastructure.

## MCP Tools

Nine tools, all prefixed `whiteboard_`:

- `whiteboard_register` — register an agent on a board (creates board if absent, idempotent)
- `whiteboard_post` — post a proposal/claim/concern/informational (blind phase only)
- `whiteboard_state` — read board state filtered by phase and role; includes `ready_for_transition` advisory flag
- `whiteboard_annotate` — challenge, corroborate, resolve, or validate a post
- `whiteboard_transition` — advance phase (facilitator-only, sequential)
- `whiteboard_conflicts` — auto-detect conflicts between posts
- `whiteboard_vote` — cast advisory vote on a post (debate phase)
- `whiteboard_summarize` — condensed board summary without post bodies (counts, vote tallies, conflict/challenge stats, agent status)
- `whiteboard_archive` — archive a resolved board (resolve phase only); strips intermediate state, moves to `{storage_dir}/archive/`, returns summary stats

## Auto-Transition Signaling

`whiteboard_state` and `whiteboard_summarize` include a `ready_for_transition` flag (advisory only — the facilitator still decides when to transition):

- **Blind phase:** `true` when all registered specialists have posted at least one item
- **Debate phase:** `true` when all challenges have resolve annotations, OR no new annotations in >60 seconds
- Other phases: always `false`

## Configuration

- `WHITEBOARD_PROJECT_ROOT` — project root override (default: git root discovery)
- `WHITEBOARD_STORAGE_DIR` — storage subdirectory relative to project root (default: `daystrom/whiteboard`)

Consumers set `WHITEBOARD_STORAGE_DIR` to control where board JSON files are written:
- ARS (meta-tier reviews): `ARS/sweeps`
- Bridgecrew (deployed reviews): `daystrom/review-reports/boards`
- Implement-plan (wave coordination): `daystrom/whiteboard` (default)
