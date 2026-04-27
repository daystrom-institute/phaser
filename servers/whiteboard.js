#!/usr/bin/env node
/**
 * Whiteboard MCP Server
 *
 * General-purpose structured deliberation tool. Enables agents to post
 * claims/proposals blind, then read, validate, debate, and resolve through
 * a facilitator-managed phased protocol.
 *
 * Nine tools:
 *   - whiteboard_register(sweep_id, agent_name, role, domain)
 *   - whiteboard_post(sweep_id, agent_name, type, title, body, ...)
 *   - whiteboard_state(sweep_id, agent_name, ?include_annotations, ?filter_target_file)
 *   - whiteboard_annotate(sweep_id, agent_name, post_id, type, body, ?resolves, ?result)
 *   - whiteboard_transition(sweep_id, agent_name, target_phase, ?summary)
 *   - whiteboard_conflicts(sweep_id, agent_name)
 *   - whiteboard_vote(sweep_id, agent_name, post_id, vote, ?reason)
 *   - whiteboard_summarize(sweep_id, agent_name)
 *   - whiteboard_archive(sweep_id, agent_name)
 *
 * Configuration:
 *   WHITEBOARD_PROJECT_ROOT — project root override (default: git root discovery)
 *   WHITEBOARD_STORAGE_DIR  — storage subdir relative to project root (default: daystrom/whiteboard)
 *
 * Storage: {project_root}/{storage_dir}/{sweep_id}/{board_id}.json
 * Concurrent access serialized via proper-lockfile.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join, dirname, isAbsolute } from "node:path";
import { existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import lockfile from "proper-lockfile";

// ---------------------------------------------------------------------------
// Project root discovery
// ---------------------------------------------------------------------------

function discoverProjectRoot() {
  if (process.env.WHITEBOARD_PROJECT_ROOT) {
    const r = process.env.WHITEBOARD_PROJECT_ROOT;
    if (existsSync(r)) return r;
  }

  const cwd = process.cwd();
  if (existsSync(join(cwd, ".git"))) return cwd;

  let dir = cwd;
  while (dir !== dirname(dir)) {
    dir = dirname(dir);
    if (existsSync(join(dir, ".git"))) return dir;
  }

  // Fallback to cwd if no .git found
  console.error(`[whiteboard] Warning: No .git directory found. Using cwd as project root.`);
  return cwd;
}

const PROJECT_ROOT = discoverProjectRoot();

const STORAGE_DIR = process.env.WHITEBOARD_STORAGE_DIR || "daystrom/whiteboard";

// ---------------------------------------------------------------------------
// Board path + I/O helpers
// ---------------------------------------------------------------------------

function storagePath() {
  if (isAbsolute(STORAGE_DIR)) return STORAGE_DIR;
  return join(PROJECT_ROOT, STORAGE_DIR);
}

function boardPath(sweepId, boardId = "whiteboard") {
  return join(storagePath(), sweepId, `${boardId}.json`);
}

function boardDir(sweepId) {
  return join(storagePath(), sweepId);
}

async function readBoard(path) {
  try {
    const raw = await readFile(path, "utf-8");
    return JSON.parse(raw);
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
}

async function writeBoard(path, data) {
  const tmp = path + `.tmp-${randomBytes(4).toString("hex")}`;
  await writeFile(tmp, JSON.stringify(data, null, 2) + "\n", "utf-8");
  const { rename } = await import("node:fs/promises");
  await rename(tmp, path);
}

/**
 * Execute fn under file lock. Locks the sweep directory with a lock marker.
 * proper-lockfile manages the marker lifecycle.
 */
async function withLock(path, fn) {
  const dir = dirname(path);
  if (!existsSync(dir)) {
    await mkdir(dir, { recursive: true });
  }

  let release;
  try {
    release = await lockfile.lock(dir, {
      lockfilePath: join(dir, ".whiteboard-lock"),
      stale: 30000,
      retries: {
        retries: 10,
        minTimeout: 100,
        maxTimeout: 2000,
      },
      onCompromised: (err) => {
        console.error(`[whiteboard] Lock compromised (stale lock broken): ${err.message}`);
      },
    });
    return await fn();
  } finally {
    if (release) {
      try {
        await release();
      } catch (e) {
        console.error(`[whiteboard] Lock release failed: ${e.message}`);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Phase protocol
// ---------------------------------------------------------------------------

const PHASES = ["blind", "read", "validate", "debate", "resolve"];

const PHASE_RULES = {
  blind:    { post: true,  annotate: false, vote: false },
  read:     { post: false, annotate: false, vote: false },
  validate: { post: false, annotate: "validate_only", vote: false },
  debate:   { post: false, annotate: true,  vote: true  },
  resolve:  { post: false, annotate: false, vote: false },
};

const ANNOTATION_TYPES_BY_PHASE = {
  validate: ["validation"],
  debate:   ["challenge", "corroborate", "resolve"],
};

function nextPhase(current) {
  const idx = PHASES.indexOf(current);
  if (idx < 0 || idx >= PHASES.length - 1) return null;
  return PHASES[idx + 1];
}

// ---------------------------------------------------------------------------
// Auto-transition readiness
// ---------------------------------------------------------------------------

function computeReadyForTransition(board, phaseAgeMs) {
  if (board.phase === "blind") {
    // All registered specialists have posted at least one item
    const specialists = Object.entries(board.agents)
      .filter(([, a]) => a.role === "specialist")
      .map(([name]) => name);
    if (specialists.length === 0) return false;
    const postedAgents = new Set(board.posts.map(p => p.agent));
    return specialists.every(name => postedAgents.has(name));
  }

  if (board.phase === "debate") {
    // All challenges have resolve annotations OR no new annotations in >60s
    const challenges = board.annotations.filter(a => a.type === "challenge");
    if (challenges.length === 0) return phaseAgeMs > 60000;
    const resolvedChallengeIds = new Set(
      board.annotations
        .filter(a => a.type === "resolve" && a.resolves)
        .map(a => a.resolves)
    );
    const allChallengesResolved = challenges.every(c => resolvedChallengeIds.has(c.id));
    if (allChallengesResolved) return true;
    // No new annotations in >60s
    const lastAnnotation = board.annotations[board.annotations.length - 1];
    if (lastAnnotation) {
      const lastAnnotationAge = Date.now() - new Date(lastAnnotation.posted_at).getTime();
      return lastAnnotationAge > 60000;
    }
    return false;
  }

  // For other phases, no auto-signaling
  return false;
}

// ---------------------------------------------------------------------------
// Filtered view logic
// ---------------------------------------------------------------------------

function filterBoardForAgent(board, agentName, includeAnnotations = true, filterTargetFile = null) {
  const agent = board.agents[agentName];
  if (!agent) return null;

  const result = {
    version: board.version,
    sweep_id: board.sweep_id,
    phase: board.phase,
    phase_age_ms: Date.now() - new Date(board.phase_history[board.phase_history.length - 1].at).getTime(),
    phase_history: board.phase_history,
    agents: board.agents,
    post_count: board.posts.length,
    annotation_count: board.annotations.length,
    vote_count: board.votes.length,
  };

  if (result.phase_age_ms > 5 * 60 * 1000) {
    result.phase_age_warning = `Phase '${board.phase}' has been active for ${Math.round(result.phase_age_ms / 60000)} minutes.`;
  }

  // Auto-transition signaling (advisory only)
  result.ready_for_transition = computeReadyForTransition(board, result.phase_age_ms);

  const isFacilitator = agent.role === "facilitator";

  // Posts visibility
  if (board.phase === "blind") {
    result.posts = board.posts.filter(p => p.agent === agentName);
  } else {
    result.posts = [...board.posts];
  }

  // Apply target_file filter
  if (filterTargetFile) {
    result.posts = result.posts.filter(p =>
      p.target_file === filterTargetFile ||
      (p.cascade_targets && p.cascade_targets.includes(filterTargetFile))
    );
  }

  // Annotations visibility
  if (includeAnnotations && (board.phase === "validate" || board.phase === "debate" || board.phase === "resolve")) {
    if (isFacilitator || board.phase === "resolve" || board.phase === "validate") {
      result.annotations = [...board.annotations];
    } else {
      const ownPostIds = new Set(board.posts.filter(p => p.agent === agentName).map(p => p.id));
      const ownTargetFiles = new Set();
      board.posts.filter(p => p.agent === agentName).forEach(p => {
        if (p.target_file) ownTargetFiles.add(p.target_file);
        if (p.cascade_targets) p.cascade_targets.forEach(t => ownTargetFiles.add(t));
      });

      const relatedPostIds = new Set();
      board.posts.forEach(p => {
        if (p.target_file && ownTargetFiles.has(p.target_file)) relatedPostIds.add(p.id);
        if (p.cascade_targets) {
          for (const t of p.cascade_targets) {
            if (ownTargetFiles.has(t)) { relatedPostIds.add(p.id); break; }
          }
        }
      });

      result.annotations = board.annotations.filter(a =>
        a.agent === agentName ||
        ownPostIds.has(a.post_id) ||
        relatedPostIds.has(a.post_id)
      );
    }
  } else {
    result.annotations = [];
  }

  // Votes visibility
  if (board.phase === "resolve" || isFacilitator) {
    result.votes = [...board.votes];
  } else if (board.phase === "debate") {
    result.votes = board.votes.filter(v => v.agent === agentName);
  } else {
    result.votes = [];
  }

  return result;
}

// ---------------------------------------------------------------------------
// Conflict detection
// ---------------------------------------------------------------------------

function detectConflicts(board) {
  const conflicts = [];

  const postsByTarget = new Map();
  const postsByRef = new Map();

  for (const post of board.posts) {
    if (post.target_file) {
      if (!postsByTarget.has(post.target_file)) postsByTarget.set(post.target_file, []);
      postsByTarget.get(post.target_file).push(post);
    }
    if (post.finding_refs) {
      for (const ref of post.finding_refs) {
        if (!postsByRef.has(ref)) postsByRef.set(ref, []);
        postsByRef.get(ref).push(post);
      }
    }
  }

  // Direct overlap: same target_file + overlapping target_location
  for (const [file, posts] of postsByTarget) {
    for (let i = 0; i < posts.length; i++) {
      for (let j = i + 1; j < posts.length; j++) {
        const a = posts[i], b = posts[j];
        if (a.target_location && b.target_location && a.target_location === b.target_location) {
          conflicts.push({
            type: "direct_overlap",
            description: `Posts ${a.id} and ${b.id} both target ${file} at ${a.target_location}`,
            posts: [a.id, b.id],
            target_file: file,
            target_location: a.target_location,
          });
        }
      }
    }
  }

  // Cascade collision: post A cascades to post B's target
  for (const post of board.posts) {
    if (!post.cascade_targets) continue;
    for (const cascadeTarget of post.cascade_targets) {
      const targetPosts = postsByTarget.get(cascadeTarget);
      if (targetPosts) {
        for (const other of targetPosts) {
          if (other.id === post.id) continue;
          conflicts.push({
            type: "cascade_collision",
            description: `Post ${post.id} cascades to ${cascadeTarget}, which post ${other.id} directly targets`,
            posts: [post.id, other.id],
            cascade_file: cascadeTarget,
          });
        }
      }
    }
  }

  // Severity disagreement: same finding_refs, different severity
  for (const [ref, posts] of postsByRef) {
    const severities = new Map();
    for (const p of posts) {
      if (p.severity) severities.set(p.id, p.severity);
    }
    const vals = [...new Set(severities.values())];
    if (vals.length > 1) {
      conflicts.push({
        type: "severity_disagreement",
        description: `Finding ${ref}: severity disagreement — ${posts.map(p => `${p.id}=${p.severity}`).join(", ")}`,
        posts: posts.map(p => p.id),
        finding_ref: ref,
        severities: Object.fromEntries(severities),
      });
    }
  }

  return conflicts;
}

// ---------------------------------------------------------------------------
// ID generators
// ---------------------------------------------------------------------------

function nextPostId(board) {
  const n = board.posts.length + 1;
  return `post-${String(n).padStart(3, "0")}`;
}

function nextAnnotationId(board) {
  const n = board.annotations.length + 1;
  return `ann-${String(n).padStart(3, "0")}`;
}

// ---------------------------------------------------------------------------
// Board factory
// ---------------------------------------------------------------------------

function createBoard(sweepId, agentName, role, domain) {
  const now = new Date().toISOString();
  return {
    version: 1,
    sweep_id: sweepId,
    created_at: now,
    phase: "blind",
    phase_history: [
      { phase: "blind", by: agentName, at: now, summary: null }
    ],
    agents: {
      [agentName]: { role, domain, registered_at: now }
    },
    posts: [],
    annotations: [],
    votes: [],
  };
}

// ---------------------------------------------------------------------------
// Error helpers
// ---------------------------------------------------------------------------

function err(msg) {
  return { content: [{ type: "text", text: JSON.stringify({ error: msg }) }] };
}

function ok(data) {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

// ---------------------------------------------------------------------------
// MCP Server
// ---------------------------------------------------------------------------

const server = new McpServer({
  name: "whiteboard",
  version: "1.0.0",
});

// --- Tool 1: whiteboard_register ---

server.tool(
  "whiteboard_register",
  "Register an agent on the whiteboard. Creates the board if it doesn't exist. Idempotent.",
  {
    sweep_id: z.string().describe("Sweep ID (e.g., '2026-03-04-1')"),
    agent_name: z.string().describe("Agent name (e.g., 'rationale', 'architect')"),
    role: z.enum(["specialist", "facilitator"]).describe("Agent role"),
    domain: z.string().describe("Agent domain (e.g., 'theory', 'convention')"),
    board_id: z.string().optional().default("whiteboard").describe("Board name — use different names to separate deliberation contexts"),
  },
  async ({ sweep_id, agent_name, role, domain, board_id }) => {
    const path = boardPath(sweep_id, board_id);

    return await withLock(path, async () => {
      let board = await readBoard(path);

      if (!board) {
        board = createBoard(sweep_id, agent_name, role, domain);
        await writeBoard(path, board);
        return ok({ status: "created", agent: agent_name, phase: board.phase });
      }

      if (board.phase === "resolve") {
        return err("Cannot register: board is in resolve phase (frozen).");
      }

      if (board.agents[agent_name]) {
        return ok({ status: "already_registered", agent: agent_name, phase: board.phase });
      }

      board.agents[agent_name] = {
        role,
        domain,
        registered_at: new Date().toISOString(),
      };
      await writeBoard(path, board);
      return ok({ status: "registered", agent: agent_name, phase: board.phase });
    });
  }
);

// --- Tool 2: whiteboard_post ---

server.tool(
  "whiteboard_post",
  "Post a proposal/claim to the whiteboard. Blind phase only.",
  {
    sweep_id: z.string(),
    agent_name: z.string(),
    type: z.enum(["proposal", "claim", "concern", "informational"]).describe("Post type"),
    title: z.string().describe("Short title"),
    body: z.string().describe("Full post body"),
    target_file: z.string().optional().describe("Primary target file path"),
    target_location: z.string().optional().describe("Location within target file (e.g., 'S6.3')"),
    severity: z.enum(["critical", "high", "medium", "low"]).optional(),
    finding_refs: z.array(z.string()).optional().describe("Finding IDs this post addresses"),
    cascade_targets: z.array(z.string()).optional().describe("Files that cascade from this change"),
    board_id: z.string().optional().default("whiteboard").describe("Board name"),
  },
  async ({ sweep_id, agent_name, type, title, body, target_file, target_location, severity, finding_refs, cascade_targets, board_id }) => {
    const path = boardPath(sweep_id, board_id);

    return await withLock(path, async () => {
      const board = await readBoard(path);
      if (!board) return err("Board does not exist. Call whiteboard_register first.");

      if (board.phase !== "blind") {
        return err(`Cannot post: phase is '${board.phase}', posting is only allowed in 'blind' phase.`);
      }

      if (!board.agents[agent_name]) {
        return err(`Agent '${agent_name}' is not registered.`);
      }

      const post = {
        id: nextPostId(board),
        agent: agent_name,
        type,
        title,
        body,
        target_file: target_file || null,
        target_location: target_location || null,
        severity: severity || null,
        finding_refs: finding_refs || [],
        cascade_targets: cascade_targets || [],
        posted_at: new Date().toISOString(),
      };

      board.posts.push(post);
      await writeBoard(path, board);
      return ok({ status: "posted", post_id: post.id, total_posts: board.posts.length });
    });
  }
);

// --- Tool 3: whiteboard_state ---

server.tool(
  "whiteboard_state",
  "Read board state, filtered by phase and role. Always returns phase info and agent list.",
  {
    sweep_id: z.string(),
    agent_name: z.string(),
    include_annotations: z.boolean().optional().default(true).describe("Include annotations in response"),
    filter_target_file: z.string().optional().describe("Filter posts by target file"),
    board_id: z.string().optional().default("whiteboard").describe("Board name"),
  },
  async ({ sweep_id, agent_name, include_annotations, filter_target_file, board_id }) => {
    const path = boardPath(sweep_id, board_id);

    return await withLock(path, async () => {
      const board = await readBoard(path);
      if (!board) return err("Board does not exist.");

      if (!board.agents[agent_name]) {
        return err(`Agent '${agent_name}' is not registered.`);
      }

      const view = filterBoardForAgent(board, agent_name, include_annotations, filter_target_file);
      return ok(view);
    });
  }
);

// --- Tool 4: whiteboard_annotate ---

server.tool(
  "whiteboard_annotate",
  "React to a post with challenge, corroboration, resolution, or validation. Validate or debate phase.",
  {
    sweep_id: z.string(),
    agent_name: z.string(),
    post_id: z.string().describe("ID of the post to annotate"),
    type: z.enum(["challenge", "corroborate", "resolve", "validation"]).describe("Annotation type"),
    body: z.string().describe("Annotation body"),
    result: z.enum(["confirmed", "refuted", "inconclusive"]).optional().describe("Validation result (required for 'validation' type)"),
    resolves: z.string().optional().describe("ID of a challenge annotation this resolves (required for 'resolve' type)"),
    board_id: z.string().optional().default("whiteboard").describe("Board name"),
  },
  async ({ sweep_id, agent_name, post_id, type, body, result, resolves, board_id }) => {
    const path = boardPath(sweep_id, board_id);

    return await withLock(path, async () => {
      const board = await readBoard(path);
      if (!board) return err("Board does not exist.");

      const rules = PHASE_RULES[board.phase];
      if (!rules || !rules.annotate) {
        return err(`Cannot annotate: phase is '${board.phase}', annotations are not allowed in this phase.`);
      }

      const allowedTypes = ANNOTATION_TYPES_BY_PHASE[board.phase];
      if (allowedTypes && !allowedTypes.includes(type)) {
        return err(`Cannot post '${type}' annotation in '${board.phase}' phase. Allowed types: ${allowedTypes.join(", ")}.`);
      }

      if (!board.agents[agent_name]) {
        return err(`Agent '${agent_name}' is not registered.`);
      }

      const post = board.posts.find(p => p.id === post_id);
      if (!post) {
        return err(`Post '${post_id}' does not exist.`);
      }

      if (post.agent === agent_name) {
        return err("Cannot annotate your own posts.");
      }

      if (type === "resolve") {
        if (!resolves) {
          return err("'resolve' annotations must include 'resolves' referencing a challenge annotation ID.");
        }
        const challenge = board.annotations.find(a => a.id === resolves);
        if (!challenge) {
          return err(`Referenced annotation '${resolves}' does not exist.`);
        }
        if (challenge.type !== "challenge") {
          return err(`Referenced annotation '${resolves}' is not a challenge (it's a '${challenge.type}').`);
        }
      }

      if (type === "validation") {
        if (!result) {
          return err("'validation' annotations must include 'result' (confirmed, refuted, or inconclusive).");
        }
      }

      const annotation = {
        id: nextAnnotationId(board),
        post_id,
        agent: agent_name,
        type,
        body,
        result: result || null,
        resolves: resolves || null,
        posted_at: new Date().toISOString(),
      };

      board.annotations.push(annotation);
      await writeBoard(path, board);
      return ok({ status: "annotated", annotation_id: annotation.id, post_id });
    });
  }
);

// --- Tool 5: whiteboard_transition ---

server.tool(
  "whiteboard_transition",
  "Advance to the next phase. Facilitator-only. Must advance in order, no skipping (except validate is optional).",
  {
    sweep_id: z.string(),
    agent_name: z.string(),
    target_phase: z.enum(["read", "validate", "debate", "resolve"]).describe("Target phase to transition to"),
    summary: z.string().optional().describe("Optional summary of what happened in the current phase"),
    board_id: z.string().optional().default("whiteboard").describe("Board name"),
  },
  async ({ sweep_id, agent_name, target_phase, summary, board_id }) => {
    const path = boardPath(sweep_id, board_id);

    return await withLock(path, async () => {
      const board = await readBoard(path);
      if (!board) return err("Board does not exist.");

      if (!board.agents[agent_name]) {
        return err(`Agent '${agent_name}' is not registered.`);
      }

      if (board.agents[agent_name].role !== "facilitator") {
        return err(`Only facilitators can transition phases. Agent '${agent_name}' has role '${board.agents[agent_name].role}'.`);
      }

      const expected = nextPhase(board.phase);
      if (!expected) {
        return err(`Board is in '${board.phase}' — no further transitions possible.`);
      }

      // Allow skipping validate phase (read → debate)
      const canSkipValidate = board.phase === "read" && target_phase === "debate";

      if (target_phase !== expected && !canSkipValidate) {
        return err(`Cannot transition from '${board.phase}' to '${target_phase}'. Next valid phase is '${expected}'.`);
      }

      board.phase = target_phase;
      board.phase_history.push({
        phase: target_phase,
        by: agent_name,
        at: new Date().toISOString(),
        summary: summary || null,
      });

      await writeBoard(path, board);
      return ok({
        status: "transitioned",
        from: PHASES[PHASES.indexOf(target_phase) - 1],
        to: target_phase,
        total_posts: board.posts.length,
        total_annotations: board.annotations.length,
      });
    });
  }
);

// --- Tool 6: whiteboard_conflicts ---

server.tool(
  "whiteboard_conflicts",
  "Auto-detect conflicts between posts. Available in read/validate/debate/resolve phases.",
  {
    sweep_id: z.string(),
    agent_name: z.string(),
    board_id: z.string().optional().default("whiteboard").describe("Board name"),
  },
  async ({ sweep_id, agent_name, board_id }) => {
    const path = boardPath(sweep_id, board_id);

    return await withLock(path, async () => {
      const board = await readBoard(path);
      if (!board) return err("Board does not exist.");

      if (!board.agents[agent_name]) {
        return err(`Agent '${agent_name}' is not registered.`);
      }

      if (board.phase === "blind") {
        return err("Conflict detection is not available in blind phase.");
      }

      const conflicts = detectConflicts(board);
      return ok({
        phase: board.phase,
        total_posts: board.posts.length,
        conflicts_found: conflicts.length,
        conflicts,
      });
    });
  }
);

// --- Tool 7: whiteboard_vote ---

server.tool(
  "whiteboard_vote",
  "Cast an advisory vote on a post. Debate phase only. One vote per agent per post (re-vote replaces).",
  {
    sweep_id: z.string(),
    agent_name: z.string(),
    post_id: z.string().describe("ID of the post to vote on"),
    vote: z.enum(["accept", "reject", "defer"]).describe("Vote"),
    reason: z.string().optional().describe("Reason for the vote"),
    board_id: z.string().optional().default("whiteboard").describe("Board name"),
  },
  async ({ sweep_id, agent_name, post_id, vote, reason, board_id }) => {
    const path = boardPath(sweep_id, board_id);

    return await withLock(path, async () => {
      const board = await readBoard(path);
      if (!board) return err("Board does not exist.");

      if (board.phase !== "debate") {
        return err(`Cannot vote: phase is '${board.phase}', voting is only allowed in 'debate' phase.`);
      }

      if (!board.agents[agent_name]) {
        return err(`Agent '${agent_name}' is not registered.`);
      }

      const post = board.posts.find(p => p.id === post_id);
      if (!post) {
        return err(`Post '${post_id}' does not exist.`);
      }

      const existingIdx = board.votes.findIndex(v => v.post_id === post_id && v.agent === agent_name);
      const voteEntry = {
        post_id,
        agent: agent_name,
        vote,
        reason: reason || null,
        at: new Date().toISOString(),
      };

      if (existingIdx >= 0) {
        board.votes[existingIdx] = voteEntry;
        await writeBoard(path, board);
        return ok({ status: "vote_replaced", post_id, vote });
      }

      board.votes.push(voteEntry);
      await writeBoard(path, board);
      return ok({ status: "voted", post_id, vote });
    });
  }
);

// --- Tool 8: whiteboard_summarize ---

server.tool(
  "whiteboard_summarize",
  "Condensed board summary without post bodies. Returns counts, vote tallies, conflict and challenge stats, phase age, and agent status.",
  {
    sweep_id: z.string(),
    agent_name: z.string(),
    board_id: z.string().optional().default("whiteboard").describe("Board name"),
  },
  async ({ sweep_id, agent_name, board_id }) => {
    const path = boardPath(sweep_id, board_id);

    return await withLock(path, async () => {
      const board = await readBoard(path);
      if (!board) return err("Board does not exist.");

      if (!board.agents[agent_name]) {
        return err(`Agent '${agent_name}' is not registered.`);
      }

      // Post count by type
      const postsByType = {};
      for (const post of board.posts) {
        postsByType[post.type] = (postsByType[post.type] || 0) + 1;
      }

      // Annotation count by type
      const annotationsByType = {};
      for (const ann of board.annotations) {
        annotationsByType[ann.type] = (annotationsByType[ann.type] || 0) + 1;
      }

      // Vote tally per post
      const voteTally = {};
      for (const vote of board.votes) {
        if (!voteTally[vote.post_id]) {
          voteTally[vote.post_id] = { accept: 0, reject: 0, defer: 0 };
        }
        voteTally[vote.post_id][vote.vote]++;
      }

      // Conflict count
      const conflicts = board.phase !== "blind" ? detectConflicts(board) : [];

      // Unresolved challenge count
      const challenges = board.annotations.filter(a => a.type === "challenge");
      const resolvedChallengeIds = new Set(
        board.annotations
          .filter(a => a.type === "resolve" && a.resolves)
          .map(a => a.resolves)
      );
      const unresolvedChallenges = challenges.filter(c => !resolvedChallengeIds.has(c.id));

      // Phase age
      const phaseAgeMs = Date.now() - new Date(board.phase_history[board.phase_history.length - 1].at).getTime();

      // Agent completion status
      const agentStatus = {};
      const postedAgents = new Set(board.posts.map(p => p.agent));
      for (const [name, info] of Object.entries(board.agents)) {
        agentStatus[name] = {
          role: info.role,
          domain: info.domain,
          has_posted: postedAgents.has(name),
        };
      }

      return ok({
        sweep_id: board.sweep_id,
        phase: board.phase,
        phase_age_ms: phaseAgeMs,
        ready_for_transition: computeReadyForTransition(board, phaseAgeMs),
        posts: {
          total: board.posts.length,
          by_type: postsByType,
        },
        annotations: {
          total: board.annotations.length,
          by_type: annotationsByType,
        },
        votes: {
          total: board.votes.length,
          by_post: voteTally,
        },
        conflicts: {
          count: conflicts.length,
        },
        challenges: {
          total: challenges.length,
          unresolved: unresolvedChallenges.length,
        },
        agents: {
          count: Object.keys(board.agents).length,
          status: agentStatus,
        },
      });
    });
  }
);

// --- Tool 9: whiteboard_archive ---

server.tool(
  "whiteboard_archive",
  "Archive the board. Resolve phase only. Strips intermediate state, keeps final posts + annotations + votes, moves to archive directory. Returns summary statistics.",
  {
    sweep_id: z.string(),
    agent_name: z.string(),
    board_id: z.string().optional().default("whiteboard").describe("Board name"),
  },
  async ({ sweep_id, agent_name, board_id }) => {
    const path = boardPath(sweep_id, board_id);

    return await withLock(path, async () => {
      const board = await readBoard(path);
      if (!board) return err("Board does not exist.");

      if (!board.agents[agent_name]) {
        return err(`Agent '${agent_name}' is not registered.`);
      }

      if (board.phase !== "resolve") {
        return err(`Cannot archive: phase is '${board.phase}', archival is only allowed in 'resolve' phase.`);
      }

      // Build archived board — strip intermediate state, keep finals
      const archived = {
        version: board.version,
        sweep_id: board.sweep_id,
        created_at: board.created_at,
        archived_at: new Date().toISOString(),
        archived_by: agent_name,
        phase: "archived",
        phase_history: board.phase_history,
        agents: board.agents,
        posts: board.posts.map(p => ({
          id: p.id,
          agent: p.agent,
          type: p.type,
          title: p.title,
          body: p.body,
          target_file: p.target_file,
          target_location: p.target_location,
          severity: p.severity,
          finding_refs: p.finding_refs,
          cascade_targets: p.cascade_targets,
          posted_at: p.posted_at,
        })),
        annotations: board.annotations,
        votes: board.votes,
      };

      // Compute summary stats before archiving
      const postsByType = {};
      for (const post of board.posts) {
        postsByType[post.type] = (postsByType[post.type] || 0) + 1;
      }

      const voteTally = { accept: 0, reject: 0, defer: 0 };
      for (const vote of board.votes) {
        voteTally[vote.vote]++;
      }

      const challenges = board.annotations.filter(a => a.type === "challenge");
      const resolvedChallengeIds = new Set(
        board.annotations
          .filter(a => a.type === "resolve" && a.resolves)
          .map(a => a.resolves)
      );
      const unresolvedChallenges = challenges.filter(c => !resolvedChallengeIds.has(c.id));

      // Write to archive directory
      const archiveDir = join(storagePath(), "archive", sweep_id);
      await mkdir(archiveDir, { recursive: true });
      const archivePath = join(archiveDir, `${board_id}.json`);
      await writeBoard(archivePath, archived);

      // Remove the original board file
      const { unlink } = await import("node:fs/promises");
      await unlink(path);

      return ok({
        status: "archived",
        archive_path: archivePath,
        summary: {
          total_posts: board.posts.length,
          posts_by_type: postsByType,
          total_annotations: board.annotations.length,
          total_votes: board.votes.length,
          vote_tally: voteTally,
          total_challenges: challenges.length,
          unresolved_challenges: unresolvedChallenges.length,
          agent_count: Object.keys(board.agents).length,
          phase_count: board.phase_history.length,
        },
      });
    });
  }
);

// ---------------------------------------------------------------------------
// Graceful shutdown — clean up stale lock markers
// ---------------------------------------------------------------------------

async function cleanupStaleLocks() {
  const baseDir = storagePath();
  try {
    const { readdir, rm, stat } = await import("node:fs/promises");
    if (!existsSync(baseDir)) return;
    const entries = await readdir(baseDir);
    for (const entry of entries) {
      const sweepDir = join(baseDir, entry);
      const lockDir = join(sweepDir, ".whiteboard-lock");
      try {
        const s = await stat(lockDir);
        if (s.isDirectory() && Date.now() - s.mtimeMs > 60000) {
          await rm(lockDir, { recursive: true });
          console.error(`[whiteboard] Cleaned stale lock: ${lockDir}`);
        }
      } catch { /* doesn't exist */ }
    }
  } catch { /* storage dir doesn't exist yet */ }
}

// ---------------------------------------------------------------------------
// Start server
// ---------------------------------------------------------------------------

await cleanupStaleLocks();
const transport = new StdioServerTransport();
await server.connect(transport);
